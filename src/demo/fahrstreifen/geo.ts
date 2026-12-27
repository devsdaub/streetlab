/** Geometrie in Metern, x Ost, y Nord. */
export type P = [number, number];

export const sub = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1]];
export const add = (a: P, b: P): P => [a[0] + b[0], a[1] + b[1]];
export const mul = (a: P, s: number): P => [a[0] * s, a[1] * s];
export const dot = (a: P, b: P) => a[0] * b[0] + a[1] * b[1];
export const len = (a: P) => Math.hypot(a[0], a[1]);
export const dist = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const nrm = (a: P): P => {
  const l = Math.hypot(a[0], a[1]) || 1;
  return [a[0] / l, a[1] / l];
};
export const leftOf = (d: P): P => [-d[1], d[0]];
export const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));

// ---- Lokale Meter um die Kreuzung

export const ORIGIN: [number, number] = [9.1571646, 48.7467826];
const KY = 111320;
const KX = KY * Math.cos((ORIGIN[1] * Math.PI) / 180);
export const toM = (ll: [number, number]): P => [(ll[0] - ORIGIN[0]) * KX, (ll[1] - ORIGIN[1]) * KY];
export const toLL = (p: P): [number, number] => [ORIGIN[0] + p[0] / KX, ORIGIN[1] + p[1] / KY];

// ---- Linien der Darstellung

/** Abgetastete Mittellinie mit Längen */
export interface Geom {
  c: P[];
  /** Index der Stützpunkte in `c` */
  raw: number[];
  cum: number[];
  L: number;
  box: [number, number, number, number];
  ver: number;
}

let version = 1;

function finish(c: P[], raw: number[]): Geom {
  const cum = [0];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < c.length; i++) {
    if (i) cum.push(cum[i - 1] + dist(c[i], c[i - 1]));
    const [x, y] = c[i];
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
  }
  return { c, raw, cum, L: cum[cum.length - 1], box: [x0, y0, x1, y1], ver: version++ };
}

/** Hermite-Kurve durch die Punkte, Endrichtungen vorgebbar */
export function smoothGeom(P: P[], tA: P | null, tB: P | null, sharp: boolean): Geom {
  const n = P.length;
  const c: P[] = [P[0]];
  const raw = [0];
  if (n >= 2 && sharp) {
    for (let i = 1; i < n; i++) {
      c.push(P[i]);
      raw.push(i);
    }
  } else if (n >= 2) {
    const m: P[] = [];
    for (let i = 0; i < n; i++) {
      if (i === 0) {
        const l0 = dist(P[0], P[1]);
        m.push(tA ? mul(tA, Math.min(l0 * 1.2, 30)) : sub(P[1], P[0]));
      } else if (i === n - 1) {
        const l1 = dist(P[n - 2], P[n - 1]);
        m.push(tB ? mul(tB, Math.min(l1 * 1.2, 30)) : sub(P[n - 1], P[n - 2]));
      } else {
        m.push(mul(nrm(sub(P[i + 1], P[i - 1])), Math.min(dist(P[i], P[i - 1]), dist(P[i + 1], P[i]))));
      }
    }
    for (let i = 0; i < n - 1; i++) {
      const b0 = P[i], b3 = P[i + 1];
      const b1 = add(b0, mul(m[i], 1 / 3)), b2 = sub(b3, mul(m[i + 1], 1 / 3));
      const N = Math.max(1, Math.min(60, Math.ceil(dist(b0, b3) / 0.7)));
      for (let j = 1; j <= N; j++) {
        const t = j / N, u = 1 - t;
        const A = u * u * u, B = 3 * u * u * t, C = 3 * u * t * t, D = t * t * t;
        c.push([A * b0[0] + B * b1[0] + C * b2[0] + D * b3[0], A * b0[1] + B * b1[1] + C * b2[1] + D * b3[1]]);
      }
      raw.push(c.length - 1);
    }
  }
  return finish(c, raw);
}

/** Parallele zu g zwischen s0, s1 */
export function offsetGeom(g: Geom, s0: number, s1: number, off: number, rev: boolean): Geom {
  const pts: P[] = [], tan: P[] = [];
  const at = (s: number) => {
    const { p, t } = locate(g, s);
    pts.push(add(p, mul(leftOf(t), off)));
    tan.push(t);
  };
  at(s0);
  for (let i = 1; i < g.c.length - 1; i++) {
    if (g.cum[i] <= s0 + 1e-6 || g.cum[i] >= s1 - 1e-6) continue;
    const t = nrm(sub(g.c[i + 1], g.c[i - 1]));
    pts.push(add(g.c[i], mul(leftOf(t), off)));
    tan.push(t);
  }
  at(s1);
  // Falten auf der Kurveninnenseite weglassen
  const c: P[] = [pts[0]];
  const last = pts.length - 1;
  for (let i = 1; i < last; i++) if (dot(sub(pts[i], c[c.length - 1]), tan[i]) > 1e-6) c.push(pts[i]);
  while (c.length > 1 && dot(sub(pts[last], c[c.length - 1]), tan[last]) <= 1e-6) c.pop();
  c.push(pts[last]);
  if (rev) c.reverse();
  return finish(c, [0, c.length - 1]);
}

/** Rückläufer und Stummel entfernen, Enden bleiben */
export function cleanPts(pts: P[]): P[] {
  const out = pts.map((p): P => [p[0], p[1]]);
  let changed = true;
  while (changed && out.length > 2) {
    changed = false;
    for (let i = 1; i < out.length - 1; i++) {
      const a = sub(out[i], out[i - 1]), b = sub(out[i + 1], out[i]);
      const la = len(a), lb = len(b);
      const back = la > 1e-6 && lb > 1e-6 && dot(a, b) / (la * lb) < -0.17;
      const stub = la < 0.05 || ((i === 1 && la < 1.5) || (i === out.length - 2 && lb < 1.5));
      if (back || stub) {
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

/** Punkt und Richtung bei Länge s */
export function locate(g: Geom, s: number): { p: P; t: P } {
  const c = g.c, cum = g.cum;
  if (c.length < 2) return { p: c[0], t: [1, 0] };
  s = clamp(s, 0, g.L);
  let lo = 0, hi = c.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid;
    else hi = mid;
  }
  const t = (s - cum[lo]) / (cum[hi] - cum[lo] || 1e-9);
  return { p: [c[lo][0] + (c[hi][0] - c[lo][0]) * t, c[lo][1] + (c[hi][1] - c[lo][1]) * t], t: nrm(sub(c[hi], c[lo])) };
}

/** Nächster Punkt der Linie zu q */
export function project(g: Geom, q: P): { d: number; s: number; p: P } {
  const c = g.c;
  let best = { d: Infinity, s: 0, p: c[0] };
  for (let i = 1; i < c.length; i++) {
    const a = c[i - 1], ab = sub(c[i], a), l2 = dot(ab, ab);
    const t = l2 ? clamp(dot(sub(q, a), ab) / l2, 0, 1) : 0;
    const p: P = [a[0] + ab[0] * t, a[1] + ab[1] * t];
    const d = dist(p, q);
    if (d < best.d) best = { d, s: g.cum[i - 1] + t * Math.sqrt(l2), p };
  }
  return best;
}

export const nearBox = (g: Geom, q: P, tol: number) => q[0] >= g.box[0] - tol && q[0] <= g.box[2] + tol && q[1] >= g.box[1] - tol && q[1] <= g.box[3] + tol;
export const boxesNear = (a: Geom, b: Geom, tol: number) =>
  a.box[0] <= b.box[2] + tol && b.box[0] <= a.box[2] + tol && a.box[1] <= b.box[3] + tol && b.box[1] <= a.box[3] + tol;

/** Seitlich versetzen, d > 0 links */
export function offsetPts(P: P[], d: number): P[] {
  const n = P.length;
  return P.map((p, i): P => {
    if (n < 2 || !d) return [p[0], p[1]];
    if (i === 0) return add(p, mul(leftOf(nrm(sub(P[1], P[0]))), d));
    if (i === n - 1) return add(p, mul(leftOf(nrm(sub(P[n - 1], P[n - 2]))), d));
    const t1 = nrm(sub(P[i], P[i - 1])), t2 = nrm(sub(P[i + 1], P[i])), t = nrm(add(t1, t2));
    return add(p, mul(leftOf(t), d * Math.min(3, 1 / Math.max(dot(t, t1), 0.33))));
  });
}

/** Punkte ausdünnen (Douglas-Peucker) */
export function decimate(pts: P[], tol: number): P[] {
  if (pts.length <= 2) return pts.map((p): P => [p[0], p[1]]);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const a = pts[i], ab = sub(pts[j], a), l = len(ab) || 1e-9;
    let best = -1, bd = tol;
    for (let k = i + 1; k < j; k++) {
      const d = Math.abs(ab[0] * (pts[k][1] - a[1]) - ab[1] * (pts[k][0] - a[0])) / l;
      if (d > bd) {
        bd = d;
        best = k;
      }
    }
    if (best > 0) {
      keep[best] = 1;
      stack.push([i, best], [best, j]);
    }
  }
  return pts.filter((_, i) => keep[i]).map((p): P => [p[0], p[1]]);
}
