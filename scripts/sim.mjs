// Bedien-Test Simulation im Browser: Start über die Werkzeugleiste, Zeitraffer, Kennzahlen,
// Darstellung als WebGL-Ebene, Änderung während der Simulation, Leertaste.
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { scenes, ll } from './scenes.mjs';
const out = process.argv[2] ?? process.env.TEMP;
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await offline(page); // keine echten Kachel-Abrufe
const errors = [];
page.on('pageerror', (e) => (errors.push(e.message), console.error('PAGEERROR', e.message)));
page.on('console', (m) => m.type() === 'error' && !m.location().url.includes('favicon') && errors.push(m.text()));
const p = structuredClone(scenes.stress); p.basemap = 'none'; p.view = { center: ll(150, -10), zoom: 18.6 };
await page.addInitScript((p) => localStorage.setItem('streetlab.project.v1', JSON.stringify(p)), p);
await page.goto(`http://localhost:${process.env.PORT ?? 5180}/`);
await page.waitForFunction(() => window.__streetlab?.sim);
await page.waitForTimeout(1200);
let fail = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (fail++, console.log(`FEHLER ${what}`)));
await page.click('[data-action=sim-play]');
await page.click('[data-action=sim-speed] button[data-value="10"]');
const fps = await page.evaluate(() => new Promise((res) => { let n = 0; const t0 = performance.now(); const f = () => { n++; if (performance.now() - t0 < 3000) requestAnimationFrame(f); else res(n / 3); }; requestAnimationFrame(f); }));
await page.waitForTimeout(3000);
const st = await page.evaluate(() => window.__streetlab.sim.stats);
const drawn = await page.evaluate(() => ({ drawn: window.__streetlab.sim.layer.drawn, frames: window.__streetlab.sim.frames }));
console.log(`nach ${st.time.toFixed(0)} s: ${st.vehicles} Fahrzeuge, ${st.arrived} angekommen, ⌀ ${(st.meanSpeed * 3.6).toFixed(0)} km/h, ${drawn.drawn} Instanzen gezeichnet, ${drawn.frames} Bilder, ${fps.toFixed(0)} Bilder/s`);
check(st.time > 20 && st.vehicles > 5, 'Simulation läuft im Zeitraffer');
check(drawn.drawn > 5, 'Fahrzeuge werden gezeichnet');
console.log('Kennzahlen in der Seitenleiste:', (await page.locator('#sim-stats').innerText()).replace(/\n/g, ' '));
check(/Fahrzeuge im Netz/.test(await page.locator('#sim-stats').innerText()), 'Kennzahlen in der Seitenleiste');
await page.screenshot({ path: `${out}/sim-run.png` });
// Änderung während der Simulation: Regelung der Kreuzung auf Kreisverkehr
const t1 = st.time;
await page.evaluate(() => { const s = window.__streetlab.store; const k = Object.keys(s.project.junctions)[0]; s.editNode(k, (n) => (n.junction = { ...n.junction, kind: 'roundabout' })); });
await page.waitForTimeout(3000);
const st2 = await page.evaluate(() => window.__streetlab.sim.stats);
console.log(`nach Umbau zum Kreisverkehr: Simulation läuft weiter (${t1.toFixed(0)} → ${st2.time.toFixed(0)} s), ${st2.vehicles} Fahrzeuge`);
check(st2.time > t1, 'läuft nach Umbau weiter');
await page.screenshot({ path: `${out}/sim-roundabout.png` });
await page.keyboard.press(' ');
await page.waitForTimeout(300);
const paused = await page.evaluate(() => !window.__streetlab.sim.running);
console.log('Leertaste pausiert:', paused);
check(paused, 'Leertaste pausiert');
check(!errors.length, `keine Fehler im Browser${errors.length ? ': ' + errors.slice(0, 2).join(' | ') : ''}`);
await browser.close();
process.exit(fail ? 1 : 0);
