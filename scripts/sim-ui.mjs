// Bedienung der Simulation im Browser: Seitenleiste (Start, Uhr, Zeitraffer, Vorspulen, Nachfrage,
// Ganglinie, Zählwerte, Gebiete, Verkehrslage), Zufahrt anklicken und einstellen, Signalprogramm
// und Grüne Welle im Kreuzungseditor, Neu beginnen, Beenden. Aufruf: PORT=… node scripts/sim-ui.mjs <ordner>
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { ll } from './scenes.mjs';
const out = process.argv[2] ?? process.env.TEMP;
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
await offline(page); // keine echten Kachel-Abrufe
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !m.location().url.includes('favicon') && errors.push(m.text()));
let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));

// Hauptstraße mit drei Ampeln, Querstraßen mit Vorfahrt
let n = 0;
const St = (type, width, dir = 1) => ({ id: 'u' + n++, type, width, dir, lineRight: 'auto' });
const prof = () => [St('sidewalk', 2.5), St('drive', 3.25, -1), St('drive', 3.25, 1), St('sidewalk', 2.5)];
const xs = [0, 200, 400];
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
const project = {
  version: 1, name: 'Simulation', basemap: 'none', view: { center: ll(200, 0), zoom: 16.4 },
  roads: [
    { id: 'haupt', name: 'Hauptstraße', profile: prof(), points: [[-200, 0], ...xs.map((x) => [x, 0]), [600, 0]].map(([x, y]) => ll(x, y)) },
    ...xs.map((x, i) => ({ id: 'q' + i, name: 'Querstraße ' + (i + 1), profile: prof(), points: [ll(x, -150), ll(x, 0), ll(x, 150)] })),
  ],
  junctions: Object.fromEntries(xs.map((x) => [key(ll(x, 0)), { kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: false, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 }])),
};
await page.addInitScript((p) => { if (!sessionStorage.getItem('geladen')) { localStorage.setItem('streetlab.project.v1', JSON.stringify(p)); sessionStorage.setItem('geladen', '1'); } }, project);
await page.goto(`http://localhost:${process.env.PORT ?? 5180}/`);
await page.waitForFunction(() => window.__streetlab?.sim);
await page.waitForTimeout(1500);
const S = () => page.evaluate(() => window.__streetlab.sim.stats);
const settings = () => page.evaluate(() => window.__streetlab.store.project.sim ?? {});
const sidebar = page.locator('#panel');

// ---- Start und Uhr ----
await page.click('[data-action=sim-toggle]');
await page.waitForFunction(() => window.__streetlab.sim.stats?.vehicles > 0, null, { timeout: 10000 });
const clock = await page.locator('#sim-clock').innerText();
check(/^0?6:0\d/.test(clock) && clock.includes('Werktag'), `Uhr zeigt Startzeit: „${clock.replace(/\n/g, ' ')}“`);
const s0 = await S();
check(s0.vehicles > 3, `mit Verkehr begonnen: ${s0.vehicles} Fahrzeuge sofort im Netz`);
await page.waitForTimeout(1500);
check((await page.evaluate(() => window.__streetlab.sim.layer.drawn)) > 3, 'Fahrzeuge als WebGL-Ebene gezeichnet');

// ---- Zeitraffer ----
await page.click('[data-action=sim-speed] button[data-value="60"]');
const t0 = (await S()).time;
await page.waitForTimeout(3000);
const t1 = (await S()).time;
check(t1 - t0 > 90, `60×: in 3 s ${(t1 - t0).toFixed(0)} s simuliert`);
await page.click('[data-action=sim-speed] button[data-value="1"]');

// ---- Vorspulen ----
const before = (await S()).time;
await page.click('[data-action=sim-ff15]');
await page.waitForFunction(() => window.__streetlab.sim.progress === null, null, { timeout: 60000 });
await page.waitForTimeout(600);
const after = await S();
check(after.time - before >= 899, `+15 min vorgespult (${before.toFixed(0)} → ${after.time.toFixed(0)} s)`);
check(/0?6:[1-3]\d/.test(await page.locator('#sim-clock').innerText()), `Uhr nach dem Vorspulen: ${await page.locator('#sim-clock').innerText()}`);
check((await page.locator('#sim-charts svg').count()) === 4, 'vier Verlaufsdiagramme');
check(/Durchsatz/.test(await page.locator('#sim-stats').innerText()) && after.arrived > 20, `Kennzahlen: ${after.arrived} angekommen, ${Math.round(after.throughput)} Kfz/h`);

// ---- Verkehrslage ----
const vis = () => page.evaluate(() => window.__streetlab.map.getLayoutProperty('sim-traffic', 'visibility'));
check((await vis()) === 'visible', 'Verkehrslage sichtbar');
await page.locator('[data-action=sim-overlay]').click();
check((await vis()) === 'none', 'Verkehrslage ausblendbar');
await page.locator('[data-action=sim-overlay]').click();
check((await page.evaluate(() => window.__streetlab.map.querySourceFeatures('sim-traffic').length)) > 5, 'Linien je Straßenabschnitt');

// ---- Nachfrage ----
await page.selectOption('[data-action=sim-profile]', 'wochenende');
check((await settings()).profile === 'wochenende', 'Tagesgang auf Wochenende');
await page.selectOption('[data-action=sim-profile]', 'werktag');
const demandSlider = page.locator('.sim-demand .field', { hasText: 'Gesamtmenge' }).locator('input[type=range]');
await demandSlider.evaluate((el) => { el.value = '1.5'; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); });
check((await settings()).demand === 1.5, 'Gesamtmenge 150 %');
const d0 = (await S()).demand;
await page.waitForTimeout(800);
const d1 = (await S()).demand;
check(d1 > d0 * 1.2 || d1 > 50, `Nachfrage in der Simulation übernommen (${Math.round(d0)} → ${Math.round(d1)} Kfz/h)`);

// ---- Zufahrt anklicken und einstellen ----
const entry = await page.evaluate(() => {
  const v = window.__streetlab.sim, m = window.__streetlab.map;
  const e = v.entries.find((x) => x.id === 'haupt:a') ?? v.entries[0];
  m.jumpTo({ center: e.lngLat, zoom: 17.5 });
  const p = m.project(e.lngLat);
  return { id: e.id, x: p.x, y: p.y };
});
await page.waitForTimeout(500);
await page.mouse.click(entry.x, entry.y);
await page.waitForTimeout(400);
const dock = page.locator('.sim-entry');
check((await dock.count()) === 1 && (await dock.innerText()).includes('Hauptstraße'), `Zufahrt ${entry.id} angeklickt: Editor offen`);
await dock.locator('.field', { hasText: 'Spitzenstunde' }).locator('input[type=range]').evaluate((el) => { el.value = '1500'; el.dispatchEvent(new Event('change')); });
check((await settings()).entries?.[entry.id]?.flow === 1500, 'eigene Menge gespeichert');
await page.waitForTimeout(900);
const e1 = await page.evaluate((id) => window.__streetlab.sim.entries.find((x) => x.id === id), entry.id);
check(e1.demand > 1000, `Simulation nutzt die neue Menge (${Math.round(e1.demand)} Kfz/h jetzt)`);
await page.screenshot({ path: `${out}/sim-ui-entry.png` });
await page.locator('[data-action=entry-reset]').click();
check((await settings()).entries?.[entry.id] === undefined, 'Zufahrt auf Vorgabe zurückgesetzt');
await page.keyboard.press('Escape');

// ---- Zählwerte laden ----
const csv = 'zufahrt;stunde;kfz_h\nhaupt:a;6;900\nhaupt:a;7;1200\nQuerstraße 2;6;300\nGibtsnicht;6;5\n';
await page.setInputFiles('[data-action=sim-counts-file]', { name: 'zaehlung.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
await page.waitForTimeout(500);
const msg = await page.locator('#sim-import-msg').innerText().catch(() => '');
await page.screenshot({ path: `${out}/sim-ui-import.png` });
const sc = await settings();
check(sc.entries?.['haupt:a']?.counts?.[7] === 1200 && sc.entries?.['q1:a']?.counts?.[6] === 300, 'Zählwerte den Zufahrten zugeordnet (ID und Straßenname)');
check(/nicht gefunden: Gibtsnicht/.test(msg) || /Gibtsnicht/.test(msg), `Meldung: ${msg}`);
await page.waitForTimeout(900);
check((await page.evaluate(() => window.__streetlab.sim.entries.find((x) => x.id === 'haupt:a').counted)), 'Simulation rechnet mit der Zählung');
await page.locator('[data-action=sim-counts-clear]').click();
check(!Object.values((await settings()).entries ?? {}).some((e) => e.counts), 'Zählwerte entfernt');

// ---- Gebiet ----
await page.locator('[data-action=sim-area-add]').click();
await page.waitForTimeout(300);
check((await settings()).areas?.length === 1, 'Gebiet angelegt');
check((await page.evaluate(() => window.__streetlab.map.querySourceFeatures('sim-areas').length)) >= 1, 'Gebiet auf der Karte');

// ---- Signalprogramm im Kreuzungseditor ----
// Koordinaten-Schlüssel der Szene → Knoten-ID im Netz
const nodeKey = await page.evaluate((k) => Object.values(window.__streetlab.store.project.net.nodes).find((n) => `${n.pos[0].toFixed(8)},${n.pos[1].toFixed(8)}` === k)?.id, Object.keys(project.junctions)[1]);
await page.evaluate((k) => window.__streetlab.editor.selectNode(k), nodeKey);
await page.waitForTimeout(400);
const sig = page.locator('[data-signal]');
check((await sig.count()) === 1, 'Signalprogramm im Kreuzungseditor');
check((await sig.locator('.field').count()) >= 3, `Phasen mit Grünzeiten (${(await sig.locator('.field').count()) - 1} Regler)`);
await sig.locator('[data-action=signal-mode] button[data-value="geschuetzt"]').click();
await page.waitForTimeout(300);
const plans = async () => (await settings()).signals ?? {};
let pl = await plans();
check(Object.values(pl).some((p) => p.mode === 'geschuetzt'), 'Linksabbieger geschützt gespeichert');
check((await page.locator('[data-signal] .sim-band-row').count()) === 4, 'Phasenband mit 4 Phasen');
const green = page.locator('[data-signal] .field').first().locator('input[type=range]');
await green.evaluate((el) => { el.value = '33'; el.dispatchEvent(new Event('change')); });
pl = await plans();
check(Object.values(pl).some((p) => p.greens?.[0] === 33), 'Grünzeit Phase 1 = 33 s');
await page.screenshot({ path: `${out}/sim-ui-signal.png` });
// Grüne Welle entlang der Hauptstraße
const waveRow = page.locator('[data-signal] .row', { hasText: 'Hauptstraße · nach Ost' });
await waveRow.locator('[data-action=green-wave]').first().click();
await page.waitForTimeout(300);
pl = await plans();
const offsets = Object.values(pl).map((p) => p.offset).filter((o) => o !== undefined);
check(offsets.length === 3, `Grüne Welle: Versatz an ${offsets.length} Ampeln (${offsets.join(', ')} s)`);
check(/3 Ampeln/.test(await page.locator('#sim-wave-msg').innerText()), 'Meldung zur Grünen Welle');
await page.locator('[data-signal] [data-action=signal-reset]').click();
check(Object.keys(await plans()).length === 2, 'Signalprogramm eines Knotens zurückgesetzt');
await page.evaluate(() => window.__streetlab.editor.select(null));
await page.waitForTimeout(300);

// ---- Neu beginnen, Beenden ----
await page.locator('[data-action=sim-restart]').click();
await page.waitForTimeout(1200);
const r = await S();
check(r && r.time < 30, `neu begonnen (Zeit ${r?.time.toFixed(0)} s)`);
await page.screenshot({ path: `${out}/sim-ui-panel.png` });
await page.locator('[data-action=sim-stop]').click();
await page.waitForTimeout(300);
check(!(await page.evaluate(() => window.__streetlab.sim.active)) && !(await page.evaluate(() => !!window.__streetlab.map.getLayer('sim-vehicles'))), 'beendet, Ebenen entfernt');
// Einstellungen bleiben nach Neuladen
await page.reload();
await page.waitForFunction(() => window.__streetlab?.sim);
await page.waitForTimeout(1200);
const kept = await settings();
check(kept.demand === 1.5 && kept.areas?.length === 1 && Object.keys(kept.signals ?? {}).length === 2, 'Einstellungen nach Neuladen erhalten');
check(!errors.length, `keine Fehler im Browser${errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''}`);
void sidebar;
await browser.close();
process.exit(failed ? 1 : 0);
