/**
 * Prototyp Fahrweg-Modell (docs/KREUZUNGSKONZEPT.md, Abschnitt 6, Schritt B2): Fahrwege von
 * Zufahrtsspur zu Ausfahrtsspur durch eine Kreuzung aus mehreren OSM-Knoten, und die Fläche als
 * Vereinigung der Spur- und Fahrwegbänder mit Inseln aus den umschlossenen Lücken. Noch nicht in
 * der App verdrahtet.
 */
import type { Feature, Polygon } from 'geojson';
import { contours, ringArea } from './gaps';
import { linePolygons, offsetPolyline, pointAt, slicePolyline, type Vec } from './geometry';
import { fitToLane, mainSign, stopSign, trafficLight, turnArrow, WHITE, yieldSign, type Shape } from './glyphs';
import { armRuleOf, defaultJunction, type FahrwegBend, type FahrwegRule, type FahrwegSettings, type JunctionSettings, type LngLat, type Strip, type Turn } from './model';
import { laneCurve, type EdgeDef, type LaneDef, type Network, type NodeDef } from './network';

export type Move = 'left' | 'straight' | 'right';

export interface Fahrweg {
  /** Zufahrt und Ausfahrt (Kanten-ID, Spurindex von rechts) */
  from: string;
  fromLane: number;
  to: string;
  toLane: number;
  move: Move;
  /** Kanten innen, in Fahrtrichtung */
  via: string[];
  /** Mittellinie (m), beginnt auf der Zufahrtsspur, endet auf der Ausfahrtsspur */
  pts: Vec[];
  width: number;
  /** Arme (`Straßenzug:a|b`) der Zufahrt und der Ausfahrt an ihrem Kreuzungsknoten */
  fromArm: string;
  toArm: string;
}

/** Arm einer Kante an ihrem Ende (Zufahrt) bzw. Anfang (Ausfahrt) */
const armIn = (e: EdgeDef) => `${e.roadId}:${e.forward ? 'b' : 'a'}`;
const armOut = (e: EdgeDef) => `${e.roadId}:${e.forward ? 'a' : 'b'}`;
/** Schlüssel einer Fahrbeziehung */
export const moveKeyOf = (f: Fahrweg) => `${f.fromArm}>${f.toArm}`;

const TURN_MOVES: Record<Turn, Move[]> = {
  straight: ['straight'],
  left: ['left'],
  right: ['right'],
  'left-straight': ['left', 'straight'],
  'right-straight': ['right', 'straight'],
  'left-right': ['left', 'right'],
  all: ['left', 'straight', 'right'],
};

const lengthOf = (pts: Vec[]) => pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);
const unit = (a: Vec, b: Vec): Vec => {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
};
/** Richtung am Ende bzw. Anfang (Sehne über 3 m) */
const dirEnd = (pts: Vec[]) => unit(pointAt(pts, Math.max(0, lengthOf(pts) - 3)).p, pts[pts.length - 1]);
const dirStart = (pts: Vec[]) => unit(pts[0], pointAt(pts, Math.min(3, lengthOf(pts))).p);
const angle = (a: Vec, b: Vec) => (Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1]) * 180) / Math.PI;
const carLanes = (e: EdgeDef) => e.lanes.filter((l) => l.cls === 'car');

/**
 * Fahrwege durch die Kreuzung aus den Knoten `inside` (Knoten-IDs des Spurnetzes): je Zufahrt die
 * Wege zu allen Ausfahrten ohne Kehre (kürzester je Ausfahrt), Spuren nach den Abbiegepfeilen der
 * Zufahrt, durchgehend über die inneren Kanten bis zur Ausfahrtsspur.
 */
export function fahrwegeDurch(net: Network, inside: Set<string>, stripOf: (id: string) => Strip | undefined, lead = 25): { fahrwege: Fahrweg[]; approaches: EdgeDef[]; exits: EdgeDef[] } {
  const out = new Map<string, EdgeDef[]>(), into = new Map<string, EdgeDef[]>();
  for (const e of net.edges) {
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
    (into.get(e.to) ?? into.set(e.to, []).get(e.to)!).push(e);
  }
  const nodeById = new Map([...net.nodes.values()].map((x) => [x.id, x]));
  const approaches = net.edges.filter((e) => inside.has(e.to) && !inside.has(e.from) && carLanes(e).length);
  const exits = net.edges.filter((e) => inside.has(e.from) && !inside.has(e.to) && carLanes(e).length);
  const fahrwege: Fahrweg[] = [];
  for (const a of approaches) {
    // Wege durch die Kreuzung: Tiefensuche über die inneren Kanten
    const best = new Map<string, { path: EdgeDef[]; len: number }>();
    const walk = (e: EdgeDef, path: EdgeDef[], len: number) => {
      for (const x of out.get(e.to) ?? []) {
        if ((x.segId === e.segId && x.forward !== e.forward) || !carLanes(x).length || path.includes(x)) continue;
        if (!inside.has(x.to)) {
          const old = best.get(x.id);
          if (!old || len < old.len) best.set(x.id, { path: [...path, x], len });
        } else if (path.length < 12) walk(x, [...path, x], len + carLanes(x)[0].length);
      }
    };
    walk(a, [a], 0);
    const lanesA = carLanes(a);
    const endDir = dirEnd(lanesA[0].shape);
    const moves: { path: EdgeDef[]; move: Move }[] = [];
    for (const { path } of best.values()) {
      const x = path[path.length - 1];
      const turn = angle(endDir, dirStart(carLanes(x)[0].shape));
      // keine Kehre über die Kreuzung
      if (Math.abs(turn) > 150) continue;
      moves.push({ path, move: turn > 35 ? 'left' : turn < -35 ? 'right' : 'straight' });
    }
    const n = lanesA.length;
    const allowed = (l: LaneDef, k: number): Set<Move> => {
      const t = stripOf(l.stripId)?.turn;
      if (t) return new Set(TURN_MOVES[t]);
      if (n === 1) return new Set(['left', 'straight', 'right']);
      const s = new Set<Move>(['straight']);
      if (k === 0) s.add('right');
      if (k === n - 1) s.add('left');
      // nur abbiegen möglich: alle Spuren
      if (!moves.some((m) => m.move === 'straight')) s.add(k < n / 2 ? 'right' : 'left');
      return s;
    };
    for (const { path, move } of moves) {
      const L = lanesA.map((l, k) => ({ l, k })).filter(({ l, k }) => allowed(l, k).has(move));
      if (!L.length) continue;
      // Spuren je Kante: geradeaus die seitlich nächsten, beim Abbiegen am Rand der Abbiegerichtung
      let cur = L.map(({ l }) => l);
      const lanesOn: LaneDef[][] = [cur];
      for (let j = 1; j < path.length; j++) lanesOn.push((cur = pickLanes(cur, carLanes(path[j]), move)));
      const group: { f: Fahrweg; inLane: LaneDef; outLane: LaneDef }[] = [];
      L.forEach(({ l }, i) => {
        const core = lanesOn.map((ls, j) => ({ edge: path[j], lane: ls[i] }));
        // davor und dahinter über Durchgangsknoten bis `lead` Meter (nicht ins Bauwerk)
        const fits = (x: LaneDef) => {
          const t = stripOf(x.stripId)?.turn;
          return !t || TURN_MOVES[t].includes(move);
        };
        const up = walkPass(core[0], lead, into, nodeById, false, fits);
        const down = walkPass(core[core.length - 1], lead, out, nodeById, true);
        const pts = joinLanes([...up, ...core, ...down], up.length, up.length + core.length - 1, lead);
        const x = path[path.length - 1];
        const f: Fahrweg = { from: a.id, fromLane: l.index, to: x.id, toLane: core[core.length - 1].lane.index, move, via: path.slice(1, -1).map((e) => e.id), pts, width: l.width, fromArm: armIn(a), toArm: armOut(x) };
        fahrwege.push(f);
        group.push({ f, inLane: l, outLane: core[core.length - 1].lane });
      });
      parallelize(group, move);
    }
  }
  separateOpposite(fahrwege);
  mergeEarly(fahrwege);
  return { fahrwege, approaches, exits };
}

/**
 * Mehrspurige Fahrbeziehung: in der Kreuzung (vom Ende der Zufahrtsspur bis zum Anfang der
 * Ausfahrtsspur) laufen die Spuren parallel zur Leitspur (Innenseite der Kurve), mit dem
 * Spurabstand von der Zufahrt, sanft auf den der Ausfahrt übergehend.
 */
function parallelize(group: { f: Fahrweg; inLane: LaneDef; outLane: LaneDef }[], move: Move): void {
  if (group.length < 2) return;
  const ref = move === 'left' ? group[group.length - 1] : group[0];
  const span = (g: (typeof group)[number]) => {
    const pts = g.f.pts;
    const s0 = nearestOn(pts, g.inLane.shape[g.inLane.shape.length - 1]).s;
    const s1 = nearestOn(pts, g.outLane.shape[0]).s;
    return [s0, Math.max(s0 + 1, s1)];
  };
  const [r0, r1] = span(ref);
  const inner = slicePolyline(ref.f.pts, r0, r1);
  const IL = lengthOf(inner);
  if (IL < 4) return;
  // seitlicher Abstand zur Leitspur am Anfang und Ende (links +)
  const lat = (p: Vec, q: Vec, t: Vec) => t[0] * (p[1] - q[1]) - t[1] * (p[0] - q[0]);
  for (const g of group) {
    if (g === ref) continue;
    const a = pointAt(inner, 0), b = pointAt(inner, IL);
    const dIn = lat(g.inLane.shape[g.inLane.shape.length - 1], a.p, a.t);
    const dOut = lat(g.outLane.shape[0], b.p, b.t);
    const [s0, s1] = span(g);
    const L = lengthOf(g.f.pts);
    const n = Math.max(2, Math.ceil(IL) + 1);
    const mid = Array.from({ length: n }, (_, i) => {
      const s = (i * IL) / (n - 1);
      const { p, t } = pointAt(inner, s);
      const u = s / IL, d = dIn + (dOut - dIn) * u * u * (3 - 2 * u);
      return [p[0] - t[1] * d, p[1] + t[0] * d] as Vec;
    });
    g.f.pts = smoothLine([...slicePolyline(g.f.pts, 0, s0), ...mid, ...slicePolyline(g.f.pts, s1, L)], 2.5);
  }
}

/**
 * Einfädeln, sobald sich zwei Fahrwege auf dieselbe Ausfahrtsspur treffen: ab dem ersten Punkt,
 * an dem sie bis zum Ende höchstens gut eine Spurbreite auseinander bleiben, schwenkt der
 * kurvigere auf den anderen ein (über 10 m) und folgt ihm — keine zusätzliche Spur daneben.
 */
function mergeEarly(fw: Fahrweg[]): void {
  const turnOf = (pts: Vec[], s0: number) => {
    // Richtungsänderung ab Lage s0 bis zum Ende (Grad)
    const L = lengthOf(pts);
    let acc = 0, prev: number | null = null;
    for (let s = s0; s + 2 <= L; s += 2) {
      const a = pointAt(pts, s).p, b = pointAt(pts, s + 2).p;
      const h = Math.atan2(b[1] - a[1], b[0] - a[0]);
      if (prev !== null) {
        let d = h - prev;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d < -Math.PI) d += 2 * Math.PI;
        acc += Math.abs(d);
      }
      prev = h;
    }
    return (acc * 180) / Math.PI;
  };
  for (let i = 0; i < fw.length; i++)
    for (let j = i + 1; j < fw.length; j++) {
      const [A, B] = [fw[i], fw[j]];
      if (A.to !== B.to || A.toLane !== B.toLane || A.from === B.from) continue;
      // Treffpunkt auf B: ab hier bleibt A nah
      const LB = lengthOf(B.pts);
      const lim = 1.15 * Math.max(A.width, B.width);
      let meetB: number | null = null;
      for (let s = LB; s >= 0; s -= 1) {
        if (nearestOn(A.pts, pointAt(B.pts, s).p).d > lim) break;
        meetB = s;
      }
      if (meetB === null || LB - meetB < 3) continue;
      const meetA = nearestOn(A.pts, pointAt(B.pts, meetB).p).s;
      // der kurvigere fädelt ein
      const [J, M, sJ, sM] = turnOf(B.pts, meetB) >= turnOf(A.pts, meetA) ? [B, A, meetB, meetA] : [A, B, meetA, meetB];
      const LM = lengthOf(M.pts), blend = Math.min(10, LM - sM);
      if (blend < 1) continue;
      const head = slicePolyline(J.pts, 0, sJ);
      const mid: Vec[] = [];
      for (let k = 1; k <= Math.ceil(blend); k++) {
        const u = Math.min(1, k / Math.ceil(blend)), w = u * u * (3 - 2 * u);
        const pj = pointAt(J.pts, Math.min(lengthOf(J.pts), sJ + u * blend)).p, pm = pointAt(M.pts, sM + u * blend).p;
        mid.push([pj[0] * (1 - w) + pm[0] * w, pj[1] * (1 - w) + pm[1] * w]);
      }
      J.pts = [...head, ...mid, ...slicePolyline(M.pts, sM + blend, LM).slice(1)];
    }
}

/**
 * Gegenverkehr auseinanderhalten: wo sich Fahrwege der Gegenrichtung überdecken (im Import
 * zusammengelegte Knoten ziehen Richtungsfahrbahnen aufeinander zu), weichen beide nach rechts
 * aus, bis 3 m Mittelstreifen bleiben (mehr als das Schließen der Fläche füllt); nebeneinander fahrende Fahrwege derselben Richtung weichen mit.
 */
function separateOpposite(fw: Fahrweg[], gap = 3): void {
  const smp = fw.map((f) => {
    const L = lengthOf(f.pts);
    const n = Math.max(2, Math.round(L) + 1);
    return Array.from({ length: n }, (_, i) => pointAt(f.pts, (i * L) / (n - 1)));
  });
  const push = smp.map((ss) => new Array<number>(ss.length).fill(0));
  fw.forEach((f, i) =>
    smp[i].forEach(({ p, t }, k) => {
      fw.forEach((g, j) => {
        if (i === j) return;
        const h = nearestOn(g.pts, p);
        const tg = pointAt(g.pts, h.s).t;
        // nur Gegenverkehr (nahezu entgegengesetzt), der links liegt; Kreuzen regeln Konfliktpunkte
        if (t[0] * tg[0] + t[1] * tg[1] > -0.9) return;
        const q = pointAt(g.pts, h.s).p;
        if (t[0] * (q[1] - p[1]) - t[1] * (q[0] - p[0]) <= 0) return;
        const def = (f.width + g.width) / 2 + gap - h.d;
        if (def > 0) push[i][k] = Math.max(push[i][k], def / 2);
      });
    }),
  );
  // nebeneinander in gleicher Richtung: gemeinsam ausweichen
  for (let it = 0; it < 2; it++)
    fw.forEach((f, i) =>
      smp[i].forEach(({ p, t }, k) => {
        fw.forEach((g, j) => {
          if (i === j) return;
          const h = nearestOn(g.pts, p);
          if (h.d > f.width * 1.2) return;
          const tg = pointAt(g.pts, h.s).t;
          if (t[0] * tg[0] + t[1] * tg[1] < 0.9) return;
          const kk = Math.min(push[j].length - 1, Math.round((h.s / Math.max(1e-6, lengthOf(g.pts))) * (push[j].length - 1)));
          push[i][k] = Math.max(push[i][k], push[j][kk]);
        });
      }),
    );
  fw.forEach((f, i) => {
    const raw = push[i];
    if (!raw.some((v) => v > 0)) return;
    // sanft: erst größter Wert über ±4 m, dann Mittel über ±8 m
    const mx = raw.map((_, k) => Math.max(...raw.slice(Math.max(0, k - 4), k + 5)));
    const sm = mx.map((_, k) => {
      const a = Math.max(0, k - 8), b = Math.min(mx.length, k + 9);
      return mx.slice(a, b).reduce((acc, v) => acc + v, 0) / (b - a);
    });
    f.pts = smp[i].map(({ p, t }, k) => [p[0] + t[1] * sm[k], p[1] - t[0] * sm[k]] as Vec);
  });
}

/** ab diesem Winkel (Grad) ist ein Übergang Abbiegen, sonst geradeaus */
const TURN_DEG = 25;
const dist = (p: Vec, q: Vec) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const extendEnd = (pts: Vec[], d: number): Vec[] => {
  const t = dirEnd(pts), e = pts[pts.length - 1];
  return [...pts, [e[0] + t[0] * d, e[1] + t[1] * d]];
};
const extendStart = (pts: Vec[], d: number): Vec[] => {
  const t = dirStart(pts), s = pts[0];
  return [[s[0] - t[0] * d, s[1] - t[1] * d], ...pts];
};

/** Spuren der nächsten Kante für die Spuren `prev` (Reihenfolge von rechts bleibt) */
function pickLanes(prev: LaneDef[], cands: LaneDef[], move: Move): LaneDef[] {
  const k = prev.length, m = cands.length;
  if (m < k) return prev.map((_, i) => cands[Math.round((i * (m - 1)) / Math.max(1, k - 1))]);
  const din = dirEnd(prev[0].shape);
  const turn = Math.abs(angle(din, dirStart(cands[0].shape))) >= TURN_DEG;
  if (turn && move === 'left') return cands.slice(m - k);
  if (turn && move === 'right') return cands.slice(0, k);
  // geradeaus: Block mit dem kleinsten seitlichen Versatz
  const p0 = prev[0].shape[prev[0].shape.length - 1];
  const lat = (p: Vec) => (p[0] - p0[0]) * -din[1] + (p[1] - p0[1]) * din[0];
  const pl = prev.map((l) => lat(l.shape[l.shape.length - 1]));
  const cl = cands.map((l) => lat(l.shape[0]));
  let best = 0, cost = Infinity;
  for (let b = 0; b + k <= m; b++) {
    const c = pl.reduce((acc, v, i) => acc + Math.abs(cl[b + i] - v), 0);
    if (c < cost) (cost = c), (best = b);
  }
  return cands.slice(best, best + k);
}

/** Länge ab Anfang von `line`, ab der sie neben allen Spuren `road` liegt (höchstens 70 % der Länge) */
function clearance(line: Vec[], road: { pts: Vec[]; w: number }[], half: number): number {
  const L = lengthOf(line);
  for (let s = 0; s <= L * 0.7; s += 0.5) {
    const p = pointAt(line, s).p;
    if (road.every((r) => nearestOn(r.pts, p).d > r.w / 2 + half + 0.2)) return s;
  }
  return L * 0.7;
}

interface Piece {
  edge: EdgeDef;
  lane: LaneDef;
}

/** über Durchgangsknoten vor (bzw. nach) der Kante weiter, bis `need` Meter, nicht über einen Ebenenwechsel */
function walkPass(from: Piece, need: number, adj: Map<string, EdgeDef[]>, nodeById: Map<string, NodeDef>, forward: boolean, fits: (l: LaneDef) => boolean = () => true): Piece[] {
  const res: Piece[] = [];
  let got = from.lane.length, cur = from;
  while (got < need) {
    const node = nodeById.get(forward ? cur.edge.to : cur.edge.from);
    if (node?.kind !== 'pass') break;
    const nx = (adj.get(node.id) ?? []).find((x) => x.segId !== cur.edge.segId && carLanes(x).length);
    if (!nx || nx.level !== cur.edge.level) break;
    const p = forward ? cur.lane.shape[cur.lane.shape.length - 1] : cur.lane.shape[0];
    const end = (l: LaneDef) => (forward ? l.shape[0] : l.shape[l.shape.length - 1]);
    // seitlich nächste Spur; fast gleich nah: die mit passendem Pfeil, sonst die rechte
    const ls = carLanes(nx);
    const dmin = Math.min(...ls.map((l) => dist(end(l), p)));
    const near = ls.filter((l) => dist(end(l), p) <= dmin + 0.5);
    const lane = near.find(fits) ?? near[0];
    cur = { edge: nx, lane };
    if (forward) res.push(cur);
    else res.unshift(cur);
    got += lane.length;
  }
  return res;
}

/**
 * Gerader Abschnitt aus Spurstücken: an jeder Grenze wird von der alten zur neuen Spur
 * übergeblendet (beide gerade verlängert), über eine Verziehung von 1:8 (6–40 m) — vor der
 * Grenze, wenn Spuren dazukommen (die volle Spur beginnt dort), danach, wenn welche wegfallen.
 * Außerhalb der Verziehungen liegt der Weg genau auf den Spuren.
 */
function runLine(shapes: Vec[][], counts: number[]): { pts: Vec[]; ends: number[] } {
  const lens = shapes.map(lengthOf);
  const starts: number[] = [];
  let total = 0;
  for (const L of lens) starts.push(total), (total += L);
  const ends = starts.map((s0, k) => s0 + lens[k]);
  /** Punkt der Spur k bei Lage u, vor und hinter dem Stück gerade verlängert */
  const at = (k: number, u: number): Vec => {
    const sh = shapes[k], L = lens[k];
    if (u < 0) {
      const t = dirStart(sh);
      return [sh[0][0] + t[0] * u, sh[0][1] + t[1] * u];
    }
    if (u > L) {
      const t = dirEnd(sh), e = sh[sh.length - 1];
      return [e[0] + t[0] * (u - L), e[1] + t[1] * (u - L)];
    }
    return pointAt(sh, u).p;
  };
  const wins = shapes.slice(1).map((sh, j) => {
    const k = j + 1, b = starts[k];
    const e = shapes[k - 1][shapes[k - 1].length - 1], t = dirEnd(shapes[k - 1]);
    const d = Math.abs(t[0] * (sh[0][1] - e[1]) - t[1] * (sh[0][0] - e[0]));
    const T = Math.min(40, Math.max(6, d * 8));
    const kind = Math.sign(counts[k] - counts[k - 1]);
    const a = Math.max(0, kind > 0 ? b - T : kind < 0 ? b : b - T / 2);
    return { k, a, z: Math.min(total, Math.max(a + 0.1, a + T)) };
  });
  const m = Math.max(2, Math.ceil(total) + 1);
  const pts = Array.from({ length: m }, (_, i) => {
    const s = (i * total) / (m - 1);
    let q = at(0, s);
    for (const { k, a, z } of wins) {
      const u = Math.max(0, Math.min(1, (s - a) / (z - a)));
      const w = u * u * (3 - 2 * u);
      if (w <= 0) continue;
      const r = at(k, s - starts[k]);
      q = [q[0] * (1 - w) + r[0] * w, q[1] * (1 - w) + r[1] * w];
    }
    return q;
  });
  return { pts, ends };
}

/**
 * Spurstücke zu einem Fahrweg verbinden. Gerade Abschnitte mit langen Verziehungen (runLine).
 * Abbiegen: beide Seiten zurück, bis sie neben der anderen Fahrbahn liegen (Rampen hängen in OSM
 * in der Mitte der Hauptfahrbahn), dann ein weiter Bogen. Endet die Ausfahrt kurz hinter dem
 * Einfädeln (Tunnelportal), wird sie für den Bogen gerade verlängert und am Ende abgeschnitten.
 * Vor der Zufahrt und hinter der Ausfahrt nur `lead` Meter. Zuletzt geglättet.
 */
function joinLanes(seq: Piece[], entry: number, exit: number, lead: number): Vec[] {
  const n = seq.length;
  const turnAt = seq.slice(0, -1).map((a, i) => Math.abs(angle(dirEnd(a.lane.shape), dirStart(seq[i + 1].lane.shape))) >= TURN_DEG);
  const runs: { from: number; to: number; pts: Vec[]; ends: number[] }[] = [];
  for (let i0 = 0, i = 0; i < n; i++)
    if (i === n - 1 || turnAt[i]) {
      runs.push({ from: i0, to: i, ...runLine(seq.slice(i0, i + 1).map((p) => p.lane.shape), seq.slice(i0, i + 1).map((p) => carLanes(p.edge).length)) });
      i0 = i + 1;
    }
  const first = runs[0], last = runs[runs.length - 1];
  const endOf = (r: (typeof runs)[number], i: number) => (i < r.from ? 0 : r.ends[Math.min(r.ends.length - 1, i - r.from)]);
  const cutS = runs.map(() => 0), cutE = runs.map(() => 0);
  if (first.to >= entry) cutS[0] = Math.max(0, endOf(first, entry) - lead);
  let clipAt: Vec | null = null;
  if (runs.length > 1 && lengthOf(last.pts) < 20) {
    clipAt = last.pts[last.pts.length - 1];
    last.pts = extendEnd(last.pts, 25 - lengthOf(last.pts));
  } else if (last.from <= exit) cutE[runs.length - 1] = Math.max(0, lengthOf(last.pts) - (endOf(last, exit - 1) + lead));
  for (let k = 0; k + 1 < runs.length; k++) {
    const [a, b] = [seq[runs[k].to], seq[runs[k + 1].from]];
    const [pa, pb] = [runs[k].pts, runs[k + 1].pts];
    const th = Math.abs(angle(dirEnd(pa), dirStart(pb)));
    const r = Math.min(15, 12 * Math.tan((th * Math.PI) / 360));
    const outRoad = carLanes(a.edge).map((l) => ({ pts: extendEnd(l.shape, 30), w: l.width }));
    const inRoad = carLanes(b.edge).map((l) => ({ pts: extendStart(l.shape, 30), w: l.width }));
    cutS[k + 1] = Math.max(cutS[k + 1], r, clearance(pb, outRoad, b.lane.width / 2));
    cutE[k] = Math.max(cutE[k], r, clearance(pa.slice().reverse(), inRoad, a.lane.width / 2));
  }
  let out: Vec[] = [];
  let prev: Vec[] | null = null;
  runs.forEach((r, k) => {
    const L = lengthOf(r.pts);
    if (L - cutE[k] - cutS[k] <= 0.5) return;
    const part = slicePolyline(r.pts, cutS[k], L - cutE[k]);
    if (prev) out.push(...laneCurve(prev[prev.length - 1], dirEnd(prev), part[0], dirStart(part), 3).slice(1, -1));
    out.push(...part);
    prev = part;
  });
  out = smoothLine(smoothLine(out), 8);
  if (clipAt) out = slicePolyline(out, 0, nearestOn(out, clipAt).s);
  return out;
}

/** gleichmäßig abtasten und gleitend mitteln (Enden bleiben) */
function smoothLine(pts: Vec[], win = 2.5, step = 0.5): Vec[] {
  const L = lengthOf(pts);
  if (L < 1) return pts;
  const n = Math.max(2, Math.round(L / step) + 1);
  const res = Array.from({ length: n }, (_, i) => pointAt(pts, (i * L) / (n - 1)).p);
  const k = Math.max(1, Math.round(win / (L / (n - 1))));
  return res.map((p, i) => {
    const kk = Math.min(k, i, n - 1 - i);
    let x = 0, y = 0;
    for (let j = i - kk; j <= i + kk; j++) (x += res[j][0]), (y += res[j][1]);
    return [x / (2 * kk + 1), y / (2 * kk + 1)] as Vec;
  });
}

// ---- Fläche aus Bändern ----------------------------------------------------------------

/** Raster der Fläche: 0 außen, 1 Asphalt, 2 Grüninsel, 3 gepflasterte Insel, 4 Bordstein Insel, 5 Bordstein außen */
export interface BandRaster {
  x0: number;
  y0: number;
  cell: number;
  W: number;
  H: number;
  cls: Uint8Array;
  islands: { area: number; kind: 'green' | 'paved'; center: Vec }[];
}

export interface BandOptions {
  /** Schließen kleiner Kerben am Rand (m) */
  close: number;
  /** kleinere Lücken werden Asphalt (m²) */
  minHole: number;
  /** schmalere Lücken werden Asphalt (m, halbe Breite) */
  minHalf: number;
  /** ab dieser Fläche Grün statt Pflaster (m²) */
  green: number;
  /** Bordsteinbreite (m) */
  curb: number;
}

const DEFAULTS: BandOptions = { close: 1.2, minHole: 8, minHalf: 0.6, green: 40, curb: 0.3 };

/** Abstand je Zelle zur nächsten Zelle mit `src` (Zellen, Fasen 3-4) */
function chamfer(src: Uint8Array, W: number, H: number): Float32Array {
  const INF = 1e9;
  const d = new Float32Array(W * H);
  for (let i = 0; i < d.length; i++) d[i] = src[i] ? 0 : INF;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 3);
      if (y > 0) {
        v = Math.min(v, d[i - W] + 3);
        if (x > 0) v = Math.min(v, d[i - W - 1] + 4);
        if (x < W - 1) v = Math.min(v, d[i - W + 1] + 4);
      }
      d[i] = v;
    }
  for (let y = H - 1; y >= 0; y--)
    for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x;
      let v = d[i];
      if (x < W - 1) v = Math.min(v, d[i + 1] + 3);
      if (y < H - 1) {
        v = Math.min(v, d[i + W] + 3);
        if (x < W - 1) v = Math.min(v, d[i + W + 1] + 4);
        if (x > 0) v = Math.min(v, d[i + W - 1] + 4);
      }
      d[i] = v;
    }
  for (let i = 0; i < d.length; i++) d[i] /= 3;
  return d;
}

/**
 * Bänder (Mittellinie, Breite) im Ausschnitt `box` (m) rastern und vereinigen; kleine Kerben am
 * Rand schließen, umschlossene Lücken je nach Größe zu Asphalt oder Insel machen.
 */
export function bandRaster(bands: { pts: Vec[]; width: number; flat?: boolean }[], box: [number, number, number, number], cell: number, opts: Partial<BandOptions> = {}): BandRaster {
  const o = { ...DEFAULTS, ...opts };
  const [x0, y0, x1, y1] = box;
  const W = Math.ceil((x1 - x0) / cell), H = Math.ceil((y1 - y0) / cell);
  const fill = new Uint8Array(W * H);
  for (const b of bands) {
    const r = b.width / 2;
    const last = b.pts.length - 1;
    for (let k = 1; k <= last; k++) {
      const [a, c] = [b.pts[k - 1], b.pts[k]];
      const gx0 = Math.max(0, Math.floor((Math.min(a[0], c[0]) - r - x0) / cell)), gx1 = Math.min(W - 1, Math.ceil((Math.max(a[0], c[0]) + r - x0) / cell));
      const gy0 = Math.max(0, Math.floor((Math.min(a[1], c[1]) - r - y0) / cell)), gy1 = Math.min(H - 1, Math.ceil((Math.max(a[1], c[1]) + r - y0) / cell));
      const dx = c[0] - a[0], dy = c[1] - a[1], ll = dx * dx + dy * dy || 1;
      for (let gy = gy0; gy <= gy1; gy++)
        for (let gx = gx0; gx <= gx1; gx++) {
          const px = x0 + (gx + 0.5) * cell, py = y0 + (gy + 0.5) * cell;
          const raw = ((px - a[0]) * dx + (py - a[1]) * dy) / ll;
          // gerade Enden: nicht über Anfang und Ende hinaus
          if (b.flat && ((k === 1 && raw < 0) || (k === last && raw > 1))) continue;
          const t = Math.max(0, Math.min(1, raw));
          if (Math.hypot(a[0] + t * dx - px, a[1] + t * dy - py) <= r) fill[gy * W + gx] = 1;
        }
    }
  }
  // Schließen: erweitern, dann wieder abtragen
  const R = o.close / cell;
  const out1 = chamfer(fill, W, H);
  const grown = new Uint8Array(W * H);
  for (let i = 0; i < grown.length; i++) grown[i] = out1[i] <= R ? 1 : 0;
  const back = new Uint8Array(W * H);
  for (let i = 0; i < back.length; i++) back[i] = grown[i] ? 0 : 1;
  const inn = chamfer(back, W, H);
  const asphalt = new Uint8Array(W * H);
  for (let i = 0; i < asphalt.length; i++) asphalt[i] = fill[i] || inn[i] > R ? 1 : 0;
  // außen: vom Rand des Ausschnitts erreichbar
  const outside = new Uint8Array(W * H);
  const stack: number[] = [];
  const seed = (i: number) => {
    if (!asphalt[i] && !outside[i]) (outside[i] = 1), stack.push(i);
  };
  for (let x = 0; x < W; x++) seed(x), seed((H - 1) * W + x);
  for (let y = 0; y < H; y++) seed(y * W), seed(y * W + W - 1);
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % W, y = (i - x) / W;
    if (x > 0) seed(i - 1);
    if (x < W - 1) seed(i + 1);
    if (y > 0) seed(i - W);
    if (y < H - 1) seed(i + W);
  }
  // umschlossene Lücken: klein oder schmal = Asphalt, sonst Insel
  const toAsphalt = chamfer(asphalt, W, H);
  const cls = new Uint8Array(W * H);
  const seen = new Uint8Array(W * H);
  const islands: BandRaster['islands'] = [];
  for (let i = 0; i < cls.length; i++) if (asphalt[i]) cls[i] = 1;
  for (let i0 = 0; i0 < cls.length; i0++) {
    if (asphalt[i0] || outside[i0] || seen[i0]) continue;
    const comp: number[] = [];
    let half = 0, sx = 0, sy = 0;
    const st = [i0];
    seen[i0] = 1;
    while (st.length) {
      const i = st.pop()!;
      comp.push(i);
      half = Math.max(half, toAsphalt[i]);
      const x = i % W, y = (i - x) / W;
      sx += x;
      sy += y;
      for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1])
        if (j >= 0 && !asphalt[j] && !seen[j]) (seen[j] = 1), st.push(j);
    }
    const area = comp.length * cell * cell;
    if (area < o.minHole || half * cell < o.minHalf) {
      for (const i of comp) cls[i] = 1;
      continue;
    }
    const kind = area >= o.green ? 'green' : 'paved';
    for (const i of comp) cls[i] = toAsphalt[i] * cell <= o.curb ? 4 : kind === 'green' ? 2 : 3;
    islands.push({ area, kind, center: [x0 + (sx / comp.length + 0.5) * cell, y0 + (sy / comp.length + 0.5) * cell] });
  }
  for (let i = 0; i < cls.length; i++) if (outside[i] && toAsphalt[i] * cell <= o.curb) cls[i] = 5;
  return { x0, y0, cell, W, H, cls, islands };
}

/** Lage (m entlang pts) und Abstand des nächsten Punkts der Linie zu q */
export function nearestOn(pts: Vec[], q: Vec): { s: number; d: number } {
  let best = { s: 0, d: Infinity }, acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1], ll = dx * dx + dy * dy;
    const t = ll ? Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / ll)) : 0;
    const d = Math.hypot(a[0] + t * dx - q[0], a[1] + t * dy - q[1]);
    if (d < best.d) best = { s: acc + t * Math.sqrt(ll), d };
    acc += Math.sqrt(ll);
  }
  return best;
}

// ---- Fahrweg-Kreuzung in der App ------------------------------------------------------

/** Teilstücke verschieben: weicher Buckel (Kosinus) um die Lage jeder Verschiebung */
export function bendLine(pts: Vec[], bends: FahrwegBend[] | undefined): Vec[] {
  if (!bends?.length) return pts;
  const L = lengthOf(pts);
  const n = Math.max(2, Math.ceil(L) + 1);
  return Array.from({ length: n }, (_, i) => {
    const s = (i * L) / (n - 1);
    const p = pointAt(pts, s).p;
    let x = p[0], y = p[1];
    for (const b of bends) {
      const w = bendWeight(Math.abs(s - b.at * L), b);
      if (w <= 0) continue;
      x += b.dx * w;
      y += b.dy * w;
    }
    return [x, y] as Vec;
  });
}

/** Gewicht einer Verschiebung im Abstand d (m) von ihrer Mitte: Plateau, dann weicher Übergang */
export function bendWeight(d: number, b: { reach: number; flat?: number }): number {
  const f = b.flat ?? 0;
  if (d <= f) return 1;
  const u = (d - f) / Math.max(1, b.reach);
  return u >= 1 ? 0 : 0.5 * (1 + Math.cos(Math.PI * u));
}

/** Fahrweg für den Editor (Länge/Breite) */
export interface FahrwegPath {
  move: string;
  lane: number;
  width: number;
  /** wie gezeichnet (mit Verschiebungen) und ohne */
  pts: LngLat[];
  auto: LngLat[];
  /** Haltlinie (Lage) bzw. keine */
  stop?: LngLat;
  /** in der Kreuzung: vom Ende der Zufahrt bis zum Anfang der Ausfahrt (Anteile 0…1) */
  span: [number, number];
}

/** Haltlinie einer Gruppe (Zufahrt und Regel) bzw. einer Fahrbeziehung mit eigener Haltlinie */
export interface FahrwegStop {
  group: string;
  /** Fahrbeziehung mit eigener Haltlinie */
  move?: string;
  rule: FahrwegRule;
  /** Griff: Haltlinie auf der rechten Spur */
  p: LngLat;
  /** Bezugsspur wie gezeichnet und deren Länge; Ende der Zufahrt darauf (m); Länge ohne Verschiebung */
  ref: LngLat[];
  drawn: number;
  sIn: number;
  length: number;
}

/** Fahrbeziehung für Editor und Inspektor */
export interface FahrwegMoveInfo {
  key: string;
  label: string;
  lanes: number;
  rule: FahrwegRule;
  /** Regelung ohne eigene Angabe (aus OSM bzw. den Einstellungen der Knoten) */
  auto: FahrwegRule;
  /** Haltlinie als Anteil 0…1 (wie gezeichnet) */
  stop: number;
  edited: boolean;
  /** Gruppe der Haltlinie */
  group: string;
  ownStop: boolean;
}

export interface FahrwegBuild {
  surfaces: Feature<Polygon>[];
  markings: Feature<Polygon>[];
  decor: Feature<Polygon>[];
  paths: FahrwegPath[];
  moves: FahrwegMoveInfo[];
  stops: FahrwegStop[];
  /** Inseln (Fläche m², Art) — für Prüfungen */
  islands: { area: number; kind: 'green' | 'paved' }[];
}

const COLORS = { asphalt: '#3f4145', green: '#5f7046', paved: '#b9b3a8', curb: '#ece4d8' };
const LEAD = 45;

/**
 * Fahrweg-Kreuzung bauen: Fahrwege durch die Knoten `inside` (Spurnetz ohne Bereiche), eigene
 * Verschiebungen und Regelung je Fahrbeziehung, Fläche aus den Bändern (Raster, Ränder geglättet),
 * Spurlinien, Leitlinien, Halt- und Wartelinien, Pfeile, Schilder und Ampeln. Ausgabe in
 * Länge/Breite, Eigenschaft `node` = Schlüssel der Kreuzung (Auswahl in der Karte).
 */
/** Fahrwege einer Kreuzung (unabhängig von den Einstellungen; teuer, zum Zwischenspeichern) */
export const fahrwegeKreuzung = (net: Network, inside: Set<string>, stripOf: (id: string) => Strip | undefined) => fahrwegeDurch(net, inside, stripOf, LEAD);

export function buildFahrwegKreuzung(
  net: Network,
  inside: Set<string>,
  stripOf: (id: string) => Strip | undefined,
  fs: FahrwegSettings,
  junctions: Record<string, JunctionSettings>,
  key: string,
  nameOf: (roadId: string) => string,
  cell = 0.2,
  durch?: ReturnType<typeof fahrwegeKreuzung>,
): FahrwegBuild {
  const { fahrwege, approaches, exits } = durch ?? fahrwegeKreuzung(net, inside, stripOf);
  const edgeById = new Map(net.edges.map((e) => [e.id, e]));
  const nodeById = new Map([...net.nodes.values()].map((x) => [x.id, x]));
  const ll = (p: Vec) => net.toLngLat(p);
  const out: FahrwegBuild = { surfaces: [], markings: [], decor: [], paths: [], moves: [], stops: [], islands: [] };
  if (!fahrwege.length) return out;
  const push = (list: Feature<Polygon>[], ring: Vec[], color: string, rank: number, kind: string, extra: Record<string, unknown> = {}) => {
    if (ring.length < 3) return;
    const r = ring.map(ll);
    list.push({ type: 'Feature', properties: { node: key, color, rank, kind, ...extra }, geometry: { type: 'Polygon', coordinates: [[...r, r[0]]] } });
  };

  // ohne Verschiebung: Ende der Zufahrt und Anfang der Ausfahrt, Haltlinie und Regel aus den Knoten
  const laneOf = (eid: string, idx: number) => edgeById.get(eid)!.lanes.find((l) => l.index === idx)!;
  const auto = fahrwege.map((f) => {
    const L = lengthOf(f.pts);
    const sIn = nearestOn(f.pts, laneOf(f.from, f.fromLane).shape.at(-1)!).s;
    const sOut = nearestOn(f.pts, laneOf(f.to, f.toLane).shape[0]).s;
    // erste Haltlinie entlang des Wegs (OSM-Ampel bzw. Schild am Knoten dahinter)
    let stop = Math.max(0, sIn - 1), rule: FahrwegRule | null = null;
    for (const eid of [f.from, ...f.via]) {
      const e = edgeById.get(eid)!;
      const node = nodeById.get(e.to);
      const st = node ? junctions[node.key] : undefined;
      const arm = armIn(e);
      const d = st?.stopAt?.[arm];
      if (d === undefined) continue;
      const lane = e.lanes.find((l) => l.cls === 'car')!;
      const p = pointAt(lane.shape, Math.max(0, lane.length - d)).p;
      stop = nearestOn(f.pts, p).s;
      rule = ruleOf(armRuleOf({ ...defaultJunction(), ...st }, arm, false));
      break;
    }
    if (!rule) {
      const n0 = nodeById.get(edgeById.get(f.from)!.to);
      rule = ruleOf(armRuleOf({ ...defaultJunction(), ...(n0 ? junctions[n0.key] : {}) }, f.fromArm, false));
    }
    return { L, sIn, sOut, stop, rule };
  });

  // Fahrbeziehungen: Verschiebungen anwenden, Regel und Haltlinie bestimmen
  const groups = new Map<string, number[]>();
  fahrwege.forEach((f, i) => (groups.get(moveKeyOf(f)) ?? groups.set(moveKeyOf(f), []).get(moveKeyOf(f))!).push(i));
  const bent = fahrwege.map((f) => bendLine(f.pts, fs.moves?.[moveKeyOf(f)]?.bends));
  const center = (() => {
    const ps = [...inside].map((id) => nodeById.get(id)?.pos).filter((p): p is Vec => !!p);
    return [ps.reduce((a, p) => a + p[0], 0) / ps.length, ps.reduce((a, p) => a + p[1], 0) / ps.length] as Vec;
  })();
  const compass = (p: Vec) => {
    const a = (Math.atan2(p[1] - center[1], p[0] - center[0]) * 180) / Math.PI;
    return a > 45 && a < 135 ? 'Nord' : a >= 135 || a < -135 ? 'West' : a > -45 && a <= 45 ? 'Ost' : 'Süd';
  };
  const ruleOfMove = new Map<string, FahrwegRule>();
  const stopOf = new Map<number, number>();
  // Haltlinie: gemeinsam je Zufahrt und Regel (eine Linie quer über alle Spuren), außer eigene
  const groupOf = new Map<string, string>();
  const members = new Map<string, number[]>();
  for (const [mk, idx] of groups) {
    idx.sort((a, b) => fahrwege[a].fromLane - fahrwege[b].fromLane);
    const own = fs.moves?.[mk];
    let rule = own?.rule ?? auto[idx[0]].rule;
    if (fs.noSignals && rule === 'signal') rule = 'none';
    ruleOfMove.set(mk, rule);
    const gk = own?.ownStop ? `own:${mk}` : `${fahrwege[idx[0]].fromArm}#${rule}`;
    groupOf.set(mk, gk);
    (members.get(gk) ?? members.set(gk, []).get(gk)!).push(...idx);
  }
  // Lage ohne Verschiebung → Lage auf der gezeichneten Spur (bendLine tastet gleichmäßig ab)
  const cum = bent.map((pts) => pts.reduce<number[]>((c, q, k) => (c.push(k ? c[k - 1] + Math.hypot(q[0] - pts[k - 1][0], q[1] - pts[k - 1][1]) : 0), c), []));
  const drawnAt = (i: number, sAuto: number) => {
    const c = cum[i], n = c.length;
    if (bent[i] === fahrwege[i].pts) return Math.max(0, Math.min(c[n - 1], sAuto));
    const u = Math.max(0, Math.min(n - 1, (sAuto / auto[i].L) * (n - 1)));
    const k = Math.min(n - 2, Math.floor(u));
    return c[k] + (c[k + 1] - c[k]) * (u - k);
  };
  const clampOn = (i: number, s: number) => Math.max(0, Math.min(cum[i][cum[i].length - 1], s));
  /** Lage, an der Spur i die Querlinie durch die Haltlinie der Bezugsspur schneidet (null = keine in Reichweite) */
  const across = (i: number, p: Vec, t: Vec, range: number): number | null => {
    const q: Vec = [p[0] - t[1] * range, p[1] + t[0] * range], r: Vec = [p[0] + t[1] * range, p[1] - t[0] * range];
    const pts = bent[i];
    let best: number | null = null, bd = Infinity, s0 = 0;
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], b = pts[k];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const den = (b[0] - a[0]) * (r[1] - q[1]) - (b[1] - a[1]) * (r[0] - q[0]);
      if (Math.abs(den) > 1e-9) {
        const u = ((q[0] - a[0]) * (r[1] - q[1]) - (q[1] - a[1]) * (r[0] - q[0])) / den;
        const v = ((q[0] - a[0]) * (b[1] - a[1]) - (q[1] - a[1]) * (b[0] - a[0])) / den;
        if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
          const x: Vec = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
          const dd = Math.hypot(x[0] - p[0], x[1] - p[1]);
          if (dd < bd) (bd = dd), (best = s0 + l * u);
        }
      }
      s0 += l;
    }
    return best;
  };
  for (const [gk, idx] of members) {
    idx.sort((a, b) => fahrwege[a].fromLane - fahrwege[b].fromLane);
    const ref = idx[0];
    const mk = moveKeyOf(fahrwege[ref]);
    if (gk.startsWith('own:')) {
      // eigene Haltlinie: Anteil auf der ersten Spur, die anderen Spuren auf gleicher Höhe
      const frac = fs.moves?.[mk]?.stop ?? auto[ref].stop / auto[ref].L;
      const { p: refP, t: refT } = pointAt(bent[ref], frac * lengthOf(bent[ref]));
      for (const i of idx) stopOf.set(i, i === ref ? frac * lengthOf(bent[ref]) : across(i, refP, refT, 4 * idx.length + 4) ?? nearestOn(bent[i], refP).s);
    } else {
      // Abstand vor dem Ende der Zufahrt (auf der gezeichneten Spur); ohne Angabe die erste Haltlinie der Gruppe
      const d = fs.stops?.[gk] ?? Math.max(...idx.map((i) => auto[i].sIn - auto[i].stop));
      const sRef = clampOn(ref, drawnAt(ref, auto[ref].sIn) - d);
      const { p: refP, t: refT } = pointAt(bent[ref], sRef);
      for (const i of idx) {
        if (i === ref) {
          stopOf.set(i, sRef);
          continue;
        }
        // gerade Linie quer zur rechten Spur über alle Spuren der Zufahrt; weit abgezweigte Spur: eigener Abstand
        const own = clampOn(i, drawnAt(i, auto[i].sIn) - d);
        const beside = (Math.abs(fahrwege[i].fromLane - fahrwege[ref].fromLane) + 1) * Math.max(fahrwege[i].width, fahrwege[ref].width) + 1.5;
        const x = across(i, refP, refT, Math.max(beside, 20));
        stopOf.set(i, x !== null && Math.abs(x - own) <= 15 ? x : own);
      }
    }
    const rule = ruleOfMove.get(mk)!;
    out.stops.push({
      group: gk,
      ...(gk.startsWith('own:') ? { move: mk } : {}),
      rule,
      p: ll(pointAt(bent[ref], stopOf.get(ref)!).p),
      ref: bent[ref].map(ll),
      drawn: lengthOf(bent[ref]),
      sIn: drawnAt(ref, auto[ref].sIn),
      length: auto[ref].L,
    });
  }
  for (const [mk, idx] of groups) {
    const own = fs.moves?.[mk];
    const a0 = auto[idx[0]];
    const f0 = fahrwege[idx[0]];
    // Himmelsrichtung: woher der Fahrweg kommt und wohin er führt (Fahrtrichtung an den Enden)
    const t0 = dirStart(f0.pts), t1 = dirEnd(f0.pts);
    const ap: Vec = [center[0] - t0[0] * 50, center[1] - t0[1] * 50], ex: Vec = [center[0] + t1[0] * 50, center[1] + t1[1] * 50];
    out.moves.push({
      key: mk,
      label: `${nameOf(edgeById.get(f0.from)!.roadId) || 'Zufahrt'} (${compass(ap)}) → ${nameOf(edgeById.get(f0.to)!.roadId) || 'Ausfahrt'} (${compass(ex)})`,
      lanes: idx.length,
      rule: ruleOfMove.get(mk)!,
      auto: a0.rule,
      stop: stopOf.get(idx[0])! / lengthOf(bent[idx[0]]),
      edited: !!own && (!!own.bends?.length || own.rule !== undefined || own.stop !== undefined || !!own.ownStop),
      group: groupOf.get(mk)!,
      ownStop: !!own?.ownStop,
    });
  }
  out.moves.sort((a, b) => a.label.localeCompare(b.label));

  // Fläche aus den Bändern
  const bands = fahrwege.map((f, i) => ({ pts: bent[i], width: f.width + 0.1, flat: true }));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of bands) for (const p of b.pts) (x0 = Math.min(x0, p[0])), (y0 = Math.min(y0, p[1])), (x1 = Math.max(x1, p[0])), (y1 = Math.max(y1, p[1]));
  const box: [number, number, number, number] = [x0 - 6, y0 - 6, x1 + 6, y1 + 6];
  const R = bandRaster(bands, box, cell);
  out.islands = R.islands.map(({ area, kind }) => ({ area, kind }));
  const ringsOf = (keep: (c: number) => boolean) => {
    const set = new Set<number>();
    for (let i = 0; i < R.cls.length; i++) if (keep(R.cls[i])) set.add(i);
    return contours(set, R.W, (i, j) => [R.x0 + i * cell, R.y0 + j * cell], cell * 0.6).filter((r) => ringArea(r) > 0.5);
  };
  for (const r of ringsOf((c) => c > 0)) push(out.surfaces, r, COLORS.curb, 4, 'curb');
  for (const r of ringsOf((c) => c >= 1 && c <= 4)) push(out.surfaces, r, COLORS.asphalt, 5, 'asphalt');
  for (const r of ringsOf((c) => c >= 2 && c <= 4)) push(out.surfaces, r, COLORS.curb, 6, 'island');
  for (const r of ringsOf((c) => c === 2)) push(out.surfaces, r, COLORS.green, 7, 'island');
  for (const r of ringsOf((c) => c === 3)) push(out.surfaces, r, COLORS.paved, 7, 'island');

  // Spurlinien, Leitlinien, Halt- und Wartelinien, Pfeile
  const inner = (i: number, s: number) => {
    const a = auto[i], L = lengthOf(bent[i]);
    return s > (a.sIn / a.L) * L + 0.5 && s < (a.sOut / a.L) * L - 0.5;
  };
  const line = (pts: Vec[], w: number, dash?: [number, number]) => {
    for (const poly of linePolygons(pts, w, dash)) push(out.markings, poly, WHITE, 0, 'line');
  };
  bent.forEach((pts, i) => {
    const f = fahrwege[i], L = lengthOf(pts);
    const s0 = stopOf.get(i)!;
    let run: Vec[] = [], solid = false;
    const flush = () => {
      if (run.length > 6) line(run, 0.13, solid ? undefined : [3, 3]);
      run = [];
    };
    for (let at = 0; at <= L; at += 0.5) {
      if (inner(i, at)) {
        flush();
        continue;
      }
      const { p, t } = pointAt(pts, at);
      const nrm: Vec = [-t[1], t[0]];
      const q: Vec = [p[0] + nrm[0] * f.width, p[1] + nrm[1] * f.width];
      const near = bent.some((g, j) => {
        if (j === i) return false;
        const h = nearestOn(g, q);
        if (h.d > 0.35 * f.width) return false;
        const tg = pointAt(g, h.s).t;
        return tg[0] * t[0] + tg[1] * t[1] > 0.97;
      });
      const isSolid = at > s0 - 20 && at <= s0;
      if (!near || isSolid !== solid) flush();
      solid = isSolid;
      if (near) run.push([p[0] + (nrm[0] * f.width) / 2, p[1] + (nrm[1] * f.width) / 2]);
    }
    flush();
  });
  // Leitlinien in der Kreuzung zwischen Spuren derselben Fahrbeziehung
  for (const idx of groups.values())
    for (let k = 0; k + 1 < idx.length; k++) {
      const i = idx[k], a = auto[i], L = lengthOf(bent[i]);
      const s0 = (a.sIn / a.L) * L, s1 = (a.sOut / a.L) * L;
      if (s1 - s0 > 4) line(offsetPolyline(slicePolyline(bent[i], s0, s1), fahrwege[i].width / 2), 0.12, [1.5, 1.5]);
    }
  // Halt- bzw. Wartelinie je Spur, Schild bzw. Ampel je Fahrbeziehung rechts der rechten Spur
  let signNo = 0;
  const place = (p: Vec, t: Vec, off: number, shapes: Shape[], list: Feature<Polygon>[], kind: string) => {
    const nrm: Vec = [-t[1], t[0]];
    const c: Vec = [p[0] + nrm[0] * off, p[1] + nrm[1] * off];
    const sid = `${key}#fw${signNo++}`;
    for (const sh of shapes) push(list, sh.pts.map(([u, v]) => [c[0] + t[0] * u + nrm[0] * v, c[1] + t[1] * u + nrm[1] * v] as Vec), sh.color, sh.rank ?? 0, kind, kind === 'sign' ? { sid } : {});
  };
  for (const [mk, idx] of groups) {
    const rule = ruleOfMove.get(mk)!;
    for (const i of idx) {
      const pts = bent[i], f = fahrwege[i];
      const s = stopOf.get(i)!;
      const { p, t } = pointAt(pts, s);
      const nrm: Vec = [-t[1], t[0]];
      const across: Vec[] = [
        [p[0] - nrm[0] * (f.width / 2 - 0.1), p[1] - nrm[1] * (f.width / 2 - 0.1)],
        [p[0] + nrm[0] * (f.width / 2 - 0.1), p[1] + nrm[1] * (f.width / 2 - 0.1)],
      ];
      if (rule === 'signal' || rule === 'stop') {
        const d: Vec = [t[0] * 0.25, t[1] * 0.25];
        push(out.markings, [[across[0][0] - d[0], across[0][1] - d[1]], [across[0][0] + d[0], across[0][1] + d[1]], [across[1][0] + d[0], across[1][1] + d[1]], [across[1][0] - d[0], across[1][1] - d[1]]], WHITE, 0, 'stopline');
      } else if (rule === 'yield') for (const poly of linePolygons(across, 0.3, [0.5, 0.25])) push(out.markings, poly, WHITE, 0, 'stopline');
      const L = lengthOf(f.pts);
      const a = auto[i];
      out.paths.push({ move: mk, lane: f.fromLane, width: f.width, pts: pts.map(ll), auto: f.pts.map(ll), ...(rule !== 'none' && rule !== 'main' ? { stop: ll(p) } : {}), span: [a.sIn / L, a.sOut / L] });
    }
  }
  // Schild bzw. Ampel je Haltlinie am rechten Rand der Zufahrt (rechte Spur der Gruppe)
  for (const [, idx] of members) {
    const right = idx[0];
    const rule = ruleOfMove.get(moveKeyOf(fahrwege[right]))!;
    const { p, t } = pointAt(bent[right], stopOf.get(right)!);
    // rechts daneben noch eine Spur derselben Zufahrt (andere Gruppe): Schild hinter deren Rand
    let off = fahrwege[right].width / 2 + 1.3;
    for (let j = 0; j < fahrwege.length; j++) {
      if (j === right || fahrwege[j].from !== fahrwege[right].from) continue;
      const h = nearestOn(bent[j], [p[0] + t[1] * fahrwege[right].width, p[1] - t[0] * fahrwege[right].width]);
      if (h.d < fahrwege[j].width / 2) off = Math.max(off, fahrwege[right].width + fahrwege[j].width / 2 + 1.3);
    }
    const shapes = rule === 'signal' ? trafficLight() : rule === 'stop' ? stopSign() : rule === 'yield' ? yieldSign() : rule === 'main' ? mainSign() : null;
    if (shapes) place(p, t, -off, shapes, out.decor, 'sign');
  }
  // Abbiegepfeile je Zufahrtsspur, 6 m und 26 m vor der Haltlinie
  const byLane = new Map<string, number[]>();
  fahrwege.forEach((f, i) => (byLane.get(`${f.from}|${f.fromLane}`) ?? byLane.set(`${f.from}|${f.fromLane}`, []).get(`${f.from}|${f.fromLane}`)!).push(i));
  for (const idx of byLane.values()) {
    const m = new Set(idx.map((i) => fahrwege[i].move));
    const turn: Turn = m.has('left') && m.has('right') ? (m.has('straight') ? 'all' : 'left-right') : m.has('left') ? (m.has('straight') ? 'left-straight' : 'left') : m.has('right') ? (m.has('straight') ? 'right-straight' : 'right') : 'straight';
    const i = idx[0];
    const s0 = Math.min(...idx.map((k) => stopOf.get(k)!));
    for (const back of [6, 26]) {
      if (s0 - back < 2) continue;
      const { p, t } = pointAt(bent[i], s0 - back);
      place(p, t, 0, fitToLane(turnArrow(turn), fahrwege[i].width), out.markings, 'arrow');
    }
  }
  void approaches;
  void exits;
  return out;
}

/** Regel eines Arms als Regel eines Fahrwegs */
function ruleOf(r: string): FahrwegRule {
  return r === 'signal' || r === 'main' || r === 'yield' || r === 'stop' ? r : 'none';
}
