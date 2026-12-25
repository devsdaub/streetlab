/**
 * Richtungsfahrbahnen zusammenführen: OSM erfasst Straßen mit Mittelstreifen als zwei parallele
 * Einbahnstraßen. Gezeichnet sähen sie aus wie zwei Straßen nebeneinander (doppelte Bordsteine,
 * Gehwege im Mittelstreifen, Splitter an jeder Kreuzung). Hier wird jedes solche Paar zu *einer*
 * Straße auf der Mittellinie mit Mittelstreifen; die Kreuzungsknoten beider Fahrbahnen verschmelzen.
 */
import { localProjection, type Vec } from './geometry';
import { makeStrip, reverseProfile, uid, type LngLat, type Strip } from './model';

type Id = number | string;
export interface DualPiece {
  tags: Record<string, string>;
  ids: Id[];
  pts: LngLat[];
  profile: Strip[];
  /** OSM-Wege des Stücks */
  ways?: number[];
  /** Abhängigkeitsbereich (west, süd, ost, nord) */
  dep?: [number, number, number, number];
}

type Box = [number, number, number, number];
const unite = (a: Box | undefined, b: Box | undefined): Box | undefined =>
  !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const boxOf = (pts: LngLat[]): Box => {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of pts) (w = Math.min(w, x)), (s = Math.min(s, y)), (e = Math.max(e, x)), (n = Math.max(n, y));
  return [w, s, e, n];
};

const drives = (p: Strip[]) => p.filter((s) => s.type === 'drive' || s.type === 'bus' || s.type === 'tram');
/** Einbahn-Stück: alle Fahrstreifen in einer Richtung */
const oneDir = (p: Strip[]) => {
  const d = drives(p);
  return d.length > 0 && (d.every((s) => s.dir === 1) || d.every((s) => s.dir === -1));
};

/** Stück umdrehen (Punkte, Knoten, Querschnitt) */
const flip = (p: DualPiece): DualPiece => ({ ...p, ids: p.ids.slice().reverse(), pts: p.pts.slice().reverse(), profile: reverseProfile(p.profile) });

interface Stretch {
  pieces: DualPiece[];
  /** Linienzug in lokalen Metern, in Fahrtrichtung */
  line: Vec[];
  cum: number[];
  /** Bogenlänge, an der jedes Stück endet */
  ends: number[];
}

const cumOf = (q: Vec[]) => {
  const c = [0];
  for (let i = 1; i < q.length; i++) c.push(c[i - 1] + Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]));
  return c;
};

/** nächster Punkt auf einem Linienzug: Abstand, Bogenlänge, Richtung dort */
function nearest(line: Vec[], cum: number[], p: Vec) {
  let best = { d: Infinity, s: 0, dir: [1, 0] as Vec, q: line[0] };
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    if (l2 < 1e-9) continue;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    const q: Vec = [a[0] + t * dx, a[1] + t * dy];
    const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (d < best.d) {
      const l = Math.sqrt(l2);
      best = { d, s: cum[i - 1] + t * l, dir: [dx / l, dy / l], q };
    }
  }
  return best;
}

/** Punkt bei Bogenlänge s */
function at(line: Vec[], cum: number[], s: number): Vec {
  let i = 1;
  while (i < cum.length - 1 && cum[i] < s) i++;
  const l = cum[i] - cum[i - 1] || 1;
  const t = Math.max(0, Math.min(1, (s - cum[i - 1]) / l));
  return [line[i - 1][0] + (line[i][0] - line[i - 1][0]) * t, line[i - 1][1] + (line[i][1] - line[i - 1][1]) * t];
}

/** Breite der Fahrbahn (Fahrstreifen samt anliegender Rad-/Parkstreifen) und des inneren Seitenraums */
function widths(p: Strip[]) {
  const cw = p.filter((s) => ['drive', 'bus', 'tram', 'bike', 'parking'].includes(s.type)).reduce((a, s) => a + s.width, 0);
  // innen = links in Fahrtrichtung: Streifen vor dem ersten Fahrbahnstreifen
  let inner = 0;
  for (const s of p) {
    if (['drive', 'bus', 'tram', 'bike', 'parking'].includes(s.type)) break;
    inner += s.width;
  }
  return { cw, inner };
}

/** Achsabstand, ab dem ein Anschluss dazwischen die Fahrbahnen trennt (m) */
const ATTACH_SEP = 15;

/** Wegkante, Richtung egal */
const edgeKey = (u: Id, v: Id) => {
  const a = String(u), b = String(v);
  return a < b ? `${a}|${b}` : `${b}|${a}`;
};
const near = (x: Vec, y: Vec) => Math.hypot(x[0] - y[0], x[1] - y[1]) < 45;
const lenOf = (S: Stretch) => S.cum[S.cum.length - 1];
const endsOf = (S: Stretch) => [S.line[0], S.line[S.line.length - 1]];
const endIds = (S: Stretch): [Id, Id] => {
  const last = S.pieces[S.pieces.length - 1];
  return [S.pieces[0].ids[0], last.ids[last.ids.length - 1]];
};
const group = (list: Stretch[]) => {
  const m = new Map<string, Stretch[]>();
  for (const S of list) {
    const l = m.get(S.pieces[0].tags.name);
    if (l) l.push(S);
    else m.set(S.pieces[0].tags.name, [S]);
  }
  return m;
};

/** Anteil von A, der gegenläufig parallel zu B liegt, und mittlerer Abstand */
function cover(A: Stretch, B: Stretch) {
  let hit = 0, n = 0;
  const seps: number[] = [];
  for (let s = 2; s < lenOf(A) - 2; s += 4) {
    n++;
    const p = at(A.line, A.cum, s);
    const p2 = at(A.line, A.cum, Math.min(lenOf(A), s + 1));
    const dA: Vec = [p2[0] - p[0], p2[1] - p[1]];
    const l = Math.hypot(...dA) || 1;
    const m = nearest(B.line, B.cum, p);
    if (m.d > 2.5 && m.d < 40 && (dA[0] * m.dir[0] + dA[1] * m.dir[1]) / l < -0.7) {
      hit++;
      seps.push(m.d);
    }
  }
  seps.sort((x, y) => x - y);
  return { share: n ? hit / n : 0, sep: seps[Math.floor(seps.length / 2)] ?? 0 };
}

/** Einbahn-Stücke ausrichten, Strecken bilden */
function prepare(input: DualPiece[], origin: LngLat) {
  const proj = localProjection(origin);
  const pieces = input.map((p) => (oneDir(p.profile) && drives(p.profile)[0].dir === -1 ? flip(p) : p));
  const use = new Map<Id, number>();
  const users = new Map<Id, DualPiece[]>();
  for (const p of pieces)
    for (const id of p.ids) {
      use.set(id, (use.get(id) ?? 0) + 1);
      const l = users.get(id);
      if (!l) users.set(id, [p]);
      else if (l[l.length - 1] !== p) l.push(p);
    }
  // ---- Strecken: zusammenhängende Einbahn-Stücke gleichen Namens zwischen Kreuzungen ----
  // Auf- und Abfahrten (…_link) nie paaren — sie laufen neben der Hauptfahrbahn und heißen oft gleich
  const oneway = pieces.filter((p) => oneDir(p.profile) && p.tags.name && !p.tags.highway?.endsWith('_link'));
  const startsAt = new Map<Id, DualPiece[]>();
  for (const p of oneway) startsAt.set(p.ids[0], [...(startsAt.get(p.ids[0]) ?? []), p]);
  const hasPrev = new Set<DualPiece>();
  for (const p of oneway) {
    const nx = startsAt.get(p.ids[p.ids.length - 1]) ?? [];
    const end = p.ids[p.ids.length - 1];
    if (use.get(end) === 2 && nx.length === 1 && nx[0].tags.name === p.tags.name) hasPrev.add(nx[0]);
  }
  /** alle Ketten, auch zu kurze */
  const chains: Stretch[] = [];
  for (const first of oneway) {
    if (hasPrev.has(first)) continue;
    const list = [first];
    const inList = new Set(list);
    for (let cur = first; ; ) {
      const end = cur.ids[cur.ids.length - 1];
      const nx = startsAt.get(end) ?? [];
      if (use.get(end) !== 2 || nx.length !== 1 || nx[0].tags.name !== cur.tags.name || inList.has(nx[0])) break;
      list.push((cur = nx[0]));
      inList.add(cur);
    }
    const pts = list.flatMap((p, i) => (i ? p.pts.slice(1) : p.pts));
    const line = pts.map(proj.fwd);
    const cum = cumOf(line);
    const ends: number[] = [];
    let n = 0;
    for (const p of list) ends.push(cum[(n += p.pts.length - 1)]);
    chains.push({ pieces: list, line, cum, ends });
  }
  return { proj, pieces, use, users, chains };
}

/** Paarplan aus den ganzen Wegen — unabhängig von Lasso und Kacheln */
export interface DualPlan {
  /** Wegkante → Strecke */
  chainOf: Map<string, number>;
  /** Strecke → Gegenfahrbahn */
  partner: Map<number, number>;
  /** Strecke → Achsabstand (m) */
  sep: Map<number, number>;
  /** Weg → Abhängigkeitsbereich */
  dep: Map<number, Box>;
}

/**
 * Welche Richtungsfahrbahnen ein Paar bilden. Nicht gepaart wird, wenn bei breitem Abstand
 * dazwischen etwas anschließt (Rampen, Ausfädelstreifen) oder wenn beide Fahrbahnen an einem Ende
 * getrennt weiterlaufen (sonst eine Gabel, z. B. am Tunnelportal).
 */
export function planDualCarriageways(input: DualPiece[], origin: LngLat): DualPlan {
  const { proj, users, chains } = prepare(input, origin);
  const stretches = chains.filter((S) => lenOf(S) >= 20);
  const byName = group(stretches);
  /** etwas schließt zwischen den Enden an */
  const attached = new Map<Stretch, boolean>();
  for (const S of stretches) {
    const own = new Set(S.pieces);
    const [f, l] = endIds(S);
    attached.set(S, S.pieces.some((p) => p.ids.some((id) => id !== f && id !== l && (users.get(id) ?? []).some((q) => !own.has(q)))));
  }
  const paired = new Set<Stretch>();
  /** beste Gegenfahrbahn einer Strecke (kleinster Abstand), ohne schon vergebene */
  const bestFor = (S: Stretch): { T: Stretch; sep: number } | null => {
    let best: { T: Stretch; sep: number } | null = null;
    for (const T of byName.get(S.pieces[0].tags.name)!) {
      if (T === S || paired.has(T)) continue;
      // die Enden beider Fahrbahnen müssen zueinander passen (sie werden zu je einem Knoten)
      if (!near(S.line[0], T.line[T.line.length - 1]) || !near(S.line[S.line.length - 1], T.line[0])) continue;
      const a = cover(S, T), b = cover(T, S);
      const sep = (a.sep + b.sep) / 2;
      if (sep > ATTACH_SEP && (attached.get(S) || attached.get(T))) continue;
      if (a.share >= 0.75 && b.share >= 0.75 && (!best || a.sep < best.sep)) best = { T, sep };
    }
    return best;
  };
  const pairs: { S: Stretch; T: Stretch; sep: number }[] = [];
  for (const S of stretches) {
    if (paired.has(S)) continue;
    const best = bestFor(S);
    // nur gegenseitig nächste Fahrbahnen bilden ein Paar
    if (best && bestFor(best.T)?.T === S) {
      paired.add(S).add(best.T);
      pairs.push({ S, T: best.T, sep: best.sep });
    }
  }

  // ---- Gabeln: laufen beide Fahrbahnen an einem Ende getrennt weiter, bleibt das Paar getrennt ----
  const dirAt = (pts: Vec[], atStart: boolean): Vec => {
    const [a, b] = atStart ? [pts[0], pts[1]] : [pts[pts.length - 2], pts[pts.length - 1]];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
  };
  /** getrennte Fortsetzung in Fahrtrichtung `d` ohne Kreuzung (feed = mündet hier) */
  const goesOn = (id: Id, own: Set<DualPiece>, feed: boolean, d: Vec, taken: Set<DualPiece>) =>
    users.get(id)?.length === 2 &&
    users.get(id)!.some((q) => {
      if (own.has(q) || taken.has(q) || !oneDir(q.profile) || q.ids[feed ? q.ids.length - 1 : 0] !== id) return false;
      const e = dirAt(q.pts.map(proj.fwd), !feed);
      return e[0] * d[0] + e[1] * d[1] > 0.6;
    });
  /** Endknoten weit auseinander: Verschmelzen legte zwei Knoten zusammen */
  const apart = (P: { S: Stretch; T: Stretch; sep: number }) => {
    const [a0, a1] = endsOf(P.S), [b0, b1] = endsOf(P.T);
    const lim = Math.max(P.sep * 1.6, P.sep + 12);
    return Math.hypot(a0[0] - b1[0], a0[1] - b1[1]) > lim || Math.hypot(a1[0] - b0[0], a1[1] - b0[1]) > lim;
  };
  const live = new Set(pairs.filter((P) => !apart(P)));
  for (let again = true; again; ) {
    again = false;
    const taken = new Set([...live].flatMap((P) => [...P.S.pieces, ...P.T.pieces]));
    for (const P of [...live]) {
      const own = new Set([...P.S.pieces, ...P.T.pieces]);
      const [s0, s1] = endIds(P.S), [t0, t1] = endIds(P.T);
      const fork0 = s0 !== t1 && goesOn(s0, own, true, dirAt(P.S.line, true), taken) && goesOn(t1, own, false, dirAt(P.T.line, false), taken);
      const fork1 = s1 !== t0 && goesOn(s1, own, false, dirAt(P.S.line, false), taken) && goesOn(t0, own, true, dirAt(P.T.line, true), taken);
      if (fork0 || fork1) {
        live.delete(P);
        again = true;
      }
    }
  }

  // ---- Plan: Strecken je Wegkante, Partner, Abhängigkeit ----
  const index = new Map(chains.map((S, i) => [S, i]));
  const chainOf = new Map<string, number>();
  chains.forEach((S, i) => {
    for (const p of S.pieces) for (let k = 1; k < p.ids.length; k++) chainOf.set(edgeKey(p.ids[k - 1], p.ids[k]), i);
  });
  const partner = new Map<number, number>(), sep = new Map<number, number>();
  for (const P of pairs) {
    if (!live.has(P)) continue;
    const [i, j] = [index.get(P.S)!, index.get(P.T)!];
    partner.set(i, j).set(j, i);
    sep.set(i, P.sep).set(j, P.sep);
  }
  // Entscheidung liest Strecke, gleichnamige Nachbarn und Fortsetzungen an den Enden
  const allByName = group(chains);
  const boxS = new Map(chains.map((S) => [S, boxOf(S.pieces.flatMap((p) => p.pts))]));
  const rivals = (S: Stretch) => allByName.get(S.pieces[0].tags.name)!.filter((T) => T !== S && endsOf(S).some((x) => endsOf(T).some((y) => near(x, y))));
  const inChain = new Map<DualPiece, number>();
  chains.forEach((S, i) => S.pieces.forEach((p) => inChain.set(p, i)));
  const up = chains.map((_, i) => i);
  const root = (x: number): number => (up[x] === x ? x : (up[x] = root(up[x])));
  const ctx: (Box | undefined)[] = chains.map((S, i) => {
    let b = boxS.get(S);
    for (const T of rivals(S)) {
      b = unite(b, boxS.get(T));
      for (const U of rivals(T)) b = unite(b, boxS.get(U));
      up[root(index.get(T)!)] = root(i);
    }
    for (const id of endIds(S))
      for (const q of users.get(id) ?? []) {
        const j = inChain.get(q);
        if (j !== undefined) up[root(j)] = root(i);
        else b = unite(b, boxOf(q.pts));
      }
    return b;
  });
  const groupBox = new Map<number, Box>();
  ctx.forEach((b, i) => b && groupBox.set(root(i), unite(groupBox.get(root(i)), b)!));
  const dep = new Map<number, Box>();
  chains.forEach((S, i) => {
    const b = groupBox.get(root(i));
    for (const p of S.pieces) for (const w of p.ways ?? []) dep.set(w, unite(dep.get(w), b)!);
  });
  return { chainOf, partner, sep, dep };
}

/** Paare zusammenführen (nach Plan der ganzen Wege); `dep` wächst um alles Gelesene */
export function mergeDualCarriageways(input: DualPiece[], coords: Map<Id, LngLat>, origin: LngLat, plan: DualPlan = planDualCarriageways(input, origin)): DualPiece[] {
  const { proj, pieces, users, chains } = prepare(input, origin);

  // ---- Abhängigkeiten: Ketten, Partner, Knotengruppen ----
  if (pieces.some((p) => p.dep)) {
    const allByName = group(chains);
    const rivals = (S: Stretch) => allByName.get(S.pieces[0].tags.name)!.filter((T) => T !== S && endsOf(S).some((x) => endsOf(T).some((y) => near(x, y))));
    const boxS = new Map(chains.map((S) => [S, boxOf(S.pieces.flatMap((p) => p.pts))]));
    // mögliche Knotengruppen über die Kettenenden
    const up = new Map<Id, Id>();
    const root = (x: Id): Id => {
      let r = x;
      while (up.has(r)) r = up.get(r)!;
      return r;
    };
    const link = (a: Id, b: Id) => {
      const [ra, rb] = [root(a), root(b)];
      if (ra !== rb) up.set(ra, rb);
    };
    for (const list of allByName.values())
      for (const S of list)
        for (const T of list) {
          if (S === T) continue;
          const [es, et] = [endsOf(S), endsOf(T)], [is, it] = [endIds(S), endIds(T)];
          for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) if (near(es[i], et[j])) link(is[i], it[j]);
        }
    const groupCtx = new Map<Id, Box>();
    for (const S of chains) {
      let ctx = boxS.get(S);
      for (const T of rivals(S)) {
        ctx = unite(ctx, boxS.get(T));
        for (const U of rivals(T)) ctx = unite(ctx, boxS.get(U));
      }
      for (const p of S.pieces) p.dep = unite(p.dep, ctx);
      for (const id of endIds(S)) groupCtx.set(root(id), unite(groupCtx.get(root(id)), ctx)!);
    }
    const inGroup = new Set<Id>();
    for (const S of chains) for (const id of endIds(S)) inGroup.add(id);
    for (const p of pieces) for (const id of p.ids) if (inGroup.has(id)) p.dep = unite(p.dep, groupCtx.get(root(id)));
    // Ketten hängen an ihren Endgruppen
    for (const S of chains) {
      let g: Box | undefined;
      for (const id of endIds(S)) g = unite(g, groupCtx.get(root(id)));
      for (const p of S.pieces) p.dep = unite(p.dep, g);
    }
  }

  // ---- Paare nach Plan: Strecken derselben ganzen Wege, größte Überdeckung zuerst ----
  const fullOf = (S: Stretch) => {
    let f = -1;
    for (const p of S.pieces)
      for (let k = 1; k < p.ids.length; k++) {
        const c = plan.chainOf.get(edgeKey(p.ids[k - 1], p.ids[k]));
        if (c === undefined) continue;
        if (f < 0) f = c;
        else if (f !== c) return -1;
      }
    return f;
  };
  const full = chains.map(fullOf);
  const cand: { i: number; j: number; score: number }[] = [];
  chains.forEach((S, i) => {
    const g = full[i] < 0 ? undefined : plan.partner.get(full[i]);
    // je Paar einmal: S ist die Strecke mit der kleineren Nummer im Plan
    if (g === undefined || g < full[i] || lenOf(S) < 4) return;
    chains.forEach((T, j) => {
      if (full[j] !== g || lenOf(T) < 4) return;
      const score = cover(S, T).share * lenOf(S) + cover(T, S).share * lenOf(T);
      if (score > 0) cand.push({ i, j, score });
    });
  });
  cand.sort((x, y) => y.score - x.score || x.i - y.i || x.j - y.j);
  const taken = new Set<number>();
  const pairs: { S: Stretch; T: Stretch; sep: number }[] = [];
  for (const { i, j } of cand) {
    if (taken.has(i) || taken.has(j)) continue;
    taken.add(i).add(j);
    { const a = cover(chains[i], chains[j]), b = cover(chains[j], chains[i]); pairs.push({ S: chains[i], T: chains[j], sep: a.share > 0.5 && b.share > 0.5 ? (a.sep + b.sep) / 2 : plan.sep.get(full[i])! }); }
  }
  if (!pairs.length) return pieces;

  // ---- Paare zusammenführen ----
  /** Knoten → verschmolzener Knoten */
  const replace = new Map<Id, Id>();
  const resolve = (x: Id): Id => {
    let r = x;
    while (replace.has(r)) r = replace.get(r)!;
    while (x !== r) {
      const nx = replace.get(x)!;
      replace.set(x, r);
      x = nx;
    }
    return r;
  };
  const removed = new Set<DualPiece>();
  const added: DualPiece[] = [];
  /** zwei Knoten zu einem in der Mitte */
  const join = (a: Id, b: Id): Id => {
    const ra = resolve(a), rb = resolve(b);
    if (ra === rb) return ra;
    const [pa, pb] = [coords.get(ra)!, coords.get(rb)!];
    const id = `d(${[String(ra), String(rb)].sort().join('+')})`;
    coords.set(id, [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]);
    replace.set(ra, id).set(rb, id);
    return id;
  };
  for (const { S, T, sep } of pairs) {
    const key = `${S.pieces[0].ids[0]}~${S.pieces[S.pieces.length - 1].ids[S.pieces[S.pieces.length - 1].ids.length - 1]}`;
    const dep = [...S.pieces, ...T.pieces].reduce<Box | undefined>((b, p) => unite(b, p.dep), undefined);
    const LS = lenOf(S);
    // Mittellinie entlang S (Fahrtrichtung von S), alle 3 m
    const mid: Vec[] = [];
    const samples: number[] = [];
    for (let s = 0; s < LS - 1; s += 3) samples.push(s);
    samples.push(LS);
    for (const s of samples) {
      const p = at(S.line, S.cum, s);
      const m = nearest(T.line, T.cum, p);
      mid.push([(p[0] + m.q[0]) / 2, (p[1] + m.q[1]) / 2]);
    }
    const midCum = cumOf(mid);
    const LM = midCum[midCum.length - 1];
    // Querschnittswechsel beider Seiten, auf die Mittellinie umgerechnet (Anteil 0…1)
    const cuts = new Set<number>([0, 1]);
    S.ends.slice(0, -1).forEach((s) => cuts.add(s / LS));
    T.ends.slice(0, -1).forEach((s) => cuts.add(nearest(S.line, S.cum, at(T.line, T.cum, s)).s / LS));
    // Wechsel beider Seiten, die keine 15 m auseinanderliegen, zu einem zusammenfassen (sonst
    // entstehen Stücke von wenigen Metern, nur weil die Seiten minimal versetzt wechseln)
    const fr: number[] = [];
    for (const f of [...cuts].filter((f) => f >= 0 && f <= 1).sort((x, y) => x - y)) if (!fr.length || (f - fr[fr.length - 1]) * LM >= 15) fr.push(f);
    // das letzte Stück reicht immer bis ans Ende (ein Wechsel kurz davor geht im Ende auf)
    if (fr[fr.length - 1] < 1) fr[fr.length - 1] = fr.length > 1 ? 1 : (fr.push(1), 0);
    if (fr[fr.length - 1] !== 1) fr[fr.length - 1] = 1;
    const pieceAtS = (St: Stretch, s: number) => {
      const i = St.ends.findIndex((e) => e >= s);
      return St.pieces[i < 0 ? St.pieces.length - 1 : i];
    };
    // Mittelstreifen: Abstand der Linien minus halbe Fahrbahnen und innere Seitenräume
    const wS = widths(S.pieces[0].profile), wT = widths(T.pieces[0].profile);
    const median = Math.max(0.5, Math.min(30, sep - wS.cw / 2 - wT.cw / 2 - wS.inner - wT.inner));
    const treesInside = [...S.pieces, ...T.pieces].some((p) => {
      const inner = p.profile.slice(0, p.profile.findIndex((s) => ['drive', 'bus', 'tram', 'bike', 'parking'].includes(s.type)));
      return inner.some((s) => s.planting === 'trees');
    });
    // Knoten an den Enden verschmelzen: Anfang von S mit Ende von T und umgekehrt
    const start = join(S.pieces[0].ids[0], T.pieces[T.pieces.length - 1].ids[T.pieces[T.pieces.length - 1].ids.length - 1]);
    const end = join(S.pieces[S.pieces.length - 1].ids[S.pieces[S.pieces.length - 1].ids.length - 1], T.pieces[0].ids[0]);
    /** Knoten an jeder Abschnittsgrenze */
    const bound = fr.map((_, k): Id => (k === 0 ? start : k === fr.length - 1 ? end : `dm(${key}@${k - 1})`));
    // Anschlüsse zwischen den Enden rücken auf die Mittellinie (nahe beieinander: ein Knoten)
    const own = new Set([...S.pieces, ...T.pieces]);
    const endSet = new Set<Id>([...endIds(S), ...endIds(T)]);
    const att: { s: number; id: Id }[] = [];
    const seen = new Set<Id>();
    for (const p of own)
      for (const id of p.ids) {
        if (endSet.has(id) || seen.has(id)) continue;
        seen.add(id);
        const outside = (users.get(id) ?? []).filter((q) => !own.has(q));
        if (!outside.length) continue;
        att.push({ s: nearest(mid, midCum, proj.fwd(coords.get(id)!)).s, id });
        for (const q of outside) q.dep = unite(q.dep, dep);
      }
    att.sort((x, y) => x.s - y.s || String(x.id).localeCompare(String(y.id)));
    const inner: { s: number; id: Id }[][] = fr.slice(1).map(() => []);
    let prev: { s: number; id: Id } | null = null;
    for (const x of att) {
      if (prev && x.s - prev.s < 3) {
        replace.set(x.id, prev.id);
        continue;
      }
      const k = fr.reduce((b, f, i) => (Math.abs(f * LM - x.s) < Math.abs(fr[b] * LM - x.s) ? i : b), 0);
      if (Math.abs(fr[k] * LM - x.s) < 1) {
        replace.set(x.id, bound[k]);
        prev = { s: fr[k] * LM, id: bound[k] };
        continue;
      }
      const i = Math.max(0, fr.findIndex((f) => f * LM > x.s) - 1);
      coords.set(x.id, proj.inv(at(mid, midCum, x.s)));
      inner[i].push(x);
      prev = x;
    }
    // je Abschnitt ein Stück: Gegenfahrbahn (gedreht) + Mittelstreifen + Fahrbahn
    for (let i = 0; i < fr.length - 1; i++) {
      const sMid = ((fr[i] + fr[i + 1]) / 2) * LS;
      const sp = pieceAtS(S, sMid);
      const tp = pieceAtS(T, nearest(T.line, T.cum, at(S.line, S.cum, sMid)).s);
      const strip = makeStrip('median', median);
      strip.planting = treesInside ? 'trees' : 'lawn';
      // innere Seitenräume beider Fahrbahnen gehen im Mittelstreifen auf
      const road = (p: Strip[]) => p.slice(p.findIndex((s) => ['drive', 'bus', 'tram', 'bike', 'parking'].includes(s.type)));
      const profile = [...reverseProfile(road(tp.profile)), strip, ...road(sp.profile)].map((s) => ({ ...s, id: uid() }));
      const a = fr[i] * LM, b = fr[i + 1] * LM;
      const endId = bound[i + 1];
      if (endId !== end) coords.set(endId, proj.inv(at(mid, midCum, b)));
      // Stützpunkte der Mittellinie, Anschlüsse eingereiht
      const row: { s: number; id: Id }[] = [...inner[i]];
      mid.forEach((q, j) => {
        const s = midCum[j];
        if (s <= a + 0.01 || s >= b - 0.01 || inner[i].some((x) => Math.abs(x.s - s) < 0.5)) return;
        const id = `dp(${key}@${i}.${j})`;
        coords.set(id, proj.inv(q));
        row.push({ s, id });
      });
      row.sort((x, y) => x.s - y.s);
      const ids = [bound[i], ...row.map((x) => x.id), endId];
      const pts = ids.map((id) => coords.get(id)!);
      const tags = { ...sp.tags };
      delete tags.oneway;
      added.push({ tags, ids, pts, profile, ways: [...new Set([...(sp.ways ?? []), ...(tp.ways ?? [])])], ...(dep ? { dep } : {}) });
    }
    for (const p of own) removed.add(p);
  }
  // übrige Stücke an die verschmolzenen Knoten hängen; Verbindungsstücke zwischen den Fahrbahnen entfallen
  const out: DualPiece[] = [];
  // auch die neuen Straßen: ein Knoten kann später (vom nächsten Paar) noch einmal verschmolzen worden sein
  for (const p of [...pieces, ...added]) {
    if (removed.has(p)) continue;
    // Schleifen über einen verschmolzenen Knoten fallen weg
    const ids: Id[] = [];
    const pos = new Map<Id, number>();
    for (const raw of p.ids) {
      const id = resolve(raw);
      const k = pos.get(id);
      if (k !== undefined) {
        for (const x of ids.splice(k + 1)) pos.delete(x);
        continue;
      }
      pos.set(id, ids.length);
      ids.push(id);
    }
    if (ids.length < 2) continue;
    out.push({ ...p, ids, pts: ids.map((id) => coords.get(id)!) });
  }
  return out;
}
