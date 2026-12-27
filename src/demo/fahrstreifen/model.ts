/** Fahrstreifen, Knoten und seitliches Kleben. */
import { add, clamp, decimate, dist, dot, len, leftOf, locate, mul, nrm, offsetGeom, project, smoothGeom, sub, type Geom, type P } from './geo';

export type End = 'a' | 'b';
export type Kind = 'kfz' | 'bus' | 'rad';

/** Seitlich an einem anderen Streifen */
export interface Glue {
  to: string;
  /** 1 links vom Gast, -1 rechts */
  side: 1 | -1;
  /** Lücke zwischen den Rändern (m) */
  gap: number;
  /** Gegenrichtung zum Gast */
  rev: boolean;
  /** Bereich entlang des Gasts (m) */
  s0: number;
  s1: number;
}

export interface Lane {
  id: string;
  name: string;
  road?: string;
  idx?: number | string;
  n?: number;
  w: number;
  kind: Kind;
  /** Mittellinie in Fahrtrichtung */
  pts: P[];
  a?: string;
  b?: string;
  conn?: boolean;
  sharp?: boolean;
  glue?: Glue;
}

/** Punkt, an dem Streifenenden hängen */
export interface Knot {
  id: string;
  p: P;
  /** liegt auf einem Streifen */
  on?: { lane: string; s: number };
}

export interface Doc {
  lanes: Record<string, Lane>;
  knots: Record<string, Knot>;
}

export const S = {
  lanes: {} as Record<string, Lane>,
  knots: {} as Record<string, Knot>,
  G: new Map<string, Geom>(),
  att: new Map<string, [Lane, End][]>(),
  seq: 1,
};

export const lanesList = () => Object.values(S.lanes);
export const attOf = (kid: string) => S.att.get(kid) ?? [];
export const geom = (id: string) => S.G.get(id);

export function index() {
  S.att = new Map();
  for (const l of lanesList())
    for (const e of ['a', 'b'] as End[]) {
      const k = l[e];
      if (!k) continue;
      if (!S.att.has(k)) S.att.set(k, []);
      S.att.get(k)!.push([l, e]);
    }
}

export function newKnot(p: P, on?: { lane: string; s: number }): string {
  let id = 'x' + S.seq++;
  while (S.knots[id]) id = 'x' + S.seq++;
  S.knots[id] = { id, p: [p[0], p[1]], ...(on ? { on } : {}) };
  return id;
}

export function newLaneId(): string {
  let id = 'n' + S.seq++;
  while (S.lanes[id]) id = 'n' + S.seq++;
  return id;
}

// ---- Namen

export const laneName = (l: Lane) => (l.conn ? l.name : `${l.name} · Streifen ${l.idx ?? '?'}`);
export const sideName = (side: number) => (side > 0 ? 'links' : 'rechts');

// ---- Kleben: Gast, Gruppe, Abhängigkeit

/** Erster Streifen der Klebekette */
export function rootOf(id: string): string {
  let x = id;
  const seen = new Set<string>();
  while (S.lanes[x]?.glue && !seen.has(x)) {
    seen.add(x);
    x = S.lanes[x].glue!.to;
  }
  return x;
}

/** Hängt `id` (auch über andere) an `on`? */
export function dependsOn(id: string, on: string): boolean {
  let x: string | undefined = id;
  const seen = new Set<string>();
  while (x && !seen.has(x)) {
    if (x === on) return true;
    seen.add(x);
    x = S.lanes[x]?.glue?.to;
  }
  return false;
}

export const clusterOf = (id: string) => {
  const r = rootOf(id);
  return lanesList().filter((l) => rootOf(l.id) === r).map((l) => l.id);
};

/** Fahrbahn: Klebegruppe, sonst gleiche Straße */
export function groupOf(id: string): string[] {
  const c = clusterOf(id);
  if (c.length > 1) return c;
  const l = S.lanes[id];
  if (!l || l.conn || !l.road) return [id];
  return lanesList().filter((x) => x.road === l.road && !x.conn).map((x) => x.id);
}

export const gluedTo = (id: string) => lanesList().filter((l) => l.glue?.to === id);
export const glueOffset = (l: Lane) => {
  const h = S.lanes[l.glue!.to];
  return l.glue!.side * (h.w / 2 + l.glue!.gap + l.w / 2);
};

// ---- Darstellungslinien und Abgleich

/** Richtung am Knoten, Hauptstreifen zuerst */
export function knotTangent(k: Knot): P | null {
  if (k.on) {
    const g = S.G.get(k.on.lane);
    if (g) return locate(g, k.on.s).t;
  }
  const list = attOf(k.id);
  const main = list.filter(([l]) => !l.conn);
  let s: P = [0, 0];
  for (const [l, e] of main.length ? main : list) {
    const p = l.pts;
    if (p.length < 2) continue;
    s = add(s, e === 'b' ? nrm(sub(p[p.length - 1], p[p.length - 2])) : nrm(sub(p[1], p[0])));
  }
  const L = len(s);
  return L > 0.3 ? mul(s, 1 / L) : null;
}

const cache = new Map<string, { key: string; g: Geom }>();
export const clearCache = () => cache.clear();

/** Knotenrichtung nur, wenn sie zur Linie passt */
function endTangent(l: Lane, e: End): P | null {
  const kid = l[e];
  if (!kid || !S.knots[kid] || l.pts.length < 2) return null;
  const t = knotTangent(S.knots[kid]);
  if (!t) return null;
  const n = l.pts.length;
  const c = e === 'a' ? nrm(sub(l.pts[1], l.pts[0])) : nrm(sub(l.pts[n - 1], l.pts[n - 2]));
  const d = dot(t, c);
  // gegenläufig: umdrehen, quer: weglassen
  if (Math.abs(d) < 0.3) return null;
  return d < 0 ? mul(t, -1) : t;
}

function freeGeom(l: Lane): Geom {
  const tA = endTangent(l, 'a');
  const tB = endTangent(l, 'b');
  const key = `${l.pts.join(';')}|${tA ?? ''}|${tB ?? ''}|${l.sharp ? 1 : 0}`;
  const hit = cache.get(l.id);
  if (hit && hit.key === key) return hit.g;
  const g = smoothGeom(l.pts, tA, tB, !!l.sharp);
  cache.set(l.id, { key, g });
  return g;
}

function gluedGeom(l: Lane, gh: Geom): Geom {
  const gl = l.glue!;
  const s0 = clamp(Math.min(gl.s0, gl.s1), 0, gh.L);
  const s1 = Math.max(clamp(Math.max(gl.s0, gl.s1), 0, gh.L), Math.min(gh.L, s0 + 0.5));
  const off = glueOffset(l);
  const key = `g${gh.ver}|${s0}|${s1}|${off}|${gl.rev}`;
  const hit = cache.get(l.id);
  if (hit && hit.key === key) return hit.g;
  const g = offsetGeom(gh, s0, s1, off, gl.rev);
  cache.set(l.id, { key, g });
  return g;
}

function buildGeoms() {
  const G2 = new Map<string, Geom>();
  const pending: Lane[] = [];
  for (const l of lanesList()) {
    if (l.glue && S.lanes[l.glue.to] && l.glue.to !== l.id) pending.push(l);
    else {
      if (l.glue) delete l.glue;
      G2.set(l.id, freeGeom(l));
    }
  }
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const l = pending[i], gh = G2.get(l.glue!.to);
      if (!gh) continue;
      G2.set(l.id, gluedGeom(l, gh));
      pending.splice(i, 1);
      progress = true;
    }
  }
  // Ring im Kleben: auflösen
  for (const l of pending) {
    delete l.glue;
    G2.set(l.id, freeGeom(l));
  }
  S.G = G2;
}

/** Linien bauen, Knoten nachführen, Enden anlegen */
export function settle() {
  index();
  for (let pass = 0; pass < 5; pass++) {
    buildGeoms();
    for (const l of lanesList()) if (l.glue) l.pts = decimate(S.G.get(l.id)!.c, 0.03);
    let changed = false;
    for (const k of Object.values(S.knots)) {
      const drv = attOf(k.id).find(([l]) => l.glue);
      let p: P | null = null;
      if (drv) {
        if (k.on) delete k.on;
        const c = S.G.get(drv[0].id)!.c;
        p = drv[1] === 'a' ? c[0] : c[c.length - 1];
      } else if (k.on) {
        const g = S.G.get(k.on.lane);
        if (!g) {
          delete k.on;
          continue;
        }
        p = locate(g, k.on.s).p;
      }
      if (p && dist(p, k.p) > 1e-6) {
        k.p = [p[0], p[1]];
        changed = true;
      }
    }
    for (const l of lanesList()) {
      if (l.glue) continue;
      const n = l.pts.length - 1;
      const ka = l.a ? S.knots[l.a] : undefined, kb = l.b ? S.knots[l.b] : undefined;
      if (ka && dist(ka.p, l.pts[0]) > 1e-6) {
        l.pts[0] = [ka.p[0], ka.p[1]];
        changed = true;
      }
      if (kb && dist(kb.p, l.pts[n]) > 1e-6) {
        l.pts[n] = [kb.p[0], kb.p[1]];
        changed = true;
      }
    }
    if (!changed && pass > 0) break;
  }
}

/** überflüssige Knoten entfernen */
export function tidy() {
  for (const l of lanesList()) for (const e of ['a', 'b'] as End[]) if (l[e] && !S.knots[l[e]!]) delete l[e];
  index();
  for (const k of Object.values(S.knots)) {
    const list = attOf(k.id);
    if (list.length === 0 || (list.length === 1 && !k.on)) {
      for (const [l, e] of list) delete l[e];
      delete S.knots[k.id];
    }
  }
  for (const k of Object.values(S.knots)) if (k.on && (!S.lanes[k.on.lane] || onCycle(k.id))) delete k.on;
  index();
}

/** Gast hängt über Knoten wieder an k? */
export function onCycle(kid: string): boolean {
  const own = new Set(attOf(kid).map(([l]) => l.id));
  const seen = new Set<string>();
  let front = [S.knots[kid]?.on?.lane].filter(Boolean) as string[];
  for (let depth = 0; depth < 8 && front.length; depth++) {
    const next: string[] = [];
    for (const id of front) {
      if (own.has(id)) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const l = S.lanes[id];
      for (const e of ['a', 'b'] as End[]) {
        const k = l?.[e] ? S.knots[l[e]!] : undefined;
        if (k?.on) next.push(k.on.lane);
      }
      if (l?.glue) next.push(l.glue.to);
    }
    front = next;
  }
  return false;
}

/** Knoten treibt ein geklebter Streifen? */
export const driverOf = (kid: string) => attOf(kid).find(([l]) => l.glue);

// ---- Befehle (Rückgängig macht der Aufrufer)

export type Hit =
  | { type: 'knot'; kid: string; p: P }
  | { type: 'end'; lane: string; end: End; p: P }
  | { type: 'body'; lane: string; s: number; p: P };

/** Freies Streifenende an ein Ziel hängen */
export function dockEnd(l: Lane, end: End, hit: Hit) {
  let kid: string;
  if (hit.type === 'knot') kid = hit.kid;
  else if (hit.type === 'end') {
    const X = S.lanes[hit.lane];
    kid = X[hit.end] ?? (X[hit.end] = newKnot(hit.p));
  } else kid = newKnot(hit.p, { lane: hit.lane, s: hit.s });
  l[end] = kid;
}

/** Knoten auf ein Ziel legen bzw. vereinen */
export function dockKnot(kid: string, hit: Hit) {
  const k = S.knots[kid];
  if (!k) return;
  const moveAll = (to: string) => {
    for (const l of lanesList()) {
      if (l.a === kid) l.a = to;
      if (l.b === kid) l.b = to;
    }
    delete S.knots[kid];
  };
  if (hit.type === 'knot') moveAll(hit.kid);
  else if (hit.type === 'end') {
    const X = S.lanes[hit.lane];
    const to = X[hit.end];
    if (to && S.knots[to]) moveAll(to);
    else {
      X[hit.end] = kid;
      k.p = [hit.p[0], hit.p[1]];
    }
  } else {
    k.on = { lane: hit.lane, s: hit.s };
    k.p = [hit.p[0], hit.p[1]];
  }
}

/** Verlängern: alter Endknoten kommt auf Streifen */
export function freeEndForExtend(l: Lane, end: End): string | null {
  const kid = l[end];
  if (!kid || !S.knots[kid]) return null;
  const others = attOf(kid).filter(([x]) => x !== l);
  delete l[end];
  if (!others.length) {
    delete S.knots[kid];
    return null;
  }
  const g = S.G.get(l.id)!;
  S.knots[kid].on = { lane: l.id, s: end === 'b' ? g.L : 0 };
  return kid;
}

/** Geklebten Streifen wieder frei machen */
export function unglue(l: Lane) {
  if (!l.glue) return;
  const g = S.G.get(l.id);
  if (g) l.pts = decimate(g.c, 0.03);
  delete l.glue;
}

/** B neben A kleben, Seite aus Lage */
export function glueBeside(B: Lane, A: Lane): string {
  if (B.id === A.id) return 'Zwei verschiedene Streifen wählen';
  if (dependsOn(A.id, B.id)) return `${laneName(A)} hängt schon an ${laneName(B)}`;
  const gA = S.G.get(A.id)!, gB = S.G.get(B.id)!;
  const m = locate(gB, gB.L / 2);
  const pr = project(gA, m.p);
  const tA = locate(gA, pr.s).t;
  const side: 1 | -1 = dot(sub(m.p, pr.p), leftOf(tA)) >= 0 ? 1 : -1;
  const rev = dot(m.t, tA) < 0;
  let s0 = project(gA, gB.c[0]).s, s1 = project(gA, gB.c[gB.c.length - 1]).s;
  if (s0 > s1) [s0, s1] = [s1, s0];
  if (s1 - s0 < 2) [s0, s1] = [0, gA.L];
  unglue(B);
  B.glue = { to: A.id, side, gap: 0, rev, s0, s1 };
  return `${laneName(B)} klebt ${sideName(side)} an ${laneName(A)}`;
}

/** Fahrbahn kleben: Kette vom Leitstreifen nach außen */
export function glueGroup(ids: string[], leadId: string): string {
  const lead = S.lanes[leadId];
  if (!lead) return '';
  if (lead.glue) unglue(lead);
  settle();
  const gL = S.G.get(leadId)!;
  const info = ids
    .filter((id) => id !== leadId && S.lanes[id] && !S.lanes[id].conn && !dependsOn(leadId, id))
    .map((id) => {
      const g = S.G.get(id)!, m = locate(g, g.L / 2), pr = project(gL, m.p);
      return { id, lat: dot(sub(m.p, pr.p), leftOf(locate(gL, pr.s).t)) };
    });
  let n = 0;
  for (const sign of [1, -1]) {
    let host = lead, hostLat = 0;
    for (const x of info.filter((y) => Math.sign(y.lat) === sign).sort((a, b) => Math.abs(a.lat) - Math.abs(b.lat))) {
      const l = S.lanes[x.id];
      unglue(l);
      settle();
      const gH = S.G.get(host.id)!, g = S.G.get(l.id)!;
      const m = locate(g, g.L / 2), pr = project(gH, m.p), th = locate(gH, pr.s).t;
      let s0 = project(gH, g.c[0]).s, s1 = project(gH, g.c[g.c.length - 1]).s;
      if (s0 > s1) [s0, s1] = [s1, s0];
      if (s1 - s0 < 2) [s0, s1] = [0, gH.L];
      const gap = Math.max(0, Math.abs(x.lat - hostLat) - (l.w + host.w) / 2);
      l.glue = { to: host.id, side: dot(sub(m.p, pr.p), leftOf(th)) >= 0 ? 1 : -1, gap: gap < 0.15 ? 0 : Math.round(gap * 100) / 100, rev: dot(m.t, th) < 0, s0, s1 };
      settle();
      host = l;
      hostLat = x.lat;
      n++;
    }
  }
  return n ? `${n} Streifen kleben jetzt an ${laneName(lead)}` : 'Nichts zum Kleben gefunden';
}

/** Knoten auflösen: alle Enden frei */
export function releaseKnot(kid: string) {
  for (const l of lanesList()) {
    if (l.a === kid) delete l.a;
    if (l.b === kid) delete l.b;
  }
  delete S.knots[kid];
}

/** Neuer Streifen daneben, äußere rücken nach außen */
export function insertBeside(l: Lane, side: 1 | -1): string {
  const g = S.G.get(l.id)!;
  const id = newLaneId();
  const outer = gluedTo(l.id).filter((x) => x.glue!.side === side && x.glue!.gap < 0.5);
  const ends = outer.map((x) => {
    const c = S.G.get(x.id)!.c;
    return { x, a: c[0], b: c[c.length - 1] };
  });
  S.lanes[id] = { id, name: l.name, road: l.road, idx: '+', n: l.n, w: l.w, kind: l.kind, pts: [], glue: { to: l.id, side, gap: 0, rev: false, s0: 0, s1: g.L } };
  for (const { x } of ends) x.glue!.to = id;
  settle();
  const gn = S.G.get(id)!;
  for (const { x, a, b } of ends) {
    let s0 = project(gn, a).s, s1 = project(gn, b).s;
    if (s0 > s1) [s0, s1] = [s1, s0];
    x.glue!.s0 = s0;
    x.glue!.s1 = s1;
  }
  return id;
}

export function deleteLanes(ids: string[]) {
  for (const id of ids) for (const x of gluedTo(id)) if (!ids.includes(x.id)) unglue(x);
  for (const id of ids) {
    delete S.lanes[id];
    cache.delete(id);
    for (const k of Object.values(S.knots)) if (k.on && k.on.lane === id) delete k.on;
  }
}

export function reverseLane(l: Lane) {
  const g = S.G.get(l.id)!;
  for (const k of Object.values(S.knots)) if (k.on && k.on.lane === l.id) k.on.s = g.L - k.on.s;
  for (const x of gluedTo(l.id)) {
    const gl = x.glue!;
    [gl.s0, gl.s1] = [g.L - gl.s1, g.L - gl.s0];
    gl.side = -gl.side as 1 | -1;
    gl.rev = !gl.rev;
  }
  if (l.glue) l.glue.rev = !l.glue.rev;
  l.pts.reverse();
  const a = l.a, b = l.b;
  delete l.a;
  delete l.b;
  if (b) l.a = b;
  if (a) l.b = a;
}

/** A fädelt am Ende in B ein */
export function mergeInto(A: Lane, B: Lane): string {
  if (A.id === B.id) return 'Zwei verschiedene Streifen wählen';
  if (dependsOn(B.id, A.id)) return `${laneName(B)} klebt an ${laneName(A)}: erst lösen`;
  unglue(A);
  settle();
  const gA = S.G.get(A.id)!, gB = S.G.get(B.id)!;
  const end = A.pts[A.pts.length - 1];
  const pr = project(gB, end);
  const s = Math.min(gB.L - 0.5, pr.s + Math.max(10, Math.min(30, pr.d * 3)));
  const old = A.b;
  if (old && S.knots[old]) {
    const others = attOf(old).filter(([l]) => l !== A);
    if (others.length) S.knots[old].on = { lane: A.id, s: gA.L };
    delete A.b;
  }
  const p = locate(gB, s).p;
  A.pts.push([p[0], p[1]]);
  A.b = newKnot(p, { lane: B.id, s });
  return `${laneName(A)} fädelt in ${laneName(B)} ein`;
}

/** Verbindung vom Ende A zum Anfang B */
export function connect(A: Lane, B: Lane): string {
  const a = A.b ?? (A.b = newKnot(A.pts[A.pts.length - 1]));
  const b = B.a ?? (B.a = newKnot(B.pts[0]));
  const id = newLaneId();
  S.lanes[id] = { id, name: `${A.name} → ${B.name}`, road: 'conn', idx: 1, n: 1, w: A.w, kind: A.kind, pts: [[...S.knots[a].p], [...S.knots[b].p]], a, b, conn: true };
  return id;
}

/** Ende eines geklebten Streifens längs schieben */
export function slideGlueEnd(l: Lane, end: End, q: P) {
  const gl = l.glue!;
  const gh = S.G.get(gl.to)!;
  const s = clamp(project(gh, q).s, 0, gh.L);
  // Ende b bei s1, gegenläufig s0
  const atS1 = (end === 'b') !== gl.rev;
  if (atS1) gl.s1 = Math.max(s, gl.s0 + 0.5);
  else gl.s0 = Math.min(s, gl.s1 - 0.5);
}

// ---- Rückgängig und Speichern

const undoStack: string[] = [];
const redoStack: string[] = [];
const STORE = new URLSearchParams(location.search).get('store');
const KEY = 'streetlab.fahrstreifen.v2' + (STORE ? '.' + STORE : '');

export const snapshot = () => JSON.stringify({ lanes: S.lanes, knots: S.knots });
export function pushUndo() {
  undoStack.push(snapshot());
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
}
export function setDoc(doc: Doc) {
  S.lanes = doc.lanes;
  S.knots = doc.knots;
  cache.clear();
  tidy();
  settle();
}
export const restore = (s: string) => setDoc(JSON.parse(s) as Doc);
/** letzten Schritt verwerfen (Abbruch) */
export function dropLast() {
  const s = undoStack.pop();
  if (s) restore(s);
}
export function undo(): boolean {
  const s = undoStack.pop();
  if (!s) return false;
  redoStack.push(snapshot());
  restore(s);
  return true;
}
export function redo(): boolean {
  const s = redoStack.pop();
  if (!s) return false;
  undoStack.push(snapshot());
  restore(s);
  return true;
}

let saveTimer = 0;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ v: 2, seq: S.seq, doc: { lanes: S.lanes, knots: S.knots } }));
    } catch {
      /* Speicher voll */
    }
  }, 400);
}
export function loadSaved(): boolean {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return false;
    const o = JSON.parse(raw) as { v: number; seq: number; doc: Doc };
    if (o.v !== 2 || !o.doc?.lanes) return false;
    S.seq = Math.max(S.seq, o.seq || 1);
    setDoc(o.doc);
    return true;
  } catch {
    return false;
  }
}
export const clearSaved = () => localStorage.removeItem(KEY);
