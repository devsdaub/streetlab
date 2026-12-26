// Verkehrssimulation: Ablauf, Zeitraffer, Nachfrage, Zählwerte, Gebiete, Zufahrten, Signalprogramme, Verkehrslage.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, expect, ll, test } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
const SIG = { kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: false, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 };

/** Hauptstraße mit Querstraßen, Regelung je Kreuzung */
function mainStreet({ xs = [0, 200, 400], control = () => 'signals', sim } = {}) {
  let n = 0;
  const S = (type, width, dir = 1) => ({ id: `u${n++}`, type, width, dir, lineRight: 'auto' });
  const prof = () => [S('sidewalk', 2.5), S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2.5)];
  return {
    version: 1,
    name: 'Simulation',
    view: { center: ll(200, 0), zoom: 16.4 },
    roads: [
      { id: 'haupt', name: 'Hauptstraße', profile: prof(), points: [[-200, 0], ...xs.map((x) => [x, 0]), [600, 0]].map(([x, y]) => ll(x, y)) },
      ...xs.map((x, i) => ({ id: 'q' + i, name: 'Querstraße ' + (i + 1), profile: prof(), points: [ll(x, -150), ll(x, 0), ll(x, 150)] })),
    ],
    junctions: Object.fromEntries(xs.map((x, i) => [key(ll(x, 0)), { ...SIG, control: control(i) }])),
    ...(sim ? { sim } : {}),
  };
}

/** Ampelkreuzung, an der alle Einbahnstraßen nur hineinführen */
function deadEnds() {
  let n = 0;
  const one = () => [{ id: `e${n++}`, type: 'drive', width: 3.5, dir: 1, lineRight: 'auto' }];
  return {
    version: 1,
    name: 'Sackgasse',
    view: { center: ll(0, 0), zoom: 17.5 },
    roads: [
      { id: 'w', name: 'West', profile: one(), points: [ll(-100, 0), ll(0, 0)] },
      { id: 'o', name: 'Ost', profile: one(), points: [ll(100, 0), ll(0, 0)] },
      { id: 's', name: 'Süd', profile: one(), points: [ll(0, -100), ll(0, 0)] },
    ],
    junctions: { [key(ll(0, 0))]: { ...SIG } },
  };
}

// ---------------------------------------------------------------- Hilfen

/** Zustand der Simulation (nur Lesen) */
const simState = (app) =>
  app.ev(() => {
    const s = window.__streetlab.sim;
    return { running: s.running, active: s.active, speed: s.speed, effective: s.effective, progress: s.progress, error: s.error, frames: s.frames, overlay: s.overlay, stats: s.stats && { ...s.stats } };
  });
const settings = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.sim ?? {})));
const text = (page, sel) => page.locator(sel).first().innerText();
const content = (page, sel) => page.locator(sel).first().textContent();
const disabled = (page, sel) => page.locator(sel).first().isDisabled();
const hasClass = (page, sel, cls) => page.locator(sel).first().evaluate((el, c) => el.classList.contains(c), cls);

/** Leertaste ohne Fokus auf Knopf oder Eingabefeld */
async function space(page) {
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Space');
}

/** wartet auf Kennzahlen, die pred erfüllen */
const waitStats = (app, pred, message, timeout = 15000) =>
  expect.poll(
    async () => {
      const s = await simState(app);
      return s.stats && pred(s.stats, s) ? s : false;
    },
    { timeout, message },
  );

/** Schieberegler setzen wie beim Loslassen */
const setRange = (loc, v) =>
  loc.evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);
/** Regler eines Felds nach Beschriftung */
const rangeOf = (page, label, scope = '#panel') => page.locator(`${scope} .field:has(> label:text-is("${label}")) input[type=range]`).first();
const valueOf = (page, label, scope = '#panel') => page.locator(`${scope} .field:has(> label:text-is("${label}")) .slider-value`).first().innerText();
const hintOf = (page, label, scope = '#panel') =>
  page
    .locator(`${scope} .field:has(> label:text-is("${label}")) .hint`)
    .first()
    .innerText({ timeout: 500 })
    .catch(() => null);

/** Simulation starten und sofort anhalten: Stand bei Zeit 0 */
const launchPaused = (app) =>
  app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
  });
/** Vorspulen ohne Bedienung; wartet auf die Kennzahlen danach */
async function fastForward(app, seconds) {
  const t0 = (await simState(app)).stats?.time ?? 0;
  await app.ev((s) => window.__streetlab.sim.fastForward(s), seconds);
  return waitStats(app, (st) => st.time >= t0 + seconds - 0.01, `Vorspulen ${seconds} s`);
}

/** Zählwerte-Datei über das versteckte Dateifeld laden */
async function loadCounts(app, content, name = 'zaehlung.csv') {
  const before = await app.ev(() => window.__streetlab.sim.importMsg);
  await app.ev(() => (window.__streetlab.sim.importMsg = '…'));
  await app.page.setInputFiles('[data-action=sim-counts-file]', { name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  const msg = await expect.poll(async () => {
    const m = await app.ev(() => window.__streetlab.sim.importMsg);
    return m !== '…' ? m : false;
  }, { message: 'Zählwerte eingelesen' });
  void before;
  expect(await text(app.page, '#sim-import-msg'), 'Meldung in der Seitenleiste').toBe(msg);
  return msg;
}

/** Karte verschieben (ohne die Karte als Ergebnis zu übertragen) */
async function jump(app, x, y) {
  await app.ev((c) => void window.__streetlab.map.jumpTo({ center: c }), ll(x, y));
  await app.settled();
}

/** Knoten-ID der Kreuzung an Meter-Punkt */
const nodeAt = (app, x, y) => app.ev((k) => Object.values(window.__streetlab.store.project.net.nodes).find((n) => `${n.pos[0].toFixed(8)},${n.pos[1].toFixed(8)}` === k)?.id, key(ll(x, y)));

/** Zufahrtspunkt in der Karte anfahren und anklicken; prüft Mauszeiger und Editor */
async function openEntry(app, id) {
  const { page } = app;
  await app.ev((id) => {
    const S = window.__streetlab;
    const e = S.sim.entries.find((x) => x.id === id);
    S.map.jumpTo({ center: e.lngLat, zoom: 17.5 });
  }, id);
  // Punkt gezeichnet und unter der Maus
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
  await page.mouse.move(at.x - 30, at.y - 30);
  await page.mouse.move(at.x, at.y, { steps: 4 });
  await expect.poll(() => app.ev(() => window.__streetlab.map.getCanvas().style.cursor === 'pointer'), { message: 'Mauszeiger über Zufahrt' });
  await page.mouse.click(at.x, at.y);
  await page.locator(`#dock .sim-entry[data-entry="${id}"]`).waitFor({ timeout: 5000 });
  return page.locator(`#dock .sim-entry[data-entry="${id}"]`);
}

// ---------------------------------------------------------------- Ablauf

test('Leertaste startet und pausiert, nicht in Eingabefeld oder Palette', { project: mainStreet() }, async ({ page, app, expect }) => {
  let s = await simState(app);
  expect(s.running || s.active, 'vor dem Start').toBe(false);
  expect(await text(page, '[data-action=sim-toggle]'), 'Panel-Knopf').toContain('Starten');
  expect(await hasClass(page, '[data-action=sim-play]', 'on'), 'Dock-Knopf aus').toBe(false);

  await space(page);
  s = await waitStats(app, (st, x) => x.running && st.vehicles > 0, 'Start per Leertaste');
  expect(await hasClass(page, '[data-action=sim-play]', 'on'), 'Dock-Knopf an').toBe(true);
  expect(await page.locator('[data-action=sim-play]').getAttribute('aria-pressed')).toBe('true');
  expect(await text(page, '[data-action=sim-toggle]'), 'Panel-Knopf läuft').toContain('Pause');

  // Eingabefeld: Leertaste tippt, steuert nicht
  await page.locator('#panel .title-input').focus();
  await page.keyboard.press('Space');
  expect((await simState(app)).running, 'Leertaste im Namensfeld').toBe(true);
  expect(await page.locator('#panel .title-input').inputValue(), 'Leerzeichen getippt').toContain(' ');
  // Palette: Leertaste ins Suchfeld
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+k');
  await page.locator('.pal-input').waitFor({ state: 'visible' });
  await page.keyboard.press('Space');
  expect(await page.locator('.pal-input').inputValue(), 'Leerzeichen in der Palette').toBe(' ');
  expect((await simState(app)).running, 'Leertaste in der Palette').toBe(true);
  await page.keyboard.press('Escape');
  await page.locator('.pal-input').waitFor({ state: 'hidden' });

  await space(page);
  await expect.poll(async () => !(await simState(app)).running, { message: 'Pause per Leertaste' });
  s = await simState(app);
  expect(s.active, 'pausiert, nicht beendet').toBe(true);
  expect(await text(page, '[data-action=sim-toggle]'), 'Panel-Knopf pausiert').toContain('Weiter');
  expect(await hasClass(page, '[data-action=sim-play]', 'on'), 'Dock-Knopf pausiert').toBe(false);
  // pausiert: Leertaste im Eingabefeld startet nicht
  await page.locator('#panel .title-input').focus();
  await page.keyboard.press('Space');
  expect((await simState(app)).running, 'pausiert, Leertaste im Namensfeld').toBe(false);
  await space(page);
  await expect.poll(async () => (await simState(app)).running, { message: 'Weiter per Leertaste' });
  await space(page);
  await expect.poll(async () => !(await simState(app)).running, { message: 'wieder Pause' });
  await app.expectHealthy();
});

test('Leeres Projekt: Start ohne Fehler, keine Fahrzeuge', async ({ page, app, expect }) => {
  await space(page);
  const s = await waitStats(app, (st, x) => x.running && st.time > 0.5, 'leere Simulation läuft');
  expect(s.stats.vehicles, 'Fahrzeuge').toBe(0);
  expect(s.stats.arrived, 'angekommen').toBe(0);
  expect(s.stats.demand, 'Nachfrage ohne Zufahrten').toBe(0);
  expect(s.error, 'kein Fehler').toBe(null);
  expect(await app.ev(() => window.__streetlab.sim.entries.length), 'keine Zufahrten').toBe(0);
  expect(await text(page, '#sim-stats'), 'Kennzahlen').toContain('Fahrzeuge im Netz');
  await space(page);
  await app.expectHealthy();
});

test('mein-stadtteil: nach Vorspulen Fahrzeuge unterwegs und angekommen', { project: fixture('mein-stadtteil.json') }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running, 'gestartet');
  await page.click('[data-action=sim-ff15]');
  await expect.poll(async () => (await simState(app)).progress === null && !(await disabled(page, '[data-action=sim-ff15]')), { timeout: 60000, message: 'Vorspulen fertig' });
  const s = await waitStats(app, (st) => st.time >= 900, 'Kennzahlen nach dem Vorspulen');
  expect(s.stats.vehicles, 'Fahrzeuge im Netz').toBeGreaterThan(0);
  expect(s.stats.arrived, 'angekommen').toBeGreaterThan(0);
  expect(s.stats.meanTravel, 'Reisezeit').toBeGreaterThan(0);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.layer.drawn > 0), { message: 'Fahrzeuge gezeichnet' });
  await page.click('[data-action=sim-toggle]');
  await app.expectHealthy();
});

test('Simulation-Bereich: Uhr, Neu beginnen, Beenden', { project: mainStreet() }, async ({ page, app, expect }) => {
  expect(await page.locator('details[data-fold=sim]').evaluate((el) => el.open), 'Bereich offen').toBe(true);
  expect(await page.locator('details[data-fold=sim] > summary h3').textContent()).toBe('Simulation');
  expect(await text(page, '#sim-stats')).toBe('Noch nicht gestartet.');
  expect(await disabled(page, '[data-action=sim-restart]'), 'Neu beginnen ohne Simulation').toBe(true);
  expect(await disabled(page, '[data-action=sim-stop]'), 'Beenden ohne Simulation').toBe(true);
  expect(await page.locator('[data-status=clock]').isHidden(), 'Statusleisten-Uhr aus').toBe(true);

  // läuft: Neu beginnen setzt die Uhr zurück, läuft weiter
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running && st.time > 2, 'Uhr läuft');
  expect((await text(page, '#sim-clock')).replace(/\s+/g, ' ').trim(), 'Uhr im Bereich').toBe('06:00 Werktag');
  expect(await page.locator('[data-status=clock]').isVisible(), 'Statusleisten-Uhr an').toBe(true);
  expect(await text(page, '[data-status=clock]')).toMatch(/^06:00:0\d/);
  await page.click('[data-action=sim-restart]');
  let s = await waitStats(app, (st) => st.time < 1.5, 'Uhr zurückgesetzt');
  expect(s.running, 'läuft nach Neu beginnen weiter').toBe(true);
  expect(s.stats.clock, 'Uhrzeit = Startzeit').toBeLessThan(6 * 3600 + 1.5);

  // pausiert: Neu beginnen bleibt pausiert
  await page.click('[data-action=sim-toggle]');
  await fastForward(app, 300);
  expect((await text(page, '#sim-clock')).trim()).toMatch(/^06:0[5-6]/);
  await page.click('[data-action=sim-restart]');
  s = await waitStats(app, (st) => st.time < 0.01, 'Uhr zurückgesetzt (pausiert)');
  expect(s.running, 'bleibt pausiert').toBe(false);
  expect(s.active, 'Simulation besteht').toBe(true);
  expect((await text(page, '#sim-clock')).trim()).toMatch(/^06:00/);

  // Beenden
  const layersBefore = await app.ev(() => ['sim-vehicles', 'sim-traffic', 'sim-queue', 'sim-entries'].filter((id) => window.__streetlab.map.getLayer(id)).length);
  expect(layersBefore, 'Ebenen während der Simulation').toBe(4);
  await page.click('[data-action=sim-stop]');
  s = await simState(app);
  expect(s.active || s.running, 'beendet').toBe(false);
  expect(s.stats, 'keine Kennzahlen').toBe(null);
  const left = await app.ev(() => {
    const m = window.__streetlab.map;
    return {
      layers: ['sim-vehicles', 'sim-vehicles-down', 'sim-vehicles-up', 'sim-traffic', 'sim-traffic-up', 'sim-queue', 'sim-queue-up', 'sim-entries', 'sim-areas'].filter((id) => m.getLayer(id)),
      sources: ['sim-traffic', 'sim-queue', 'sim-entries', 'sim-areas'].filter((id) => m.getSource(id)),
      entries: window.__streetlab.sim.entries.length,
    };
  });
  expect(left, 'Ebenen, Quellen und Zufahrten entfernt').toEqual({ layers: [], sources: [], entries: 0 });
  expect(await page.locator('[data-status=clock]').isHidden(), 'Statusleisten-Uhr weg').toBe(true);
  expect(await text(page, '#sim-stats')).toBe('Noch nicht gestartet.');
  expect(await text(page, '[data-action=sim-toggle]')).toContain('Starten');
  expect(await disabled(page, '[data-action=sim-restart]')).toBe(true);
  await app.expectHealthy();
});

test('Uhr im Simulationsbereich auch ohne laufende Simulation', { project: mainStreet() }, async ({ page, app, expect }) => {
  const clock = async () => (await text(page, '#sim-clock')).replace(/\s+/g, ' ').trim();
  // Startzeit und Tagesgang schon vor dem Start (showSimStats kann das ohne Kennzahlen)
  expect(await clock(), 'vor dem Start').toBe('06:00 Werktag');
  await page.selectOption('[data-action=sim-profile]', 'wochenende');
  await page.selectOption('[data-action=sim-start]', '9');
  expect(await clock(), 'Einstellung ohne Simulation').toBe('09:00 Wochenende');
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running, 'gestartet');
  await page.click('[data-action=sim-stop]');
  expect(await clock(), 'nach Beenden').toBe('09:00 Wochenende');
});

test('Zeitraffer 1–60× in Simulation und Statusleiste', { project: mainStreet() }, async ({ page, app, expect }) => {
  expect(await page.locator('[data-action=sim-speed] button').evaluateAll((b) => b.map((x) => x.dataset.value)), 'Stufen').toEqual(['1', '2', '5', '10', '30', '60']);
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running, 'gestartet');
  for (const v of [2, 5, 10, 30, 60, 1]) {
    await page.click(`[data-action=sim-speed] button[data-value="${v}"]`);
    expect((await simState(app)).speed, `Zeitraffer ${v}`).toBe(v);
    expect(await hasClass(page, `[data-action=sim-speed] button[data-value="${v}"]`, 'on'), `Knopf ${v}× aktiv`).toBe(true);
    expect(await page.locator('[data-action=sim-speed] button.on').count(), 'genau ein Knopf aktiv').toBe(1);
    expect(await text(page, '[data-status=clock] .muted'), `Statusleiste ${v}×`).toBe(`${v}×`);
  }
  // 10×: simulierte Zeit läuft deutlich schneller als die Wanduhr
  await page.click('[data-action=sim-speed] button[data-value="10"]');
  const t0 = (await simState(app)).stats.time;
  const w0 = Date.now();
  const s = await waitStats(app, (st) => st.time - t0 > 15, '10× rechnet schneller', 10000);
  const wall = (Date.now() - w0) / 1000;
  expect((s.stats.time - t0) / wall, `simuliert je Sekunde (${(s.stats.time - t0).toFixed(1)} s in ${wall.toFixed(1)} s)`).toBeGreaterThan(2.5);
  await page.click('[data-action=sim-toggle]');
  await app.expectHealthy();
});

test('Zeitraffer gedrosselt: Hinweis „erreicht x×“', { project: mainStreet() }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  await page.click('[data-action=sim-speed] button[data-value="10"]');
  // gemessener Zeitraffer: deutlich über 1×, nicht über dem gewünschten
  const s = await expect.poll(async () => {
    const x = await simState(app);
    return x.effective > 2 ? x : false;
  }, { timeout: 10000, message: 'erreichter Zeitraffer gemessen' });
  expect(s.effective, 'erreicht').toBeLessThanOrEqual(10 * 1.35);
  // Rechner zu langsam (festgesetzt): Hinweis an der Uhr
  await app.ev(() => void Object.defineProperty(window.__streetlab.sim, 'effective', { get: () => 3.4, set: () => {}, configurable: true }));
  await expect.poll(async () => (await page.locator('#sim-clock .sim-throttle').allTextContents()).join('|').trim() === 'erreicht 3×', { message: 'Hinweis „erreicht 3×“' });
  expect(await page.locator('#sim-clock .sim-throttle').getAttribute('title')).toBe('Der Rechner schafft den Zeitraffer nicht ganz');
  // 1×: kein Hinweis, auch wenn wenig erreicht
  await page.click('[data-action=sim-speed] button[data-value="1"]');
  await expect.poll(async () => (await page.locator('#sim-clock .sim-throttle').count()) === 0, { message: 'kein Hinweis bei 1×' });
  // genug erreicht: kein Hinweis
  await app.ev(() => void Object.defineProperty(window.__streetlab.sim, 'effective', { get: () => 9, set: () => {}, configurable: true }));
  await page.click('[data-action=sim-speed] button[data-value="10"]');
  await expect.poll(async () => (await page.locator('#sim-clock .sim-throttle').count()) === 0, { message: 'kein Hinweis bei 9 von 10×' });
  // pausiert: kein Hinweis
  await app.ev(() => void Object.defineProperty(window.__streetlab.sim, 'effective', { get: () => 2, set: () => {}, configurable: true }));
  await page.click('[data-action=sim-toggle]');
  expect(await page.locator('#sim-clock .sim-throttle').count(), 'pausiert kein Hinweis').toBe(0);
  await app.expectHealthy();
});

test('Zeitraffer: erste Messung nach Start und Weiter nicht verfälscht', { project: mainStreet() }, async ({ page, app, expect }) => {
  // Zeitraffer vor dem Start wählen, dann starten
  await page.click('[data-action=sim-speed] button[data-value="10"]');
  await page.click('[data-action=sim-toggle]');
  const s = await expect.poll(async () => {
    const x = await simState(app);
    return x.running && x.frames >= 3 ? x : false;
  }, { message: 'erste Bilder' });
  // erste Messung darf nicht über die Zeit seit dem Laden der Seite gemittelt sein
  expect(s.effective, `erreichter Zeitraffer kurz nach dem Start (${s.effective.toFixed(3)}×)`).toBeGreaterThan(1);
});

test('Vorspulen: Uhr zeigt nach +15 min und +1 h volle Minuten', { project: mainStreet() }, async ({ page, app, expect }) => {
  await fastForward(app, 900);
  await fastForward(app, 3600);
  const s = (await simState(app)).stats;
  expect(Math.abs(s.time - 4500), 'Zeit').toBeLessThan(1e-6);
  expect(await page.locator('#sim-clock b').innerText(), 'Uhr im Bereich').toBe('07:15');
  expect(await page.locator('[data-status=clock] b').innerText(), 'Statusleiste').toBe('07:15:00');
});

test('Vorspulen +15 min und +1 h', { project: mainStreet() }, async ({ page, app, expect }) => {
  // während des Vorspulens: Balken, Knöpfe gesperrt, Hinweis (gleich nach dem Klick)
  const during = await page.evaluate(() => {
    document.querySelector('[data-action=sim-ff15]').click();
    const f = [...document.querySelectorAll('#panel .field')].find((x) => x.querySelector('label')?.textContent === 'Vorspulen');
    return {
      bar: !!document.getElementById('sim-ff'),
      d15: document.querySelector('[data-action=sim-ff15]').disabled,
      d60: document.querySelector('[data-action=sim-ff60]').disabled,
      hint: f?.querySelector('.hint')?.textContent ?? null,
      progress: window.__streetlab.sim.progress,
    };
  });
  expect(during, 'Anzeige beim Vorspulen').toEqual({ bar: true, d15: true, d60: true, hint: 'Rechnet ohne Darstellung …', progress: 0 });
  await expect.poll(async () => (await simState(app)).progress === null, { timeout: 60000, message: 'Vorspulen 15 min fertig' });
  let s = await waitStats(app, (st) => st.time >= 899, 'Kennzahlen nach 15 min');
  expect(s.stats.time, 'simulierte Zeit').toBeCloseTo(900, 1);
  expect(s.stats.clock, 'Uhrzeit').toBeCloseTo(6 * 3600 + 900, 1);
  expect(s.running, 'Vorspulen startet keinen Lauf').toBe(false);
  expect(await page.locator('#sim-ff').count(), 'Balken weg').toBe(0);
  expect(await disabled(page, '[data-action=sim-ff15]'), 'Knopf wieder frei').toBe(false);
  expect(await hintOf(page, 'Vorspulen'), 'Hinweis weg').toBe(null);
  expect((await text(page, '#sim-clock')).trim()).toMatch(/^06:15/);
  expect(await page.locator('#sim-stats > div').count(), 'Kennzahlen').toBe(10);
  expect(await page.locator('#sim-stats > div', { hasText: 'Simulierte Zeit' }).locator('b').innerText()).toBe('15,0 min');
  expect(await page.locator('#sim-charts .sim-chart svg').count(), 'vier Diagramme').toBe(4);
  expect((await page.locator('#sim-charts .sim-chart-axis span').allInnerTexts()).join('–'), 'Zeitachse').toMatch(/^06:01–06:1[45]$/);
  const pts15 = await page.locator('#sim-charts .sim-chart polyline').first().getAttribute('points');

  await page.click('[data-action=sim-ff60]');
  await expect.poll(async () => (await simState(app)).progress === null, { timeout: 90000, message: 'Vorspulen 1 h fertig' });
  s = await waitStats(app, (st) => st.time >= 4499, 'Kennzahlen nach 1 h 15 min');
  expect(s.stats.time, 'simulierte Zeit').toBeCloseTo(4500, 1);
  expect((await text(page, '#sim-clock')).trim()).toMatch(/^07:1[45]/);
  expect(await page.locator('#sim-stats > div', { hasText: 'Simulierte Zeit' }).locator('b').innerText()).toBe('75,0 min');
  expect((await page.locator('#sim-charts .sim-chart-axis span').allInnerTexts()).join('–'), 'Zeitachse').toMatch(/^06:01–07:1[45]$/);
  expect(await page.locator('#sim-charts .sim-chart polyline').first().getAttribute('points'), 'Diagramm neu gezeichnet').not.toBe(pts15);
  expect(s.stats.arrived, 'angekommen').toBeGreaterThan(50);
  await app.expectHealthy();
});

test('Kennzahlen: zehn Werte, Striche ohne Ankünfte, höchstens fünf Rückstaus', { project: mainStreet() }, async ({ page, app, expect }) => {
  await launchPaused(app);
  await waitStats(app, (st) => st.time === 0, 'Stand bei Zeit 0');
  const rows = async () => Object.fromEntries(await page.locator('#sim-stats > div').evaluateAll((ds) => ds.map((d) => [d.querySelector('span').textContent, d.querySelector('b').textContent])));
  let r = await rows();
  expect(Object.keys(r), 'Kennzahlen').toEqual(['Fahrzeuge im Netz', '⌀ Geschwindigkeit', 'Durchsatz', 'Nachfrage', '⌀ Reisezeit', '⌀ Verlustzeit', 'Angekommen', 'Warten an Zufahrt', 'Längster Rückstau', 'Simulierte Zeit']);
  expect(r['Angekommen']).toBe('0');
  expect(r['⌀ Reisezeit'], 'ohne Ankünfte').toBe('–');
  expect(r['⌀ Verlustzeit'], 'ohne Ankünfte').toBe('–');
  expect(r['Simulierte Zeit']).toBe('0 s');
  expect(+r['Fahrzeuge im Netz'], 'mit Verkehr begonnen').toBeGreaterThan(0);
  // hohe Nachfrage: Rückstaus
  await app.ev(() => window.__streetlab.sim.update({ demand: 3, flow: 1200 }));
  await fastForward(app, 1200);
  r = await rows();
  const s = (await simState(app)).stats;
  expect(+r['Angekommen'], 'Ankünfte').toBe(s.arrived);
  expect(r['⌀ Reisezeit'], 'Reisezeit mit Ankünften').toMatch(/^\d+(,\d)? (s|min)$/);
  expect(r['⌀ Verlustzeit']).toMatch(/^\d+(,\d)? (s|min)$/);
  expect(r['Fahrzeuge im Netz']).toBe(String(s.vehicles));
  expect(r['Längster Rückstau']).toBe(`${Math.round(s.maxQueue)} m`);
  expect(r['Nachfrage']).toBe(`${Math.round(s.demand)} Kfz/h`);
  expect(r['Durchsatz']).toBe(`${Math.round(s.throughput)} Kfz/h`);
  const q = await page.locator('#sim-queues .sim-row').evaluateAll((rs) => rs.map((x) => [x.querySelector('span').textContent, parseInt(x.querySelector('b').textContent)]));
  expect(q.length, 'Rückstau-Zeilen').toBeGreaterThan(0);
  expect(q.length, 'höchstens fünf').toBeLessThanOrEqual(5);
  expect(await content(page, '#sim-queues .sim-sub')).toBe('Längste Rückstaus');
  expect(q.every(([, m], i) => m >= 10 && (i === 0 || q[i - 1][1] >= m)), `absteigend, ab 10 m: ${JSON.stringify(q)}`).toBeTruthy();
  expect(q[0][1], 'längster = Kennzahl').toBe(Math.round(s.maxQueue));
  expect(q.every(([n]) => /^(Hauptstraße|Querstraße \d)$/.test(n)), 'Straßennamen').toBeTruthy();
  const all = await app.ev(() => window.__streetlab.sim.queues(99).length);
  expect(all, 'mehr Rückstaus als angezeigt').toBeGreaterThan(5);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Nachfrage

test('Tagesgang und Beginn', { project: mainStreet() }, async ({ page, app, expect }) => {
  const bars = () =>
    page.locator('#panel svg.sim-profile rect').evaluateAll((rs) => rs.map((r) => ({ h: +r.getAttribute('height'), now: r.getAttribute('class') === 'now' })));
  let b = await bars();
  expect(b.length, 'Balken').toBe(24);
  expect(b.findIndex((x) => x.now), 'aktuelle Stunde (06 Uhr)').toBe(6);
  expect(b.filter((x) => x.now).length).toBe(1);
  // Werktag nach Dauerzählstelle B 10: Spitze 16 Uhr, Frühspitze 7 Uhr knapp darunter
  expect(b[16].h, 'Werktag 16 Uhr = Spitze').toBeCloseTo(30, 0.01);
  expect(b[7].h, 'Werktag 7 Uhr').toBeCloseTo(0.973 * 30, 0.01);
  expect(b[3].h, 'Werktag nachts').toBeCloseTo(1.23, 0.01);
  expect(await page.locator('[data-action=sim-profile] option').evaluateAll((o) => o.map((x) => `${x.value}:${x.textContent}`))).toEqual(['werktag:Werktag', 'wochenende:Wochenende', 'konstant:Gleichmäßig']);

  await page.selectOption('[data-action=sim-profile]', 'wochenende');
  expect((await settings(app)).profile).toBe('wochenende');
  b = await bars();
  expect(b[12].h, 'Wochenende Mittag').toBeCloseTo(0.851 * 30, 0.01);
  expect(b[8].h).toBeCloseTo(0.38 * 30, 0.01);
  await page.selectOption('[data-action=sim-profile]', 'konstant');
  expect((await settings(app)).profile).toBe('konstant');
  b = await bars();
  expect(new Set(b.map((x) => x.h)).size === 1 && b[0].h === 30, 'gleichmäßig: alle gleich hoch').toBeTruthy();
  await page.selectOption('[data-action=sim-profile]', 'werktag');
  expect((await settings(app)).profile).toBe('werktag');

  // Beginn ohne Simulation: nur Einstellung
  expect(await page.locator('[data-action=sim-start] option').count(), 'Stunden 00–23').toBe(24);
  expect(await page.locator('[data-action=sim-start] option').first().innerText()).toBe('00:00');
  await page.selectOption('[data-action=sim-start]', '0');
  expect((await settings(app)).start).toBe(0);
  expect((await bars()).findIndex((x) => x.now)).toBe(0);
  await page.selectOption('[data-action=sim-start]', '23');
  expect((await settings(app)).start).toBe(23 * 3600);
  expect((await bars()).findIndex((x) => x.now)).toBe(23);
  expect((await simState(app)).active, 'Beginn startet nichts').toBe(false);

  // aktive Simulation: Beginn startet neu
  await page.selectOption('[data-action=sim-start]', '7');
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running && st.time > 2, 'läuft ab 7 Uhr');
  expect((await text(page, '#sim-clock')).trim()).toMatch(/^07:00/);
  await page.selectOption('[data-action=sim-start]', '17');
  const s = await waitStats(app, (st) => st.clock >= 17 * 3600 && st.time < 1.5, 'neu begonnen um 17 Uhr');
  expect(s.running, 'läuft weiter').toBe(true);
  expect((await settings(app)).start).toBe(17 * 3600);
  expect((await text(page, '#sim-clock')).trim()).toMatch(/^17:00/);
  expect((await bars()).findIndex((x) => x.now), 'aktuelle Stunde folgt der Uhr').toBe(17);
  // Tagesgang während der Fahrt: Uhr zeigt ihn an
  await page.selectOption('[data-action=sim-profile]', 'wochenende');
  await expect.poll(async () => (await text(page, '#sim-clock')).includes('Wochenende'), { message: 'Uhr mit Wochenende' });
  await page.selectOption('[data-action=sim-profile]', 'konstant');
  await expect.poll(async () => (await text(page, '#sim-clock')).includes('Gleichmäßig'), { message: 'Uhr mit Gleichmäßig' });
  await page.click('[data-action=sim-toggle]');
  await app.expectHealthy();
});

test('Gesamtmenge und Je Fahrstreifen skalieren die Nachfrage', { project: mainStreet({ sim: { profile: 'konstant', prefill: false } }) }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  const lanes = await waitStats(app, (st) => st.time > 0.5 && st.demand > 0, 'Nachfrage gerechnet');
  const entries = await app.ev(() => window.__streetlab.sim.entries.reduce((a, e) => a + e.inLanes, 0));
  expect(entries, 'Zufahrtsfahrstreifen').toBe(8);
  // gezeichnete Straßen 1+1 mit 3,25 m: geschätzt Sammelstraße, 180 Kfz/h je Fahrstreifen
  expect(lanes.stats.demand, 'nach Straßenart: Sammelstraße 180 Kfz/h je Fahrstreifen').toBeCloseTo(180 * entries, 1);
  expect(await page.locator('[data-action=sim-flow-mode] button.on').getAttribute('data-value'), 'Vorgabe nach Straßenart').toBe('class');
  expect(await page.locator('#panel .field:has(> label:text-is("Je Fahrstreifen"))').count(), 'kein Regler je Fahrstreifen').toBe(0);
  const base = lanes.stats.demand;
  const shown = async () => page.locator('#sim-stats > div', { hasText: 'Nachfrage' }).locator('b').innerText();
  const expectDemand = async (want, what) => {
    const s = await waitStats(app, (st) => Math.abs(st.demand - want) <= want * 0.1, `${what}: Nachfrage ≈ ${want}`);
    await expect.poll(async () => (await shown()) === `${Math.round(s.stats.demand)} Kfz/h` || (await shown()) === `${Math.round((await simState(app)).stats.demand)} Kfz/h`, { message: `${what}: Anzeige` });
  };
  for (const [v, label] of [[0.5, '50 %'], [3, '300 %'], [0.1, '10 %'], [1, '100 %']]) {
    await setRange(rangeOf(page, 'Gesamtmenge'), v);
    expect((await settings(app)).demand, `Gesamtmenge ${label}`).toBe(v);
    expect(await valueOf(page, 'Gesamtmenge')).toBe(label);
    await expectDemand(base * v, `Gesamtmenge ${label}`);
  }
  // pauschal: Regler je Fahrstreifen, Vorschlag 250
  await page.click('[data-action=sim-flow-mode] button[data-value=flat]');
  expect((await settings(app)).flow, 'pauschal 250').toBe(250);
  await expectDemand(entries * 250, 'pauschal 250');
  for (const v of [50, 1200, 600]) {
    await setRange(rangeOf(page, 'Je Fahrstreifen'), v);
    expect((await settings(app)).flow, `Je Fahrstreifen ${v}`).toBe(v);
    expect(await valueOf(page, 'Je Fahrstreifen')).toBe(`${v} Kfz/h`);
    await expectDemand(entries * v, `Je Fahrstreifen ${v}`);
  }
  // beides zusammen
  await setRange(rangeOf(page, 'Gesamtmenge'), 2);
  await expectDemand(entries * 600 * 2, 'Gesamtmenge 200 % bei 600 Kfz/h');
  // zurück nach Straßenart
  await page.click('[data-action=sim-flow-mode] button[data-value=class]');
  expect((await settings(app)).flow, 'nach Straßenart: kein pauschaler Wert').toBe(undefined);
  await expectDemand(180 * entries * 2, 'nach Straßenart bei 200 %');
  await page.click('[data-action=sim-toggle]');
  await app.expectHealthy();
});

test('Mit Verkehr beginnen an und aus', { project: mainStreet() }, async ({ page, app, expect }) => {
  expect(await page.locator('[data-action=sim-prefill] input').isChecked(), 'Vorgabe an').toBe(true);
  await page.click('[data-action=sim-toggle]');
  let s = await waitStats(app, () => true, 'erste Kennzahlen');
  expect(s.stats.time, 'Kennzahlen beim Start').toBeLessThan(0.5);
  expect(s.stats.vehicles, 'sofort Fahrzeuge').toBeGreaterThan(0);
  await page.click('[data-action=sim-stop]');

  await page.click('[data-action=sim-prefill]');
  expect((await settings(app)).prefill, 'gespeichert').toBe(false);
  expect(await page.locator('[data-action=sim-prefill] input').isChecked()).toBe(false);
  await launchPaused(app);
  s = await waitStats(app, (st) => st.time === 0, 'Stand bei Zeit 0');
  expect(s.stats.vehicles, 'leer begonnen').toBe(0);
  await page.click('[data-action=sim-toggle]');
  s = await waitStats(app, (st) => st.vehicles > 0, 'Fahrzeuge fahren ein');
  expect(s.stats.time, 'erst nach Einfahrt').toBeGreaterThan(0);
  await page.click('[data-action=sim-stop]');

  await page.click('[data-action=sim-prefill]');
  expect((await settings(app)).prefill).toBe(true);
  await launchPaused(app);
  s = await waitStats(app, (st) => st.time === 0, 'Stand bei Zeit 0');
  expect(s.stats.vehicles, 'wieder mit Verkehr').toBeGreaterThan(0);
  await page.click('[data-action=sim-stop]');
  await app.expectHealthy();
});

test('Verkehrslage und Rückstau ein- und ausblenden', { project: mainStreet({ sim: { demand: 3, flow: 1200 } }) }, async ({ page, app, expect }) => {
  const vis = () => app.ev(() => ['sim-traffic', 'sim-traffic-up', 'sim-queue', 'sim-queue-up'].map((id) => window.__streetlab.map.getLayer(id) ? window.__streetlab.map.getLayoutProperty(id, 'visibility') ?? 'visible' : 'fehlt'));
  expect(await page.locator('[data-action=sim-overlay] input').isChecked(), 'Vorgabe an').toBe(true);
  expect(await page.locator('.sim-legend').count(), 'Legende').toBe(1);
  expect(await page.locator('.sim-legend span').allInnerTexts()).toEqual(['frei', 'Stau', 'Rückstau']);
  await launchPaused(app);
  await fastForward(app, 900);
  expect(await vis(), 'Ebenen sichtbar').toEqual(['visible', 'visible', 'visible', 'visible']);
  const data = await app.ev(() => {
    const S = window.__streetlab;
    const t = S.map.getSource('sim-traffic').serialize().data;
    const q = S.map.getSource('sim-queue').serialize().data;
    return { edges: S.sim.net.edges.length, traffic: t.features.length, slow: t.features.filter((f) => (S.map.getFeatureState({ source: 'sim-traffic', id: f.id }).level ?? 1) < 0.8).length, queue: q.features.length, qm: q.features.map((f) => f.properties.m) };
  });
  expect(data.traffic, 'eine Linie je Kante').toBe(data.edges);
  expect(data.slow, 'gestaute Abschnitte').toBeGreaterThan(0);
  expect(data.queue, 'Rückstau-Linien').toBeGreaterThan(0);
  expect(data.qm.every((m) => m >= 6), 'Rückstau ab 6 m').toBeTruthy();

  await page.click('[data-action=sim-overlay]');
  expect((await simState(app)).overlay).toBe(false);
  expect(await vis(), 'Ebenen ausgeblendet').toEqual(['none', 'none', 'none', 'none']);
  expect(await page.locator('.sim-legend').count(), 'Legende weg').toBe(0);
  expect(await page.locator('[data-action=sim-overlay] input').isChecked()).toBe(false);
  // neu begonnen: bleibt aus
  await page.click('[data-action=sim-restart]');
  await waitStats(app, (st) => st.time === 0, 'neu begonnen');
  expect(await vis(), 'nach Neu beginnen aus').toEqual(['none', 'none', 'none', 'none']);
  await page.click('[data-action=sim-overlay]');
  expect(await vis(), 'wieder sichtbar').toEqual(['visible', 'visible', 'visible', 'visible']);
  expect(await page.locator('.sim-legend').count()).toBe(1);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Zufahrten und Zählwerte

test('Zufahrt anklicken und einstellen', { project: mainStreet() }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running, 'gestartet');
  await page.click('[data-action=sim-toggle]');
  const ids = await app.ev(() => window.__streetlab.sim.entries.map((e) => e.id).sort());
  expect(ids, 'Zufahrten: Straße und Ende').toEqual(['haupt-4:b', 'haupt:a', 'q0-2:b', 'q0:a', 'q1-2:b', 'q1:a', 'q2-2:b', 'q2:a']);
  const markers = await app.ev(() => window.__streetlab.map.getSource('sim-entries').serialize().data.features.length);
  expect(markers, 'Punkte in der Karte').toBe(8);

  let ed = await openEntry(app, 'haupt:a');
  expect(await ed.locator('.kicker').textContent()).toBe('Zufahrt');
  expect(await ed.locator('.title').innerText(), 'Name').toBe('Hauptstraße · West');
  expect(await ed.locator('.muted.small').first().innerText()).toBe('1 Fahrstreifen hinein · 1 hinaus · ID haupt:a');
  const quelle = () => page.locator('#dock .sim-entry .sim-stats > div', { hasText: 'Quelle' }).locator('b').innerText();
  expect(await quelle()).toBe('geschätzt (Sammelstraße)');
  expect(await rangeOf(page, 'Spitzenstunde', '#dock').inputValue(), 'Schätzung 180 je Fahrstreifen (Regler in 25er-Schritten)').toBe('175');
  expect(await rangeOf(page, 'Als Ziel', '#dock').inputValue()).toBe('1');
  expect(await disabled(page, '[data-action=entry-reset]'), 'Vorgabe ohne eigene Werte').toBe(true);

  await setRange(rangeOf(page, 'Spitzenstunde', '#dock'), 1500);
  expect((await settings(app)).entries?.['haupt:a'], 'eigene Menge').toEqual({ flow: 1500 });
  await expect.poll(async () => (await quelle()) === 'eigene Menge', { message: 'Quelle eigene Menge' });
  expect(await valueOf(page, 'Spitzenstunde', '#dock')).toBe('1500 Kfz/h');
  expect(await disabled(page, '[data-action=entry-reset]'), 'Vorgabe jetzt möglich').toBe(false);
  // Simulation rechnet mit der Menge (06:00 Werktag: Mitte zwischen 0,54 und 0,91 der Spitze)
  const dem = await expect.poll(() => app.ev(() => window.__streetlab.sim.entries.find((e) => e.id === 'haupt:a').demand), { message: 'Nachfrage der Zufahrt' });
  expect(dem, 'Nachfrage mit eigener Menge').toBeGreaterThan(1500 * 0.5);
  expect(dem).toBeLessThan(1500 * 0.8);
  expect(await app.ev(() => window.__streetlab.map.getSource('sim-entries').serialize().data.features.find((f) => f.properties.id === 'haupt:a').properties.custom), 'Punkt als eigene Menge').toBe(true);

  for (const [v, label] of [[0, '0,0×'], [5, '5,0×'], [2.5, '2,5×']]) {
    await setRange(rangeOf(page, 'Als Ziel', '#dock'), v);
    expect((await settings(app)).entries['haupt:a'].weight, `Als Ziel ${label}`).toBe(v);
    expect(await valueOf(page, 'Als Ziel', '#dock')).toBe(label);
  }
  await page.click('#dock [data-action=entry-reset]');
  expect((await settings(app)).entries?.['haupt:a'], 'zurückgesetzt').toBe(undefined);
  expect(await quelle()).toBe('geschätzt (Sammelstraße)');
  expect(await rangeOf(page, 'Spitzenstunde', '#dock').inputValue()).toBe('175');
  expect(await disabled(page, '[data-action=entry-reset]')).toBe(true);

  // andere Zufahrt: Querstraße nach Süden
  await page.keyboard.press('Escape');
  ed = await openEntry(app, 'q1:a');
  expect(await ed.locator('.title').innerText()).toBe('Querstraße 2 · Süd');
  await app.expectHealthy();
});

test('Zählwerte CSV mit Semikolon, Komma und Tab', { project: mainStreet() }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running, 'gestartet');
  await page.click('[data-action=sim-toggle]');
  expect(await disabled(page, '[data-action=sim-counts-clear]'), 'Entfernen ohne Zählwerte').toBe(true);
  const cases = [
    ['Semikolon', 'zufahrt;stunde;kfz_h\nhaupt:a;6;900\nhaupt:a;7;1200\n', 900, 1200],
    ['Komma', 'zufahrt,stunde,kfz_h\nhaupt:a,06:00,800\nhaupt:a,07:00-08:00,1100\n', 800, 1100],
    ['Tab', 'Zufahrt\tStunde\tKfz/h\r\nhaupt:a\t6\t"700"\r\nhaupt:a\t7\t1.050\r\n', 700, 1050],
  ];
  for (const [what, csv, v6, v7] of cases) {
    const msg = await loadCounts(app, csv);
    expect(msg, `${what}: Meldung`).toBe('2 Werte für 1 Zufahrt übernommen');
    const c = (await settings(app)).entries['haupt:a'].counts;
    expect(c.length, `${what}: 24 Stunden`).toBe(24);
    expect([c[6], c[7], c.filter((x) => x !== null).length], `${what}: Werte`).toEqual([v6, v7, 2]);
    expect(await text(page, '#panel .sim-demand'), `${what}: aktiv`).toContain('Zählwerte für 1 Zufahrt aktiv');
    expect(await disabled(page, '[data-action=sim-counts-clear]')).toBe(false);
    await expect.poll(() => app.ev(() => window.__streetlab.sim.entries.find((e) => e.id === 'haupt:a').counted), { message: `${what}: Simulation rechnet mit Zählung` });
    // 06:00: Mitte zwischen den Stundenwerten 5 (aus Ganglinie) und 6
    const dem = await app.ev(() => window.__streetlab.sim.entries.find((e) => e.id === 'haupt:a').demand);
    expect(dem, `${what}: Nachfrage aus Zählung`).toBeLessThan(v6);
    expect(dem).toBeGreaterThan(v6 * 0.2);
  }
  const ed = await openEntry(app, 'haupt:a');
  expect(await ed.locator('.sim-stats > div', { hasText: 'Quelle' }).locator('b').innerText()).toBe('Zählung');
  expect(await hintOf(page, 'Spitzenstunde', '#dock')).toBe('Zählwerte haben Vorrang');
  expect(await page.locator('#dock [data-action=entry-counts-clear]').count(), 'Zählung entfernen').toBe(1);
  expect(await app.ev(() => window.__streetlab.map.getSource('sim-entries').serialize().data.features.find((f) => f.properties.id === 'haupt:a').properties.counted), 'Punkt als gezählt').toBe(true);
  await app.expectHealthy();
});

test('Zählwerte-Zuordnung: Name, Koordinate, unbekannt, JSON, BOM und Kommentare', { project: mainStreet() }, async ({ page, app, expect }) => {
  // ohne laufende Simulation: Zufahrten aus dem Netz
  let msg = await loadCounts(app, '\uFEFF# Zählung Juli\nzufahrt;stunde;kfz_h\n# Hauptstraße beide Enden\nHauptstraße;7;800\nGibtsnicht;7;5\n');
  expect(msg).toMatch(/^\d+ Werte für 2 Zufahrten übernommen · nicht gefunden: Gibtsnicht · mehrdeutig \(alle Enden\): Hauptstraße$/);
  let e = (await settings(app)).entries;
  expect([e['haupt:a']?.counts[7], e['haupt-4:b']?.counts[7]], 'Name: alle Enden').toEqual([800, 800]);
  expect(await text(page, '#panel .sim-demand')).toContain('Zählwerte für 2 Zufahrten aktiv');
  await page.click('[data-action=sim-counts-clear]');

  // Koordinaten: nächstes Ende im Umkreis von 150 m
  const [a1, b1] = ll(30, -240); // 90 m von q0 Süd
  const [a2, b2] = ll(-200, -300); // weit weg
  msg = await loadCounts(app, `ort;lon;lat;stunde;kfz_h\n;${a1};${b1};8;640\n;${a2};${b2};8;10\n`);
  expect(msg, 'Koordinaten').toMatch(new RegExp(`^\\d+ Werte für 1 Zufahrt übernommen · nicht gefunden: ${a2},${b2}$`.replace(/\./g, '\\.')));
  e = (await settings(app)).entries;
  expect(Object.keys(e).filter((k) => e[k].counts), 'Zufahrt zur Koordinate').toEqual(['q0:a']);
  expect(e['q0:a'].counts[8]).toBe(640);
  await page.click('[data-action=sim-counts-clear]');

  // JSON als Liste
  msg = await loadCounts(app, JSON.stringify([{ zufahrt: 'q2-2:b', stunde: '07:00', kfz: 450 }, { Zufahrt: 'Querstraße 2', Stunde: 9, Menge: '1.200' }]), 'z.json');
  expect(msg).toBe('2 Werte für 3 Zufahrten übernommen · mehrdeutig (alle Enden): Querstraße 2');
  e = (await settings(app)).entries;
  expect([e['q2-2:b'].counts[7], e['q1:a'].counts[9], e['q1-2:b'].counts[9]], 'JSON-Liste').toEqual([450, 1200, 1200]);
  await page.click('[data-action=sim-counts-clear]');

  // JSON als Objekt; gleiche Stunde zweimal wird addiert
  msg = await loadCounts(app, '\uFEFF{"haupt-4:b":{"7":850,"8":"900"},"q0-2:b":{"17":300}}', 'z.json');
  expect(msg).toBe('3 Werte für 2 Zufahrten übernommen');
  e = (await settings(app)).entries;
  expect([e['haupt-4:b'].counts[7], e['haupt-4:b'].counts[8], e['q0-2:b'].counts[17]], 'JSON-Objekt').toEqual([850, 900, 300]);
  msg = await loadCounts(app, 'zufahrt;stunde;kfz_h\nq0-2:b;17;100\nq0-2:b;17;50\n');
  expect((await settings(app)).entries['q0-2:b'].counts[17], 'neue Datei ersetzt die Reihe, gleiche Stunde addiert').toBe(150);

  // während der Simulation: Zufahrten aus der Simulation
  await page.click('[data-action=sim-counts-clear]');
  await launchPaused(app);
  await waitStats(app, () => true, 'Simulation bereit');
  msg = await loadCounts(app, 'zufahrt;stunde;kfz_h\nhaupt:a;6;1000\n');
  expect(msg).toBe('1 Werte für 1 Zufahrt übernommen');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.entries.find((x) => x.id === 'haupt:a').counted), { message: 'Simulation übernimmt' });
  await app.expectHealthy();
});

test('Zählwerte: Meldung zählt nur übernommene Werte', { project: mainStreet() }, async ({ app, expect }) => {
  // zwei gültige Zeilen, eine davon ohne passende Zufahrt
  const msg = await loadCounts(app, 'zufahrt;stunde;kfz_h\nhaupt:a;7;800\nGibtsnicht;7;5\n');
  const kept = Object.values((await settings(app)).entries ?? {}).reduce((n, e) => n + (e.counts?.filter((x) => x !== null).length ?? 0), 0);
  expect(kept, 'tatsächlich übernommen').toBe(1);
  expect(msg).toBe('1 Werte für 1 Zufahrt übernommen · nicht gefunden: Gibtsnicht');
});

test('Zählwerte fehlerhaft und dieselbe Datei zweimal', { project: mainStreet() }, async ({ page, app, expect }) => {
  expect(await loadCounts(app, '')).toBe('Nichts übernommen. Datei ist leer');
  expect(await loadCounts(app, '  \n \n')).toBe('Nichts übernommen. Datei ist leer');
  expect(await loadCounts(app, '{"haupt:a": {"7": 5', 'k.json')).toMatch(/^Nichts übernommen\. JSON fehlerhaft: .+/);
  expect(await loadCounts(app, 'zufahrt;uhr;menge\nhaupt:a;7;100\n')).toBe('Nichts übernommen. Kopfzeile braucht die Spalten „stunde“ und „kfz_h“ (sowie „zufahrt“ oder „lon“/„lat“)');
  expect(await loadCounts(app, 'zufahrt;stunde;wert\nhaupt:a;7;100\n')).toMatch(/^Nichts übernommen\. Kopfzeile braucht/);
  expect((await settings(app)).entries, 'nichts übernommen').toBe(undefined);
  expect(await loadCounts(app, 'zufahrt;stunde;kfz_h\nhaupt:a;25;100\n;7;100\n')).toBe('Nichts übernommen. Zeile 2: Stunde fehlt oder ungültig · Zeile 3: Zufahrt oder Koordinate fehlt');

  const bad = 'zufahrt;stunde;kfz_h\nhaupt:a;7;900\nhaupt:a;25;100\nhaupt:a;8;abc\n;9;100\nhaupt:a;x;1\n';
  const msg = await loadCounts(app, bad);
  expect(msg).toBe('1 Werte für 1 Zufahrt übernommen · 4 Zeilen fehlerhaft (Zeile 3: Stunde fehlt oder ungültig)');
  expect((await settings(app)).entries['haupt:a'].counts[7]).toBe(900);
  expect(await page.locator('[data-action=sim-counts-file]').inputValue(), 'Dateifeld geleert').toBe('');

  // dieselbe Datei gleich noch einmal
  await page.click('[data-action=sim-counts-clear]');
  expect(Object.values((await settings(app)).entries ?? {}).some((x) => x.counts), 'entfernt').toBe(false);
  expect(await loadCounts(app, bad), 'zweites Laden').toBe(msg);
  expect((await settings(app)).entries['haupt:a'].counts[7], 'wieder übernommen').toBe(900);
  await app.expectHealthy();
});

test('Zählwerte entfernen: Seitenleiste und Zufahrts-Editor', { project: mainStreet() }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running, 'gestartet');
  await page.click('[data-action=sim-toggle]');
  await loadCounts(app, 'zufahrt;stunde;kfz_h\nhaupt:a;6;900\nq1-2:b;6;300\n');
  expect(await text(page, '#panel .sim-demand')).toContain('Zählwerte für 2 Zufahrten aktiv');
  await page.click('[data-action=sim-counts-clear]');
  let e = (await settings(app)).entries;
  expect(Object.values(e).some((x) => x.counts), 'Seitenleiste: alle entfernt').toBe(false);
  expect(await text(page, '#panel .sim-demand')).not.toContain('Zählwerte für');
  expect(await disabled(page, '[data-action=sim-counts-clear]')).toBe(true);
  await expect.poll(() => app.ev(() => !window.__streetlab.sim.entries.some((x) => x.counted)), { message: 'Simulation ohne Zählung' });

  // eigene Menge bleibt beim Entfernen der Zählung im Editor
  await loadCounts(app, 'zufahrt;stunde;kfz_h\nhaupt:a;6;900\nq1-2:b;6;300\n');
  await openEntry(app, 'haupt:a');
  await setRange(rangeOf(page, 'Spitzenstunde', '#dock'), 700);
  await page.click('#dock [data-action=entry-counts-clear]');
  e = (await settings(app)).entries;
  expect(e['haupt:a'], 'Zählung weg, eigene Menge bleibt').toEqual({ flow: 700 });
  expect(e['q1-2:b'].counts[6], 'andere Zufahrt behält Zählung').toBe(300);
  expect(await page.locator('#dock [data-action=entry-counts-clear]').count(), 'Knopf weg').toBe(0);
  await expect.poll(async () => (await page.locator('#dock .sim-entry .sim-stats > div', { hasText: 'Quelle' }).locator('b').innerText()) === 'eigene Menge', { message: 'Quelle eigene Menge' });
  expect(await hintOf(page, 'Spitzenstunde', '#dock'), 'kein Vorrang-Hinweis').toBe(null);
  expect(await text(page, '#panel .sim-demand')).toContain('Zählwerte für 1 Zufahrt aktiv');
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Gebiete

test('Gebiete anlegen, ändern, entfernen', { project: mainStreet() }, async ({ page, app, expect }) => {
  const areaData = () => app.ev(() => window.__streetlab.map.getSource('sim-areas')?.serialize().data.features ?? null);
  // Vergleich: 10 min ohne Gebiete
  await launchPaused(app);
  let st = (await fastForward(app, 600)).stats;
  const tripsWithout = st.vehicles + st.arrived;
  await page.click('[data-action=sim-stop]');
  await page.click('[data-action=sim-area-add]');
  let a = (await settings(app)).areas;
  expect(a.length, 'ein Gebiet').toBe(1);
  const center = await app.ev(() => window.__streetlab.sim.mapCenter());
  expect({ name: a[0].name, trips: a[0].trips, radius: a[0].radius }).toEqual({ name: 'Gebiet 1', trips: 300, radius: 200 });
  expect(Math.hypot(a[0].center[0] - center[0], a[0].center[1] - center[1]), 'in Kartenmitte').toBeLessThan(1e-9);
  const row = page.locator('#panel .sim-area').first();
  expect(await row.locator('b').innerText()).toBe('Gebiet 1');
  expect(await valueOf(page, 'Fahrten')).toBe('300/h');
  expect(await valueOf(page, 'Radius')).toBe('200 m');
  let f = await areaData();
  expect(f?.length, 'Kreis in sim-areas').toBe(1);
  const ringR = (ring, c) => {
    const k = Math.cos((c[1] * Math.PI) / 180);
    return ring.map(([x, y]) => Math.hypot((x - c[0]) * 111320 * k, (y - c[1]) * 111320));
  };
  let rs = ringR(f[0].geometry.coordinates[0], a[0].center);
  expect(Math.min(...rs) > 199 && Math.max(...rs) < 201, 'Kreis mit 200 m').toBeTruthy();

  await setRange(rangeOf(page, 'Fahrten'), 900);
  await setRange(rangeOf(page, 'Radius'), 450);
  a = (await settings(app)).areas;
  expect({ trips: a[0].trips, radius: a[0].radius }, 'Regler').toEqual({ trips: 900, radius: 450 });
  expect(await valueOf(page, 'Fahrten')).toBe('900/h');
  rs = ringR((await areaData())[0].geometry.coordinates[0], a[0].center);
  expect(Math.min(...rs) > 449 && Math.max(...rs) < 451, 'Kreis mit 450 m').toBeTruthy();

  // zweites Gebiet an anderer Stelle, Simulation rechnet damit
  await jump(app, 400, 100);
  await page.click('[data-action=sim-area-add]');
  a = (await settings(app)).areas;
  expect(a.map((x) => x.name), 'zwei Gebiete').toEqual(['Gebiet 1', 'Gebiet 2']);
  expect(a[0].id !== a[1].id, 'eigene IDs').toBeTruthy();
  expect((await areaData()).length).toBe(2);
  expect(await page.locator('#panel .sim-area').count()).toBe(2);
  await launchPaused(app);
  st = (await fastForward(app, 600)).stats;
  app.record('fahrten', [tripsWithout, st.vehicles + st.arrived]);
  expect(st.vehicles + st.arrived, `Fahrten mit Gebieten (ohne: ${tripsWithout})`).toBeGreaterThan(tripsWithout + 20);

  // Papierkorb am ersten Gebiet
  await page.locator('#panel .sim-area').first().locator('button[title="Gebiet entfernen"]').click();
  a = (await settings(app)).areas;
  expect(a.map((x) => x.name), 'erstes entfernt').toEqual(['Gebiet 2']);
  expect((await areaData()).length).toBe(1);
  expect(await page.locator('#panel .sim-area b').allInnerTexts()).toEqual(['Gebiet 2']);
  await page.locator('#panel .sim-area').first().locator('button[title="Gebiet entfernen"]').click();
  expect((await settings(app)).areas).toEqual([]);
  expect((await areaData()).length, 'kein Kreis mehr').toBe(0);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Signalprogramme

test('Signalprogramm: Modus, Phasen, Versatz, Zurücksetzen', { project: mainStreet() }, async ({ page, app, expect }) => {
  const id = await nodeAt(app, 200, 0);
  await app.ev((k) => window.__streetlab.editor.selectNode(k), id);
  await page.locator('#panel [data-signal]').waitFor();
  const sig = page.locator('#panel [data-signal]');
  const sk = await sig.getAttribute('data-signal');
  const plan = async () => (await settings(app)).signals?.[sk];
  const phases = () => sig.locator('.field:has(> label:text-matches("^Phase \\\\d+$"))').count();
  const cycleText = () => sig.locator('> .muted.small').first().innerText();
  expect(await sig.locator('h3').textContent()).toBe('Signalprogramm');
  expect(await sig.locator('[data-action=signal-mode] button').allInnerTexts()).toEqual(['Zwei Phasen', 'Links geschützt', 'Je Zufahrt']);
  expect(await hasClass(page, '[data-signal] [data-action=signal-mode] button[data-value=zwei]', 'on'), 'Vorgabe zwei Phasen').toBe(true);
  expect(await phases(), 'zwei Phasen').toBe(2);
  expect(await sig.locator('.sim-band-row').count(), 'Phasenband').toBe(2);
  expect(await cycleText()).toBe('Umlauf 60 s · je Phasenwechsel 3 s Gelb und 2 s Räumzeit');
  expect(await hintOf(page, 'Versatz', '[data-signal]')).toBe('nicht festgelegt: zufällig');
  expect(await disabled(page, '[data-signal] [data-action=signal-reset]'), 'Zurücksetzen ohne Plan').toBe(true);
  expect(await hintOf(page, 'Phase 1', '[data-signal]')).toMatch(/^(Hauptstraße|Querstraße 2) · alle Richtungen$/);

  await sig.locator('[data-action=signal-mode] button[data-value=geschuetzt]').click();
  expect(await plan(), 'Links geschützt').toEqual({ mode: 'geschuetzt' });
  expect(await phases()).toBe(4);
  expect(await sig.locator('.sim-band-row').count()).toBe(4);
  expect(await cycleText()).toMatch(/^Umlauf 76 s/);
  expect(await hintOf(page, 'Phase 2', '[data-signal]')).toMatch(/ · links · geschützt$/);
  await sig.locator('[data-action=signal-mode] button[data-value=arme]').click();
  expect((await plan()).mode).toBe('arme');
  expect(await phases(), 'je Zufahrt').toBe(4);
  expect(await cycleText()).toMatch(/^Umlauf 80 s/);
  await sig.locator('[data-action=signal-mode] button[data-value=zwei]').click();
  expect(await phases()).toBe(2);

  // Grünzeiten 3–90 s ändern den Umlauf und das Band
  for (const [v, cycle] of [[40, 75], [3, 38], [90, 125]]) {
    await setRange(rangeOf(page, 'Phase 1', '[data-signal]'), v);
    expect((await plan()).greens, `Phase 1 = ${v} s`).toEqual([v, 25]);
    expect(await valueOf(page, 'Phase 1', '[data-signal]')).toBe(`${v} s`);
    expect(await cycleText(), `Umlauf ${cycle}`).toMatch(new RegExp(`^Umlauf ${cycle} s`));
    const w = await sig.locator('.sim-band-row').first().locator('i.g').evaluate((el) => parseFloat(el.style.width));
    expect(w, 'Grünbalken').toBeCloseTo((v / cycle) * 100, 2);
  }
  await setRange(rangeOf(page, 'Phase 2', '[data-signal]'), 30);
  expect((await plan()).greens).toEqual([90, 30]);
  const start2 = await sig.locator('.sim-band-row').nth(1).locator('i.g').evaluate((el) => parseFloat(el.style.left));
  expect(start2, 'Phase 2 beginnt nach Grün, Gelb und Räumzeit').toBeCloseTo((95 / 130) * 100, 2);

  // Versatz
  expect(await rangeOf(page, 'Versatz', '[data-signal]').getAttribute('max'), 'Versatz bis Umlauf').toBe('130');
  await setRange(rangeOf(page, 'Versatz', '[data-signal]'), 17);
  expect((await plan()).offset).toBe(17);
  expect(await hintOf(page, 'Versatz', '[data-signal]'), 'Hinweis weg').toBe(null);
  expect(await valueOf(page, 'Versatz', '[data-signal]')).toBe('17 s');
  // Moduswechsel behält Versatz, setzt Grünzeiten zurück
  await sig.locator('[data-action=signal-mode] button[data-value=geschuetzt]').click();
  expect(await plan(), 'Modus mit Versatz').toEqual({ mode: 'geschuetzt', offset: 17 });

  // läuft die Simulation, gilt das Programm dort (Neuaufbau ohne neuen Worker)
  await launchPaused(app);
  await waitStats(app, () => true, 'Simulation bereit');
  await setRange(rangeOf(page, 'Phase 1', '[data-signal]'), 33);
  expect((await plan()).greens?.[0]).toBe(33);

  await page.click('[data-signal] [data-action=signal-reset]');
  expect(await plan(), 'zurückgesetzt').toBe(undefined);
  expect(await phases()).toBe(2);
  expect(await cycleText()).toMatch(/^Umlauf 60 s/);
  expect(await hintOf(page, 'Versatz', '[data-signal]')).toBe('nicht festgelegt: zufällig');
  expect(await disabled(page, '[data-signal] [data-action=signal-reset]')).toBe(true);
  // andere Ampeln unberührt
  expect(Object.keys((await settings(app)).signals ?? {})).toEqual([]);
  await app.expectHealthy();
});

test('Grüne Welle über drei Ampeln', { project: mainStreet() }, async ({ page, app, expect }) => {
  await launchPaused(app);
  await waitStats(app, () => true, 'Simulation bereit');
  const id = await nodeAt(app, 200, 0);
  await app.ev((k) => window.__streetlab.editor.selectNode(k), id);
  const sig = page.locator('#panel [data-signal]');
  await sig.waitFor();
  const rows = await sig.locator('.row:has([data-action=green-wave]) .sim-wave-name').allInnerTexts();
  expect(rows.slice().sort(), 'Richtungen').toEqual(['Hauptstraße · nach Ost', 'Hauptstraße · nach West', 'Querstraße 2 · nach Nord', 'Querstraße 2 · nach Süd']);
  await sig.locator('.row', { hasText: 'Hauptstraße · nach Ost' }).locator('[data-action=green-wave]').click();
  expect(await text(page, '#sim-wave-msg')).toBe('Grüne Welle: Versatz an 3 Ampeln gesetzt');
  // Beginn der Grünphase geradeaus Richtung Ost je Ampel
  const res = await app.ev(async () => {
    const Sig = await import('/src/simsignal.ts');
    const S = window.__streetlab;
    const net = S.sim.net;
    const plans = S.store.project.sim.signals;
    const moves = Sig.movements(net);
    return [...net.nodes.values()]
      .filter((n) => n.control === 'signals')
      .map((n) => {
        const m = moves.get(n.id);
        const prog = Sig.buildProgram(m, plans[n.key]);
        const east = m.find((x) => x.turn === 'straight' && Math.abs(x.heading) < 0.3);
        const ph = prog.phases[Sig.phasesOf(prog, east.edge, 'straight')[0]];
        return { x: n.pos[0], cycle: prog.cycle, offset: plans[n.key].offset, green: (((ph.start - prog.offset) % prog.cycle) + prog.cycle) % prog.cycle };
      })
      .sort((a, b) => a.x - b.x);
  });
  expect(res.length, 'drei Ampeln mit Programm').toBe(3);
  expect(new Set(res.map((r) => r.cycle)).size, 'gemeinsamer Umlauf').toBe(1);
  expect(res.every((r) => typeof r.offset === 'number'), 'Versatz überall').toBeTruthy();
  const cyc = res[0].cycle;
  const want = 200 / (50 / 3.6);
  for (let i = 1; i < 3; i++) {
    const d = (((res[i].green - res[i - 1].green) % cyc) + cyc) % cyc;
    app.record(`welle-${i}`, Math.round(d * 10) / 10);
    expect(d, `Grünbeginn Ampel ${i + 1} nach Ampel ${i} (≈ ${want.toFixed(1)} s)`).toBeCloseTo(want, 2.5);
  }
  // Versatz im Panel übernommen
  expect(await hintOf(page, 'Versatz', '[data-signal]'), 'Versatz festgelegt').toBe(null);
  await app.expectHealthy();
});

test('Grüne Welle: nur eine Ampel und keine Ampel in Fahrtrichtung', { project: mainStreet({ control: (i) => (i === 0 ? 'signals' : 'priority') }) }, async ({ page, app, expect }) => {
  const id = await nodeAt(app, 0, 0);
  await app.ev((k) => window.__streetlab.editor.selectNode(k), id);
  const sig = page.locator('#panel [data-signal]');
  await sig.waitFor();
  await sig.locator('.row', { hasText: 'Hauptstraße · nach Ost' }).locator('[data-action=green-wave]').click();
  expect(await text(page, '#sim-wave-msg'), 'Einzahl').toBe('Grüne Welle: Versatz an 1 Ampel gesetzt');
  expect(Object.keys((await settings(app)).signals), 'nur die Ampel').toEqual([await sig.getAttribute('data-signal')]);
  // ohne Ampel in Fahrtrichtung liefert die Welle nichts (Meldung „Keine Ampeln …“)
  const none = await app.ev(async () => {
    const Sig = await import('/src/simsignal.ts');
    const { buildNetwork } = await import('/src/network.ts');
    const S = window.__streetlab;
    const p = { ...S.store.project, junctions: Object.fromEntries(Object.entries(S.store.project.junctions).map(([k, j]) => [k, { ...j, control: 'priority' }])) };
    const net = buildNetwork(p);
    const east = Sig.movements(net);
    const edge = [...east.values()].flat().find((m) => m.turn === 'straight' && Math.abs(m.heading) < 0.3).edge;
    return Object.keys(Sig.greenWave(net, edge, 50, {})).length;
  });
  expect(none, 'keine Ampel → leeres Ergebnis').toBe(0);
  await app.expectHealthy();
});

test('Signalprogramm ohne Fahrbeziehungen', { project: deadEnds() }, async ({ page, app, expect }) => {
  const id = await nodeAt(app, 0, 0);
  expect(id, 'Kreuzung').toBeTruthy();
  await app.ev((k) => window.__streetlab.editor.selectNode(k), id);
  await expect.poll(async () => (await page.locator('#panel section.group', { hasText: 'Signalprogramm' }).count()) === 1, { message: 'Signalprogramm-Abschnitt' });
  const sec = page.locator('#panel section.group', { hasText: 'Signalprogramm' });
  expect(await sec.locator('p.muted').innerText()).toBe('Keine Fahrbeziehungen gefunden.');
  expect(await sec.locator('[data-action=signal-mode]').count(), 'keine Bedienelemente').toBe(0);
  // Simulation läuft trotzdem
  await page.evaluate(() => window.__streetlab.editor.select(null));
  await app.settled();
  await space(page);
  await waitStats(app, (st, x) => x.running && st.time > 0.5, 'Simulation läuft');
  await space(page);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Umbau, Speichern, Tageszeit

test('Umbau während der Fahrt', { project: mainStreet() }, async ({ page, app, expect }) => {
  const mark = () => app.ev(() => ((window.__w = window.__streetlab.sim.worker), (window.__n = window.__streetlab.sim.net), window.__streetlab.sim.net.edges.length));
  const after = () =>
    app.ev(() => {
      const s = window.__streetlab.sim;
      return { sameWorker: s.worker === window.__w, sameNet: s.net === window.__n, edges: s.net.edges.length, running: s.running, active: s.active };
    });
  await space(page);
  await waitStats(app, (st, x) => x.running && st.vehicles > 0 && st.time > 1, 'läuft');
  const edges0 = await mark();

  // Zeichnen: neue Querstraße
  let t0 = (await simState(app)).stats.time;
  await app.draw([[300, -100], [300, 100]]);
  let r = await expect.poll(async () => {
    const x = await after();
    return !x.sameWorker ? x : false;
  }, { message: 'Neuaufbau nach Zeichnen' });
  expect(r.running && r.active, 'läuft weiter').toBe(true);
  expect(r.edges, 'mehr Kanten').toBeGreaterThan(edges0);
  let s = await waitStats(app, (st) => st.time >= t0, 'Uhr läuft weiter');
  expect(s.stats.time, 'Uhr nicht zurückgesetzt').toBeGreaterThanOrEqual(t0);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.entries.length === 10), { message: 'zwei neue Zufahrten' });
  await app.expectHealthy('nach Zeichnen: ');

  // Löschen
  await mark();
  // neue Straße: an der Hauptstraße in zwei Stücke geteilt
  const fresh = () => app.ev(() => window.__streetlab.store.project.roads.filter((r) => !/^(Hauptstraße|Querstraße \d)$/.test(r.name)).map((r) => r.id));
  const ids = await fresh();
  expect(ids.length, 'neue Straßenstücke').toBe(2);
  const rid = ids[0];
  for (const id of ids) {
    await app.ev((id) => window.__streetlab.editor.select(id), id);
    await app.settled();
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('Delete');
    await app.settled();
  }
  expect(await fresh(), 'gelöscht').toEqual([]);
  r = await expect.poll(async () => {
    const x = await after();
    return !x.sameWorker ? x : false;
  }, { message: 'Neuaufbau nach Löschen' });
  expect(r.running, 'läuft weiter').toBe(true);
  expect(r.edges, 'Kanten').toBeGreaterThanOrEqual(edges0);
  expect(await app.ev((id) => window.__streetlab.sim.net.edges.some((e) => e.roadId === id), rid), 'gelöschte Straße nicht mehr im Netz').toBe(false);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.entries.length === 8), { message: 'Zufahrten wie vorher' });
  await app.expectHealthy('nach Löschen: ');

  // Regelung ändern
  await mark();
  const nid = await nodeAt(app, 200, 0);
  await app.ev((k) => window.__streetlab.editor.selectNode(k), nid);
  await page.selectOption('#panel [data-action=control]', 'priority');
  r = await expect.poll(async () => {
    const x = await after();
    return !x.sameWorker ? x : false;
  }, { message: 'Neuaufbau nach Regelung' });
  expect(r.running).toBe(true);
  expect(await app.ev(() => [...window.__streetlab.sim.net.nodes.values()].filter((n) => n.control === 'signals').length), 'eine Ampel weniger').toBe(2);
  await app.expectHealthy('nach Regelung: ');

  // nur Name: gleiches Netz, Fahrzeuge bleiben
  await mark();
  await app.ev(() => window.__streetlab.editor.select('haupt'));
  await app.settled();
  t0 = (await simState(app)).stats.time;
  const name = page.locator('#panel .title-input');
  await name.fill('Neue Hauptstraße');
  r = await expect.poll(async () => {
    const x = await after();
    return !x.sameNet ? x : false;
  }, { message: 'Netz nach Namensänderung übernommen' });
  expect(r.sameWorker, 'gleicher Worker: Fahrzeuge bleiben').toBe(true);
  expect(r.running).toBe(true);
  s = await waitStats(app, (st) => st.time > t0, 'Uhr läuft weiter');
  expect(s.stats.time).toBeGreaterThan(t0);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.entries.find((e) => e.id === 'haupt:a')?.name === 'Neue Hauptstraße · West'), { message: 'neuer Name an der Zufahrt' });
  await space(page);
  await app.expectHealthy();
});

test('Einstellungen: Neuladen, Projektwechsel, nicht im Rückgängig', { project: mainStreet() }, async ({ page, app, expect }) => {
  await page.selectOption('[data-action=sim-profile]', 'wochenende');
  await page.selectOption('[data-action=sim-start]', '8');
  await setRange(rangeOf(page, 'Gesamtmenge'), 1.5);
  await page.click('[data-action=sim-flow-mode] button[data-value=flat]');
  await setRange(rangeOf(page, 'Je Fahrstreifen'), 400);
  await page.click('[data-action=sim-prefill]');
  await loadCounts(app, 'zufahrt;stunde;kfz_h\nhaupt:a;8;700\n');
  const nid = await nodeAt(app, 0, 0);
  await app.ev((k) => window.__streetlab.editor.selectNode(k), nid);
  await page.locator('#panel [data-signal] [data-action=signal-mode] button[data-value=arme]').click();
  const sk = await page.locator('#panel [data-signal]').getAttribute('data-signal');
  await app.ev(() => window.__streetlab.editor.select(null));
  await app.settled();
  const want = await settings(app);
  expect({ profile: want.profile, start: want.start, demand: want.demand, flow: want.flow, prefill: want.prefill, plan: want.signals[sk], c8: want.entries['haupt:a'].counts[8] }, 'project.sim').toEqual({
    profile: 'wochenende', start: 8 * 3600, demand: 1.5, flow: 400, prefill: false, plan: { mode: 'arme' }, c8: 700,
  });
  expect((await app.project()).sim, 'im gespeicherten Stand').toEqual(want);

  // nicht im Rückgängig
  const roads0 = (await app.counts()).roads;
  await app.draw([[100, -100], [100, 100]]);
  expect((await app.counts()).roads, 'Straße gezeichnet').toBeGreaterThan(roads0);
  await app.key('Escape');
  await app.ev(() => window.__streetlab.editor.select(null));
  await app.settled();
  await setRange(rangeOf(page, 'Gesamtmenge'), 2);
  await app.undo();
  expect((await app.counts()).roads, 'Straße rückgängig').toBe(roads0);
  expect((await settings(app)).demand, 'Einstellung bleibt').toBe(2);
  await app.undo();
  expect((await settings(app)).demand, 'weiteres Rückgängig ändert die Einstellung nicht').toBe(2);
  await app.redo();
  expect((await settings(app)).demand).toBe(2);
  await setRange(rangeOf(page, 'Gesamtmenge'), 1.5);
  expect(await settings(app)).toEqual(want);

  // Neuladen
  await app.reload();
  expect(await settings(app), 'nach Neuladen').toEqual(want);
  expect(await page.locator('[data-action=sim-profile]').inputValue()).toBe('wochenende');
  expect(await page.locator('[data-action=sim-start]').inputValue()).toBe('8');
  expect(await valueOf(page, 'Gesamtmenge')).toBe('150 %');
  expect(await valueOf(page, 'Je Fahrstreifen')).toBe('400 Kfz/h');
  expect(await page.locator('[data-action=sim-prefill] input').isChecked()).toBe(false);
  expect(await text(page, '#panel .sim-demand')).toContain('Zählwerte für 1 Zufahrt aktiv');

  // Projektwechsel: neues Projekt mit Vorgaben, zurück mit eigenen Einstellungen
  const first = await app.ev(() => window.__streetlab.store.projectId);
  expect(first, 'Projekt in der Bibliothek').toBeTruthy();
  await app.ev(() => window.__streetlab.store.newProject('Zweites'));
  await app.settled();
  expect(await settings(app), 'neues Projekt ohne Einstellungen').toEqual({});
  expect(await page.locator('[data-action=sim-profile]').inputValue()).toBe('werktag');
  expect(await page.locator('[data-action=sim-start]').inputValue()).toBe('6');
  expect(await valueOf(page, 'Gesamtmenge')).toBe('100 %');
  await setRange(rangeOf(page, 'Gesamtmenge'), 0.5);
  await app.ev((id) => window.__streetlab.store.openProject(id), first);
  await app.settled();
  expect(await settings(app), 'zurück: eigene Einstellungen').toEqual(want);
  expect(await valueOf(page, 'Gesamtmenge')).toBe('150 %');
  const second = await app.ev(() => window.__streetlab.store.library?.list?.().find((m) => m.name === 'Zweites')?.id ?? null).catch(() => null);
  if (second) {
    await app.ev((id) => window.__streetlab.store.openProject(id), second);
    await app.settled();
    expect((await settings(app)).demand, 'zweites Projekt behält seine').toBe(0.5);
    await app.ev((id) => window.__streetlab.store.openProject(id), first);
    await app.settled();
  }
  await app.expectHealthy();
});

test('Tageszeit Automatisch folgt der Simulationsuhr', { project: mainStreet() }, async ({ page, app, expect }) => {
  const dark = () => app.ev(() => ({ mode: window.__streetlab.daylight.mode, d: window.__streetlab.daylight.darkness, night: window.__streetlab.sim.layer.night }));
  expect(await dark(), 'ohne Simulation: Tag').toEqual({ mode: 'auto', d: 0, night: 0 });
  await page.click('[data-action=sim-toggle]');
  // 06:00 = Morgendämmerung
  let d = await expect.poll(async () => {
    const x = await dark();
    return x.d > 0.5 ? x : false;
  }, { message: 'Dämmerung um 6 Uhr' });
  expect(d.d, '06:00').toBeCloseTo(0.648, 0.03);
  expect(d.night, 'Fahrzeuge mit Licht').toBeCloseTo(d.d, 1e-9);
  // Beginn 22 Uhr: Nacht
  await page.selectOption('[data-action=sim-start]', '22');
  d = await expect.poll(async () => {
    const x = await dark();
    return x.d === 1 ? x : false;
  }, { message: 'Nacht um 22 Uhr' });
  expect(d.night).toBe(1);
  // Mittag: Tag
  await page.selectOption('[data-action=sim-start]', '12');
  await expect.poll(async () => (await dark()).d === 0, { message: 'Tag um 12 Uhr' });
  // fester Modus übersteuert die Uhr
  await page.selectOption('[data-action=sim-start]', '22');
  await expect.poll(async () => (await dark()).d === 1, { message: 'wieder Nacht' });
  await page.click('[data-action=daylight] button[data-value=day]');
  await expect.poll(async () => (await dark()).d === 0, { message: 'Tag erzwungen' });
  await page.click('[data-action=daylight] button[data-value=auto]');
  await expect.poll(async () => (await dark()).d === 1, { message: 'Automatisch: Nacht' });
  // beendet: Tag
  await page.click('[data-action=sim-stop]');
  await expect.poll(async () => (await dark()).d === 0, { message: 'beendet: Tag' });
  await app.expectHealthy();
});

test('Worker-Fehler hält die Simulation an', { project: mainStreet() }, async ({ page, app, expect }) => {
  app.allowConsole(/^Simulation: RangeError/);
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running && st.time > 0.5, 'läuft');
  // Bildpuffer mit ungültiger Länge: der Worker wirft
  await app.ev(() => window.__streetlab.sim.worker.postMessage({ t: 'advance', dt: 0.1, budget: 28, buf: new ArrayBuffer(3) }));
  const s = await expect.poll(async () => {
    const x = await simState(app);
    return x.error ? x : false;
  }, { message: 'Fehler gemeldet' });
  expect(s.running, 'pausiert').toBe(false);
  expect(s.active, 'nicht beendet').toBe(true);
  expect(s.error.split('\n')[0]).toMatch(/^RangeError: /);
  expect(await text(page, '#panel .sim-error')).toBe(`Simulation angehalten: ${s.error.split('\n')[0]}`);
  expect(await text(page, '[data-action=sim-toggle]')).toContain('Weiter');
  expect(await hasClass(page, '[data-action=sim-play]', 'on')).toBe(false);
  // Neu beginnen behebt
  await page.click('[data-action=sim-restart]');
  await waitStats(app, (st) => st.time === 0, 'neu begonnen');
  expect((await simState(app)).error).toBe(null);
  expect(await page.locator('#panel .sim-error').count(), 'Meldung weg').toBe(0);
  await page.click('[data-action=sim-toggle]');
  await waitStats(app, (st, x) => x.running && st.time > 0.5, 'läuft wieder');
  await page.click('[data-action=sim-toggle]');
  // nur die erwartete Meldung in der Konsole
  expect(app.errors, 'keine weiteren Fehler').toEqual([]);
});

test('Last: 5000 zusätzliche Fahrzeuge', { project: fixture('mein-stadtteil.json'), timeout: 120000 }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  const s0 = await waitStats(app, (st, x) => x.running && st.time > 0.5, 'läuft');
  await app.ev(() => window.__streetlab.sim.populate(5000));
  const s1 = await waitStats(app, (st) => st.vehicles > s0.stats.vehicles + 20, 'zusätzliche Fahrzeuge', 30000);
  const f0 = s1.frames;
  const s2 = await expect.poll(async () => {
    const x = await simState(app);
    return x.frames >= f0 + 20 ? x : false;
  }, { timeout: 30000, message: 'Bilder laufen weiter' });
  expect(s2.running && !s2.error, 'läuft ohne Fehler').toBeTruthy();
  expect(s2.stats.time, 'Uhr läuft').toBeGreaterThan(s1.stats.time);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.layer.drawn > 20), { message: 'viele Fahrzeuge gezeichnet' });
  await page.click('[data-action=sim-toggle]');
  await app.expectHealthy();
});

test('Gleicher Seed: gleiche Kennzahlen nach 15 min', { project: mainStreet() }, async ({ page, app, expect }) => {
  const run = async () => {
    await page.click('[data-action=sim-ff15]');
    await expect.poll(async () => (await simState(app)).progress === null, { timeout: 60000, message: 'Vorspulen fertig' });
    const s = (await waitStats(app, (st) => st.time >= 899.99, 'nach 15 min')).stats;
    return {
      vehicles: s.vehicles,
      arrived: s.arrived,
      speed: Math.round(s.meanSpeed * 1000),
      travel: Math.round(s.meanTravel * 10),
      delay: Math.round(s.meanDelay * 10),
      throughput: Math.round(s.throughput),
      demand: Math.round(s.demand),
      queue: Math.round(s.maxQueue * 10),
      backlog: s.backlog,
      text: await text(page, '#sim-stats'),
    };
  };
  const a = await run();
  app.record('kennzahlen', a);
  expect(a.arrived, 'Ankünfte').toBeGreaterThan(0);
  // zweiter Lauf in derselben Seite
  await page.click('[data-action=sim-stop]');
  const b = await run();
  expect(b, 'zweiter Lauf gleich').toEqual(a);
  await app.expectHealthy();
});
