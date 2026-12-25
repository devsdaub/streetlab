// Große Projekte in der Seitenleiste: gekürzte Straßenliste, Aufklappen, Neuaufbau-Zeit, Palette.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, expect, ll, test, xy } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));

// ---------------------------------------------------------------- Szenen (feste IDs)

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
/** zwei Fahrstreifen, 6 m; jede siebte Straße mit Gehwegen, 11 m */
const prof = (p, k) => (k % 7 === 6 ? [S(`${p}gl`, 'sidewalk', 2.5), S(`${p}fl`, 'drive', 3, -1), S(`${p}fr`, 'drive', 3, 1), S(`${p}gr`, 'sidewalk', 2.5)] : [S(`${p}fl`, 'drive', 3, -1), S(`${p}fr`, 'drive', 3, 1)]);
const name = (k) => `Weg ${String(k + 1).padStart(3, '0')}`;
/** n getrennte Straßen im Raster: 25 je Reihe, 20 m lang, 30 m / 25 m Abstand */
const grid = (n) =>
  Array.from({ length: n }, (_, k) => {
    const x0 = (k % 25) * 30 - 360, y = Math.floor(k / 25) * 25 - 100;
    return { id: `r${k + 1}`, name: name(k), points: [ll(x0, y), ll(x0 + 20, y)], profile: prof(`r${k + 1}.`, k), smooth: false };
  });
const scene = (n, extra = {}) => ({ version: 1, name: 'Großprojekt', basemap: 'none', view: { center: ll(0, 0), zoom: 15.5 }, roads: grid(n), ...extra });
const widthOf = (k) => (k % 7 === 6 ? '11,00 m' : '6,00 m');

/**
 * mein-stadtteil.json n-mal versetzt: IDs je Kopie umbenannt, Kreuzungs- und Streifen-Schlüssel
 * aus den verschobenen Punkten neu gebildet.
 */
function tiled(n) {
  const f = fixture('mein-stadtteil.json');
  const key = (p) => p.map((v) => v.toFixed(8)).join(',');
  const pts = new Map(f.roads.flatMap((r) => r.points.map((p) => [key(p), p])));
  const roads = [], junctions = {}, stripLinks = {};
  for (let k = 0; k < n; k++) {
    const d = [(k % 10) * 0.004, Math.floor(k / 10) * 0.003];
    const mv = (p) => [p[0] + d[0], p[1] + d[1]];
    const id = (s) => (k ? `${s}x${k}` : s);
    const strips = (pr) => pr.map((s) => ({ ...s, id: id(s.id) }));
    for (const r of f.roads)
      roads.push({ ...r, id: id(r.id), name: `${r.name} · ${k + 1}`, points: r.points.map(mv), profile: strips(r.profile), ...(r.sections ? { sections: r.sections.map((s) => ({ ...s, profile: strips(s.profile) })) } : {}) });
    for (const [jk, js] of Object.entries(f.junctions ?? {})) {
      const p = pts.get(jk);
      if (!p) continue;
      const conn = js.connections ? Object.fromEntries(Object.entries(js.connections).map(([a, bs]) => [id(a), bs.map(id)])) : undefined;
      junctions[key(mv(p))] = { ...js, ...(conn ? { connections: conn } : {}) };
    }
    for (const [lk, v] of Object.entries(f.stripLinks ?? {})) {
      const [ck, sid] = lk.split('|');
      const p = pts.get(ck);
      if (p) stripLinks[`${key(mv(p))}|${id(sid)}`] = id(v);
    }
  }
  return { ...f, basemap: 'none', name: `${f.name} × ${n}`, roads, junctions, stripLinks };
}

// ---------------------------------------------------------------- Hilfen

const P = '#panel';
/** Abschnitt „Straßen · N“ der Projektübersicht */
const roadGroup = (page) => page.locator(`${P} section.group`).filter({ has: page.locator('h3', { hasText: /^Straßen · \d+$/ }) });
const items = (page) => roadGroup(page).locator('ul.list > li');
const moreBtn = (page) => page.locator(`${P} [data-action=roads-all]`);
const selId = (app) => app.ev(() => window.__streetlab.editor.selectedId);

/** Kopf, Einträge (Name, Breite) und Knopf der Liste */
const listing = (page) =>
  page.evaluate(() => {
    const g = [...document.querySelectorAll('#panel section.group')].find((s) => /^Straßen · /.test(s.querySelector('h3')?.textContent ?? ''));
    if (!g) return null;
    const btn = g.querySelector('[data-action=roads-all]');
    return {
      head: g.querySelector('h3').textContent,
      rows: [...g.querySelectorAll('ul.list > li')].map((l) => [l.children[0].textContent, l.children[1].textContent]),
      button: btn ? { text: btn.textContent.trim(), visible: btn.getBoundingClientRect().height > 0, inGroup: g.contains(btn) } : null,
    };
  });

/** Liste prüfen: Kopf, n Einträge in Projektreihenfolge, Knopf ja/nein */
async function expectList(app, expect, { total, shown, button, note = '' }) {
  const l = await listing(app.page);
  expect(!!l, `${note}Straßenliste sichtbar`).toBeTruthy();
  expect(l.head, `${note}Überschrift`).toBe(`Straßen · ${total}`);
  expect(l.rows.length, `${note}Einträge`).toBe(shown);
  const names = await app.ev(() => window.__streetlab.store.project.roads.map((r) => r.name));
  expect(names.length, `${note}Straßen im Projekt`).toBe(total);
  expect(l.rows.map((r) => r[0]), `${note}Einträge = erste ${shown} Straßen in Projektreihenfolge`).toEqual(names.slice(0, shown));
  if (button) {
    expect(l.button, `${note}Knopf „Alle … anzeigen“`).toEqual({ text: `Alle ${total.toLocaleString('de-DE')} Straßen anzeigen`, visible: true, inGroup: true });
  } else expect(l.button, `${note}kein Knopf`).toBe(null);
  return l;
}

/** Kamera, die ein Klick auf den Listeneintrag ergeben muss (wie Panel.zoomTo) */
const cameraFor = (app, id) =>
  app.ev((id) => {
    const S = window.__streetlab;
    const r = S.store.road(id);
    const lng = r.points.map((p) => p[0]), lat = r.points.map((p) => p[1]);
    const cam = S.map.cameraForBounds([[Math.min(...lng), Math.min(...lat)], [Math.max(...lng), Math.max(...lat)]], { padding: 120, maxZoom: 19 });
    return { zoom: cam.zoom, center: [cam.center.lng, cam.center.lat] };
  }, id);
const camera = (app) => app.ev(() => ({ zoom: window.__streetlab.map.getZoom(), center: window.__streetlab.map.getCenter().toArray() }));

/** Ein Klick im Inspektor: Dauer bis zum neu aufgebauten Panel (ms) */
const timedClick = (app, selector) =>
  app.ev((sel) => {
    const panel = document.getElementById('panel');
    const head = panel.querySelector('header');
    const el = panel.querySelector(sel);
    if (!el) return { error: `fehlt: ${sel}` };
    const t0 = performance.now();
    el.click();
    const ms = performance.now() - t0;
    return { ms, rebuilt: !!head && !head.isConnected && !!panel.querySelector('header') };
  }, selector);

/** Karte setzen; jumpTo-Ergebnis (Karte) nicht zurückgeben */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}

/** Messwerte bei E2E_VERBOSE ausgeben */
const report = (what, xs) => process.env.E2E_VERBOSE && console.log(`     ${what}: ${xs.map((t) => t.toFixed(1)).join(" · ")} ms`);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// ---------------------------------------------------------------- Tests

test('250 Straßen: Liste zeigt genau 200 Einträge und den Knopf „Alle 250 Straßen anzeigen“', { project: scene(250) }, async ({ app, page, expect }) => {
  expect(await app.counts(), 'Netz: 250 getrennte Straßenzüge').toEqual({ corridors: 250, nodes: 500, roads: 250 });
  const l = await expectList(app, expect, { total: 250, shown: 200, button: true });
  // Breitenangabe je Eintrag
  expect(l.rows.slice(0, 7).map((r) => r[1]), 'Breiten der ersten sieben').toEqual([0, 1, 2, 3, 4, 5, 6].map(widthOf));
  expect(l.rows[199], 'Eintrag 200').toEqual([name(199), widthOf(199)]);
  expect(l.rows.some((r) => r[0] === name(200)), 'Weg 201 noch nicht gelistet').toBeFalsy();
  // Knopf liegt unter der Liste
  const pos = await page.evaluate(() => {
    const g = [...document.querySelectorAll('#panel section.group')].find((s) => /^Straßen · /.test(s.querySelector('h3')?.textContent ?? ''));
    return { ul: g.querySelector('ul.list').getBoundingClientRect().bottom, btn: g.querySelector('[data-action=roads-all]').getBoundingClientRect().top };
  });
  expect(pos.btn, 'Knopf unterhalb der Liste').toBeGreaterThanOrEqual(pos.ul - 0.5);
  expect(await moreBtn(page).getAttribute('class'), 'Knopf unauffällig (ghost)').toContain('ghost');
  expect(await page.locator(`${P} [data-action=roads-all]`).count(), 'genau ein Knopf').toBe(1);
  await app.expectHealthy();
  app.record('liste', { head: l.head, n: l.rows.length, button: l.button.text });
});

test('„Alle 250 Straßen anzeigen“: 250 Einträge, Knopf weg; Eintrag 230 wählt und zoomt die Straße', { project: scene(250) }, async ({ app, page, expect }) => {
  const before = await camera(app);
  await moreBtn(page).click();
  await app.settled();
  const l = await expectList(app, expect, { total: 250, shown: 250, button: false, note: 'aufgeklappt: ' });
  expect(l.rows[249], 'letzter Eintrag').toEqual([name(249), widthOf(249)]);
  // Aufklappen ändert weder Netz noch Ansicht
  expect(await app.counts(), 'Netz unverändert').toEqual({ corridors: 250, nodes: 500, roads: 250 });
  expect(await camera(app), 'Kamera unverändert').toEqual(before);
  expect(await selId(app), 'nichts gewählt').toBe(null);

  const target = await app.ev(() => window.__streetlab.store.project.roads[229].id);
  expect(target, 'Eintrag 230 = Straße r230').toBe('r230');
  const want = await cameraFor(app, target);
  const row = items(page).nth(229);
  expect(await row.locator('span').first().textContent(), 'Text Eintrag 230').toBe(name(229));
  await row.click();
  await app.settled();
  expect(await selId(app), 'Eintrag 230 wählt r230').toBe('r230');
  const cam = await camera(app);
  expect(cam.zoom, `Zoom wie fitBounds (${want.zoom})`).toBeCloseTo(want.zoom, 1e-6);
  const d = Math.hypot(...xy(cam.center).map((v, i) => v - xy(want.center)[i]));
  expect(d, 'Mitte auf der Straße (m)').toBeLessThan(0.05);
  expect(cam.zoom, 'herangezoomt').toBeGreaterThan(before.zoom + 1);
  const b = await app.ev(() => window.__streetlab.map.getBounds().toArray());
  const r = await app.ev(() => window.__streetlab.store.road('r230').points);
  expect(r.every((p) => p[0] >= b[0][0] && p[0] <= b[1][0] && p[1] >= b[0][1] && p[1] <= b[1][1]), 'ganze Straße im Bild').toBeTruthy();
  expect(await page.locator(`${P} .title-input`).inputValue(), 'Inspektor zeigt die Straße').toBe(name(229));
  expect(await page.locator(`${P} .inspector-head .kicker`).textContent(), 'Inspektor im Straßenmodus').toContain('Straße');
  await app.expectHealthy();
  app.record('gewählt', { id: await selId(app), zoom: +cam.zoom.toFixed(6) });
});

test('Straße wählen und zurück: Liste bleibt aufgeklappt; nach Neuladen wieder 200', { project: scene(250) }, async ({ app, page, expect }) => {
  await moreBtn(page).click();
  await app.settled();
  await expectList(app, expect, { total: 250, shown: 250, button: false, note: 'aufgeklappt: ' });
  // Eintrag 230 wählen, mit „Projekt“ zurück
  await items(page).nth(229).click();
  await app.settled();
  expect(await selId(app), 'gewählt').toBe('r230');
  expect(await roadGroup(page).count(), 'Straßenansicht ohne Liste').toBe(0);
  await page.locator(`${P} button.back`).click();
  await app.settled();
  expect(await selId(app), 'Auswahl aufgehoben').toBe(null);
  await expectList(app, expect, { total: 250, shown: 250, button: false, note: 'zurück per Knopf: ' });
  // Esc in der Karte: ebenfalls erweitert
  await items(page).nth(240).click();
  await app.settled();
  expect(await selId(app), 'Eintrag 241').toBe('r241');
  await app.key('Escape');
  expect(await selId(app), 'Esc hebt Auswahl auf').toBe(null);
  await expectList(app, expect, { total: 250, shown: 250, button: false, note: 'zurück per Esc: ' });
  // Bearbeitung ohne Projektwechsel kürzt nicht
  await page.locator(`${P} [data-action=traffic]`).first().click();
  await app.settled();
  await expectList(app, expect, { total: 250, shown: 250, button: false, note: 'nach Änderung: ' });

  await app.reload();
  await expectList(app, expect, { total: 250, shown: 200, button: true, note: 'nach Neuladen: ' });
  expect(await app.counts(), 'Netz nach Neuladen').toEqual({ corridors: 250, nodes: 500, roads: 250 });
  // erneut aufklappbar
  await moreBtn(page).click();
  await app.settled();
  await expectList(app, expect, { total: 250, shown: 250, button: false, note: 'nach Neuladen aufgeklappt: ' });
  await app.expectHealthy();
});

/** Befehl über die Palette ausführen (Suchtext, Befehls-Selektor) */
async function runCmd(app, query, sel) {
  const { page } = app;
  await page.keyboard.press('Control+k');
  await page.fill('[data-dialog=palette] .pal-input', query);
  const loc = page.locator(`#pal-list ${sel}`);
  await loc.first().waitFor({ timeout: 5000 });
  expect(await loc.count(), `Befehl ${sel}`).toBe(1);
  await loc.click();
  await app.settled();
}

test('Projektwechsel kürzt die aufgeklappte Liste wieder auf 200', { project: scene(250) }, async ({ app, page, expect }) => {
  await moreBtn(page).click();
  await app.settled();
  await expectList(app, expect, { total: 250, shown: 250, button: false, note: 'aufgeklappt: ' });
  const first = await app.ev(() => window.__streetlab.store.projectId);
  // neues, leeres Projekt
  await runCmd(app, 'neues projekt', '[data-command="project-new"]');
  await expect.poll(() => app.ev((id) => window.__streetlab.store.projectId !== id, first), { message: 'neues Projekt aktiv' });
  await app.settled();
  await expectList(app, expect, { total: 0, shown: 0, button: false, note: 'neues Projekt: ' });
  expect(await roadGroup(page).locator('p.muted').textContent(), 'Leerhinweis').toContain('Noch keine Straßen');
  // zurück zum Großprojekt
  await runCmd(app, 'projekt öffnen großprojekt', '[data-command^="project-open-"]');
  await expect.poll(() => app.ev((id) => window.__streetlab.store.projectId === id, first), { message: 'Großprojekt wieder aktiv' });
  await app.settled();
  await expectList(app, expect, { total: 250, shown: 200, button: true, note: 'wieder geöffnet: ' });
  expect(await app.counts(), 'Netz').toEqual({ corridors: 250, nodes: 500, roads: 250 });
  await app.expectHealthy();
});

test('Genau 200 Straßen: kein Knopf; 201. gezeichnet → Knopf; Löschen zurück auf 200 → Knopf weg', { project: scene(200) }, async ({ app, page, expect }) => {
  await expectList(app, expect, { total: 200, shown: 200, button: false, note: '200: ' });
  // 201. Straße abseits des Rasters zeichnen
  await jump(app, 0, -200, 17.6);
  await app.draw([[-40, -200], [40, -200]]);
  const c = await app.counts();
  expect(c, 'Netz: eine Straße mehr, ohne Verbindung').toEqual({ corridors: 201, nodes: 402, roads: 201 });
  const roads = await app.corridors();
  const fresh = roads.find((r) => !/^r\d+$/.test(r.id));
  expect(!!fresh, 'neue Straße im Netz').toBeTruthy();
  expect(Math.hypot(fresh.points[0][0] + 40, fresh.points[0][1] + 200) < 0.5 && Math.hypot(fresh.points.at(-1)[0] - 40, fresh.points.at(-1)[1] + 200) < 0.5, `Endpunkte ${JSON.stringify(fresh.points)}`).toBeTruthy();
  if (await selId(app)) await app.key('Escape');
  expect(await selId(app), 'Projektübersicht').toBe(null);
  const l = await expectList(app, expect, { total: 201, shown: 200, button: true, note: '201: ' });
  expect(l.rows.some((r) => r[0] === fresh.name), 'neue Straße (Nr. 201) nicht in den ersten 200').toBeFalsy();
  await app.expectHealthy('201: ');

  // neue Straße in der Karte wählen und mit Entf löschen
  await app.click(0, -200);
  await app.settled();
  expect(await selId(app), 'neue Straße gewählt').toBe(fresh.id);
  await app.key('Delete');
  expect(await app.counts(), 'Netz zurück auf 200').toEqual({ corridors: 200, nodes: 400, roads: 200 });
  expect(await selId(app), 'Auswahl weg').toBe(null);
  await expectList(app, expect, { total: 200, shown: 200, button: false, note: 'nach Löschen: ' });

  // Rückgängig bringt Straße und Knopf zurück, Wiederholen nimmt beide wieder weg
  await app.undo();
  if (await selId(app)) await app.key('Escape');
  await expectList(app, expect, { total: 201, shown: 200, button: true, note: 'Rückgängig: ' });
  await app.redo();
  await expectList(app, expect, { total: 200, shown: 200, button: false, note: 'Wiederholen: ' });
  await app.expectHealthy('Ende: ');
});

test('201 Straßen aufgeklappt, eine gelöscht: 200 Einträge, kein Knopf, Liste vollständig', { project: scene(201) }, async ({ app, page, expect }) => {
  await expectList(app, expect, { total: 201, shown: 200, button: true });
  await moreBtn(page).click();
  await app.settled();
  await expectList(app, expect, { total: 201, shown: 201, button: false, note: 'aufgeklappt: ' });
  // letzten Eintrag über die Liste wählen und im Inspektor löschen
  await items(page).nth(200).click();
  await app.settled();
  expect(await selId(app)).toBe('r201');
  await page.locator(`${P} button[title="Straße löschen"]`).click();
  await app.settled();
  expect(await app.counts(), 'Netz').toEqual({ corridors: 200, nodes: 400, roads: 200 });
  await expectList(app, expect, { total: 200, shown: 200, button: false, note: 'nach Löschen: ' });
  await app.expectHealthy();
});

test('mein-stadtteil: Seitenleiste baut sich nach einer Änderung schnell neu auf (< 100 ms)', { project: fixture('mein-stadtteil.json') }, async ({ app, page, expect }) => {
  const n = (await app.counts()).roads;
  expect(n, 'Straßen aus mein-stadtteil.json').toBeGreaterThan(0);
  await expectList(app, expect, { total: n, shown: n, button: false });
  const times = [];
  for (let i = 0; i < 4; i++)
    for (const v of ['us', 'de']) {
      const r = await timedClick(app, `[data-fold=look] button[data-value="${v}"]`);
      expect(r.error ?? null, 'Markierungsknopf').toBe(null);
      expect(r.rebuilt, `Panel neu aufgebaut (${v})`).toBe(true);
      times.push(r.ms);
      await app.settled();
      expect((await app.project()).markingStyle ?? 'de', `Markierung ${v} im Projekt`).toBe(v);
    }
  report('Neuaufbau', times);
  expect(median(times), `Median Neuaufbau (${times.map((t) => t.toFixed(1)).join(', ')} ms)`).toBeLessThan(100);
  expect(Math.max(...times), 'langsamster Neuaufbau').toBeLessThan(250);
  await app.expectHealthy();
});

test('mein-stadtteil × 50 (über 200 Straßen): Neuaufbau < 100 ms, Palette-Filter je Taste < 16 ms', { project: tiled(50), timeout: 150000 }, async ({ app, page, expect }) => {
  const c = await app.counts();
  expect(c.roads, 'mehr als 200 Straßen').toBeGreaterThan(200);
  await expectList(app, expect, { total: c.roads, shown: 200, button: true });
  app.record('counts', c);
  const nets = await app.checkNet();
  expect(nets.slice(0, 3), 'Netz-Invarianten').toEqual([]);

  // Neuaufbau nach einer Änderung (Markierung umschalten)
  const times = [];
  for (let i = 0; i < 3; i++)
    for (const v of ['us', 'de']) {
      const r = await timedClick(app, `[data-fold=look] button[data-value="${v}"]`);
      expect(r.error ?? null, 'Markierungsknopf').toBe(null);
      expect(r.rebuilt, `Panel neu aufgebaut (${v})`).toBe(true);
      times.push(r.ms);
      await app.settled(30000);
    }
  await expectList(app, expect, { total: c.roads, shown: 200, button: true, note: 'nach Änderungen: ' });
  report('Neuaufbau', times);
  expect(median(times), `Median Neuaufbau (${times.map((t) => t.toFixed(1)).join(', ')} ms)`).toBeLessThan(100);
  expect(Math.max(...times), 'langsamster Neuaufbau').toBeLessThan(300);

  // aufgeklappt: Neuaufbau mit allen Einträgen
  await moreBtn(page).click();
  await app.settled(30000);
  await expectList(app, expect, { total: c.roads, shown: c.roads, button: false, note: 'aufgeklappt: ' });
  const full = [];
  for (const v of ['us', 'de']) {
    const r = await timedClick(app, `[data-fold=look] button[data-value="${v}"]`);
    expect(r.rebuilt, 'Panel neu aufgebaut (alle)').toBe(true);
    full.push(r.ms);
    await app.settled(30000);
  }
  report('Neuaufbau aufgeklappt', full);
  expect(Math.max(...full), `Neuaufbau aufgeklappt (${full.map((t) => t.toFixed(1)).join(', ')} ms)`).toBeLessThan(250);

  // Palette: Dauer je Tastendruck bis zur neuen Liste
  await page.keyboard.press('Control+k');
  await expect.poll(() => page.evaluate(() => !document.querySelector('[data-dialog=palette]').hidden), { message: 'Palette offen' });
  await page.evaluate(() => {
    const input = document.querySelector('[data-dialog=palette] .pal-input');
    window.__palTimes = [];
    let t0 = 0;
    window.addEventListener('input', () => (t0 = performance.now()), true);
    input.addEventListener('input', () => window.__palTimes.push(performance.now() - t0));
  });
  const q = 'kreisverkehr';
  for (const ch of q) await page.keyboard.type(ch);
  const pal = await page.evaluate(() => ({
    times: window.__palTimes,
    value: document.querySelector('[data-dialog=palette] .pal-input').value,
    items: [...document.querySelectorAll('#pal-list .pal-item')].map((x) => ({ id: x.dataset.command, label: x.querySelector('.pal-label').textContent })),
  }));
  expect(pal.value, 'Suchtext').toBe(q);
  expect(pal.times.length, 'eine Messung je Taste').toBe(q.length);
  report('Palette je Taste', pal.times);
  expect(median(pal.times), `Filter je Taste (${pal.times.map((t) => t.toFixed(1)).join(', ')} ms)`).toBeLessThan(16);
  expect(Math.max(...pal.times), 'langsamste Taste').toBeLessThan(50);
  expect(pal.items[0]?.id, 'Treffer oben: Kreisverkehr-Werkzeug').toBe('tool-roundabout');
  expect(pal.items.at(-1), 'Ortssuche als letzter Eintrag').toEqual({ id: 'place-search', label: 'Ort suchen: „kreisverkehr“' });
  // Treffer per Enter ausführen
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await app.mode()) === 'roundabout', { message: 'Kreisverkehr-Werkzeug aktiv' });
  await app.key('Escape');
  expect(await app.mode()).toBe('select');
  app.record('palette', pal.items.map((x) => x.id));
  expect(app.net.searches, 'keine Ortssuche ausgelöst').toEqual([]);
  await app.expectHealthy();
});
