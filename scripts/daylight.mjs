// Tageszeit: Tag/Abend/Nacht/Automatisch, Abdunklung, Straßenlaternen entlang der Ränder,
// Scheinwerfer der Fahrzeuge, Uhr der Simulation, Speichern der Wahl, Palette.
// Aufruf: PORT=5180 node scripts/daylight.mjs <ausgabeordner>
import { kit, ev, idle, px, brightness } from './pagekit.mjs';
import { scenes, ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const { check, open, done } = await kit();

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
const narrow = [S('a', 'sidewalk', 2.5), S('c', 'drive', 3.25, -1), S('d', 'drive', 3.25, 1), S('f', 'sidewalk', 2.5)];
const wide = [S('w1', 'sidewalk', 3), S('w2', 'drive', 3.25, -1), S('w3', 'drive', 3.25, -1), S('w4', 'drive', 3.25, 1), S('w5', 'drive', 3.25, 1), S('w6', 'sidewalk', 3)];
const project = {
  version: 1, name: 'Tageszeit', basemap: 'sat', view: { center: ll(0, 30), zoom: 18 },
  roads: [
    { id: 'n', name: 'Schmal', smooth: false, points: [ll(-75, 0), ll(75, 0)], profile: narrow },
    { id: 'w', name: 'Breit', smooth: false, points: [ll(-75, 60), ll(75, 60)], profile: wide },
  ],
};

let { page } = await open(project);
const day = () => ev(page, () => ({ mode: window.__streetlab.daylight.mode, d: window.__streetlab.daylight.darkness, lamps: window.__streetlab.daylight.lamps, night: window.__streetlab.sim.layer.night }));
const layer = (id, prop) => ev(page, ([id, prop]) => (prop === 'visibility' ? window.__streetlab.map.getLayoutProperty(id, prop) : window.__streetlab.map.getPaintProperty(id, prop)), [id, prop]);
const seg = (v) => page.click(`#panel [data-action=daylight] button[data-value=${v}]`);

// ---- 1. Standard: Automatisch ohne Simulation = Tag ----------------------------------------------
let s = await day();
check(s.mode === 'auto' && s.d === 0, `Standard „Automatisch“, ohne Simulation Tag (${s.mode}, ${s.d})`);
check((await layer('ambience-shade', 'visibility')) === 'none' && (await layer('ambience-glow', 'visibility')) === 'none', 'am Tag keine Abdunklung, keine Laternen');
check(await ev(page, () => document.querySelector('#panel [data-action=daylight] button.on')?.dataset.value === 'auto'), 'Seitenleiste zeigt „Auto“');
// Stelle ohne Straße und ohne Laterne für die Helligkeit
const probe = await ev(page, (q) => { const s = window.__streetlab.map.project(q); return { x: s.x, y: s.y }; }, ll(0, 30));
await idle(page);
const bDay = await brightness(page, probe.x - 20, probe.y - 10, 40, 20);

// ---- 2. Nacht ----------------------------------------------------------------------------------------
await seg('night');
await page.waitForTimeout(500);
s = await day();
check(s.mode === 'night' && s.d === 1 && s.night === 1, `Nacht: Dunkelheit 1, Fahrzeuge bekommen sie mit (${s.d}, ${s.night})`);
check((await layer('ambience-shade', 'visibility')) === 'visible' && Math.abs((await layer('ambience-shade', 'fill-opacity')) - 0.7) < 1e-6, 'Abdunklung sichtbar (70 %)');
check((await layer('ambience-glow', 'visibility')) === 'visible' && (await layer('ambience-glow', 'circle-opacity')) > 0.45, 'Laternen leuchten');
await idle(page);
const bNight = await brightness(page, probe.x - 20, probe.y - 10, 40, 20);
check(bNight < bDay * 0.5, `Karte nachts deutlich dunkler (${bDay.toFixed(0)} → ${bNight.toFixed(0)})`);
await page.screenshot({ path: `${out}/daylight-night.png` });

// Laternen: schmale Straße wechselseitig, breite beidseitig; Abstand zum Rand (Kachelraster ~1 cm)
const lamps = await ev(page, () => window.__streetlab.map.querySourceFeatures('ambience-lamps').map((f) => f.geometry.coordinates));
const uniq = [...new Map(lamps.map((c) => [c.map((v) => v.toFixed(8)).join(','), c])).values()];
const O = ll(0, 0);
const k = Math.cos((O[1] * Math.PI) / 180);
const local = uniq.map(([x, y]) => [(x - O[0]) * 111320 * k, (y - O[1]) * 111320]);
const onNarrow = local.filter((p) => Math.abs(p[1]) < 20), onWide = local.filter((p) => Math.abs(p[1] - 60) < 20);
const offN = onNarrow.map((p) => Math.abs(p[1]).toFixed(2));
const offW = onWide.map((p) => Math.abs(p[1] - 60).toFixed(2));
check(s.lamps === uniq.length && onNarrow.length === 5 && offN.every((o) => Math.abs(o - 5.15) < 0.05), `schmale Straße: 5 Laternen 0,6 m innerhalb des Rands (${offN.join(' ')})`);
check(onNarrow.filter((p) => p[1] > 0).length === 3 && onNarrow.filter((p) => p[1] < 0).length === 2, 'schmale Straße: Laternen wechselseitig');
check(onWide.length === 10 && offW.every((o) => Math.abs(o - 8.9) < 0.05), `breite Straße (19 m): 5 Paare beidseitig (${onWide.length})`);
check(local.every((p) => Math.abs(p[0]) < 75), 'Laternen nur auf der Straßenlänge');

// Laternen folgen dem Netz
await ev(page, ([a, b]) => {
  const { store, net } = window.__streetlab;
  const prof = structuredClone(Object.values(store.project.net.corridors)[0].cross[0].profile);
  store.edit((m) => net.addCorridor(m, { pos: a }, [], { pos: b }, prof, 'Neu'), { reason: 'structure' });
}, [ll(-75, -40), ll(75, -40)]);
await page.waitForTimeout(700);
const more = (await day()).lamps;
check(more > s.lamps, `neue Straße bekommt Laternen (${s.lamps} → ${more})`);
await ev(page, () => window.__streetlab.store.undo());
await page.waitForTimeout(700);
check((await day()).lamps === s.lamps, 'Rückgängig nimmt sie wieder weg');

// ---- 3. Abend, Tag, Speichern der Wahl ---------------------------------------------------------------
await seg('dusk');
s = await day();
const glowDusk = await layer('ambience-glow', 'circle-opacity');
check(s.d === 0.55 && glowDusk > 0.2 && glowDusk < 0.45, `Abend: halb dunkel, Laternen schwächer (${s.d}, ${glowDusk.toFixed(2)})`);
const colDusk = await layer('ambience-shade', 'fill-color');
check(/^rgb\(/.test(colDusk) && colDusk !== 'rgb(8,18,46)', `Abend wärmer getönt als Nacht (${colDusk})`);
await seg('night');
await page.reload();
await page.waitForFunction(() => window.__streetlab?.daylight);
await page.waitForTimeout(500);
s = await day();
check(s.mode === 'night' && s.d === 1 && (await ev(page, () => localStorage.getItem('streetlab.daylight'))) === 'night', 'Wahl bleibt nach Neuladen');
await page.keyboard.press('Control+k');
await page.keyboard.type('tageszeit tag');
await page.keyboard.press('Enter');
await page.waitForTimeout(200);
s = await day();
check(s.mode === 'day' && s.d === 0 && (await layer('ambience-shade', 'visibility')) === 'none', 'Befehlspalette „Tageszeit: Tag“');
await page.close();

// ---- 4. Verlauf der Dunkelheit über den Tag ------------------------------------------------------------
({ page } = await open(project));
const curve = await ev(page, async () => {
  const { darknessAt } = await import('/src/daylight.ts');
  return [0, 5, 6.25, 7.5, 12, 17.5, 18.75, 20, 23, 24 + 12].map((h) => +darknessAt(h * 3600).toFixed(3));
});
check(JSON.stringify(curve) === JSON.stringify([1, 1, 0.5, 0, 0, 0, 0.5, 1, 1, 0]), `Dunkelheit über den Tag: ${curve.join(' ')}`);
await page.close();

// ---- 5. Automatisch folgt der Simulationsuhr; Scheinwerfer -------------------------------------------------
const st = structuredClone(scenes.stress);
st.basemap = 'none';
st.view = { center: ll(150, -10), zoom: 18.4 };
({ page } = await open(st));
await ev(page, () => window.__streetlab.sim.update({ start: 21 * 3600 }));
await page.click('[data-action=sim-play]');
await page.click('[data-action=sim-speed] button[data-value="10"]');
await page.waitForTimeout(3000);
s = await day();
const clock = await ev(page, () => window.__streetlab.sim.stats.clock);
check(s.mode === 'auto' && clock > 21 * 3600 && s.d === 1 && s.night === 1, `Automatisch: Simulation um ${(clock / 3600).toFixed(2)} Uhr → Nacht`);
const drawn = await ev(page, () => window.__streetlab.sim.layer.drawn);
check(drawn > 3, `Fahrzeuge fahren nachts mit Licht (${drawn} gezeichnet)`);
await idle(page);
await page.screenshot({ path: `${out}/daylight-sim-night.png` });
await ev(page, () => window.__streetlab.sim.pause());
await ev(page, () => window.__streetlab.sim.update({ start: 12 * 3600 }));
await ev(page, () => window.__streetlab.sim.restart());
await page.waitForTimeout(1500);
s = await day();
check(s.d === 0 && s.night === 0, `Neustart um 12 Uhr → Tag (${s.d})`);
await ev(page, () => window.__streetlab.sim.stop());
await page.waitForTimeout(300);
check((await day()).d === 0, 'Simulation beendet → wieder Tag');
await page.close();

// ---- 6. Brücken und Tunnel bei Nacht --------------------------------------------------------------------
const br = { ...structuredClone(scenes.bridge), basemap: 'none', view: { center: ll(0, 0), zoom: 18 } };
({ page } = await open(br));
const order = await ev(page, () => window.__streetlab.map.getStyle().layers.map((l) => l.id));
const at = (id) => order.indexOf(id);
check(
  at('decor-active') < at('ambience-shade') && at('ambience-lamps') < at('bshadow-b1') && at('decor-b2') < at('ambience-lamps-b') && at('ambience-lamps-b') < at('sim'),
  'Abdunklung unter den Brücken, Laternen je Ebene',
);
const deck = await ev(page, (q) => { const s = window.__streetlab.map.project(q); return { x: s.x, y: s.y }; }, ll(0, -18));
await page.click('#panel [data-action=daylight] button[data-value=day]');
await idle(page);
check(JSON.stringify(await layer('surfaces-b1', 'fill-color')) === '["get","color"]', 'am Tag Brücken in Originalfarbe');
const deckDay = await brightness(page, deck.x - 4, deck.y - 4, 8, 8);
await page.click('#panel [data-action=daylight] button[data-value=night]');
await page.waitForTimeout(500);
const tint = await ev(page, () => ['bshadow-b1', 'surfaces-b1', 'markings-b1', 'decor-b1', 'surfaces-b2'].map((id) => JSON.stringify(window.__streetlab.map.getPaintProperty(id, 'fill-color'))));
check(tint.every((t) => t.startsWith('["let"') && t.includes('0.3')), 'Brücken nachts in der Farbe abgedunkelt (70 %)');
const [w0, w1] = await ev(page, async () => {
  const { shadeColor } = await import('/src/daylight.ts');
  return [shadeColor([8, 18, 46], 0.7), shadeColor([8, 18, 46], 0)];
});
check(JSON.stringify(w0).includes('5.6') && JSON.stringify(w1).includes('["*",["at",0,["var","c"]],1]'), 'Mischung wie die Abdunklung (Farbe · 0,3 + Nachtton · 0,7)');
await idle(page);
const deckNight = await brightness(page, deck.x - 4, deck.y - 4, 8, 8);
check(deckNight < deckDay * 0.6, `Brücke nachts dunkler (${deckDay.toFixed(0)} → ${deckNight.toFixed(0)})`);
const lv = await ev(page, () => window.__streetlab.map.querySourceFeatures('ambience-lamps').map((f) => f.properties.lv));
check(lv.some((x) => x === 1) && lv.some((x) => x === 0) && lv.every((x) => x >= 0), `Laternen auf der Brücke eigene Ebene (${lv.filter((x) => x === 1).length} oben, ${lv.filter((x) => x === 0).length} Gelände)`);
await ev(page, () => window.__streetlab.sim.update({ start: 12 * 3600 }));
await page.click('[data-action=sim-play]');
await page.waitForFunction(() => window.__streetlab.sim.frames > 3, null, { timeout: 20000 }).catch(() => {});
const o2 = await ev(page, () => window.__streetlab.map.getLayersOrder());
const at2 = (id) => o2.indexOf(id);
check(at2('ambience-lamps') < at2('sim-vehicles') && at2('sim-vehicles') < at2('bshadow-b1') && at2('ambience-shade-b2') < at2('sim-vehicles-up'), 'Scheinwerfer über der Abdunklung, Fahrzeuge unter der Brücke bleiben darunter');
const nights = await ev(page, () => { const s = window.__streetlab.sim; return [s.layerDown.night, s.layer.night, s.layerUp.night]; });
check(nights.every((x) => x === 1), `alle Fahrzeugebenen bekommen die Dunkelheit (${nights.join(' ')})`);
await ev(page, () => window.__streetlab.sim.stop());
await page.close();
({ page } = await open({ ...structuredClone(scenes.tunnel), basemap: 'none' }));
const tl = await ev(page, async () => {
  const { lampPoints } = await import('/src/daylight.ts');
  const roads = window.__streetlab.store.project.roads.filter((r) => r.structures?.some((x) => x.kind === 'tunnel'));
  const inside = lampPoints(roads), open = lampPoints(roads.map((r) => ({ ...r, structures: undefined })));
  return { roads: roads.length, inside: inside.length, open: open.length, lv: inside.map((f) => f.properties.lv) };
});
check(tl.roads > 0 && tl.inside < tl.open && tl.lv.every((x) => x === 0), `im Tunnel keine Laternen (${tl.open} → ${tl.inside})`);
await page.close();

await done();
