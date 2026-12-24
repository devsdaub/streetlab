// Screenshots der Oberfläche: Projekt, Straße, Kreuzung, Zeichnen, Vorlagen, Palette, Einführung, hell, 1280 px.
import { chromium } from 'playwright-core';
import { scenes, ll } from './scenes.mjs';
import { offline } from './offline.mjs';
const out = process.argv[2];
const URL_ = `http://localhost:${process.env.PORT ?? 5180}/`;
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });

const open = async (project, viewport = { width: 1440, height: 900 }, init = {}) => {
  const page = await browser.newPage({ viewport });
  page.on('pageerror', (e) => console.error('PAGEERROR', e.message));
  await offline(page);
  await page.addInitScript(([p, init]) => {
    localStorage.clear();
    indexedDB.deleteDatabase('streetlab');
    localStorage.setItem('streetlab.project.v1', JSON.stringify(p));
    for (const [k, v] of Object.entries(init)) localStorage.setItem(k, v);
  }, [project, init]);
  await page.goto(URL_);
  await page.waitForFunction(() => window.__streetlab?.shell);
  await page.waitForTimeout(1500);
  return page;
};
const px = (page, x, y) => page.evaluate(([q]) => { const s = window.__streetlab.map.project(q); const r = document.getElementById('map').getBoundingClientRect(); return { x: s.x + r.left, y: s.y + r.top }; }, [ll(x, y)]);

const p = structuredClone(scenes.style); p.view = { center: ll(0, 0), zoom: 18.6 };
let page = await open(p);
await page.screenshot({ path: `${out}/ui-project.png` });
let q = await px(page, -30, 4.25); await page.mouse.click(q.x, q.y); await page.waitForTimeout(800);
await page.screenshot({ path: `${out}/ui-road.png` });
await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
q = await px(page, 0, 0); await page.mouse.click(q.x, q.y); await page.waitForTimeout(800);
await page.screenshot({ path: `${out}/ui-node.png` });
await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
await page.keyboard.press('d'); await page.waitForTimeout(400);
await page.hover('[data-tool=curve]'); await page.waitForTimeout(600);
await page.screenshot({ path: `${out}/ui-draw.png`, clip: { x: 100, y: 660, width: 1000, height: 240 } });
await page.click('[data-action=draw-preset]'); await page.waitForTimeout(500);
await page.screenshot({ path: `${out}/ui-presets.png` });
await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
await page.keyboard.press('Control+k'); await page.keyboard.type('kreis'); await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/ui-palette.png` });
await page.keyboard.press('Escape');
// Luftbild abgedunkelt, helles Design
await page.evaluate(() => localStorage.setItem('streetlab.theme', 'light'));
await page.close();

page = await open(p, { width: 1440, height: 900 }, { 'streetlab.theme': 'light', 'streetlab.basemapLook': JSON.stringify({ dim: 0.5, desat: 0.7 }) });
q = await px(page, -30, 4.25); await page.mouse.click(q.x, q.y); await page.waitForTimeout(800);
await page.screenshot({ path: `${out}/ui-light.png` });
await page.close();

// leeres Projekt: Einführung
page = await open({ version: 1, name: 'Mein Stadtteil', roads: [], view: { center: ll(0, 0), zoom: 17 } });
await page.screenshot({ path: `${out}/ui-intro.png` });
await page.close();

// kleines Fenster
page = await open(p, { width: 1280, height: 760 });
q = await px(page, -30, 4.25); await page.mouse.click(q.x, q.y); await page.waitForTimeout(800);
await page.keyboard.press('k'); await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/ui-1280.png` });
await page.close();
await browser.close();
console.log('fertig');
