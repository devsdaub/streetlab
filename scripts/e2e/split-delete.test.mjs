// Teilen, Löschen, Lösen, Zusammenfügen: Abschnitte, Entf, Knoten lösen, healNode, Rückgängig.
import { test, expect as ex } from './lib.mjs';

// ---------------------------------------------------------------- Hilfen

/** Schlüssel sortiert: Vergleich unabhängig von der Einfügereihenfolge */
const canon = (v) =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const near = (p, x, y, tol) => dist(p, [x, y]) <= tol;

/** Netz als Kopie (Knoten, Straßenzüge) */
const netOf = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
/** Auswahl und Modus des Editors */
const sel = (app) =>
  app.ev(() => {
    const e = window.__streetlab.editor;
    return { id: e.selectedId, node: e.selectedNode, section: e.selectedSection, mode: e.mode };
  });
/** Straße zeichnen, gibt die neue (gewählte) ID zurück */
async function drawRoad(app, pts) {
  await app.draw(pts);
  const s = await sel(app);
  ex(s.id, 'neue Straße gewählt').toBeTruthy();
  return s.id;
}
/** Meter je Pixel in der Kartenmitte */
const mppOf = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    return (40075016.686 * Math.cos((m.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** m.getZoom());
  });
/** halbe Gesamtbreite einer Straße (m) */
const halfWidth = (app, id) => app.ev((id) => window.__streetlab.store.road(id).profile.reduce((s, x) => s + x.width, 0) / 2, id);
/** Segment-Umschalter „Abschnitte“ im Inspektor */
const segments = (page) =>
  page.$$eval('#panel [data-action="sections"] button', (bs) => bs.map((b) => ({ label: b.textContent, on: b.classList.contains('on') })));
/** Texte der Statusleiste */
const status = (page) =>
  page.evaluate(() => ({
    roads: document.querySelector('[data-status="roads"]')?.textContent,
    junctions: document.querySelector('[data-status="junctions"]')?.textContent,
  }));
async function expectStatus(page, roads, junctions) {
  const want = { roads: `${roads} ${roads === 1 ? 'Straße' : 'Straßen'}`, junctions: `${junctions} ${junctions === 1 ? 'Kreuzung' : 'Kreuzungen'}` };
  await ex.poll(async () => JSON.stringify(await status(page)) === JSON.stringify(want), { message: `Statusleiste ${JSON.stringify(want)}` });
}
/** Straßen-IDs, die gerade sichtbar gezeichnet sind */
const renderedRoads = (app) =>
  app.ev(() => [...new Set(window.__streetlab.map.queryRenderedFeatures().map((f) => f.properties?.roadId).filter(Boolean))].sort());
/** Verziehungen an den Abschnittsgrenzen einer Straße (Schlüssel → vorhanden) */
const transitionsOf = (app, id) =>
  app.ev((id) => {
    const S = window.__streetlab;
    return (S.store.road(id)?.sections ?? []).map((s) => ({ key: s.key, transition: !!S.editor.getTransition(s.key) }));
  }, id);
/** Verziehungs-Schlüssel der sichtbar gezeichneten Flächen */
const renderedTransitions = (app) =>
  app.ev(() => [...new Set(window.__streetlab.map.queryRenderedFeatures().map((f) => f.properties?.transition).filter(Boolean))].sort());
/** Knoten in Metern mit Armanzahl */
const nodesXY = async (app) => (await app.nodes()).map((n) => ({ ...n, xy: app.xy(n.pos) }));
/** Knoten nahe (x, y) */
async function nodeNear(app, x, y, tol = 0.5) {
  return (await nodesXY(app)).find((n) => near(n.xy, x, y, tol));
}
/** Straßenzug-IDs, die an Knoten `id` hängen */
const corridorsAt = (net, id) => Object.values(net.corridors).filter((c) => c.a === id || c.b === id);

async function openPalette(page, query = '') {
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal-backdrop:not([hidden])');
  if (query) await page.fill('.pal-input', query);
}
async function closePalette(page) {
  await page.keyboard.press('Escape');
  await page.waitForSelector('.pal-backdrop[hidden]', { state: 'attached' });
}
const paletteHas = (page, id) => page.locator(`.pal-item[data-command="${id}"]`).count();

/** Teilen starten: Taste S, Dock-Knopf oder Inspektor-Knopf */
async function startSplit(app, via) {
  if (via === 'S') await app.tool('split');
  else if (via === 'Dock') await app.tool('split', { via: 'click' });
  else {
    await app.page.click('#panel [data-action="split"]');
    await ex.poll(async () => (await app.mode()) === 'split', { message: 'Modus split' });
  }
}
async function splitAt(app, x, y, via = 'S') {
  await startSplit(app, via);
  await app.click(x, y);
  await app.settled();
}

/** Straße wählen per Klick in die Karte */
async function pick(app, x, y, id) {
  await app.click(x, y);
  await app.settled();
  const s = await sel(app);
  if (id) ex(s.id, `Straße bei (${x}, ${y}) gewählt`).toBe(id);
  return s.id;
}

/**
 * T-Kreuzung: Hauptstraße (−60,0)–(60,0), Arm von (0,50) auf die Mitte. Hauptstraße wird dort
 * geteilt (zwei Teile gleichen Namens und Querschnitts).
 */
async function tee(app) {
  await drawRoad(app, [[-60, 0], [60, 0]]);
  const side = await drawRoad(app, [[0, 50], [0, 0]]);
  const net = await netOf(app);
  const center = await nodeNear(app, 0, 0);
  ex(center?.arms, 'T-Kreuzung mit drei Armen').toBe(3);
  const halves = corridorsAt(net, center.id).filter((c) => c.id !== side);
  ex(halves, 'zwei Teile der Hauptstraße').toHaveLength(2);
  ex(halves[0].name, 'Teile gleichen Namens').toBe(halves[1].name);
  const west = halves.find((c) => Object.values(net.nodes).some((n) => (n.id === c.a || n.id === c.b) && n.id !== center.id && n.pos[0] < center.pos[0])).id;
  const east = halves.find((c) => c.id !== west).id;
  await app.key('Escape');
  return { side, center: center.id, west, east };
}

/** Kreuzung mit vier Armen um (0,0) */
async function cross(app) {
  await drawRoad(app, [[-60, 0], [60, 0]]);
  await drawRoad(app, [[0, -50], [0, 50]]);
  const center = await nodeNear(app, 0, 0);
  ex(center?.arms, 'Kreuzung mit vier Armen').toBe(4);
  await app.key('Escape');
  return center.id;
}

/** Kreuzung per Klick wählen */
async function pickNode(app, x, y, id) {
  await app.click(x, y);
  await app.settled();
  const s = await sel(app);
  ex(s.node, `Knoten bei (${x}, ${y}) gewählt`).toBe(id);
  ex(s.id, 'keine Straße gewählt').toBe(null);
}

/** Rückgängig stellt `before` her, Wiederholen `after`, Neuladen behält `after` */
async function undoRedoReload(app, before, after, what) {
  await app.undo();
  ex(canon(await netOf(app)), `${what}: Rückgängig stellt den Stand exakt her`).toEqual(canon(before));
  await app.expectHealthy(`${what} rückgängig: `);
  await app.redo();
  ex(canon(await netOf(app)), `${what}: Wiederholen`).toEqual(canon(after));
  await app.expectHealthy(`${what} wiederholt: `);
  await app.reload();
  ex(canon(await netOf(app)), `${what}: Neuladen behält den Stand`).toEqual(canon(after));
  ex(await app.saveState(), 'gespeichert').toBe('saved');
  await app.expectHealthy(`${what} neu geladen: `);
}

// ---------------------------------------------------------------- Teilen

for (const via of ['S', 'Dock', 'Inspektor']) {
  test(`Teilen per ${via}: Klick bei 40 % ergibt neue Abschnittsgrenze ohne neue Punkte`, async ({ page, app, expect }) => {
    const id = await drawRoad(app, [[-60, 0], [60, 0]]);
    const before = await netOf(app);
    await startSplit(app, via);
    expect(await app.mode(), 'Modus nach Start').toBe('split');
    if (via === 'Inspektor') expect(await page.locator('#panel [data-action="split"].active').count(), 'Inspektor-Knopf aktiv').toBe(1);
    expect(await page.locator('[data-tool="split"].on').count(), 'Dock-Knopf an').toBe(1);
    await app.click(-12, 0);
    await app.settled();

    const net = await netOf(app);
    const c = net.corridors[id];
    expect(Object.keys(net.corridors), 'gleicher Straßenzug').toEqual([id]);
    expect(Object.keys(net.nodes).sort(), 'keine neuen Knoten').toEqual(Object.keys(before.nodes).sort());
    expect(c.shape, 'keine neuen Stützpunkte').toEqual(before.corridors[id].shape);
    expect(c.a + c.b, 'gleiche Enden').toBe(before.corridors[id].a + before.corridors[id].b);
    expect(c.cross, 'zwei Querschnitts-Ereignisse').toHaveLength(2);
    expect(c.cross[1].at, 'Grenze bei 40 %').toBeCloseTo(0.4, 0.005);
    expect((await app.ev((id) => window.__streetlab.store.road(id).sections?.length, id)), 'sections.length').toBe(1);
    const s = await sel(app);
    expect(s, 'Abschnitt 2 gewählt, Modus select').toEqual({ id, node: null, section: 1, mode: 'select' });
    expect(await segments(page), 'Segmente im Inspektor').toEqual([{ label: '1', on: false }, { label: '2', on: true }]);
    expect(await page.locator('#panel [data-action="split"].active').count(), 'Inspektor-Knopf nicht mehr aktiv').toBe(0);
    expect(await page.locator('[data-tool="split"].on').count(), 'Dock-Knopf aus').toBe(0);
    expect(await app.ev(() => window.__streetlab.map.getCanvas().style.cursor), 'Mauszeiger normal').toBe('');
    await app.expectHealthy();
    app.record('grenze', c.cross[1].at.toFixed(3));
  });
}

test('Teilen: Klick neben der Straße bewirkt nichts, Modus bleibt split', async ({ app, expect }) => {
  const id = await drawRoad(app, [[-60, 0], [60, 0]]);
  const mpp = await mppOf(app);
  const half = await halfWidth(app, id);
  const reach = Math.max(25 * mpp, half);
  app.record('reichweite', reach.toFixed(2));
  const before = await netOf(app);
  await splitAt(app, -12, reach + 3);
  expect(canon(await netOf(app)), 'Netz unverändert').toEqual(canon(before));
  expect(await app.mode(), 'Modus bleibt split').toBe('split');
  await app.click(10, -(reach + 3));
  await app.settled();
  expect(canon(await netOf(app)), 'auch auf der anderen Seite nichts').toEqual(canon(before));
  expect(await app.mode(), 'Modus weiter split').toBe('split');
  // Gegenprobe: knapp innerhalb der Reichweite teilt
  await app.click(-12, reach - 2);
  await app.settled();
  const c = (await netOf(app)).corridors[id];
  expect(c.cross, 'innerhalb der Reichweite geteilt').toHaveLength(2);
  expect(c.cross[1].at, 'Lage aus dem Lot').toBeCloseTo(0.4, 0.01);
  expect(await app.mode()).toBe('select');
  await app.expectHealthy();
});

test('Teilen: Klick genau am Ende ergibt keine Grenze, Modus select', async ({ app, expect }) => {
  const id = await drawRoad(app, [[-60, 0], [60, 0]]);
  const before = await netOf(app);
  await splitAt(app, 60, 0);
  expect((await netOf(app)).corridors[id].cross, 'Ende: keine Grenze').toHaveLength(1);
  expect(canon(await netOf(app)), 'Netz unverändert').toEqual(canon(before));
  expect(await app.mode(), 'Ende: Modus select').toBe('select');
  expect((await sel(app)).id, 'Straße bleibt gewählt').toBe(id);
  await splitAt(app, -60, 0);
  expect(canon(await netOf(app)), 'Anfang: Netz unverändert').toEqual(canon(before));
  expect(await app.mode(), 'Anfang: Modus select').toBe('select');
  await app.expectHealthy();
});

test('Teilen ohne Auswahl: Dock-Knopf gesperrt, Taste S und Palette bieten es nicht an', async ({ page, app, expect }) => {
  await drawRoad(app, [[-60, 0], [60, 0]]);
  // mit Auswahl: angeboten
  expect(await page.locator('[data-tool="split"]').isDisabled(), 'mit Auswahl frei').toBe(false);
  await openPalette(page);
  expect(await paletteHas(page, 'tool-split'), 'Palette mit Auswahl').toBe(1);
  await closePalette(page);
  await app.key('Escape');
  expect((await sel(app)).id, 'Auswahl aufgehoben').toBe(null);
  expect(await page.locator('[data-tool="split"]').isDisabled(), 'Dock-Knopf disabled').toBe(true);
  await page.keyboard.press('s');
  await app.settled();
  expect(await app.mode(), 'S ohne Auswahl').toBe('select');
  await openPalette(page);
  expect(await paletteHas(page, 'tool-split'), 'Palette ohne Auswahl').toBe(0);
  expect(await paletteHas(page, 'tool-draw'), 'andere Werkzeuge weiter da').toBe(1);
  await page.fill('.pal-input', 'teilen');
  expect(await paletteHas(page, 'tool-split'), 'auch per Suche nicht').toBe(0);
  await closePalette(page);
  await app.expectHealthy();
});

test('Inspektor-Knopf „Teilen“ ist während des Teilens aktiv, zweiter Klick beendet', async ({ page, app, expect }) => {
  const id = await drawRoad(app, [[-60, 0], [60, 0]]);
  const btn = '#panel [data-action="split"]';
  expect(await page.locator(`${btn}.active`).count(), 'vorher nicht aktiv').toBe(0);
  await page.click(btn);
  await app.settled();
  expect(await app.mode()).toBe('split');
  expect(await page.locator(`${btn}.active`).count(), 'aktiv beim Teilen').toBe(1);
  await page.click(btn);
  await app.settled();
  expect(await app.mode(), 'zweiter Klick beendet').toBe('select');
  expect(await page.locator(`${btn}.active`).count(), 'nicht mehr aktiv').toBe(0);
  expect((await sel(app)).id, 'Straße bleibt gewählt').toBe(id);
  expect((await netOf(app)).corridors[id].cross, 'nichts geteilt').toHaveLength(1);
  // Taste S schaltet ebenso zurück
  await page.keyboard.press('s');
  await app.settled();
  expect(await page.locator(`${btn}.active`).count(), 'per S aktiv').toBe(1);
  await page.keyboard.press('s');
  await app.settled();
  expect(await app.mode(), 'S beendet').toBe('select');
});

test('Mehrfach teilen: Segmente 1…4, gleicher Querschnitt mit neuen Streifen-IDs, keine Verziehung', async ({ page, app, expect }) => {
  const id = await drawRoad(app, [[-60, 0], [60, 0]]);
  for (const x of [-30, 0, 30]) await splitAt(app, x, 0);
  const net = await netOf(app);
  const c = net.corridors[id];
  expect(c.cross.map((e) => +e.at.toFixed(2)), 'Grenzen bei 25/50/75 %').toEqual([0, 0.25, 0.5, 0.75]);
  expect(c.shape, 'keine Stützpunkte').toEqual([]);
  expect(Object.keys(net.nodes), 'keine Knoten dazu').toHaveLength(2);
  expect((await segments(page)).map((s) => s.label), 'Segmente').toEqual(['1', '2', '3', '4']);
  expect((await segments(page)).findIndex((s) => s.on), 'letzter neuer Abschnitt gewählt').toBe(3);
  const shape = (p) => p.map((s) => [s.type, s.width, s.dir, s.planting ?? null, s.parkAngle ?? null]);
  for (const e of c.cross.slice(1)) expect(shape(e.profile), 'gleicher Querschnitt').toEqual(shape(c.cross[0].profile));
  const ids = c.cross.flatMap((e) => e.profile.map((s) => s.id));
  expect(new Set(ids).size, 'alle Streifen-IDs neu').toBe(ids.length);
  const tr = await transitionsOf(app, id);
  expect(tr, 'drei Abschnittsgrenzen').toHaveLength(3);
  await app.expectHealthy();
  // sichtbar: keine Verziehungsflächen in der Karte
  const shown = await renderedTransitions(app);
  expect({ built: tr.filter((t) => t.transition).map((t) => t.key), rendered: shown }, 'keine Verziehung an gleichem Querschnitt').toEqual({ built: [], rendered: [] });
  // Gegenprobe: anderer Querschnitt in Abschnitt 2 → Verziehung
  await app.ev((id) => {
    const S = window.__streetlab;
    const c = S.store.project.net.corridors[id];
    const p = structuredClone(c.cross[1].profile);
    p[0].width += 1;
    S.store.edit((net) => S.net.setEventProfile(net, id, 1, p));
  }, id);
  await app.settled();
  const tr2 = await transitionsOf(app, id);
  expect(tr2.filter((t) => t.transition).length, 'Gegenprobe: Verziehung erkannt').toBeGreaterThan(0);
  await app.screenshot('abschnitte');
});

test('Abschnitt entfernen: Papierkorb erst ab Abschnitt 2, Grenze weg, voriger Abschnitt gewählt', async ({ page, app, expect }) => {
  const id = await drawRoad(app, [[-60, 0], [60, 0]]);
  const trash = '#panel button[title="Abschnitt entfernen"]';
  expect(await page.locator(trash).count(), 'ein Abschnitt: kein Papierkorb').toBe(0);
  await splitAt(app, -20, 0);
  await splitAt(app, 20, 0);
  expect((await segments(page)).map((s) => s.on), 'Abschnitt 3 gewählt').toEqual([false, false, true]);
  // Abschnitt 1: kein Papierkorb
  await page.click('#panel [data-action="sections"] button[data-value="0"]');
  await app.settled();
  expect((await sel(app)).section).toBe(0);
  expect(await page.locator(trash).count(), 'Abschnitt 1: kein Papierkorb').toBe(0);
  // Abschnitt 2 entfernen
  await page.click('#panel [data-action="sections"] button[data-value="1"]');
  await app.settled();
  const c0 = (await netOf(app)).corridors[id];
  expect(await page.locator(trash).count(), 'Abschnitt 2: Papierkorb').toBe(1);
  await page.click(trash);
  await app.settled();
  const c1 = (await netOf(app)).corridors[id];
  expect(c1.cross, 'eine Grenze weniger').toHaveLength(2);
  expect(c1.cross[0], 'Abschnitt 1 unverändert').toEqual(c0.cross[0]);
  expect(c1.cross[1], 'Abschnitt 3 bleibt').toEqual(c0.cross[2]);
  expect((await sel(app)).section, 'voriger Abschnitt gewählt').toBe(0);
  expect(await segments(page), 'Segmente').toEqual([{ label: '1', on: true }, { label: '2', on: false }]);
  expect(c1.shape, 'keine Stützpunkte').toEqual([]);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Löschen

/** zwei getrennte Straßen; die obere ist gewählt */
async function twoRoads(app) {
  const low = await drawRoad(app, [[-60, -20], [60, -20]]);
  const high = await drawRoad(app, [[-60, 20], [60, 20]]);
  return { low, high };
}

const DELETE_WAYS = {
  Entf: async (app) => app.key('Delete'),
  Rücktaste: async (app) => app.key('Backspace'),
  'Inspektor-Papierkorb': async (app) => {
    await app.page.click('#panel .inspector-head button[title="Straße löschen"]');
    await app.settled();
  },
  'Palette delete-road': async (app) => {
    await openPalette(app.page, 'löschen');
    await app.page.click('.pal-item[data-command="delete-road"]');
    await app.settled();
  },
};

for (const [how, run] of Object.entries(DELETE_WAYS)) {
  test(`Straße löschen per ${how}: Straßenzug und verwaiste Knoten weg, Auswahl aufgehoben`, async ({ page, app, expect }) => {
    const { low, high } = await twoRoads(app);
    await pick(app, 30, 20, high);
    const before = await netOf(app);
    expect(await renderedRoads(app), 'beide sichtbar').toEqual([low, high].sort());
    await run(app);
    const net = await netOf(app);
    expect(Object.keys(net.corridors), 'nur die andere Straße').toEqual([low]);
    expect(Object.keys(net.nodes).sort(), 'Knoten der gelöschten Straße weg').toEqual([before.corridors[low].a, before.corridors[low].b].sort());
    expect(net.corridors[low], 'andere Straße unverändert').toEqual(before.corridors[low]);
    expect(await sel(app), 'Auswahl aufgehoben').toEqual({ id: null, node: null, section: 0, mode: 'select' });
    expect(await page.locator('#panel .inspector-head .kicker').textContent(), 'Inspektor zeigt das Projekt').toBe('Projekt');
    expect(await renderedRoads(app), 'nur die andere sichtbar').toEqual([low]);
    expect(await page.locator('.pal-backdrop:not([hidden])').count(), 'Palette zu').toBe(0);
    await expectStatus(page, 1, 0);
    await app.expectHealthy();
  });
}

test('Entf und Rücktaste im Namensfeld löschen die Straße nicht', async ({ page, app, expect }) => {
  const id = await drawRoad(app, [[-60, 0], [60, 0]]);
  const name = (await netOf(app)).corridors[id].name;
  await page.focus('#panel .title-input');
  await page.keyboard.press('End');
  await page.keyboard.press('Delete');
  await app.settled();
  let net = await netOf(app);
  expect(Object.keys(net.corridors), 'Entf im Feld: Straße bleibt').toEqual([id]);
  expect(net.corridors[id].name, 'Name unverändert').toBe(name);
  await page.keyboard.press('Backspace');
  await app.settled();
  net = await netOf(app);
  expect(Object.keys(net.corridors), 'Rücktaste im Feld: Straße bleibt').toEqual([id]);
  expect(net.corridors[id].name, 'Rücktaste löscht ein Zeichen').toBe(name.slice(0, -1));
  expect((await sel(app)).id, 'Straße bleibt gewählt').toBe(id);
  // Gegenprobe: ohne Fokus im Feld löscht Entf
  await page.evaluate(() => document.activeElement?.blur());
  await app.key('Delete');
  expect((await app.counts()).corridors, 'ohne Fokus gelöscht').toBe(0);
  await app.expectHealthy();
});

test('Arm einer T-Kreuzung löschen: übrige Teile derselben Straße werden ein Straßenzug', async ({ page, app, expect }) => {
  const t = await tee(app);
  const before = await netOf(app);
  await pick(app, 0, 30, t.side);
  await app.key('Delete');
  const net = await netOf(app);
  const ids = Object.keys(net.corridors);
  expect(ids, 'ein Straßenzug').toHaveLength(1);
  expect([t.west, t.east], 'ID eines der Teile bleibt').toContain(ids[0]);
  expect(net.nodes[t.center], 'Durchgangsknoten weg').toBe(undefined);
  expect(Object.keys(net.nodes), 'nur die beiden Enden').toHaveLength(2);
  const [r] = await app.corridors();
  expect(near(r.points[0], -60, 0, 0.5) && near(r.points.at(-1), 60, 0, 0.5), `Enden ${JSON.stringify([r.points[0], r.points.at(-1)])}`).toBeTruthy();
  const c = net.corridors[ids[0]];
  expect(c.cross, 'ein Querschnitt ohne Grenze').toHaveLength(1);
  expect(c.name, 'Name').toBe(before.corridors[t.west].name);
  await expectStatus(page, 1, 0);
  await app.expectHealthy();
});

const VARIANTS = {
  Querschnitt: async (app, t) => {
    await app.ev((id) => {
      const S = window.__streetlab;
      const p = structuredClone(S.store.project.net.corridors[id].cross[0].profile);
      p[0].width += 0.5;
      S.store.edit((net) => S.net.setEventProfile(net, id, 0, p));
    }, t.east);
    await app.settled();
  },
  Name: async (app, t) => {
    await pick(app, 30, 0, t.east);
    await app.page.fill('#panel .title-input', 'Nebenstraße');
    await app.settled();
  },
  Tempo: async (app, t) => {
    await pick(app, 30, 0, t.east);
    await app.page.selectOption('#panel select[data-action="speed"]', '50');
    await app.settled();
  },
  Glättung: async (app, t) => {
    await pick(app, 30, 0, t.east);
    await app.page.click('#panel label.toggle:has-text("Kurven glätten")');
    await app.settled();
  },
};

for (const [what, change] of Object.entries(VARIANTS)) {
  test(`Arm löschen, übrige Teile mit anderem ${what}: Durchgangsknoten bleibt`, async ({ app, expect }) => {
    const t = await tee(app);
    await change(app, t);
    const mid = await netOf(app);
    const prop = { Querschnitt: (c) => c.cross[0].profile[0].width, Name: (c) => c.name, Tempo: (c) => c.speed, Glättung: (c) => c.smooth }[what];
    expect(prop(mid.corridors[t.east]), `${what} geändert`).not.toEqual(prop(mid.corridors[t.west]));
    await pick(app, 0, 30, t.side);
    await app.key('Delete');
    const net = await netOf(app);
    expect(Object.keys(net.corridors).sort(), 'beide Teile bleiben getrennt').toEqual([t.west, t.east].sort());
    expect(!!net.nodes[t.center], 'Durchgangsknoten bleibt').toBe(true);
    expect(corridorsAt(net, t.center).length, 'zwei Arme am Knoten').toBe(2);
    expect(net.corridors[t.east], 'Teil unverändert').toEqual(mid.corridors[t.east]);
    await app.expectHealthy();
  });
}

test('Knoten mit Kreuzungseinstellung wird beim Löschen eines Arms nicht zusammengefügt', async ({ app, expect }) => {
  const t = await tee(app);
  await pickNode(app, 0, 0, t.center);
  await app.page.selectOption('#panel select[data-action="control"]', 'allstop');
  await app.settled();
  expect((await netOf(app)).nodes[t.center].junction?.control, 'Einstellung gesetzt').toBe('allstop');
  await pick(app, 0, 30, t.side);
  await app.key('Delete');
  const net = await netOf(app);
  expect(Object.keys(net.corridors).sort(), 'Teile bleiben getrennt').toEqual([t.west, t.east].sort());
  expect(net.nodes[t.center]?.junction?.control, 'Knoten mit Einstellung bleibt').toBe('allstop');
  expect(corridorsAt(net, t.center).length).toBe(2);
  await app.expectHealthy();
});

test('Entf bei gewählter Kreuzung löscht nichts', async ({ page, app, expect }) => {
  const center = await cross(app);
  const before = await netOf(app);
  await pickNode(app, 0, 0, center);
  await app.key('Delete');
  await app.key('Backspace');
  expect(canon(await netOf(app)), 'Netz unverändert').toEqual(canon(before));
  expect((await sel(app)).node, 'Kreuzung bleibt gewählt').toBe(center);
  expect(await page.locator('#panel [data-action="detach"]').count(), 'Kreuzungs-Inspektor offen').toBe(1);
  await expectStatus(page, 4, 1);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Knoten lösen

test('Knoten lösen bei vier Armen: ein Arm bleibt, drei bekommen eigene Knoten 1,5 m zurück', async ({ page, app, expect }) => {
  const center = await cross(app);
  const before = await netOf(app);
  await expectStatus(page, 4, 1);
  await pickNode(app, 0, 0, center);
  await page.click('#panel [data-action="detach"]');
  await app.settled();
  const net = await netOf(app);
  expect(Object.keys(net.corridors).sort(), 'gleiche Straßenzüge').toEqual(Object.keys(before.corridors).sort());
  expect(corridorsAt(net, center).length, 'ein Arm am alten Knoten').toBe(1);
  const fresh = Object.keys(net.nodes).filter((k) => !before.nodes[k]);
  expect(fresh, 'drei neue Knoten').toHaveLength(3);
  const c0 = app.xy(net.nodes[center].pos);
  for (const k of fresh) {
    const p = app.xy(net.nodes[k].pos);
    expect(corridorsAt(net, k).length, 'neuer Knoten mit einem Arm').toBe(1);
    expect(dist(p, c0), 'um 1,5 m zurückgesetzt').toBeCloseTo(1.5, 0.02);
    expect(Math.min(Math.abs(p[0]), Math.abs(p[1])), 'auf der Achse der Straße').toBeLessThan(0.02);
  }
  for (const [id, c] of Object.entries(net.corridors)) expect(c.cross, `Querschnitt ${id} unverändert`).toEqual(before.corridors[id].cross);
  expect(await sel(app), 'Auswahl aufgehoben').toEqual({ id: null, node: null, section: 0, mode: 'select' });
  await expectStatus(page, 4, 0);
  expect((await app.nodes()).filter((n) => n.arms >= 3), 'keine Kreuzung mehr').toHaveLength(0);
  await app.expectHealthy();
  await app.screenshot('geloest');
});

/** Knoten wählen ohne Kartenklick (Durchgangs- und Endknoten haben keine Fläche) */
const selectNode = (app, id) => app.ev((id) => window.__streetlab.editor.selectNode(id), id).then(() => app.settled());

test('Knoten lösen bei zwei Armen trennt, bei einem Arm ohne Wirkung', async ({ page, app, expect }) => {
  const a = await drawRoad(app, [[-60, 0], [0, 0]]);
  const b = await drawRoad(app, [[0, 0], [50, 30]]);
  const mid = await nodeNear(app, 0, 0);
  expect(mid?.arms, 'gemeinsamer Knoten').toBe(2);
  const before = await netOf(app);
  await selectNode(app, mid.id);
  expect(await page.locator('#panel [data-action="detach"]').count(), 'Knopf da').toBe(1);
  await page.click('#panel [data-action="detach"]');
  await app.settled();
  const net = await netOf(app);
  expect(corridorsAt(net, mid.id).length, 'ein Arm bleibt').toBe(1);
  const fresh = Object.keys(net.nodes).filter((k) => !before.nodes[k]);
  expect(fresh, 'ein neuer Knoten').toHaveLength(1);
  expect(dist(app.xy(net.nodes[fresh[0]].pos), [0, 0]), '1,5 m zurück').toBeCloseTo(1.5, 0.02);
  expect(Object.keys(net.corridors).sort()).toEqual([a, b].sort());
  expect(await sel(app), 'Auswahl aufgehoben').toEqual({ id: null, node: null, section: 0, mode: 'select' });
  await app.expectHealthy('zwei Arme: ');

  // ein Arm: Endknoten (−60,0) lösen ändert nichts
  const end = await nodeNear(app, -60, 0);
  expect(end?.arms).toBe(1);
  const snap = await netOf(app);
  const undoDepth = await app.ev(() => window.__streetlab.store.undoStack.length);
  await selectNode(app, end.id);
  await page.click('#panel [data-action="detach"]');
  await app.settled();
  expect(canon(await netOf(app)), 'ein Arm: Netz unverändert').toEqual(canon(snap));
  expect((await sel(app)).node, 'Auswahl bleibt').toBe(end.id);
  expect(await app.ev(() => window.__streetlab.store.undoStack.length), 'kein Rückgängig-Schritt').toBe(undoDepth);
  // Rückgängig nimmt das Lösen bei zwei Armen zurück (nicht den leeren Klick)
  await app.undo();
  expect(canon(await netOf(app)), 'Rückgängig: wieder verbunden').toEqual(canon(before));
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Rückgängig, Wiederholen, Neuladen

test('Rückgängig nach Teilen stellt exakt her, Wiederholen und Neuladen behalten', async ({ app }) => {
  await drawRoad(app, [[-60, 0], [60, 0]]);
  const before = await netOf(app);
  await splitAt(app, -12, 0);
  await undoRedoReload(app, before, await netOf(app), 'Teilen');
});

test('Rückgängig nach Abschnitt entfernen stellt exakt her, Wiederholen und Neuladen behalten', async ({ page, app }) => {
  await drawRoad(app, [[-60, 0], [60, 0]]);
  await splitAt(app, -12, 0);
  await splitAt(app, 20, 0);
  await page.click('#panel [data-action="sections"] button[data-value="1"]');
  await app.settled();
  const before = await netOf(app);
  await page.click('#panel button[title="Abschnitt entfernen"]');
  await app.settled();
  await undoRedoReload(app, before, await netOf(app), 'Abschnitt entfernen');
});

test('Rückgängig nach Löschen stellt exakt her, Wiederholen und Neuladen behalten', async ({ app }) => {
  const { high } = await twoRoads(app);
  await pick(app, 30, 20, high);
  const before = await netOf(app);
  await app.key('Delete');
  await undoRedoReload(app, before, await netOf(app), 'Löschen');
});

test('Rückgängig nach Zusammenfügen stellt die T-Kreuzung mit gleichen IDs her', async ({ app, expect }) => {
  const t = await tee(app);
  await pick(app, 0, 30, t.side);
  const before = await netOf(app);
  await app.key('Delete');
  const after = await netOf(app);
  expect(Object.keys(after.corridors), 'zusammengefügt').toHaveLength(1);
  await undoRedoReload(app, before, after, 'Zusammenfügen');
});

test('Rückgängig nach Knoten lösen stellt exakt her, Wiederholen und Neuladen behalten', async ({ page, app }) => {
  const center = await cross(app);
  await pickNode(app, 0, 0, center);
  const before = await netOf(app);
  await page.click('#panel [data-action="detach"]');
  await app.settled();
  await undoRedoReload(app, before, await netOf(app), 'Lösen');
  await expectStatus(page, 4, 0);
});

// ---------------------------------------------------------------- Alles löschen

/** Einträge der Straßenliste im Projekt-Inspektor */
const ROAD_LIST = '#panel section.group:has(> h3:text-matches("^Straßen ·")) ul.list > li';

test('Alle Straßen löschen: leeres Netz, Statusleiste 0/0, keine Fehler', async ({ page, app, expect }) => {
  await cross(app);
  await drawRoad(app, [[-60, 80], [60, 80]]);
  await app.key('Escape');
  await expectStatus(page, 5, 1);
  expect((await renderedRoads(app)).length, 'Straßen sichtbar').toBe(5);
  expect(await page.locator(ROAD_LIST).count(), 'Straßenliste').toBe(5);
  let guard = 0;
  while ((await app.counts()).corridors) {
    if (++guard > 10) throw new Error('Löschen kommt nicht zum Ende');
    // erste Straße aus der Liste im Inspektor wählen, dann Entf
    await page.locator(ROAD_LIST).first().click();
    await app.settled();
    expect((await sel(app)).id, 'Straße aus der Liste gewählt').toBeTruthy();
    await app.key('Delete');
    await app.expectHealthy(`nach ${guard}. Löschen: `);
  }
  expect(await app.counts(), 'leeres Netz').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await netOf(app), 'Netz leer').toEqual({ nodes: {}, corridors: {} });
  await expectStatus(page, 0, 0);
  expect(await renderedRoads(app), 'nichts mehr sichtbar').toEqual([]);
  expect(await page.locator(ROAD_LIST).count(), 'Liste leer').toBe(0);
  expect(await page.locator('#panel section.group > h3', { hasText: 'Straßen ·' }).textContent(), 'Überschrift').toBe('Straßen · 0');
  expect(await sel(app), 'keine Auswahl').toEqual({ id: null, node: null, section: 0, mode: 'select' });
  app.record('schritte', guard);
  await app.reload();
  expect(await app.counts(), 'nach Neuladen leer').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  await app.expectHealthy();
});
