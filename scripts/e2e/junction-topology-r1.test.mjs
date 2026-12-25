// Kreuzungseinstellungen je Arm bleiben richtig, wenn sich Arme ändern: Arm dazu, Arm geteilt,
// Arm gelöscht, Arm gelöst und wieder angeschlossen, Ampel mit Signalprogramm, Kreuzungsbereich
// aus zwei eingestellten Knoten; Rückgängig, Wiederholen und Neuladen.
import { ll, test, ExpectError } from './lib.mjs';

// ---------------------------------------------------------------- Szenen (altes Format, Meter)

const strips = (pre, spec) => spec.map(([type, width, dir = 1], i) => ({ id: `${pre}${i}`, type, width, dir, lineRight: 'auto' }));
/** Fahrbahn 6 m, Gehwege */
const PROF = [['sidewalk', 2.5], ['drive', 3, -1], ['drive', 3, 1], ['sidewalk', 2.5]];
const road = (id, name, pts, spec = PROF) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile: strips(`${id}.`, spec), smooth: true });
const scene = (roads, { center = [0, 0], zoom = 18.6 } = {}) => ({ version: 1, name: 'E2E', basemap: 'none', view: { center: ll(...center), zoom }, roads });

/** Vier Straßen enden im Knoten (0, 0): alle Arme heißen „…:b“ */
const STAR = (names = { w: 'Hauptstraße', o: 'Hauptstraße', n: 'Nebenstraße', s: 'Nebenstraße' }) =>
  scene([
    road('w', names.w, [[-60, 0], [0, 0]]),
    road('o', names.o, [[60, 0], [0, 0]]),
    road('n', names.n, [[0, 60], [0, 0]]),
    road('s', names.s, [[0, -60], [0, 0]]),
  ]);
const SIG_NAMES = { w: 'Weststraße', o: 'Oststraße', n: 'Nordstraße', s: 'Südstraße' };
/** Ampelknoten A (0, 0), Einmündung B (50, 0) */
const PAIR_T = () =>
  scene(
    [
      road('w', 'Weststraße', [[-60, 0], [0, 0]]),
      road('n', 'Nordstraße', [[0, 60], [0, 0]]),
      road('s', 'Südstraße', [[0, -60], [0, 0]]),
      road('o', 'Oststraße', [[110, 0], [50, 0], [0, 0]]),
      road('c', 'Seitenstraße', [[50, -60], [50, 0]]),
    ],
    { center: [25, 0] },
  );
/** Hauptstraße mit zwei Querstraßen bei 0 und 60 m */
const TWO_CROSS = () =>
  scene(
    [
      road('h', 'Hauptstraße', [[-60, 0], [0, 0], [60, 0], [120, 0]]),
      road('a', 'Querstraße A', [[0, -50], [0, 0], [0, 50]]),
      road('b', 'Querstraße B', [[60, -50], [60, 0], [60, 50]]),
    ],
    { center: [30, 0] },
  );

/** Einrasten auf einen Knoten legt während des Zugs kurz zwei Knoten übereinander */
const OVERLAP = /Netz-Invarianten verletzt: \[Knoten \S+ und \S+ liegen übereinander\]$/;

// ---------------------------------------------------------------- Geometrie

const M = 111320;
const meters = (o, [lng, lat]) => [(lng - o[0]) * M * Math.cos((o[1] * Math.PI) / 180), (lat - o[1]) * M];
const centroid = (f) => {
  const r = f.geometry.coordinates[0].slice(0, -1);
  return [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];
};
const polyDist = (p, pts) => {
  const q = pts.map((x) => meters(p, x));
  let best = Infinity;
  for (let i = 1; i < q.length; i++) {
    const [a, b] = [q[i - 1], q[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, -(a[0] * dx + a[1] * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(a[0] + t * dx, a[1] + t * dy));
  }
  return best;
};
const round = (v, d = 1) => Math.round(v * 10 ** d) / 10 ** d;

// ---------------------------------------------------------------- Vergleich und Netz

/** Objekt mit sortierten Schlüsseln (Reihenfolge egal) */
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
/** erster Unterschied zweier Stände (null = gleich) */
function diff(a, b, path = '') {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return `${path || '/'}: ${JSON.stringify(a)?.slice(0, 120)} ≠ ${JSON.stringify(b)?.slice(0, 120)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: Typ`;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const r = diff(a[k], b[k], `${path}/${k}`);
    if (r) return r;
  }
  return null;
}
function expectSame(actual, expected, note) {
  const d = diff(canon(actual), canon(expected));
  if (d) throw new ExpectError(`${note}: ${d}`);
}

const netOf = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
const settingsOf = (app) =>
  app.ev(() => Object.fromEntries(Object.values(window.__streetlab.store.project.net.nodes).filter((n) => n.junction).map((n) => [n.id, JSON.parse(JSON.stringify(n.junction))])));
const signalPlans = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.sim?.signals ?? {})));

/** Streifen an den Straßenenden eines Knotens */
function stripsAt(net, id) {
  const out = new Set();
  for (const c of Object.values(net.corridors)) {
    if (c.a === id) for (const s of c.cross[0].profile) out.add(s.id);
    if (c.b === id) for (const s of c.cross[c.cross.length - 1].profile) out.add(s.id);
  }
  return out;
}
/** Arm-ID am Knoten zur Straße, deren fernes Ende bei (x, y) liegt bzw. in diese Richtung zeigt */
function armToward(net, nodeId, dir) {
  const n = net.nodes[nodeId];
  const o = n.pos;
  let best = null, bestCos = -2;
  for (const c of Object.values(net.corridors)) {
    for (const end of ['a', 'b']) {
      if (c[end] !== nodeId) continue;
      const pts = [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos];
      const next = end === 'a' ? pts[1] : pts[pts.length - 2];
      const [dx, dy] = meters(o, next);
      const cos = (dx * dir[0] + dy * dir[1]) / (Math.hypot(dx, dy) * Math.hypot(...dir) || 1);
      if (cos > bestCos) [bestCos, best] = [cos, `${c.id}:${end}`];
    }
  }
  return bestCos > 0.95 ? best : null;
}
/**
 * Verwaiste Einträge: Rollen/Querungen ohne Arm am Knoten, Spurverbindungen mit Zufahrt, die nicht
 * am Knoten liegt, oder Ausfahrten, die es im Netz nicht mehr gibt.
 */
function orphans(net) {
  const out = [];
  const all = new Set();
  for (const id of Object.keys(net.nodes)) for (const s of stripsAt(net, id)) all.add(s);
  for (const n of Object.values(net.nodes)) {
    const st = n.junction;
    if (!st) continue;
    for (const field of ['roles', 'armCrossing']) {
      for (const k of Object.keys(st[field] ?? {})) {
        const i = k.lastIndexOf(':');
        const c = net.corridors[k.slice(0, i)];
        if (!c || c[k.slice(i + 1)] !== n.id) out.push(`${n.id}.${field}.${k}`);
      }
    }
    const here = stripsAt(net, n.id);
    for (const [k, v] of Object.entries(st.connections ?? {})) {
      if (!here.has(k)) out.push(`${n.id}.connections.${k} (Zufahrt nicht am Knoten)`);
      for (const x of v) if (!all.has(x)) out.push(`${n.id}.connections.${k}→${x} (Ausfahrt fehlt)`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- Darstellung

async function render(app) {
  const r = await app.checkRender();
  return Array.isArray(r) ? { errs: r, built: null } : r;
}
/** Netz, Darstellungsregeln, Seitenfehler */
async function healthy(app, note = '') {
  const n = await app.checkNet();
  if (n.length) throw new ExpectError(`${note}Netz ungültig: ${n.slice(0, 5).join(' · ')}`);
  const { errs } = await render(app);
  if (errs.length) throw new ExpectError(`${note}Darstellung: ${errs.slice(0, 5).join(' · ')}`);
  if (app.errors.length) throw new ExpectError(`${note}${app.errors.join(' · ')}`);
}

const SIGN_OF = (parts) => {
  const colors = new Set(parts.map((p) => p.color));
  if (colors.has('#2fbf71')) return 'signal';
  if (colors.has('#f2c230')) return 'main';
  if (colors.has('#1f5fbf')) return 'zebra';
  const red = parts.find((p) => p.color === '#c8262c');
  if (red) return red.rank === 7 ? 'stop' : 'yield';
  return 'other';
};

/** Elemente einer Kreuzung je Arm (Zuordnung über den nächsten Arm-Straßenzug) */
function junctionParts(built, roads, key) {
  const info = built.junctions.get(key);
  const byId = new Map(roads.map((r) => [r.id, r]));
  const armOfPt = (c) => {
    let best = null, d = Infinity;
    for (const a of info?.arms ?? []) {
      const r = byId.get(a.roadId);
      const dd = r ? polyDist(c, r.points) : Infinity;
      if (dd < d) [d, best] = [dd, a.armId];
    }
    return best;
  };
  const mine = (kind) => built[kind].features.filter((f) => f.properties.node === info?.key);
  const mark = mine('markings'), deco = mine('decor'), surf = mine('surfaces');
  const sids = new Map();
  for (const f of deco) if (f.properties.kind === 'sign') (sids.get(f.properties.sid) ?? sids.set(f.properties.sid, []).get(f.properties.sid)).push(f);
  const signs = [...sids.entries()].map(([sid, parts]) => {
    const c = centroid(parts[0]);
    return { sid, type: SIGN_OF(parts.map((p) => p.properties)), arm: armOfPt(c), pos: meters(ll(0, 0), c) };
  });
  const byArm = (list) => {
    const out = {};
    for (const f of list) {
      const a = armOfPt(centroid(f));
      out[a] = (out[a] ?? 0) + 1;
    }
    return out;
  };
  const kind = (list, k) => list.filter((f) => f.properties.kind === k);
  const signsByArm = {};
  for (const s of signs) (signsByArm[s.arm] ??= []).push(s.type);
  for (const k of Object.keys(signsByArm)) signsByArm[k].sort();
  return {
    info,
    asphalt: kind(surf, 'asphalt'),
    stoplinesByArm: byArm(kind(mark, 'stopline')),
    zebraByArm: byArm(kind(mark, 'zebra')),
    furtLinesByArm: byArm(kind(mark, 'crossing')),
    signs,
    signTypes: signs.map((s) => s.type).sort(),
    signsByArm,
  };
}
async function parts(app, key) {
  const { built, errs } = await render(app);
  const { roads } = await app.view();
  return { ...junctionParts(built, roads, key), errs, built, roads };
}
const sortedKeys = (o) => Object.keys(o).sort();

/** im Browser gezeichnete Schilder des Knotens */
const visibleSigns = (app, key) =>
  app.ev((key) => {
    const m = window.__streetlab.map;
    const layers = m.getStyle().layers.map((l) => l.id).filter((id) => /^(surfaces|markings|decor)-/.test(id));
    const fs = m.queryRenderedFeatures({ layers }).filter((f) => f.properties.node === key);
    return [...new Set(fs.filter((f) => f.properties.sid).map((f) => f.properties.sid))].sort();
  }, key);

// ---------------------------------------------------------------- Bedienung

const selection = (app) =>
  app.ev(() => {
    const e = window.__streetlab.editor;
    const i = e.selectedNode ? e.getInfo(e.selectedNode) : null;
    return { node: e.selectedNode, road: e.selectedId, laneEdit: e.laneEdit, lane: e.selectedLane, info: i ? JSON.parse(JSON.stringify(i)) : null };
  });
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => {
    window.__streetlab.map.jumpTo({ center: c, zoom: z });
  }, [ll(x, y), zoom]);
  await app.settled();
}
const blur = (app) => app.ev(() => document.activeElement?.blur());
async function deselect(app) {
  await blur(app);
  for (let i = 0; i < 3 && ((await selection(app)).node || (await selection(app)).road || (await app.mode()) !== 'select'); i++) await app.key('Escape');
}
/** Knoten mit mindestens drei Armen nahe (x, y) */
async function nodeAt(app, x, y) {
  const n = (await app.nodes()).filter((n) => n.arms >= 3).find((n) => Math.hypot(app.xy(n.pos)[0] - x, app.xy(n.pos)[1] - y) < 1);
  if (!n) throw new ExpectError(`kein Kreuzungsknoten bei ${x}/${y}`);
  return n.id;
}
async function pick(app, x, y, expect) {
  await deselect(app);
  await app.click(x, y);
  await app.settled();
  const s = await selection(app);
  expect(s.node, `Klick ${x}/${y} wählt einen Knoten (gewählt: Straße ${s.road})`).toBeTruthy();
  return s;
}
async function pickRoad(app, x, y, cid, expect) {
  await deselect(app);
  await app.click(x, y);
  await app.settled();
  expect((await selection(app)).road, `Klick ${x}/${y} wählt Straße ${cid}`).toBe(cid);
}
const head = (page) =>
  page.evaluate(() => {
    const q = (s) => document.querySelector(`#panel .inspector-head ${s}`)?.textContent?.trim() ?? null;
    return { kicker: q('.kicker > span'), title: q('.title'), sub: q('.muted.small') };
  });
/** Zeilen „Zufahrten“ mit Arm-ID */
async function armRows(app) {
  const order = await app.ev(() => {
    const S = window.__streetlab;
    const net = S.store.project.net;
    const i = S.editor.getInfo(S.editor.selectedNode);
    const outer = new Set(i.arms.map((a) => a.armId));
    return i.nodes
      .filter((m) => net.nodes[m])
      .flatMap((m) => S.net.armsAt(net, m).map(({ c, end }) => ({ armId: `${c.id}:${end}`, node: m })))
      .filter((a) => outer.has(a.armId));
  });
  const labels = await app.page.locator('#panel .arm').evaluateAll((els) => els.map((e) => e.dataset.arm));
  if (labels.length !== order.length) throw new ExpectError(`Zufahrten im Inspektor: ${labels.length}, Arme: ${order.length}`);
  return order.map((a, i) => ({ ...a, label: labels[i], index: i }));
}
const armByLabel = (rows, label) => {
  const r = rows.filter((x) => x.label === label);
  if (r.length !== 1) throw new ExpectError(`Zufahrt „${label}“ ${r.length}× gefunden (${rows.map((x) => x.label).join(', ')})`);
  return r[0];
};
const armById = (rows, id) => {
  const r = rows.find((x) => x.armId === id);
  if (!r) throw new ExpectError(`Arm ${id} nicht im Inspektor (${rows.map((x) => x.armId).join(', ')})`);
  return r;
};
async function choose(app, action, value, row = null) {
  const scope = row === null ? app.page.locator('#panel') : app.page.locator('#panel .arm').nth(row);
  await scope.locator(`select[data-action=${action}]`).selectOption(value);
  await app.settled();
}
const selectValue = (app, action, row = null) =>
  (row === null ? app.page.locator('#panel') : app.page.locator('#panel .arm').nth(row)).locator(`select[data-action=${action}]`).inputValue();
async function radiusKey(app, key) {
  const inp = app.page.locator('#panel .field', { hasText: 'Eckradius' }).locator('input[type=range]');
  await inp.focus();
  await app.page.keyboard.press(key);
  await app.settled();
  await blur(app);
}
const laneBtn = (page) => page.locator('#panel [data-action=lane-edit]');
async function clickLane(app, lane) {
  const p = await app.px(...app.xy(lane.pos));
  await app.page.mouse.move(p.x, p.y, { steps: 3 });
  await app.page.mouse.down();
  await app.page.mouse.up();
  await app.settled();
}
/** Spurverbindung der Zufahrt am Arm abwählen (Bewegung `move`); gibt Zufahrt und Ziel zurück */
async function dropLink(app, armId, move) {
  const { info } = await selection(app);
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike && l.armId === armId);
  const link = info.links.find((l) => l.from === inL.id && l.move === move);
  if (!link) throw new ExpectError(`keine Verbindung ${move} ab ${armId}`);
  await clickLane(app, inL);
  await clickLane(app, info.lanes.find((l) => l.kind === 'out' && l.id === link.to && !l.bike));
  await clickLane(app, inL);
  return { in: inL.id, to: link.to };
}

/** Zug in ganzen Seitenpixeln, optional mit Tasten */
async function dragM(app, a, b, { mods = [], steps = 12 } = {}) {
  const p = await app.px(...a), q = await app.px(...b);
  const P = { x: Math.round(p.x), y: Math.round(p.y) }, Q = { x: Math.round(q.x), y: Math.round(q.y) };
  await app.page.mouse.move(P.x, P.y, { steps: 4 });
  for (const m of mods) await app.page.keyboard.down(m);
  await app.page.mouse.down();
  await app.page.mouse.move(Q.x, Q.y, { steps });
  await app.page.mouse.up();
  for (const m of mods) await app.page.keyboard.up(m);
  await app.settled();
}

/** Straße zeichnen; jeder Punkt muss frei auf der Karte liegen (nicht unter Dock oder Hinweis) */
async function drawRoad(app, pts) {
  await app.tool('draw');
  for (const [x, y] of pts) {
    const p = await app.px(x, y);
    const hit = await app.page.evaluate((p) => document.elementFromPoint(p.x, p.y)?.classList.contains('maplibregl-canvas'), p);
    if (!hit) throw new ExpectError(`Zeichenpunkt ${x}/${y} liegt nicht frei auf der Karte`);
  }
  await app.draw(pts);
}

/** Toasts mit Warnung oder Fehler */
const badToasts = (page) => page.$$eval('#toasts [data-toast]', (l) => l.filter((e) => /warn|error/.test(e.dataset.toast)).map((e) => e.textContent.trim()));

/** Download abfangen (Name und Inhalt) */
async function download(page, click) {
  const n = await page.evaluate(() => {
    const A = HTMLAnchorElement.prototype;
    if (!A.__e2eClick) {
      A.__e2eClick = A.click;
      A.click = function () {
        if (!this.download) return A.__e2eClick.call(this);
        const { href, download: name } = this;
        (window.__e2eDl ??= []).push(fetch(href).then((r) => r.text()).then((text) => ({ name, text })));
      };
    }
    return (window.__e2eDl ??= []).length;
  });
  await click();
  await page.waitForFunction((n) => (window.__e2eDl?.length ?? 0) > n, n, { timeout: 5000 });
  return page.evaluate((n) => window.__e2eDl[n], n);
}
async function downloadProject(app) {
  await deselect(app);
  const d = app.page.locator('#panel details[data-fold=file]');
  if (!(await d.evaluate((el) => el.open))) await d.locator('summary').click();
  const f = await download(app.page, () => app.page.click('#panel [data-action=project-download]'));
  return JSON.parse(f.text);
}

/** Rückgängig stellt `before` exakt her, Wiederholen und Neuladen `after` */
async function undoRedoReload(app, before, after, steps = 1, note = '') {
  await deselect(app);
  for (let i = 0; i < steps; i++) {
    await blur(app);
    await app.undo();
  }
  expectSame(await netOf(app), before, `${note}Strg+Z stellt das Netz samt Einstellungen her`);
  await healthy(app, `${note}nach Rückgängig: `);
  for (let i = 0; i < steps; i++) {
    await blur(app);
    await app.redo();
  }
  expectSame(await netOf(app), after, `${note}Strg+Y stellt den Endstand her`);
  await healthy(app, `${note}nach Wiederholen: `);
  await app.reload();
  expectSame(await netOf(app), after, `${note}Neuladen behält den Endstand`);
  await healthy(app, `${note}nach Neuladen: `);
}

// ---------------------------------------------------------------- Ausgangslage: eingestellte Kreuzung

/**
 * Kreuzung (0, 0) per Inspektor einstellen: Eckradius 1, Vorfahrt per Schild, Osten Stopp, Westen
 * Vorfahrt, Norden Zebrastreifen; Spurverbindungen: Westen ohne Rechts, Osten ohne Links.
 */
async function setupStar(app, expect, { names = { w: 'Hauptstraße', o: 'Hauptstraße', n: 'Nebenstraße' } } = {}) {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  await radiusKey(app, 'Home');
  await choose(app, 'control', 'priority');
  const rows = await armRows(app);
  const E = armByLabel(rows, `${names.o} aus Osten`), W = armByLabel(rows, `${names.w} aus Westen`), N = armByLabel(rows, `${names.n} aus Norden`);
  expect([E.armId, W.armId, N.armId], 'Arm-IDs der Szene').toEqual(['o:b', 'w:b', 'n:b']);
  await choose(app, 'role', 'stop', E.index);
  await choose(app, 'role', 'main', W.index);
  await choose(app, 'arm-crossing', 'zebra', N.index);
  await jump(app, 0, 0, 19.6);
  await laneBtn(app.page).click();
  await app.settled();
  const dw = await dropLink(app, 'w:b', 'right');
  const de = await dropLink(app, 'o:b', 'left');
  await laneBtn(app.page).click();
  await app.settled();
  await deselect(app);
  await jump(app, 0, 0, 18.6);
  const st = (await settingsOf(app))[key];
  expectSame(st.roles, { 'o:b': 'stop', 'w:b': 'main' }, 'Rollen gesetzt');
  expectSame(st.armCrossing, { 'n:b': 'zebra' }, 'Querung je Arm gesetzt');
  expect(sortedKeys(st.connections ?? {}), 'Spurverbindungen festgelegt').toEqual([dw.in, de.in].sort());
  expect(st.connections[dw.in].includes(dw.to) || st.connections[de.in].includes(de.to), 'abgewählte Verbindungen fehlen').toBe(false);
  expect([st.radius, st.control], 'Eckradius und Regelung').toEqual([1, 'priority']);
  const p = await parts(app, key);
  expect(p.signsByArm['o:b'], 'Osten: Stoppschild').toEqual(['stop']);
  expect(p.signsByArm['w:b'], 'Westen: Vorfahrtschild').toEqual(['main']);
  expect(sortedKeys(p.zebraByArm), 'Zebrastreifen nur im Norden').toEqual(['n:b']);
  await healthy(app, 'Ausgangslage: ');
  return { key, st, inW: dw.in, inE: de.in, dropW: dw.to, dropE: de.to };
}

/** Darstellung der eingestellten Kreuzung: Osten Stopp, Westen Vorfahrt, Zebrastreifen im Norden */
async function expectStarLook(app, expect, key, { east = 'o:b', west = 'w:b', north = 'n:b', note = '' } = {}) {
  const p = await parts(app, key);
  if (east) expect(p.signsByArm[east], `${note}Stoppschild am Ostarm ${east}`).toEqual(['stop']);
  if (west) expect(p.signsByArm[west], `${note}Vorfahrtschild am Westarm ${west}`).toEqual(['main']);
  expect(sortedKeys(p.zebraByArm), `${note}Zebrastreifen nur am Nordarm`).toEqual(north ? [north] : []);
  expect(await visibleSigns(app, key), `${note}sichtbare Schilder = gebaute`).toEqual(p.signs.map((s) => s.sid).sort());
  return p;
}

// ================================================================ Tests

test('Arme: fünfter Arm hineingezeichnet — vier Arme behalten Rolle, Querung und Spurverbindungen, neuer Arm automatisch', { project: STAR() }, async ({ page, app, expect }) => {
  const s = await setupStar(app, expect);
  const before = await netOf(app);
  await drawRoad(app, [[45, 45], [0, 0]]);
  const net = await netOf(app);
  const after = net;
  const fresh = Object.keys(net.corridors).filter((id) => !before.corridors[id]);
  expect(fresh.length, 'eine neue Straße').toBe(1);
  const c = net.corridors[fresh[0]];
  expect(c.a === s.key || c.b === s.key, 'neue Straße endet im Kreuzungsknoten').toBe(true);
  const newArm = `${c.id}:${c.b === s.key ? 'b' : 'a'}`;
  expect((await app.nodes()).find((n) => n.id === s.key).arms, 'fünf Arme').toBe(5);
  const st = net.nodes[s.key].junction;
  expectSame(st.roles, s.st.roles, 'Rollen der vier Arme unverändert');
  expectSame(st.armCrossing, s.st.armCrossing, 'Querung je Arm unverändert');
  expectSame(st.connections, s.st.connections, 'Spurverbindungen unverändert');
  expect([st.radius, st.control], 'Gemeinsames unverändert').toEqual([1, 'priority']);
  expect(newArm in (st.roles ?? {}) || newArm in (st.armCrossing ?? {}), 'neuer Arm ohne Eintrag').toBe(false);
  expect(orphans(net), 'keine verwaisten Einträge').toEqual([]);
  // Inspektor: neuer Arm automatisch, alte wie eingestellt
  await pick(app, 0, 0, expect);
  const rows = await armRows(app);
  expect(rows.length, 'fünf Zufahrten').toBe(5);
  const nr = armById(rows, newArm);
  expect(nr.label, 'Name des neuen Arms').toMatch(/aus Nordosten$/);
  expect(await selectValue(app, 'role', nr.index), 'neuer Arm: Vorfahrt automatisch').toBe('');
  expect(await selectValue(app, 'arm-crossing', nr.index), 'neuer Arm: Querung wie alle').toBe('');
  expect(await selectValue(app, 'role', armById(rows, 'o:b').index), 'Osten Stopp').toBe('stop');
  expect(await selectValue(app, 'role', armById(rows, 'w:b').index), 'Westen Vorfahrt').toBe('main');
  expect(await selectValue(app, 'arm-crossing', armById(rows, 'n:b').index), 'Norden Zebrastreifen').toBe('zebra');
  // Darstellung und Spurverbindungen
  const p = await expectStarLook(app, expect, s.key);
  expect(p.signsByArm[newArm]?.length, 'neuer Arm bekommt ein automatisches Schild').toBe(1);
  expect(p.signsByArm[newArm][0] === 'stop', 'neuer Arm nicht Stopp').toBe(false);
  const links = p.info.links;
  expect(links.some((l) => l.from === s.inW && l.to === s.dropW), 'Westen weiter ohne Rechtsabbieger').toBe(false);
  expect(links.some((l) => l.from === s.inE && l.to === s.dropE), 'Osten weiter ohne Linksabbieger').toBe(false);
  const inNew = p.info.lanes.find((l) => l.kind === 'in' && !l.bike && l.armId === newArm);
  expect(links.filter((l) => l.from === inNew?.id).length, 'neuer Arm mit automatischen Verbindungen').toBeGreaterThan(0);
  await healthy(app);
  await undoRedoReload(app, before, after);
  await expectStarLook(app, expect, s.key, { note: 'nach Neuladen: ' });
  app.record('neuer Arm', [newArm, p.signsByArm[newArm]]);
});

test('Arme: neue Straße kreuzt den Ostarm 20 m vor dem Knoten — Rolle, Querung und Verbindung folgen dem Arm', { project: STAR() }, async ({ page, app, expect }) => {
  const s = await setupStar(app, expect);
  const before = await netOf(app);
  await drawRoad(app, [[20, 40], [20, -30]]);
  const net = await netOf(app);
  const after = net;
  const cross = (await app.nodes()).filter((n) => n.arms === 4 && n.id !== s.key);
  expect(cross.length, 'neuer Kreuzungsknoten auf dem Ostarm').toBe(1);
  const X = cross[0].id;
  expect(Math.hypot(app.xy(cross[0].pos)[0] - 20, app.xy(cross[0].pos)[1]), 'bei 20 m').toBeLessThan(0.5);
  const east = armToward(net, s.key, [1, 0]);
  const [ecid, eend] = east.split(':');
  expect([net.corridors[ecid][eend], net.corridors[ecid][eend === 'a' ? 'b' : 'a']], 'Ostarm verbindet Knoten und neue Kreuzung').toEqual([s.key, X]);
  app.record('Ostarm', east === 'o:b' ? 'gleich' : 'umbenannt');
  const st = net.nodes[s.key].junction;
  expectSame(st.roles, { [east]: 'stop', 'w:b': 'main' }, 'Stopp hängt am (geteilten) Ostarm');
  expectSame(st.armCrossing, { 'n:b': 'zebra' }, 'Zebrastreifen bleibt im Norden');
  expectSame(st.connections, s.st.connections, 'Spurverbindungen unverändert');
  expect(net.nodes[X].junction, 'neue Kreuzung ohne Einstellung').toBe(undefined);
  expect(orphans(net), 'keine verwaisten Einträge').toEqual([]);
  // kein Kreuzungsbereich: der Ostarm bleibt äußerer Arm
  const { built } = await render(app);
  expect(built.junctions.get(s.key).nodes, 'Knoten bleibt einzeln').toEqual([s.key]);
  let p = await parts(app, s.key);
  expect(p.info.links.some((l) => l.from === s.inE && l.to === s.dropE), 'Osten weiter ohne Linksabbieger').toBe(false);
  expect(p.info.links.some((l) => l.from === s.inW && l.to === s.dropW), 'Westen weiter ohne Rechtsabbieger').toBe(false);
  expect(junctionParts(built, p.roads, X).signTypes, 'neue Kreuzung ohne Schilder (Haltlinien)').toEqual([]);
  // Inspektor
  await pick(app, 0, 0, expect);
  const rows = await armRows(app);
  const er = armByLabel(rows, 'Hauptstraße aus Osten');
  expect(er.armId, 'Zeile „aus Osten“ = geteilter Arm').toBe(east);
  expect(await selectValue(app, 'role', er.index), 'Inspektor: Osten Stopp').toBe('stop');
  expect(await selectValue(app, 'arm-crossing', armByLabel(rows, 'Nebenstraße aus Norden').index), 'Norden Zebrastreifen').toBe('zebra');
  await healthy(app);
  await undoRedoReload(app, before, after);
  // Karte: Stoppschild und Haltlinie am Ostarm zwischen Knoten und neuer Kreuzung
  p = await expectStarLook(app, expect, s.key, { east: null });
  const stop = p.signs.filter((x) => x.type === 'stop');
  const found = `Schilder ${JSON.stringify(p.signsByArm)}, Haltlinien ${JSON.stringify(p.stoplinesByArm)}`;
  expect(p.signsByArm[east], `Inspektor zeigt „Stopp“, Karte am Ostarm ${east}: ${found}`).toEqual(['stop']);
  expect(stop[0].pos[0] > 2 && stop[0].pos[0] < 18, `Stoppschild zwischen 0 und 20 m (bei ${round(stop[0].pos[0])}/${round(stop[0].pos[1])})`).toBe(true);
  expect(p.stoplinesByArm[east] ?? 0, 'Haltlinie am Ostarm').toBeGreaterThan(0);
});

test('Arme: Arm mit eigener Rolle und Querung löschen — keine verwaisten Schlüssel im Netz und in der Datei', { project: STAR() }, async ({ page, app, expect }) => {
  const s = await setupStar(app, expect);
  // Osten bekommt zusätzlich eine eigene Querung
  await pick(app, 0, 0, expect);
  await choose(app, 'arm-crossing', 'furt', armById(await armRows(app), 'o:b').index);
  const before = await netOf(app);
  expectSame(before.nodes[s.key].junction.armCrossing, { 'n:b': 'zebra', 'o:b': 'furt' }, 'Osten Furt, Norden Zebrastreifen');
  const eastStrips = new Set(before.corridors.o.cross.at(-1).profile.map((x) => x.id));
  await pickRoad(app, 35, 1.5, 'o', expect);
  await app.key('Delete');
  const after = await netOf(app);
  expect(after.corridors.o, 'Ostarm gelöscht').toBe(undefined);
  expect((await app.nodes()).find((n) => n.id === s.key)?.arms, 'drei Arme').toBe(3);
  const st = after.nodes[s.key].junction;
  expectSame(st.roles, { 'w:b': 'main' }, 'Rolle des Ostarms entfernt');
  expectSame(st.armCrossing, { 'n:b': 'zebra' }, 'Querung des Ostarms entfernt');
  expect([st.radius, st.control], 'Gemeinsames bleibt').toEqual([1, 'priority']);
  const p = await parts(app, s.key);
  expect(p.signsByArm['w:b'], 'Westen weiter Vorfahrt').toEqual(['main']);
  expect(sortedKeys(p.zebraByArm), 'Zebrastreifen weiter im Norden').toEqual(['n:b']);
  expect(sortedKeys(p.furtLinesByArm), 'Furt mit dem Arm weg').toEqual([]);
  await healthy(app);
  await undoRedoReload(app, before, after);
  // Datei und Netz: Spurverbindungen dürfen nicht auf den gelöschten Arm zeigen
  const doc = await downloadProject(app);
  expectSame(doc.net, after, 'Datei = Netz');
  const left = [];
  for (const [k, v] of Object.entries(doc.net.nodes[s.key].junction.connections ?? {}))
    if (eastStrips.has(k) || v.some((x) => eastStrips.has(x))) left.push(`${k}→${v.filter((x) => eastStrips.has(x)).join(',') || '…'}`);
  const bad = [...orphans(await netOf(app)).map((x) => `Netz ${x}`), ...left.map((x) => `Datei ${x}`)];
  expect(bad, 'keine verwaisten Spurverbindungen nach dem Löschen (Netz und heruntergeladene Datei)').toEqual([]);
});

test('Arme: Arm-Ende per Alt-Ziehen lösen und wieder auf den Knoten ziehen — Einstellungen wie vorher oder ganz zurückgesetzt', { project: STAR() }, async ({ page, app, expect }) => {
  app.allowConsole(OVERLAP);
  const s = await setupStar(app, expect);
  const before = await netOf(app);
  await jump(app, 0, 0, 19.2);
  await pickRoad(app, 25, 1.5, 'o', expect);
  // Alt: nur der Ostarm löst sich vom Knoten
  await dragM(app, [0, 0], [10, -12], { mods: ['Alt'] });
  const loose = await netOf(app);
  expect(loose.corridors.o.b === s.key, 'Ostarm gelöst').toBe(false);
  expect((await app.nodes()).find((n) => n.id === s.key).arms, 'drei Arme am Knoten').toBe(3);
  const stLoose = loose.nodes[s.key].junction;
  expectSame(stLoose.roles, { 'w:b': 'main' }, 'gelöst: Rolle des Ostarms weg');
  expectSame(stLoose.armCrossing, { 'n:b': 'zebra' }, 'gelöst: Querung im Norden bleibt');
  const orphLoose = orphans(loose);
  await healthy(app, 'gelöst: ');
  // zurück auf den Knoten
  expect((await selection(app)).road, 'Ostarm bleibt gewählt').toBe('o');
  await dragM(app, [10, -12], [0, 0]);
  const after = await netOf(app);
  expect(after.corridors.o.b, 'Ostarm wieder am Knoten').toBe(s.key);
  expect(Object.keys(after.nodes).length, 'Knotenzahl wie vorher').toBe(Object.keys(before.nodes).length);
  const st = after.nodes[s.key].junction;
  expect(st.roles?.['w:b'], 'Westen Vorfahrt bleibt').toBe('main');
  expect(st.armCrossing?.['n:b'], 'Norden Zebrastreifen bleibt').toBe('zebra');
  expectSame(st.connections?.[s.inW], s.st.connections[s.inW], 'Spurverbindung Westen bleibt');
  expect([st.radius, st.control], 'Gemeinsames bleibt').toEqual([1, 'priority']);
  await healthy(app, 'wieder verbunden: ');
  // Inspektor zeigt den Netzstand
  await pick(app, 0, 0, expect);
  const rows = await armRows(app);
  expect(await selectValue(app, 'role', armById(rows, 'o:b').index), 'Inspektor: Rolle Osten = Netz').toBe(st.roles?.['o:b'] ?? '');
  if (st.roles?.['o:b']) expect((await parts(app, s.key)).signsByArm['o:b'], 'Schild Osten folgt der Rolle').toEqual([st.roles['o:b']]);
  await undoRedoReload(app, before, after, 2);
  // Ergebnis für den Ostarm: alles wie vorher oder alles zurückgesetzt
  const own = { role: st.roles?.['o:b'], crossing: st.armCrossing?.['o:b'], connection: st.connections?.[s.inE] };
  const was = { role: 'stop', crossing: undefined, connection: s.st.connections[s.inE] };
  const same = JSON.stringify(own) === JSON.stringify(was);
  const reset = own.role === undefined && own.crossing === undefined && own.connection === undefined;
  app.record('Ostarm danach', own);
  const bad = [...orphLoose.map((x) => `gelöst: ${x}`), ...(same || reset ? [] : [`verschmolzen teils zurückgesetzt: ${JSON.stringify(own)} (vorher ${JSON.stringify(was)})`])];
  expect(bad, 'Ostarm: keine verwaisten Einträge, nach dem Verschmelzen alles wie vorher oder alles zurückgesetzt').toEqual([]);
});

/** Ampel mit Signalprogramm „Je Zufahrt“, Phase 1 = 30 s, Phase 2 = 20 s, Versatz 12 s */
async function setupSignals(app, expect, at = [0, 0]) {
  const key = await nodeAt(app, ...at);
  await pick(app, ...at, expect);
  await choose(app, 'control', 'signals');
  const sig = app.page.locator('#panel [data-signal]');
  await sig.waitFor();
  expect(await sig.getAttribute('data-signal'), 'Signalgruppe des Knotens').toBe(key);
  await sig.locator('[data-action=signal-mode] button[data-value=arme]').click();
  await app.settled();
  await setRange(rangeOf(app.page, 'Phase 1'), 30);
  await setRange(rangeOf(app.page, 'Phase 2'), 20);
  await setRange(rangeOf(app.page, 'Versatz'), 12);
  await app.settled();
  const plan = (await signalPlans(app))[key];
  expectSame(plan, { mode: 'arme', greens: [30, 20, 15, 15], offset: 12 }, 'Signalprogramm gespeichert');
  expect(await phaseCount(app), 'vier Phasen').toBe(4);
  return { key, plan };
}
const setRange = (loc, v) =>
  loc.evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);
const rangeOf = (page, label) => page.locator(`#panel [data-signal] .field:has(> label:text-is("${label}")) input[type=range]`).first();
const phaseCount = (app) => app.page.locator('#panel [data-signal] .field:has(> label:text-matches("^Phase \\\\d+$"))').count();
/** Phasen der Signalgruppe: Beschriftung, Grünzeit */
const phases = (app) =>
  app.page.locator('#panel [data-signal] .field').evaluateAll((els) =>
    els
      .filter((e) => /^Phase \d+$/.test(e.querySelector(':scope > label')?.textContent ?? ''))
      .map((e) => ({ hint: e.querySelector('.hint')?.textContent ?? '', green: +e.querySelector('input[type=range]').value })),
  );

/** Simulation kurz vorspulen: läuft ohne Fehler, Fahrzeuge unterwegs */
async function simRuns(app, expect, seconds = 120) {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
  });
  await app.ev((s) => window.__streetlab.sim.fastForward(s), seconds);
  const st = await expect.poll(
    () => app.ev(() => {
      const s = window.__streetlab.sim;
      return s.stats && s.progress === null ? { time: s.stats.time, vehicles: s.stats.vehicles, arrived: s.stats.arrived, error: s.error ?? null } : false;
    }),
    { timeout: 30000, message: 'Vorspulen fertig' },
  );
  expect(st.error, 'Simulation ohne Fehler').toBe(null);
  expect(st.time, 'Simulationszeit').toBeGreaterThanOrEqual(seconds - 0.01);
  expect(st.vehicles + st.arrived, 'Fahrzeuge unterwegs oder angekommen').toBeGreaterThan(0);
  await app.ev(() => window.__streetlab.sim.stop());
  await app.settled();
  return st;
}

test('Ampel mit Signalprogramm: fünfter Arm hineingezeichnet — fünf passende Phasen, Simulation läuft', { project: STAR(SIG_NAMES) }, async ({ page, app, expect }) => {
  const { key, plan } = await setupSignals(app, expect);
  const before = await netOf(app);
  await drawRoad(app, [[45, 45], [0, 0]]);
  const after = await netOf(app);
  const fresh = Object.keys(after.corridors).find((id) => !before.corridors[id]);
  const freshName = after.corridors[fresh].name;
  expect((await app.nodes()).find((n) => n.id === key).arms, 'fünf Arme').toBe(5);
  expect(after.nodes[key].junction.control, 'Ampel bleibt').toBe('signals');
  await pick(app, 0, 0, expect);
  const sig = page.locator('#panel [data-signal]');
  expect(await sig.getAttribute('data-signal'), 'gleicher Schlüssel').toBe(key);
  expect(await sig.innerText(), 'Fahrbeziehungen gefunden').not.toContain('Keine Fahrbeziehungen');
  const ph = await phases(app);
  expect(ph.length, 'eine Phase je Zufahrt').toBe(5);
  const names = ph.map((x) => x.hint.split(' · ')[0]).sort();
  expect(names, 'jede Zufahrt genau einmal').toEqual([...Object.values(SIG_NAMES), freshName].sort());
  const stored = (await signalPlans(app))[key];
  expect([stored.mode, stored.offset], 'Modus und Versatz bleiben').toEqual(['arme', 12]);
  expect(await page.locator('#panel [data-signal] .field:has(> label:text-is("Versatz")) .slider-value').innerText()).toBe('12 s');
  const cycle = ph.reduce((s, x) => s + x.green + 5, 0);
  expect(await page.locator('#panel [data-signal] > .muted.small').first().innerText(), 'Umlauf = Summe der Phasen').toMatch(new RegExp(`^Umlauf ${cycle} s`));
  app.record('Grünzeiten nach fünftem Arm', ph.map((x) => x.green));
  const p = await parts(app, key);
  expect(p.signTypes, 'Ampel an allen fünf Zufahrten').toEqual(['signal', 'signal', 'signal', 'signal', 'signal']);
  expect(await badToasts(page), 'keine Warnung').toEqual([]);
  await healthy(app);
  await simRuns(app, expect);
  expectSame((await signalPlans(app))[key], stored, 'Programm nach der Simulation unverändert');
  await undoRedoReload(app, before, after);
  expectSame((await signalPlans(app))[key], stored, 'Programm nach Neuladen');
  void plan;
});

test('Ampel mit Signalprogramm: Einmündung herangezogen — Kreuzungsbereich mit passenden Phasen, Simulation läuft', { project: PAIR_T() }, async ({ page, app, expect }) => {
  const { key, plan } = await setupSignals(app, expect);
  const B = await nodeAt(app, 50, 0);
  const before = await netOf(app);
  await pick(app, 50, 0, expect);
  await dragM(app, [50, 0], [14, 0]);
  const after = await netOf(app);
  expect(Math.hypot(...meters(ll(14, 0), after.nodes[B].pos)), 'Einmündung verschoben').toBeLessThan(0.6);
  const { built } = await render(app);
  expect(built.junctions.get(key).nodes.slice().sort(), 'Kreuzungsbereich aus beiden Knoten').toEqual([key, B].sort());
  expect(built.junctions.get(key).key, 'Ampelknoten führt').toBe(key);
  expectSame(after.nodes[key].junction, before.nodes[key].junction, 'Einstellungen am Ampelknoten unverändert');
  expect(after.nodes[B].junction, 'Einmündung ohne eigene Einstellung').toBe(undefined);
  await pick(app, 0, 0, expect);
  expect((await head(page)).kicker, 'Inspektor: Bereich').toBe('Kreuzungsbereich · 2 Knoten');
  expect(await selectValue(app, 'control'), 'Regelung Ampel').toBe('signals');
  const sig = page.locator('#panel [data-signal]');
  expect(await sig.count(), 'eine Signalgruppe').toBe(1);
  expect(await sig.getAttribute('data-signal'), 'Signalgruppe des führenden Knotens').toBe(key);
  const ph = await phases(app);
  const info = built.junctions.get(key);
  expect(ph.length, `eine Phase je äußerer Zufahrt (${info.arms.length})`).toBe(info.arms.length);
  expect(ph.map((x) => x.hint.split(' · ')[0]).sort(), 'Zufahrten des Bereichs').toEqual(['Nordstraße', 'Oststraße', 'Seitenstraße', 'Südstraße', 'Weststraße']);
  expectSame((await signalPlans(app))[key], plan, 'Programm unverändert gespeichert');
  const p = await parts(app, key);
  expect(p.signTypes, 'Ampel an jeder äußeren Zufahrt').toEqual(Array(info.arms.length).fill('signal'));
  expect(await badToasts(page), 'keine Warnung').toEqual([]);
  await healthy(app);
  await simRuns(app, expect);
  // Rückgängig: wieder einzeln mit vier Phasen und eigenen Grünzeiten
  await deselect(app);
  await app.undo();
  expectSame(await netOf(app), before, 'Strg+Z stellt das Netz her');
  await pick(app, 0, 0, expect);
  expect(await phaseCount(app), 'einzeln: vier Phasen').toBe(4);
  expect((await phases(app)).map((x) => x.green), 'einzeln: eigene Grünzeiten').toEqual([30, 20, 15, 15]);
  await healthy(app, 'nach Rückgängig: ');
  await deselect(app);
  await app.redo();
  expectSame(await netOf(app), after, 'Strg+Y stellt den Bereich her');
  await app.reload();
  expectSame(await netOf(app), after, 'Neuladen behält den Bereich');
  await pick(app, 0, 0, expect);
  expect(await phaseCount(app), 'nach Neuladen: Phasen des Bereichs').toBe(info.arms.length);
  expectSame((await signalPlans(app))[key], plan, 'Programm nach Neuladen');
  await healthy(app, 'nach Neuladen: ');
});

test('Kreuzungsbereich aus zwei eingestellten Knoten: eindeutig geltende Einstellungen, Zerfallen stellt die Einzelwerte her', { project: TWO_CROSS() }, async ({ page, app, expect }) => {
  const A = await nodeAt(app, 0, 0), B = await nodeAt(app, 60, 0);
  // A: Ampel, Zebrastreifen, Furt im Norden
  await pick(app, 0, 0, expect);
  await choose(app, 'control', 'signals');
  await choose(app, 'crossing', 'zebra');
  let rows = await armRows(app);
  const aN = armByLabel(rows, 'Querstraße A aus Norden');
  await choose(app, 'arm-crossing', 'furt', aN.index);
  // B: Vorfahrt per Schild, Süden Stopp, Osten Zebrastreifen, Eckradius 1
  await pick(app, 60, 0, expect);
  await radiusKey(app, 'Home');
  await choose(app, 'control', 'priority');
  rows = await armRows(app);
  const bS = armByLabel(rows, 'Querstraße B aus Süden'), bE = armByLabel(rows, 'Hauptstraße aus Osten');
  await choose(app, 'role', 'stop', bS.index);
  await choose(app, 'arm-crossing', 'zebra', bE.index);
  await deselect(app);
  const single = await settingsOf(app);
  expect([single[A].control, single[A].crossing, single[B].control, single[B].crossing ?? 'none', single[B].radius], 'Einzelwerte').toEqual(['signals', 'zebra', 'priority', 'none', 1]);
  const before = await netOf(app);
  // B an A heranziehen
  await pick(app, 60, 0, expect);
  await dragM(app, [60, 0], [10, 0]);
  const merged = await netOf(app);
  const { built } = await render(app);
  const info = built.junctions.get(A);
  expect(info.nodes.slice().sort(), 'ein Bereich aus A und B').toEqual([A, B].sort());
  expect(info.key, 'Ampelknoten A führt').toBe(A);
  expectSame(await settingsOf(app), single, 'Ziehen schreibt keine Einstellungen um');
  // Inspektor, Kartenfenster und Karte sagen dasselbe: Gemeinsames von A, je Arm vom Knoten des Arms
  await pick(app, 0, 0, expect);
  expect((await head(page)).kicker).toBe('Kreuzungsbereich · 2 Knoten');
  expect(await selectValue(app, 'control'), 'Inspektor: Regelung von A').toBe('signals');
  expect(await page.locator('#dock select').inputValue(), 'Kartenfenster: Regelung von A').toBe('signals');
  expect(await selectValue(app, 'crossing'), 'Inspektor: Querung (alle) von A').toBe('zebra');
  expect(await page.locator('#panel .field', { hasText: 'Eckradius' }).locator('.slider-value').innerText(), 'Inspektor: Eckradius von A').toBe('6,00 m');
  expect(await page.locator('#panel [data-signal]').getAttribute('data-signal'), 'Signalprogramm von A').toBe(A);
  rows = await armRows(app);
  expect(await selectValue(app, 'arm-crossing', armById(rows, aN.armId).index), 'Furt im Norden von A').toBe('furt');
  expect(await selectValue(app, 'arm-crossing', armById(rows, bE.armId).index), 'Zebrastreifen im Osten von B').toBe('zebra');
  expect(await page.locator('#panel select[data-action=role]').count(), 'Ampel: Regelung je äußerer Zufahrt').toBe(info.arms.length);
  const p = await parts(app, A);
  const outer = info.arms.map((a) => a.armId).sort();
  expect(p.signTypes.filter((t) => t === 'signal').length, 'Ampel an jeder äußeren Zufahrt').toBe(outer.length);
  expect(p.signTypes.includes('stop') || p.signTypes.includes('main') || p.signTypes.includes('yield'), 'keine Vorfahrtschilder von B').toBe(false);
  expect(sortedKeys(p.furtLinesByArm), 'Furt nur im Norden von A').toEqual([aN.armId]);
  expect(sortedKeys(p.zebraByArm), 'Zebrastreifen an allen übrigen äußeren Armen').toEqual(outer.filter((a) => a !== aN.armId));
  expect(await page.locator('[data-status=junctions]').innerText(), 'Statusleiste').toBe('1 Kreuzung');
  await healthy(app, 'Bereich: ');
  // zurückziehen: Bereich zerfällt, Einzelwerte gelten wieder
  await deselect(app);
  await app.ev((id) => window.__streetlab.editor.selectNode(id), B);
  await app.settled();
  expect((await selection(app)).node, 'B gewählt').toBe(B);
  await dragM(app, [10, 0], [60, 0]);
  const apart = await netOf(app);
  const r2 = await render(app);
  expect([r2.built.junctions.get(A).nodes, r2.built.junctions.get(B).nodes], 'wieder zwei Knoten').toEqual([[A], [B]]);
  expectSame(await settingsOf(app), single, 'Einzelwerte unverändert');
  const pA = await parts(app, A), pB = await parts(app, B);
  expect(pA.signTypes.filter((t) => t === 'signal').length, 'A: Ampel an vier Zufahrten').toBe(4);
  expect(sortedKeys(pA.furtLinesByArm), 'A: Furt im Norden').toEqual([aN.armId]);
  expect(Object.keys(pA.zebraByArm).length, 'A: Zebrastreifen an drei Armen').toBe(3);
  expect(pB.signsByArm[bS.armId], 'B: Stopp im Süden').toEqual(['stop']);
  expect(sortedKeys(pB.zebraByArm), 'B: Zebrastreifen nur im Osten').toEqual([bE.armId]);
  expect(pB.signTypes.includes('signal'), 'B: keine Ampel').toBe(false);
  await pick(app, 60, 0, expect);
  expect((await head(page)).kicker, 'B einzeln').toBe('Knotenpunkt');
  expect(await selectValue(app, 'control'), 'B: Vorfahrt per Schild').toBe('priority');
  expect(await selectValue(app, 'role', armById(await armRows(app), bS.armId).index), 'B: Rolle Süden').toBe('stop');
  await healthy(app, 'zerfallen: ');
  // Rückgängig: erst Bereich, dann Ausgangslage; Wiederholen zurück zum Endstand
  await deselect(app);
  await app.undo();
  expectSame(await netOf(app), merged, 'Strg+Z: Bereich');
  expect((await render(app)).built.junctions.get(B).nodes.slice().sort(), 'Strg+Z: wieder ein Bereich').toEqual([A, B].sort());
  await app.undo();
  expectSame(await netOf(app), before, 'Strg+Z: Ausgangslage');
  expectSame(await settingsOf(app), single, 'Strg+Z: Einzelwerte');
  await healthy(app, 'nach Rückgängig: ');
  await app.redo();
  expectSame(await netOf(app), merged, 'Strg+Y: Bereich');
  await app.redo();
  expectSame(await netOf(app), apart, 'Strg+Y: wieder zerfallen');
  await app.reload();
  expectSame(await netOf(app), apart, 'Neuladen: zerfallen');
  expectSame(await settingsOf(app), single, 'Neuladen: Einzelwerte');
});

test('Arme: Rückgängig über alle Armänderungen stellt Einstellungen samt Arm-Zuordnung exakt her, Wiederholen und Neuladen behalten', { project: STAR(), timeout: 150000 }, async ({ page, app, expect }) => {
  app.allowConsole(OVERLAP);
  const s = await setupStar(app, expect);
  const states = [await netOf(app)];
  const names = [];
  const step = async (name, fn) => {
    const d = await app.ev(() => window.__streetlab.store.undoStack.length);
    await fn();
    await deselect(app);
    states.push(await netOf(app));
    names.push([name, (await app.ev(() => window.__streetlab.store.undoStack.length)) - d]);
    await healthy(app, `${name}: `);
  };
  await step('fünfter Arm', () => drawRoad(app, [[-45, 45], [0, 0]]));
  // 34 m: Einzelknoten, Ostarm länger als 30 m (sonst ohne Schild)
  await step('Ostarm gekreuzt', () => drawRoad(app, [[34, 40], [34, -30]]));
  await step('Nordarm gelöscht', async () => {
    await pickRoad(app, 1.5, 35, 'n', expect);
    await app.key('Delete');
  });
  await jump(app, 0, 0, 19.2);
  await step('Westarm gelöst', async () => {
    await pickRoad(app, -25, 1.5, 'w', expect);
    await dragM(app, [0, 0], [-10, 12], { mods: ['Alt'] });
  });
  await step('Westarm wieder verbunden', async () => {
    await pickRoad(app, -30, 1.5, 'w', expect);
    await dragM(app, [-10, 12], [0, 0]);
  });
  expect(names.map((x) => x[1]), `je Änderung ein Schritt (${names.map((x) => x[0]).join(', ')})`).toEqual([1, 1, 1, 1, 1]);
  const last = states.at(-1);
  const east = armToward(last, s.key, [1, 0]);
  const st = last.nodes[s.key].junction;
  expect(st.roles?.[east], 'Endstand: Stopp am geteilten Ostarm').toBe('stop');
  expect(st.armCrossing, 'Endstand: Querung mit dem Nordarm weg').toBe(undefined);
  // schrittweise zurück
  for (let i = states.length - 2; i >= 0; i--) {
    await blur(app);
    await app.undo();
    expectSame(await netOf(app), states[i], `Strg+Z bis vor „${names[i][0]}“`);
    await healthy(app, `Rückgängig ${names[i][0]}: `);
  }
  expectSame((await settingsOf(app))[s.key], s.st, 'Ausgangseinstellungen');
  await expectStarLook(app, expect, s.key, { note: 'Ausgangslage: ' });
  for (let i = 1; i < states.length; i++) {
    await blur(app);
    await app.redo();
    expectSame(await netOf(app), states[i], `Strg+Y „${names[i - 1][0]}“`);
  }
  await app.reload();
  expectSame(await netOf(app), last, 'Neuladen: Endstand');
  const p = await parts(app, s.key);
  expect(p.signsByArm[east], 'Endstand: Stoppschild am Ostarm').toEqual(['stop']);
  expect(Object.keys(p.zebraByArm).length, 'Endstand: kein Zebrastreifen').toBe(0);
  await healthy(app, 'Endstand: ');
  app.record('Schritte', names);
});
