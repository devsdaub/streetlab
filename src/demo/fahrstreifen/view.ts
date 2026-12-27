/** Zeichnen über der Karte und Treffer. */
import type maplibregl from 'maplibre-gl';
import { add, dist, dot, leftOf, locate, mul, nearBox, nrm, project, sub, toLL, toM, type Geom, type P } from './geo';
import { S, attOf, driverOf, knotTangent, lanesList, laneName, type End, type Hit, type Knot, type Lane } from './model';

export interface Handle {
  type: 'ext' | 'vtx' | 'mid' | 'wid';
  i?: number;
  end?: End;
  side?: 1 | -1;
  p: P;
  r: number;
}
export type Hover = { handle: Handle } | { knot: string } | { lane: string };

/** Zustand der Oberfläche */
export const U = {
  sel: [] as string[],
  selGroup: false,
  /** gewählter Knoten */
  knot: null as string | null,
  hover: null as Hover | null,
  snap: null as (Hit & { text: string }) | null,
  side: null as { host: string; text: string } | null,
  msg: '',
  msgUntil: 0,
  dragging: false,
  snapOn: true,
  lastMouse: null as P | null,
};

const FILL: Record<string, string> = { kfz: '#4d5056', bus: '#8e3d38', rad: '#2f7a52' };
const SNAP = '#38d6ff', GLUE = '#6ee7c8', MERGE = '#ff8a3d', SEL = '#f5a524';

let map: maplibregl.Map;
let lanesCv: HTMLCanvasElement, uiCv: HTMLCanvasElement;
let lctx: CanvasRenderingContext2D, uctx: CanvasRenderingContext2D;
let W = 0, H = 0, dpr = 1;
let statusEl: HTMLElement;
let statusText: () => string = () => '';

// ---- Kamera: Meter ↔ Bildschirm (affin)

const cam = { ox: 0, oy: 0, cx: 0, cy: 0, ax: 1, ay: 0, bx: 0, by: -1, k: 1 };
function updateCam() {
  const c = map.getCenter();
  const m = toM([c.lng, c.lat]);
  const p0 = map.project(toLL(m)), px = map.project(toLL([m[0] + 50, m[1]])), py = map.project(toLL([m[0], m[1] + 50]));
  Object.assign(cam, { ox: p0.x, oy: p0.y, cx: m[0], cy: m[1], ax: (px.x - p0.x) / 50, ay: (px.y - p0.y) / 50, bx: (py.x - p0.x) / 50, by: (py.y - p0.y) / 50 });
  cam.k = Math.hypot(cam.ax, cam.ay);
}
export const toS = (p: P): P => [cam.ox + cam.ax * (p[0] - cam.cx) + cam.bx * (p[1] - cam.cy), cam.oy + cam.ay * (p[0] - cam.cx) + cam.by * (p[1] - cam.cy)];
export function toW(m: P): P {
  const dx = m[0] - cam.ox, dy = m[1] - cam.oy, det = cam.ax * cam.by - cam.bx * cam.ay || 1e-9;
  return [cam.cx + (cam.by * dx - cam.bx * dy) / det, cam.cy + (-cam.ay * dx + cam.ax * dy) / det];
}
/** Pixel je Meter */
export const pxPerM = () => cam.k;
const worldTx = (ctx: CanvasRenderingContext2D) =>
  ctx.setTransform(dpr * cam.ax, dpr * cam.ay, dpr * cam.bx, dpr * cam.by, dpr * (cam.ox - cam.ax * cam.cx - cam.bx * cam.cy), dpr * (cam.oy - cam.ay * cam.cx - cam.by * cam.cy));
const screenTx = (ctx: CanvasRenderingContext2D) => ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

export function initView(m: maplibregl.Map, lanes: HTMLCanvasElement, ui: HTMLCanvasElement, status: HTMLElement, text: () => string) {
  map = m;
  lanesCv = lanes;
  uiCv = ui;
  lctx = lanes.getContext('2d')!;
  uctx = ui.getContext('2d')!;
  statusEl = status;
  statusText = text;
  const resize = () => {
    const r = lanesCv.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    W = r.width;
    H = r.height;
    for (const c of [lanesCv, uiCv]) {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
    }
    render();
  };
  new ResizeObserver(resize).observe(lanesCv);
  map.on('move', render);
  map.on('resize', render);
  resize();
}

let raf = 0;
export const render = () => {
  if (!raf) raf = requestAnimationFrame(draw);
};

export function say(t: string) {
  U.msg = t;
  U.msgUntil = performance.now() + 2600;
  render();
  setTimeout(render, 2700);
}

// ---- Zeichnen

function pathOf(ctx: CanvasRenderingContext2D, c: P[]) {
  ctx.beginPath();
  ctx.moveTo(c[0][0], c[0][1]);
  for (let i = 1; i < c.length; i++) ctx.lineTo(c[i][0], c[i][1]);
}
function edgePts(c: P[], d: number): P[] {
  return c.map((p, i): P => {
    const t = nrm(sub(c[Math.min(c.length - 1, i + 1)], c[Math.max(0, i - 1)]));
    return [p[0] - t[1] * d, p[1] + t[0] * d];
  });
}

function draw() {
  raf = 0;
  updateCam();
  const k = cam.k;
  // Streifen (eigene Ebene, Deckkraft per CSS)
  screenTx(lctx);
  lctx.clearRect(0, 0, W, H);
  worldTx(lctx);
  const all = lanesList();
  const ordered = [...all.filter((l) => l.conn), ...all.filter((l) => !l.conn)];
  lctx.lineJoin = 'round';
  for (const l of ordered) {
    const g = S.G.get(l.id);
    if (!g || g.c.length < 2) continue;
    pathOf(lctx, g.c);
    lctx.lineCap = 'butt';
    lctx.setLineDash(l.conn ? [1.5, 1.5] : []);
    lctx.strokeStyle = l.conn ? 'rgba(255,255,255,.65)' : 'rgba(255,255,255,.95)';
    lctx.lineWidth = l.w;
    lctx.stroke();
    lctx.setLineDash([]);
    lctx.strokeStyle = FILL[l.kind] ?? FILL.kfz;
    lctx.lineWidth = Math.max(0.05, l.w - 0.26);
    lctx.stroke();
  }
  if (k > 2.2) for (const l of ordered) arrows(l);

  // Oberfläche
  screenTx(uctx);
  uctx.clearRect(0, 0, W, H);
  if (U.side) outline(S.lanes[U.side.host], SNAP, 'rgba(56,214,255,.16)', 2.5);
  if (U.snap && 'lane' in U.snap) outline(S.lanes[U.snap.lane], SNAP, 'rgba(56,214,255,.16)', 2.5);
  const h = U.hover;
  if (h && 'lane' in h && !U.sel.includes(h.lane) && !U.dragging) outline(S.lanes[h.lane], 'rgba(255,255,255,.75)', null, 1.5);
  for (const id of U.sel) outline(S.lanes[id], SEL, 'rgba(245,165,36,.14)', 2.5);
  screenTx(uctx);
  if (k > 1.5) for (const l of all) if (l.glue) stitches(l);
  for (const kn of Object.values(S.knots)) drawKnot(kn);
  if (U.sel.length === 1 && !U.selGroup && S.lanes[U.sel[0]]) drawHandles(S.lanes[U.sel[0]]);
  if (U.snap) {
    const [x, y] = toS(U.snap.p);
    uctx.beginPath();
    uctx.arc(x, y, 10, 0, 7);
    uctx.lineWidth = 2.5;
    uctx.strokeStyle = SNAP;
    uctx.stroke();
    uctx.beginPath();
    uctx.arc(x, y, 3, 0, 7);
    uctx.fillStyle = SNAP;
    uctx.fill();
    label(U.snap.text, x + 16, y - 16, SNAP);
  }
  if (U.side && U.lastMouse) label(U.side.text, U.lastMouse[0] + 16, U.lastMouse[1] - 16, SNAP);
  const text = performance.now() < U.msgUntil || U.dragging ? U.msg : statusText();
  statusEl.textContent = text;
  statusEl.style.display = text ? '' : 'none';
}

function outline(l: Lane | undefined, stroke: string, fill: string | null, px: number) {
  if (!l) return;
  const g = S.G.get(l.id);
  if (!g || g.c.length < 2) return;
  worldTx(uctx);
  const d = l.w / 2 + 0.6 / cam.k;
  const L = edgePts(g.c, d), R = edgePts(g.c, -d).reverse();
  uctx.beginPath();
  uctx.moveTo(L[0][0], L[0][1]);
  for (const p of L.slice(1)) uctx.lineTo(p[0], p[1]);
  for (const p of R) uctx.lineTo(p[0], p[1]);
  uctx.closePath();
  if (fill) {
    uctx.fillStyle = fill;
    uctx.fill();
  }
  uctx.setLineDash([]);
  uctx.lineWidth = px / cam.k;
  uctx.strokeStyle = stroke;
  uctx.stroke();
}

function arrows(l: Lane) {
  const g = S.G.get(l.id);
  if (!g || g.L < 4) return;
  const a = Math.min(l.w * 0.28, 0.95);
  lctx.strokeStyle = 'rgba(255,255,255,.75)';
  lctx.lineWidth = 0.17;
  lctx.lineCap = 'round';
  const step = l.conn ? g.L : 16;
  for (let s = l.conn ? g.L / 2 : Math.min(8, g.L / 2); s < g.L - 1.5; s += step) {
    const { p, t } = locate(g, s), n = leftOf(t);
    lctx.beginPath();
    lctx.moveTo(p[0] - t[0] * a + n[0] * a, p[1] - t[1] * a + n[1] * a);
    lctx.lineTo(p[0] + t[0] * a * 0.5, p[1] + t[1] * a * 0.5);
    lctx.lineTo(p[0] - t[0] * a - n[0] * a, p[1] - t[1] * a - n[1] * a);
    lctx.stroke();
  }
}

/** Nähte zwischen geklebten Streifen */
function stitches(l: Lane) {
  const g = S.G.get(l.id), host = S.lanes[l.glue!.to], gh = host && S.G.get(host.id);
  if (!g || !gh) return;
  const hot = U.sel.includes(l.id) || U.sel.includes(host.id);
  const step = Math.max(5, 34 / cam.k);
  uctx.strokeStyle = GLUE;
  uctx.globalAlpha = hot ? 1 : 0.8;
  uctx.lineWidth = hot ? 2.2 : 1.6;
  uctx.lineCap = 'round';
  uctx.beginPath();
  for (let s = step / 2; s < g.L; s += step) {
    const { p } = locate(g, s);
    const pr = project(gh, p);
    const to = nrm(sub(pr.p, p));
    const a = toS(add(p, mul(to, l.w / 2 - 0.45))), b = toS(add(pr.p, mul(to, -(host.w / 2 - 0.45))));
    uctx.moveTo(a[0], a[1]);
    uctx.lineTo(b[0], b[1]);
  }
  uctx.stroke();
  uctx.globalAlpha = 1;
}

export function knotKind(k: Knot): 'merge' | 'ein' | 'aus' | 'plain' {
  const list = attOf(k.id);
  const ins = list.filter(([, e]) => e === 'b');
  if (k.on && ins.length) return 'ein';
  if (k.on) return 'aus';
  // Abbieger allein sind keine Zusammenführung
  return ins.length >= 2 && ins.some(([l]) => !l.conn) ? 'merge' : 'plain';
}

function drawKnot(k: Knot) {
  const [x, y] = toS(k.p), kind = knotKind(k);
  if (x < -20 || y < -20 || x > W + 20 || y > H + 20) return;
  const hot = (U.hover && 'knot' in U.hover && U.hover.knot === k.id) || U.knot === k.id;
  if (U.knot === k.id) {
    uctx.beginPath();
    uctx.arc(x, y, 14, 0, 7);
    uctx.lineWidth = 3;
    uctx.strokeStyle = SEL;
    uctx.stroke();
  }
  if (kind === 'merge' || kind === 'ein') {
    const t = knotTangent(k) ?? [0, 1];
    const s0 = toS(k.p), s1 = toS(add(k.p, t));
    uctx.save();
    uctx.translate(x, y);
    uctx.rotate(Math.atan2(s1[1] - s0[1], s1[0] - s0[0]));
    uctx.beginPath();
    uctx.arc(0, 0, hot ? 11 : 9, 0, 7);
    uctx.fillStyle = MERGE;
    uctx.fill();
    uctx.lineWidth = 2;
    uctx.strokeStyle = '#1b1d20';
    uctx.stroke();
    uctx.beginPath();
    uctx.moveTo(-5, -4);
    uctx.lineTo(-0.5, 0);
    uctx.lineTo(-5, 4);
    uctx.moveTo(-0.5, 0);
    uctx.lineTo(5, 0);
    uctx.lineWidth = 1.8;
    uctx.stroke();
    uctx.restore();
  } else {
    uctx.beginPath();
    uctx.arc(x, y, hot ? 6 : 3.5, 0, 7);
    uctx.fillStyle = driverOf(k.id) ? GLUE : kind === 'aus' ? '#7fd1ff' : '#fff';
    uctx.fill();
    uctx.lineWidth = 1.5;
    uctx.strokeStyle = '#1b1d20';
    uctx.stroke();
  }
}

function label(text: string, x: number, y: number, color: string) {
  uctx.font = '600 12.5px system-ui, sans-serif';
  uctx.textAlign = 'left';
  const w = uctx.measureText(text).width + 14;
  if (x + w > W - 6) x = W - 6 - w;
  if (y < 22) y = 22;
  uctx.fillStyle = 'rgba(16,18,20,.93)';
  uctx.strokeStyle = color;
  uctx.lineWidth = 1.5;
  uctx.beginPath();
  uctx.roundRect(x, y - 16, w, 23, 6);
  uctx.fill();
  uctx.stroke();
  uctx.fillStyle = color;
  uctx.fillText(text, x + 7, y);
}

// ---- Griffe

function widthAnchor(g: Geom) {
  const c = toW([W / 2, H / 2]);
  const lo = Math.min(g.L * 0.5, 6);
  return locate(g, Math.max(lo, Math.min(project(g, c).s, g.L - lo)));
}
/** Außenseite eines geklebten Streifens (in seiner Richtung) */
export function outerSide(l: Lane): 1 | -1 {
  const g = S.G.get(l.id)!, gh = S.G.get(l.glue!.to)!;
  const m = locate(g, g.L / 2), pr = project(gh, m.p);
  return dot(sub(pr.p, m.p), leftOf(m.t)) > 0 ? -1 : 1;
}
export function handlesOf(l: Lane): Handle[] {
  const g = S.G.get(l.id), P = l.pts, n = P.length, out: Handle[] = [];
  if (!g || n < 2) return out;
  const t0 = locate(g, 0).t, t1 = locate(g, g.L).t;
  const e0 = g.c[0], e1 = g.c[g.c.length - 1];
  out.push({ type: 'ext', end: 'a', p: add(e0, mul(t0, -24 / cam.k)), r: 10 });
  out.push({ type: 'ext', end: 'b', p: add(e1, mul(t1, 24 / cam.k)), r: 10 });
  if (l.glue) {
    out.push({ type: 'vtx', i: 0, p: e0, r: 8 }, { type: 'vtx', i: n - 1, p: e1, r: 8 });
  } else {
    P.forEach((p, i) => out.push({ type: 'vtx', i, p, r: i === 0 || i === n - 1 ? 8 : 7 }));
    for (let i = 0; i < n - 1; i++) {
      const a = g.cum[g.raw[i]], b = g.cum[g.raw[i + 1]];
      if (b - a > 26 / cam.k) out.push({ type: 'mid', i, p: locate(g, (a + b) / 2).p, r: 6 });
    }
  }
  const m = widthAnchor(g), nl = leftOf(m.t);
  const sides: (1 | -1)[] = l.glue ? [outerSide(l)] : [1, -1];
  for (const side of sides) out.push({ type: 'wid', side, p: add(m.p, mul(nl, (side * l.w) / 2)), r: 8 });
  return out;
}
function drawHandles(l: Lane) {
  const hv = U.hover && 'handle' in U.hover ? U.hover.handle : null;
  for (const h of handlesOf(l)) {
    const [x, y] = toS(h.p);
    const hot = !!hv && hv.type === h.type && hv.i === h.i && hv.end === h.end && hv.side === h.side;
    uctx.lineWidth = 1.5;
    uctx.strokeStyle = '#1b1d20';
    if (h.type === 'ext') {
      uctx.beginPath();
      uctx.arc(x, y, hot ? 9 : 7.5, 0, 7);
      uctx.fillStyle = SEL;
      uctx.fill();
      uctx.stroke();
      uctx.beginPath();
      uctx.moveTo(x - 4, y);
      uctx.lineTo(x + 4, y);
      uctx.moveTo(x, y - 4);
      uctx.lineTo(x, y + 4);
      uctx.lineWidth = 2;
      uctx.stroke();
    } else if (h.type === 'vtx') {
      const isEnd = h.i === 0 || h.i === l.pts.length - 1;
      const docked = isEnd && !!l[h.i === 0 ? 'a' : 'b'];
      uctx.beginPath();
      uctx.arc(x, y, (hot ? 1.3 : 1) * (isEnd ? 6 : 5), 0, 7);
      uctx.fillStyle = l.glue ? GLUE : docked ? '#4aa3ff' : '#fff';
      uctx.fill();
      uctx.stroke();
    } else if (h.type === 'mid') {
      uctx.beginPath();
      uctx.arc(x, y, hot ? 5 : 3.5, 0, 7);
      uctx.fillStyle = 'rgba(255,255,255,.8)';
      uctx.fill();
      uctx.stroke();
    } else {
      const r = hot ? 7 : 5.5;
      uctx.beginPath();
      uctx.moveTo(x, y - r);
      uctx.lineTo(x + r, y);
      uctx.lineTo(x, y + r);
      uctx.lineTo(x - r, y);
      uctx.closePath();
      uctx.fillStyle = '#ffd24a';
      uctx.fill();
      uctx.stroke();
    }
  }
}

// ---- Treffer

export function handleAt(m: P): Handle | null {
  if (U.sel.length !== 1 || U.selGroup || !S.lanes[U.sel[0]]) return null;
  let best: Handle | null = null, bd = Infinity;
  for (const h of handlesOf(S.lanes[U.sel[0]])) {
    const d = dist(toS(h.p), m);
    if (d <= h.r && d < bd) {
      bd = d;
      best = h;
    }
  }
  return best;
}
export function knotAt(m: P): Knot | null {
  let best: Knot | null = null, bd = 8;
  for (const k of Object.values(S.knots)) {
    const d = dist(toS(k.p), m);
    if (d < bd) {
      bd = d;
      best = k;
    }
  }
  return best;
}
export function laneAt(m: P, prefer: string[] = []): Lane | null {
  const w = toW(m);
  let best: Lane | null = null, bs = Infinity;
  for (const l of lanesList()) {
    const g = S.G.get(l.id);
    if (!g || g.c.length < 2) continue;
    const half = l.w / 2 + 3 / cam.k;
    if (!nearBox(g, w, half)) continue;
    const pr = project(g, w);
    if (pr.d > half) continue;
    // Gewähltes zuerst, Abbieger zuletzt
    const score = pr.d / half + (l.conn ? 0.35 : 0) - (prefer.includes(l.id) ? 0.6 : 0);
    if (score < bs) {
      bs = score;
      best = l;
    }
  }
  return best;
}

/** Fang: Nächstes im Umkreis gewinnt */
export function findSnap(m: P, exLanes: Set<string>, exKnot: string | null, end: End, exBody: Set<string> = new Set()): (Hit & { text: string }) | null {
  const R = 14, w = toW(m);
  const st = { best: null as (Hit & { score: number }) | null };
  const consider = (score: number, d: number, hit: Hit) => {
    if (d <= R && (!st.best || score < st.best.score)) st.best = { ...hit, score };
  };
  for (const k of Object.values(S.knots)) {
    if (k.id === exKnot) continue;
    if (attOf(k.id).some(([l]) => exLanes.has(l.id))) continue;
    const d = dist(toS(k.p), m);
    consider(d - 4, d, { type: 'knot', kid: k.id, p: k.p });
  }
  for (const l of lanesList()) {
    if (exLanes.has(l.id)) continue;
    const g = S.G.get(l.id);
    if (!g || g.L < 1 || !nearBox(g, w, l.w + R / cam.k)) continue;
    for (const e of ['a', 'b'] as End[]) {
      if (l[e]) continue;
      const p = e === 'a' ? g.c[0] : g.c[g.c.length - 1], d = dist(toS(p), m);
      consider(d - 4, d, { type: 'end', lane: l.id, end: e, p });
    }
    // Abbieger und Gegenhalter nicht als Ziel
    if (l.conn || exBody.has(l.id)) continue;
    const pr = project(g, w);
    if (pr.s < 0.8 || pr.s > g.L - 0.8) continue;
    const d = Math.max(0, pr.d * cam.k - (l.w / 2) * cam.k * 0.6);
    consider(d, d, { type: 'body', lane: l.id, s: pr.s, p: pr.p });
  }
  const b = st.best;
  if (!b) return null;
  let text: string;
  if (b.type === 'knot') text = `an Knoten andocken (${attOf(b.kid).length} Streifen)`;
  else if (b.type === 'end') text = (end === b.end ? (end === 'b' ? 'zusammenführen mit ' : 'aufteilen mit ') : 'anschließen an ') + laneName(S.lanes[b.lane]);
  else text = (end === 'a' ? 'ausfädeln aus ' : 'einfädeln in ') + laneName(S.lanes[b.lane]);
  return Object.assign(b, { text });
}
