// Bedientest Brücken und Tunnel: Darstellung je Ebene, Auswahl durch Schatten hindurch, Bauwerk im
// Inspektor (Art, Ebene, Rückgängig), Zeichnen als Brücke/Tunnel ohne Knoten, Fang nur auf dem
// Gelände, Kreuzung auflösen (Inspektor und „Abschnitt ziehen“), „Tunnel zeigen“, Export SVG/PNG,
// Fahrzeuge je Ebene, Speichern und Laden.
// Aufruf: node scripts/levels.mjs <ausgabeordner>   (Dev-Server auf Port 5180 oder PORT=…)
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { offline } from './offline.mjs';
import { scenes, ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const O = [9.1706, 48.7795];
const M = 111320, kx = Math.cos((O[1] * Math.PI) / 180);
const xy = ([lng, lat]) => [(lng - O[0]) * M * kx, (lat - O[1]) * M];

// ±100 m um die Mitte liegen frei (über Hinweis und Dock)
const project = { ...structuredClone(scenes.bridge), basemap: 'none', view: { center: ll(0, 10), zoom: 17 } };
// Downloads öffnen in Edge kurz eigene Ziele — deren Schließen beim Beenden ist kein Fehler
process.on('unhandledRejection', (e) => {
  if (!String(e).includes('has been closed')) throw e;
});
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
await offline(page);
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
// nur beim ersten Laden: Szene vorgeben (danach zählt der gespeicherte Stand)
await page.addInitScript((p) => {
  if (sessionStorage.getItem('levels-init')) return;
  sessionStorage.setItem('levels-init', '1');
  localStorage.clear();
  indexedDB.deleteDatabase('streetlab');
  localStorage.setItem('streetlab.project.v1', JSON.stringify(p));
}, project);
await page.goto(`http://localhost:${process.env.PORT ?? 5180}/`);
await page.waitForFunction(() => window.__streetlab?.editor);
await page.waitForTimeout(1200);

const px = (x, y) => page.evaluate((q) => { const s = window.__streetlab.map.project(q); const r = document.getElementById('map').getBoundingClientRect(); return { x: s.x + r.left, y: s.y + r.top }; }, ll(x, y));
const click = async (x, y) => { const p = await px(x, y); await page.mouse.click(p.x, p.y); await page.waitForTimeout(250); };
const net = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
const byName = (n, name) => Object.values(n.corridors).filter((c) => c.name === name);
const armsAt = (n, id) => Object.values(n.corridors).reduce((k, c) => k + (c.a === id) + (c.b === id), 0);
const crossingNodes = (n) => Object.keys(n.nodes).filter((id) => armsAt(n, id) >= 4);
const selected = () => page.evaluate(() => window.__streetlab.editor.selectedId);
const nameOf = async (id) => (await net()).corridors[id]?.name;
const rendered = (layer) => page.evaluate((l) => { const m = window.__streetlab.map; const k = {}; for (const f of m.queryRenderedFeatures({ layers: [l] })) k[f.properties.kind ?? f.properties.type] = (k[f.properties.kind ?? f.properties.type] ?? 0) + 1; return k; }, layer);
const settle = () => page.waitForTimeout(400);
const lastCorridor = async () => { const n = await net(); const ids = Object.keys(n.corridors); return n.corridors[ids[ids.length - 1]]; };
const draw = async (pts) => {
  await page.keyboard.press('d');
  for (const [x, y] of pts) await click(x, y);
  await page.keyboard.press('Enter');
  await settle();
};

// ---- 1. Brücke über Straße: Darstellung und Topologie ----------------------------------
let n = await net();
check(!crossingNodes(n).length && byName(n, 'unten').length === 1, 'Brücke kreuzt die Straße darunter ohne Knoten');
const b1 = await rendered('surfaces-b1');
check(b1.deck > 0 && b1.abutment > 0 && b1.drive > 0 && b1.sidewalk > 0, `Ebene Brücke gezeichnet: ${JSON.stringify(b1)}`);
check(((await rendered('bshadow-b1')).shadow ?? 0) > 0, 'Schlagschatten der Brücke in eigener Ebene');
check(((await rendered('decor-b1')).railing ?? 0) > 0, 'Brüstung auf der Brücke');
const order = await page.evaluate(() => window.__streetlab.map.getStyle().layers.map((l) => l.id));
check(order.indexOf('surfaces-t') < order.indexOf('shadow-0') && order.indexOf('decor-active') < order.indexOf('bshadow-b1') && order.indexOf('decor-b1') < order.indexOf('bshadow-b2'), 'Zeichenreihenfolge: Tunnel < Gelände < Brücke Ebene 1 < Ebene 2');
await page.screenshot({ path: `${out}/ebenen-1-bruecke.png` });

// Auswahl: Klick auf die Platte wählt die Brücke, im Schatten die Straße darunter
await click(0, -15);
check((await nameOf(await selected())) === 'bruecke', 'Klick auf die Brücke wählt die Brücke');
check(await page.locator('[data-action=structure] button.on[data-value=bridge]').count() === 1, 'Inspektor: Bauwerk „Brücke“');
check(await page.locator('[data-action=structure-layer] button.on[data-value="1"]').count() === 1, 'Inspektor: Ebene 1');
check(/Brücke \d+–\d+ m · Ebene 1/.test((await page.locator('[data-info=structures]').textContent()) ?? ''), `Inspektor nennt Lage und Ebene: „${await page.locator('[data-info=structures]').textContent()}“`);
await page.screenshot({ path: `${out}/ebenen-2-inspektor.png` });
// nah heran: Schatten reicht 1,6 m über die Platte hinaus
await page.evaluate((c) => void window.__streetlab.map.jumpTo({ center: c, zoom: 20 }), ll(9, -2));
await settle();
await click(9.2, -2);
check((await nameOf(await selected())) === 'unten', 'Klick in den Schatten neben der Brücke wählt die Straße darunter');
await page.evaluate((c) => void window.__streetlab.map.jumpTo({ center: c, zoom: 17 }), ll(0, 10));
await settle();
check(await page.locator('[data-action=structure] button.on[data-value=ground]').count() === 1, 'Inspektor: „Gelände“ (ebenerdig)');
await page.keyboard.press('Escape');

// Ebene 2 und zurück
await click(0, -15);
const bridgeId = await selected();
await page.click('[data-action=structure-layer] button[data-value="2"]');
await settle();
n = await net();
check(n.corridors[bridgeId].structures?.[0]?.layer === 2 && ((await rendered('surfaces-b2')).deck ?? 0) > 0, 'Ebene 2: Brücke zieht in die obere Ebene');
await page.keyboard.press('Control+z');
await settle();
n = await net();
check(n.corridors[bridgeId].structures?.[0]?.layer === 1 && !((await rendered('surfaces-b2')).deck ?? 0), 'Strg+Z: wieder Ebene 1');
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');

// ---- 2. Zeichnen als Brücke, ebenerdig, als Tunnel ---------------------------------------
await page.keyboard.press('d');
check((await page.inputValue('select[data-action=draw-level]')) === 'ground', 'Zeichnen: „Gelände“ (ebenerdig) vorgewählt');
await page.selectOption('select[data-action=draw-level]', 'bridge');
check((await page.evaluate(() => window.__streetlab.editor.drawStructure?.kind)) === 'bridge', 'Hinweis: „Brücke“ gewählt');
await page.keyboard.press('Escape');
let before = await net();
await draw([[60, -60], [60, 72]]);
n = await net();
let fresh = await lastCorridor();
check(fresh.structures?.[0]?.kind === 'bridge' && fresh.structures[0].from === 0 && fresh.structures[0].to === 1, 'neue Straße ist auf ganzer Länge eine Brücke');
check(Object.keys(n.nodes).length === Object.keys(before.nodes).length + 2 && !crossingNodes(n).length, 'Brücke über Straße und Rampe: keine Knoten (nur ihre Enden)');
await page.keyboard.press('d');
await page.selectOption('select[data-action=draw-level]', 'ground');
await page.keyboard.press('Escape');
await draw([[-60, -60], [-60, 60]]);
n = await net();
check(crossingNodes(n).length === 1, 'ebenerdig gezeichnet: Kreuzung mit der Straße (ein Knoten)');
// Tunnel unter dieser Kreuzung hindurch
await page.keyboard.press('d');
await page.selectOption('select[data-action=draw-level]', 'tunnel');
await page.keyboard.press('Escape');
before = await net();
await draw([[-88, -28], [-32, 28]]);
n = await net();
fresh = await lastCorridor();
const junction = crossingNodes(before)[0];
check(fresh.structures?.[0]?.kind === 'tunnel' && Object.keys(n.nodes).length === Object.keys(before.nodes).length + 2 && armsAt(n, junction) === 4, 'Tunnel unter der Kreuzung: Kreuzung unverändert, kein neuer Knoten');
await page.keyboard.press('Control+z');
await settle();
check(Object.keys((await net()).corridors).length === Object.keys(before.corridors).length, 'Strg+Z nimmt den Tunnel zurück');
await page.keyboard.press('d');
await page.selectOption('select[data-action=draw-level]', 'tunnel');
await page.keyboard.press('Escape');
before = await net();
await draw([[-35, 75], [35, 75]]);
n = await net();
fresh = await lastCorridor();
check(fresh.structures?.[0]?.kind === 'tunnel' && Object.keys(n.nodes).length === Object.keys(before.nodes).length + 2, 'Tunnel unter der Brückenrampe hindurch: ohne Knoten');
check(((await rendered('surfaces-t')).drive ?? 0) > 0 && ((await rendered('surfaces-0')).portal ?? 0) + Object.values(await page.evaluate(() => { const m = window.__streetlab.map; return m.queryRenderedFeatures().filter((f) => f.properties.kind === 'portal').map((f) => f.layer.id); })).length > 0, 'Tunnel gedämpft unter dem Gelände, Portale sichtbar');
await page.screenshot({ path: `${out}/ebenen-3-gezeichnet.png` });
await page.keyboard.press('d');
await page.selectOption('select[data-action=draw-level]', 'ground');
await page.keyboard.press('Escape');

// ---- 3. Fang: Ende auf der Brückenmitte verbindet nicht ----------------------------------
before = await net();
await draw([[28, -15], [0.3, -15]]);
n = await net();
fresh = await lastCorridor();
const endArms = armsAt(n, fresh.b) + armsAt(n, fresh.a);
check(byName(n, 'bruecke').length === byName(before, 'bruecke').length && endArms === 2, 'Fang: Straßenende auf der Brücke bleibt frei (Brücke nicht geteilt)');
const endPos = xy(n.nodes[fresh.b].pos);
check(Math.abs(endPos[0] - 0.3) < 1.5, `Ende liegt, wo geklickt (x = ${endPos[0].toFixed(1)} m), nicht auf der Brücke eingerastet`);
await page.keyboard.press('Control+z');
await settle();

// ---- 4. Kreuzung auflösen im Inspektor ---------------------------------------------------
await click(-60, -40);
const southId = await selected();
n = await net();
const crossing = crossingNodes(n)[0];
check(!!southId && (n.corridors[southId].a === crossing || n.corridors[southId].b === crossing), 'Teilstück an der gezeichneten Kreuzung gewählt');
await page.click('[data-action=structure] button[data-value=bridge]');
await settle();
n = await net();
const joined = Object.values(n.corridors).find((c) => c.id === southId);
check(!n.nodes[crossing] && !crossingNodes(n).length && byName(n, 'unten').length === 1, 'Brücke gesetzt: Kreuzung aufgelöst, Straße darunter wieder durchgehend');
check(joined?.structures?.[0]?.kind === 'bridge' && (await page.locator('[data-toast=success]').count()) >= 1, 'Brücke reicht über die Straße, Hinweis als Toast');
await page.keyboard.press('Control+z');
await settle();
n = await net();
check(!!n.nodes[crossing] && crossingNodes(n).length === 1, 'Strg+Z stellt die Kreuzung wieder her');
await page.keyboard.press('Control+y');
await settle();
check(!crossingNodes(await net()).length, 'Strg+Y löst sie wieder auf');
await page.keyboard.press('Escape');

// ---- 5. Abschnitt ziehen: Tunnel, Kreuzung auflösen, ebenerdig ---------------------------
const drag = async (path) => {
  const pts = [];
  for (const [x, y] of path) pts.push(await px(x, y));
  await page.mouse.move(pts[0].x, pts[0].y);
  await page.mouse.down();
  for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 8 });
  const label = await page.evaluate(() => [...document.querySelectorAll('.snap-label')].find((l) => l.style.display === 'block')?.textContent ?? '');
  await page.mouse.up();
  await settle();
  return label;
};
// Querstraße mit Kreuzung zeichnen (unten bleibt Platz für Hinweis und Dock)
await draw([[-30, -55], [-30, 20]]);
n = await net();
const cross2 = crossingNodes(n).find((id) => Math.abs(xy(n.nodes[id].pos)[0] + 30) < 1);
check(!!cross2, 'Querstraße bei x = −30 kreuzt „unten“ mit Knoten');
await page.keyboard.press('a');
check((await page.inputValue('select[data-action=brush-target]')) === 'profile', 'Abschnitt ziehen: „Querschnitt“ vorgewählt');
await page.selectOption('select[data-action=brush-target]', 'tunnel');
check(!(await page.locator('[data-action=draw-preset]').isVisible()), 'bei Bauwerk keine Vorlagenwahl');
const label = await drag([[-30, -45], [-30, -10], [-30, -1]]);
check(/^\d+ m · Tunnel/.test(label), `Beschriftung beim Ziehen: „${label}“`);
n = await net();
const tun = Object.values(n.corridors).find((c) => c.structures?.some((s) => s.kind === 'tunnel') && Math.abs(xy(n.nodes[c.a].pos)[0] + 30) < 1);
check(!n.nodes[cross2] && !!tun, 'Tunnel gezogen: Kreuzung aufgelöst');
if (tun) {
  const L = Math.hypot(...[0, 1].map((k) => xy(n.nodes[tun.b].pos)[k] - xy(n.nodes[tun.a].pos)[k]));
  const s = tun.structures.find((x) => x.kind === 'tunnel');
  const yEnd = xy(n.nodes[tun.a].pos)[1] + (xy(n.nodes[tun.b].pos)[1] - xy(n.nodes[tun.a].pos)[1]) * s.to;
  check(Math.abs(yEnd) > 7.75 + 3, `Tunnel reicht unter der Straße hindurch (bis y = ${yEnd.toFixed(1)} m, Länge ${L.toFixed(0)} m)`);
}
await page.selectOption('select[data-action=brush-target]', 'ground');
await drag([[-30, -54], [-30, -40]]);
n = await net();
const t2 = Object.values(n.corridors).find((c) => c.id === tun?.id);
check(t2?.structures?.length === 1 && t2.structures[0].from > 0.1, `„Gelände“ nimmt den Tunnel dort zurück (${JSON.stringify(t2?.structures?.map((s) => [s.from.toFixed(2), s.to.toFixed(2)]))})`);
await page.selectOption('select[data-action=brush-target]', 'profile');
await page.keyboard.press('Escape');
await page.screenshot({ path: `${out}/ebenen-4-abschnitt.png` });

// ---- 6. Tunnel zeigen / ausblenden ---------------------------------------------------------
await page.keyboard.press('Escape');
await page.locator('[data-action=tunnels]').click();
await settle();
check((await page.evaluate(() => window.__streetlab.map.getLayoutProperty('surfaces-t', 'visibility'))) === 'none' && !Object.keys(await rendered('surfaces-t')).length, '„Tunnel zeigen“ aus: Tunnel ausgeblendet');
check((await page.evaluate(() => localStorage.getItem('streetlab.tunnels'))) === '0', 'Wahl bleibt gespeichert');
await page.screenshot({ path: `${out}/ebenen-5-ohne-tunnel.png` });
const svgOf = async () => {
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Netz als SVG');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
  const file = `${out}/ebenen-${Date.now()}.svg`;
  await dl.saveAs(file);
  return readFileSync(file, 'utf8');
};
let svg = await svgOf();
check(!svg.includes('fill-opacity="0.45"') && svg.includes('fill="rgb(0,0,0)" fill-opacity="0.34"'), 'SVG ohne Tunnel, solange ausgeblendet; Schatten als Farbe mit Deckkraft');
await page.keyboard.press('Control+k');
await page.keyboard.type('Tunnel zeigen');
await page.keyboard.press('Enter');
await settle();
check(Object.keys(await rendered('surfaces-t')).length > 0, 'Befehl „Tunnel zeigen/ausblenden“ blendet sie wieder ein');
svg = await svgOf();
const firstDeck = svg.indexOf('fill="#9c9890"'), firstTunnel = svg.indexOf('fill-opacity="0.45"'), firstGround = svg.indexOf('fill="#3f4145"');
check(firstTunnel >= 0 && firstTunnel < firstGround && firstGround < firstDeck, 'SVG: Tunnel (gedämpft) zuerst, dann Gelände, Brücke zuletzt');

// PNG 1× mit Brücken und Tunneln
await page.click('details[data-fold=export] summary');
await page.click('[data-action=export-scale] button[data-value="1"]');
const [png] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('[data-action=export-png]')]);
await png.saveAs(`${out}/ebenen-export.png`);
check((await png.path()) && readFileSync(`${out}/ebenen-export.png`).length > 10000, 'PNG-Export mit Brücken und Tunneln');

// ---- 7. Simulation: Fahrzeuge je Ebene ------------------------------------------------------
await page.keyboard.press(' ');
await page.waitForFunction(() => window.__streetlab.sim.frames > 3, null, { timeout: 20000 });
const layers = await page.evaluate(() => window.__streetlab.map.getLayersOrder());
check(layers.indexOf('sim-vehicles-down') < layers.indexOf('shadow-0') && layers.indexOf('sim-vehicles') < layers.indexOf('bshadow-b1') && layers.indexOf('decor-b2') < layers.indexOf('sim-vehicles-up'), 'Fahrzeuge: im Tunnel unter, auf Brücken über dem Gelände');
const drawnUp = await page.waitForFunction(() => window.__streetlab.sim.layerUp.drawn > 0 && window.__streetlab.sim.layer.drawn > 0 ? [window.__streetlab.sim.layerUp.drawn, window.__streetlab.sim.layer.drawn, window.__streetlab.sim.layerDown.drawn] : false, null, { timeout: 40000, polling: 200 }).then((h) => h.jsonValue()).catch(() => null);
check(!!drawnUp, `Fahrzeuge auf Brücke und Gelände gezeichnet (${JSON.stringify(drawnUp)})`);
await page.screenshot({ path: `${out}/ebenen-6-simulation.png` });
await page.evaluate(() => window.__streetlab.sim.stop());
check(!(await page.evaluate(() => ['sim-vehicles', 'sim-vehicles-up', 'sim-vehicles-down'].some((id) => window.__streetlab.map.getLayer(id)))), 'Simulation beendet: alle Fahrzeug-Ebenen entfernt');

// ---- 8. Speichern und Laden ---------------------------------------------------------------
n = await net();
await page.waitForTimeout(1500);
await page.reload();
await page.waitForFunction(() => window.__streetlab?.editor);
await page.waitForTimeout(800);
const m = await net();
const sig = (x) => JSON.stringify(Object.values(x.corridors).map((c) => c.structures ?? null).sort());
check(sig(m) === sig(n) && Object.values(m.corridors).filter((c) => c.structures).length >= 4, 'nach dem Neuladen: alle Bauwerke wieder da');
check((await page.evaluate(() => window.__streetlab.map.getLayoutProperty('surfaces-t', 'visibility'))) !== 'none', '„Tunnel zeigen“ wie zuletzt gewählt');

check(!errors.length, `keine Fehler im Browser${errors.length ? ': ' + errors.slice(0, 3).join(' · ') : ''}`);
console.log(failed ? `${failed} Fehler` : 'alles ok');
await browser.close();
process.exit(failed ? 1 : 0);
