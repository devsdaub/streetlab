/** Runde Enden freier Straßen (Sackgasse) */
import type { Feature, Polygon } from 'geojson';
import { stripColor } from './decor';
import { leftNormal, pointAt, polylineLength, type Vec } from './geometry';
import { STRIP_TYPES, leftEdge, type EndCap, type LngLat, type Strip } from './model';

/** größter Eckradius der Fahrbahn (m) */
const RMAX = 6;
/** Wendehammer: kleinster Radius der Wendefläche (m) */
const TURN_R = 9;
/** Überlappung zum geraden Stück (m) */
const OV = 0.1;
const CURB = '#ece4d8';

/** Seitenraum im Bogen, links und/oder rechts */
interface Layer {
  l?: Strip;
  r?: Strip;
}

export interface CapPlan {
  style: 'round' | 'turn';
  /** Fahrbahnkanten, Versatz zur Mittellinie */
  cL: number;
  cR: number;
  layers: Layer[];
  /** Länge ab Bogenbeginn (m) */
  len: number;
  /** Fahrbahnfläche im Bogen */
  type: Strip['type'];
  color: string;
  /** Block ist Fahrbahn (nicht Fußweg) */
  coreCw: boolean;
  rc: number;
  /** Wendehammer: Radien und Lage */
  rb: number;
  rf: number;
  xc: number;
}

const isCore = (s: Strip) => s.type === 'drive' || s.type === 'bus' || s.type === 'tram';

/** Fahrbahnblock samt Rad- und Parkstreifen */
function block(p: Strip[]): [number, number] {
  const core = p.map((s, i) => (isCore(s) ? i : -1)).filter((i) => i >= 0);
  let first: number, last: number;
  if (core.length) {
    first = core[0];
    last = core[core.length - 1];
    while (first > 0 && STRIP_TYPES[p[first - 1].type].carriageway) first--;
    while (last < p.length - 1 && STRIP_TYPES[p[last + 1].type].carriageway) last++;
  } else {
    // ohne Fahrstreifen: Streifen auf der Mittellinie
    let left = leftEdge(p);
    first = p.findIndex((s) => {
      const hit = left > 1e-6 && left - s.width <= 1e-6;
      left -= s.width;
      return hit;
    });
    if (first < 0) first = 0;
    last = first;
    while (first > 0 && p[first - 1].type === p[first].type) first--;
    while (last < p.length - 1 && p[last + 1].type === p[last].type) last++;
  }
  return [first, last];
}

/** Seitenräume links/rechts nach Typ paaren */
function pairLayers(L: Strip[], R: Strip[]): Layer[] {
  const n = L.length, m = R.length;
  const T = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) T[i][j] = L[i].type === R[j].type ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
  const out: Layer[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && L[i].type === R[j].type) out.push({ l: L[i++], r: R[j++] });
    else if (i < n && (j >= m || T[i + 1][j] >= T[i][j + 1])) out.push({ l: L[i++] });
    else out.push({ r: R[j++] });
  }
  return out;
}

/** weicher Übergang zwischen a und b */
const ease = (u: number, a: number, b: number) => {
  const x = Math.min(1, Math.max(0, (u - a) / (b - a)));
  return x * x * (3 - 2 * x);
};
/** Einseitige laufen zur Bogenmitte aus */
const widthAt = (y: Layer, u: number) => {
  if (y.l && y.r) return y.l.width + (y.r.width - y.l.width) * ease(u, 0.15, 0.85);
  return y.l ? y.l.width * (1 - ease(u, 0.1, 0.5)) : y.r!.width * ease(u, 0.5, 0.9);
};

/** Plan des Endes, null = gerade */
export function capPlan(profile: Strip[], style: EndCap | undefined): CapPlan | null {
  if (style === 'flat' || !profile.length) return null;
  const [first, last] = block(profile);
  let left = leftEdge(profile);
  for (let i = 0; i < first; i++) left -= profile[i].width;
  const cL = left;
  for (let i = first; i <= last; i++) left -= profile[i].width;
  const cR = left;
  const W = cL - cR;
  if (W < 0.5) return null;
  const layers = pairLayers(profile.slice(0, first).reverse(), profile.slice(last + 1));
  let dmax = 0;
  for (let k = 0; k <= 20; k++) dmax = Math.max(dmax, layers.reduce((s, y) => s + widthAt(y, k / 20), 0));
  const mid = profile.slice(first, last + 1);
  const main = mid.find((s) => s.type === 'drive') ?? mid.find(isCore) ?? mid[0];
  const color = main.type === 'drive' || !isCore(main) ? stripColor(main) : STRIP_TYPES.drive.color;
  const type = isCore(main) ? 'drive' : main.type;
  const coreCw = STRIP_TYPES[type].carriageway;
  const rc = Math.min(W / 2, RMAX);
  const h = W / 2, rb = Math.max(TURN_R, h + 1.5), rf = Math.max(4, dmax + 1);
  const plan: CapPlan =
    style === 'turn'
      ? { style, cL, cR, layers, len: 0, type, color, coreCw, rc, rb, rf, xc: Math.sqrt((rb + rf) ** 2 - (h + rf) ** 2) }
      : { style: 'round', cL, cR, layers, len: 0, type, color, coreCw, rc, rb: 0, rf: 0, xc: 0 };
  // Länge bis zum vordersten Außenrand
  for (const q of path(plan)) plan.len = Math.max(plan.len, q.p[0] + q.n[0] * layers.reduce((s, y) => s + widthAt(y, q.u), 0));
  return plan;
}

/** Länge des Endes (0 = gerade) */
export const capLength = (profile: Strip[], style: EndCap | undefined) => capPlan(profile, style)?.len ?? 0;

interface PathPt {
  p: Vec;
  n: Vec;
  u: number;
}

/** Fahrbahnrand im Bogen mit Außennormalen */
function path(c: CapPlan): PathPt[] {
  const raw: { p: Vec; n: Vec }[] = [];
  const arc = (cx: number, cy: number, r: number, a0: number, a1: number, concave: boolean) => {
    const steps = Math.max(4, Math.ceil(Math.max(Math.abs(a1 - a0) / (Math.PI / 36), (Math.abs(a1 - a0) * r) / 0.4)));
    for (let i = 0; i <= steps; i++) {
      const a = a0 + ((a1 - a0) * i) / steps;
      const d: Vec = [Math.cos(a), Math.sin(a)];
      raw.push({ p: [cx + r * d[0], cy + r * d[1]], n: concave ? [-d[0], -d[1]] : d });
    }
  };
  const line = (a: Vec, b: Vec, n: Vec) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5));
    for (let i = 0; i <= steps; i++) raw.push({ p: [a[0] + ((b[0] - a[0]) * i) / steps, a[1] + ((b[1] - a[1]) * i) / steps], n });
  };
  const { cL, cR } = c;
  if (c.style === 'round') {
    const r = c.rc;
    arc(0, cL - r, r, Math.PI / 2, 0, false);
    if (cL - cR - 2 * r > 0.01) line([r, cL - r], [r, cR + r], [1, 0]);
    arc(0, cR + r, r, 0, -Math.PI / 2, false);
  } else {
    const { rb, rf, xc } = c;
    const m = (cL + cR) / 2, h = (cL - cR) / 2;
    const aT = Math.atan2(-(h + rf), xc);
    arc(0, cL + rf, rf, -Math.PI / 2, aT, true);
    const b0 = Math.atan2(h + rf, -xc);
    arc(xc, m, rb, b0, -b0, false);
    arc(0, cR - rf, rf, -aT, Math.PI / 2, true);
  }
  // doppelte Punkte weg, u = Bogenlänge
  const pts: { p: Vec; n: Vec }[] = [];
  for (const q of raw) {
    const last = pts[pts.length - 1];
    if (last && Math.hypot(q.p[0] - last.p[0], q.p[1] - last.p[1]) < 1e-6) continue;
    pts.push(q);
  }
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i].p[0] - pts[i - 1].p[0], pts[i].p[1] - pts[i - 1].p[1]));
  const total = cum[cum.length - 1] || 1;
  const out: PathPt[] = pts.map((q, i) => ({ ...q, u: cum[i] / total }));
  // Teilungspunkt genau in der Mitte
  const k = out.findIndex((q) => q.u >= 0.5);
  if (k > 0 && out[k].u > 0.5 + 1e-9) {
    const a = out[k - 1], b = out[k], f = (0.5 - a.u) / (b.u - a.u);
    const nx = a.n[0] + (b.n[0] - a.n[0]) * f, ny = a.n[1] + (b.n[1] - a.n[1]) * f, nl = Math.hypot(nx, ny) || 1;
    out.splice(k, 0, { p: [a.p[0] + (b.p[0] - a.p[0]) * f, a.p[1] + (b.p[1] - a.p[1]) * f], n: [nx / nl, ny / nl], u: 0.5 });
  } else if (k >= 0) out[k].u = 0.5;
  // kurz ins gerade Stück zurück
  out.unshift({ p: [-OV, cL], n: [0, 1], u: 0 });
  out.push({ p: [-OV, cR], n: [0, -1], u: 1 });
  return out;
}

/** Flächen und Bordstein am Ende von line */
export function capFeatures(
  roadId: string,
  section: number,
  line: Vec[],
  plan: CapPlan,
  inv: (p: Vec) => LngLat,
): { surfaces: Feature<Polygon>[]; markings: Feature<Polygon>[] } {
  const surfaces: Feature<Polygon>[] = [];
  const markings: Feature<Polygon>[] = [];
  const L = polylineLength(line);
  const s0 = L - plan.len;
  if (s0 < 0) return { surfaces, markings };
  const { p: P, t } = pointAt(line, s0);
  const n = leftNormal(t);
  const world = ([x, y]: Vec): LngLat => inv([P[0] + t[0] * x + n[0] * y, P[1] + t[1] * x + n[1] * y]);
  const pts = path(plan);
  const at = (q: PathPt, d: number): Vec => [q.p[0] + q.n[0] * d, q.p[1] + q.n[1] * d];
  const poly = (ring: Vec[], props: Record<string, unknown>, list = surfaces) => {
    if (ring.length < 3) return;
    const r = ring.map(world);
    r.push(r[0]);
    list.push({ type: 'Feature', properties: { roadId, section, cap: true, ...props }, geometry: { type: 'Polygon', coordinates: [r] } });
  };
  // Fahrbahn im Bogen
  poly(
    pts.map((q) => q.p),
    { type: plan.type, color: plan.color, rank: STRIP_TYPES[plan.type].rank },
  );
  // Seitenräume außen herum, Paare halbiert
  const depth = pts.map(() => 0);
  const band = (from: number, to: number, inner: number[], outer: number[]) => {
    let idx = pts.map((_, i) => i).filter((i) => pts[i].u >= from - 1e-9 && pts[i].u <= to + 1e-9);
    // ausgelaufene Spitze weg (Haarlinie)
    const thick = (i: number) => outer[i] - inner[i] > 0.003;
    const lo = idx.findIndex(thick), hi = idx.length - 1 - idx.slice().reverse().findIndex(thick);
    if (lo < 0) return [];
    idx = idx.slice(Math.max(0, lo - 1), Math.min(idx.length, hi + 2));
    return [...idx.map((i) => at(pts[i], outer[i])), ...idx.reverse().map((i) => at(pts[i], inner[i]))];
  };
  const widths = plan.layers.map((y) => pts.map((q) => widthAt(y, q.u)));
  plan.layers.forEach((y, k) => {
    const inner = depth.slice();
    const outer = depth.map((d, i) => d + widths[k][i]);
    const props = (s: Strip) => ({ stripId: s.id, type: s.type, color: stripColor(s), rank: STRIP_TYPES[s.type].rank });
    if (y.l && y.r) {
      poly(band(0, 0.5, inner, outer), props(y.l));
      poly(band(0.5, 1, inner, outer), props(y.r));
    } else {
      const s = (y.l ?? y.r)!;
      poly(band(0, 1, inner, outer), props(s));
    }
    outer.forEach((d, i) => (depth[i] = d));
  });
  // Bordstein an jedem Fahrbahnwechsel
  const flag = (y: Layer | undefined) => (y ? STRIP_TYPES[(y.l ?? y.r)!.type].carriageway : plan.coreCw);
  const curb = (d: number[], ok: (i: number) => boolean) => {
    let run: number[] = [];
    const flush = () => {
      if (run.length >= 2) poly([...run.map((i) => at(pts[i], d[i] + 0.05)), ...run.slice().reverse().map((i) => at(pts[i], d[i] - 0.05))], { color: CURB }, markings);
      run = [];
    };
    // je Seite ein Stück (wie die Gehwege)
    pts.forEach((q, i) => {
      if (!ok(i)) return flush();
      run.push(i);
      if (q.u === 0.5) flush(), run.push(i);
    });
    flush();
  };
  const cum = pts.map(() => 0);
  for (let k = -1; k < plan.layers.length; k++) {
    if (k >= 0) widths[k].forEach((w, i) => (cum[i] += w));
    const a = k >= 0 ? plan.layers[k] : undefined, b = plan.layers[k + 1];
    if (!b || flag(a) === flag(b)) continue;
    const d = cum.slice();
    curb(d, (i) => widths[k + 1][i] > 0.01 && (k < 0 || widths[k][i] > 0.01));
  }
  return { surfaces, markings };
}
