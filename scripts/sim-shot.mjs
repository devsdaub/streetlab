// Simulation auf einer Szene oder Projektdatei laufen lassen und Bilder machen:
// node scripts/sim-shot.mjs <szene|datei.json> <ausgabeordner> [sekunden] [bilder]
// optional VIEW="lng,lat,zoom", FLOW=<Kfz/h je Fahrstreifen>
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { readFileSync } from 'node:fs';
import { scenes } from './scenes.mjs';
const [scene, out, secs = '90', count = '3'] = process.argv.slice(2);
const project = scene.endsWith('.json') ? JSON.parse(readFileSync(scene, 'utf8')) : structuredClone(scenes[scene]);
if (process.env.VIEW) { const [x, y, z] = process.env.VIEW.split(',').map(Number); project.view = { center: [x, y], zoom: z }; }
project.sim = { ...project.sim, flow: +(process.env.FLOW ?? 700), profile: 'konstant' };
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await offline(page); // keine echten Kachel-Abrufe
page.on('pageerror', (e) => console.error('PAGEERROR', e.message));
await page.addInitScript((p) => localStorage.setItem('streetlab.project.v1', JSON.stringify(p)), project);
await page.goto(`http://localhost:${process.env.PORT ?? 5180}/`);
await page.waitForFunction(() => window.__streetlab?.sim);
await page.waitForTimeout(2500);
await page.evaluate((s) => window.__streetlab.sim.fastForward(+s), secs);
for (let i = 0; i < +count; i++) {
  await page.evaluate(() => window.__streetlab.sim.fastForward(4));
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/simshot-${i}.png` });
  const st = await page.evaluate(() => window.__streetlab.sim.stats);
  console.log(i, `${st.vehicles} Fahrzeuge, ⌀ ${(st.meanSpeed * 3.6).toFixed(0)} km/h, ${st.arrived} angekommen`);
}
await browser.close();
