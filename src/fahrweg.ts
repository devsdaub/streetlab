/**
 * Prototyp Fahrweg-Modell (docs/KREUZUNGSKONZEPT.md, Abschnitt 6, Schritt B2): Fahrwege von
 * Zufahrtsspur zu Ausfahrtsspur durch eine Kreuzung aus mehreren OSM-Knoten, und die Fläche als
 * Vereinigung der Spur- und Fahrwegbänder mit Inseln aus den umschlossenen Lücken. Noch nicht in
 * der App verdrahtet.
 */
import { pointAt, slicePolyline, type Vec } from './geometry';
import type { Strip, Turn } from './model';
import { laneCurve, type EdgeDef, type LaneDef, type Network } from './network';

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
}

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
  const out = new Map<string, EdgeDef[]>();
  for (const e of net.edges) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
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
      const rightAligned = move === 'right' || (move === 'straight' && L[0].k === 0);
      /** Spur je Kante des Wegs für die i-te Spur der Fahrbeziehung */
      const laneOn = (e: EdgeDef, i: number): LaneDef => {
        const ls = carLanes(e), m = ls.length, k = L.length;
        if (m >= k) return ls[rightAligned ? i : m - k + i];
        return ls[Math.round((i * (m - 1)) / Math.max(1, k - 1))];
      };
      L.forEach(({ l }, i) => {
        const seq = [l, ...path.slice(1).map((e) => laneOn(e, i))];
        const pts = joinLanes(seq, lead);
        const x = path[path.length - 1];
        fahrwege.push({ from: a.id, fromLane: l.index, to: x.id, toLane: seq[seq.length - 1].index, move, via: path.slice(1, -1).map((e) => e.id), pts, width: l.width });
      });
    }
  }
  return { fahrwege, approaches, exits };
}

/** Spurmitten aneinanderhängen: an jedem Knoten zurückschneiden und mit einem Bogen verbinden */
function joinLanes(seq: LaneDef[], lead: number): Vec[] {
  const last = seq.length - 1;
  // Rückschnitt am Übergang i → i+1 nach Winkel und Versatz
  const cutAt = seq.slice(0, -1).map((l, i) => {
    const nx = seq[i + 1];
    const th = Math.abs(angle(dirEnd(l.shape), dirStart(nx.shape)));
    const gap = Math.hypot(l.shape[l.shape.length - 1][0] - nx.shape[0][0], l.shape[l.shape.length - 1][1] - nx.shape[0][1]);
    return Math.min(12, 2 + (th / 90) * 8 + gap * 0.5);
  });
  const parts: (Vec[] | null)[] = seq.map((l, i) => {
    const L = l.length;
    const r0 = i > 0 ? Math.min(cutAt[i - 1], i === last ? L - 1 : L * 0.45) : 0;
    const r1 = i < last ? Math.min(cutAt[i], i === 0 ? L - 1 : L * 0.45) : 0;
    const s0 = i === 0 ? Math.max(0, L - r1 - lead) : r0;
    const s1 = i === last ? Math.min(L, r0 + lead) : L - r1;
    return s1 - s0 > 0.5 ? slicePolyline(l.shape, s0, s1) : null;
  });
  const out: Vec[] = [];
  let prev: Vec[] | null = null;
  for (const p of parts) {
    if (!p) continue;
    if (prev) {
      const arc = laneCurve(prev[prev.length - 1], dirEnd(prev), p[0], dirStart(p));
      out.push(...arc.slice(1, -1));
    }
    out.push(...p);
    prev = p;
  }
  return out;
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
