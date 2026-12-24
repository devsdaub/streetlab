// Straßennamen: Beschriftung entlang der Straße mit eigener Schrift (ohne Schriftserver),
// gleiche Namen zusammengefasst, Platzhalternamen ausgelassen, Schalter, Nachführen beim Bearbeiten.
// Aufruf: PORT=5180 node scripts/labels.mjs <ausgabeordner>
import { kit, ev, idle } from './pagekit.mjs';
import { ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const { check, open, done } = await kit();

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
const prof = () => [S('a', 'sidewalk', 2.5), S('b', 'drive', 3.25, -1), S('c', 'drive', 3.25, 1), S('d', 'sidewalk', 2.5)];
const road = (id, name, pts) => ({ id, name, smooth: false, points: pts.map(([x, y]) => ll(x, y)), profile: prof() });
const named = {
  version: 1, name: 'Beschriftung', basemap: 'sat', view: { center: ll(0, 0), zoom: 17.2 },
  roads: [
    road('k1', 'Königstraße', [[-220, 0], [0, 0]]),
    road('k2', 'Königstraße', [[0, 0], [220, 0]]),
    road('s1', 'Schloßstraße', [[0, -160], [0, 0]]),
    road('s2', 'Schloßstraße', [[0, 0], [0, 160]]),
    road('g', 'Straße 3', [[-220, 90], [220, 90]]),
    road('l', 'Lange Gasse', [[-200, -120], [-60, -60]]),
  ],
};

const requests = [];
let { page } = await open(named, { before: (p) => p.on('request', (r) => requests.push(r.url())) });
await idle(page);
await page.waitForTimeout(500);

// ---- 1. Zusammenfassen und Auslassen ----------------------------------------------------------
const lines = await ev(page, () => window.__streetlab.labels.lines.map((f) => ({ name: f.properties.name, n: f.geometry.coordinates.length })));
const names = lines.map((l) => l.name).sort();
check(JSON.stringify(names) === JSON.stringify(['Königstraße', 'Lange Gasse', 'Schloßstraße']), `je Name eine Linie, Platzhalter „Straße 3“ ausgelassen (${names.join(', ')})`);
const koenig = lines.find((l) => l.name === 'Königstraße');
check(koenig && koenig.n === 3, `Königstraße aus zwei Straßen zu einer Linie verbunden (${koenig?.n} Punkte)`);

// ---- 2. Gezeichnet: Symbole in der Karte, Schrift aus dem Browser -----------------------------
const rendered = await ev(page, () => [...new Set(window.__streetlab.map.queryRenderedFeatures({ layers: ['street-labels'] }).map((f) => f.properties.name))].sort());
check(rendered.includes('Königstraße') && rendered.includes('Schloßstraße') && !rendered.includes('Straße 3'), `beschriftet: ${rendered.join(', ')}`);
const ranges = await ev(page, () => window.__streetlab.labels.glyphRanges);
check(ranges >= 1, `Glyphen im Browser erzeugt (${ranges} Bereich(e), inkl. ß und ö)`);
check(!requests.some((u) => !u.startsWith('http://localhost') && /glyph|\.pbf|\/\d+-\d+$/.test(u)), 'kein Abruf von Glyphenservern');
await page.screenshot({ path: `${out}/labels.png` });

// ---- 3. Schalter: aus, Neuladen merkt es sich, wieder an ---------------------------------------
await page.locator('#panel [data-action=labels] .track').click();
await page.waitForTimeout(200);
const off = await ev(page, () => [window.__streetlab.map.getLayoutProperty('street-labels', 'visibility'), localStorage.getItem('streetlab.labels'), window.__streetlab.labels.visible]);
check(off[0] === 'none' && off[1] === '0' && off[2] === false, `Schalter „Straßennamen“ blendet aus (${off.join(', ')})`);
await page.reload();
await page.waitForFunction(() => window.__streetlab?.daylight);
await page.waitForTimeout(500);
const afterReload = await ev(page, () => [window.__streetlab.map.getLayoutProperty('street-labels', 'visibility'), document.querySelector('#panel [data-action=labels] input').checked]);
check(afterReload[0] === 'none' && afterReload[1] === false, 'nach Neuladen bleibt es aus');
await page.keyboard.press('Control+k');
await page.keyboard.type('straßennamen');
await page.keyboard.press('Enter');
await page.waitForTimeout(300);
const on = await ev(page, () => [window.__streetlab.map.getLayoutProperty('street-labels', 'visibility'), document.querySelector('#panel [data-action=labels] input').checked]);
check(on[0] === 'visible' && on[1] === true, 'Befehlspalette „Straßennamen ein/aus“ schaltet wieder an, Seitenleiste folgt');

// ---- 4. Nachführen: umbenennen, Rückgängig ------------------------------------------------------
await ev(page, () => {
  const { store, net } = window.__streetlab;
  const id = store.project.roads.find((r) => r.name === 'Lange Gasse').id;
  store.edit((n) => net.setCorridorProps(n, id, { name: 'Kurze Gasse' }), { reason: 'props' });
});
await page.waitForTimeout(600);
let now = await ev(page, () => window.__streetlab.labels.lines.map((f) => f.properties.name).sort());
check(now.includes('Kurze Gasse') && !now.includes('Lange Gasse'), `Umbenennen erscheint in der Beschriftung (${now.join(', ')})`);
await ev(page, () => window.__streetlab.store.undo());
await page.waitForTimeout(600);
now = await ev(page, () => window.__streetlab.labels.lines.map((f) => f.properties.name).sort());
check(now.includes('Lange Gasse'), 'Rückgängig stellt den Namen wieder her');

// Entwurfs- und Werkzeugebenen liegen über den Namen, Namen über den Straßen
const order = await ev(page, () => window.__streetlab.map.getStyle().layers.map((l) => l.id));
const at = (id) => order.indexOf(id);
check(at('street-labels') > at('surfaces-0') && at('street-labels') < at('draft-surfaces') && at('street-labels') > at('decor-active'), 'Ebenenfolge: Straßen < Namen < Entwurf');
await page.close();

// ---- 5. Export-Stil enthält die Schrift (PNG-Export nutzt dasselbe Protokoll) ---------------------
({ page } = await open(named));
const glyphs = await ev(page, () => window.__streetlab.map.getStyle().glyphs);
check(glyphs === 'slfont://{fontstack}/{range}', `Kartenstil nutzt eigene Glyphen (${glyphs})`);
await page.close();

await done();
