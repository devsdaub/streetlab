// Bedientest Kreuzungsbereich: Richtungsfahrbahn × Richtungsfahrbahn anklicken, Inspektor zeigt den
// ganzen Bereich, Regelung gilt für alle Knoten, Spurverbindung über den Bereich festlegen,
// Kreisverkehr aufziehen macht einen Ring, Rückgängig.
// Aufruf: node scripts/cluster-ui.mjs <ausgabeordner>   (Dev-Server auf Port 5180, sonst PORT)
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { scenes, ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const project = structuredClone(scenes.cluster);
project.basemap = 'none';
project.view = { center: ll(0, 0), zoom: 18.6 };

const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await offline(page); // keine echten Kachel-Abrufe
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !m.text().includes('404') && errors.push(m.text()));
let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
await page.addInitScript((p) => { localStorage.clear(); indexedDB.deleteDatabase('streetlab'); localStorage.setItem('streetlab.project.v1', JSON.stringify(p)); }, project);
await page.goto(`http://localhost:${process.env.PORT ?? 5180}/`);
await page.waitForFunction(() => window.__streetlab?.editor);
await page.waitForTimeout(1200);
const px = (q) => page.evaluate((q) => { const s = window.__streetlab.map.project(q); const r = document.getElementById('map').getBoundingClientRect(); return { x: s.x + r.left, y: s.y + r.top }; }, q);
const info = () => page.evaluate(() => { const e = window.__streetlab.editor; return e.selectedNode ? e.getInfo(e.selectedNode) : null; });
const settings = (ids) => page.evaluate((ids) => ids.map((id) => window.__streetlab.store.project.net.nodes[id]?.junction ?? null), ids);

// 1. Mitte zwischen den vier Fahrbahnen anklicken: Bereich gewählt
let q = await px(ll(0, 0));
await page.mouse.click(q.x, q.y);
await page.waitForTimeout(400);
let I = await info();
check(I && I.nodes.length === 4, `Klick in die Mitte wählt den Bereich (${I?.nodes.length} Knoten)`);
const head = await page.locator('#panel .inspector-head .kicker').innerText().catch(() => '');
check(/kreuzungsbereich · 4 knoten/i.test(head), `Inspektor: „${head.replace(/\s+/g, ' ').trim()}“`);
const armRows = await page.locator('#panel .arm').count();
check(armRows === 8, `Inspektor: 8 Zufahrten (${armRows})`);
await page.screenshot({ path: `${out}/cluster-1.png` });

// 2. Regelung umstellen: gilt für alle vier Knoten
await page.locator('select[data-action=control]').selectOption('allstop');
await page.waitForTimeout(500);
let st = await settings(I.nodes);
check(st.every((s) => s?.control === 'allstop'), `Regelung „Stopp an allen Zufahrten“ an allen Knoten (${st.map((s) => s?.control).join(', ')})`);

// 3. Spurverbindungen: Zufahrt wählen, eine Ausfahrt abwählen
await page.click('[data-action=lane-edit]');
await page.waitForTimeout(500);
I = await info();
const inL = I.lanes.find((l) => l.kind === 'in' && !l.bike && l.armId.startsWith('dd-sued'));
const links = I.links.filter((l) => l.from === inL.id && !l.bike);
const drop = links.find((l) => l.move === 'left') ?? links[0];
const outL = I.lanes.find((l) => l.kind === 'out' && l.id === drop.to);
q = await px(inL.pos);
await page.mouse.click(q.x, q.y);
await page.waitForTimeout(300);
q = await px(outL.pos);
await page.mouse.click(q.x, q.y);
await page.waitForTimeout(600);
I = await info();
const now = I.links.filter((l) => l.from === inL.id && !l.bike).map((l) => l.to);
check(!now.includes(drop.to) && now.length === links.length - 1, `Verbindung abgewählt (${links.length} → ${now.length})`);
st = await settings(I.nodes);
check(st.filter((s) => s?.connections?.[inL.id]).length === 1, 'Spurverbindung steht an genau einem Knoten (dem der Zufahrt)');
await page.screenshot({ path: `${out}/cluster-2.png` });
await page.click('[data-action=lane-edit]');

// 4. Kreisverkehr aufziehen: ein Ring für den ganzen Bereich
await page.keyboard.press('Escape');
await page.keyboard.press('r');
await page.waitForTimeout(200);
const a = await px(ll(0, 0)), b = await px(ll(20, 0));
await page.mouse.move(a.x, a.y);
await page.mouse.down();
await page.mouse.move(b.x, b.y, { steps: 8 });
await page.mouse.up();
await page.waitForTimeout(800);
st = await settings(I.nodes);
check(st.every((s) => s?.kind === 'roundabout' && s.rbRadius === 20), `Kreisverkehr an allen Knoten (${st.map((s) => `${s?.kind}/${s?.rbRadius}`).join(', ')})`);
I = await page.evaluate((k) => window.__streetlab.editor.getInfo(k), I.nodes[0]);
check(I && I.nodes.length === 4, `ein Kreisverkehr für alle 4 Knoten (${I?.nodes.length})`);
await page.screenshot({ path: `${out}/cluster-3.png` });

// 5. Rückgängig: wieder Kreuzung mit Stopp
await page.keyboard.press('Escape');
await page.keyboard.press('Control+z');
await page.waitForTimeout(600);
st = await settings(I.nodes);
check(st.every((s) => s?.kind === 'cross' && s.control === 'allstop'), 'Strg+Z: wieder Kreuzung mit Stopp an allen Knoten');

check(!errors.length, `keine Fehler im Browser${errors.length ? ' — ' + errors.slice(0, 3).join(' · ') : ''}`);
await browser.close();
console.log(failed ? `\n${failed} Fehler` : '\nalles ok');
process.exit(failed ? 1 : 0);
