// Bedientest „Bestand übernehmen“: Werkzeug wählen, Bereich mit dem Lasso umfahren, in Kacheln
// übernehmen (Fortschritt als Kachelraster und Balken), abbrechen, fortsetzen, rückgängig,
// zweiter Import ohne Dubletten (aus dem Zwischenspeicher), Wartezeit bei überlastetem Server.
// Overpass wird auf die gespeicherten Stuttgarter Daten umgeleitet (kein Netz nötig) und liefert
// je Abfrage nur, was im angefragten Rechteck liegt.
// Aufruf: PORT=<port> node scripts/osm-import.mjs <ausgabeordner>
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { readFileSync } from 'node:fs';
import { boxOfQuery, indexData, overpass } from './overpass-emu.mjs';
const out = process.argv[2] ?? '.';
const idx = indexData(JSON.parse(readFileSync(new URL('fixtures/osm-stuttgart.json', import.meta.url), 'utf8')));
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await offline(page); // keine echten Kachel-Abrufe
const errors = [];
let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/Kachel|Failed to load resource/.test(m.text()) && errors.push(m.text()));
let queries = 0;
/** Antwortzeit des umgeleiteten Servers (ms) — lang genug, um den Fortschritt zu sehen */
let delay = 1200;
/** so viele der nächsten Abfragen mit 429 beantworten */
let busy = 0;
/** eine Kachel (die erste angefragte) scheitert dauerhaft mit 504 */
let failing = false, failKey = null;
await page.route(/overpass/, async (route) => {
  queries++;
  if (busy > 0) {
    busy--;
    return route.fulfill({ status: 429, headers: { 'Retry-After': '1' }, body: 'rate limited' }).catch(() => {});
  }
  const box = boxOfQuery(route.request().postData());
  if (failing) {
    failKey ??= JSON.stringify(box);
    if (failKey === JSON.stringify(box)) return route.fulfill({ status: 504, body: 'timeout' }).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, delay));
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(box ? overpass(idx, box) : { elements: [] }) }).catch(() => {});
});
const p = { version: 1, name: 'Import-Test', roads: [], basemap: 'none', view: { center: [9.1705, 48.7795], zoom: 17 } };
await page.addInitScript((p) => {
  // nur beim ersten Laden: Projekt setzen, Zwischenspeicher leeren
  if (sessionStorage.getItem('init')) return;
  sessionStorage.setItem('init', '1');
  localStorage.clear();
  indexedDB.deleteDatabase('streetlab');
  indexedDB.deleteDatabase('streetlab-osm');
  localStorage.setItem('streetlab.project.v1', JSON.stringify(p));
}, p);
await page.goto(`http://localhost:${process.env.PORT ?? 5180}/`);
await page.waitForFunction(() => window.__streetlab?.editor);
await page.waitForTimeout(800);

const px = (q) => page.evaluate((q) => { const s = window.__streetlab.map.project(q); const r = document.getElementById('map').getBoundingClientRect(); return { x: s.x + r.left, y: s.y + r.top }; }, q);
const roads = () => page.evaluate(() => window.__streetlab.store.project.roads.length);
const corridors = () => page.evaluate(() => Object.keys(window.__streetlab.store.project.net.corridors).length);
const mode = () => page.evaluate(() => window.__streetlab.editor.mode);
const tileStates = () => page.evaluate(() => (window.__streetlab.map.getSource('import-tiles')._data?.features ?? []).map((f) => f.properties.state));
/** Straßenzüge mit gleichem Verlauf (Dubletten) */
const duplicates = () =>
  page.evaluate(() => {
    const net = window.__streetlab.store.project.net;
    const key = (c) => {
      const pts = [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos].map((q) => q.map((v) => v.toFixed(6)).join(','));
      const f = pts.join(';'), b = pts.slice().reverse().join(';');
      return f < b ? f : b;
    };
    const keys = Object.values(net.corridors).map(key);
    return keys.length - new Set(keys).size;
  });
const netOk = () =>
  page.evaluate(() => {
    const net = window.__streetlab.store.project.net;
    return Object.values(net.corridors).every((c) => net.nodes[c.a] && net.nodes[c.b]);
  });
const center = await page.evaluate(() => window.__streetlab.map.getCenter().toArray());
const M = 111320, kx = Math.cos((center[1] * Math.PI) / 180);
/** Lasso: unregelmäßige Form (Ellipse mit Delle) mit dem Radius r Metern um die Mitte umfahren */
const lasso = async (r) => {
  const pts = [];
  for (let k = 0; k <= 48; k++) {
    const a = (k / 48) * 2 * Math.PI;
    const rr = r * (1 - 0.35 * Math.max(0, Math.cos(a - 1)) ** 4); // Einbuchtung
    pts.push(await px([center[0] + (rr * 1.3 * Math.cos(a)) / (M * kx), center[1] + (rr * Math.sin(a)) / M]));
  }
  await page.mouse.move(pts[0].x, pts[0].y);
  await page.mouse.down();
  for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 2 });
  await page.mouse.up();
};

await page.keyboard.press('b');
check((await mode()) === 'import', 'Taste B wählt das Werkzeug');

await lasso(4);
check(!(await page.$('[data-dialog="osm-import"]')), 'winziges Lasso öffnet keinen Dialog');

await lasso(140);
const after = await page.evaluate(() => window.__streetlab.map.getCenter().toArray());
check(Math.abs(after[0] - center[0]) < 1e-9 && Math.abs(after[1] - center[1]) < 1e-9, 'Umfahren verschiebt die Karte nicht');
check(!!(await page.$('[data-dialog="osm-import"]')), 'Dialog nach dem Umfahren');
check(!(await page.$('[data-hint="large"]')), 'kleiner Bereich: kein Hinweis auf lange Dauer');
const ring = await page.evaluate(() => window.__streetlab.map.getSource('import-box')._data.features[0].geometry);
check(ring.type === 'Polygon' && ring.coordinates[0].length > 12, `Lasso als Fläche mit ${ring.coordinates[0].length} Punkten`);
await page.screenshot({ path: `${out}/osm-import-1-lasso.png` });

// Abbrechen während des Ladens der ersten Kachel: nichts wird übernommen
delay = 2500;
await page.click('[data-action="osm-run"]');
await page.waitForTimeout(300);
check(!!(await page.$('[data-dialog="osm-progress"] .progress-fill.waiting')), 'Fortschrittsbalken wartet auf den Server');
const states0 = await tileStates();
check(states0.length >= 1 && states0.includes('load'), `Kachelraster auf der Karte (${states0.length} Kacheln, ${states0.filter((s) => s === 'load').length} lädt)`);
await page.click('[data-action="osm-cancel"]');
await page.waitForTimeout(3000);
check((await mode()) === 'select' && (await roads()) === 0 && !(await page.$('[data-dialog="osm-done"]')), 'Abbrechen während des Ladens übernimmt nichts');
check(!(await tileStates()).length, 'Kachelraster nach dem Abbrechen verschwunden');

// richtig übernehmen
delay = 600;
queries = 0;
await page.keyboard.press('b');
await lasso(140);
await page.click('[data-action="osm-run"]');
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/osm-import-2-fortschritt.png` });
await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 60000 });
const n = await roads();
const tilesUsed = queries;
check(n > 15, `übernommen: ${n} Straßen (Abfragen: ${queries})`);
check((await mode()) === 'select', 'danach wieder Auswählen');
check(!(await tileStates()).length, 'Kachelraster nach dem Import verschwunden');
check(await netOk(), 'Netz in Ordnung (alle Straßenzüge an Knoten)');
check((await duplicates()) === 0, 'keine Dubletten');
// alle Punkte innerhalb der umfahrenen Ellipse (Lasso in Pixel gerundet: 1 m Spielraum)
const pts = await page.evaluate(() => window.__streetlab.store.project.roads.flatMap((r) => r.points));
const outside = pts.filter(([x, y]) => Math.hypot(((x - center[0]) * M * kx) / 1.3, (y - center[1]) * M) > 141);
check(!outside.length, `alle Punkte liegen im Lasso${outside.length ? ` (${outside.length} außerhalb)` : ''}`);
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/osm-import-3-ergebnis.png` });

await page.keyboard.press('Control+z');
await page.waitForTimeout(500);
check((await roads()) === 0, 'Strg+Z nimmt den ganzen Import zurück');
await page.keyboard.press('Control+y');
await page.waitForTimeout(500);
check((await roads()) === n, 'Strg+Y stellt ihn wieder her');

// derselbe Bereich noch einmal: keine Dubletten, Daten aus dem Zwischenspeicher
queries = 0;
const before = await corridors();
await page.keyboard.press('b');
await lasso(140);
await page.click('[data-action="osm-run"]');
await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 60000 });
check(queries === 0, `zweiter Import ohne Abfrage (aus dem Zwischenspeicher, ${queries} Abfragen)`);
check((await corridors()) === before && (await duplicates()) === 0, `zweiter Import ändert nichts (${before} → ${await corridors()} Straßenzüge)`);
const already = await page.$eval('[data-dialog="osm-done"]', (x) => x.textContent).catch(() => '');
check(/schon im Projekt/.test(already), 'Hinweis: alles schon vorhanden');
await page.keyboard.press('Control+z');
await page.waitForTimeout(500);
check((await roads()) === 0, 'leer für den nächsten Versuch');

// größerer Bereich in mehreren Kacheln: Teile erscheinen sofort, Abbrechen behält sie
await page.evaluate(() => indexedDB.deleteDatabase('streetlab-osm'));
delay = 900;
queries = 0;
await page.evaluate((c) => { window.__streetlab.map.jumpTo({ center: c, zoom: 16 }); }, center);
await page.waitForTimeout(300);
await page.keyboard.press('b');
await lasso(300);
const many = (await page.evaluate(() => window.__streetlab.map.getSource('import-box')._data.features[0].geometry.coordinates[0].length)) > 12;
await page.click('[data-action="osm-run"]');
await page.waitForFunction(() => window.__streetlab.store.project.roads.length > 0, null, { timeout: 30000 });
const early = await roads();
const states = await tileStates();
check(states.length >= 4 && !!(await page.$('[data-dialog="osm-progress"]')), `Teile erscheinen während des Imports (${early} Straßen, ${states.filter((s) => s === 'done').length} von ${states.length} Kacheln fertig)`);
check(states.some((s) => s === 'wait' || s === 'load'), 'Kachelraster zeigt wartende/ladende Kacheln');
await page.screenshot({ path: `${out}/osm-import-4-kacheln.png` });
await page.click('[data-action="osm-cancel"]');
await page.waitForTimeout(500);
const kept = await roads();
check(many && kept >= early && (await page.$('[data-dialog="osm-done"][data-status="cancelled"]')), `Abbrechen behält Übernommenes (${kept} Straßen)`);
check(await netOk(), 'Netz nach dem Abbrechen in Ordnung');
// fortsetzen: der Rest kommt dazu, nichts doppelt
await page.click('[data-action="osm-retry"]');
await page.waitForSelector('[data-dialog="osm-done"][data-status="done"]', { timeout: 90000 });
const full = await roads();
check(full > kept && (await duplicates()) === 0 && (await netOk()), `fortgesetzt: ${full} Straßen, keine Dubletten`);
await page.screenshot({ path: `${out}/osm-import-5-gross.png` });
await page.keyboard.press('Control+z');
await page.keyboard.press('Control+z');
await page.waitForTimeout(500);
check((await roads()) === 0, 'zwei Strg+Z: Fortsetzung und abgebrochener Teil zurück');

await page.evaluate((c) => { window.__streetlab.map.jumpTo({ center: c, zoom: 17 }); }, center);
await page.waitForTimeout(300);

// Server überlastet: 429 mit Retry-After, danach geht es weiter
await page.evaluate(() => indexedDB.deleteDatabase('streetlab-osm'));
busy = 1;
delay = 300;
queries = 0;
await page.keyboard.press('b');
await lasso(140);
await page.click('[data-action="osm-run"]');
await page.waitForFunction(() => /ausgelastet/.test(document.querySelector('[data-dialog="osm-progress"] [data-status="loading"]')?.textContent ?? ''), null, { timeout: 10000 }).then(
  () => check(true, 'Hinweis „Server ausgelastet“ während der Wartezeit'),
  () => check(false, 'Hinweis „Server ausgelastet“ während der Wartezeit'),
);
await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 60000 });
check((await roads()) === n && queries === tilesUsed + 1, `nach der Wartezeit vollständig (${await roads()} Straßen, ${queries} Abfragen)`);

// eine Kachel scheitert dauerhaft: der Rest kommt, Hinweis, „Erneut versuchen“ ergänzt sie
await page.keyboard.press('Control+z');
await page.waitForTimeout(300);
await page.evaluate(() => ((window.__streetlab.fastOverpass = true), indexedDB.deleteDatabase('streetlab-osm')));
failing = true;
delay = 100;
await page.keyboard.press('b');
await lasso(140);
await page.click('[data-action="osm-run"]');
await page.waitForSelector('[data-dialog="osm-done"][data-status="partial"]', { timeout: 60000 });
const partial = await roads();
const msg = await page.$eval('[data-dialog="osm-done"] [data-status="error"]', (x) => x.textContent).catch(() => '');
check(partial < n && /nicht geladen/.test(msg), `fehlgeschlagene Kachel: ${partial} von ${n} Straßen, Hinweis „${msg.slice(0, 40)}…“`);
check((await duplicates()) === 0 && (await netOk()), 'Teilergebnis ohne Dubletten, Netz in Ordnung');
failing = false;
await page.click('[data-action="osm-retry"]');
await page.waitForSelector('[data-dialog="osm-done"][data-status="done"]', { timeout: 60000 });
check((await roads()) === n && (await duplicates()) === 0, `„Erneut versuchen“ ergänzt: ${await roads()} Straßen`);
await page.evaluate(() => (window.__streetlab.fastOverpass = false));

// Esc bricht das Werkzeug ab und entfernt das Lasso
await page.keyboard.press('b');
await lasso(100);
await page.keyboard.press('Escape');
const left = await page.evaluate(() => window.__streetlab.map.getSource('import-box')._data?.features?.length ?? 0);
check((await mode()) === 'select' && !left && !(await page.$('[data-dialog="osm-import"]')), 'Esc beendet Werkzeug, Lasso und Dialog');

check(!errors.length, `keine Fehler im Browser${errors.length ? ': ' + errors.join(' · ') : ''}`);
await browser.close();
process.exit(failed ? 1 : 0);
