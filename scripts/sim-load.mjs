// Last im Browser: Raster 16×16 mit 5.000 Fahrzeugen — Bildrate der Karte, erreichter Zeitraffer,
// Bedienbarkeit (Hauptthread frei) und Bilder nah und fern. Aufruf: PORT=… node scripts/sim-load.mjs <ordner>
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { ll } from './scenes.mjs';
const out = process.argv[2] ?? process.env.TEMP;
const target = +(process.env.VEHICLES ?? 5000);
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true, args: ['--enable-gpu-rasterization', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await offline(page); // keine echten Kachel-Abrufe
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));

let n = 0;
const St = (type, width, dir = 1) => ({ id: 'g' + n++, type, width, dir, lineRight: 'auto' });
const N = 16, D = 100, big = (i) => i % 4 === 1;
const prof = (i) => (big(i)
  ? [St('sidewalk', 2.5), St('drive', 3.25, -1), St('drive', 3.25, -1), St('drive', 3.25, 1), St('drive', 3.25, 1), St('sidewalk', 2.5)]
  : [St('sidewalk', 2.5), St('drive', 3.25, -1), St('drive', 3.25, 1), St('sidewalk', 2.5)]);
const roads = [], junctions = {};
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
for (let i = 0; i < N; i++) {
  roads.push({ id: 'h' + i, name: 'Ost-West ' + i, profile: prof(i), points: Array.from({ length: N + 2 }, (_, j) => ll((j - 1) * D, i * D)) });
  roads.push({ id: 'v' + i, name: 'Nord-Süd ' + i, profile: prof(i), points: Array.from({ length: N + 2 }, (_, j) => ll(i * D, (j - 1) * D)) });
}
for (let i = 0; i < N; i++) for (let j = 0; j < N; j++)
  junctions[key(ll(i * D, j * D))] = { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: false, stopLines: true, control: big(i) && big(j) ? 'signals' : big(i) || big(j) ? 'priority' : 'stoplines', rbRadius: 15, rbLane: 6.5 };
const project = { version: 1, name: 'Raster 16×16', basemap: 'none', roads, junctions, view: { center: ll(750, 750), zoom: 15.2 }, sim: { flow: 600, profile: 'konstant', prefill: false } };
await page.addInitScript((p) => localStorage.setItem('streetlab.project.v1', JSON.stringify(p)), project);
await page.goto(`http://localhost:${process.env.PORT ?? 5180}/`);
await page.waitForFunction(() => window.__streetlab?.lastBuildMs !== undefined, null, { timeout: 180000 });
await page.waitForTimeout(1000);
await page.click('[data-action=sim-play]');
await page.waitForFunction(() => window.__streetlab.sim.stats, null, { timeout: 60000 });
await page.evaluate((n) => window.__streetlab.sim.populate(n), target);
await page.waitForFunction((n) => window.__streetlab.sim.stats?.vehicles > n * 0.9, target, { timeout: 60000 });
await page.waitForTimeout(2000);
const measure = () => page.evaluate(() => new Promise((res) => {
  const v = window.__streetlab.sim;
  let n = 0, worst = 0, last = performance.now();
  const t0 = last, s0 = v.stats.time, f0 = v.frames;
  const f = (now) => {
    n++;
    worst = Math.max(worst, now - last);
    last = now;
    if (now - t0 < 5000) requestAnimationFrame(f);
    else res({ fps: n / 5, worst, sim: (v.stats.time - s0) / 5, frames: (v.frames - f0) / 5, vehicles: v.stats.vehicles, drawn: v.layer.drawn });
  };
  requestAnimationFrame(f);
}));
const r1 = await measure();
console.log(`1×: ${r1.vehicles} Fahrzeuge, ${r1.drawn} gezeichnet, Karte ${r1.fps.toFixed(0)} Bilder/s (längste Pause ${r1.worst.toFixed(0)} ms), ${r1.frames.toFixed(0)} Simulationsbilder/s, ${r1.sim.toFixed(2)} s simuliert je s`);
check(r1.vehicles >= target * 0.9 && r1.drawn >= target * 0.9, `${r1.vehicles} Fahrzeuge im Netz und gezeichnet`);
check(r1.fps >= 30, `Karte bleibt flüssig: ${r1.fps.toFixed(0)} Bilder/s`);
check(r1.sim > 0.9, `1× wird gehalten (${r1.sim.toFixed(2)})`);
check(r1.frames >= 8, `${r1.frames.toFixed(0)} Simulationsschritte je Sekunde, dazwischen rückt die Darstellung in Fahrtrichtung weiter`);
// Hauptthread frei: Karte verschieben während der Rechnung
const t0 = Date.now();
await page.mouse.move(500, 450);
await page.mouse.down({ button: 'left' });
await page.mouse.move(300, 350, { steps: 10 });
await page.mouse.up({ button: 'left' });
check(Date.now() - t0 < 2000, `Karte verschieben während der Rechnung: ${Date.now() - t0} ms`);
await page.screenshot({ path: `${out}/sim-load-fern.png` });
await page.click('[data-action=sim-speed] button[data-value="10"]');
await page.waitForTimeout(1500);
const r10 = await measure();
console.log(`10×: ${r10.sim.toFixed(1)}× erreicht, Karte ${r10.fps.toFixed(0)} Bilder/s`);
check(r10.fps >= 25, `bei 10× bleibt die Karte bedienbar (${r10.fps.toFixed(0)} Bilder/s)`);
await page.evaluate(() => { window.__streetlab.map.jumpTo({ center: window.__streetlab.map.getCenter(), zoom: 18.5 }); });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${out}/sim-load-nah.png` });
check(!errors.length, `keine Fehler${errors.length ? ': ' + errors[0] : ''}`);
await browser.close();
process.exit(failed ? 1 : 0);
