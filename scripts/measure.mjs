// Messwerkzeug (M): Strecke, Teillängen, Vorschau, Fläche, Fang an Knoten, Rücktaste, Doppelklick,
// Enter, Esc, keine Änderung am Projekt, nicht im Export.
// Aufruf: PORT=5180 node scripts/measure.mjs <ausgabeordner>
import { kit, ev, px } from './pagekit.mjs';
import { ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const { check, open, done } = await kit();

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
const project = {
  version: 1, name: 'Messen', basemap: 'sat', view: { center: ll(0, 20), zoom: 18 },
  roads: [{ id: 'ow', name: 'Ost-West', smooth: true, points: [ll(-70, 0), ll(70, 0)], profile: [S('a', 'sidewalk', 2.5), S('c', 'drive', 3.25, -1), S('d', 'drive', 3.25, 1), S('f', 'sidewalk', 2.5)] }],
};

const { page } = await open(project);
const mode = () => ev(page, () => window.__streetlab.editor.mode);
const result = () => ev(page, () => window.__streetlab.measure.result);
const shown = async () => ({
  cap: await page.locator('[data-measure=caption]').textContent(),
  len: await page.locator('[data-measure=length]').textContent(),
  area: await page.locator('[data-measure=area]').textContent(),
  info: await page.locator('[data-measure=info]').textContent(),
  visible: await page.locator('[data-dialog=measure]').isVisible(),
});
const click = async (x, y, opts) => {
  const q = await px(page, ll(x, y));
  await page.mouse.click(q.x, q.y, opts);
  await page.waitForTimeout(60);
};
const near = (a, b, eps = 0.05) => Math.abs(a - b) <= eps;
const netBefore = await ev(page, () => JSON.stringify(window.__streetlab.store.project.net));

// ---- 1. Einschalten: Dock, Taste, Anzeige ------------------------------------------------------------
await page.keyboard.press('m');
check((await mode()) === 'measure', 'Taste M wählt „Messen“');
check(await ev(page, () => document.querySelector('[data-tool=measure]').classList.contains('on')), 'Dock-Knopf „Messen“ ist an');
check((await page.locator('.mode-hint.show b').textContent()) === 'Messen', 'Modus-Hinweis zeigt „Messen“');
let s = await shown();
check(s.visible && s.len === 'Ersten Punkt setzen', `Anzeige wartet auf den ersten Punkt (${s.len})`);
check(await ev(page, () => !window.__streetlab.map.doubleClickZoom.isEnabled()), 'Doppelklick zoomt beim Messen nicht');

// ---- 2. Strecke mit Teillängen ------------------------------------------------------------------------
await click(-50, 20);
await click(50, 20);
let r = await result();
s = await shown();
// Klicks landen auf ganzen Pixeln (hier ~0,4 m): Länge muss zu den gesetzten Punkten passen
const flat = (a, b) => { const k = Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180); return Math.hypot((a[0] - b[0]) * 111320 * k, (a[1] - b[1]) * 111320); };
const pts = () => ev(page, () => window.__streetlab.measure['pts']);
let P = await pts();
check(r.points === 2 && near(r.length, flat(P[0], P[1]), 1e-6) && near(r.length, 100, 0.6), `zwei Punkte: 100 m (${r.length.toFixed(3)})`);
// Anzeige enthält die Vorschau zum Mauszeiger (steht noch auf dem zweiten Punkt)
check(s.cap === 'Strecke' && s.len === '100 m', `Anzeige „${s.cap} ${s.len}“`);
const labels = await ev(page, () => window.__streetlab.map.querySourceFeatures('measure').filter((f) => f.properties.part === 'label').map((f) => f.properties.text));
check(labels.includes('100 m'), `Teillänge an der Strecke (${labels.join(', ')})`);

// Vorschau beim Bewegen
const h = await px(page, ll(50, 60));
await page.mouse.move(h.x, h.y, { steps: 4 });
await page.waitForTimeout(100);
s = await shown();
check(s.len === '140 m' || s.len === '140,0 m', `Vorschau bis zum Mauszeiger: 140 m (${s.len})`);
const preview = await ev(page, () => window.__streetlab.map.querySourceFeatures('measure').some((f) => f.properties.part === 'line' && f.properties.preview));
check(preview, 'gestrichelte Vorschau-Linie zum Mauszeiger');

// ---- 3. Fläche: dritter Punkt, Klick auf den ersten Punkt ------------------------------------------------
await click(50, 60);
await click(-50, 20);
r = await result();
s = await shown();
const perim = 100 + 40 + Math.hypot(100, 40);
P = await pts();
const shoelace = (q) => { const o = q[0], k = Math.cos((o[1] * Math.PI) / 180); const v = q.map((p) => [(p[0] - o[0]) * 111320 * k, (p[1] - o[1]) * 111320]); let a = 0; for (let i = 0; i < v.length; i++) { const p = v[i], n = v[(i + 1) % v.length]; a += p[0] * n[1] - n[0] * p[1]; } return Math.abs(a) / 2; };
check(r.closed && r.done && near(r.area, shoelace(P), 0.5) && near(r.area, 2000, 25) && near(r.length, perim, 1.5), `Fläche geschlossen: ${r.area.toFixed(1)} m² (Punkte ergeben ${shoelace(P).toFixed(1)}), Umfang ${r.length.toFixed(2)} m`);
check(/^Fläche \d\.\d{3} m²$/.test(s.area) && s.cap === 'Umfang' && /^24\d m$/.test(s.len), `Anzeige „${s.cap} ${s.len} · ${s.area}“`);
check(await ev(page, () => window.__streetlab.map.querySourceFeatures('measure').some((f) => f.properties.part === 'area')), 'Fläche wird gefüllt gezeigt');
await page.screenshot({ path: `${out}/measure-area.png` });

// ---- 4. Nächster Klick beginnt neu; Fang am Knoten ---------------------------------------------------------
const n0 = await px(page, ll(-70, 0));
await page.mouse.click(n0.x + 4, n0.y - 3);
await page.waitForTimeout(60);
r = await result();
const p0 = await ev(page, () => window.__streetlab.measure['pts'][0]);
const node = await ev(page, () => Object.values(window.__streetlab.store.project.net.nodes).map((n) => n.pos).sort((a, b) => a[0] - b[0])[0]);
check(r.points === 1 && !r.closed && p0[0] === node[0] && p0[1] === node[1], 'neuer Klick beginnt neu und rastet am Straßenende ein');
await click(70, 0);
r = await result();
check(near(r.length, 140, 0.01), `Knoten zu Knoten = Straßenlänge 140 m (${r.length.toFixed(3)})`);

// ---- 5. Rücktaste, Doppelklick, Enter ----------------------------------------------------------------------------
await page.keyboard.press('Backspace');
r = await result();
check(r.points === 1 && (await ev(page, () => window.__streetlab.store.project.roads.length)) === 1, 'Rücktaste nimmt den letzten Punkt zurück (Straße bleibt)');
const z0 = await ev(page, () => window.__streetlab.map.getZoom());
await click(0, 30);
const d = await px(page, ll(30, 30));
await page.mouse.dblclick(d.x, d.y);
await page.waitForTimeout(400);
r = await result();
const z1 = await ev(page, () => window.__streetlab.map.getZoom());
check(r.done && r.points === 3 && near(r.length, Math.hypot(70, 30) + 30, 0.6), `Doppelklick beendet ohne doppelten Punkt (${r.points} Punkte, ${r.length.toFixed(2)} m)`);
check(Math.abs(z1 - z0) < 1e-6, 'Doppelklick zoomt nicht');
await click(-30, 40);
await click(-30, 50);
await page.keyboard.press('Enter');
r = await result();
check(r.done && r.points === 2 && near(r.length, 10, 0.6), 'Enter beendet die Messung');
// Rücktaste bei fertiger Messung ändert nichts
await page.keyboard.press('Backspace');
check((await result()).points === 2, 'Rücktaste nach dem Beenden lässt die Messung stehen');
await page.click('[data-action=measure-new]');
check((await result()).points === 0, 'Knopf „Neu“ leert die Messung');

// ---- 6. Esc beendet, nichts bleibt zurück, Projekt unverändert -------------------------------------------------------
await click(0, 40);
await page.keyboard.press('Escape');
s = await shown();
const left = await ev(page, () => window.__streetlab.map.querySourceFeatures('measure').length);
check((await mode()) === 'select' && !s.visible && left === 0, 'Esc beendet: Anzeige und Linien weg');
check(await ev(page, () => window.__streetlab.map.doubleClickZoom.isEnabled()), 'Doppelklick-Zoom wieder an');
const netAfter = await ev(page, () => JSON.stringify(window.__streetlab.store.project.net));
check(netAfter === netBefore, 'Messen ändert das Projekt nicht');
check(!(await ev(page, () => window.__streetlab.store.canUndo)), 'kein Rückgängig-Schritt durchs Messen');

// ---- 7. Auswahl: Rücktaste löscht beim Messen keine Straße ---------------------------------------------------------
const road = await px(page, ll(0, 0));
await page.mouse.click(road.x, road.y);
await page.waitForTimeout(200);
const sel = await ev(page, () => window.__streetlab.editor.selectedId);
await page.click('[data-tool=measure]');
await page.keyboard.press('Backspace');
await page.waitForTimeout(200);
check(sel && (await ev(page, () => window.__streetlab.store.project.roads.length)) === 1 && (await mode()) === 'measure', 'Werkzeug per Dock; Rücktaste löscht die vorher gewählte Straße nicht');
await page.click('[data-tool=measure]');
check((await mode()) === 'select', 'zweiter Dock-Klick beendet');

// ---- 8. Palette, Ebenen nicht im Export ---------------------------------------------------------------------------------
await page.keyboard.press('Control+k');
await page.keyboard.type('messen');
await page.keyboard.press('Enter');
check((await mode()) === 'measure', 'Befehlspalette „Messen“');
await page.keyboard.press('Escape');
const ids = await ev(page, () => window.__streetlab.map.getStyle().layers.filter((l) => l.source === 'measure').map((l) => l.id));
check(ids.length === 5 && ids.every((id) => id.startsWith('draft-')), `Messebenen sind Entwurfsebenen (${ids.join(', ')})`);

// ---- 9. Große Längen und Flächen lesbar (Punkte exakt gesetzt) ----------------------------------------------------------
await page.keyboard.press('m');
await ev(page, (q) => {
  const m = window.__streetlab.measure;
  m['pts'] = q;
  m['closed'] = true;
  m['done'] = true;
  m['draw']();
}, [ll(-1500, -1000), ll(1500, -1000), ll(1500, 1000)]);
s = await shown();
check(s.len === '8,61 km' && /^Fläche 300,0\d ha$/.test(s.area), `große Werte: ${s.len} · ${s.area}`);
await ev(page, (q) => {
  const m = window.__streetlab.measure;
  m['pts'] = q;
  m['closed'] = false;
  m['draw']();
}, [ll(0, 0), ll(12.34, 0)]);
s = await shown();
check(s.len === '12,3 m' && s.area === '', `kurze Strecke mit Dezimalstelle: ${s.len}`);
await page.keyboard.press('Escape');
await page.close();
await done();
