import type { Feature, Polygon } from 'geojson';
import { circle, rand, tree } from './decor';
import {
  add,
  band,
  dedupe,
  intersectLines,
  leftNormal,
  linePolygons,
  localProjection,
  mul,
  offsetPolyline,
  pointAt,
  simpleRing,
  slicePolyline,
  type Vec,
} from './geometry';
import { fitToLane, mainSign, roundaboutArrow, sharkTeeth, stopSign, trafficLight, turnArrow, yieldSign, zebraSign, type Shape } from './glyphs';
import {
  STRIP_TYPES,
  armRuleOf,
  controlOf,
  leftEdge,
  type ArmRole,
  type JunctionSettings,
  type SignRole,
  type LngLat,
  type MarkingStyle,
  type RoadClass,
  type Strip,
  type StripType,
  type Turn,
} from './model';

const ARM_LOOKAHEAD = 80;
const DEG = Math.PI / 180;
const WHITE = '#f4f4f0';
const YELLOW = '#f2c230';
const CURB = '#ece4d8';
/** größter Rückschnitt an spitzen Ecken (Gabelungen unter 60°), sonst wird der Bogen kleiner (m) */
const ACUTE_TRIM = 15;
/** Länge einer Fußgängerquerung in Fahrtrichtung (m) */
const CROSSING_LEN = 4;
/** Eckradius je Straßenart (m), Mittel */
const CLASS_RADIUS: Record<RoadClass, number> = { motorway: 12, trunk: 12, primary: 10, secondary: 8, tertiary: 7, unclassified: 6, residential: 5, living_street: 4, service: 4 };
const cornerRadius = (a?: RoadClass, b?: RoadClass) => (a && b ? (CLASS_RADIUS[a] + CLASS_RADIUS[b]) / 2 : 0);

/** Ein Straßenarm, vom Knoten weg gesehen. Offsets: + = links. */
export interface ArmInput {
  segId: string;
  roadId: string;
  /** stabile Arm-ID: Straßenzug + Ende am Knoten (`id:a` = beginnt dort, `id:b` = endet dort) */
  armId: string;
  /** Mittellinie vom Knoten weg, in Längen/Breitengraden */
  pts: LngLat[];
  /** Querschnitt in Zeichenrichtung des Segments */
  profile: Strip[];
  /** true = Segment beginnt am Knoten (Zeichenrichtung = vom Knoten weg) */
  atStart: boolean;
  /** größter zulässiger Rückschnitt (kurze Arme zwischen zwei Knoten) */
  maxTrim?: number;
  /** Arm endet auch am anderen Ende an einem Knoten */
  both?: boolean;
  /** Gesamtlänge des Arms bis zum nächsten Knoten/Ende */
  length?: number;
  /** Länge ab Knoten mit gleichbleibendem Querschnitt (Pfeile nur dort) */
  uniform?: number;
  /** Länge ab Knoten bis zum ersten Querschnittswechsel (Querungen nur davor) */
  change?: number;
  /** Fingerabdruck des Arms (Geometrie + Querschnitt) für den Zwischenspeicher */
  sig?: string;
  /** Knoten-ID, an dem der Arm hängt (Kreuzungsbereich aus mehreren Knoten) */
  node?: string;
  /** Verbindungsstück zwischen zwei Knoten desselben Bereichs */
  internal?: boolean;
  /** Länge ab Knoten, die diesem Knoten zusteht (Rest gehört dem Knoten am anderen Ende) */
  share?: number;
  /** Straßenart für den Eckradius */
  cls?: RoadClass;
  /** Regelung in einer Kreuzungsanlage: frei (innen) oder Zufahrt */
  ctl?: { mode: 'free' | 'entry'; rule?: 'signal'; stop?: number };
}

interface ArmStrip {
  id: string;
  turn?: Turn;
  type: StripType;
  l: number;
  r: number;
  /** 1 = vom Knoten weg, -1 = zum Knoten hin */
  dir: 1 | -1;
}

interface Arm extends ArmInput {
  local: Vec[];
  len: number;
  /** Lage des eigenen Knotens (Ursprung der Armgeraden) */
  o: Vec;
  d: Vec;
  n: Vec;
  ang: number;
  /** Winkel für die Reihenfolge um den Knoten bzw. um die Kreismitte */
  pa: number;
  strips: ArmStrip[];
  hasCw: boolean;
  /** Fahrbahnkanten */
  cL: number;
  cR: number;
  /** Seitenstreifen von der Fahrbahnkante nach außen */
  left: ArmStrip[];
  right: ArmStrip[];
  trim: number;
}

interface Boundary {
  offA: number;
  offB: number;
  mid: Vec[];
}

interface Corner {
  a: Arm;
  b: Arm;
  bounds: Boundary[];
  types: StripType[];
  /** Breite je Streifen am Arm a bzw. b (0 = gibt es dort nicht) */
  wa: number[];
  wb: number[];
}

export type Move = 'left' | 'straight' | 'right';

/** Daten für den Kreuzungseditor (Spurverbindungen wie im Traffic Manager) */
export interface JunctionInfo {
  /** Schlüssel der Kreuzung: führender Knoten (Einstellungen), bei einem Knoten dessen ID */
  key: string;
  /** Knoten des Kreuzungsbereichs (einer oder mehrere) */
  nodes: string[];
  /** Mitte des Bereichs */
  center: LngLat;
  /** Segmente der Verbindungsstücke innerhalb des Bereichs (gehören zur Kreuzungsfläche) */
  inner: string[];
  /** äußere Arme (ohne Verbindungsstücke) mit ihrem Knoten */
  arms: { armId: string; roadId: string; ang: number; node: string; role?: SignRole; rule?: ArmRole; free?: boolean }[];
  /** Fahrstreifen-Enden am Kreuzungsrand (bike = Radstreifen) */
  lanes: { id: string; armId: string; kind: 'in' | 'out'; bike: boolean; pos: LngLat; stop?: LngLat }[];
  links: { from: string; to: string; move: Move; bike: boolean; pts: LngLat[]; mid?: LngLat[] }[];
  /** nicht befahrbare Flächen im Bereich (Gehweg, Grün, Insel) */
  walls?: LngLat[][];
  /** Hülle der Fahrbahnenden der Arme mit Eckbögen */
  hull?: LngLat[];
  /** Kreuzungsanlage: Schlüssel (Bereich mit Ampel), Teilbereiche und alle Knoten */
  anlage?: { key: string; parts: string[]; nodes: string[] };
  /** Fahrweg-Kreuzung (Prototyp): Schlüssel, alle Knoten, Fahrwege und Fahrbeziehungen */
  fahrweg?: { key: string; nodes: string[]; paths: import('./fahrweg').FahrwegPath[]; moves: import('./fahrweg').FahrwegMoveInfo[]; stops: import('./fahrweg').FahrwegStop[]; islands: { area: number; kind: string }[] };
}

export interface JunctionResult {
  info: JunctionInfo;
  surfaces: Feature<Polygon>[];
  markings: Feature<Polygon>[];
  decor: Feature<Polygon>[];
  /** Rückschnitt und markierungsfreie Länge je Zug-Ende */
  trims: { segId: string; atStart: boolean; trim: number; keepOut: number; median: number }[];
}

function makeArm(input: ArmInput, toLocal: (p: LngLat) => Vec): Arm | null {
  const local = dedupe(input.pts.map(toLocal));
  if (local.length < 2) return null;
  let len = 0;
  for (let i = 1; i < local.length; i++) len += Math.hypot(local[i][0] - local[i - 1][0], local[i][1] - local[i - 1][1]);
  // Richtung als Sehne über die ersten 12 m — passt auch bei gekrümmten Armen zur Ecke
  const probe = pointAt(local, Math.min(12, len)).p;
  const pl = Math.hypot(probe[0] - local[0][0], probe[1] - local[0][1]) || 1;
  const d: Vec = [(probe[0] - local[0][0]) / pl, (probe[1] - local[0][1]) / pl];

  let left = leftEdge(input.profile);
  let strips: ArmStrip[] = input.profile.map((s) => {
    const st: ArmStrip = { id: s.id, turn: s.turn, type: s.type, l: left, r: left - s.width, dir: s.dir };
    left -= s.width;
    return st;
  });
  if (!input.atStart) {
    strips = strips.reverse().map((s) => ({ ...s, l: -s.r, r: -s.l, dir: -s.dir as 1 | -1 }));
  }
  // Fahrbahn = Fahrstreifen samt direkt anliegender Rad- und Parkstreifen. Ein Radweg hinter
  // Gehweg oder Grün (Hochbordradweg) ist Seitenraum und läuft mit um die Ecke.
  const core = strips.map((s, i) => (s.type === 'drive' || s.type === 'bus' || s.type === 'tram' ? i : -1)).filter((i) => i >= 0);
  const cwIdx = core.length ? core : strips.map((s, i) => (STRIP_TYPES[s.type].carriageway ? i : -1)).filter((i) => i >= 0);
  const hasCw = cwIdx.length > 0;
  let first = hasCw ? cwIdx[0] : 0;
  let last = hasCw ? cwIdx[cwIdx.length - 1] : strips.length - 1;
  if (core.length) {
    while (first > 0 && STRIP_TYPES[strips[first - 1].type].carriageway) first--;
    while (last < strips.length - 1 && STRIP_TYPES[strips[last + 1].type].carriageway) last++;
  }

  const ang = Math.atan2(d[1], d[0]);
  return {
    ...input,
    local,
    len,
    o: local[0],
    d,
    n: leftNormal(d),
    ang,
    pa: ang,
    strips,
    hasCw,
    cL: strips[first].l,
    cR: strips[last].r,
    left: hasCw ? strips.slice(0, first).reverse() : [],
    right: hasCw ? strips.slice(last + 1) : [],
    trim: 0.5,
  };
}

/** schmaler Rest: mittlere Breite (2·Fläche/Umfang) unter 0,3 m bei mehr als 3 m Umfang */
function sliver(pts: Vec[]): boolean {
  let a = 0, per = 0;
  for (let i = 0; i < pts.length; i++) {
    const [p, q] = [pts[i], pts[(i + 1) % pts.length]];
    a += p[0] * q[1] - q[0] * p[1];
    per += Math.hypot(q[0] - p[0], q[1] - p[1]);
  }
  return per > 3 && Math.abs(a) / per < 0.3;
}

function arcPoints(c: Vec, r: number, a0: number, sweep: number, r1 = r): Vec[] {
  const steps = Math.max(2, Math.ceil(Math.abs(sweep) / (4 * DEG)));
  const out: Vec[] = [];
  for (let k = 0; k <= steps; k++) {
    const w = a0 + (sweep * k) / steps;
    const rr = r + ((r1 - r) * k) / steps;
    out.push([c[0] + rr * Math.cos(w), c[1] + rr * Math.sin(w)]);
  }
  return out;
}

/** Bogenlänge des Fußpunkts von p auf der (gekrümmten) Armlinie */
function projS(x: { local: Vec[] }, p: Vec): number {
  let best = 0, bd = Infinity, acc = 0;
  for (let i = 1; i < x.local.length; i++) {
    const a = x.local[i - 1], b = x.local[i];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy || 1;
    const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    const ex = a[0] + dx * u - p[0], ey = a[1] + dy * u - p[1];
    const d = ex * ex + ey * ey;
    const l = Math.sqrt(l2);
    if (d < bd) {
      bd = d;
      best = acc + u * l;
    }
    acc += l;
  }
  return best;
}

/** Konvexe Hülle (Monotone Chain), gegen den Uhrzeigersinn */
function convexHull(pts: Vec[]): Vec[] {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: Vec, a: Vec, b: Vec) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: Vec[]) => {
    const h: Vec[] = [];
    for (const q of list) {
      while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], q) <= 0) h.pop();
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...half(p), ...half(p.slice().reverse())];
}

const shortSweep = (a0: number, a1: number) => {
  let s = a1 - a0;
  while (s > Math.PI) s -= 2 * Math.PI;
  while (s <= -Math.PI) s += 2 * Math.PI;
  return s;
};
const angleOf = (v: Vec, c: Vec = [0, 0]) => Math.atan2(v[1] - c[1], v[0] - c[0]);

/** Kreisbogen (Radius r), der die linke Kante von a mit der rechten Kante von b verbindet. */
function fillet(a: Arm, offA: number, b: Arm, offB: number, r: number) {
  const hit = intersectLines(add(a.o, mul(a.n, offA + r)), a.d, add(b.o, mul(b.n, offB - r)), b.d);
  if (!hit || hit[0] < 0 || hit[1] < 0) return null;
  const [s, t] = hit;
  const c = add(a.o, add(mul(a.d, s), mul(a.n, offA + r)));
  const ta = add(a.o, add(mul(a.d, s), mul(a.n, offA)));
  const tb = add(b.o, add(mul(b.d, t), mul(b.n, offB)));
  const a0 = angleOf(ta, c);
  return { s, t, arc: arcPoints(c, r, a0, shortSweep(a0, angleOf(tb, c))) };
}

/**
 * Ausrundung zwischen einer Armkante (Offset `off`, Seite sigma = +1 links / −1 rechts)
 * und dem Kreis mit Radius `R` um den Knoten. Liefert die Punkte von der Kante zum Kreis.
 */
function circleFillet(arm: Arm, off: number, sigma: 1 | -1, R: number, rf: number) {
  const oc = off + sigma * rf;
  const s = alongToRadius(arm, oc, R + rf);
  if (s === null) return null;
  const c = add(arm.o, add(mul(arm.d, s), mul(arm.n, oc)));
  const t1 = add(arm.o, add(mul(arm.d, s), mul(arm.n, off)));
  const t2 = mul(c, R / (R + rf));
  const a0 = angleOf(t1, c);
  return { s, pts: arcPoints(c, rf, a0, shortSweep(a0, angleOf(t2, c))), end: t2 };
}

/** Bogenlänge, ab der ein Linienzug den Kreis (Radius r um die Mitte) endgültig verlässt */
function exitOf(pts: Vec[], r: number): number {
  let acc = 0, out = 0;
  for (let i = 1; i < pts.length && acc < ARM_LOOKAHEAD; i++) {
    const [p, q] = [pts[i - 1], pts[i]];
    const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const steps = Math.max(1, Math.ceil(l / 0.5));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      if (Math.hypot(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t) <= r) out = acc + l * t;
    }
    acc += l;
  }
  return out;
}

/** erster Schnitt zweier Linienzüge: Segment i von p, Segment j von q */
function crossPolylines(p: Vec[], q: Vec[]): { i: number; j: number; p: Vec } | null {
  for (let i = 0; i + 1 < p.length; i++)
    for (let j = 0; j + 1 < q.length; j++) {
      const d1: Vec = [p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1]];
      const d2: Vec = [q[j + 1][0] - q[j][0], q[j + 1][1] - q[j][1]];
      const den = d1[0] * d2[1] - d1[1] * d2[0];
      if (Math.abs(den) < 1e-12) continue;
      const ex = q[j][0] - p[i][0], ey = q[j][1] - p[i][1];
      const u = (ex * d2[1] - ey * d2[0]) / den, v = (ex * d1[1] - ey * d1[0]) / den;
      if (u >= 0 && u <= 1 && v >= 0 && v <= 1) return { i, j, p: [p[i][0] + u * d1[0], p[i][1] + u * d1[1]] };
    }
  return null;
}

/** Strecke entlang der Armgeraden (Querversatz off), bis sie den Kreis mit Radius r um die Mitte schneidet */
function alongToRadius(arm: Arm, off: number, r: number): number | null {
  const q = add(arm.o, mul(arm.n, off));
  const b = q[0] * arm.d[0] + q[1] * arm.d[1];
  const h = b * b - (q[0] * q[0] + q[1] * q[1] - r * r);
  if (h <= 0) return null;
  const s = -b + Math.sqrt(h);
  return s > 0 ? s : null;
}

/**
 * Seitenstreifen beider Arme um die Ecke zusammenführen. Zugeordnet wird von außen nach innen
 * (gleiche Typen gehen ineinander über); was nur auf einer Seite existiert, läuft um die Ecke
 * auf null aus — z. B. ein Grünstreifen, der an der Querstraße endet.
 */
function sideLayout(A: ArmStrip[], B: ArmStrip[]) {
  const a = A.slice().reverse(), b = B.slice().reverse();
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i].type === b[j].type ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const w = (x: ArmStrip) => x.l - x.r;
  let rows: { type: StripType; wa: number; wb: number }[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i].type === b[j].type) rows.push({ type: a[i].type, wa: w(a[i++]), wb: w(b[j++]) });
    else if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) rows.push({ type: a[i].type, wa: w(a[i++]), wb: 0 });
    else rows.push({ type: b[j].type, wa: 0, wb: w(b[j++]) });
  }
  rows.reverse();
  // Streifen nur auf einer Seite (Grün an der einen Straße, an der anderen nicht) enden an der
  // Ecke; ihre Breite übernimmt ein durchgehender Streifen, bevorzugt der Gehweg
  const both = rows.filter((r) => r.wa > 0 && r.wb > 0);
  if (both.length && both.length < rows.length) {
    const walk = both.find((r) => r.type === 'sidewalk');
    rows.forEach((r, i) => {
      if (r.wa > 0 && r.wb > 0) return;
      const target = walk ?? rows.slice(i + 1).find((x) => x.wa > 0 && x.wb > 0) ?? rows.slice(0, i).reverse().find((x) => x.wa > 0 && x.wb > 0)!;
      target.wa += r.wa;
      target.wb += r.wb;
    });
    rows = both;
  }
  return { types: rows.map((r) => r.type), wa: rows.map((r) => r.wa), wb: rows.map((r) => r.wb) };
}

/** Kennung eines Zug-Endes am Knoten (Eigenschaft `arm`) */
/** Flächenarten, über die kein Fahrweg führt */
const WALL_KINDS = new Set(['sidewalk', 'green', 'median', 'island']);

/** Haltlinie aus OSM bzw. gezogen: höchstens so weit vor dem Kreuzungsrand (m) */
export const STOP_REACH = 30;

export const armKey = (a: { segId: string; atStart: boolean }) => `${a.segId}|${a.atStart ? 1 : 0}`;

export function buildJunction(
  key: string,
  node: LngLat,
  inputs: ArmInput[],
  st: JunctionSettings,
  style: MarkingStyle = 'de',
): JunctionResult {
  const proj = localProjection(node);
  const arms = inputs
    .map((i) => makeArm(i, proj.fwd))
    .filter((a): a is Arm => !!a)
    .sort((x, y) => x.ang - y.ang);
  const nodes = [...new Set(inputs.map((i) => i.node ?? key))];
  const inner0 = [...new Set(inputs.filter((i) => i.internal).flatMap((i) => i.segId.split('+')))].sort();
  const res: JunctionResult = { info: { key, nodes, center: node, inner: inner0, arms: [], lanes: [], links: [] }, surfaces: [], markings: [], decor: [], trims: [] };
  if (arms.length < 2) return res;
  /** Kreuzungsbereich aus mehreren Knoten */
  const cluster = nodes.length > 1;
  /** äußere Arme: alle außer den Verbindungsstücken innerhalb des Bereichs */
  const ext = arms.filter((a) => !a.internal);
  const roundabout = st.kind !== 'cross' && ext.every((a) => a.hasCw);
  const mini = roundabout && st.kind === 'mini';
  const R = st.rbRadius;
  const crossingOf = (x: { armId: string }) => st.armCrossing?.[x.armId] ?? st.crossing;

  // 1. Ecken: Ausrundungen je Kante, daraus die Rückschnitte der Arme. Reihenfolge je Knoten;
  // im Kreisverkehr aus mehreren Knoten um die Kreismitte (Verbindungsstücke liegen unter dem Ring)
  const groups: Arm[][] = [];
  /** Punkte der Kreisfahrbahn: werden nie abgeschnitten */
  const ringPts = new WeakSet<Vec>();
  if (roundabout) {
    if (cluster)
      for (const a of ext) {
        const s = alongToRadius(a, 0, R + 1);
        const q = s === null ? a.d : add(a.o, mul(a.d, s));
        a.pa = Math.atan2(q[1], q[0]);
      }
    groups.push(ext.slice().sort((x, y) => x.pa - y.pa));
  } else {
    const byNode = new Map<string, Arm[]>();
    for (const a of arms) {
      const k = a.node ?? key;
      const g = byNode.get(k);
      if (g) g.push(a);
      else byNode.set(k, [a]);
    }
    groups.push(...byNode.values());
  }
  const corners: Corner[] = groups.flatMap((g) => g.map((a, i) => {
    const b = g[(i + 1) % g.length];
    let gap = b.pa - a.pa;
    if (gap <= 0) gap += 2 * Math.PI;
    const { types, wa, wb } = sideLayout(a.left, b.right);
    const radius = a.hasCw && b.hasCw ? (st.radiusByClass && cornerRadius(a.cls, b.cls)) || st.radius : 1.5;
    // Kanten der Ecke: Bordstein (k = 0) und die Grenzen der Seitenstreifen nach außen
    const offs: { offA: number; offB: number; dd: number }[] = [];
    for (let k = 0, da = 0, db = 0; k <= types.length; k++) {
      offs.push({ offA: a.cL + da, offB: b.cR - db, dd: (da + db) / 2 });
      da += wa[k] ?? 0;
      db += wb[k] ?? 0;
    }
    let mids: Vec[][] = offs.map(() => []);
    if (roundabout) {
      // Ausrundung muss in den Anteil des Arms passen (Nachbarknoten), sonst kleiner oder ohne
      const cap = (x: Arm) => Math.min(x.maxTrim ?? Infinity, x.len - 0.3, ARM_LOOKAHEAD - 1) - 0.5;
      const [capA, capB] = [cap(a), cap(b)];
      /** Ausrundung zum Kreis; 'none' = Kante trifft den Kreis nicht, null = passt nicht */
      const side = (x: Arm, off: number, sigma: 1 | -1, Rr: number, r: number, limit: number, last: boolean) => {
        const f = circleFillet(x, off, sigma, Rr, r);
        if (!f) return 'none';
        if (f.s <= limit) return f;
        if (!last) return null;
        // ohne Ausrundung: Kante bis zum Kreis, notfalls radial hinaus
        const s = Math.max(0, Math.min(alongToRadius(x, off, Rr) ?? limit, limit));
        const p = add(x.o, add(mul(x.d, s), mul(x.n, off)));
        const end = mul(p, Rr / (Math.hypot(p[0], p[1]) || 1));
        return { s, pts: [p, end], end };
      };
      for (let r0 = radius; ; r0 *= 0.7) {
        const last = r0 * 0.7 < 0.4;
        const fs = offs.map(({ offA, offB, dd }) => {
          const r = Math.max(r0 - dd, Math.min(0.75, r0));
          const [da, db] = [offA - a.cL, b.cR - offB];
          const fa = side(a, offA, 1, R + da, r, capA, last);
          const fb = side(b, offB, -1, R + db, r, capB, last);
          return fa === null || fb === null ? null : fa === 'none' || fb === 'none' ? 'none' : { fa, fb, da, db };
        });
        if (fs.some((f) => f === null)) continue;
        mids = fs.map((f) => {
          if (!f || f === 'none') return [];
          const { fa, fb, da, db } = f;
          const a0 = angleOf(fa.end);
          let sweep = angleOf(fb.end) - a0;
          while (sweep < 0) sweep += 2 * Math.PI;
          // Ausrundungen überlappen (Arme zu dicht) → ohne Kreisstück, am Schnittpunkt verbinden
          const ring = sweep < Math.min(gap + 0.5, 2 * Math.PI - 0.05) ? arcPoints([0, 0], R + da, a0, sweep, R + db) : [];
          a.trim = Math.max(a.trim, fa.s + 0.5);
          b.trim = Math.max(b.trim, fb.s + 0.5);
          for (const p of ring) ringPts.add(p);
          const pb = fb.pts.slice().reverse();
          if (!ring.length) {
            const x = crossPolylines(fa.pts, pb);
            if (x) return [...fa.pts.slice(0, x.i + 1), x.p, ...pb.slice(x.j + 1)];
          }
          return [...fa.pts, ...ring, ...pb];
        });
        break;
      }
    } else if (gap < 175 * DEG) {
      // ein Radius für die ganze Ecke (Kanten bleiben gleichlaufend); so weit verkleinert, dass die
      // Ausrundung in den Anteil des Arms passt — spitze Ecken (Gabelungen) höchstens ACUTE_TRIM lang
      const cap = (x: Arm) => Math.min(x.maxTrim ?? Infinity, x.len - 0.3, ARM_LOOKAHEAD - 1, gap < 60 * DEG ? ACUTE_TRIM : Infinity);
      const [capA, capB] = [cap(a), cap(b)];
      for (let r0 = radius; ; r0 *= 0.7) {
        const fs = offs.map((o) => fillet(a, o.offA, b, o.offB, Math.max(r0 - o.dd, Math.min(0.75, r0))));
        if (r0 * 0.7 >= 0.4 && fs.some((f) => f && (f.s > capA || f.t > capB))) continue;
        mids = fs.map((f) => f?.arc ?? []);
        for (const f of fs) {
          if (!f) continue;
          a.trim = Math.max(a.trim, f.s);
          b.trim = Math.max(b.trim, f.t);
        }
        break;
      }
    } else if (gap > 185 * DEG) {
      // Außenseite eines Knicks: Gehrung statt Ausrundung, bei spitzem Knick abgeschrägt
      mids = offs.map(({ offA, offB }) => {
        const hit = intersectLines(add(a.o, mul(a.n, offA)), a.d, add(b.o, mul(b.n, offB)), b.d);
        const limit = Math.max(3, 1.5 * Math.max(Math.abs(offA), Math.abs(offB)));
        return hit && Math.abs(hit[0]) < limit && Math.abs(hit[1]) < limit ? [add(a.o, add(mul(a.d, hit[0]), mul(a.n, offA)))] : [];
      });
    }
    const bounds: Boundary[] = offs.map((o, k) => ({ offA: o.offA, offB: o.offB, mid: mids[k] }));
    return { a, b, bounds, types, wa, wb };
  }));

  for (const a of arms) {
    if (roundabout && a.internal) {
      // Verbindungsstück unter dem Ring: ganz der Kreuzung zugeschlagen
      a.trim = Math.min(a.share ?? a.len / 2, a.len);
      continue;
    }
    if (roundabout) a.trim = Math.max(a.trim, cluster ? Math.max(alongToRadius(a, 0, R + 1) ?? R + 1, exitOf(a.local, R + 1)) : R + 1);
    a.trim = Math.min(a.trim, Math.max(0, a.len - 0.3), a.maxTrim ?? Infinity, ARM_LOOKAHEAD - 1);
  }
  /**
   * Bis wohin (Bogenlänge ab Knoten) dieser Knoten Elemente auf einen Arm setzen darf: Liegt am
   * anderen Ende ein weiterer Knoten, gehört jedem sein Anteil. Was nicht passt, wird verkürzt oder entfällt.
   */
  const reach = (x: Arm) => Math.min(x.len, x.share ?? (x.both ? (x.length ?? x.len) / 2 : x.length ?? x.len));

  // 2. Flächen
  const ends = new Map(
    arms.map((a) => {
      const { p, t } = pointAt(a.local, a.trim);
      const n = leftNormal(t);
      return [a, (off: number) => add(p, mul(n, off))] as const;
    }),
  );
  const at = (a: Arm, off: number) => ends.get(a)!(off);
  /** Punkt auf dem Arm bei Bogenlänge s und Querversatz off */
  const atS = (a: Arm, s: number, off: number) => {
    const { p, t } = pointAt(a.local, s);
    return add(p, mul(leftNormal(t), off));
  };
  const ring = (pts: Vec[]) => {
    const r = dedupe(pts, 0.01).map(proj.inv);
    return [...r, r[0]];
  };
  /** Elemente einer Zufahrt: Ebene folgt dem Arm */
  let armTag: string | undefined;
  /** kind: Art des Elements (für Prüfungen und Auswahl), z. B. zebra, stopline, arrow, sign, asphalt oder Streifentyp */
  const push = (to: Feature<Polygon>[], pts: Vec[], color: string, rank = 0, kind?: string) => {
    // Flächen ohne Inhalt (alle Punkte auf einer Linie) nicht ausgeben
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
      const [p, q] = [pts[i], pts[(i + 1) % pts.length]];
      a += p[0] * q[1] - q[0] * p[1];
    }
    if (Math.abs(a) < 0.004) return; // doppelte Fläche: unter 0,002 m² ist nichts zu sehen
    // Flächen ohne gefaltete Ecken (Markierungen sind einfache Formen)
    const shape = to === res.surfaces && pts.length > 3 ? simpleRing(dedupe(pts, 0.01)) : pts;
    const coords = ring(shape);
    if (to === res.surfaces && kind && WALL_KINDS.has(kind)) (res.info.walls ??= []).push(coords);
    to.push({ type: 'Feature', properties: { node: key, color, rank, ...(kind ? { kind } : {}), ...(armTag ? { arm: armTag } : {}) }, geometry: { type: 'Polygon', coordinates: [coords] } });
  };
  const anyCw = arms.some((a) => a.hasCw);

  /** Eckbogen der Hülle bis zum Scheitel */
  const hullCorner = (A: Arm, B: Arm): Vec[] => {
    const P = at(A, A.cL), Q = at(B, B.cR);
    // Scheitel auf den Armgeraden
    const x = intersectLines(add(A.o, mul(A.n, A.cL)), A.d, add(B.o, mul(B.n, B.cR)), B.d);
    if (!x || x[0] > A.trim || x[1] > B.trim || x[0] < A.trim - 80 || x[1] < B.trim - 80) return [];
    const X = add(A.o, add(mul(A.d, x[0]), mul(A.n, A.cL)));
    const out: Vec[] = [];
    for (let k = 1; k < 6; k++) {
      const u = k / 6, v = 1 - u;
      out.push([v * v * P[0] + 2 * v * u * X[0] + u * u * Q[0], v * v * P[1] + 2 * v * u * X[1] + u * u * Q[1]]);
    }
    return out;
  };
  /** Hülle der Armenden: Fahrbahnkanten im Umlauf, dazwischen Eckbögen bis höchstens zum Scheitel */
  const hullOf = (order: Arm[]): Vec[] => {
    const hull: Vec[] = [];
    for (const [i, A] of order.entries()) {
      hull.push(at(A, A.cR), at(A, A.cL));
      if (order.length >= 2) hull.push(...hullCorner(A, order[(i + 1) % order.length]));
    }
    return hull;
  };
  const armMid = (a: Arm) => at(a, (a.cL + a.cR) / 2);
  const radial = hullOf(ext.slice().sort((x, y) => angleOf(armMid(x)) - angleOf(armMid(y))));
  if (radial.length >= 3) res.info.hull = ring(radial);

  /** Ausrundung auf den tatsächlichen Rückschnitt begrenzen: Punkte jenseits davon würden die Ecke falten */
  const clip = (c: Corner, mid: Vec[]) => mid.filter((p) => ringPts.has(p) || (projS(c.a, p) <= c.a.trim + 0.01 && projS(c.b, p) <= c.b.trim + 0.01));
  /** Ecken am Außenrand der Fläche (bei mehreren Knoten nicht die Innenecken zwischen Verbindungsstücken) */
  let outer: Set<Corner> | null = null;
  if (cluster && !roundabout) {
    // Umlauf um den Bereich: Arm → Ecke → nächster Arm; Verbindungsstücke entlang ihrer Kante
    const cornerOf = new Map(corners.map((c) => [c.a, c]));
    const twinOf = new Map<Arm, Arm>();
    for (const a of arms) {
      if (!a.internal) continue;
      const t = arms.find((b) => b !== a && b.internal && b.segId === a.segId && b.atStart !== a.atStart);
      if (t) twinOf.set(a, t);
    }
    outer = new Set();
    const seen = new Set<Arm>();
    for (const e of ext) {
      if (seen.has(e)) continue;
      const path: Vec[] = [];
      /** Hülle entlang des Umlaufs */
      const hullPath: Vec[] = [];
      let cur = e, closed = false;
      const walk: Arm[] = [];
      for (let guard = 0; guard <= 2 * arms.length; guard++) {
        let from = cur;
        const tw = twinOf.get(cur);
        if (tw) {
          const n0 = path.length;
          path.push(at(cur, cur.cR));
          const s0 = cur.trim, s1 = cur.len - tw.trim;
          if (s1 - s0 > 0.2) path.push(...offsetPolyline(slicePolyline(cur.local, s0, s1), cur.cR).slice(1, -1));
          path.push(at(tw, tw.cL));
          hullPath.push(...path.slice(n0));
          from = tw;
        } else {
          seen.add(cur);
          walk.push(cur);
          path.push(at(cur, cur.cR), at(cur, cur.cL));
          hullPath.push(at(cur, cur.cR), at(cur, cur.cL));
        }
        const c = cornerOf.get(from);
        if (!c) break;
        outer.add(c);
        path.push(...clip(c, c.bounds[0].mid));
        hullPath.push(...hullCorner(from, c.b));
        cur = c.b;
        if (cur === e) {
          closed = true;
          break;
        }
      }
      // Umlauf nicht geschlossen (verworrene Lage): Hülle statt einer offenen Fläche
      if (closed && walk.length >= 2) res.info.hull = ring(hullPath);
      push(res.surfaces, closed ? path : radial.length >= 3 ? radial : convexHull(path), anyCw ? STRIP_TYPES.drive.color : STRIP_TYPES.sidewalk.color, 5, anyCw ? 'asphalt' : 'sidewalk');
    }
  } else {
    const asphalt: Vec[] = [];
    for (const c of corners) asphalt.push(at(c.a, c.a.cR), at(c.a, c.a.cL), ...clip(c, c.bounds[0].mid));
    // Nur Fußwege (Fußgängerzone, Platz) oder gefaltete Fläche (spitz zusammenlaufende
    // Einbahnen, Wendestelle): Hülle der Armenden
    const folded = anyCw && sliver(simpleRing(dedupe(asphalt, 0.01)));
    push(res.surfaces, anyCw && !folded ? asphalt : convexHull(asphalt), anyCw ? STRIP_TYPES.drive.color : STRIP_TYPES.sidewalk.color, 5, anyCw ? 'asphalt' : 'sidewalk');
  }

  for (const c of corners) {
    if (outer && !outer.has(c)) continue;
    // Kreisverkehr: Ecke ganz abgeschnitten (Arme überlappen) → kein Seitenraum
    if (roundabout && c.bounds[0].mid.length && !clip(c, c.bounds[0].mid).length) continue;
    const paths = c.bounds.map((bd) => [at(c.a, bd.offA), ...clip(c, bd.mid), at(c.b, bd.offB)]);
    /**
     * Streifen, den es nur auf einer Seite der Ecke gibt (Gehweg an der einen Straße, an der
     * anderen nicht): endet in der Mitte des Eckbogens. Liefe er bis zum Rückschnitt des anderen
     * Arms aus, entstünde bei spitzen Ecken ein langer Keil neben dessen Fahrbahn.
     */
    const half = (k: number, side: 'a' | 'b') => {
      const mid = clip(c, c.bounds[k].mid);
      const m = Math.ceil(mid.length / 2);
      return side === 'a' ? [at(c.a, c.bounds[k].offA), ...mid.slice(0, m)] : [...mid.slice(m - 1), at(c.b, c.bounds[k].offB)];
    };
    c.types.forEach((type, k) => {
      const color = type === 'median' ? STRIP_TYPES.sidewalk.color : STRIP_TYPES[type].color;
      // auch wenn eine der Ausrundungen fehlt (Bogenmitte läge hinter dem Knoten): dann endet der
      // Streifen an der Armkante, statt bis zum Rückschnitt des anderen Arms auszulaufen
      const oneSided = c.wa[k] === 0 || c.wb[k] === 0;
      const side = c.wb[k] === 0 ? 'a' : 'b';
      const poly = oneSided ? [...half(k, side), ...half(k + 1, side).reverse()] : [...paths[k], ...paths[k + 1].slice().reverse()];
      // auslaufender Streifen, der nur noch ein schmaler Rest wäre: endet am Rückschnitt
      if (oneSided && sliver(poly)) return;
      push(res.surfaces, poly, color, STRIP_TYPES[type].rank, type === 'median' ? 'sidewalk' : type);
    });
    if (c.types.length && anyCw) {
      for (const poly of linePolygons(dedupe(paths[0], 0.01), 0.2)) push(res.markings, poly, CURB);
    }
  }

  /** Fahrbahnteiler je Arm (Querversatz): Markierungen werden dort unterbrochen, er dient als Querungsinsel */
  const splitOf = new Map<Arm, { lo: number; hi: number }>();
  /** Querintervall [lo, hi] ohne den Fahrbahnteiler des Arms */
  const outsideSplit = (x: Arm, lo: number, hi: number): [number, number][] => {
    const g = splitOf.get(x);
    if (!g || g.hi <= lo || g.lo >= hi) return [[lo, hi]];
    return ([[lo, g.lo], [g.hi, hi]] as [number, number][]).filter(([p, q]) => q - p > 0.3);
  };

  // 3. Kreisverkehr: überfahrbarer Innenring, bepflanzte Mittelinsel, Fahrbahnteiler
  if (roundabout) {
    const apron = R - st.rbLane;
    const island = mini ? 0 : apron - 1.8;
    const ringLine = style === 'us' ? YELLOW : CURB;
    if (mini) {
      // überfahrbare, aufgemalte Mittelinsel
      const r = Math.max(1.5, apron);
      push(res.surfaces, circle([0, 0], r, 48), '#e9e4d8', 6, 'island');
      for (const poly of linePolygons(circle([0, 0], r, 48), 0.2)) push(res.markings, poly, WHITE);
    } else if (apron > 1) {
      push(res.surfaces, circle([0, 0], apron, 64), STRIP_TYPES.sidewalk.color, 6, 'island');
      for (const poly of linePolygons(circle([0, 0], apron + 0.25, 64), 0.12)) push(res.markings, poly, ringLine);
    }
    if (island > 1) {
      push(res.surfaces, circle([0, 0], island, 64), STRIP_TYPES.green.color, 7, 'green');
      const rnd = rand(key);
      const pushDecor = (pts: Vec[], color: string, rank: number) => push(res.decor, pts, color, rank);
      const big = Math.min(3.5, island * 0.45);
      tree(pushDecor, [island * 0.12, island * 0.15], big, rnd);
      if (island > 5) {
        const n = 3 + Math.floor(rnd() * 2);
        for (let i = 0; i < n; i++) {
          const w = (i / n) * 2 * Math.PI + rnd();
          const d = island * 0.55;
          tree(pushDecor, [d * Math.cos(w), d * Math.sin(w)], Math.min(2.2, island * 0.25) * (0.8 + rnd() * 0.4), rnd);
        }
      }
    }
    if ((st.rbLanes ?? 1) === 2) {
      // zweistreifiger Kreis: Leitlinie zwischen den Fahrstreifen
      for (const poly of linePolygons(circle([0, 0], R - st.rbLane / 2, 96), 0.12, [3, 3])) push(res.markings, poly, WHITE);
    }
    // Fahrbahnteiler: sandfarbene Keile zwischen Zu- und Ausfahrt (nicht beim Mini-Kreisel)
    for (const a of mini ? [] : ext) {
      const lanes = a.strips.filter((s) => STRIP_TYPES[s.type].carriageway && STRIP_TYPES[s.type].directional);
      const split = lanes.findIndex((s, i) => i > 0 && s.dir !== lanes[i - 1].dir);
      if (split < 0) continue;
      const o = lanes[split].l;
      const s0 = a.trim - 1.5, s1 = Math.min(a.trim + (crossingOf(a) !== 'none' ? 13 : 9), reach(a) - 0.5);
      if (s0 < 0 || s1 - a.trim < 4) continue;
      const wedge: Vec[] = [];
      const steps = 8;
      for (let i = 0; i <= steps; i++) {
        const s = s0 + ((s1 - s0) * i) / steps;
        wedge.push(atS(a, s, o + 0.95 - (0.7 * i) / steps));
      }
      for (let i = steps; i >= 0; i--) {
        const s = s0 + ((s1 - s0) * i) / steps;
        wedge.push(atS(a, s, o - 0.95 + (0.7 * i) / steps));
      }
      push(res.surfaces, wedge, STRIP_TYPES.sidewalk.color, 8, 'island');
      splitOf.set(a, { lo: o - 1.1, hi: o + 1.1 });
      for (const poly of linePolygons([...wedge, wedge[0]], 0.12)) push(res.markings, poly, ringLine);
    }
  }

  /** Form in Zufahrtsrichtung an Position s / Querversatz off setzen (x zeigt zum Knoten) */
  let signNo = 0;
  const place = (x: Arm, s: number, off: number, shape: Shape[], to: Feature<Polygon>[], kind?: string) => {
    const { p, t } = pointAt(x.local, s);
    const n = leftNormal(t);
    const c = add(p, mul(n, off));
    const from = to.length;
    for (const sh of shape) {
      push(to, sh.pts.map(([u, v]) => add(add(c, mul(t, -u)), mul(n, -v))), sh.color, sh.rank ?? 0, kind);
    }
    // Teile eines Schilds gehören zusammen (die Darstellung entfernt ein Schild nur ganz)
    if (kind === 'sign') for (const f of to.slice(from)) f.properties!.sid = `${key}#${signNo}`;
    if (kind === 'sign') signNo++;
  };

  /** Querversatz für Schilder und Ampeln: auf dem Gehweg bzw. Grünstreifen rechts der Zufahrt */
  const signOffset = (x: Arm) => {
    let edge = x.cL;
    for (const s of x.left) {
      if (s.type === 'sidewalk' || s.type === 'green' || s.type === 'median') return Math.min((s.l + s.r) / 2, s.r + 1);
      edge = s.l;
    }
    return edge + 0.8;
  };

  // 4. Querungen je Arm
  const lineAtOf = new Map<Arm, number>();
  const keepOutOf = new Map<Arm, number>();
  /** zusammenhängende Gruppen befahrener Streifen (Mittelinseln unterbrechen die Querung) */
  const drivenGroups = (x: Arm) => {
    const out: { hi: number; lo: number }[] = [];
    let cur: { hi: number; lo: number } | null = null;
    for (const s of x.strips) {
      if (s.type === 'drive' || s.type === 'bus' || s.type === 'tram') {
        if (cur) cur.lo = s.r;
        else cur = { hi: s.l, lo: s.r };
      } else if (cur && STRIP_TYPES[s.type].carriageway && s.type !== 'parking') {
        cur.lo = s.r; // Radstreifen auf der Fahrbahn gehören zur Querung (abgesetzte Radwege sind Seitenraum)
      } else if (cur) {
        out.push(cur);
        cur = null;
      }
    }
    if (cur) out.push(cur);
    return out;
  };
  /** Verbindungsstück zwischen zwei nahen Knoten — wird wie Kreuzungsinneres behandelt */
  const inner = (x: Arm) => !!x.internal || (!!x.both && (x.length ?? Infinity) < 30);
  /** Arm innerhalb einer Anlage: keine Haltlinie, kein Schild */
  const free = (x: Arm) => x.ctl?.mode === 'free';
  for (const a of arms) {
    armTag = armKey(a);
    let keepOut = 1.3;
    let lineAt = a.trim + 0.3;
    // Fußgängerquerung nur über die Fahrstreifen — Radwege bekommen ihre eigene Furt
    const driven = a.strips.filter((s) => s.type === 'drive' || s.type === 'bus' || s.type === 'tram');
    // Querung nur, wenn sie samt Haltlinie in den eigenen Teil des Arms passt
    const fits = a.trim + (roundabout ? 4 : 1) + CROSSING_LEN + 1.5 <= Math.min(reach(a), (a.change ?? Infinity) - 1);
    const crossing = inner(a) || !fits ? 'none' : crossingOf(a);
    if (crossing !== 'none' && driven.length) {
      const [hi, lo] = [driven[0].l, driven[driven.length - 1].r];
      const s0 = a.trim + (roundabout ? 4 : 1);
      if (crossing === 'zebra') {
        // Balken als Rechtecke in einem geraden Rahmen — auch auf gekrümmten Armen parallel
        const { p, t } = pointAt(a.local, s0 + CROSSING_LEN / 2);
        const n = leftNormal(t);
        const at2 = (u: number, o: number) => add(add(p, mul(t, u)), mul(n, o));
        const half = CROSSING_LEN / 2;
        for (const g of drivenGroups(a)) {
          for (const [glo, ghi] of outsideSplit(a, g.lo, g.hi))
            for (let o = glo + 0.3; o + 0.5 <= ghi - 0.2; o += 1) {
              push(res.markings, [at2(-half, o), at2(half, o), at2(half, o + 0.5), at2(-half, o + 0.5)], WHITE, 0, 'zebra');
            }
        }
      } else {
        for (const s of [s0, s0 + CROSSING_LEN])
          for (const [p, q] of outsideSplit(a, lo, hi))
            for (const poly of linePolygons([atS(a, s, p), atS(a, s, q)], 0.25, [0.5, 0.3])) push(res.markings, poly, WHITE, 0, 'crossing');
      }
      // Grünstreifen und Mittelinseln im Querungsbereich gepflastert, damit der Weg nicht im Beet endet
      {
        const { p, t } = pointAt(a.local, s0 + CROSSING_LEN / 2);
        const n = leftNormal(t);
        const at2 = (u: number, o: number) => add(add(p, mul(t, u)), mul(n, o));
        const half = CROSSING_LEN / 2 + 0.3;
        const pave = (s: ArmStrip) => {
          push(res.surfaces, [at2(-half, s.r), at2(half, s.r), at2(half, s.l), at2(-half, s.l)], STRIP_TYPES.sidewalk.color, 8, 'sidewalk');
          for (const u of [-half, half]) for (const poly of linePolygons([at2(u, s.r), at2(u, s.l)], 0.15)) push(res.markings, poly, CURB);
        };
        const planted = (s: ArmStrip) => s.type === 'green' || s.type === 'median';
        for (const side of [a.left, a.right])
          for (const s of side) {
            if (s.type === 'sidewalk') break;
            if (planted(s)) pave(s);
          }
        for (const s of a.strips) if (planted(s) && s.r >= a.cR - 0.01 && s.l <= a.cL + 0.01) pave(s);
      }
      // Haltlinie hinter der Querung; im Kreisverkehr bleibt die Wartelinie am Ring
      if (!roundabout) lineAt = s0 + CROSSING_LEN + 1;
      keepOut = s0 + CROSSING_LEN + 2 - a.trim;
    }
    // Haltlinie an der Ampel bzw. am Stoppschild (OSM oder gezogen): nicht in der Fläche, bis 30 m davor
    const want = a.ctl ? a.ctl.stop : st.stopAt?.[a.armId];
    const holds = a.ctl?.rule ?? armRuleOf(st, a.armId, false);
    if (want !== undefined && (holds === 'signal' || holds === 'stop') && !roundabout && want > lineAt && want <= lineAt + STOP_REACH && want <= (a.length ?? Infinity) - 2) lineAt = want;
    lineAtOf.set(a, lineAt);
    // Abbiegepfeile brauchen Platz vor der Haltlinie: Leitlinien dort aussparen
    if (!roundabout && ext.length >= 3) keepOut = Math.max(keepOut, lineAt - a.trim + 9);
    keepOut = Math.min(keepOut, Math.max(0.5, reach(a) - a.trim));
    keepOutOf.set(a, keepOut);
    // Mittelinsel zwischen den Fahrtrichtungen läuft bei einer Querung als Fußgänger-Insel bis an den Knoten
    const hasMedian = a.strips.some((x, i) => x.type === 'median' && i > 0 && i < a.strips.length - 1);
    const median = crossing !== 'none' && hasMedian && !roundabout ? 0.5 : keepOut;
    res.trims.push({ segId: a.segId, atStart: a.atStart, trim: a.trim, keepOut, median });
    // Zeichen 350 vor Zebrastreifen, rechts in Zufahrtsrichtung
    if (crossing === 'zebra' && driven.length) {
      const sSign = a.trim + (roundabout ? 4 : 1) + CROSSING_LEN + 5.5;
      if (sSign < reach(a) - 1) place(a, sSign, signOffset(a), zebraSign(), res.decor, 'sign');
    }
  }
  armTag = undefined;

  // 5. Spurverbindungen (automatisch aus Pfeilen und Geometrie, oder im Editor festgelegt)
  const isLane = (x: ArmStrip) => x.type === 'drive' || x.type === 'bus';
  const isBike = (x: ArmStrip) => x.type === 'bike';
  /** Zufahrtsstreifen aus Fahrersicht von links nach rechts (Kfz bzw. Rad) */
  const inLanes = (x: Arm, bike = false) =>
    x.strips.filter((l) => (bike ? isBike(l) : isLane(l)) && l.dir === -1).sort((p, q) => p.l + p.r - (q.l + q.r));
  /** Ausfahrtsstreifen aus Fahrersicht von links nach rechts */
  const outLanes = (x: Arm, bike = false) =>
    x.strips.filter((l) => (bike ? isBike(l) : isLane(l)) && l.dir === 1).sort((p, q) => q.l + q.r - (p.l + p.r));
  const moveOf = (from: Arm, to: Arm): Move | null => {
    if (from === to) return null;
    const t = shortSweep(from.ang + Math.PI, to.ang);
    // keine Kehren (Wenden über die Kreuzung)
    if (Math.abs(t) > 150 * DEG) return null;
    return Math.abs(t) < 40 * DEG ? 'straight' : t > 0 ? 'left' : 'right';
  };
  const allowed = (l: ArmStrip, i: number, n: number): Set<Move> => {
    // Radverkehr: geradeaus und rechts; links wird indirekt abgebogen
    if (l.type === 'bike') return new Set<Move>(['straight', 'right']);
    const t = l.turn;
    if (t) return new Set<Move>([...(t.includes('left') || t === 'all' ? ['left' as const] : []), ...(t.includes('straight') || t === 'all' ? ['straight' as const] : []), ...(t.includes('right') || t === 'all' ? ['right' as const] : [])]);
    if (n === 1) return new Set<Move>(['left', 'straight', 'right']);
    if (i === 0) return new Set<Move>(['left', 'straight']);
    if (i === n - 1) return new Set<Move>(['right', 'straight']);
    return new Set<Move>(['straight']);
  };
  const laneEnd = (x: Arm, l: ArmStrip) => {
    const { p, t } = pointAt(x.local, x.trim);
    return { p: add(p, mul(leftNormal(t), (l.l + l.r) / 2)), t };
  };
  const outOwner = new Map<string, { arm: Arm; lane: ArmStrip }>();
  for (const x of ext) for (const l of [...outLanes(x), ...outLanes(x, true)]) outOwner.set(l.id, { arm: x, lane: l });
  const links: { from: Arm; inL: ArmStrip; to: Arm; outL: ArmStrip; move: Move }[] = [];
  if (!roundabout && ext.length >= 3) {
    for (const bike of [false, true])
    for (const x of ext) {
      const L = inLanes(x, bike);
      // erreichbare Richtungen: eine Spur ohne passendes Ziel (z. B. rechts, wo es nur nach links
      // geht) übernimmt die vorhandenen, statt im Nichts zu enden
      const avail = new Set<Move>();
      for (const y of ext) {
        const m = moveOf(x, y);
        if (m && outLanes(y, bike).length) avail.add(m);
      }
      // ohne turn:lanes: mehr Zufahrtsstreifen als geradeaus weiterführen → linker wird Linksabbieger
      const S = ext.filter((y) => moveOf(x, y) === 'straight' && outLanes(y, bike).length);
      const leftOnly = !bike && L.length >= 2 && avail.has('left') && !L.some((q) => q.turn) && !st.connections && S.length === 1 && outLanes(S[0]).length < L.length;
      const allowedHere = (q: ArmStrip, k: number, n: number) => {
        if (leftOnly && k === 0) return new Set<Move>(['left']);
        const a = [...allowed(q, k, n)].filter((m) => avail.has(m));
        return new Set<Move>(a.length ? a : avail);
      };
      for (const [i, l] of L.entries()) {
        const explicit = st.connections?.[l.id];
        if (explicit) {
          for (const id of explicit) {
            const o = outOwner.get(id);
            const m = o && moveOf(x, o.arm);
            // Kfz nur zu Kfz-Spuren, Rad nur zu Radspuren
            if (o && m && isBike(o.lane) === bike) links.push({ from: x, inL: l, to: o.arm, outL: o.lane, move: m });
          }
          continue;
        }
        for (const m of ['left', 'straight', 'right'] as Move[]) {
          if (!allowedHere(l, i, L.length).has(m)) continue;
          let Lm = L.filter((q, k) => !st.connections?.[q.id] && allowedHere(q, k, L.length).has(m));
          let idx = Lm.indexOf(l);
          // mehrere Ausfahrten derselben Richtung (Gabel): Spuren der Reihe nach aufteilen
          const Y = ext.filter((y) => moveOf(x, y) === m && outLanes(y, bike).length);
          let only: Arm | null = null;
          if (Y.length >= 2 && Lm.length >= Y.length) {
            const sweep = (y: Arm) => shortSweep(x.ang + Math.PI, y.ang);
            Y.sort((a, b) => sweep(b) - sweep(a));
            const w = Y.map((y) => outLanes(y, bike).length), tot = w.reduce((a, b) => a + b, 0);
            const pick = (k: number, q: ArmStrip) => {
              if (q.turn && !q.turn.includes('straight') && q.turn !== 'all') return q.turn.includes('left') ? 0 : Y.length - 1;
              let acc = 0;
              const p = ((k + 0.5) / Lm.length) * tot;
              for (let e = 0; e < Y.length; e++) if ((acc += w[e]) >= p) return e;
              return Y.length - 1;
            };
            const ex = Lm.map((q, k) => pick(k, q));
            // jede Ausfahrt mindestens eine Spur, Reihenfolge bleibt
            for (let e = 0; e < Y.length; e++)
              if (!ex.includes(e)) {
                const k = e === 0 ? 0 : e === Y.length - 1 ? Lm.length - 1 : ex.findIndex((v) => v > e);
                if (k >= 0) ex[k] = e;
              }
            for (let k = 1; k < ex.length; k++) ex[k] = Math.max(ex[k], ex[k - 1]);
            only = Y[ex[idx]];
            Lm = Lm.filter((_, k) => ex[k] === ex[idx]);
            idx = Lm.indexOf(l);
          }
          // geradeaus auf eine schmalere Ausfahrt: nur so viele Spuren wie dort ankommen (Spuren mit
          // weiterer Richtung geben geradeaus ab, von außen nach innen); reine Geradeausspuren bleiben
          if (m === 'straight' && Y.length === 1 && Lm.length > outLanes(Y[0], bike).length && !l.turn) {
            const n = outLanes(Y[0], bike).length;
            const pure = (q: ArmStrip) => {
              const k = L.indexOf(q);
              const a = allowedHere(q, k, L.length);
              return a.size === 1 || !!q.turn;
            };
            const keep = new Set(Lm.filter(pure));
            const mid = (Lm.length - 1) / 2;
            for (const q of Lm.slice().sort((a, b) => Math.abs(Lm.indexOf(a) - mid) - Math.abs(Lm.indexOf(b) - mid))) if (keep.size < n) keep.add(q);
            if (!keep.has(l)) continue;
            Lm = Lm.filter((q) => keep.has(q));
            idx = Lm.indexOf(l);
          }
          for (const y of ext.filter((y) => moveOf(x, y) === m)) {
            if (only && y !== only) continue;
            const O = outLanes(y, bike);
            if (!O.length) continue;
            const j =
              m === 'left'
                ? Math.min(idx, O.length - 1)
                : m === 'right'
                  ? Math.max(0, O.length - Lm.length + idx)
                  : Math.min(O.length - 1, Math.round((idx * (O.length - 1)) / Math.max(1, Lm.length - 1)));
            links.push({ from: x, inL: l, to: y, outL: O[j], move: m });
          }
        }
      }
    }
  }
  const curve = (k: { from: Arm; inL: ArmStrip; to: Arm; outL: ArmStrip }) => {
    const A = laneEnd(k.from, k.inL), B = laneEnd(k.to, k.outL);
    const d = Math.hypot(B.p[0] - A.p[0], B.p[1] - A.p[1]) * 0.42;
    // Griffe nicht über den Schnittpunkt der Fahrlinien hinaus: sonst schwingt ein langer Weg
    // (spitzer Winkel, weit zurückgeschnittener Arm) als S-Kurve über die Gegenspur
    let [d1, d2] = [d, d];
    const bendSin = Math.abs(-A.t[0] * B.t[1] + A.t[1] * B.t[0]);
    const hit = bendSin > Math.sin(20 * DEG) ? intersectLines(A.p, mul(A.t, -1), B.p, B.t) : null;
    if (hit) {
      const [u, w] = hit;
      if (u > 0) d1 = Math.min(d1, Math.max(1, u));
      d2 = w < 0 ? Math.min(d2, Math.max(1, -w)) : Math.min(d2, 1);
    }
    const p1 = add(A.p, mul(A.t, -d1)), p2 = add(B.p, mul(B.t, -d2));
    return Array.from({ length: 17 }, (_, i) => {
      const u = i / 16, v = 1 - u;
      return [
        v * v * v * A.p[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * B.p[0],
        v * v * v * A.p[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * B.p[1],
      ] as Vec;
    });
  };
  res.info.arms = ext.map((x) => ({ armId: x.armId, roadId: x.roadId, ang: x.ang, node: x.node ?? key }));
  if (!roundabout && ext.length >= 3) {
    for (const x of ext) {
      for (const bike of [false, true]) {
        // Haltlinie (vor der Querung) — dort warten Fahrzeuge in der Simulation
        const stopS = bike ? x.trim + 0.5 : lineAtOf.get(x)!;
        for (const l of inLanes(x, bike))
          res.info.lanes.push({ id: l.id, armId: x.armId, kind: 'in', bike, pos: proj.inv(laneEnd(x, l).p), ...(free(x) && !bike ? {} : { stop: proj.inv(atS(x, stopS, (l.l + l.r) / 2)) }) });
        for (const l of outLanes(x, bike)) res.info.lanes.push({ id: l.id, armId: x.armId, kind: 'out', bike, pos: proj.inv(laneEnd(x, l).p) });
      }
    }
  }
  /**
   * Radfurt je Zufahrt nur für die geradeste Geradeaus-Verbindung: Rechtsabbieger folgen dem
   * Bordstein, Linksabbieger biegen indirekt ab — malte man alle, fächerten die Furten auf.
   */
  const furtOf = new Map<string, (typeof links)[number]>();
  const bend = (k: (typeof links)[number]) => Math.abs(shortSweep(k.from.ang + Math.PI, k.to.ang));
  for (const k of links) {
    if (!isBike(k.inL) || k.move !== 'straight') continue;
    const cur = furtOf.get(k.inL.id);
    if (!cur || bend(k) < bend(cur)) furtOf.set(k.inL.id, k);
  }
  /** Zweirichtungsradweg: beide Furten zwischen denselben Armen als ein breites Band */
  const touching = (p: ArmStrip, q: ArmStrip) => Math.abs(p.r - q.l) < 0.05 || Math.abs(q.r - p.l) < 0.05;
  const span = (p: ArmStrip, q: ArmStrip): ArmStrip => ({ ...p, l: Math.max(p.l, q.l), r: Math.min(p.r, q.r) });
  const paired = new Set<(typeof links)[number]>();
  // Bereich aus mehreren Knoten: Kfz folgen den Verbindungsstücken
  const hops = new Map<string, { a: Arm; tw: Arm }[]>();
  if (cluster && !roundabout)
    for (const a of arms) {
      if (!a.internal) continue;
      const tw = arms.find((b) => b !== a && b.internal && b.segId === a.segId && b.atStart !== a.atStart);
      if (tw && outLanes(a).length) hops.set(a.node ?? key, [...(hops.get(a.node ?? key) ?? []), { a, tw }]);
    }
  /** Weg über die Verbindungsstücke von Knoten m nach Knoten z (Breitensuche) */
  const routeOf = (m: string, z: string) => {
    const prev = new Map<string, { a: Arm; tw: Arm; from: string } | null>([[m, null]]);
    const queue = [m];
    while (queue.length && !prev.has(z)) {
      const k = queue.shift()!;
      for (const h of hops.get(k) ?? []) {
        const o = h.tw.node ?? key;
        if (prev.has(o)) continue;
        prev.set(o, { ...h, from: k });
        queue.push(o);
      }
    }
    if (!prev.has(z)) return null;
    const out: { a: Arm; tw: Arm }[] = [];
    for (let k = z, h = prev.get(z); h; k = h.from, h = prev.get(k)) out.unshift(h);
    return out;
  };
  const bez = (P: Vec, tp: Vec, Q: Vec, tq: Vec) => {
    const h = Math.hypot(Q[0] - P[0], Q[1] - P[1]) * 0.4;
    const p1 = add(P, mul(tp, h)), p2 = add(Q, mul(tq, -h));
    return Array.from({ length: 9 }, (_, i) => {
      const u = i / 8, v = 1 - u;
      return [v * v * v * P[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * Q[0], v * v * v * P[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * Q[1]] as Vec;
    });
  };
  /** Fahrweg über die Verbindungsstücke: Weg und Mittelteil (auf den Stücken) */
  const routed = (k: (typeof links)[number]): { pts: Vec[]; mid: Vec[] } | null => {
    const m = k.from.node ?? key, z = k.to.node ?? key;
    if (m === z || isBike(k.inL)) return null;
    const r = routeOf(m, z);
    if (!r?.length) return null;
    const mid: Vec[] = [];
    const pts: Vec[] = [];
    let P = laneEnd(k.from, k.inL).p, tp = mul(laneEnd(k.from, k.inL).t, -1);
    for (const { a, tw } of r) {
      const O = outLanes(a);
      // Spur auf dem Stück: Reihenfolge der Zufahrtsspuren bleibt
      const Lx = inLanes(k.from), i = Lx.indexOf(k.inL);
      const j = Lx.length > 1 && i >= 0 ? Math.round((i * (O.length - 1)) / (Lx.length - 1)) : k.move === 'left' ? 0 : k.move === 'right' ? O.length - 1 : Math.floor((O.length - 1) / 2);
      const s0 = a.trim, s1 = a.len - tw.trim;
      if (s1 - s0 < 1) return null;
      const seg = offsetPolyline(slicePolyline(a.local, s0, s1), (O[j].l + O[j].r) / 2);
      const t0 = add(seg[1], mul(seg[0], -1)), n0 = Math.hypot(t0[0], t0[1]) || 1;
      pts.push(...bez(P, tp, seg[0], mul(t0, 1 / n0)).slice(0, -1), ...seg);
      mid.push(...seg);
      const t1 = add(seg[seg.length - 1], mul(seg[seg.length - 2], -1)), n1 = Math.hypot(t1[0], t1[1]) || 1;
      [P, tp] = [seg[seg.length - 1], mul(t1, 1 / n1)];
    }
    const B = laneEnd(k.to, k.outL);
    pts.push(...bez(P, tp, B.p, B.t).slice(1));
    // Umweg oder Schleife über die Stücke: dann direkt
    let turn = 0, len = 0;
    for (let i = 1; i < pts.length; i++) {
      len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (i < 2) continue;
      const a0 = angleOf(pts[i - 1], pts[i - 2]), a1 = angleOf(pts[i], pts[i - 1]);
      turn += Math.abs(shortSweep(a0, a1));
    }
    const A0 = laneEnd(k.from, k.inL).p;
    if (turn > 200 * DEG || len > 2.5 * Math.hypot(B.p[0] - A0[0], B.p[1] - A0[1]) + 15) return null;
    return { pts, mid };
  };
  for (const k of links) {
    const via = routed(k);
    const pts = via?.pts ?? curve(k);
    const bike = isBike(k.inL);
    res.info.links.push({ from: k.inL.id, to: k.outL.id, move: k.move, bike, pts: pts.map(proj.inv), ...(via ? { mid: via.mid.map(proj.inv) } : {}) });
    if (bike) {
      // Radfurt entlang der Verbindung: grünes Band mit unterbrochenen Rändern
      if (!st.bikeCrossing || furtOf.get(k.inL.id) !== k || paired.has(k)) continue;
      const back = [...furtOf.values()].find((o) => o !== k && o.from === k.to && o.to === k.from && touching(o.outL, k.inL) && touching(o.inL, k.outL));
      let pts2 = pts, w = Math.min(k.inL.l - k.inL.r, k.outL.l - k.outL.r);
      if (back) {
        paired.add(back);
        const [a, b] = [span(k.inL, back.outL), span(k.outL, back.inL)];
        pts2 = curve({ from: k.from, inL: a, to: k.to, outL: b });
        w = Math.min(a.l - a.r, b.l - b.r);
      }
      push(res.surfaces, band(pts2, w / 2, -w / 2), STRIP_TYPES.bike.color, 6, 'furt');
      for (const side of [w / 2, -w / 2]) {
        for (const poly of linePolygons(offsetPolyline(pts2, side), 0.25, [0.5, 0.5])) push(res.markings, poly, WHITE);
      }
      continue;
    }
    // Abbiegeleitlinien für Linksabbieger (gestrichelt, wie in größeren Knoten üblich)
    if (st.guides && k.move === 'left') {
      for (const poly of linePolygons(pts, 0.12, [1, 1])) push(res.markings, poly, WHITE);
    }
  }


  // Gleise durch den Knoten: jede ankommende Schiene zum am besten passenden Gegenarm
  if (!roundabout) {
    const trams = (x: Arm, dir: 1 | -1) => x.strips.filter((s) => s.type === 'tram' && s.dir === dir);
    for (const x of ext) {
      for (const tin of trams(x, -1)) {
        let best: { arm: Arm; lane: ArmStrip; score: number } | null = null;
        for (const y of ext) {
          if (y === x) continue;
          for (const tout of trams(y, 1)) {
            const straight = Math.cos(shortSweep(x.ang + Math.PI, y.ang));
            const lateral = Math.abs((tout.l + tout.r) / 2 + (tin.l + tin.r) / 2);
            const score = straight * 10 - lateral;
            if (!best || score > best.score) best = { arm: y, lane: tout, score };
          }
        }
        if (!best) continue;
        const A = laneEnd(x, tin), B = laneEnd(best.arm, best.lane);
        const d = Math.hypot(B.p[0] - A.p[0], B.p[1] - A.p[1]) * 0.42;
        const p1 = add(A.p, mul(A.t, -d)), p2 = add(B.p, mul(B.t, -d));
        const pts = Array.from({ length: 17 }, (_, i) => {
          const u = i / 16, v = 1 - u;
          return [
            v * v * v * A.p[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * B.p[0],
            v * v * v * A.p[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * B.p[1],
          ] as Vec;
        });
        push(res.surfaces, band(pts, 1.3, -1.3), STRIP_TYPES.tram.color, 6, 'tram');
        for (const o of [-0.7175, 0.7175]) {
          for (const poly of linePolygons(offsetPolyline(pts, o), 0.14)) push(res.markings, poly, '#696967');
        }
      }
    }
  }

  // 6. Regelung: Halt-/Wartelinien, Pfeile, Schilder und Ampeln
  const control = controlOf(st);
  const mainPair = (() => {
    let best: [Arm, Arm] | null = null, score = -1;
    ext.forEach((x, i) =>
      ext.slice(i + 1).forEach((y) => {
        const straightness = Math.cos(shortSweep(x.ang, y.ang) - Math.PI) + 1;
        const sc = straightness * (x.cL - x.cR + y.cL - y.cR);
        if (sc > score) [score, best] = [sc, [x, y]];
      }),
    );
    return best as [Arm, Arm] | null;
  })();
  const ruleOf = (x: Arm): ArmRole => x.ctl?.rule ?? armRuleOf(st, x.armId, !!mainPair?.includes(x));
  // Schilder-Rolle (ohne Ampel, rechts vor links)
  const roleOf = (x: Arm): SignRole | null => {
    const r = ruleOf(x);
    return r === 'main' || r === 'yield' || r === 'stop' ? r : null;
  };
  // Regelung je Arm für die Simulation
  for (const a of res.info.arms) {
    const x = ext.find((y) => y.armId === a.armId);
    if (!x) continue;
    if (free(x)) {
      a.free = true;
      continue;
    }
    a.rule = ruleOf(x);
    const r = roleOf(x);
    if (r) a.role = r;
  }
  for (const x of ext) {
    armTag = armKey(x);
    const lineAt = lineAtOf.get(x)!;
    const groups: ArmStrip[][] = [];
    let group: ArmStrip[] = [];
    for (const l of x.strips) {
      const info = STRIP_TYPES[l.type];
      if (info.carriageway && info.directional && l.dir === -1 && l.type !== 'tram') group.push(l);
      else if (group.length) groups.push(group), (group = []);
    }
    if (group.length) groups.push(group);
    // Haltlinie einer Anlage auf einem Ast hinter der Aufteilung: auch auf kurzen Stücken
    const branchStop = x.ctl?.mode === 'entry' && x.ctl.stop !== undefined;
    if (!groups.length || (inner(x) && !branchStop) || free(x)) continue;

    if (roundabout) {
      for (const g of groups) {
        for (const [r, l] of outsideSplit(x, g[g.length - 1].r, g[0].l)) {
          if (style === 'us') place(x, lineAt, 0, sharkTeeth(r, l), res.markings, 'stopline');
          else for (const poly of linePolygons([atS(x, lineAt, r), atS(x, lineAt, l)], 0.3, [0.5, 0.25])) push(res.markings, poly, WHITE, 0, 'stopline');
        }
        // Kreisverkehrspfeil hinter Querung und Fahrbahnteiler
        const sArrow = x.trim + Math.max(keepOutOf.get(x)!, mini ? 2 : 11) + 7;
        for (const lane of g.filter(isLane)) if (sArrow < Math.min(reach(x), x.uniform ?? Infinity) - 3) place(x, sArrow, (lane.l + lane.r) / 2, fitToLane(roundaboutArrow(), lane.l - lane.r), res.markings, 'arrow');
      }
      continue;
    }
    if (ext.length < 3) continue;
    const role = roleOf(x);
    const rule = ruleOf(x);
    const solid = rule === 'signal' || rule === 'stop' || (rule === 'rbl' && control === 'stoplines' && !st.roles?.[x.armId]);
    const line = slicePolyline(x.local, lineAt, lineAt + 0.5);
    for (const g of groups) {
      const [l, r] = [g[0].l, g[g.length - 1].r];
      if (role === 'yield') {
        if (style === 'us') place(x, lineAt, 0, sharkTeeth(r, l), res.markings, 'stopline');
        else for (const poly of linePolygons([atS(x, lineAt + 0.25, r), atS(x, lineAt + 0.25, l)], 0.5, [0.5, 0.25])) push(res.markings, poly, WHITE, 0, 'stopline');
      } else if (solid && line.length >= 2) {
        push(res.markings, band(line, l, r), WHITE, 0, 'stopline');
      }
    }
    // Abbiegepfeile aus den Spurverbindungen
    const approach = inLanes(x);
    for (const lane of approach) {
      const moves = new Set(links.filter((k) => k.inL === lane).map((k) => k.move));
      // nur eine Spur ohne Vorgabe: es gibt nichts zu wählen → keine Pfeile
      if (!moves.size || (approach.length === 1 && !lane.turn && !st.connections?.[lane.id])) continue;
      const L = moves.has('left'), S = moves.has('straight'), Rt = moves.has('right');
      const turn: Turn = L && S && Rt ? 'all' : L && S ? 'left-straight' : S && Rt ? 'right-straight' : L && Rt ? 'left-right' : L ? 'left' : Rt ? 'right' : 'straight';
      for (const back of [5.5, 26]) {
        const sPos = lineAt + back;
        // nur dort, wo die Spur ihre volle Breite hat (nicht in einer Verziehung)
        // der erste Pfeil passt immer: Verziehungen werden hinter den Kreuzungsbereich geschoben
        if (sPos < Math.min(reach(x) - 4, back < 10 ? Infinity : (x.uniform ?? Infinity) - 3)) place(x, sPos, (lane.l + lane.r) / 2, fitToLane(turnArrow(turn), lane.l - lane.r), res.markings, 'arrow');
      }
    }
    // Schilder bzw. Ampel am rechten Fahrbahnrand der Zufahrt
    const signs = rule === 'signal' ? trafficLight() : role === 'main' ? mainSign() : role === 'yield' ? yieldSign() : role === 'stop' ? stopSign() : null;
    if (signs) place(x, lineAt + 0.6, signOffset(x), signs, res.decor, 'sign');
  }
  armTag = undefined;

  return res;
}
