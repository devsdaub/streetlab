/**
 * Restflächen zwischen Kreuzungen: kleine, ringsum von Fahrbahn- und Kreuzungsflächen umschlossene
 * Lücken (meist Verkehrsinseln, die OSM nicht als Fläche kennt) als Insel mit Bordstein füllen.
 * Rechnet auf einem Raster in Metern: unbedeckte Zellen, die den Rand nicht berühren.
 */
import type { Vec } from './geometry';

/** Rasterweite (m) */
const CELL = 0.25;
/** größte gefüllte Lücke (m²) — darüber ist es ein Baublock */
export const GAP_MAX = 500;
/** kleinste Lücke (m²) */
export const GAP_MIN = 1.5;
/** mittlere Breite (m), darunter ein Schlitz */
export const MIN_WIDTH = 1.3;
/** ab dieser Fläche Grün statt Pflaster (m²) */
const GREEN_FROM = 40;
const CURB = '#ece4d8';
const PAVED = '#b9b3a8';
const GREEN = '#5f7046';

export interface Gap {
  /** Umriss mit Bordstein, Füllung (eingerückt), Art */
  curb: Vec[];
  fill: Vec[][];
  kind: 'island' | 'green';
  color: string;
  curbColor: string;
  area: number;
  center: Vec;
  box: [number, number, number, number];
}

type Box4 = [number, number, number, number];

/** Raster: bedeckte Zellen, Fugen bis 1 m geschlossen (Bedeckung um close Zellen erweitert) */
function grid(rings: Vec[][], box: Box4, cell: number, close: number) {
  const [x0, y0] = [box[0], box[1]];
  const W = Math.max(1, Math.ceil((box[2] - x0) / cell)), H = Math.max(1, Math.ceil((box[3] - y0) / cell));
  const raw = new Uint8Array(W * H);
  for (const r of rings) fillRing(raw, W, H, r, x0, y0, cell);
  let cov = raw;
  for (let k = 0; k < close; k++) {
    const src = cov;
    cov = src.slice();
    for (let c = 0; c < W * H; c++) {
      if (!src[c]) continue;
      const i = c % W;
      if (i > 0) cov[c - 1] = 1;
      if (i < W - 1) cov[c + 1] = 1;
      if (c >= W) cov[c - W] = 1;
      if (c < W * H - W) cov[c + W] = 1;
    }
  }
  return { cov, W, H, x0, y0, cell, lab: new Int32Array(W * H) };
}
type Grid = ReturnType<typeof grid>;

/** Zusammenhängende freie Zellen; Zellen nur bis max gesammelt; Seiten: 1 W, 2 O, 4 S, 8 N */
function components(g: Grid, max: number, fn: (cells: number[] | null, n: number, sides: number, edge: number) => void) {
  const { cov, lab, W, H } = g;
  const stack: number[] = [];
  let n = 0;
  for (let s = 0; s < W * H; s++) {
    if (cov[s] || lab[s]) continue;
    n++;
    let cells: number[] | null = [];
    let sides = 0, edge = 0;
    lab[s] = n;
    stack.push(s);
    while (stack.length) {
      const c = stack.pop()!;
      if (cells) {
        cells.push(c);
        if (cells.length > max) cells = null;
      }
      const i = c % W, j = (c - i) / W;
      if (i === 0 || i === W - 1 || j === 0 || j === H - 1) edge++;
      if (i === 0) sides |= 1;
      if (i === W - 1) sides |= 2;
      if (j === 0) sides |= 4;
      if (j === H - 1) sides |= 8;
      if (i > 0 && !cov[c - 1] && !lab[c - 1]) (lab[c - 1] = n), stack.push(c - 1);
      if (i < W - 1 && !cov[c + 1] && !lab[c + 1]) (lab[c + 1] = n), stack.push(c + 1);
      if (j > 0 && !cov[c - W] && !lab[c - W]) (lab[c - W] = n), stack.push(c - W);
      if (j < H - 1 && !cov[c + W] && !lab[c + W]) (lab[c + W] = n), stack.push(c + W);
    }
    fn(cells, n, sides, edge);
  }
}

/**
 * Lücken im Rechteck box (lokale Meter), bedeckt von rings. Grob suchen (0,5 m), fein zeichnen
 * (0,25 m). cut: Seiten, an denen eine kleine Lücke angeschnitten ist (z. B. Mittelstreifen).
 */
export function findGaps(rings: Vec[][], box: Box4, want: (box: Box4, center: Vec, hit: (b: Box4) => boolean) => boolean = () => true, maxArea = GAP_MAX): { gaps: Gap[]; cut: number } {
  const C0 = 0.5;
  const g = grid(rings, box, C0, 1);
  const out: Gap[] = [];
  let cut = 0;
  const cand: { sub: Box4; allow: Set<number> }[] = [];
  components(g, maxArea / (C0 * C0), (cells, n, sides, edge) => {
    if (!cells) return;
    const area = spread(new Set(cells), g.W, g.H).size * C0 * C0;
    if (area < GAP_MIN || area > maxArea) return;
    if (sides) {
      // schmal angeschnitten oder ein Streifen (Mittelstreifen), nicht die Ecke eines Blocks
      if (edge * C0 < 8 || stripe(cells, g)) cut |= sides;
      return;
    }
    let [i0, j0, i1, j1, sx, sy] = [Infinity, Infinity, -Infinity, -Infinity, 0, 0];
    for (const c of cells) {
      const i = c % g.W, j = (c - i) / g.W;
      (i0 = Math.min(i0, i)), (j0 = Math.min(j0, j)), (i1 = Math.max(i1, i)), (j1 = Math.max(j1, j)), (sx += i), (sy += j);
    }
    // wer zeichnet, entscheidet der Aufrufer (grob genügt)
    const hit = (b: Box4) =>
      cells.some((c) => {
        const x = g.x0 + ((c % g.W) + 0.5) * C0, y = g.y0 + (Math.floor(c / g.W) + 0.5) * C0;
        return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
      });
    if (!want([g.x0 + i0 * C0, g.y0 + j0 * C0, g.x0 + (i1 + 1) * C0, g.y0 + (j1 + 1) * C0], [g.x0 + (sx / cells.length + 0.5) * C0, g.y0 + (sy / cells.length + 0.5) * C0], hit)) return;
    // fein nur innerhalb der groben Lücke samt Rand (keine Lecks durch Fugen)
    cand.push({ sub: [g.x0 + i0 * C0 - 1.5, g.y0 + j0 * C0 - 1.5, g.x0 + (i1 + 1) * C0 + 1.5, g.y0 + (j1 + 1) * C0 + 1.5], allow: spread(spread(new Set(cells), g.W, g.H), g.W, g.H) });
  });
  const bbs = cand.length ? rings.map((r) => r.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity])) : [];
  for (const { sub, allow } of cand) {
    const near = rings.filter((r, k) => bbs[k][0] <= sub[2] && bbs[k][2] >= sub[0] && bbs[k][1] <= sub[3] && bbs[k][3] >= sub[1]);
    const f = grid(near, sub, CELL, 2);
    const { W, H, x0, y0 } = f;
    for (let c = 0; c < W * H; c++) {
      const i = c % W, j = (c - i) / W;
      const gi = Math.floor((x0 + (i + 0.5) * CELL - g.x0) / C0), gj = Math.floor((y0 + (j + 0.5) * CELL - g.y0) / C0);
      if (gi < 0 || gj < 0 || gi >= g.W || gj >= g.H || !allow.has(gj * g.W + gi)) f.cov[c] = 1;
    }
    components(f, maxArea / (CELL * CELL), (cells, n, sides) => {
      if (!cells || sides) return;
      const own = spread(new Set(cells), W, H);
      const wide = spread(own, W, H);
      const area = wide.size * CELL * CELL;
      if (area < GAP_MIN || area > maxArea) return;
      let [sx, sy, bx0, by0, bx1, by1] = [0, 0, Infinity, Infinity, -Infinity, -Infinity];
      for (const c of cells) {
        const i = c % W, j = (c - i) / W;
        sx += i;
        sy += j;
        (bx0 = Math.min(bx0, i)), (by0 = Math.min(by0, j)), (bx1 = Math.max(bx1, i)), (by1 = Math.max(by1, j));
      }
      const pt = (i: number, j: number): Vec => [x0 + i * CELL, y0 + j * CELL];
      // Bordstein knapp unter die Nachbarflächen (keine Fuge; tiefer lägen Haltlinien darauf), Füllung eine Zelle eingerückt
      const outer = contours(wide, W, pt).sort((a, b) => ringArea(b) - ringArea(a))[0];
      const curb = outer && grow(outer, CELL * 0.5);
      const fill = contours(own, W, pt).filter((r) => ringArea(r) > 0.3);
      // schmale Schlitze bleiben, sonst Inseln in Stücken
      if (!outer || (2 * ringArea(outer)) / perimeter(outer) < MIN_WIDTH) return;
      const green = area >= GREEN_FROM;
      const center: Vec = [x0 + (sx / cells.length + 0.5) * CELL, y0 + (sy / cells.length + 0.5) * CELL];
      // dieselbe Lücke aus zwei Kandidaten nur einmal
      if (out.some((o) => Math.hypot(o.center[0] - center[0], o.center[1] - center[1]) < 0.3 && Math.abs(o.area - area) < 0.5)) return;
      out.push({
        curb,
        fill,
        kind: green ? 'green' : 'island',
        color: green ? GREEN : PAVED,
        curbColor: CURB,
        area,
        center,
        box: [x0 + bx0 * CELL, y0 + by0 * CELL, x0 + (bx1 + 1) * CELL, y0 + (by1 + 1) * CELL],
      });
    });
  }
  return { gaps: out, cut };
}

/** Streifen: mittlere Breite unter 6 m */
function stripe(cells: number[], g: Grid) {
  const own = new Set(cells);
  let rim = 0;
  for (const c of cells) {
    const i = c % g.W;
    for (const d of [i > 0 ? c - 1 : -1, i < g.W - 1 ? c + 1 : -1, c - g.W, c + g.W]) if (!own.has(d)) rim++;
  }
  return (2 * cells.length * g.cell) / (rim / 1.15) < 6;
}

/** Zellmenge um eine Zelle erweitert */
function spread(set: Set<number>, W: number, H: number): Set<number> {
  const out = new Set(set);
  for (const c of set) {
    const i = c % W;
    if (i > 0) out.add(c - 1);
    if (i < W - 1) out.add(c + 1);
    if (c >= W) out.add(c - W);
    if (c < W * H - W) out.add(c + W);
  }
  return out;
}

/** Ring ins Raster: Kanten je Zeile einsortiert (lange Ringe kosten nur ihre Kanten) */
function fillRing(m: Uint8Array, W: number, H: number, r: Vec[], x0: number, y0: number, CELL: number) {
  const rows = new Map<number, number[]>();
  for (let i = 0, k = r.length - 1; i < r.length; k = i++) {
    const [a, b] = [r[i], r[k]];
    if (a[1] === b[1]) continue;
    const [lo, hi] = a[1] < b[1] ? [a, b] : [b, a];
    const j0 = Math.max(0, Math.ceil((lo[1] - y0) / CELL - 0.5)), j1 = Math.min(H - 1, Math.ceil((hi[1] - y0) / CELL - 0.5) - 1);
    for (let j = j0; j <= j1; j++) {
      const yc = y0 + (j + 0.5) * CELL;
      const x = lo[0] + ((yc - lo[1]) * (hi[0] - lo[0])) / (hi[1] - lo[1]);
      const list = rows.get(j);
      if (list) list.push(x);
      else rows.set(j, [x]);
    }
  }
  for (const [j, xs] of rows) {
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.round((xs[k] - x0) / CELL)), i1 = Math.min(W - 1, Math.round((xs[k + 1] - x0) / CELL) - 1);
      for (let i = i0; i <= i1; i++) m[j * W + i] = 1;
    }
  }
}

const perimeter = (r: Vec[]) => r.reduce((a, p, i) => a + Math.hypot(p[0] - r[(i + 1) % r.length][0], p[1] - r[(i + 1) % r.length][1]), 0);
/** vorzeichenbehaftet: Außenrand positiv */
const ringArea = (r: Vec[]) => (r.reduce((a, p, i) => a + (i ? r[i - 1][0] * p[1] - p[0] * r[i - 1][1] : 0), 0) + (r.at(-1)![0] * r[0][1] - r[0][0] * r.at(-1)![1])) / 2;

/** Außenränder einer Zellmenge, geglättet */
function contours(set: Set<number>, W: number, pt: (i: number, j: number) => Vec): Vec[][] {
  // Kanten mit der Menge links, an Ecken links abbiegen (diagonale Zellen bleiben getrennt)
  const next = new Map<number, number[]>();
  const V = W + 1;
  const edge = (b: number, a: number) => (next.get(a) ?? next.set(a, []).get(a)!).push(b);
  const has = (i: number, j: number) => i >= 0 && i < W && set.has(j * W + i);
  for (const c of set) {
    const i = c % W, j = (c - i) / W;
    if (!has(i, j - 1)) edge(j * V + i + 1, j * V + i);
    if (!has(i, j + 1)) edge((j + 1) * V + i, (j + 1) * V + i + 1);
    if (!has(i - 1, j)) edge(j * V + i, (j + 1) * V + i);
    if (!has(i + 1, j)) edge((j + 1) * V + i + 1, j * V + i + 1);
  }
  const rings: Vec[][] = [];
  const xy = (v: number): [number, number] => [v % V, Math.floor(v / V)];
  for (const [start] of next) {
    while ((next.get(start)?.length ?? 0) > 0) {
      const loop: number[] = [start];
      let prev = -1, cur = start;
      for (let guard = 0; guard < 4 * set.size + 8; guard++) {
        const outs = next.get(cur)!;
        let k = 0;
        if (outs.length > 1 && prev >= 0) {
          const [pi, pj] = xy(prev), [ci, cj] = xy(cur);
          const d = [ci - pi, cj - pj];
          // links abbiegen bevorzugen (y nach oben: links = (-dy, dx))
          k = outs.findIndex((o) => {
            const [oi, oj] = xy(o);
            return oi - ci === -d[1] && oj - cj === d[0];
          });
          if (k < 0) k = 0;
        }
        const nx = outs.splice(k, 1)[0];
        prev = cur;
        cur = nx;
        if (cur === start) break;
        loop.push(cur);
      }
      if (loop.length >= 4) rings.push(smooth(simplify(loop.map((v) => pt(...xy(v))), CELL * 0.6)));
    }
  }
  return rings;
}

/** Ring (Außenrand, gegen den Uhrzeigersinn) um d nach außen versetzen */
function grow(r: Vec[], d: number): Vec[] {
  const n = r.length;
  return r.map((p, i) => {
    const a = r[(i + n - 1) % n], b = r[(i + 1) % n];
    const e1 = [p[0] - a[0], p[1] - a[1]], e2 = [b[0] - p[0], b[1] - p[1]];
    const l1 = Math.hypot(e1[0], e1[1]) || 1, l2 = Math.hypot(e2[0], e2[1]) || 1;
    // Normale nach außen (rechts der Laufrichtung), gemittelt; Gehrung begrenzt
    const nx = e1[1] / l1 + e2[1] / l2, ny = -e1[0] / l1 - e2[0] / l2;
    const ln = Math.hypot(nx, ny) || 1;
    const k = Math.min(2, 2 / ln);
    return [p[0] + (nx / ln) * d * k, p[1] + (ny / ln) * d * k] as Vec;
  });
}

/** Douglas-Peucker auf einem geschlossenen Ring */
function simplify(r: Vec[], tol: number): Vec[] {
  if (r.length < 5) return r;
  // am weitesten entfernten Punkt teilen
  let far = 0, fd = -1;
  for (let i = 1; i < r.length; i++) {
    const d = Math.hypot(r[i][0] - r[0][0], r[i][1] - r[0][1]);
    if (d > fd) (fd = d), (far = i);
  }
  const dp = (pts: Vec[]): Vec[] => {
    if (pts.length < 3) return pts;
    const [a, b] = [pts[0], pts[pts.length - 1]];
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1e-9;
    let k = 0, md = -1;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = Math.abs((pts[i][0] - a[0]) * dy - (pts[i][1] - a[1]) * dx) / l;
      if (d > md) (md = d), (k = i);
    }
    if (md <= tol) return [a, b];
    return [...dp(pts.slice(0, k + 1)).slice(0, -1), ...dp(pts.slice(k))];
  };
  const A = dp(r.slice(0, far + 1)), B = dp([...r.slice(far), r[0]]);
  return [...A.slice(0, -1), ...B.slice(0, -1)];
}

/** Chaikin, zweimal: Treppen werden zu Rundungen */
function smooth(r: Vec[]): Vec[] {
  let q = r;
  for (let it = 0; it < 2 && q.length >= 3; it++) {
    const o: Vec[] = [];
    for (let i = 0; i < q.length; i++) {
      const [a, b] = [q[i], q[(i + 1) % q.length]];
      o.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]], [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
    }
    q = o;
  }
  return q;
}
