// 3D-Gebäude: standardmäßig aus und ohne Abruf; eingeschaltet Vektorkacheln (hier erzeugt) mit Höhe,
// Schrägansicht, Drehen, Nachtfarbe, Speichern der Wahl, Ausschalten, Serverausfall, PNG-Export ohne Gebäude.
// Aufruf: PORT=5180 node scripts/buildings.mjs <ausgabeordner>
import { kit, ev, idle } from './pagekit.mjs';
import { encodeTile } from './mvt.mjs';
import { ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const { check, open, done, errors } = await kit();

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
const project = {
  version: 1, name: 'Gebäude', basemap: 'sat', view: { center: ll(0, 20), zoom: 17.6 },
  roads: [{ id: 'ow', name: 'Hauptstraße', smooth: true, points: [ll(-90, 0), ll(90, 0)], profile: [S('a', 'sidewalk', 2.5), S('c', 'drive', 3.25, -1), S('d', 'drive', 3.25, 1), S('f', 'sidewalk', 2.5)] }],
};
const box = (x0, y0, x1, y1) => [ll(x0, y0), ll(x1, y0), ll(x1, y1), ll(x0, y1), ll(x0, y0)];
const HOUSES = [
  { ring: box(-60, 15, -30, 40), props: { render_height: 30, render_min_height: 0 } },
  { ring: box(10, 15, 40, 35), props: { render_height: 12, render_min_height: 0 } },
  { ring: box(-60, -40, -20, -15), props: { render_height: 20, render_min_height: 0, hide_3d: true } },
];

/** Gebäude-Server: TileJSON und Kacheln mit den Häusern oben; `fail` = Server kaputt */
const serve = (state) => async (page) => {
  await page.route(/tiles\.openfreemap\.org/, (route) => {
    const u = route.request().url();
    state.requests.push(u);
    if (state.fail) return route.fulfill({ status: 503, body: 'kaputt' });
    const m = /\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(u);
    if (!m) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/planet/test/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14, vector_layers: [{ id: 'building' }] }) });
    const [z, x, y] = m.slice(1).map(Number);
    route.fulfill({ status: 200, contentType: 'application/x-protobuf', body: encodeTile(z, x, y, 'building', HOUSES) });
  });
};

// ---- 0. Server fällt aus: einmal Hinweis, Editor läuft weiter ------------------------------------------------
const bad = { requests: [], fail: true };
const errCount = errors.length;
let { page } = await open(project, { before: serve(bad), storage: { 'streetlab.buildings': '1' } });
await page.waitForTimeout(2500);
const toasts = await page.locator('.toast').allTextContents();
const warn = toasts.filter((t) => t.includes('OpenFreeMap'));
check(warn.length === 1, `Serverausfall: ein Hinweis (${warn.join(' | ') || toasts.join(' | ')})`);
check((await ev(page, () => window.__streetlab.store.project.roads.length)) === 1 && errors.length === errCount, 'Editor läuft ohne Fehler weiter');
await page.close();

const state = { requests: [], fail: false };
({ page } = await open(project, { before: serve(state) }));
const look = () => ev(page, () => {
  const m = window.__streetlab.map;
  return { layer: !!m.getLayer('buildings-3d'), source: m.getSource('buildings')?.url ?? null, pitch: +m.getPitch().toFixed(1), bearing: +m.getBearing().toFixed(1), rotate: m.dragRotate.isEnabled(), on: window.__streetlab.buildings.visible };
});

// ---- 1. Standard: aus, kein Abruf -----------------------------------------------------------------
await idle(page);
let s = await look();
check(!s.on && !s.layer && !s.source && s.pitch === 0 && !s.rotate, 'standardmäßig aus: keine Ebene, Draufsicht, Drehen gesperrt');
check(state.requests.length === 0, 'ausgeschaltet: kein Abruf bei OpenFreeMap');

// ---- 2. Einschalten über die Seitenleiste -----------------------------------------------------------
await page.locator('#panel [data-action=buildings] .track').click();
await page.waitForTimeout(1000);
await idle(page);
s = await look();
check(s.on && s.layer && s.source === 'https://tiles.openfreemap.org/planet' && s.pitch === 55 && s.rotate, `eingeschaltet: Ebene, Quelle, Schrägansicht ${s.pitch}°, Drehen frei`);
check(state.requests.some((u) => u.endsWith('/planet')) && state.requests.some((u) => /\/14\/\d+\/\d+\.pbf$/.test(u)), `Kacheln geladen (${state.requests.length} Abrufe)`);
const hits = await ev(page, () => window.__streetlab.map.queryRenderedFeatures({ layers: ['buildings-3d'] }).map((f) => f.properties.render_height));
const heights = [...new Set(hits)].sort((a, b) => a - b);
check(JSON.stringify(heights) === '[12,30]', `Gebäude mit Höhe gezeichnet, „hide_3d“ ausgelassen (Höhen ${heights.join(', ')})`);
check(await page.locator('#panel [data-notice=buildings]').isVisible(), 'Hinweis auf Quelle und Drehen in der Seitenleiste');
const order = await ev(page, () => window.__streetlab.map.getStyle().layers.map((l) => l.id));
check(order.indexOf('buildings-3d') > order.indexOf('decor-active') && order.indexOf('buildings-3d') < order.indexOf('ambience-shade'), 'Gebäude über den Straßen, unter der Nacht-Abdunklung');
await page.screenshot({ path: `${out}/buildings-day.png` });

// Drehen mit rechter Maustaste
const c = await ev(page, () => { const r = document.getElementById('map').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
await page.mouse.move(c.x, c.y);
await page.mouse.down({ button: 'right' });
await page.mouse.move(c.x + 120, c.y, { steps: 8 });
await page.mouse.up({ button: 'right' });
await page.waitForTimeout(400);
s = await look();
check(Math.abs(s.bearing) > 5, `rechte Maustaste dreht die Ansicht (${s.bearing}°)`);

// Bearbeiten in der Schrägansicht: Straße auswählen per Klick
const road = await ev(page, (q) => { const p = window.__streetlab.map.project(q); const r = document.getElementById('map').getBoundingClientRect(); return { x: p.x + r.left, y: p.y + r.top }; }, ll(60, 0));
await page.mouse.click(road.x, road.y);
await page.waitForTimeout(300);
check((await ev(page, () => window.__streetlab.editor.selectedId)) === 'ow' || (await ev(page, () => !!window.__streetlab.editor.selectedId)), 'in der Schrägansicht lässt sich die Straße anklicken');
await page.keyboard.press('Escape');

// ---- 3. Nacht: dunklere Fassaden ------------------------------------------------------------------------
await page.click('#panel [data-action=daylight] button[data-value=night]');
await page.waitForTimeout(300);
const night = await ev(page, () => window.__streetlab.map.getPaintProperty('buildings-3d', 'fill-extrusion-color'));
check(night === 'rgb(58,65,87)', `nachts dunkle Fassaden (${night})`);
await idle(page);
await page.screenshot({ path: `${out}/buildings-night.png` });
await page.click('#panel [data-action=daylight] button[data-value=day]');
check((await ev(page, () => window.__streetlab.map.getPaintProperty('buildings-3d', 'fill-extrusion-color'))) === 'rgb(217,211,199)', 'am Tag helle Fassaden');

// ---- 4. Wahl bleibt; Ausschalten per Palette --------------------------------------------------------------
await page.reload();
await page.waitForFunction(() => window.__streetlab?.daylight);
await page.waitForTimeout(800);
s = await look();
check(s.on && s.layer && s.pitch === 55, 'nach Neuladen wieder an, Schrägansicht ohne Animation');
await page.keyboard.press('Control+k');
await page.keyboard.type('3d-gebäude');
await page.keyboard.press('Enter');
await page.waitForTimeout(900);
s = await look();
check(!s.on && !s.layer && !s.source && s.pitch === 0 && s.bearing === 0 && !s.rotate, 'Palette schaltet aus: Ebene und Quelle weg, Draufsicht genordet, Drehen gesperrt');
check((await ev(page, () => localStorage.getItem('streetlab.buildings'))) === '0', 'ausgeschaltet gespeichert');

await page.keyboard.press('Control+k');
await page.keyboard.type('3d-gebäude');
await page.keyboard.press('Enter');
await page.waitForTimeout(900);
await idle(page);
// ---- 5. PNG-Export ohne Gebäude (zuletzt: nach einem Download kein Neuladen mehr) ------------------------------
await page.click('#panel details[data-fold=export] summary');
await page.click('#panel [data-action=export-scale] button[data-value="1"]');
const before = state.requests.length;
const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#panel [data-action=export-png]')]);
await dl.path();
check(/\.png$/.test(dl.suggestedFilename()) && state.requests.length === before, `PNG-Export ohne Gebäude-Abrufe (${dl.suggestedFilename()})`);

await done();
