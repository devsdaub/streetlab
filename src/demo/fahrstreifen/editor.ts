/** Maus und Tastatur der Demo. */
import { add, boxesNear, dist, dot, len, leftOf, locate, mul, nearBox, nrm, offsetPts, project, sub, type Geom, type P } from './geo';
import {
  S,
  attOf,
  dependsOn,
  dockEnd,
  dockKnot,
  driverOf,
  dropLast,
  freeEndForExtend,
  groupOf,
  lanesList,
  laneName,
  pushUndo,
  redo,
  save,
  settle,
  sideName,
  slideGlueEnd,
  tidy,
  undo,
  unglue,
  deleteLanes,
  releaseKnot,
  type End,
  type Glue,
  type Lane,
} from './model';
import { U, findSnap, handleAt, knotAt, knotKind, laneAt, pxPerM, render, say, toW, type Handle } from './view';

interface Drag {
  type: 'press' | 'handle' | 'knot' | 'bg' | 'move' | 'slide' | 'end' | 'vtx' | 'wid' | 'gend';
  start: P;
  moved: boolean;
  shift: boolean;
  ctrl: boolean;
  id?: string;
  lane?: string;
  h?: Handle;
  kid?: string;
  end?: End;
  i?: number;
  side?: 1 | -1;
  wm?: P;
  w0?: number;
  orig?: Map<string, P[]>;
  origK?: Map<string, P>;
  ids?: Set<string>;
  perp?: P;
  g0?: Geom;
  origPts?: P[];
  glue0?: Glue;
  hostFix?: { kid: string; p: P } | null;
  wasOn?: boolean;
  single?: string;
}

let drag: Drag | null = null;
let stage: HTMLElement;
let refresh: () => void = () => {};
export const fmt = (x: number, n = 2) => x.toFixed(n).replace('.', ',');
const snapAllowed = (e: { altKey: boolean }) => U.snapOn !== e.altKey;

export function initEditor(el: HTMLElement, onRefresh: () => void) {
  stage = el;
  refresh = onRefresh;
  stage.addEventListener('pointerdown', onDown, true);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  stage.addEventListener('contextmenu', onContext, true);
  window.addEventListener('keydown', onKey);
}

const mouse = (e: { clientX: number; clientY: number }): P => {
  const r = stage.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
};

function onDown(e: PointerEvent) {
  if (e.button !== 0) return;
  const m = mouse(e);
  const base = { start: m, moved: false, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey };
  const h = handleAt(m);
  const k = h ? null : knotAt(m);
  if (k && U.knot === k.id) {
    e.preventDefault();
    e.stopPropagation();
    drag = { type: 'knot', kid: k.id, ...base };
    return;
  }
  const l = h ? null : laneAt(m, U.sel);
  // nur Gewähltes ziehen, sonst Karte schieben
  if (!h && !(l && U.sel.includes(l.id) && !k)) {
    drag = { type: 'bg', id: l?.id, kid: k?.id, ...base };
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (h) drag = { type: 'handle', h, lane: U.sel[0], ...base };
  else drag = { type: 'press', id: l!.id, wm: toW(m), ...base };
}

function onMove(e: PointerEvent) {
  const m = mouse(e);
  U.lastMouse = m;
  if (!drag) {
    if (e.buttons === 0) updateHover(m);
    return;
  }
  if (drag.type === 'bg') {
    if (dist(m, drag.start) > 4) drag.moved = true;
    return;
  }
  if (!drag.moved) {
    if (dist(m, drag.start) < (drag.type === 'press' ? 5 : 3)) return;
    drag.moved = true;
    U.dragging = true;
    beginDrag();
  }
  switch (drag.type) {
    case 'move':
      return doMove(m, e);
    case 'slide':
      return doSlide(m, e);
    case 'end':
    case 'vtx':
      return doVertex(m, e);
    case 'knot':
      return doKnot(m, e);
    case 'wid':
      return doWidth(m, e);
    case 'gend':
      return doGlueEnd(m);
  }
}

function onUp() {
  if (!drag) return;
  const d = drag;
  drag = null;
  U.dragging = false;
  if (d.type === 'bg') {
    if (!d.moved) {
      if (d.kid) {
        U.knot = d.kid;
        U.sel = [];
        U.selGroup = false;
      } else if (d.id) clickLane(d.id, d.shift);
      else if (!d.shift) {
        U.sel = [];
        U.selGroup = false;
        U.knot = null;
      }
      refresh();
    }
    return;
  }
  if (!d.moved) {
    if (d.type === 'press') clickLane(d.id!, d.shift);
    else if (d.type === 'knot') say('Knoten ziehen: alles, was dort hängt, geht mit');
  } else finishDrag(d);
  U.snap = null;
  U.side = null;
  tidy();
  settle();
  save();
  refresh();
}

function onContext(e: MouseEvent) {
  e.preventDefault();
  e.stopPropagation();
  const h = handleAt(mouse(e));
  const L = S.lanes[U.sel[0]];
  if (!h || h.type !== 'vtx' || !L) return say('Rechtsklick auf einen weißen Punkt des gewählten Streifens entfernt ihn');
  if (L.glue) return say('Der Streifen klebt: seine Form kommt vom Nachbarn, erst lösen');
  if (L.pts.length <= 2) return say('Ein Streifen braucht mindestens zwei Punkte');
  pushUndo();
  const i = h.i!, end: End | null = i === 0 ? 'a' : i === L.pts.length - 1 ? 'b' : null;
  if (end && L[end]) {
    delete L[end];
    say('Endpunkt entfernt, das Ende ist jetzt frei');
  } else say('Punkt entfernt');
  L.pts.splice(i, 1);
  tidy();
  settle();
  save();
  refresh();
}

function onKey(e: KeyboardEvent) {
  const t = e.target as HTMLElement;
  if (t.tagName === 'INPUT' || t.tagName === 'SELECT') return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z' && !e.shiftKey) {
    e.preventDefault();
    undoStep();
  } else if ((e.ctrlKey || e.metaKey) && (k === 'y' || (k === 'z' && e.shiftKey))) {
    e.preventDefault();
    redoStep();
  } else if (e.key === 'Escape') {
    if (drag && drag.moved && drag.type !== 'bg') {
      dropLast();
      drag = null;
      U.dragging = false;
      U.snap = null;
      U.side = null;
      say('Abgebrochen');
    } else {
      U.sel = [];
      U.selGroup = false;
      U.knot = null;
    }
    refresh();
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && U.sel.length) {
    e.preventDefault();
    removeSelection();
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && U.knot && S.knots[U.knot]) {
    e.preventDefault();
    pushUndo();
    releaseKnot(U.knot);
    U.knot = null;
    tidy();
    settle();
    save();
    say('Knoten aufgelöst, die Enden sind frei');
    refresh();
  }
}

export function undoStep() {
  if (!undo()) say('Nichts mehr rückgängig zu machen');
  U.sel = U.sel.filter((id) => S.lanes[id]);
  save();
  refresh();
}
export function redoStep() {
  redo();
  U.sel = U.sel.filter((id) => S.lanes[id]);
  save();
  refresh();
}

export function removeSelection() {
  pushUndo();
  const n = U.sel.length;
  deleteLanes(U.sel);
  U.sel = [];
  U.selGroup = false;
  tidy();
  settle();
  save();
  say(n > 1 ? `${n} Streifen gelöscht` : 'Streifen gelöscht');
  refresh();
}

// ---- Hover und Statuszeile

function updateHover(m: P) {
  let next: typeof U.hover = null;
  const h = handleAt(m);
  if (h) next = { handle: h };
  else {
    const k = knotAt(m);
    if (k) next = { knot: k.id };
    else {
      const l = laneAt(m, U.sel);
      if (l) next = { lane: l.id };
    }
  }
  const key = (x: typeof U.hover) => (!x ? '' : 'handle' in x ? `h${x.handle.type}${x.handle.i}${x.handle.end}${x.handle.side}` : 'knot' in x ? `k${x.knot}` : `l${x.lane}`);
  if (key(next) !== key(U.hover)) {
    U.hover = next;
    render();
  }
  const lane = next && 'lane' in next ? next.lane : null;
  stage.style.cursor = h ? (h.type === 'wid' ? 'ew-resize' : 'grab') : lane ? (U.sel.includes(lane) ? 'grab' : 'pointer') : '';
}

export function statusText(): string {
  const hv = U.hover;
  if (hv && 'knot' in hv && S.knots[hv.knot]) {
    const k = S.knots[hv.knot];
    const kind = knotKind(k);
    const what = driverOf(k.id) ? 'Ende eines geklebten Streifens' : kind === 'merge' ? 'Zusammenführung' : kind === 'ein' ? 'Einfädeln' : kind === 'aus' ? 'Ausfädeln' : 'Knoten';
    const how = U.knot === k.id ? 'ziehen: alles daran geht mit' : 'anklicken zum Wählen';
    return `${what} (${how}): ${attOf(k.id).map(([l]) => laneName(l)).join(', ')}`;
  }
  if (hv && 'handle' in hv) {
    const L = S.lanes[U.sel[0]];
    const glued = !!L?.glue;
    return {
      ext: glued ? 'ziehen: entlang des Nachbarn verlängern oder kürzen' : 'ziehen: verlängern, auf einen Streifen loslassen: andocken',
      vtx: glued ? 'ziehen: Ende entlang des Nachbarn schieben' : 'Punkt ziehen, Rechtsklick entfernt ihn',
      mid: 'ziehen: neuer Punkt',
      wid: glued ? 'Breite ziehen, die Seite zum Nachbarn bleibt' : 'Breite ziehen, der andere Rand bleibt (Alt: beidseitig)',
    }[hv.handle.type];
  }
  const id = hv && 'lane' in hv ? hv.lane : null;
  if (!id || !S.lanes[id]) return U.sel.length ? '' : 'Klick auf einen Streifen';
  const l = S.lanes[id];
  const glue = l.glue && S.lanes[l.glue.to] ? ` · klebt ${sideName(l.glue.side)} an ${laneName(S.lanes[l.glue.to])}` : '';
  return `${laneName(l)}${l.n && !l.conn ? ` von ${l.n}` : ''} · ${fmt(l.w)} m${glue}`;
}

function clickLane(id: string, shift: boolean) {
  U.knot = null;
  if (shift) {
    if (U.selGroup) {
      U.sel = [];
      U.selGroup = false;
    }
    U.sel = U.sel.includes(id) ? U.sel.filter((x) => x !== id) : [...U.sel, id];
    return;
  }
  if (U.sel.length === 1 && U.sel[0] === id && !U.selGroup) {
    const g = groupOf(id);
    if (g.length > 1) {
      U.sel = [id, ...g.filter((x) => x !== id)];
      U.selGroup = true;
      say(`Ganze Fahrbahn: ${g.length} Streifen`);
    }
    return;
  }
  if (U.selGroup && U.sel.includes(id)) {
    U.sel = [id];
    U.selGroup = false;
    return;
  }
  U.sel = [id];
  U.selGroup = false;
}

// ---- Ziehen

function beginDrag() {
  const d = drag!;
  pushUndo();
  if (d.type === 'press') {
    if (!U.sel.includes(d.id!)) {
      U.sel = [d.id!];
      U.selGroup = false;
    }
    const L = S.lanes[d.id!];
    if (d.ctrl && L.glue) {
      unglue(L);
      settle();
      say('Gelöst, jetzt frei verschieben');
    }
    if (U.sel.length === 1 && L.glue) {
      d.type = 'slide';
      d.lane = L.id;
      d.glue0 = { ...L.glue };
      return;
    }
    if (L.conn) {
      // Abbieger biegen statt verschieben
      const g = S.G.get(L.id)!;
      const pr = project(g, d.wm!);
      let i = 0;
      while (i < g.raw.length - 2 && g.cum[g.raw[i + 1]] < pr.s) i++;
      L.pts.splice(i + 1, 0, [pr.p[0], pr.p[1]]);
      U.sel = [L.id];
      U.selGroup = false;
      d.type = 'vtx';
      d.lane = L.id;
      d.i = i + 1;
      return;
    }
    const ids = new Set(U.sel.filter((id) => S.lanes[id] && !S.lanes[id].glue && !S.lanes[id].conn));
    d.type = 'move';
    d.ids = ids;
    d.orig = new Map([...ids].map((id) => [id, S.lanes[id].pts.map((p): P => [p[0], p[1]])]));
    d.origK = new Map();
    for (const id of ids)
      for (const e of ['a', 'b'] as End[]) {
        const kid = S.lanes[id][e];
        const k = kid ? S.knots[kid] : undefined;
        if (!k || k.on || driverOf(k.id)) continue;
        // andere Fahrstreifen bleiben, Abbieger folgen
        if (attOf(k.id).some(([o]) => !ids.has(o.id) && !o.conn)) continue;
        d.origK.set(k.id, [...k.p]);
      }
    d.perp = leftOf(nrm(sub(L.pts[L.pts.length - 1], L.pts[0])));
    d.single = U.sel.length === 1 ? L.id : undefined;
    refresh();
    return;
  }
  if (d.type === 'knot') {
    const drv = driverOf(d.kid!);
    if (drv) {
      d.type = 'gend';
      d.lane = drv[0].id;
      d.end = drv[1];
      return;
    }
    const k = S.knots[d.kid!];
    d.wasOn = !!k.on;
    delete k.on;
    return;
  }
  const h = d.h!, L = S.lanes[d.lane!];
  if (h.type === 'wid') {
    d.type = 'wid';
    d.side = h.side;
    d.w0 = L.w;
    d.origPts = L.pts.map((p): P => [p[0], p[1]]);
    d.g0 = S.G.get(L.id);
    return;
  }
  if (L.glue && (h.type === 'ext' || h.type === 'vtx')) {
    d.type = 'gend';
    d.end = h.type === 'ext' ? h.end : h.i === 0 ? 'a' : 'b';
    return;
  }
  if (h.type === 'mid') {
    L.pts.splice(h.i! + 1, 0, [h.p[0], h.p[1]]);
    d.type = 'vtx';
    d.i = h.i! + 1;
    return;
  }
  if (h.type === 'ext') {
    const old = freeEndForExtend(L, h.end!);
    d.hostFix = old ? { kid: old, p: [...S.knots[old].p] } : null;
    if (h.end === 'b') L.pts.push([h.p[0], h.p[1]]);
    else L.pts.unshift([h.p[0], h.p[1]]);
    d.type = 'end';
    d.end = h.end;
    settle();
    return;
  }
  // Stützpunkt
  const n = L.pts.length, end: End | null = h.i === 0 ? 'a' : h.i === n - 1 ? 'b' : null;
  const others = end && L[end] ? attOf(L[end]!).filter(([o]) => o.id !== L.id) : [];
  if (end && L[end] && (d.ctrl || others.some(([o]) => !o.conn))) {
    // andere Fahrstreifen bleiben liegen
    delete L[end];
    tidy();
    settle();
    say('Nur dieses Ende wird gezogen, die anderen Streifen bleiben');
  }
  if (end && L[end]) {
    d.type = 'knot';
    d.kid = L[end];
    const k = S.knots[d.kid!];
    d.wasOn = !!k.on;
    delete k.on;
    return;
  }
  d.type = end ? 'end' : 'vtx';
  d.end = end ?? undefined;
  d.i = h.i;
}

/** Streifen, deren Enden auf `id` hängen */
function hostedOn(id: string): Set<string> {
  const out = new Set<string>();
  for (const k of Object.values(S.knots)) if (k.on?.lane === id) for (const [l] of attOf(k.id)) out.add(l.id);
  return out;
}

/** Seitliches Andocken beim Verschieben */
function sideSnap(B: Lane): { host: string; side: 1 | -1; rev: boolean; s0: number; s1: number } | null {
  const gB = S.G.get(B.id);
  if (!gB || gB.L < 3) return null;
  if (B.conn) return null;
  const tol = Math.min(1.5, Math.max(0.5, 10 / pxPerM()));
  const samples = Array.from({ length: 7 }, (_, i) => locate(gB, (gB.L * (i + 0.5)) / 7));
  let best: { host: string; side: 1 | -1; rev: boolean; s0: number; s1: number; score: number } | null = null;
  for (const X of lanesList()) {
    if (X.id === B.id || X.conn || dependsOn(X.id, B.id)) continue;
    const gX = S.G.get(X.id);
    if (!gX || gX.L < 3 || !boxesNear(gB, gX, (X.w + B.w) / 2 + 3)) continue;
    const lats: number[] = [], al: number[] = [];
    for (const { p, t } of samples) {
      if (!nearBox(gX, p, (X.w + B.w) / 2 + 3)) continue;
      const pr = project(gX, p);
      if (pr.s <= 0.3 || pr.s >= gX.L - 0.3) continue;
      const tx = locate(gX, pr.s).t;
      const a = dot(t, tx);
      if (Math.abs(a) < 0.85) continue;
      lats.push(dot(sub(p, pr.p), leftOf(tx)));
      al.push(a);
    }
    if (lats.length < 3) continue;
    const side = Math.sign(lats.reduce((s, x) => s + x, 0)) as 1 | -1;
    if (!side || lats.some((x) => Math.sign(x) !== side) || al.some((x) => Math.sign(x) !== Math.sign(al[0]))) continue;
    const mean = lats.reduce((s, x) => s + Math.abs(x), 0) / lats.length;
    const diff = Math.abs(mean - (X.w + B.w) / 2);
    if (diff > tol || (best && diff >= best.score)) continue;
    let s0 = project(gX, gB.c[0]).s, s1 = project(gX, gB.c[gB.c.length - 1]).s;
    if (s0 > s1) [s0, s1] = [s1, s0];
    best = { host: X.id, side, rev: al[0] < 0, s0, s1, score: diff };
  }
  return best;
}

function doMove(m: P, e: PointerEvent) {
  const d = drag!;
  let v = sub(toW(m), d.wm!);
  if (e.shiftKey) v = mul(d.perp!, dot(v, d.perp!));
  const B = d.single ? S.lanes[d.single] : null;
  if (B?.glue) delete B.glue;
  for (const [id, pts] of d.orig!) if (S.lanes[id]) S.lanes[id].pts = pts.map((p) => add(p, v));
  for (const [kid, p] of d.origK!) {
    const k = S.knots[kid];
    if (k) k.p = add(p, v);
  }
  settle();
  U.side = null;
  if (B && snapAllowed(e)) {
    const hit = sideSnap(B);
    if (hit) {
      B.glue = { to: hit.host, side: hit.side, gap: 0, rev: hit.rev, s0: hit.s0, s1: hit.s1 };
      settle();
      U.side = { host: hit.host, text: `seitlich andocken an ${laneName(S.lanes[hit.host])} (${sideName(hit.side)})` };
    }
  }
  U.msg = U.side ? U.side.text : `${e.shiftKey ? 'seitlich ' : ''}verschoben um ${fmt(len(v))} m`;
  render();
}

function doSlide(m: P, e: PointerEvent) {
  const d = drag!, L = S.lanes[d.lane!], g0 = d.glue0!;
  const gh = S.G.get(g0.to);
  if (!gh) return;
  const v = sub(toW(m), d.wm!);
  const { t } = locate(gh, (g0.s0 + g0.s1) / 2);
  const along = e.shiftKey ? 0 : dot(v, t);
  let gap = Math.max(0, g0.gap + g0.side * dot(v, leftOf(t)));
  gap = gap < 0.15 ? 0 : Math.round(gap * 20) / 20;
  let s0 = g0.s0 + along, s1 = g0.s1 + along;
  if (s0 < 0) [s0, s1] = [0, s1 - s0];
  if (s1 > gh.L) [s0, s1] = [Math.max(0, s0 - (s1 - gh.L)), gh.L];
  L.glue = { ...g0, gap, s0, s1 };
  settle();
  U.msg = `Abstand zum Nachbarn ${fmt(gap)} m${Math.abs(along) > 0.3 ? `, längs ${fmt(along, 1)} m` : ''}`;
  render();
}

function doGlueEnd(m: P) {
  const d = drag!, L = S.lanes[d.lane!];
  if (!L?.glue) return;
  slideGlueEnd(L, d.end!, toW(m));
  settle();
  U.msg = `Länge ${fmt(S.G.get(L.id)!.L, 1)} m (entlang ${laneName(S.lanes[L.glue.to])})`;
  render();
}

function doVertex(m: P, e: PointerEvent) {
  const d = drag!, L = S.lanes[d.lane!];
  let p = toW(m);
  U.snap = null;
  if (d.type === 'end') {
    const i = d.end === 'a' ? 0 : L.pts.length - 1;
    if (snapAllowed(e)) {
      U.snap = findSnap(m, new Set([L.id, ...lanesList().filter((x) => dependsOn(x.id, L.id)).map((x) => x.id)]), null, d.end!, hostedOn(L.id));
      if (U.snap) p = U.snap.p;
    }
    L.pts[i] = [p[0], p[1]];
    U.msg = U.snap ? U.snap.text : 'freies Ende';
  } else {
    L.pts[d.i!] = [p[0], p[1]];
    U.msg = 'Punkt ziehen';
  }
  settle();
  const hf = d.hostFix;
  if (hf && S.knots[hf.kid]?.on) {
    S.knots[hf.kid].on!.s = project(S.G.get(L.id)!, hf.p).s;
    settle();
  }
  render();
}

function doKnot(m: P, e: PointerEvent) {
  const d = drag!, k = S.knots[d.kid!];
  if (!k) return;
  let p = toW(m);
  const list = attOf(k.id);
  U.snap = null;
  if (snapAllowed(e)) {
    const ends = new Set(list.map(([, x]) => x));
    const ex = new Set(list.map(([l]) => l.id));
    for (const x of lanesList()) if (list.some(([l]) => dependsOn(x.id, l.id))) ex.add(x.id);
    const exBody = new Set<string>();
    for (const [l] of list) for (const id of hostedOn(l.id)) exBody.add(id);
    U.snap = findSnap(m, ex, k.id, ends.size === 1 ? [...ends][0] : 'b', exBody);
    if (U.snap) p = U.snap.p;
  }
  k.p = [p[0], p[1]];
  settle();
  U.msg = U.snap ? U.snap.text : `Knoten mit ${list.length} Streifen`;
  render();
}

function doWidth(m: P, e: PointerEvent) {
  const d = drag!, L = S.lanes[d.lane!], g0 = d.g0!;
  const w = toW(m);
  const pr = project(g0, w), t = locate(g0, pr.s).t;
  const lat = dot(sub(w, pr.p), leftOf(t));
  const both = e.altKey && !L.glue;
  let wn = both ? Math.max(0.5, 2 * Math.abs(lat)) : Math.max(0.5, d.side! * lat + d.w0! / 2);
  wn = Math.round(wn * 20) / 20;
  L.w = wn;
  if (!L.glue) {
    L.pts = offsetPts(d.origPts!, both ? 0 : (d.side! * (wn - d.w0!)) / 2);
    for (const end of ['a', 'b'] as End[]) {
      const k = L[end] ? S.knots[L[end]!] : undefined;
      if (!k || driverOf(k.id)) continue;
      const p = end === 'a' ? L.pts[0] : L.pts[L.pts.length - 1];
      if (k.on) {
        const g = S.G.get(k.on.lane);
        if (g) k.on.s = project(g, p).s;
      } else k.p = [p[0], p[1]];
    }
  }
  settle();
  U.msg = `Breite ${fmt(wn)} m${both ? ' (beidseitig)' : ''}`;
  render();
}

function finishDrag(d: Drag) {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  if (d.type === 'end' && U.snap) {
    dockEnd(S.lanes[d.lane!], d.end!, U.snap);
    say(cap(U.snap.text));
  } else if (d.type === 'knot') {
    if (U.snap) {
      dockKnot(d.kid!, U.snap);
      say(cap(U.snap.text));
    } else if (d.wasOn) say('Knoten ist jetzt frei');
  } else if (d.type === 'move') {
    if (U.side) say(cap(U.side.text.replace('andocken', 'angedockt')));
    else say(U.msg);
  } else if (d.type === 'slide' || d.type === 'wid' || d.type === 'gend') say(U.msg);
}
