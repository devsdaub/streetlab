// Varianten: Durchfahrtsperre (Panel, Karte, Rückgängig, Speichern), Messlauf deterministisch,
// Vergleich mit Tabelle, Legende, Listen und Kartenebene, alte Projekte.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, ll, test } from './lib.mjs';

let n = 0;
const S = (type, width, dir = 1) => ({ id: `v${n++}`, type, width, dir, lineRight: 'auto' });
const withBike = () => [S('sidewalk', 2), S('bike', 1.8, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 1.8, 1), S('sidewalk', 2)];
const plain = () => [S('sidewalk', 2), S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2)];
const SIM = { profile: 'konstant', flow: 300, prefill: true };

/**
 *  W ── A ══ Lindenstraße ══ B ── O
 *       │                    │
 *       C ── Ausweichstraße ─ D
 */
const superblock = () => ((n = 0), {
  version: 1,
  name: 'Superblock',
  view: { center: ll(110, -110), zoom: 16.6 },
  roads: [
    { id: 'west', name: 'Weststraße', profile: withBike(), points: [ll(-250, 0), ll(0, 0)] },
    { id: 'linden', name: 'Lindenstraße', profile: withBike(), points: [ll(0, 0), ll(220, 0)] },
    { id: 'ost', name: 'Oststraße', profile: withBike(), points: [ll(220, 0), ll(470, 0)] },
    { id: 'ac', name: 'Ahornweg', profile: plain(), points: [ll(0, 0), ll(0, -230)] },
    { id: 'aus', name: 'Ausweichstraße', profile: plain(), points: [ll(0, -230), ll(220, -230)] },
    { id: 'db', name: 'Birkenweg', profile: plain(), points: [ll(220, -230), ll(220, 0)] },
  ],
  sim: SIM,
});

/** Quartier 5 × 5 Straßen, Abstand 130 m */
const D = 130;
const quarter = () => {
  n = 0;
  const roads = [];
  const names = ['Rotebühl', 'Schwab', 'Bismarck', 'Senefelder', 'Johannes'];
  const cross = ['Gutenberg', 'Silcher', 'Vogelsang', 'Forst', 'Herder'];
  for (let i = 0; i < 5; i++) {
    roads.push({ id: `h${i}`, name: `${names[i]}straße`, profile: i % 4 === 0 ? withBike() : plain(), points: Array.from({ length: 7 }, (_, j) => ll((j - 1) * D, i * D)) });
    roads.push({ id: `v${i}`, name: `${cross[i]}straße`, profile: i % 4 === 0 ? withBike() : plain(), points: Array.from({ length: 7 }, (_, j) => ll(i * D, (j - 1) * D)) });
  }
  return { version: 1, name: 'Stuttgart-West (Test)', view: { center: ll(2 * D, 2 * D), zoom: 15.9 }, roads, sim: { ...SIM, flow: 120 } };
};
/** Straßenzüge am mittleren Knoten (2, 2) */
const CENTER = ['h2-3', 'h2-4', 'v2-3', 'v2-4'];

// ---------------------------------------------------------------- Hilfen

const V = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const runs = S.variants.runs;
    return { runs: JSON.parse(JSON.stringify(runs)), busy: S.variants.busy, error: S.variants.error, a: S.variants.a, b: S.variants.b, sel: S.editor.selectedId ?? null };
  });
const filters = (app, id) => app.ev((id) => window.__streetlab.store.project.net.corridors[id]?.filters ?? null, id);

/** Straße in der Karte anklicken und warten, bis sie ausgewählt ist */
async function pick(app, id, x, y) {
  await app.tool('select');
  await app.click(x, y);
  await expect.poll(() => app.ev(() => window.__streetlab.editor.selectedId), { message: `${id} ausgewählt` }).then((v) => expect(v).toBe(id));
  await app.settled();
}

/** gezeichnete Poller (Dekoration) und Schilder */
const drawn = (app) =>
  app.ev(() => {
    const map = window.__streetlab.map;
    const decor = map.getStyle().layers.filter((l) => l.id.startsWith('decor-')).map((l) => l.id);
    const poller = map.queryRenderedFeatures({ layers: decor }).filter((f) => f.properties.kind === 'filter').length;
    const signs = map.queryRenderedFeatures({ layers: ['filter-signs'] }).length;
    return { poller, signs };
  });

/** Messlauf über die Seitenleiste; wartet auf den neuen Lauf */
async function measureUi(app, name, period = 'frueh1') {
  const { page } = app;
  const before = (await V(app)).runs.length;
  await app.ev(() => window.__streetlab.editor.select(null));
  await page.locator('[data-action=run-period]').selectOption(period);
  await page.fill('[data-action=run-name]', name);
  await page.click('[data-action=run-measure]');
  await expect.poll(async () => (await V(app)).busy !== null || (await V(app)).runs.length > before, { message: 'Messlauf beginnt' });
  const v = await expect.poll(async () => {
    const v = await V(app);
    if (v.error) throw new Error(v.error);
    return v.runs.length > before && !v.busy ? v : false;
  }, { timeout: 60000, message: `Messlauf ${name}` });
  await app.settled();
  return v.runs[v.runs.length - 1];
}

const panelText = (page, sel) => page.locator(sel).first().innerText();

// ---------------------------------------------------------------- Tests

test('Sperre: setzen, Karte, Rückgängig, Speichern und Neuladen, aufheben', async ({ app, page }) => {
  await app.setProject(superblock());
  await pick(app, 'linden', 110, 0);
  // Panel der Straße: Gruppe „Durchfahrt“
  expect(await panelText(page, '#panel [data-action=filter-section]')).toContain('Für Kfz sperren');
  await page.click('#panel [data-action=filter-section]');
  await app.settled();
  expect(await filters(app, 'linden'), 'Poller in der Mitte').toEqual([0.5]);
  expect(await page.locator('#panel [data-action=filter-section] input').isChecked()).toBe(true);
  expect(await panelText(page, '#panel .group:has([data-action=filter-section]) .hint')).toContain('leitet Kfz um');
  const d1 = await expect.poll(async () => {
    const d = await drawn(app);
    return d.poller > 0 && d.signs === 1 ? d : false;
  }, { message: 'Poller und Schild gezeichnet' });
  app.record('poller', d1.poller);
  if (process.env.VARIANT_SHOTS) {
    await page.keyboard.press('Escape');
    await app.jump(110, 0, 20.3);
    mkdirSync(process.env.VARIANT_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.VARIANT_SHOTS, 'varianten-poller.png') });
    await app.jump(110, -110, 16.6);
    await pick(app, 'linden', 110, 0);
  }
  // Netz für die Simulation: Kanten gesperrt
  const noCar = await app.ev(() => {
    const S = window.__streetlab;
    S.sim.start();
    S.sim.pause();
    return S.sim.net.edges.filter((e) => e.roadId === 'linden').map((e) => !!e.noCar);
  });
  expect(noCar, 'beide Richtungen gesperrt').toEqual([true, true]);
  await app.ev(() => window.__streetlab.sim.stop());
  // Rückgängig / Wiederholen
  await app.undo();
  expect(await filters(app, 'linden'), 'Rückgängig').toBe(null);
  await expect.poll(async () => (await drawn(app)).signs === 0, { message: 'Schild weg' });
  await app.redo();
  expect(await filters(app, 'linden'), 'Wiederholen').toEqual([0.5]);
  // Speichern und Neuladen
  await app.reload();
  expect(await filters(app, 'linden'), 'nach Neuladen').toEqual([0.5]);
  await expect.poll(async () => (await drawn(app)).signs === 1, { message: 'Schild nach Neuladen' });
  // aufheben über das Panel
  await pick(app, 'linden', 110, 0);
  await page.click('#panel [data-action=filter-section]');
  await app.settled();
  expect(await filters(app, 'linden'), 'aufgehoben').toBe(null);
  await expect.poll(async () => (await drawn(app)).poller === 0, { message: 'Poller weg' });
  await app.expectHealthy();
});

test('Sperre je Abschnitt und über die Befehlspalette', async ({ app, page }) => {
  await app.setProject(superblock());
  await app.ev(() => {
    const S = window.__streetlab;
    S.store.edit((net) => S.net.addBoundary(net, 'linden', 0.6));
  });
  await pick(app, 'linden', 40, 0);
  // Abschnitt 2 wählen und sperren
  await page.click('#panel [data-action=sections] [data-value="1"]');
  await app.settled();
  expect(await panelText(page, '#panel [data-action=filter-section]')).toContain('Abschnitt 2 für Kfz sperren');
  await page.click('#panel [data-action=filter-section]');
  await app.settled();
  const f = await filters(app, 'linden');
  expect(f?.length, 'ein Poller').toBe(1);
  expect(f[0], 'im zweiten Abschnitt').toBeGreaterThan(0.6);
  const edges = await app.ev(() => {
    const S = window.__streetlab;
    S.sim.start();
    S.sim.pause();
    return S.sim.net.edges.filter((e) => e.roadId === 'linden').map((e) => `${e.segId}:${!!e.noCar}`);
  });
  expect(edges.filter((e) => e.endsWith('true')).length, 'nur der zweite Abschnitt gesperrt').toBe(2);
  expect(edges.filter((e) => e.endsWith('false')).length).toBe(2);
  await app.ev(() => window.__streetlab.sim.stop());
  // ganze Straße
  await page.click('#panel [data-action=filter-road]');
  await app.settled();
  expect((await filters(app, 'linden'))?.length, 'je Abschnitt ein Poller').toBe(2);
  await page.click('#panel [data-action=filter-road]');
  await app.settled();
  expect(await filters(app, 'linden')).toBe(null);
  // Befehlspalette
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Durchfahrt');
  await page.locator('#pal-list [data-command="filter-toggle"]').click();
  await app.settled();
  expect((await filters(app, 'linden'))?.length, 'per Palette gesperrt').toBe(2);
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Messlauf');
  expect(await page.locator('#pal-list [data-command^="run-measure-"]').count(), 'Messlauf-Befehle').toBe(3);
  await page.keyboard.press('Escape');
  await app.expectHealthy();
});

test('Messlauf: gleiche Eingabe ergibt gleiches Ergebnis, Kfz meiden die Sperre, Rad nicht', async ({ app, page }) => {
  await app.setProject(superblock());
  expect(await panelText(page, '[data-note=variants]')).toContain('keine Verkehrsprognose');
  const r1 = await measureUi(app, 'Ist');
  const r2 = await measureUi(app, 'Ist nochmal');
  expect(r1.from, 'Zeitraum').toBe(7 * 3600);
  expect(r1.to).toBe(8 * 3600);
  expect(JSON.stringify(r2.totals), 'gleiche Summen').toBe(JSON.stringify(r1.totals));
  expect(JSON.stringify(r2.roads), 'gleiche Werte je Straße').toBe(JSON.stringify(r1.roads));
  expect(r1.totals.trips, 'Fahrten').toBeGreaterThan(100);
  expect(r1.roads.linden.veh, 'Ist: Lindenstraße trägt den Verkehr').toBeGreaterThan(200);
  expect(r1.roads.linden.bike, 'Ist: Rad auf der Lindenstraße').toBeGreaterThan(0);
  app.record('ist', r1.totals);
  // Liste der Läufe
  expect(await page.locator('#panel .var-run').count()).toBe(2);
  expect(await panelText(page, `#panel [data-run="${r1.id}"]`)).toContain('aktuelles Netz');
  // Sperre setzen, messen
  await app.ev(() => {
    const S = window.__streetlab;
    S.store.edit((net) => S.net.setCorridorFilter(net, 'linden', true));
  });
  await app.settled();
  const r3 = await measureUi(app, 'Superblock');
  expect(r3.roads.linden.veh, 'kein Kfz auf der gesperrten Straße').toBe(0);
  expect(r3.roads.linden.closed, 'als gesperrt vermerkt').toBe(true);
  expect(r3.roads.linden.bike, 'Rad fährt weiter').toBeGreaterThan(0);
  expect(r3.roads.aus.veh, 'Ausweichstraße übernimmt').toBeGreaterThan(r1.roads.aus.veh + 100);
  expect(await panelText(page, `#panel [data-run="${r1.id}"]`), 'älterer Lauf: anderer Netzstand').toContain('anderer Netzstand');
  // Speichern: Läufe bleiben
  await app.reload();
  expect((await V(app)).runs.map((r) => r.name)).toEqual(['Ist', 'Ist nochmal', 'Superblock']);
  await app.expectHealthy();
});

test('Vergleich: Abnahme an der Sperre, Zunahme auf der Ausweichroute, Tabelle, Legende, Sprung', async ({ app, page, out }) => {
  await app.setProject(superblock());
  const ist = await measureUi(app, 'Ist');
  await pick(app, 'linden', 110, 0);
  await page.click('#panel [data-action=filter-section]');
  await app.settled();
  const sb = await measureUi(app, 'Superblock');
  const v = await V(app);
  expect([v.a, v.b], 'A = Ist, B = Superblock').toEqual([ist.id, sb.id]);
  // Tabelle
  const rows = await page.locator('#panel [data-table=totals] tbody tr').count();
  expect(rows, 'Kennzahlen').toBe(9);
  const vkm = await page.locator('#panel [data-table=totals] tr[data-key=vkm] td').allInnerTexts();
  expect(vkm[3], 'Fahrleistung steigt (Umweg)').toMatch(/^\+\d+ %$/);
  // Legende
  expect(await panelText(page, '#panel [data-legend=diff]')).toContain('Kfz/h');
  // Listen
  const down = await page.locator('#panel [data-list=down] li').evaluateAll((els) => els.map((e) => e.dataset.road));
  const up = await page.locator('#panel [data-list=up] li').evaluateAll((els) => els.map((e) => e.dataset.road));
  expect(down[0], 'größte Abnahme').toBe('linden');
  expect(up, 'Zunahme auf der Ausweichroute').toContain('aus');
  expect(await panelText(page, '#panel [data-list=down] li[data-road=linden]')).toContain('gesperrt');
  app.record('lists', { up, down });
  // Kartenebene
  await app.jump(110, -110, 16.4);
  const lines = await expect.poll(
    () =>
      app.ev(() => {
        const fs = window.__streetlab.map.queryRenderedFeatures({ layers: ['cmp-diff'] });
        const by = Object.fromEntries(fs.map((f) => [f.properties.id, f.properties.d]));
        return by.linden < 0 && by.aus > 0 ? by : false;
      }),
    { message: 'Differenz in der Karte' },
  );
  expect(lines.linden, 'rot/grün nach Vorzeichen').toBeLessThan(0);
  // Karte aus und wieder ein
  await page.click('#panel [data-action=cmp-map]');
  expect(await app.ev(() => window.__streetlab.map.getLayoutProperty('cmp-diff', 'visibility'))).toBe('none');
  await page.click('#panel [data-action=cmp-map]');
  expect(await app.ev(() => window.__streetlab.map.getLayoutProperty('cmp-diff', 'visibility'))).toBe('visible');
  if (process.env.VARIANT_SHOTS) {
    mkdirSync(process.env.VARIANT_SHOTS, { recursive: true });
    await page.keyboard.press('Escape');
    await app.ev(() => window.__streetlab.editor.select(null));
    await page.evaluate(() => document.querySelector('#panel [data-compare]')?.scrollIntoView({ block: 'start' }));
    await app.settled();
    await page.screenshot({ path: join(process.env.VARIANT_SHOTS, 'varianten-einfach.png') });
  }
  // Klick in der Liste springt zur Straße
  await app.ev((c) => void window.__streetlab.map.jumpTo({ center: c, zoom: 14 }), ll(2000, 2000));
  await page.click('#panel [data-list=up] li[data-road=aus]');
  await app.settled();
  expect((await V(app)).sel, 'Ausweichstraße ausgewählt').toBe('aus');
  const c = await app.ev(() => window.__streetlab.map.getCenter().toArray());
  expect(Math.abs(c[0] - ll(110, -230)[0]) < 0.0015 && Math.abs(c[1] - ll(110, -230)[1]) < 0.0015, 'Karte auf der Straße').toBe(true);
  expect(await panelText(page, '#panel [data-road-compare=aus]'), 'Vergleich im Straßenpanel').toContain('Kfz/h');
  void out;
  await app.expectHealthy();
});

test('Vergleich: Straßenzüge nur in einer Variante, Auswahl A/B, Löschen', async ({ app, page }) => {
  await app.setProject(superblock());
  await measureUi(app, 'Ist');
  // Netz ändern: Ausweichstraße teilen (neuer Straßenzug)
  await app.ev(() => {
    const S = window.__streetlab;
    S.store.edit((net) => S.net.splitCorridor(net, 'aus', 0.5));
  });
  await app.settled();
  await measureUi(app, 'Geteilt');
  expect(await panelText(page, '#panel .var-compare')).toContain('nur in einer Variante');
  const only = await app.ev(() => window.__streetlab.variants.comparison().roads.filter((r) => r.status !== 'both').map((r) => r.status));
  expect(only, 'neuer Teil nur in B').toEqual(['onlyB']);
  // A und B tauschen über die Auswahl
  const runs = (await V(app)).runs;
  await page.locator('[data-action=cmp-a]').selectOption(runs[1].id);
  await app.settled();
  const v = await V(app);
  expect([v.a, v.b], 'getauscht').toEqual([runs[1].id, runs[0].id]);
  // Löschen
  await page.click(`#panel [data-run="${runs[1].id}"] [data-action=run-delete]`);
  await app.settled();
  expect((await V(app)).runs.length).toBe(1);
  expect(await page.locator('#panel .var-compare').count(), 'kein Vergleich mit einem Lauf').toBe(0);
  expect(await app.ev(() => window.__streetlab.map.getLayoutProperty('cmp-diff', 'visibility'))).toBe('none');
  await app.expectHealthy();
});

test('Superblock im Quartier: Verlagerung auf die Ränder', { timeout: 150000 }, async ({ app, page }) => {
  await app.setProject(quarter());
  await measureUi(app, 'Ist');
  await app.ev((ids) => {
    const S = window.__streetlab;
    S.store.edit((net) => ids.forEach((id) => S.net.setCorridorFilter(net, id, true)));
  }, CENTER);
  await app.settled();
  await measureUi(app, 'Superblock');
  const c = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.variants.comparison())));
  for (const id of CENTER) expect(c.roads.find((r) => r.id === id).b.veh, `${id} ohne Kfz`).toBe(0);
  expect(c.down.length, 'Abnahmen').toBeGreaterThan(0);
  expect(c.up.length, 'Zunahmen').toBeGreaterThan(0);
  expect(c.down.some((r) => CENTER.includes(r.id)), 'Abnahme im Superblock').toBe(true);
  app.record('quarter', { up: c.up.map((r) => r.id), down: c.down.map((r) => r.id) });
  if (process.env.VARIANT_SHOTS) {
    await app.jump(2 * D + 60, 2 * D, 15.7);
    await page.evaluate(() => document.querySelector('#panel [data-compare]')?.scrollIntoView({ block: 'start' }));
    await app.settled();
    await page.screenshot({ path: join(process.env.VARIANT_SHOTS, 'varianten-quartier.png') });
    await page.locator('#panel .var-compare').screenshot({ path: join(process.env.VARIANT_SHOTS, 'varianten-panel.png') });
  }
  await app.expectHealthy();
});

test('Altes Projekt ohne Sperren und Messläufe lädt', async ({ app, page }) => {
  // Datei im Format 3 ohne die neuen Felder
  const doc = await app.ev((p) => {
    const S = window.__streetlab;
    S.store.replace(p);
    const d = JSON.parse(JSON.stringify(S.store.doc()));
    delete d.runs;
    return d;
  }, { ...superblock(), basemap: 'none' });
  expect('runs' in doc).toBe(false);
  await app.ev((d) => window.__streetlab.store.replace(JSON.stringify(d)), doc);
  await app.settled();
  const st = await app.ev(() => ({
    notes: window.__streetlab.store.loadNotes,
    runs: window.__streetlab.variants.runs.length,
    filters: Object.values(window.__streetlab.store.project.net.corridors).filter((c) => c.filters).length,
  }));
  expect(st, 'unverändert geladen').toEqual({ notes: [], runs: 0, filters: 0 });
  expect(await panelText(page, '#panel [data-fold=variants]')).toContain('Noch keine Messläufe');
  await app.reload();
  expect(await app.ev(() => window.__streetlab.store.project.runs ?? null)).toBe(null);
  await app.expectHealthy();
});
