// Nachfrage nach Straßenart: Straßenart im Straßen-Panel, Herkunft der Menge, Zufahrt/Sackgasse,
// Rückgängig, Speichern/Neuladen, Zählwerte vor Schätzung, Verkehrszählung BW (lokale Datei).
import { expect, ll, test } from './lib.mjs';

const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);

/**
 * Wie ein OSM-Import: Hauptstraße (Landesstraße, an beiden Enden abgeschnitten) mit drei
 * Wohnstraßen-Armen; jeder Arm endet an einem Querweg mit abgeschnittenem Ende (a) und
 * Wendehammer (b, Weg endet in OSM).
 */
function quarter(sim) {
  let n = 0;
  const S = (type, width, dir = 1) => ({ id: `q${n++}`, type, width, dir, lineRight: 'auto' });
  const haupt = () => [S('sidewalk', 2.5), S('bike', 2, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 2, 1), S('sidewalk', 2.5)];
  const wohn = () => [S('sidewalk', 2.5), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('parking', 2), S('sidewalk', 2.5)];
  const J = (control, roles) => ({ kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: false, stopLines: true, control, rbRadius: 15, rbLane: 6.5, ...(roles ? { roles } : {}) });
  const xs = [200, 400, 600];
  const roads = [{ id: 'haupt', name: 'Hauptstraße', points: [0, ...xs, 800].map((x) => ll(x, 0)), profile: haupt(), cls: 'secondary', ref: 'L 1', osm: { ways: [1] }, ends: { a: { cut: true }, b: { cut: true } } }];
  const junctions = {};
  xs.forEach((x, i) => {
    const y = i % 2 ? -150 : 150;
    roads.push({ id: `arm${i}`, name: `Wohnstraße ${i + 1}`, points: [ll(x, 0), ll(x, y)], profile: wohn(), cls: 'residential', osm: { ways: [10 + i] } });
    roads.push({ id: `quer${i}`, name: `Querweg ${i + 1}`, points: [ll(x - 90, y), ll(x, y), ll(x + 90, y)], profile: wohn(), cls: 'residential', osm: { b: 100 + i, ways: [30 + i] }, ends: { a: { cut: true }, b: { cut: false } } });
    junctions[key(ll(x, 0))] = J('priority', { 'haupt:f': 'main', 'haupt:b': 'main', [`arm${i}:f`]: 'yield' });
    junctions[key(ll(x, y))] = J('none');
  });
  // selbst gezeichnete Straße ohne Straßenart (Schätzung aus dem Querschnitt)
  roads.push({ id: 'neu', name: 'Neubau', points: [ll(800, 0), ll(950, 0)], profile: [S('sidewalk', 2.5), S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2.5)] });
  return { version: 1, name: 'Quartier', view: { center: ll(400, 0), zoom: 16.2 }, roads, junctions, sim: { profile: 'konstant', prefill: false, ...sim } };
}

const settings = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.sim ?? {})));
const corridor = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.corridors[id] ?? null)), id);
const nodeOf = (app, id, end) => app.ev(([id, end]) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes[window.__streetlab.store.project.net.corridors[id][end]])), [id, end]);
const entry = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.sim.entries.find((e) => e.id === id) ?? null)), id);
const hintOf = (page, label) => page.locator(`#panel .field:has(> label:text-is("${label}")) .hint`).first().innerText();

/** Simulation starten, anhalten, warten bis die Zufahrten da sind */
async function launch(app) {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
  });
  await expect.poll(() => app.ev(() => window.__streetlab.sim.entries.length > 0), { message: 'Zufahrten gerechnet' });
}
/** wartet, bis die Zufahrt pred erfüllt (nach Umbau startet die Simulation neu) */
const waitEntry = (app, id, pred, message) =>
  expect.poll(async () => {
    const e = await entry(app, id);
    return e && pred(e) ? e : false;
  }, { message, timeout: 15000 });

async function selectRoad(app, id) {
  await app.ev((id) => window.__streetlab.editor.select(id), id);
  await app.page.locator('#panel [data-action=road-class]').waitFor({ timeout: 5000 });
}

/** Zufahrtspunkt anklicken (Editor im Dock) */
async function openEntry(app, id) {
  const { page } = app;
  await app.ev((id) => {
    const S = window.__streetlab;
    S.map.jumpTo({ center: S.sim.entries.find((x) => x.id === id).lngLat, zoom: 17.5 });
  }, id);
  const at = await expect.poll(
    () =>
      app.ev((id) => {
        const S = window.__streetlab;
        const e = S.sim.entries.find((x) => x.id === id);
        const p = S.map.project(e.lngLat);
        const hit = S.map.queryRenderedFeatures([p.x, p.y], { layers: ['sim-entries'] }).some((f) => f.properties.id === id);
        const r = document.getElementById('map').getBoundingClientRect();
        return hit && { x: p.x + r.left, y: p.y + r.top };
      }, id),
    { message: `Zufahrtspunkt ${id} gezeichnet` },
  );
  await page.mouse.move(at.x, at.y, { steps: 3 });
  await page.mouse.click(at.x, at.y);
  const ed = page.locator(`#dock .sim-entry[data-entry="${id}"]`);
  await ed.waitFor({ timeout: 5000 });
  return ed;
}
const stat = (ed, label) => ed.locator('.sim-stats > div', { hasText: label }).locator('b').innerText();

test('Straßenart im Straßen-Panel: Anzeige, Ändern, Rückgängig, Neuladen', { project: quarter() }, async ({ page, app, expect }) => {
  await selectRoad(app, 'haupt');
  expect(await page.locator('#panel [data-action=road-class]').inputValue(), 'aus dem Import').toBe('secondary');
  expect(await hintOf(page, 'Straßenart'), 'Wert und Herkunft').toBe('370 Kfz/h je Fahrstreifen und Richtung zur Spitzenstunde (festgelegt)');
  await selectRoad(app, 'neu');
  expect(await page.locator('#panel [data-action=road-class]').inputValue(), 'gezeichnet: automatisch').toBe('');
  expect(await page.locator('#panel [data-action=road-class] option[value=""]').innerText()).toBe('Automatisch: Sammelstraße');
  expect(await hintOf(page, 'Straßenart')).toBe('180 Kfz/h je Fahrstreifen und Richtung zur Spitzenstunde (geschätzt aus dem Querschnitt)');

  await selectRoad(app, 'arm0');
  await page.selectOption('#panel [data-action=road-class]', 'tertiary');
  expect((await corridor(app, 'arm0')).cls, 'geändert').toBe('tertiary');
  expect(await hintOf(page, 'Straßenart')).toContain('180 Kfz/h');
  await app.undo();
  expect((await corridor(app, 'arm0')).cls, 'Rückgängig').toBe('residential');
  await app.redo();
  expect((await corridor(app, 'arm0')).cls, 'Wiederholen').toBe('tertiary');
  await selectRoad(app, 'neu');
  await page.selectOption('#panel [data-action=road-class]', 'living_street');
  await app.settled();
  expect((await app.project()).net.corridors.neu.cls, 'gespeichert').toBe('living_street');
  await app.reload();
  expect((await corridor(app, 'arm0')).cls, 'nach Neuladen').toBe('tertiary');
  expect((await corridor(app, 'neu')).cls).toBe('living_street');
  await selectRoad(app, 'neu');
  expect(await page.locator('#panel [data-action=road-class]').inputValue()).toBe('living_street');
  // zurück auf automatisch
  await page.selectOption('#panel [data-action=road-class]', '');
  expect((await corridor(app, 'neu')).cls, 'automatisch: Feld entfällt').toBe(undefined);
  await app.expectHealthy();
});

test('Herkunft der Menge und Hinweis; Ändern der Straßenart ändert die Nachfrage', { project: quarter() }, async ({ page, app, expect }) => {
  expect(await page.locator('#panel [data-note=demand]').innerText()).toContain('Schätzungen nach Straßenart');
  expect(await page.locator('#panel [data-action=sim-flow-mode] button.on').getAttribute('data-value')).toBe('class');
  await launch(app);
  const ids = await app.ev(() => window.__streetlab.sim.entries.map((e) => e.id).sort());
  expect(ids, 'Zufahrten und Sackgassen').toEqual(['haupt:a', 'neu:b', 'quer0-2:b', 'quer0:a', 'quer1-2:b', 'quer1:a', 'quer2-2:b', 'quer2:a']);
  const e0 = await entry(app, 'quer0:a');
  expect([e0.cls, e0.role, e0.why, e0.source, e0.demand], 'abgeschnittene Wohnstraße').toEqual(['residential', 'entry', 'cut', 'class', 50]);
  const h = await entry(app, 'haupt:a');
  expect([h.cls, h.source, h.demand], 'Hauptstraße').toEqual(['secondary', 'class', 370]);
  const d = await entry(app, 'quer0-2:b');
  expect([d.role, d.why, d.source, d.demand], 'Wendehammer').toEqual(['dead', 'osm', 'dead', 15]);

  const ed = await openEntry(app, 'quer0:a');
  expect(await ed.locator('.kicker').textContent()).toBe('Zufahrt');
  expect(await stat(ed, 'Quelle'), 'Herkunft').toBe('geschätzt (Wohnstraße)');
  expect(await stat(ed, 'Straßenart')).toBe('Wohnstraße');
  await page.keyboard.press('Escape');

  await selectRoad(app, 'quer0');
  await page.selectOption('#panel [data-action=road-class]', 'tertiary');
  await waitEntry(app, 'quer0:a', (e) => e.demand === 180 && e.cls === 'tertiary', 'Sammelstraße: 180 Kfz/h');
  await app.undo();
  await waitEntry(app, 'quer0:a', (e) => e.demand === 50 && e.cls === 'residential', 'Rückgängig: wieder 50 Kfz/h');
  await app.expectHealthy();
});

test('Zufahrt oder Sackgasse umschalten: Straßen-Panel, Zufahrts-Editor, Rückgängig, Neuladen', { project: quarter() }, async ({ page, app, expect }) => {
  await launch(app);
  await selectRoad(app, 'quer0-2');
  const seg = '#panel [data-action=end-role-b]';
  expect(await page.locator(`${seg} button.on`).getAttribute('data-value'), 'Wendehammer').toBe('dead');
  expect(await hintOf(page, 'Ende')).toBe('Weg endet auch in OpenStreetMap · 15 Kfz/h Anliegerverkehr');
  await page.click(`${seg} button[data-value=entry]`);
  expect((await nodeOf(app, 'quer0-2', 'b')).role, 'von Hand Zufahrt').toBe('entry');
  expect(await page.locator(`${seg} button.on`).getAttribute('data-value')).toBe('entry');
  expect(await hintOf(page, 'Ende')).toBe('von Hand gesetzt · volle Zufahrt');
  await waitEntry(app, 'quer0-2:b', (e) => e.role === 'entry' && e.why === 'user' && e.demand === 50, 'jetzt Zufahrt mit 50 Kfz/h');
  await app.undo();
  expect((await nodeOf(app, 'quer0-2', 'b')).role, 'Rückgängig').toBe(undefined);
  await waitEntry(app, 'quer0-2:b', (e) => e.role === 'dead' && e.demand === 15, 'wieder Sackgasse');

  // im Zufahrts-Editor
  let ed = await openEntry(app, 'quer1-2:b');
  expect(await ed.locator('.kicker').textContent()).toBe('Sackgasse');
  expect(await stat(ed, 'Quelle')).toBe('Sackgasse (Wohnstraße)');
  await ed.locator('[data-action=entry-role] button[data-value=entry]').click();
  expect((await nodeOf(app, 'quer1-2', 'b')).role).toBe('entry');
  ed = page.locator('#dock .sim-entry[data-entry="quer1-2:b"]');
  expect(await ed.locator('.kicker').textContent()).toBe('Zufahrt');
  await waitEntry(app, 'quer1-2:b', (e) => e.role === 'entry' && e.demand === 50, 'Editor: Zufahrt');
  await page.keyboard.press('Escape');

  // abgeschnittenes Ende von Hand zur Sackgasse, gespeichert
  await selectRoad(app, 'haupt');
  await page.click('#panel [data-action=end-role-a] button[data-value=dead]');
  expect((await nodeOf(app, 'haupt', 'a')).role).toBe('dead');
  await app.settled();
  await app.reload();
  expect((await nodeOf(app, 'haupt', 'a')).role, 'nach Neuladen').toBe('dead');
  expect((await nodeOf(app, 'quer1-2', 'b')).role).toBe('entry');
  await selectRoad(app, 'haupt');
  expect(await page.locator('#panel [data-action=end-role-a] button.on').getAttribute('data-value')).toBe('dead');
  await page.click('#panel [data-action=end-auto-a]');
  expect((await nodeOf(app, 'haupt', 'a')).role, 'Automatisch').toBe(undefined);
  expect(await hintOf(page, 'Anfang')).toBe('am Rand des Ausschnitts abgeschnitten · volle Zufahrt');
  await app.expectHealthy();
});

test('Zählwerte überstimmen die Schätzung', { project: quarter() }, async ({ page, app, expect }) => {
  await launch(app);
  await app.page.setInputFiles('[data-action=sim-counts-file]', { name: 'z.csv', mimeType: 'text/plain', buffer: Buffer.from('zufahrt;stunde;kfz_h\nquer0:a;8;640\n') });
  await expect.poll(async () => (await settings(app)).entries?.['quer0:a']?.counts?.[8] === 640, { message: 'Zählung übernommen' });
  // gleichmäßiger Tagesgang: Zählung über den Tag nach Werktag ergänzt, Stunde 8 = 640
  await app.ev(() => window.__streetlab.sim.update({ start: 8 * 3600, profile: 'werktag' }));
  await app.ev(() => window.__streetlab.sim.restart());
  const e = await waitEntry(app, 'quer0:a', (e) => e.source === 'count', 'Quelle Zählung');
  expect(e.counted, 'Zählung aktiv').toBe(true);
  expect(Math.abs(e.demand - 640) < 120, `Nachfrage aus der Zählung (${Math.round(e.demand)} Kfz/h statt 50)`).toBe(true);
  const ed = await openEntry(app, 'quer0:a');
  expect(await stat(ed, 'Quelle')).toBe('Zählung');
  await ed.locator('[data-action=entry-counts-clear]').click();
  await waitEntry(app, 'quer0:a', (x) => x.source === 'class', 'ohne Zählung wieder geschätzt');
  await app.expectHealthy();
});

test('Verkehrszählung BW übernehmen: Zählstelle, Herkunft, Namensnennung, Rückgängig', async ({ page, app, expect }) => {
  // B 464 bei Böblingen-Hulb, Zählstelle 73201110 (DTV 34.417) liegt auf der Straße
  const st = [9.008675, 48.648727];
  const at = (dx, dy) => [st[0] + dx / (111320 * Math.cos((st[1] * Math.PI) / 180)), st[1] + dy / 111320];
  let n = 0;
  const S = (type, width, dir = 1) => ({ id: `b${n++}`, type, width, dir, lineRight: 'auto' });
  const prof = () => [S('sidewalk', 2.5), S('drive', 3.5, -1), S('drive', 3.5, 1), S('sidewalk', 2.5)];
  await app.setProject({
    version: 1,
    name: 'B 464',
    view: { center: st, zoom: 16 },
    roads: [
      { id: 'b464', name: 'B 464', ref: 'B 464', cls: 'primary', points: [at(-250, 0), at(250, 0)], profile: prof(), osm: { ways: [1] }, ends: { a: { cut: true }, b: { cut: true } } },
      { id: 'k', name: 'Kreisstraße', ref: 'K 1077', cls: 'tertiary', points: [at(-200, 40), at(200, 40)], profile: prof(), osm: { ways: [2] }, ends: { a: { cut: true }, b: { cut: true } } },
    ],
    sim: { profile: 'konstant', prefill: false },
  });
  expect(await page.locator('#panel [data-note=svz]').innerText(), 'Namensnennung').toContain('MobiData BW, SVZ 2024, Lizenz dl-de/by-2-0');
  await page.click('#panel [data-action=sim-svz]');
  await expect.poll(async () => (await page.locator('#panel [data-note=svz]').innerText()).includes('Zählstelle'), { message: 'Meldung' });
  expect((await page.locator('#panel [data-note=svz]').innerText()).split('\n')[0]).toBe('1 Zählstelle, 1 Straßenzüge mit gemessenem DTV');
  const c = await corridor(app, 'b464');
  expect([c.dtv, c.svz], 'gemessener DTV am Straßenzug').toEqual([34417, '73201110']);
  expect((await corridor(app, 'k')).dtv, 'Kreisstraße ohne Zählstelle').toBe(undefined);
  await selectRoad(app, 'b464');
  expect(await hintOf(page, 'Straßenart')).toBe('DTV 34.417 → 1.514 Kfz/h je Richtung zur Spitzenstunde (gemessen: SVZ 2024, Zählstelle 73201110)');
  await app.ev(() => window.__streetlab.editor.select(null));
  await launch(app);
  const e = await waitEntry(app, 'b464:a', (x) => x.source === 'dtv', 'Zufahrt mit gemessenem DTV');
  expect(Math.round(e.demand), 'DTV × 8 % × 0,55').toBe(1514);
  const ed = await openEntry(app, 'b464:a');
  expect(await stat(ed, 'Quelle')).toBe('gemessen: SVZ 2024, Zählstelle 73201110');
  await page.keyboard.press('Escape');
  await app.undo();
  expect((await corridor(app, 'b464')).dtv, 'Rückgängig entfernt den Wert').toBe(undefined);
  await app.expectHealthy();
});
