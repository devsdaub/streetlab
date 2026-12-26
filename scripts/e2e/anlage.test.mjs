// Kreuzungsanlage im Editor: Teilknoten im Inspektor, „Anlage trennen“/„Zusammenfassen“ mit
// Rückgängig und Neuladen, Haltlinie je Zufahrt ziehen, ganze Anlage verschieben, einzelnen
// Teilknoten ziehen (Bereiche ordnen sich erst nach dem Loslassen neu); Regel „Keine Regelung“.
import { ExpectError, hashSeed, ll, test, xy } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';
import { SITES, importBox, setupOverpass, siteData } from '../geometry-sites.mjs';

// ---------------------------------------------------------------- Hilfen

const metres = (a, b) => Math.hypot(...xy(a).map((v, i) => v - xy(b)[i]));
/** Knoten nahe einer Lage (lon/lat) */
const nodeNear = (app, at) =>
  app.ev((t) => {
    const net = window.__streetlab.store.project.net;
    const kx = 111320 * Math.cos((t[1] * Math.PI) / 180);
    let best = null, bd = Infinity;
    for (const n of Object.values(net.nodes)) {
      const d = Math.hypot((n.pos[0] - t[0]) * kx, (n.pos[1] - t[1]) * 111320);
      if (d < bd) (bd = d), (best = n.id);
    }
    return best;
  }, at);
const nodePos = (app, id) => app.ev((id) => window.__streetlab.store.project.net.nodes[id]?.pos, id);
const anlageOf = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    return S.editor.getInfo(S.editor.selectedNode)?.anlage ?? null;
  });
async function pick(app, id) {
  await app.ev(() => document.activeElement?.blur());
  await app.key('Escape');
  await app.click(...xy(await nodePos(app, id)));
  await app.settled();
  const got = await app.ev(() => window.__streetlab.editor.selectedNode);
  if (got !== id) throw new ExpectError(`Klick wählt ${got} statt ${id}`);
}
const handles = (app, source) => app.ev((s) => window.__streetlab.map.getSource(s)._data.features.map((f) => ({ p: f.geometry.coordinates, ...f.properties })), source);
/** Bereiche (Schlüssel und Knotenzahl) aus der Darstellung */
const areas = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const out = new Set();
    for (const n of Object.keys(S.store.project.net.nodes)) {
      const i = S.editor.getInfo(n);
      if (i) out.add(`${i.key}:${i.nodes.length}`);
    }
    return [...out].sort().join(' ');
  });
const stopAt = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes[id]?.junction?.stopAt ?? {})), id);

/** Mitte der Fläche B 14 / Burgstallstraße */
const MITTE = [9.144845, 48.754551];

test('Kreuzungsanlage Heslach: Inspektor, trennen/zusammenfassen, Haltlinie ziehen, verschieben, Teilknoten ziehen', { timeout: 300000 }, async ({ page, app, expect }) => {
  await setupOverpass(page, app, indexData(siteData('heslach')), 'heslach', { hashSeed, overpass, boxOfQuery });
  await importBox(app, SITES.heslach.box, xy);
  await app.ev(([c]) => void window.__streetlab.map.jumpTo({ center: c, zoom: 18.6, pitch: 0, bearing: 0 }), [MITTE]);
  await app.settled();
  const id = await nodeNear(app, MITTE);
  await pick(app, id);
  const a0 = await anlageOf(app);
  expect(a0?.parts.length ?? 0, 'Anlage mit mindestens fünf Teilknoten').toBeGreaterThan(4);
  const text = await page.locator('#panel [data-info=anlage]').textContent();
  expect(text.includes(`${a0.parts.length} Teilknoten`), `Inspektor nennt die Teilknoten („${text}“)`).toBe(true);
  expect(await page.locator('#panel h3', { hasText: 'Signalprogramm' }).count(), 'Signalprogramm der Anlage im Inspektor').toBe(1);

  // trennen, Rückgängig, Wiederholen, zusammenfassen, Neuladen
  await page.click('#panel [data-action=anlage-split]');
  await app.settled();
  expect(await anlageOf(app), 'getrennt: keine Anlage').toBe(null);
  await app.ev(() => document.activeElement?.blur());
  await app.undo();
  expect((await anlageOf(app))?.parts.length, 'Strg+Z: Anlage wieder da').toBe(a0.parts.length);
  await app.redo();
  expect(await anlageOf(app), 'Strg+Y: wieder getrennt').toBe(null);
  await pick(app, id);
  await page.click('#panel [data-action=anlage-join]');
  await app.settled();
  expect((await anlageOf(app))?.parts.length, 'zusammengefasst').toBe(a0.parts.length);
  await app.reload();
  await pick(app, id);
  expect((await anlageOf(app))?.parts.length, 'Neuladen: Anlage bleibt').toBe(a0.parts.length);

  // Haltlinie einer Zufahrt ziehen: 6 m vom Knoten weg
  const hs = await handles(app, 'stop-handles');
  expect(hs.length, 'Griffe an den Haltlinien der Zufahrten').toBeGreaterThan(2);
  const h0 = hs[0];
  const np = await nodePos(app, h0.node);
  const [hx, hy] = xy(h0.p), [nx, ny] = xy(np);
  const len = Math.hypot(hx - nx, hy - ny);
  const before = (await stopAt(app, h0.node))[h0.arm];
  await app.drag([hx, hy], [hx + ((hx - nx) / len) * 6, hy + ((hy - ny) / len) * 6]);
  const after = (await stopAt(app, h0.node))[h0.arm];
  expect(after !== undefined && Math.abs(after - (before ?? len) - 6) < 1.5, `Haltlinie 6 m weiter außen gespeichert (${before} → ${after})`).toBe(true);
  const moved = (await handles(app, 'stop-handles')).find((x) => x.arm === h0.arm);
  expect(Math.abs(metres(moved.p, h0.p) - 6) < 1.5, `Haltlinie in der Darstellung verschoben (${metres(moved.p, h0.p).toFixed(1)} m)`).toBe(true);
  await app.ev(() => document.activeElement?.blur());
  await app.undo();
  expect((await stopAt(app, h0.node))[h0.arm], 'Strg+Z: Haltlinie zurück').toBe(before);

  // ganze Anlage verschieben (oranger Griff), danach Rückgängig
  await pick(app, id);
  const whole = (await handles(app, 'edit-vertices')).find((v) => v.index === -2);
  expect(!!whole, 'Griff der ganzen Anlage').toBe(true);
  const nodes0 = await app.ev(() => Object.fromEntries(Object.values(window.__streetlab.store.project.net.nodes).map((n) => [n.id, n.pos])));
  const [wx, wy] = xy(whole.p);
  await app.drag([wx, wy], [wx + 10, wy]);
  const nodes1 = await app.ev(() => Object.fromEntries(Object.values(window.__streetlab.store.project.net.nodes).map((n) => [n.id, n.pos])));
  const inA = new Set(a0.nodes);
  const shifted = Object.keys(nodes0).filter((k) => inA.has(k) && Math.abs(metres(nodes0[k], nodes1[k]) - 10) < 0.5).length;
  const others = Object.keys(nodes0).filter((k) => !inA.has(k) && metres(nodes0[k], nodes1[k]) > 0.05).length;
  expect([shifted, others], 'alle Knoten der Anlage 10 m verschoben, sonst keiner').toEqual([inA.size, 0]);
  expect((await anlageOf(app))?.parts.length, 'Anlage bleibt beim Verschieben').toBe(a0.parts.length);
  await app.ev(() => document.activeElement?.blur());
  await app.undo();
  const nodes2 = await app.ev(() => Object.fromEntries(Object.values(window.__streetlab.store.project.net.nodes).map((n) => [n.id, n.pos])));
  expect(Object.keys(nodes0).every((k) => metres(nodes0[k], nodes2[k]) < 0.01), 'Strg+Z: Anlage zurück').toBe(true);

  // einen Teilknoten ziehen: Bereiche bleiben im Zug, danach wie neu aufgebaut
  await pick(app, id);
  const g0 = await areas(app);
  const [x, y] = xy(await nodePos(app, id));
  const p0 = await app.px(x, y), p1 = await app.px(x + 8, y);
  await page.mouse.move(p0.x, p0.y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(p1.x, p1.y, { steps: 12 });
  await app.ev(() => new Promise((r) => setTimeout(r, 300)));
  const gMid = await areas(app);
  await page.mouse.up();
  await app.settled();
  expect(gMid, 'Bereiche ändern sich während des Zugs nicht').toBe(g0);
  const g1 = await areas(app);
  await app.setProject(await app.project());
  expect(await areas(app), 'nach dem Loslassen wie vollständig neu aufgebaut').toBe(g1);
  await app.expectHealthy('nach allen Schritten: ');
});

// ---------------------------------------------------------------- Keine Regelung

const strips = (pre, spec) => spec.map(([type, width, dir = 1], i) => ({ id: `${pre}${i}`, type, width, dir, lineRight: 'auto' }));
const PROF = [['sidewalk', 2.5], ['drive', 3.25, -1], ['drive', 3.25, 1], ['sidewalk', 2.5]];
const road = (id, name, pts) => ({ id, name, points: pts.map(([px, py]) => ll(px, py)), profile: strips(`${id}.`, PROF), smooth: true });
const jkey = (px, py) => ll(px, py).map((v) => v.toFixed(8)).join(',');
const STAR = {
  version: 1,
  name: 'Keine Regelung',
  basemap: 'none',
  view: { center: ll(0, 0), zoom: 18.6 },
  roads: [road('w', 'Weststraße', [[-150, 0], [0, 0]]), road('o', 'Oststraße', [[150, 0], [0, 0]]), road('n', 'Nordstraße', [[0, 150], [0, 0]]), road('s', 'Südstraße', [[0, -150], [0, 0]])],
  junctions: { [jkey(0, 0)]: { kind: 'cross', radius: 8, crossing: 'none', bikeCrossing: false, stopLines: true, control: 'priority', roles: { 'w:b': 'main', 'o:b': 'main', 'n:b': 'main', 's:b': 'yield' }, rbRadius: 15, rbLane: 6.5, rbLanes: 1 } },
};

test('Regel je Arm „Keine Regelung“: Schild und Haltlinie weg, Fahrweg ohne Vorfahrt-Rolle, Rückgängig', { project: STAR, timeout: 120000 }, async ({ page, app, expect }) => {
  await app.click(0, 0);
  await app.settled();
  const id = await app.ev(() => window.__streetlab.editor.selectedNode);
  expect(!!id, 'Knoten gewählt').toBe(true);
  const state = () =>
    app.ev((id) => {
      const S = window.__streetlab;
      const info = S.editor.getInfo(id);
      return { roles: JSON.parse(JSON.stringify(S.store.project.net.nodes[id].junction?.roles ?? {})), rule: Object.fromEntries(info.arms.map((a) => [a.armId, a.rule])) };
    }, id);
  const rows = await page.locator('#panel .arm').evaluateAll((els) => els.map((e) => e.dataset.arm));
  const south = rows.findIndex((x) => /Süd/.test(x));
  expect(south >= 0, `Zeile der Südstraße (${rows.join(', ')})`).toBe(true);
  const options = await page.locator('#panel .arm').nth(south).locator('select[data-action=role] option').allTextContents();
  expect(options.includes('Keine Regelung'), 'Auswahl bietet „Keine Regelung“').toBe(true);
  /** rote Schilder am Knoten und Vorfahrt-Rolle der Arme (Darstellung wie in der App) */
  const signs = async () => {
    const r = await app.checkRender();
    const built = Array.isArray(r) ? null : r.built;
    const info = [...built.junctions.values()].find((i) => i.nodes.includes(id));
    return new Set(built.decor.features.filter((f) => f.properties.node === info.key && f.properties.kind === 'sign' && f.properties.color === '#c8262c').map((f) => f.properties.sid)).size;
  };
  const lines = async () => {
    const r = await app.checkRender();
    const built = Array.isArray(r) ? null : r.built;
    const info = [...built.junctions.values()].find((i) => i.nodes.includes(id));
    return built.markings.features.filter((f) => f.properties.node === info.key && f.properties.kind === 'stopline').length;
  };
  const roleOf = async (arm) => {
    const r = await app.checkRender();
    const info = [...(Array.isArray(r) ? new Map() : r.built.junctions).values()].find((i) => i.nodes.includes(id));
    return info?.arms.find((a) => a.armId === arm)?.role ?? null;
  };
  const red0 = await signs(), lines0 = await lines();
  expect(red0, 'vorher: Vorfahrt-gewähren-Schild im Süden').toBeGreaterThan(0);
  await page.locator('#panel .arm').nth(south).locator('select[data-action=role]').selectOption('none');
  await app.settled();
  const s1 = await state();
  const southArm = Object.keys(s1.roles).find((k) => s1.roles[k] === 'none');
  expect(!!southArm && s1.rule[southArm] === 'none', `Regel gespeichert (${JSON.stringify(s1.roles)})`).toBe(true);
  expect(await signs(), 'nachher: kein rotes Schild mehr').toBe(0);
  expect((await lines()) < lines0, 'nachher: Wartelinie der Zufahrt weg').toBe(true);
  expect(await roleOf(southArm), 'Fahrwege der Zufahrt ohne Vorfahrt-Rolle').toBe(null);
  await app.ev(() => document.activeElement?.blur());
  await app.undo();
  expect((await state()).roles[southArm], 'Strg+Z: wieder Vorfahrt gewähren').toBe('yield');
  expect(await signs(), 'Strg+Z: Schild wieder da').toBe(red0);
  await app.expectHealthy();
});
