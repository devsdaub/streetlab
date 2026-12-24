// Rückgängig und Wiederholen: Tasten, Dock, Palette, jede Operation als Matrix S0 → S1 → S0 → S1,
// nicht Rückgängiges, Grenze 200, Auswahl, Simulation, Projektwechsel, Speichern, Zusammenfassen.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExpectError, ROOT, ll, test } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));
const near = (p, x, y, tol = 0.6) => !!p && Math.hypot(p[0] - x, p[1] - y) <= tol;
const hash = (v) => createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 10);
/** IDs nach erstem Auftreten nummerieren (der OSM-Worker vergibt sie ohne festen Zufall) */
const normIds = (v) => {
  const m = new Map();
  return JSON.stringify(v).replace(/"([a-z0-9]{5,8})"/g, (_, id) => (m.has(id) || m.set(id, `#${m.size}`), `"${m.get(id)}"`));
};

// ---------------------------------------------------------------- Szenen (Netz mit festen IDs)

const S = (id, type, width, dir = 1, extra = {}) => ({ id, type, width, dir, lineRight: 'auto', ...extra });
const wohn = (p) => [S(`${p}-gl`, 'sidewalk', 2.5), S(`${p}-pl`, 'parking', 2), S(`${p}-fl`, 'drive', 3, -1), S(`${p}-fr`, 'drive', 3, 1), S(`${p}-pr`, 'parking', 2), S(`${p}-gr`, 'sidewalk', 2.5)];
const haupt = (p) => [S(`${p}-gl`, 'sidewalk', 2.5), S(`${p}-f1`, 'drive', 3.25, -1), S(`${p}-f2`, 'drive', 3.25, -1), S(`${p}-f3`, 'drive', 3.25, 1), S(`${p}-f4`, 'drive', 3.25, 1), S(`${p}-gr`, 'sidewalk', 2.5)];
const allee = (p) => [S(`${p}-gl`, 'sidewalk', 3), S(`${p}-bl`, 'green', 2.5), S(`${p}-fl`, 'drive', 3.25, -1), S(`${p}-mi`, 'median', 3), S(`${p}-fr`, 'drive', 3.25, 1), S(`${p}-br`, 'green', 2.5), S(`${p}-gr`, 'sidewalk', 3)];

/** Projektdatei (Schema 3) aus Knoten {id: [x, y, mehr]} und Straßenzügen (Meter um die Mitte) */
function scene(nodes, corridors, extra = {}) {
  return {
    format: 'streetlab',
    schema: 3,
    name: 'E2E',
    view: { center: ll(0, 0), zoom: 17.6 },
    basemap: 'none',
    ...extra,
    net: {
      nodes: Object.fromEntries(Object.entries(nodes).map(([id, [x, y, more]]) => [id, { id, pos: ll(x, y), ...(more ?? {}) }])),
      corridors: Object.fromEntries(
        corridors.map((c) => [c.id, { smooth: false, ...c, shape: (c.shape ?? []).map(([x, y]) => ll(x, y)), cross: c.cross ?? [{ at: 0, profile: wohn(c.id) }] }]),
      ),
    },
  };
}

/** eine gerade Straße von (−60, 0) nach (60, 0) */
const ONE = () => scene({ w: [-60, 0], e: [60, 0] }, [{ id: 'a', name: 'Hauptweg', a: 'w', b: 'e' }]);
/** Straße mit zwei Stützpunkten, unsymmetrisch (Griffe überlagern sich nicht) */
const BEND = () => scene({ w: [-60, -10], e: [60, -10] }, [{ id: 'a', name: 'Bogen', a: 'w', b: 'e', shape: [[-30, 20], [10, 20]] }]);
/** Kreuzung in der Mitte: vier Straßenzüge */
const CROSS = (more) =>
  scene({ o: [0, 0, more], w: [-60, 0], e: [60, 0], s: [0, -50], n: [0, 50] }, [
    { id: 'cw', name: 'Ost-West', a: 'w', b: 'o' },
    { id: 'ce', name: 'Ost-West', a: 'o', b: 'e' },
    { id: 'cs', name: 'Nord-Süd', a: 's', b: 'o' },
    { id: 'cn', name: 'Nord-Süd', a: 'o', b: 'n' },
  ]);
/** Einmündung: durchgehende Straße mit Abzweig nach Norden */
const TEE = () =>
  scene({ o: [0, 0], w: [-60, 0], e: [60, 0], n: [0, 45] }, [
    { id: 'cw', name: 'Ost-West', a: 'w', b: 'o' },
    { id: 'ce', name: 'Ost-West', a: 'o', b: 'e' },
    { id: 'cn', name: 'Stich', a: 'o', b: 'n' },
  ]);
/** zwei Straßen mit freien Enden nebeneinander */
const TWO = () =>
  scene({ w1: [-70, -10], e1: [-10, -10], w2: [10, -10], e2: [70, -10] }, [
    { id: 'a', name: 'Links', a: 'w1', b: 'e1' },
    { id: 'b', name: 'Rechts', a: 'w2', b: 'e2' },
  ]);
/** Querschnittswechsel in der Mitte: Verziehung bei ev:a:1 */
const TRANS = () => scene({ w: [-80, 0], e: [80, 0] }, [{ id: 'a', name: 'Wechsel', a: 'w', b: 'e', cross: [{ at: 0, profile: wohn('a') }, { at: 0.5, profile: haupt('a2') }] }]);

// ---------------------------------------------------------------- Hilfen

const depth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const redoDepth = (app) => app.ev(() => window.__streetlab.store.redoStack.length);
const blur = (app) => app.ev(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
const net = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
const selected = (app) => app.ev(() => ({ id: window.__streetlab.editor.selectedId, node: window.__streetlab.editor.selectedNode, strip: window.__streetlab.editor.selectedStrip }));
const toXY = (p) => [((p[0] - 9.1706) * 111320 * Math.cos((48.7795 * Math.PI) / 180)), (p[1] - 48.7795) * 111320];

/** Sichtbares: gezeichnete Straßen und Knoten in der Karte, Zähler in der Statusleiste */
const visible = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    const layers = m.getStyle().layers.map((l) => l.id).filter((id) => /^surfaces-/.test(id) && id !== 'surfaces-active');
    const feats = m.queryRenderedFeatures({ layers });
    const uniq = (k) => [...new Set(feats.map((f) => f.properties?.[k]).filter(Boolean))].sort();
    const text = (k) => document.querySelector(`[data-status="${k}"]`)?.textContent;
    return { roads: uniq('roadId'), nodes: uniq('node'), status: [text('roads'), text('junctions')] };
  });
/** Sichtbares gleich (Zähler folgen ein Bild später) */
async function sameVisible(app, expected, note) {
  let last;
  for (let i = 0; i < 20; i++) {
    last = await visible(app);
    if (!firstDiff(last, expected)) return;
    await app.page.waitForTimeout(50);
  }
  same(last, expected, `${note} (sichtbar)`, true);
}

async function undoKey(app) {
  await blur(app);
  await app.page.keyboard.press('Control+z');
  await app.settled();
}
async function redoKey(app) {
  await blur(app);
  await app.page.keyboard.press('Control+y');
  await app.settled();
}

const short = (v) => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 140 ? s.slice(0, 140) + '…' : s;
};
/** erste Abweichung zweier Stände (Pfad), auch reine Reihenfolge-Unterschiede */
function firstDiff(a, b, path = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (!Array.isArray(a) && ka.join('|') !== kb.join('|') && ka.slice().sort().join('|') === kb.slice().sort().join('|')) {
      const inner = ka.map((k) => firstDiff(a[k], b[k], `${path}/${k}`)).find(Boolean);
      return inner ?? `${path || '/'}: gleiche Einträge, andere Reihenfolge (${short(ka)} statt ${short(kb)})`;
    }
    for (const k of new Set([...ka, ...kb])) {
      const d = firstDiff(a[k], b[k], `${path}/${k}`);
      if (d) return d;
    }
  }
  return `${path || '/'}: ${short(a)} statt ${short(b)}`;
}
/** Objekte mit sortierten Schlüsseln (Reihenfolge prüft ein eigener Test) */
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
function same(actual, expected, note, exact = false) {
  const d = exact ? firstDiff(actual, expected) : firstDiff(canon(actual), canon(expected));
  if (d) throw new ExpectError(`${note}: ${d}`);
}
const without = (doc, keys) => Object.fromEntries(Object.entries(doc).filter(([k]) => !keys.includes(k)));

/**
 * Kette von Operationen: S0 → S1 → … → Sn, je genau ein Rückgängig-Schritt. Danach zweimal alles
 * zurück (jeder Stand exakt) und wieder vor, zum Schluss zurück auf S0 und Neuladen.
 * opts.ignore: Felder, die Rückgängig absichtlich behält (replace: view, basemap, sim).
 */
async function chain({ app, expect }, label, ops, opts = {}) {
  const ign = opts.ignore ?? [];
  const cmp = (d) => without(d, ign);
  await blur(app);
  await app.settled();
  await app.expectHealthy(`${label} S0: `);
  const states = [await app.project()];
  const vis = [await visible(app)];
  const d0 = await depth(app);
  for (let i = 0; i < ops.length; i++) {
    const { run, check } = typeof ops[i] === 'function' ? { run: ops[i] } : ops[i];
    await run();
    await blur(app);
    await app.settled();
    const s = await app.project();
    expect(firstDiff(s, states[i]) !== null, `${label}: Schritt ${i + 1} ändert das Projekt`).toBeTruthy();
    expect(await depth(app), `${label}: Schritt ${i + 1} ist genau ein Rückgängig-Schritt`).toBe(d0 + i + 1);
    if (check) await check(s, states[i]);
    await app.expectHealthy(`${label} S${i + 1}: `);
    states.push(s);
    vis.push(await visible(app));
  }
  const n = ops.length;
  for (const pass of ['erstes', 'zweites']) {
    for (let i = n - 1; i >= 0; i--) {
      await undoKey(app);
      same(cmp(await app.project()), cmp(states[i]), `${label}: ${pass} Rückgängig auf S${i}`);
      await sameVisible(app, vis[i], `${label}: ${pass} Rückgängig auf S${i}`);
      await app.expectHealthy(`${label} Rückgängig S${i} (${pass}): `);
    }
    expect(await depth(app), `${label}: Stapel nach ${pass}m Zurück`).toBe(d0);
    for (let i = 1; i <= n; i++) {
      await redoKey(app);
      same(cmp(await app.project()), cmp(states[i]), `${label}: ${pass} Wiederholen auf S${i}`);
      await sameVisible(app, vis[i], `${label}: ${pass} Wiederholen auf S${i}`);
      await app.expectHealthy(`${label} Wiederholen S${i} (${pass}): `);
    }
    expect(await redoDepth(app), `${label}: nichts mehr zu wiederholen`).toBe(0);
  }
  for (let i = n - 1; i >= 0; i--) await undoKey(app);
  const back = await app.project();
  same(cmp(back), cmp(states[0]), `${label}: zurück auf S0`);
  await app.reload();
  same(await app.project(), back, `${label}: Neuladen nach Rückgängig zeigt S0`);
  if (!ign.length) await sameVisible(app, vis[0], `${label}: Neuladen nach Rückgängig`);
  expect(await app.saveState(), `${label}: gespeichert`).toBe('saved');
  expect(await depth(app), `${label}: nach Neuladen kein Rückgängig`).toBe(0);
  await app.expectHealthy(`${label} nach Neuladen: `);
  const fp = opts.normalizeIds ? (v) => hash(normIds(v)) : hash;
  app.record(label, { states: states.map(fp), visible: vis.map(fp) });
  return states;
}
const matrix = (t, label, run, check, opts) => chain(t, label, [{ run, check }], opts);

/** Straße unter (x, y) wählen (vorher Auswahl aufheben) */
async function selectAt(app, x, y) {
  await app.key('Escape');
  await app.click(x, y);
  await app.settled();
  return expect_(await app.ev(() => window.__streetlab.editor.selectedId), `Straße bei (${x}, ${y}) gewählt`);
}
/** Knoten unter (x, y) wählen */
async function selectNodeAt(app, x, y) {
  await app.key('Escape');
  await app.click(x, y);
  await app.settled();
  return expect_(await app.ev(() => window.__streetlab.editor.selectedNode), `Knoten bei (${x}, ${y}) gewählt`);
}
function expect_(v, what) {
  if (!v) throw new ExpectError(`${what}: nichts gewählt`);
  return v;
}

/** Zug mit gedrückter Taste (z. B. Alt) */
async function dragWith(app, mod, a, b, steps = 12) {
  const p = await app.px(...a);
  const q = await app.px(...b);
  await app.page.mouse.move(p.x, p.y, { steps: 4 });
  await app.page.keyboard.down(mod);
  await app.page.mouse.down();
  await app.page.mouse.move(q.x, q.y, { steps });
  await app.page.mouse.up();
  await app.page.keyboard.up(mod);
  await app.settled();
}
/** Rechtsklick auf Meter-Punkt */
async function rightClick(app, x, y) {
  await app.click(x, y, { button: 'right' });
  await app.settled();
}
/** Punkte einer Kartenquelle (Griffe, Spurenden) in Metern */
const sourcePoints = (app, id) =>
  app.ev((id) => (window.__streetlab.map.getSource(id)?._data?.features ?? []).filter((f) => f.geometry.type === 'Point').map((f) => ({ ...f.properties, ll: f.geometry.coordinates })), id).then((fs) => fs.map((f) => ({ ...f, xy: toXY(f.ll) })));

/** Streifen im Inspektor aufklappen */
async function openStrip(app, id) {
  if ((await selected(app)).strip !== id) await app.page.click(`#panel .xs-hit button[data-strip="${id}"]`);
  await app.settled();
  await app.page.waitForSelector('#panel .strips li.open .strip-details');
}
const panelField = (app, label) => app.page.locator('#panel .field', { has: app.page.locator(`label:text-is("${label}")`) });
const panelToggle = (app, label) => app.page.locator('#panel label.toggle', { hasText: label });
/** Schieberegler setzen (input + change) */
const setRange = (loc, v) =>
  loc.evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);
/** Befehl über die Palette ausführen */
async function palette(app, query, command) {
  await blur(app);
  await app.page.keyboard.press('Control+k');
  await app.page.waitForSelector('[data-dialog="palette"]:not([hidden]) .pal-input');
  await app.page.fill('.pal-input', query);
  await app.page.click(`[data-command="${command}"]`);
  await app.settled();
}
/** Bereich um die Mitte mit dem Lasso umfahren (Radius in m) */
async function lasso(app, r) {
  const pts = [];
  for (let k = 0; k <= 36; k++) {
    const a = (k / 36) * 2 * Math.PI;
    pts.push(await app.px(r * 1.3 * Math.cos(a), r * Math.sin(a)));
  }
  await app.page.mouse.move(pts[0].x, pts[0].y);
  await app.page.mouse.down();
  for (const q of pts.slice(1)) await app.page.mouse.move(q.x, q.y, { steps: 2 });
  await app.page.mouse.up();
}
/** Bestand im Lasso übernehmen, wartet bis fertig */
async function importOsm(app, r = 45) {
  await app.tool('import');
  await lasso(app, r);
  await app.page.click('[data-action="osm-run"]');
  await app.page.waitForSelector('[data-dialog="osm-done"]', { timeout: 60000 });
  await app.settled();
}
/** zählt Store-Meldungen während fn (Zusammenfassen prüfen) */
async function countEdits(app, fn) {
  await app.ev(() => {
    window.__e2eEdits = 0;
    window.__e2eOff?.();
    window.__e2eOff = window.__streetlab.store.on(() => window.__e2eEdits++);
  });
  await fn();
  return app.ev(() => (window.__e2eOff(), window.__e2eEdits));
}
const armsOf = (n) => n.arms;

// ================================================================ Tasten, Knöpfe, Palette

test('Strg+Z, Strg+Shift+Z und Strg+Y', { project: ONE() }, async ({ app, page, expect }) => {
  const s0 = await app.project();
  await selectAt(app, -30, 0);
  await page.click('[data-action="reverse"]');
  await app.settled();
  const s1 = await app.project();
  expect(firstDiff(s1, s0) !== null, 'Richtung gedreht').toBeTruthy();
  await blur(app);
  await page.keyboard.press('Control+z');
  await app.settled();
  same(await app.project(), s0, 'Strg+Z');
  await page.keyboard.press('Control+Shift+z');
  await app.settled();
  same(await app.project(), s1, 'Strg+Shift+Z wiederholt');
  await page.keyboard.press('Control+Shift+Z');
  await app.settled();
  same(await app.project(), s1, 'Strg+Shift+Z ohne Wiederholbares ändert nichts');
  await page.keyboard.press('Control+z');
  await app.settled();
  same(await app.project(), s0, 'Strg+Z erneut');
  await page.keyboard.press('Control+y');
  await app.settled();
  same(await app.project(), s1, 'Strg+Y wiederholt');
  await app.expectHealthy();
});

test('Dock-Knöpfe Rückgängig und Wiederholen', { project: ONE() }, async ({ app, page, expect }) => {
  const s0 = await app.project();
  await app.draw([[0, -45], [0, 45]], { via: 'click' });
  const s1 = await app.project();
  expect((await app.counts()).corridors, 'Kreuzung gezeichnet').toBe(4);
  await page.click('[data-action="undo"]');
  await app.settled();
  same(await app.project(), s0, 'Dock Rückgängig');
  expect(await page.getAttribute('[data-action="undo"]', 'aria-label'), 'Beschriftung').toBe('Rückgängig (Strg+Z)');
  await page.click('[data-action="redo"]');
  await app.settled();
  same(await app.project(), s1, 'Dock Wiederholen');
  expect(await page.getAttribute('[data-action="redo"]', 'aria-label'), 'Beschriftung').toBe('Wiederholen (Strg+Y)');
  await app.expectHealthy();
});

test('Palette: Rückgängig und Wiederholen', { project: ONE() }, async ({ app, page, expect }) => {
  const s0 = await app.project();
  await app.draw([[0, -45], [0, 45]]);
  const s1 = await app.project();
  await palette(app, 'Rückgängig', 'undo');
  expect(await page.isVisible('[data-dialog="palette"] .pal'), 'Palette geschlossen').toBe(false);
  same(await app.project(), s0, 'Palette Rückgängig');
  await palette(app, 'Wiederholen', 'redo');
  same(await app.project(), s1, 'Palette Wiederholen');
  // Enter auf dem ersten Treffer
  await page.keyboard.press('Control+k');
  await page.fill('.pal-input', 'Rückgängig');
  await page.keyboard.press('Enter');
  await app.settled();
  same(await app.project(), s0, 'Palette per Enter');
  await app.expectHealthy();
});

test('Fokus in Eingabefeld oder Auswahlliste: Strg+Z/Y wirken nicht auf das Projekt', { project: ONE() }, async ({ app, page, expect }) => {
  await selectAt(app, -30, 0);
  await page.click('[data-action="reverse"]');
  await app.settled();
  const s1 = await app.project();
  const d = await depth(app);
  // Name-Feld
  await page.focus('#panel .title-input');
  for (const k of ['Control+z', 'Control+Shift+z', 'Control+y']) {
    await page.keyboard.press(k);
    await app.settled();
    same(await app.project(), s1, `${k} im Eingabefeld`);
  }
  expect(await page.inputValue('#panel .title-input'), 'Name unverändert').toBe('Hauptweg');
  // Auswahlliste (Tempo)
  await page.focus('#panel select[data-action="speed"]');
  for (const k of ['Control+z', 'Control+y']) {
    await page.keyboard.press(k);
    await app.settled();
    same(await app.project(), s1, `${k} in der Auswahlliste`);
  }
  // Schrift-Feld eines Streifens
  await openStrip(app, 'a-fr');
  await page.focus('#panel input[data-action="strip-text"]');
  await page.keyboard.press('Control+z');
  await app.settled();
  same(await app.project(), s1, 'Strg+Z im Schrift-Feld');
  expect(await depth(app), 'Stapel unverändert').toBe(d);
  // ohne Fokus wirkt es wieder
  await undoKey(app);
  expect(firstDiff(await app.project(), s1) !== null, 'ohne Fokus: Rückgängig wirkt').toBeTruthy();
  await app.expectHealthy();
});

// ================================================================ Matrix: Zeichnen und Ziehen

test('Matrix: Zeichnen gerade', async (t) => {
  await matrix(t, 'gerade', () => t.app.draw([[-60, 0], [60, 0]]), async () => {
    t.expect(await t.app.counts(), 'eine Straße').toEqual({ corridors: 1, nodes: 2, roads: 1 });
    const [r] = await t.app.corridors();
    t.expect(near(r.points[0], -60, 0) && near(r.points.at(-1), 60, 0), `Endpunkte ${short(r.points)}`).toBeTruthy();
  });
});

test('Matrix: Zeichnen mit Stützpunkten', async (t) => {
  await matrix(t, 'Stützpunkte', () => t.app.draw([[-60, -20], [-10, 25], [60, -15]]), async () => {
    const n = await net(t.app);
    const [c] = Object.values(n.corridors);
    t.expect(Object.keys(n.corridors).length, 'eine Straße').toBe(1);
    t.expect(c.shape.length, 'ein Stützpunkt').toBe(1);
    t.expect(near(toXY(c.shape[0]), -10, 25, 2), `Stützpunkt ${short(toXY(c.shape[0]))}`).toBeTruthy();
  });
});

test('Matrix: Kreuzen', { project: ONE() }, async (t) => {
  await matrix(t, 'Kreuzen', () => t.app.draw([[0, -45], [0, 45]]), async () => {
    const nodes = await t.app.nodes();
    const cross = nodes.filter((n) => armsOf(n) === 4);
    t.expect(cross.length, 'ein Knoten mit vier Armen').toBe(1);
    t.expect(near(t.app.xy(cross[0].pos), 0, 0), 'Kreuzung in der Mitte').toBeTruthy();
    t.expect((await t.app.counts()).corridors, 'vier Straßenzüge').toBe(4);
  });
});

test('Matrix: T-Anschluss', { project: ONE() }, async (t) => {
  await matrix(t, 'T-Anschluss', () => t.app.draw([[5, 45], [5, 0]]), async () => {
    const nodes = await t.app.nodes();
    const tee = nodes.filter((n) => armsOf(n) === 3);
    t.expect(tee.length, 'ein Knoten mit drei Armen').toBe(1);
    t.expect(near(t.app.xy(tee[0].pos), 5, 0, 1), `Anschluss auf der Straße ${short(t.app.xy(tee[0].pos))}`).toBeTruthy();
    t.expect((await t.app.counts()).corridors, 'drei Straßenzüge').toBe(3);
  });
});

test('Matrix: Kurve, jeder Bogen ein Schritt', { project: scene({ w: [-100, -40], e: [-30, -40] }, [{ id: 'a', name: 'Zufahrt', a: 'w', b: 'e' }]) }, async (t) => {
  const { app, expect } = t;
  await app.tool('curve');
  await app.click(-30, -40);
  await chain(t, 'Kurve', [
    {
      run: () => app.click(20, 0),
      check: async () => {
        expect((await app.counts()).corridors, 'erster Bogen').toBe(2);
        expect(await app.mode(), 'Kurve bleibt aktiv').toBe('curve');
      },
    },
    {
      run: () => app.click(40, 45),
      check: async () => expect((await app.counts()).corridors, 'zweiter Bogen').toBe(3),
    },
  ]);
});

test('Matrix: Endpunkt ziehen', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(t, 'Endpunkt', () => t.app.drag([60, 0], [55, 30]), async () => {
    const [r] = await t.app.corridors();
    t.expect(near(r.points.at(-1), 55, 30, 1), `Ende ${short(r.points.at(-1))}`).toBeTruthy();
    t.expect(near(r.points[0], -60, 0), 'Anfang bleibt').toBeTruthy();
  });
});

test('Matrix: Knoten verschmelzen', { project: TWO() }, async (t) => {
  await selectAt(t.app, 45, -10);
  await matrix(t, 'Verschmelzen', () => t.app.drag([10, -10], [-10, -10]), async () => {
    const n = await net(t.app);
    t.expect(Object.keys(n.nodes).length, 'ein Knoten weniger').toBe(3);
    t.expect(n.corridors.b.a, 'Straße b hängt am Ende von a').toBe(n.corridors.a.b);
  });
});

test('Knoten verschmelzen: Rückgängig und Wiederholen (Meldung beim Ziehen ausgeblendet)', { project: TWO() }, async (t) => {
  // gleicher Ablauf wie oben; die Invarianten-Meldung während des Ziehens prüft der vorige Test
  t.app.allowConsole(/Netz-Invarianten verletzt: \[Knoten w2 und e1 liegen übereinander\]/);
  await selectAt(t.app, 45, -10);
  await matrix(t, 'Verschmelzen ohne Meldung', () => t.app.drag([10, -10], [-10, -10]), async () => {
    const n = await net(t.app);
    t.expect(Object.keys(n.nodes).length, 'ein Knoten weniger').toBe(3);
    t.expect(n.corridors.b.a, 'Straße b hängt am Ende von a').toBe(n.corridors.a.b);
  });
});

test('Matrix: Alt-Lösen eines Endes', { project: TEE() }, async (t) => {
  await selectAt(t.app, 0, 30);
  await matrix(t, 'Alt-Lösen', () => dragWith(t.app, 'Alt', [0, 0], [12, 18]), async () => {
    const n = await net(t.app);
    t.expect(n.corridors.cn.a !== 'o', 'Stich hat eigenen Knoten').toBeTruthy();
    t.expect(near(toXY(n.nodes[n.corridors.cn.a].pos), 12, 18, 1.5), `neues Ende ${short(toXY(n.nodes[n.corridors.cn.a].pos))}`).toBeTruthy();
    t.expect(near(toXY(n.nodes.o.pos), 0, 0, 0.01), 'Kreuzungsknoten bleibt').toBeTruthy();
    t.expect(n.corridors.cw.b === 'o' && n.corridors.ce.a === 'o', 'Ost-West bleibt verbunden').toBeTruthy();
  });
});

test('Matrix: Stützpunkt ziehen', { project: BEND() }, async (t) => {
  await selectAt(t.app, -50, 0);
  await matrix(t, 'Stützpunkt ziehen', () => t.app.drag([10, 20], [20, 40]), async () => {
    const c = (await net(t.app)).corridors.a;
    t.expect(c.shape.length, 'zwei Stützpunkte').toBe(2);
    t.expect(near(toXY(c.shape[1]), 20, 40, 1), `Stützpunkt ${short(toXY(c.shape[1]))}`).toBeTruthy();
  });
});

test('Matrix: Stützpunkt einfügen', { project: BEND() }, async (t) => {
  await selectAt(t.app, -50, 0);
  await matrix(t, 'Stützpunkt einfügen', () => t.app.drag([35, 5], [45, -25]), async () => {
    const c = (await net(t.app)).corridors.a;
    t.expect(c.shape.length, 'drei Stützpunkte').toBe(3);
    t.expect(near(toXY(c.shape[2]), 45, -25, 1), `neuer Stützpunkt ${short(toXY(c.shape[2]))}`).toBeTruthy();
  });
});

test('Matrix: Stützpunkt entfernen (Rechtsklick)', { project: BEND() }, async (t) => {
  await selectAt(t.app, -50, 0);
  await matrix(t, 'Stützpunkt entfernen', () => rightClick(t.app, 10, 20), async () => {
    const c = (await net(t.app)).corridors.a;
    t.expect(c.shape.length, 'ein Stützpunkt').toBe(1);
    t.expect(near(toXY(c.shape[0]), -30, 20), 'der andere bleibt').toBeTruthy();
  });
});

test('Matrix: freies Ende kürzen (Rechtsklick)', { project: BEND() }, async (t) => {
  await selectAt(t.app, -50, 0);
  await matrix(t, 'Ende kürzen', () => rightClick(t.app, 60, -10), async () => {
    const n = await net(t.app);
    t.expect(n.corridors.a.shape.length, 'ein Stützpunkt').toBe(1);
    t.expect(near(toXY(n.nodes.e.pos), 10, 20), `Ende auf dem Stützpunkt ${short(toXY(n.nodes.e.pos))}`).toBeTruthy();
  });
});

test('Stützpunkt einfügen am Mittelgriff einer geraden Straße: ein Schritt, Breiten bleiben', { project: ONE() }, async ({ app, expect }) => {
  await selectAt(app, -30, 0);
  const mids = await sourcePoints(app, 'edit-midpoints');
  expect(mids.length === 1 && near(mids[0].xy, 0, 0, 0.1), `Mittelgriff in der Mitte ${short(mids.map((m) => m.xy))}`).toBeTruthy();
  const d = await depth(app);
  await app.drag([0, 0], [10, -25]);
  const c = (await net(app)).corridors.a;
  expect(c.cross[0].profile.map((s) => s.width), 'Breiten unverändert').toEqual([2.5, 2, 3, 3, 2, 2.5]);
  expect(c.shape.length, 'ein neuer Stützpunkt').toBe(1);
  expect(near(toXY(c.shape[0]), 10, -25, 1), `Stützpunkt folgt der Maus ${short(toXY(c.shape[0]))}`).toBeTruthy();
  expect(await depth(app), 'ein Schritt').toBe(d + 1);
  const s = await app.project();
  await app.move(30, 30);
  await app.settled();
  same(await app.project(), s, 'Mausbewegung nach dem Loslassen ändert nichts');
  await undoKey(app);
  expect((await net(app)).corridors.a.shape.length, 'Rückgängig entfernt den Punkt').toBe(0);
  await app.expectHealthy();
});

test('Matrix: Straße verschieben', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(t, 'Verschieben', () => t.app.drag([-40, 0], [-40, 20]), async () => {
    const n = await net(t.app);
    t.expect(near(toXY(n.nodes.w.pos), -60, 20, 1) && near(toXY(n.nodes.e.pos), 60, 20, 1), `Enden ${short([toXY(n.nodes.w.pos), toXY(n.nodes.e.pos)])}`).toBeTruthy();
  });
});

test('Matrix: Alt-Verschieben löst angeschlossene Enden', { project: TEE() }, async (t) => {
  await selectAt(t.app, 0, 30);
  await matrix(t, 'Alt-Verschieben', () => dragWith(t.app, 'Alt', [0, 32], [15, 32]), async () => {
    const n = await net(t.app);
    const c = n.corridors.cn;
    t.expect(c.a !== 'o', 'Stich vom Knoten gelöst').toBeTruthy();
    t.expect(near(toXY(n.nodes[c.b].pos), 15, 45, 1), `freies Ende mitbewegt ${short(toXY(n.nodes[c.b].pos))}`).toBeTruthy();
    t.expect(near(toXY(n.nodes.o.pos), 0, 0, 0.01), 'Ost-West bleibt').toBeTruthy();
  });
});

test('Matrix: Breiten-Griff', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  const handles = await sourcePoints(t.app, 'width-handles');
  t.expect(handles.length, 'sieben Griffe für sechs Streifen').toBe(7);
  const outer = handles.find((h) => h.k === -1);
  await matrix(t, 'Breiten-Griff', () => t.app.drag(outer.xy, [outer.xy[0], outer.xy[1] + 3 * Math.sign(outer.xy[1])]), async () => {
    const p = (await net(t.app)).corridors.a.cross[0].profile;
    t.expect(p[0].width, 'Gehweg etwa 3 m breiter').toBeCloseTo(5.5, 0.3);
    t.expect(p.slice(1).map((s) => s.width), 'übrige Breiten').toEqual([2, 3, 3, 2, 2.5]);
  });
});

// ================================================================ Matrix: Abschnitte, Löschen, Inspektor

test('Matrix: Teilen', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(
    t,
    'Teilen',
    async () => {
      await t.app.key('s');
      t.expect(await t.app.mode(), 'Teilen aktiv').toBe('split');
      await t.app.click(20, 0);
      await t.app.settled();
    },
    async () => {
      const c = (await net(t.app)).corridors.a;
      t.expect(c.cross.length, 'zwei Abschnitte').toBe(2);
      t.expect(c.cross[1].at, 'Grenze bei 80 m').toBeCloseTo(80 / 120, 0.01);
      t.expect(await t.app.mode(), 'danach Auswählen').toBe('select');
    },
  );
});

test('Matrix: Abschnitt entfernen', { project: TRANS() }, async (t) => {
  await selectAt(t.app, 45, 0);
  t.expect(await t.app.ev(() => window.__streetlab.editor.selectedSection), 'zweiter Abschnitt gewählt').toBe(1);
  await matrix(t, 'Abschnitt entfernen', () => t.page.click('#panel button[title="Abschnitt entfernen"]'), async () => {
    const c = (await net(t.app)).corridors.a;
    t.expect(c.cross.length, 'ein Abschnitt').toBe(1);
    t.expect(c.cross[0].profile[0].id, 'erster Querschnitt bleibt').toBe('a-gl');
  });
});

test('Matrix: Abschnitt ziehen mit Querschnitt', { project: ONE() }, async (t) => {
  const { app, page } = t;
  await app.tool('section');
  await page.click('[data-action="draw-preset"]');
  await page.click('[data-dialog="presets"] .picker-tabs button:text-is("Alle")');
  await page.click('[data-dialog="presets"] [data-preset="1"]');
  await app.settled();
  await matrix(t, 'Abschnitt Querschnitt', () => app.drag([-40, 0], [20, 0], { steps: 16 }), async () => {
    const c = (await net(app)).corridors.a;
    t.expect(c.cross.length, 'drei Querschnitte').toBe(3);
    t.expect(c.cross[1].profile.filter((s) => s.type === 'drive').length, 'Mitte: Hauptstraße 2+2').toBe(4);
    t.expect(c.cross[1].at, 'Beginn bei −40 m').toBeCloseTo(20 / 120, 0.02);
    t.expect(c.cross[2].at, 'Ende bei 20 m').toBeCloseTo(80 / 120, 0.02);
  });
});

test('Matrix: Abschnitt ziehen mit Brücke löst die Kreuzung auf', { project: CROSS() }, async (t) => {
  const { app, page } = t;
  await app.tool('section');
  await page.selectOption('select[data-action="brush-target"]', 'bridge');
  await app.settled();
  await matrix(t, 'Abschnitt Brücke', () => app.drag([50, 0], [2, 0], { steps: 16 }), async () => {
    const n = await net(app);
    const nodes = await app.nodes();
    t.expect(nodes.filter((x) => x.arms >= 3).length, 'keine Kreuzung mehr').toBe(0);
    t.expect(Object.keys(n.corridors).length, 'zwei durchgehende Straßen').toBe(2);
    const bridged = Object.values(n.corridors).filter((c) => c.structures?.some((s) => s.kind === 'bridge'));
    t.expect(bridged.length, 'eine Straße mit Brücke').toBe(1);
    t.expect(bridged[0].name, 'Brücke auf Ost-West').toBe('Ost-West');
  });
});

test('Matrix: Löschen fügt Reststücke zusammen', { project: TEE() }, async (t) => {
  await selectAt(t.app, 0, 30);
  await matrix(t, 'Löschen', () => t.app.key('Delete'), async () => {
    const n = await net(t.app);
    t.expect(Object.keys(n.corridors), 'Ost-West wieder ein Straßenzug').toEqual(['cw']);
    t.expect(Object.keys(n.nodes).sort(), 'Knoten').toEqual(['e', 'w']);
    t.expect((await selected(t.app)).id, 'Auswahl aufgehoben').toBe(null);
  });
});

test('Matrix: Knoten lösen', { project: CROSS() }, async (t) => {
  await selectNodeAt(t.app, 0, 0);
  await matrix(t, 'Knoten lösen', () => t.page.click('#panel [data-action="detach"]'), async () => {
    const nodes = await t.app.nodes();
    t.expect(nodes.length, 'drei neue Enden').toBe(8);
    t.expect(nodes.every((x) => x.arms === 1), 'alle Enden frei').toBeTruthy();
  });
});

test('Matrix: Name tippen ist ein Schritt', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(
    t,
    'Name',
    async () => {
      await t.page.click('#panel .title-input', { clickCount: 3 });
      await t.page.keyboard.type('Neue Gasse');
    },
    async () => {
      t.expect((await net(t.app)).corridors.a.name, 'Name').toBe('Neue Gasse');
      t.expect(await t.page.inputValue('#panel .title-input'), 'Inspektor zeigt Namen').toBe('Neue Gasse');
    },
  );
});

test('Matrix: Richtung drehen', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(t, 'Richtung', () => t.page.click('#panel [data-action="reverse"]'), async () => {
    const p = (await net(t.app)).corridors.a.cross[0].profile;
    t.expect(p.map((s) => s.type), 'gespiegelt').toEqual(['sidewalk', 'parking', 'drive', 'drive', 'parking', 'sidewalk']);
    t.expect(p.filter((s) => s.type === 'drive').map((s) => s.dir), 'Fahrtrichtungen umgekehrt').toEqual([-1, 1]);
    t.expect(p[0].id !== 'a-gl', 'Reihenfolge umgekehrt').toBeTruthy();
  });
});

test('Matrix: Vorlage anwenden', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(
    t,
    'Vorlage',
    async () => {
      await t.page.click('#panel [data-action="preset"]');
      await t.page.click('[data-dialog="presets"] [data-preset="3"]');
    },
    async () => {
      const p = (await net(t.app)).corridors.a.cross[0].profile;
      t.expect(p.map((s) => s.type), 'Allee mit Mittelinsel').toEqual(['sidewalk', 'green', 'drive', 'median', 'drive', 'green', 'sidewalk']);
      t.expect(await t.page.isVisible('[data-dialog="presets"]'), 'Galerie geschlossen').toBe(false);
    },
  );
});

// ================================================================ Matrix: Streifen

const stripCase = (name, id, run, check, project = ONE) =>
  test(`Matrix: Streifen ${name}`, { project: project() }, async (t) => {
    await selectAt(t.app, -30, 0);
    await openStrip(t.app, id);
    await matrix(t, `Streifen ${name}`, () => run(t), async () => check(t, (await net(t.app)).corridors.a.cross[0].profile));
  });

stripCase('Typ', 'a-fr', ({ page }) => page.selectOption('#panel select[data-action="strip-type"]', 'bus'), ({ expect }, p) => {
  expect(p[3].type, 'Busstreifen').toBe('bus');
  expect(p[3].width, 'Breite des Typs').toBe(3.5);
});
stripCase('Breite', 'a-fr', ({ page }) => page.click('#panel [data-action="strip-width"] button[title="größer"]'), ({ expect }, p) => expect(p[3].width, 'breiter').toBe(3.25));
stripCase('Richtung', 'a-fr', ({ page }) => page.click('#panel [data-action="strip-dir"] button[data-value="-1"]'), ({ expect }, p) => expect(p[3].dir, 'rückwärts').toBe(-1));
stripCase('Pfeile', 'a-fr', (t) => panelField(t.app, 'Pfeile').locator('select').selectOption('left'), ({ expect }, p) => expect(p[3].turn, 'Linkspfeil').toBe('left'));
stripCase('Parken', 'a-pl', ({ page }) => page.click('#panel [data-action="park-angle"] button[data-value="90"]'), ({ expect }, p) => {
  expect(p[1].parkAngle, 'senkrecht').toBe(90);
  expect(p[1].width, 'Breite').toBe(5);
});
stripCase(
  'Schrift',
  'a-fr',
  async ({ page, app }) => {
    await page.fill('#panel input[data-action="strip-text"]', 'taxi');
    await blur(app);
  },
  ({ expect }, p) => expect(p[3].text, 'Schrift').toBe('TAXI'),
);
stripCase(
  'Bepflanzung',
  'a-bl',
  (t) => panelField(t.app, 'Bepflanzung').locator('select').selectOption('flowers'),
  ({ expect }, p) => expect(p[1].planting, 'Blumen').toBe('flowers'),
  () => scene({ w: [-60, 0], e: [60, 0] }, [{ id: 'a', name: 'Allee', a: 'w', b: 'e', cross: [{ at: 0, profile: allee('a') }] }]),
);
stripCase('Linie', 'a-fl', (t) => panelField(t.app, 'Markierung rechts').locator('select').selectOption('solid'), ({ expect }, p) => expect(p[2].lineRight, 'durchgezogen').toBe('solid'));
stripCase('verschieben', 'a-gl', ({ page }) => page.click('#panel .strip-details button[title="Nach rechts verschieben"]'), ({ expect }, p) =>
  expect(p.map((s) => s.id).slice(0, 2), 'Gehweg nach rechts').toEqual(['a-pl', 'a-gl']),
);
stripCase('einfügen', 'a-fr', ({ page }) => page.click('#panel .strip-details button[title="Neuen Streifen rechts einfügen"]'), ({ expect }, p) => {
  expect(p.length, 'sieben Streifen').toBe(7);
  expect([p[4].type, p[4].dir, p[4].width], 'Kopie rechts daneben').toEqual(['drive', 1, 3]);
});
stripCase('entfernen', 'a-pr', ({ page }) => page.click('#panel [data-action="strip-delete"]'), ({ expect }, p) => {
  expect(p.map((s) => s.id), 'Parkstreifen rechts weg').toEqual(['a-gl', 'a-pl', 'a-fl', 'a-fr', 'a-gr']);
});
stripCase('hinzufügen', 'a-fr', ({ page }) => page.selectOption('#panel select[data-action="add-strip"]', 'bike'), ({ expect }, p) => {
  expect(p.length, 'sieben Streifen').toBe(7);
  expect(p.filter((s) => s.type === 'bike').length, 'ein Radweg').toBe(1);
});

test('Matrix: Kurven glätten', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(t, 'Glätten', () => panelToggle(t.app, 'Kurven glätten').click(), async () => t.expect((await net(t.app)).corridors.a.smooth, 'geglättet').toBe(true));
});

test('Matrix: Tempo', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(t, 'Tempo', () => t.page.selectOption('#panel select[data-action="speed"]', '30'), async () => t.expect((await net(t.app)).corridors.a.speed, '30 km/h').toBe(30));
});

test('Matrix: Bauwerk', { project: ONE() }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(t, 'Bauwerk', () => t.page.click('#panel [data-action="structure"] button[data-value="bridge"]'), async () => {
    const st = (await net(t.app)).corridors.a.structures;
    t.expect(st?.length, 'ein Bauwerk').toBe(1);
    t.expect([st[0].kind, st[0].layer, st[0].from, st[0].to], 'Brücke über die ganze Straße').toEqual(['bridge', 1, 0, 1]);
  });
});

test('Matrix: Ebene', { project: scene({ w: [-60, 0], e: [60, 0] }, [{ id: 'a', name: 'Hochstraße', a: 'w', b: 'e', structures: [{ from: 0, to: 1, kind: 'bridge', layer: 1 }] }]) }, async (t) => {
  await selectAt(t.app, -30, 0);
  await matrix(t, 'Ebene', () => t.page.click('#panel [data-action="structure-layer"] button[data-value="2"]'), async () => {
    const st = (await net(t.app)).corridors.a.structures;
    t.expect([st[0].kind, st[0].layer], 'Brücke Ebene 2').toEqual(['bridge', 2]);
  });
});

// ================================================================ Matrix: Kreuzungen

const nodeCase = (name, run, check, opts = {}) =>
  test(`Matrix: Kreuzung ${name}`, { project: (opts.project ?? CROSS)() }, async (t) => {
    await selectNodeAt(t.app, 0, 0);
    if (opts.setup) await opts.setup(t);
    await matrix(t, `Kreuzung ${name}`, () => run(t), async () => check(t, (await net(t.app)).nodes.o.junction));
  });

nodeCase('Bauform', ({ page }) => page.click('#panel [data-action="kind"] button[data-value="roundabout"]'), ({ expect }, j) => expect(j?.kind, 'Kreisverkehr').toBe('roundabout'));
nodeCase('Radien', (t) => setRange(panelField(t.app, 'Eckradius').locator('input[type=range]'), 12), ({ expect }, j) => expect(j?.radius, 'Eckradius').toBe(12));
nodeCase('Regelung', ({ page }) => page.selectOption('#panel select[data-action="control"]', 'signals'), ({ expect }, j) => expect([j?.control, j?.stopLines], 'Ampel').toEqual(['signals', true]));
nodeCase(
  'Rollen',
  ({ page }) => page.locator('#panel .arm select[data-action="role"]').first().selectOption('stop'),
  ({ expect }, j) => expect(Object.values(j?.roles ?? {}), 'eine Rolle').toEqual(['stop']),
  { setup: async ({ page, app }) => (await page.selectOption('#panel select[data-action="control"]', 'priority'), await app.settled()) },
);
test('Matrix: Kreuzung Querungen', { project: CROSS() }, async (t) => {
  const { app, page, expect } = t;
  await selectNodeAt(app, 0, 0);
  await chain(t, 'Querungen', [
    { run: () => page.selectOption('#panel select[data-action="crossing"]', 'zebra'), check: async () => expect((await net(app)).nodes.o.junction?.crossing, 'Zebrastreifen').toBe('zebra') },
    {
      run: () => page.locator('#panel .arm select[data-action="arm-crossing"]').first().selectOption('none'),
      check: async () => expect(Object.values((await net(app)).nodes.o.junction?.armCrossing ?? {}), 'eine Zufahrt ohne').toEqual(['none']),
    },
  ]);
});
nodeCase('Radfurt', (t) => panelToggle(t.app, 'Radfurt über die Kreuzung').click(), ({ expect }, j) => expect(j?.bikeCrossing, 'Radfurt aus (Standard an)').toBe(false));
nodeCase('Leitlinien', (t) => panelToggle(t.app, 'Abbiegeleitlinien zeichnen').click(), ({ expect }, j) => expect(j?.guides, 'Leitlinien').toBe(true));

/** Spurverbindungs-Modus an, erste Zufahrt mit einer Ausfahrt umschalten */
async function toggleLaneLink(app, page) {
  if (!(await app.ev(() => window.__streetlab.editor.laneEdit))) await page.click('#panel [data-action="lane-edit"]');
  await app.settled();
  const ends = await sourcePoints(app, 'lane-ends');
  const lane = ends.find((e) => e.kind === 'in' && !e.bike);
  const out = ends.filter((e) => e.kind === 'out' && !e.bike).sort((a, b) => Math.hypot(b.xy[0] - lane.xy[0], b.xy[1] - lane.xy[1]) - Math.hypot(a.xy[0] - lane.xy[0], a.xy[1] - lane.xy[1]))[0];
  if (!lane || !out) throw new ExpectError(`keine Spurenden (${ends.length})`);
  await app.click(...lane.xy);
  await app.settled();
  await app.click(...out.xy);
  await app.settled();
  return { lane: lane.id, out: out.id };
}
test('Matrix: Kreuzung Spurverbindung umschalten', { project: CROSS() }, async (t) => {
  const { app, page, expect } = t;
  await selectNodeAt(app, 0, 0);
  // Spurenden liegen bei Zoom 17,6 nur 11 px auseinander: näher heran
  await app.jump(0, 0, 19);
  let picked;
  await matrix(t, 'Spurverbindung', async () => (picked = await toggleLaneLink(app, page)), async () => {
    const conns = (await net(app)).nodes.o.junction?.connections ?? {};
    expect(Object.keys(conns), 'Verbindungen der gewählten Zufahrt festgelegt').toEqual([picked.lane]);
  });
});
nodeCase('Zurücksetzen', ({ page }) => page.click('#panel button:text-is("Zurücksetzen")'), ({ expect }, j) => expect(j?.connections, 'keine festgelegten Verbindungen').toBe(undefined), {
  setup: async ({ app, page }) => {
    await app.jump(0, 0, 19);
    await toggleLaneLink(app, page);
    await page.click('#panel [data-action="lane-edit"]');
    await app.settled();
  },
});
nodeCase('Standard wiederherstellen', ({ page }) => page.click('#panel button:text-is("Standard wiederherstellen")'), ({ expect }, j) => expect(j, 'Standard').toBe(undefined), {
  setup: async ({ app, page }) => (await page.selectOption('#panel select[data-action="control"]', 'signals'), await app.settled()),
});
nodeCase(
  'Abbiegespur',
  ({ page }) => page.locator('#panel .arm [data-action="turn-left"]').first().click(),
  async ({ expect, app }) => {
    const n = await net(app);
    const turned = Object.values(n.corridors).filter((c) => c.cross.length > 1);
    expect(turned.length, 'eine Zufahrt mit Abbiegespur').toBe(1);
    expect(turned[0].cross.at(-1).profile.filter((s) => s.type === 'drive').length, 'drei Fahrstreifen am Knoten').toBe(3);
  },
);

test('Matrix: Kreisverkehr aufziehen', { project: CROSS() }, async (t) => {
  const { app, expect } = t;
  await app.tool('roundabout');
  await matrix(t, 'Kreisverkehr', () => app.drag([0, 0], [20, 0], { steps: 16 }), async () => {
    const j = (await net(app)).nodes.o.junction;
    expect([j?.kind, j?.rbRadius, j?.control], 'Kreisverkehr r 20 m').toEqual(['roundabout', 20, 'none']);
    expect((await selected(app)).node, 'Knoten gewählt').toBe('o');
  });
});

/** Verziehung in der Karte anklicken: öffnet das Feld oben links */
async function openTransition(app, page) {
  const key = 'ev:a:1';
  const t = await app.ev((k) => {
    const x = window.__streetlab.editor.getTransition(k);
    return x && { ends: x.ends.map((e) => e.pos) };
  }, key);
  if (!t) throw new ExpectError('keine Verziehung ev:a:1');
  const pts = t.ends.map(toXY);
  const c = [pts.reduce((s, p) => s + p[0], 0) / pts.length, 0];
  await app.key('Escape');
  await app.click(c[0], 1.5);
  await app.settled();
  await page.waitForSelector('#dock .me-map');
  return key;
}
test('Matrix: Verziehungslänge', { project: TRANS() }, async (t) => {
  const { app, page, expect } = t;
  await openTransition(app, page);
  await matrix(t, 'Verziehungslänge', () => setRange(page.locator('#dock .field', { hasText: 'Länge' }).locator('input[type=range]'), 30), async () =>
    expect((await net(app)).corridors.a.cross[1].transition, '30 m').toBe(30),
  );
});
test('Matrix: Streifen-Zuordnung in der Liste', { project: TRANS() }, async (t) => {
  const { app, page, expect } = t;
  await openTransition(app, page);
  await matrix(t, 'Zuordnung Liste', () => page.locator('#dock .me-map-row select').first().selectOption('new'), async () =>
    expect((await net(app)).corridors.a.cross[1].links, 'erster Streifen danach entsteht neu').toEqual({ 'a2-gl': '' }),
  );
});
test('Matrix: Streifen-Zuordnung in der Karte', { project: TRANS() }, async (t) => {
  const { app, page, expect } = t;
  await openTransition(app, page);
  await page.click('#dock [data-action="transition-edit"]');
  await app.jump(0, 0, 19);
  const ends = await sourcePoints(app, 'lane-ends');
  const a = ends.find((e) => e.kind === 'in' && e.id === 'a-fr');
  const b = ends.find((e) => e.kind === 'out' && e.id === 'a2-f4');
  expect(!!a && !!b, `Spurenden in der Karte (${ends.length})`).toBeTruthy();
  await matrix(
    t,
    'Zuordnung Karte',
    async () => {
      await app.click(...a.xy);
      await app.settled();
      await app.click(...b.xy);
    },
    async () => expect((await net(app)).corridors.a.cross[1].links?.['a2-f4'], 'Fahrstreifen verbunden').toBe('a-fr'),
  );
});

// ================================================================ Matrix: Projekt

test('Matrix: Markierungsstil', { project: ONE() }, async (t) => {
  await matrix(t, 'Markierungsstil', () => panelField(t.app, 'Markierung').locator('button[data-value="us"]').click(), async () => t.expect((await t.app.project()).markingStyle, 'USA').toBe('us'));
});

test('Matrix: Verkehr zeigen', { project: ONE() }, async (t) => {
  await matrix(t, 'Verkehr', () => t.page.click('#panel label[data-action="traffic"]'), async () => t.expect((await t.app.project()).traffic, 'Verkehr an').toBe(true));
});

test('Matrix: Projektname', { project: ONE() }, async (t) => {
  await matrix(
    t,
    'Projektname',
    async () => {
      await t.page.click('#panel .title-input', { clickCount: 3 });
      await t.page.keyboard.type('Weststadt');
    },
    async () => {
      t.expect((await t.app.project()).name, 'Name').toBe('Weststadt');
      t.expect(await t.page.inputValue('#panel .title-input'), 'Name im Inspektor').toBe('Weststadt');
    },
  );
});

test('Projektname: Kopfzeile folgt Tippen, Rückgängig und Wiederholen', { project: ONE() }, async ({ app, page, expect }) => {
  await page.click('#panel .title-input', { clickCount: 3 });
  await page.keyboard.type('Weststadt');
  await blur(app);
  await app.settled();
  expect(await page.textContent('.tb-project'), 'Kopfzeile nach dem Tippen').toBe('Weststadt');
  await undoKey(app);
  expect(await page.textContent('.tb-project'), 'Kopfzeile nach Rückgängig').toBe('E2E');
  await redoKey(app);
  expect(await page.textContent('.tb-project'), 'Kopfzeile nach Wiederholen').toBe('Weststadt');
});

test('Rückgängig nach Löschen stellt die Reihenfolge wieder her (Liste und Datei)', { project: TEE() }, async ({ app, page, expect }) => {
  const list = () => page.evaluate(() => [...document.querySelector('#panel ul.list').children].map((e) => e.textContent));
  const s0 = await app.project();
  const l0 = await list();
  expect(l0.length, 'drei Straßen in der Liste').toBe(3);
  await selectAt(app, 0, 30);
  await app.key('Delete');
  await undoKey(app);
  await app.key('Escape');
  same(await app.project(), s0, 'Inhalt gleich S0');
  expect(await list(), 'Straßenliste in alter Reihenfolge').toEqual(l0);
  same(await app.project(), s0, 'Projektdatei exakt S0 (mit Reihenfolge)', true);
});

test('Matrix: OSM-Import ist ein Schritt', { timeout: 150000 }, async (t) => {
  await matrix(t, 'OSM-Import', () => importOsm(t.app, 60), async () => {
    const c = await t.app.counts();
    t.expect(c.corridors, 'Straßen übernommen').toBeGreaterThan(3);
    t.expect(t.app.net.overpass.length, 'Overpass aus Fixture').toBeGreaterThan(0);
  }, { normalizeIds: true });
});

test('Matrix: Projekt ersetzen (voller Stand)', { project: ONE() }, async (t) => {
  const { app, expect } = t;
  const other = fixture('mein-stadtteil-2.json');
  const [s0, s1] = await matrix(t, 'replace', () => app.setProject(other), async (s) => {
    expect(s.name, 'Name des ersetzten Projekts').toBe(other.name);
    expect(Object.keys(s.net.corridors).length, 'Netz ersetzt').toBeGreaterThan(1);
  }, { ignore: ['view', 'basemap'] });
  // Ansicht und Hintergrund blieben beim Rückgängig die des ersetzten Projekts
  const now = await app.project();
  expect(now.basemap, 'Hintergrund bleibt').toBe(s1.basemap);
  same(now.view, s1.view, 'Ansicht bleibt');
  expect(now.name, 'aber Name zurück').toBe(s0.name);
});

// ================================================================ Nicht im Rückgängig

/** Straße zeichnen (ein Schritt), dann Einstellung ändern: kein Schritt, Rückgängig behält sie */
const notUndoable = (name, change, read, opts = {}) =>
  test(`Nicht im Rückgängig: ${name}`, { project: opts.project ?? ONE() }, async (t) => {
    const { app, expect } = t;
    if (opts.setup) await opts.setup(t);
    await app.draw([[0, -45], [0, 45]]);
    await app.key('Escape');
    const d = await depth(app);
    const before = await read(t);
    await change(t);
    await blur(app);
    await app.settled();
    const after = await read(t);
    expect(firstDiff(after, before) !== null, `${name} geändert (${short(before)} → ${short(after)})`).toBeTruthy();
    expect(await depth(app), `${name}: kein Rückgängig-Schritt`).toBe(d);
    await undoKey(app);
    expect((await app.counts()).corridors, 'Rückgängig nimmt die Straße zurück').toBe(1);
    same(await read(t), after, `${name} bleibt nach Rückgängig`);
    await redoKey(app);
    expect((await app.counts()).corridors, 'Wiederholen').toBe(4);
    same(await read(t), after, `${name} bleibt nach Wiederholen`);
    await app.expectHealthy();
  });

notUndoable(
  'Hintergrund',
  ({ page }) => page.selectOption('#panel select[data-action="basemap"]', 'sat'),
  async ({ app }) => (await app.project()).basemap ?? null,
);
notUndoable('Ansicht', ({ app }) => app.jump(15, 10, 17.9), async ({ app }) => (await app.project()).view);
notUndoable(
  'Vorher/Nachher',
  (t) => setRange(panelField(t.app, 'Vorher / Nachher').locator('input[type=range]'), 0.4),
  ({ page }) => page.inputValue('#panel .field:has(label:text-is("Vorher / Nachher")) input[type=range]'),
);
notUndoable(
  'Luftbild-Optik',
  (t) => setRange(t.page.locator('#panel [data-action="basemap-look"] .field', { hasText: 'Abdunkeln' }).locator('input[type=range]'), 0.5),
  ({ page }) => page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([k]) => /look/i.test(k)))),
  { project: { ...ONE(), basemap: 'sat' } },
);
notUndoable('Tunnel zeigen', ({ page }) => page.click('#panel label[data-action="tunnels"]'), ({ page }) => page.isChecked('#panel label[data-action="tunnels"] input'));
notUndoable('Tageszeit', ({ page }) => page.click('#panel [data-action="daylight"] button[data-value="night"]'), ({ app }) => app.ev(() => window.__streetlab.daylight.mode));
notUndoable('Fang', ({ app }) => app.key('g'), ({ app }) => app.ev(() => window.__streetlab.editor.snapping));
notUndoable('Simulationseinstellungen', ({ page }) => page.click('#panel label[data-action="sim-prefill"]'), async ({ app }) => (await app.project()).sim ?? null);

test('Rückgängig eines Ersetzens behält Ansicht, Hintergrund und Simulation', { project: ONE() }, async ({ app, page, expect }) => {
  const other = { ...scene({ p: [-40, 30], q: [40, 30] }, [{ id: 'z', name: 'Zweite', a: 'p', b: 'q' }]), name: 'Zwei', basemap: 'sat', view: { center: ll(30, 0), zoom: 17.2 }, sim: { prefill: false, flow: 900 } };
  await app.setProject(other);
  expect((await app.project()).name, 'ersetzt').toBe('Zwei');
  // danach Ansicht und Simulation ändern (kein Rückgängig-Schritt)
  await app.jump(5, 5, 17.7);
  await page.click('#panel label[data-action="sim-prefill"]');
  await app.settled();
  const cur = await app.project();
  await undoKey(app);
  const back = await app.project();
  expect(back.name, 'Name zurück').toBe('E2E');
  expect(Object.keys(back.net.corridors), 'Netz zurück').toEqual(['a']);
  same(back.view, cur.view, 'Ansicht bleibt');
  expect(back.basemap, 'Hintergrund bleibt').toBe('sat');
  same(back.sim, cur.sim, 'Simulation bleibt');
  await redoKey(app);
  const fwd = await app.project();
  expect(fwd.name, 'Wiederholen').toBe('Zwei');
  same([fwd.view, fwd.basemap, fwd.sim], [cur.view, cur.basemap, cur.sim], 'Wiederholen behält sie ebenso');
  await app.expectHealthy();
});

// ================================================================ Stapel, Grenzen, Auswahl, Speichern

test('Neue Änderung leert den Wiederholen-Stapel', { project: ONE() }, async ({ app, page, expect }) => {
  await app.draw([[0, -45], [0, 45]]);
  await app.draw([[-40, -40], [40, -40]]);
  await undoKey(app);
  expect(await redoDepth(app), 'ein Schritt wiederholbar').toBe(1);
  await selectAt(app, -30, 0);
  await page.selectOption('#panel select[data-action="speed"]', '50');
  await app.settled();
  expect(await redoDepth(app), 'nach neuer Änderung leer').toBe(0);
  const s = await app.project();
  await redoKey(app);
  same(await app.project(), s, 'Strg+Y ohne Wirkung');
  await page.click('[data-action="redo"]');
  await app.settled();
  same(await app.project(), s, 'Dock Wiederholen ohne Wirkung');
  expect(Object.values(s.net.corridors).length, 'zweite Straße nicht zurück').toBe(4);
  await app.expectHealthy();
});

test('Grenze 200: von 205 Änderungen lassen sich genau 200 zurücknehmen', { project: ONE(), timeout: 240000 }, async ({ app, page, expect }) => {
  // 205 einzelne Änderungen: abwechselnd Name und Lage, Stand nach jeder merken
  await app.ev(() => {
    const S = window.__streetlab;
    window.__snaps = [JSON.stringify(S.store.doc())];
    for (let i = 1; i <= 205; i++) {
      if (i % 2) S.store.setField('name', `Stand ${i}`);
      else S.store.edit((net) => S.net.moveNode(net, 'e', [net.nodes.e.pos[0], net.nodes.e.pos[1] + 0.00001]), { reason: 'geometry' });
      window.__snaps.push(JSON.stringify(S.store.doc()));
    }
  });
  await app.settled();
  expect(await depth(app), 'Stapel auf 200 begrenzt').toBe(200);
  const at = (i) => app.ev((i) => JSON.stringify(window.__streetlab.store.doc()) === window.__snaps[i], i);
  for (let k = 1; k <= 200; k++) {
    await page.keyboard.press('Control+z');
    if (k % 50 === 0) {
      await app.settled();
      expect(await at(205 - k), `nach ${k} × Rückgängig = Stand ${205 - k}`).toBe(true);
    }
  }
  expect(await depth(app), 'Stapel leer').toBe(0);
  expect((await app.project()).name, 'älteste fünf Schritte verworfen').toBe('Stand 5');
  for (let k = 0; k < 3; k++) await page.keyboard.press('Control+z');
  await app.settled();
  expect(await at(5), 'weiteres Strg+Z ohne Wirkung').toBe(true);
  expect(await redoDepth(app), '200 wiederholbar').toBe(200);
  for (let k = 0; k < 200; k++) await page.keyboard.press('Control+y');
  await app.settled();
  expect(await at(205), 'alles wiederholt').toBe(true);
  await app.expectHealthy();
});

test('Rückgängig bei leerem Stapel: nichts, kein Fehler, bleibt gespeichert', async ({ app, page, expect }) => {
  await app.ev(() => {
    window.__saves = [];
    window.__streetlab.store.onSaveState((s) => window.__saves.push(s));
  });
  const s0 = await app.project();
  for (const k of ['Control+z', 'Control+y', 'Control+Shift+z']) await page.keyboard.press(k);
  await page.click('[data-action="undo"]');
  await page.click('[data-action="redo"]');
  await palette(app, 'Rückgängig', 'undo');
  await app.settled();
  same(await app.project(), s0, 'Projekt unverändert');
  expect(await app.saveState(), 'gespeichert').toBe('saved');
  expect(await app.ev(() => window.__saves), 'kein Speichern ausgelöst').toEqual([]);
  expect(await app.ev(() => window.__streetlab.store.canUndo || window.__streetlab.store.canRedo), 'nichts auf den Stapeln').toBe(false);
  await app.expectHealthy();
});

test('Rückgängig hebt die Auswahl auf, wenn das gewählte Objekt verschwindet', { project: ONE() }, async ({ app, page, expect }) => {
  await app.draw([[0, -45], [0, 45]]);
  const sel = await selected(app);
  expect(!!sel.id, 'neue Straße gewählt').toBeTruthy();
  expect(await page.textContent('#panel .inspector-head .kicker'), 'Inspektor zeigt Straße').toContain('Straße');
  await undoKey(app);
  expect((await selected(app)).id, 'Auswahl aufgehoben').toBe(null);
  expect((await page.textContent('#panel .inspector-head .kicker')).trim(), 'Inspektor zeigt Projekt').toBe('Projekt');
  // Knoten der Kreuzung gewählt, Kreuzung zurückgenommen
  await redoKey(app);
  await selectNodeAt(app, 0, 0);
  await undoKey(app);
  expect((await selected(app)).node, 'Knoten-Auswahl aufgehoben').toBe(null);
  expect((await page.textContent('#panel .inspector-head .kicker')).trim(), 'Inspektor zeigt Projekt').toBe('Projekt');
  await app.expectHealthy();
});

test('Rückgängig behält die Auswahl, wenn das Objekt bleibt', { project: TWO() }, async ({ app, page, expect }) => {
  await selectAt(app, -40, -10);
  await page.selectOption('#panel select[data-action="speed"]', '30');
  await app.settled();
  await undoKey(app);
  expect((await selected(app)).id, 'Straße bleibt gewählt').toBe('a');
  expect(await page.inputValue('#panel .title-input'), 'Inspektor zeigt die Straße').toBe('Links');
  expect(await page.inputValue('#panel select[data-action="speed"]'), 'Tempo zurück im Inspektor').toBe('');
  // Änderung an einer anderen Straße zurücknehmen
  await app.ev(() => window.__streetlab.store.edit((net) => window.__streetlab.net.setCorridorProps(net, 'b', { speed: 50 })));
  await app.settled();
  await undoKey(app);
  expect((await selected(app)).id, 'Auswahl bleibt bei fremder Änderung').toBe('a');
  await app.expectHealthy();
});

test('Rückgängig bei laufender Simulation baut das Netz neu auf', { project: CROSS(), timeout: 120000 }, async ({ app, page, expect }) => {
  await blur(app);
  await page.keyboard.press(' ');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.running && !!window.__streetlab.sim.net), { message: 'Simulation läuft' });
  const sig = () => app.ev(() => ({ sig: window.__streetlab.sim.signature, edges: window.__streetlab.sim.net.edges.length }));
  const before = await sig();
  await selectAt(app, 0, 30);
  await app.key('Delete');
  const cut = await expect.poll(async () => {
    const s = await sig();
    return s.sig !== before.sig && s;
  }, { message: 'Simulation übernimmt das geänderte Netz' });
  expect(cut.edges, 'weniger Kanten').toBeLessThan(before.edges);
  await undoKey(app);
  await expect.poll(async () => (await sig()).sig === before.sig, { message: 'nach Rückgängig gleiches Netz wie vorher' });
  expect((await sig()).edges, 'Kanten wieder vollständig').toBe(before.edges);
  expect(await app.ev(() => window.__streetlab.sim.running), 'Simulation läuft weiter').toBe(true);
  await redoKey(app);
  await expect.poll(async () => (await sig()).sig === cut.sig, { message: 'Wiederholen: Netz ohne die Straße' });
  await page.keyboard.press(' ');
  await app.settled();
  await app.expectHealthy();
});

test('Strg+Z im Zeichenmodus mit Entwurf: letzte Operation zurück, Entwurf bleibt', { project: ONE() }, async ({ app, page, expect }) => {
  await app.draw([[0, -45], [0, 45]]);
  expect((await app.counts()).corridors, 'Kreuzung').toBe(4);
  await app.draw([[-50, -40], [40, -40]], { finish: false });
  expect(await app.ev(() => window.__streetlab.editor.draft.length), 'Entwurf mit zwei Punkten').toBe(2);
  await page.keyboard.press('Control+z');
  await app.settled();
  // festgehaltenes Verhalten: der Store nimmt die Kreuzung zurück, Werkzeug und Entwurf bleiben
  expect((await app.counts()).corridors, 'Kreuzung zurückgenommen').toBe(1);
  expect(await app.mode(), 'Zeichnen bleibt aktiv').toBe('draw');
  expect(await app.ev(() => window.__streetlab.editor.draft.length), 'Entwurf bleibt').toBe(2);
  await page.keyboard.press('Enter');
  await app.settled();
  expect((await app.counts()).corridors, 'Entwurf als Straße übernommen').toBe(2);
  expect(await redoDepth(app), 'Wiederholen nach neuer Straße leer').toBe(0);
  app.record('Entwurf', await app.counts());
  await app.expectHealthy();
});

test('Neues Projekt: Stapel leer', { project: ONE() }, async ({ app, expect }) => {
  await app.draw([[0, -45], [0, 45]]);
  const first = await app.ev(() => window.__streetlab.store.projectId);
  await palette(app, 'Neues Projekt', 'project-new');
  await expect.poll(() => app.ev((f) => window.__streetlab.store.projectId !== f, first), { message: 'neues Projekt offen' });
  await app.settled();
  expect(await app.ev(() => [window.__streetlab.store.canUndo, window.__streetlab.store.canRedo]), 'Stapel leer').toEqual([false, false]);
  const s = await app.project();
  await undoKey(app);
  same(await app.project(), s, 'Strg+Z ohne Wirkung');
  expect((await app.counts()).corridors, 'neues Projekt leer').toBe(0);
  await app.expectHealthy();
});

test('Projektwechsel: Stapel leer, das andere Projekt bleibt unberührt', { project: ONE() }, async ({ app, expect }) => {
  await app.draw([[0, -45], [0, 45]]);
  const first = await app.ev(() => window.__streetlab.store.projectId);
  await palette(app, 'Neues Projekt', 'project-new');
  await expect.poll(() => app.ev((f) => window.__streetlab.store.projectId !== f, first), { message: 'neues Projekt offen' });
  await app.draw([[-40, -30], [40, -30]]);
  expect(await depth(app), 'ein Schritt im neuen Projekt').toBe(1);
  await palette(app, 'Projekt öffnen', `project-open-${first}`);
  await expect.poll(() => app.ev((f) => window.__streetlab.store.projectId === f, first), { message: 'erstes Projekt wieder offen' });
  await app.settled();
  expect(await app.ev(() => [window.__streetlab.store.canUndo, window.__streetlab.store.canRedo]), 'Stapel leer').toEqual([false, false]);
  const s = await app.project();
  expect(Object.keys(s.net.corridors).length, 'Kreuzung noch da').toBe(4);
  await undoKey(app);
  same(await app.project(), s, 'Strg+Z ohne Wirkung');
  await app.expectHealthy();
});

test('Nach Neuladen ist der Stapel leer', { project: ONE() }, async ({ app, expect }) => {
  await app.draw([[0, -45], [0, 45]]);
  await undoKey(app);
  await redoKey(app);
  const s = await app.project();
  await app.reload();
  same(await app.project(), s, 'Stand nach Neuladen');
  expect(await app.ev(() => [window.__streetlab.store.canUndo, window.__streetlab.store.canRedo]), 'Stapel leer').toEqual([false, false]);
  await undoKey(app);
  await redoKey(app);
  same(await app.project(), s, 'Strg+Z/Y ohne Wirkung');
  await app.expectHealthy();
});

test('Rückgängig speichert, Neuladen zeigt den Rückgängig-Stand', { project: ONE() }, async ({ app, page, expect }) => {
  await app.draw([[0, -45], [0, 45]]);
  expect(await app.saveState(), 'gespeichert').toBe('saved');
  await app.ev(() => {
    window.__saves = [];
    window.__streetlab.store.onSaveState((s) => window.__saves.push(s));
  });
  await blur(app);
  await page.keyboard.press('Control+z');
  expect(await app.saveState(), 'sofort ungespeichert').toBe('dirty');
  await app.settled();
  expect(await app.saveState(), 'danach gespeichert').toBe('saved');
  expect(await app.ev(() => window.__saves), 'Speicherverlauf').toEqual(['dirty', 'saving', 'saved']);
  const s0 = await app.project();
  await app.reload();
  same(await app.project(), s0, 'Neuladen zeigt Rückgängig-Stand');
  expect((await app.counts()).corridors, 'nur eine Straße').toBe(1);
  await app.expectHealthy();
});

// ================================================================ Zusammenfassen

test('Zusammenfassung: Breiten-Zug ist ein Schritt', { project: ONE() }, async ({ app, expect }) => {
  await selectAt(app, -30, 0);
  const h = (await sourcePoints(app, 'width-handles')).find((x) => x.k === -1);
  const d = await depth(app);
  const edits = await countEdits(app, () => app.drag(h.xy, [h.xy[0], h.xy[1] + 4 * Math.sign(h.xy[1])], { steps: 20 }));
  expect(edits, 'viele Zwischenstände').toBeGreaterThan(3);
  expect(await depth(app), 'ein Schritt').toBe(d + 1);
  await undoKey(app);
  expect((await net(app)).corridors.a.cross[0].profile[0].width, 'Breite zurück').toBe(2.5);
});

test('Zusammenfassung: Punkt-Zug ist ein Schritt', { project: BEND() }, async ({ app, expect }) => {
  await selectAt(app, -50, 0);
  const d = await depth(app);
  const edits = await countEdits(app, () => app.drag([10, 20], [30, 40], { steps: 20 }));
  expect(edits, 'viele Zwischenstände').toBeGreaterThan(3);
  expect(await depth(app), 'ein Schritt').toBe(d + 1);
  await undoKey(app);
  expect(near(toXY((await net(app)).corridors.a.shape[1]), 10, 20, 0.01), 'Punkt zurück').toBeTruthy();
});

test('Zusammenfassung: Straßen-Zug ist ein Schritt', { project: ONE() }, async ({ app, expect }) => {
  await selectAt(app, -30, 0);
  const d = await depth(app);
  const edits = await countEdits(app, () => app.drag([-40, 0], [-30, 25], { steps: 20 }));
  expect(edits, 'viele Zwischenstände').toBeGreaterThan(3);
  expect(await depth(app), 'ein Schritt').toBe(d + 1);
  await undoKey(app);
  expect(near(toXY((await net(app)).nodes.w.pos), -60, 0, 0.01), 'Straße zurück').toBeTruthy();
});

test('Zusammenfassung: Namens-Tippen ist ein Schritt', { project: ONE() }, async ({ app, page, expect }) => {
  await selectAt(app, -30, 0);
  const d = await depth(app);
  await page.click('#panel .title-input', { clickCount: 3 });
  const edits = await countEdits(app, () => page.keyboard.type('Lindenallee'));
  expect(edits, 'je Zeichen eine Änderung').toBe(11);
  expect(await depth(app), 'ein Schritt').toBe(d + 1);
  await undoKey(app);
  expect((await net(app)).corridors.a.name, 'Name zurück').toBe('Hauptweg');
  expect(await page.inputValue('#panel .title-input'), 'Feld zeigt alten Namen').toBe('Hauptweg');
});

test('Zusammenfassung: Import in mehreren Kacheln ist ein Schritt', { timeout: 180000 }, async ({ app, expect }) => {
  // weit herausgezoomt: das Lasso überdeckt mehrere Kacheln
  await app.jump(0, 0, 16);
  const edits = await countEdits(app, () => importOsm(app, 250));
  expect(app.net.overpass.length, 'mehrere Kacheln abgefragt').toBeGreaterThanOrEqual(2);
  expect(edits, 'mehrere Teil-Übernahmen').toBeGreaterThanOrEqual(2);
  expect(await depth(app), 'ein Schritt').toBe(1);
  await undoKey(app);
  expect((await app.counts()).corridors, 'ganzer Import zurück').toBe(0);
});

test('Zusammenfassung: zwei getrennte Züge sind zwei Schritte', { project: BEND() }, async ({ app, expect }) => {
  await selectAt(app, -50, 0);
  await app.drag([10, 20], [20, 30]);
  await app.drag([20, 30], [30, 35]);
  expect(await depth(app), 'zwei Schritte').toBe(2);
  await undoKey(app);
  expect(near(toXY((await net(app)).corridors.a.shape[1]), 20, 30, 1), 'erster Zug bleibt').toBeTruthy();
  await undoKey(app);
  expect(near(toXY((await net(app)).corridors.a.shape[1]), 10, 20, 0.01), 'beide zurück').toBeTruthy();
});

// ================================================================ Dauerlauf

test('50 × Rückgängig/Wiederholen in mein-stadtteil: Endstand gleich, keine Invarianten-Meldung', { project: fixture('mein-stadtteil.json'), timeout: 240000 }, async ({ app, page, expect }) => {
  const logs = [];
  page.on('console', (m) => /Netz-Invarianten/.test(m.text()) && logs.push(m.text()));
  // Änderungen über den Inspektor: Straßen aus der Liste wählen
  const pick = async (i) => {
    await app.key('Escape');
    await page.locator('#panel ul.list li').nth(i).click();
    await app.settled();
  };
  await pick(0);
  await page.selectOption('#panel select[data-action="speed"]', '30');
  await app.settled();
  await page.click('#panel [data-action="reverse"]');
  await app.settled();
  await pick(1);
  await page.click('#panel [data-action="structure"] button[data-value="tunnel"]');
  await app.settled();
  await pick(2);
  await page.click('#panel [data-action="preset"]');
  await page.click('[data-dialog="presets"] [data-preset="2"]');
  await app.settled();
  await pick(3);
  await app.key('Delete');
  await blur(app);
  const n = await depth(app);
  expect(n, 'fünf Änderungen').toBe(5);
  const snaps = [];
  for (let i = n; i >= 0; i--) {
    snaps[i] = await app.project();
    if (i) await undoKey(app);
  }
  for (let i = 1; i <= n; i++) await redoKey(app);
  same(await app.project(), snaps[n], 'vollständig wiederholt');
  // 50 Runden mit wechselnder Tiefe
  for (let round = 0; round < 50; round++) {
    const k = (round % n) + 1;
    for (let i = 0; i < k; i++) await page.keyboard.press('Control+z');
    await app.settled();
    same(await app.project(), snaps[n - k], `Runde ${round + 1}: ${k} × zurück`);
    for (let i = 0; i < k; i++) await page.keyboard.press('Control+y');
    await app.settled();
    if (round % 10 === 9) await app.expectHealthy(`Runde ${round + 1}: `);
  }
  same(await app.project(), snaps[n], 'Endstand gleich');
  expect(logs, 'keine Netz-Invarianten-Meldung').toEqual([]);
  await app.expectHealthy();
  app.record('Dauerlauf', snaps.map(hash));
});
