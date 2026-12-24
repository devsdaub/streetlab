// Querschnitt, Vorlagen, Streifen: Inspektor und Kartenfenster.
import { expect, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- feste Erwartungen

/** Typen in Auswahl-Reihenfolge mit Standardbreite */
const TYPES = [
  ['drive', 3.25],
  ['bus', 3.5],
  ['tram', 3.2],
  ['bike', 2.0],
  ['parking', 2.0],
  ['median', 2.0],
  ['sidewalk', 2.5],
  ['green', 2.0],
];
const DIRECTIONAL = new Set(['drive', 'bus', 'tram', 'bike']);
const TURNS = ['straight', 'left', 'right', 'left-straight', 'right-straight', 'left-right', 'all'];
const PLANTINGS = ['trees', 'mixed', 'bushes', 'flowers', 'lawn'];
const LINES = ['auto', 'none', 'dashed', 'solid', 'wide'];
const SPEEDS = [10, 20, 30, 40, 50, 60, 70, 80, 100];
const CATEGORY_COUNT = { Alle: 25, Wohnen: 6, Hauptverkehr: 7, ÖPNV: 4, 'Rad und Fuß': 5, Außerorts: 3 };
const CARRIAGEWAY = new Set(['drive', 'bus', 'tram', 'bike', 'parking']);

// ---------------------------------------------------------------- Hilfen

const P = '#panel';
const D = '#dock';
const DETAILS = `${P} ul.strips > li.open .strip-details`;

/** Straße von Westen nach Osten zeichnen; gibt die ID zurück (bleibt gewählt) */
async function drawRoad(app, pts = [[-60, 0], [60, 0]]) {
  await app.draw(pts);
  const id = await app.ev(() => window.__streetlab.editor.selectedId);
  expect(id, 'neue Straße gewählt').toBeTruthy();
  return id;
}

/** Querschnitt des Ereignisses k im Netz */
const prof = (app, cid, k = 0) => app.ev(([c, k]) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.corridors[c].cross[k].profile)), [cid, k]);
const corridor = (app, cid) => app.ev((c) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.corridors[c] ?? null)), cid);
const undoLen = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const selStrip = (app) => app.ev(() => window.__streetlab.editor.selectedStrip);
const presets = (app) => app.ev(() => import('/src/model.ts').then((m) => JSON.parse(JSON.stringify(m.PRESETS))));

/** Klick auf ein Bedienelement (eindeutig), danach Ruhe */
async function ui(app, sel) {
  await app.page.locator(sel).click();
  await app.settled();
}
async function choose(app, sel, value) {
  await (typeof sel === 'string' ? app.page.locator(sel) : sel).selectOption(String(value));
  await app.settled();
}
/** Auswahlliste eines beschrifteten Felds */
const fieldSel = (page, scope, label) =>
  page.locator(`${scope} .field`).filter({ has: page.locator('label', { hasText: new RegExp(`^${label}$`) }) }).locator('select');
const fieldCount = (page, scope, label) => page.locator(`${scope} .field`).filter({ has: page.locator('label', { hasText: new RegExp(`^${label}$`) }) }).count();
const options = (loc) => loc.locator('option').evaluateAll((os) => os.map((o) => [o.value, o.textContent]));

/** Karte setzen (app.jump liefert das Kartenobjekt zurück und hängt dabei) */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [app.ll(x, y), zoom]);
  await app.settled();
}

/** Rückgängig mit freiem Fokus (Strg+Z wirkt nicht in Eingabefeldern) */
async function undo(app) {
  await app.ev(() => document.activeElement?.blur?.());
  await app.undo();
}
async function redo(app) {
  await app.ev(() => document.activeElement?.blur?.());
  await app.redo();
}

/** Streifen in der Liste auf- bzw. zuklappen */
const openStrip = (app, i) => ui(app, `${P} ul.strips > li:nth-child(${i + 1}) > button.strip-head`);

/** Änderung prüfen: genau ein neuer Undo-Schritt */
async function oneStep(app, fn, note) {
  const n = await undoLen(app);
  await fn();
  expect(await undoLen(app), `${note}: ein Undo-Schritt`).toBe(n + 1);
}

/** Abstand der linken Außenkante zur Linie (wie model.ts leftEdge) */
function leftEdge(p) {
  const total = p.reduce((s, x) => s + x.width, 0);
  const core = p.map((s, i) => (['drive', 'bus', 'tram'].includes(s.type) ? i : -1)).filter((i) => i >= 0);
  if (!core.length) return total / 2;
  let first = core[0], last = core[core.length - 1];
  while (first > 0 && CARRIAGEWAY.has(p[first - 1].type)) first--;
  while (last < p.length - 1 && CARRIAGEWAY.has(p[last + 1].type)) last++;
  let before = 0, block = 0;
  p.forEach((s, i) => {
    if (i < first) before += s.width;
    else if (i <= last) block += s.width;
  });
  return before + block / 2;
}
/** Querlage je Streifen [unten, oben] in Metern bei Straße entlang der x-Achse (links = Norden) */
function bands(p) {
  let y = leftEdge(p);
  return p.map((s) => {
    const top = y;
    y -= s.width;
    return [y, top];
  });
}
const mid = ([a, b]) => (a + b) / 2;

/** wie model.ts reverseProfile */
const reversed = (p) => p.map((_, k) => ({ ...p[p.length - 1 - k], dir: -p[p.length - 1 - k].dir, lineRight: p[p.length - 2 - k]?.lineRight ?? 'auto' }));

/** Features aller Kartenquellen einer Art (surfaces, markings, decor) */
const mapFeatures = (app, kind) =>
  app.ev(async (kind) => {
    const S = window.__streetlab;
    const out = [];
    for (const id of Object.keys(S.map.getStyle().sources).sort()) {
      if (!id.startsWith(kind + '-')) continue;
      const d = await S.map.getSource(id).getData();
      for (const f of d.features ?? []) out.push({ properties: f.properties, ring: f.geometry.type === 'Polygon' ? f.geometry.coordinates[0] : [] });
    }
    return out;
  }, kind);
/** Polygone in Metern mit Mittelpunkt */
const shapes = (feats) =>
  feats
    .filter((f) => f.ring.length)
    .map((f) => {
      const pts = f.ring.slice(0, -1).map(xy);
      const c = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]);
      return { ...f, pts, c };
    });
/** Fingerabdruck einer Polygon-Menge (verschiebbar in y) */
const sig = (list, dy = 0) =>
  list
    .map((s) => `${s.c[0].toFixed(2)},${(s.c[1] - dy).toFixed(2)},${s.pts.length},${area(s.pts).toFixed(2)}`)
    .sort()
    .join(' ');
const inBand = (list, [lo, hi], margin = 0.2) => list.filter((s) => s.c[1] > lo + margin && s.c[1] < hi - margin);
const roadShapes = async (app, kind, cid) => shapes((await mapFeatures(app, kind)).filter((f) => f.properties?.roadId === cid));

/** Fläche eines Polygons in m² */
const area = (pts) => Math.abs(pts.reduce((s, p, i) => s + p[0] * pts[(i + 1) % pts.length][1] - pts[(i + 1) % pts.length][0] * p[1], 0)) / 2;

/** Hervorhebung des gewählten Streifens in der Karte (Filter und gezeichnete Linie) */
const highlight = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const layers = S.map.getStyle().layers.filter((l) => l.id.startsWith('strip-select-')).map((l) => l.id);
    const filters = new Set(layers.map((id) => JSON.stringify(S.map.getFilter(id))));
    const ids = [...new Set(S.map.queryRenderedFeatures({ layers }).map((f) => f.properties.stripId))];
    return { filters: [...filters], ids };
  });
const highlightFilter = (id) => JSON.stringify(['==', ['get', 'stripId'], id ?? '__none__']);

/** Typen, Breiten, Richtungen, Bepflanzung eines Querschnitts im Vorlagenformat */
const spec = (p) => p.map((s) => [s.type, +s.width.toFixed(3), s.dir, s.planting ?? null]);
const presetSpec = (pr, widths) => pr.strips.map(([t, w, d, plant]) => [t, w ?? widths[t], d ?? 1, plant ?? null]);
const DEFAULT_W = Object.fromEntries(TYPES);

/** Verziehung an der Grenze k: Streifen davor/danach und Flächen in der Karte */
async function transition(app, cid, k = 1) {
  const key = `ev:${cid}:${k}`;
  const t = await app.ev((key) => {
    const t = window.__streetlab.editor.getTransition(key);
    return t ? { A: t.A.map((s) => s.id), B: t.B.map((s) => s.id), length: t.length } : null;
  }, key);
  if (!t) return null;
  const surf = (await mapFeatures(app, 'surfaces')).filter((f) => f.properties?.transition === key);
  return { ...t, surfaces: surf.length };
}

/** Probe: Netz und Darstellung sauber */
async function healthy(app, note) {
  await app.expectHealthy(note ? `${note}: ` : '');
}

// ---------------------------------------------------------------- Kopf und Name

test('Inspektor Straße: Kopf mit Name, Zoomen, Richtung, Löschen und Gruppen', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const head = `${P} header.inspector-head`;
  expect(await page.locator(`${head} .kicker`).textContent(), 'Kicker').toBe('ProjektStraße');
  expect(await page.locator(`${head} input.title-input`).inputValue(), 'Namensfeld').toBe('Straße 1');
  expect(await page.locator(`${head} button`, { hasText: 'Zoomen' }).count(), 'Zoomen').toBe(1);
  const rev = page.locator(`${head} [data-action=reverse]`);
  expect(await rev.innerText(), 'Richtung drehen').toContain('Richtung drehen');
  expect(await rev.getAttribute('title'), 'Titel Richtung').toBe('Alle Fahrtrichtungen umkehren (spiegelt den Querschnitt)');
  expect(await page.locator(`${head} button[title="Straße löschen"]`).count(), 'Löschen').toBe(1);
  const groups = await page.locator(`${P} section.group > h3`).allTextContents();
  expect(groups, 'Gruppen').toEqual(['Abschnitte', 'Bauwerk', 'Querschnitt']);
  // Abschnitte: ein Abschnitt, Teilen-Knopf
  expect(await page.locator(`${P} [data-action=sections] button`).count(), 'ein Abschnitt').toBe(1);
  expect(await page.locator(`${P} [data-action=split]`).count(), 'Teilen').toBe(1);
  // Löschen entfernt die Straße, Inspektor zeigt das Projekt
  await oneStep(app, () => ui(app, `${head} button[title="Straße löschen"]`), 'Löschen');
  expect(await corridor(app, cid), 'Straßenzug weg').toBe(null);
  expect(await app.counts(), 'leer').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await page.locator(`${P} .inspector-head .kicker`).textContent(), 'Projektansicht').toBe('Projekt');
  await undo(app);
  expect((await corridor(app, cid))?.name, 'Rückgängig: Straße zurück').toBe('Straße 1');
  await healthy(app);
});

test('Name tippen: Straße, Liste und Straßennamen folgen, ein Undo-Schritt je Feld', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const input = page.locator(`${P} .inspector-head input.title-input`);
  expect(await app.ev(() => window.__streetlab.labels.lines.length), 'Platzhaltername ohne Beschriftung').toBe(0);
  const n0 = await undoLen(app);
  await input.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Hauptstraß'); // 10 Tastendrücke
  await app.settled();
  expect((await corridor(app, cid)).name, 'nach 10 Tasten').toBe('Hauptstraß');
  expect(await undoLen(app), '10 Tasten = 1 Schritt').toBe(n0 + 1);
  await page.keyboard.type('e');
  await app.settled();
  expect(await undoLen(app), 'weiter im selben Feld').toBe(n0 + 1);
  expect(await input.evaluate((el) => el === document.activeElement), 'Fokus bleibt im Feld').toBe(true);
  expect((await corridor(app, cid)).name).toBe('Hauptstraße');
  expect(await app.ev((c) => window.__streetlab.store.road(c).name, cid), 'abgeleitete Straße').toBe('Hauptstraße');
  await expect.poll(() => app.ev(() => window.__streetlab.labels.lines.map((l) => l.properties.name).join('|')).then((s) => s === 'Hauptstraße'), { message: 'Straßenname in der Karte' });
  // Liste in der Projektansicht
  await ui(app, `${P} button.back`);
  const list = page.locator(`${P} section.group`).filter({ has: page.locator('h3', { hasText: /^Straßen · 1$/ }) }).locator('ul.list > li');
  expect(await list.count(), 'eine Straße in der Liste').toBe(1);
  expect(await list.textContent(), 'Liste zeigt Namen').toBe('Hauptstraße15,00 m');
  await list.click();
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Klick in der Liste wählt').toBe(cid);
  // anderes Feld: neuer Schritt; danach wieder Name: wieder neuer Schritt
  await oneStep(app, () => choose(app, `${P} select[data-action=speed]`, '30'), 'Geschwindigkeit');
  await oneStep(
    app,
    async () => {
      await input.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' Nord');
      await app.settled();
    },
    'Name erneut',
  );
  expect((await corridor(app, cid)).name).toBe('Hauptstraße Nord');
  expect(await undoLen(app), 'drei Schritte').toBe(n0 + 3);
  await undo(app);
  expect((await corridor(app, cid)).name, '1× zurück').toBe('Hauptstraße');
  await undo(app);
  expect((await corridor(app, cid)).speed, '2× zurück: ohne Schild').toBe(undefined);
  await undo(app);
  expect((await corridor(app, cid)).name, '3× zurück').toBe('Straße 1');
  await expect.poll(() => app.ev(() => window.__streetlab.labels.lines.length === 0), { message: 'Beschriftung wieder weg' });
  await healthy(app);
});

test('Zoomen: Kartenausschnitt umschließt die Straße, höchstens Zoom 19', async ({ page, app }) => {
  const cid = await drawRoad(app, [[-80, -25], [80, 25]]);
  const zoomBtn = () => page.locator(`${P} .inspector-head button`, { hasText: 'Zoomen' });
  const view = () =>
    app.ev(() => {
      const m = window.__streetlab.map;
      const b = m.getBounds();
      return { zoom: m.getZoom(), w: b.getWest(), e: b.getEast(), s: b.getSouth(), n: b.getNorth() };
    });
  const contains = (v, pts) => pts.every(([lng, lat]) => lng > v.w && lng < v.e && lat > v.s && lat < v.n);
  // weit weg und weit heraus
  await jump(app, 5000, 3000, 15);
  const pts = await app.ev((c) => window.__streetlab.store.road(c).points, cid);
  expect(contains(await view(), pts), 'vorher nicht im Bild').toBe(false);
  await zoomBtn().click();
  await app.settled();
  const v1 = await view();
  expect(contains(v1, pts), `Straße im Bild ${JSON.stringify(v1)}`).toBe(true);
  expect(v1.zoom, 'eng eingepasst').toBeGreaterThan(15);
  expect(v1.zoom, 'höchstens 19').toBeLessThanOrEqual(19);
  app.record('zoom lang', +v1.zoom.toFixed(3));
  // kurze Straße: Zoom wird auf 19 begrenzt
  await app.key('Escape');
  await jump(app, 403, 0, 18);
  const short = await drawRoad(app, [[400, 0], [406, 0]]);
  await jump(app, 0, 0, 14);
  await zoomBtn().click();
  await app.settled();
  const v2 = await view();
  const pts2 = await app.ev((c) => window.__streetlab.store.road(c).points, short);
  expect(contains(v2, pts2), 'kurze Straße im Bild').toBe(true);
  expect(v2.zoom, 'maxZoom 19').toBeCloseTo(19, 1e-6);
  await healthy(app);
});

// ---------------------------------------------------------------- Richtung drehen

test('Richtung drehen: Streifen gespiegelt, dir umgekehrt, lineRight verschoben; zweimal = Ausgang', async ({ page, app }) => {
  const cid = await drawRoad(app);
  // asymmetrischer Querschnitt mit gesetzten Linien
  await ui(app, `${P} [data-action=preset]`);
  await ui(app, `${D} [data-preset="6"]`);
  await openStrip(app, 0);
  await choose(app, fieldSel(page, DETAILS, 'Markierung rechts'), 'solid');
  await openStrip(app, 2);
  await choose(app, fieldSel(page, DETAILS, 'Markierung rechts'), 'wide');
  await openStrip(app, 2);
  const before = await prof(app, cid);
  expect(spec(before).map((x) => x[0]), 'Einbahnstraße mit Gegenrichtungsradeln').toEqual(['sidewalk', 'parking', 'drive', 'bike', 'sidewalk']);
  const surf0 = await roadShapes(app, 'surfaces', cid);
  const yOf = (list, id) => list.find((s) => s.properties.stripId === id)?.c[1];
  expect(yOf(surf0, before[0].id), 'erster Streifen links (Norden)').toBeGreaterThan(0);

  await oneStep(app, () => ui(app, `${P} [data-action=reverse]`), 'Richtung drehen');
  const after = await prof(app, cid);
  expect(after, 'gespiegelt wie reverseProfile').toEqual(reversed(before));
  expect(after.map((s) => s.id), 'Reihenfolge umgekehrt').toEqual(before.map((s) => s.id).reverse());
  expect(after.map((s) => s.dir), 'Richtungen umgekehrt').toEqual(before.map((s) => -s.dir).reverse());
  expect(after.map((s) => s.lineRight), 'Linien wandern zum neuen rechten Nachbarn').toEqual(['auto', 'wide', 'auto', 'solid', 'auto']);
  // Karte: der erste Streifen liegt jetzt rechts (Süden)
  const surf1 = await roadShapes(app, 'surfaces', cid);
  expect(yOf(surf1, before[0].id), 'erster Streifen jetzt rechts').toBeLessThan(0);
  // Inspektor zeigt die neue Reihenfolge
  const names = await page.locator(`${P} ul.strips > li .name`).allTextContents();
  expect(names, 'Streifenliste').toEqual(['Gehweg', 'Radweg', 'Fahrstreifen', 'Parken', 'Gehweg']);

  await oneStep(app, () => ui(app, `${P} [data-action=reverse]`), 'Richtung drehen 2');
  expect(await prof(app, cid), 'zweimal = Ausgangsstand').toEqual(before);
  expect(sig(await roadShapes(app, 'surfaces', cid)), 'Karte wie vorher').toBe(sig(surf0));
  await undo(app);
  expect(await prof(app, cid), 'Rückgängig: wieder gedreht').toEqual(after);
  await healthy(app);
});

test('Richtung drehen bei mehreren Abschnitten: nur das Profil des gewählten Abschnitts', async ({ page, app }) => {
  const cid = await drawRoad(app);
  await ui(app, `${P} [data-action=preset]`);
  await ui(app, `${D} [data-preset="6"]`);
  // Abschnitt per Teilen anlegen
  await ui(app, `${P} [data-action=split]`);
  await app.click(0, 0);
  await app.settled();
  expect((await corridor(app, cid)).cross.length, 'zwei Abschnitte').toBe(2);
  expect(await page.locator(`${P} [data-action=sections] button.on`).textContent(), 'Abschnitt 2 gewählt').toBe('2');
  const sec1 = await prof(app, cid, 0);
  const sec2 = await prof(app, cid, 1);
  await oneStep(app, () => ui(app, `${P} [data-action=reverse]`), 'Richtung drehen');
  // festgehalten: der Titel verspricht „Alle Fahrtrichtungen“, gedreht wird nur der gewählte Abschnitt
  expect(await prof(app, cid, 0), 'Abschnitt 1 unverändert').toEqual(sec1);
  expect(await prof(app, cid, 1), 'Abschnitt 2 gespiegelt').toEqual(reversed(sec2));
  app.record('Richtung drehen bei 2 Abschnitten', 'nur gewählter Abschnitt');
  // die Abschnitte passen nicht mehr zusammen: Verziehung an der Grenze
  const t = await transition(app, cid);
  expect(t && { A: t.A, B: t.B }, 'Verziehung zwischen den Abschnitten').toEqual({ A: sec1.map((s) => s.id), B: sec2.map((s) => s.id).reverse() });
  expect(t.surfaces, 'Verziehung in der Karte').toBeGreaterThan(0);
  // Abschnitt 1 wählen und drehen: jetzt passt es wieder
  await ui(app, `${P} [data-action=sections] button[data-value="0"]`);
  await oneStep(app, () => ui(app, `${P} [data-action=reverse]`), 'Richtung drehen Abschnitt 1');
  expect(await prof(app, cid, 0), 'Abschnitt 1 gespiegelt').toEqual(reversed(sec1));
  expect(await prof(app, cid, 1), 'Abschnitt 2 bleibt').toEqual(reversed(sec2));
  await healthy(app);
});

// ---------------------------------------------------------------- Vorlagen

test('Vorlage anwenden: alle 25 Vorlagen exakt, nur der gewählte Abschnitt, Verziehung an der Grenze', { timeout: 180000 }, async ({ page, app }) => {
  const PRESETS = await presets(app);
  expect(PRESETS.length, 'Anzahl Vorlagen').toBe(25);
  const cid = await drawRoad(app);
  await ui(app, `${P} [data-action=preset]`);
  expect(await page.locator(`${D} .picker-title > span:last-child`).textContent(), 'Titel ein Abschnitt').toBe('Vorlage für Straße 1');
  await app.key('Escape');
  await app.ev((c) => window.__streetlab.editor.select(c), cid);
  await app.settled();
  await ui(app, `${P} [data-action=split]`);
  await app.click(0, 0);
  await app.settled();
  const first = await prof(app, cid, 0);
  for (let i = 0; i < PRESETS.length; i++) {
    await ui(app, `${P} [data-action=preset]`);
    expect(await page.locator(`${D} .picker-title > span:last-child`).textContent(), `Titel (${i})`).toBe('Vorlage für Straße 1, Abschnitt 2');
    await oneStep(app, () => ui(app, `${D} [data-preset="${i}"]`), `Vorlage ${i}`);
    expect(await page.locator(`${D} [data-dialog=presets]`).count(), `Galerie geschlossen (${i})`).toBe(0);
    const p = await prof(app, cid, 1);
    expect(spec(p), `Vorlage ${i} ${PRESETS[i].name}`).toEqual(presetSpec(PRESETS[i], DEFAULT_W));
    expect(p.every((s) => s.lineRight === 'auto'), `Linien automatisch (${i})`).toBe(true);
    expect(new Set(p.map((s) => s.id)).size, `eigene IDs (${i})`).toBe(p.length);
    expect(await prof(app, cid, 0), `Abschnitt 1 unverändert (${i})`).toEqual(first);
    const t = await transition(app, cid);
    // gleicher Querschnitt (nur neue IDs): keine Verziehung
    const noId = (q) => JSON.stringify(q.map(({ id, ...s }) => s));
    if (noId(p) === noId(first)) {
      expect(t, `gleicher Querschnitt: keine Verziehung (${i})`).toBe(null);
    } else {
      expect(t && { A: t.A, B: t.B }, `Verziehung an der Grenze (${i})`).toEqual({ A: first.map((s) => s.id), B: p.map((s) => s.id) });
      expect(t.surfaces, `Verziehung in der Karte (${i})`).toBeGreaterThan(0);
      app.record(`Verziehung ${i}`, +t.length.toFixed(2));
    }
    // Inspektor zeigt den neuen Querschnitt
    expect(await page.locator(`${P} .xs-hit .cell`).count(), `Zellen (${i})`).toBe(p.length);
    if (i % 6 === 5) await healthy(app, `Vorlage ${i}`);
  }
  await healthy(app);
});

test('Vorlagen-Galerie: Tabs, Suche, Schließen, aktuelle Vorlage, Meta und Symbole', async ({ page, app }) => {
  const PRESETS = await presets(app);
  await drawRoad(app);
  await ui(app, `${P} [data-action=preset]`);
  const G = `${D} [data-dialog=presets]`;
  const cards = () => page.locator(`${G} .picker-grid button.preset`);
  const tab = (name) => page.locator(`${G} .picker-tabs button`, { hasText: new RegExp(`^${name}$`) });
  expect(await page.locator(`${G} .picker-tabs button`).allTextContents(), 'Tabs').toEqual(Object.keys(CATEGORY_COUNT));
  expect(await tab('Alle').getAttribute('aria-selected'), 'Inspektor: ohne aktuelle Vorlage auf Alle').toBe('true');
  // Inspektor-Galerie markiert keine Vorlage als aktuell (festgehalten)
  expect(await page.locator(`${G} button.preset.on`).count(), 'Inspektor: keine .on').toBe(0);
  for (const [cat, n] of Object.entries(CATEGORY_COUNT)) {
    await tab(cat).click();
    expect(await tab(cat).getAttribute('aria-selected'), `${cat} gewählt`).toBe('true');
    expect(await tab(cat).getAttribute('class'), `${cat} hervorgehoben`).toBe('on');
    expect(await cards().count(), `Anzahl ${cat}`).toBe(n);
    const shown = (await cards().evaluateAll((bs) => bs.map((b) => +b.dataset.preset)));
    const want = PRESETS.map((p, i) => [p, i]).filter(([p]) => cat === 'Alle' || p.category === cat).map(([, i]) => i);
    expect(shown, `Vorlagen ${cat}`).toEqual(want);
  }
  // Suche ohne Umlaute; schaltet auf Alle
  await tab('ÖPNV').click();
  const search = page.locator(`${G} input.picker-search`);
  await search.fill('baume');
  expect(await tab('Alle').getAttribute('aria-selected'), 'Suche schaltet auf Alle').toBe('true');
  const names = () => page.locator(`${G} .preset-name`).allTextContents();
  // „baume“ trifft nur „Bäumen“, nicht „Baumreihen“ (Teilwortsuche)
  expect(await names(), 'Suche baume').toEqual(['Promenade mit Bäumen']);
  await search.fill('baum');
  expect(await names(), 'Suche baum').toEqual(['Wohnstraße mit Baumreihen', 'Boulevard mit Baumreihen', 'Promenade mit Bäumen']);
  await search.fill('ÖPNV');
  expect(await cards().count(), 'Suche nach Kategorie').toBe(4);
  await search.fill('xyz');
  expect(await cards().count(), 'keine Treffer').toBe(0);
  expect(await page.locator(`${G} .picker-empty`).textContent(), 'Hinweis').toBe('Keine Vorlage passt zur Suche.');
  await search.fill('');
  expect(await cards().count(), 'Suche leer: alle').toBe(25);
  // Meta und Verkehrsarten
  const card = (i) => page.locator(`${G} button.preset[data-preset="${i}"]`);
  expect(await card(0).locator('.preset-meta > span:first-child').textContent(), 'Meta Vorlage 0').toBe('6 Streifen · 15,00 m');
  expect(await card(0).locator('.preset-modes > span').evaluateAll((s) => s.map((x) => x.title)), 'Symbole Vorlage 0').toEqual(['Kfz', 'Fuß']);
  expect(await card(17).locator('.preset-meta > span:first-child').textContent(), 'Meta Vorlage 17').toBe('10 Streifen · 24,90 m');
  expect(await card(17).locator('.preset-modes > span').evaluateAll((s) => s.map((x) => x.title)), 'Symbole Vorlage 17').toEqual(['Kfz', 'Stadtbahn', 'Rad', 'Fuß', 'Grün']);
  expect(await card(4).locator('.preset-modes > span').evaluateAll((s) => s.map((x) => x.title)), 'Symbole Vorlage 4').toEqual(['Kfz', 'Bus', 'Fuß']);
  expect(await card(20).locator('.preset-meta > span:first-child').textContent(), 'Meta Fußweg').toBe('1 Streifen · 3,00 m');
  expect(await card(0).locator('.thumb svg').count(), 'Vorschaubild').toBe(1);
  // Kreuz schließt ohne Änderung
  const n = await undoLen(app);
  await ui(app, `${G} .dock-close`);
  expect(await page.locator(G).count(), 'Kreuz schließt').toBe(0);
  // Esc schließt
  await ui(app, `${P} [data-action=preset]`);
  await app.key('Escape');
  expect(await page.locator(G).count(), 'Esc schließt').toBe(0);
  expect(await undoLen(app), 'Schließen ändert nichts').toBe(n);
  // Galerie für neue Straßen: aktuelle Vorlage markiert, Kategorie vorgewählt
  await app.tool('draw');
  await ui(app, '[data-action=draw-preset]');
  expect(await page.locator(`${G} button.preset.on`).evaluateAll((b) => b.map((x) => +x.dataset.preset)), 'aktuelle Vorlage .on').toEqual([0]);
  expect(await tab('Wohnen').getAttribute('aria-selected'), 'Kategorie der aktuellen Vorlage').toBe('true');
  expect(await page.locator(`${G} button.preset[data-preset="16"]`).count(), 'ÖPNV-Vorlage im Tab Wohnen verborgen').toBe(0);
  await tab('ÖPNV').click();
  await ui(app, `${G} button.preset[data-preset="16"]`);
  expect(await page.locator(G).count(), 'Wahl schließt die Galerie').toBe(0);
  expect(await page.locator('[data-action=draw-preset]').textContent(), 'Knopf zeigt die Vorlage').toContain('Stadtbahn in Mittellage');
  await ui(app, '[data-action=draw-preset]');
  expect(await page.locator(`${G} button.preset.on`).evaluateAll((b) => b.map((x) => +x.dataset.preset)), 'neue aktuelle Vorlage').toEqual([16]);
  expect(await tab('ÖPNV').getAttribute('aria-selected'), 'Kategorie ÖPNV').toBe('true');
  await app.key('Escape');
  await healthy(app);
});

// ---------------------------------------------------------------- Querschnittsbild und Streifenliste

test('Querschnittsbild: Zellen in Profilreihenfolge, Breiten, Auswahl und Hervorhebung in der Karte', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  const cells = page.locator(`${P} .xs-hit .cell`);
  expect(await cells.evaluateAll((cs) => cs.map((c) => c.dataset.strip)), 'Reihenfolge').toEqual(p.map((s) => s.id));
  expect(await cells.evaluateAll((cs) => cs.map((c) => +c.style.flexGrow)), 'flex = Breite').toEqual(p.map((s) => s.width));
  expect(await cells.evaluateAll((cs) => cs.map((c) => c.getAttribute('aria-label'))), 'Beschriftung').toEqual([
    'Gehweg · 2,50 m',
    'Parken · 2,00 m',
    'Fahrstreifen · 3,00 m',
    'Fahrstreifen · 3,00 m',
    'Parken · 2,00 m',
    'Gehweg · 2,50 m',
  ]);
  expect(await page.locator(`${P} .profile-scale`).textContent(), 'Summe').toBe('links15,00 mrechts');
  expect(await page.locator(`${P} .xs-widths span`).allTextContents(), 'Breiten unter dem Bild').toEqual(['2,5', '2', '3', '3', '2', '2,5']);
  expect(await cells.evaluateAll((cs) => cs.map((c) => c.querySelectorAll('.cell-dir').length)), 'Richtungspfeile nur bei gerichteten').toEqual([0, 0, 1, 1, 0, 0]);
  // Zellen liegen in Bildbreite nebeneinander, Breite proportional
  const boxes = await cells.evaluateAll((cs) => cs.map((c) => c.getBoundingClientRect().width));
  const total = boxes.reduce((a, b) => a + b, 0);
  boxes.forEach((w, i) => expect(w / total, `Anteil Zelle ${i}`).toBeCloseTo(p[i].width / 15, 0.01));
  expect((await highlight(app)).filters, 'nichts hervorgehoben').toEqual([highlightFilter(null)]);
  // Klick wählt
  await cells.nth(2).click();
  await app.settled();
  expect(await selStrip(app), 'gewählt').toBe(p[2].id);
  expect(await cells.evaluateAll((cs) => cs.map((c) => c.getAttribute('aria-pressed'))), 'aria-pressed').toEqual(['false', 'false', 'true', 'false', 'false', 'false']);
  expect(await page.locator(`${P} .xs-widths span.on`).count(), 'Breite hervorgehoben').toBe(1);
  expect(await page.locator(`${P} ul.strips > li.open`).count(), 'Details offen').toBe(1);
  expect(await page.locator(`${P} ul.strips > li:nth-child(3)`).getAttribute('class'), 'richtiger Streifen offen').toBe('open');
  const hl = await highlight(app);
  expect(hl.filters, 'Kartenfilter').toEqual([highlightFilter(p[2].id)]);
  expect(hl.ids, 'Karte zeichnet den Umriss').toEqual([p[2].id]);
  // anderer Streifen
  await cells.nth(5).click();
  await app.settled();
  expect(await selStrip(app), 'umgewählt').toBe(p[5].id);
  expect((await highlight(app)).ids, 'Karte folgt').toEqual([p[5].id]);
  // erneuter Klick hebt auf
  await cells.nth(5).click();
  await app.settled();
  expect(await selStrip(app), 'aufgehoben').toBe(null);
  expect(await cells.evaluateAll((cs) => cs.filter((c) => c.getAttribute('aria-pressed') === 'true').length), 'kein aria-pressed').toBe(0);
  expect(await page.locator(`${P} ul.strips > li.open`).count(), 'Details zu').toBe(0);
  const hl2 = await highlight(app);
  expect(hl2.filters, 'Filter zurück').toEqual([highlightFilter(null)]);
  expect(hl2.ids, 'kein Umriss').toEqual([]);
  expect(await undoLen(app), 'Auswahl ist kein Undo-Schritt').toBe(1);
  await healthy(app);
});

test('Streifenliste: Kopf klappt Details auf und zu, synchron mit Bild und Karte', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  const heads = page.locator(`${P} ul.strips > li > button.strip-head`);
  expect(await heads.count(), 'Einträge').toBe(6);
  expect(await page.locator(`${P} ul.strips > li .name`).allTextContents(), 'Namen').toEqual(['Gehweg', 'Parken', 'Fahrstreifen', 'Fahrstreifen', 'Parken', 'Gehweg']);
  expect(await page.locator(`${P} ul.strips > li .muted`).allTextContents(), 'Breiten').toEqual(['2,50 m', '2,00 m', '3,00 m', '3,00 m', '2,00 m', '2,50 m']);
  for (const i of [0, 3, 4]) {
    await openStrip(app, i);
    expect(await selStrip(app), `Streifen ${i} gewählt`).toBe(p[i].id);
    expect(await page.locator(`${P} ul.strips > li.open`).count(), `ein offener (${i})`).toBe(1);
    expect(await page.locator(`${P} ul.strips > li:nth-child(${i + 1}) .strip-details`).count(), `Details unter ${i}`).toBe(1);
    expect(await page.locator(`${P} .xs-hit .cell[aria-pressed=true]`).getAttribute('data-strip'), `Bild (${i})`).toBe(p[i].id);
    expect((await highlight(app)).ids, `Karte (${i})`).toEqual([p[i].id]);
  }
  await openStrip(app, 4);
  expect(await selStrip(app), 'zugeklappt').toBe(null);
  expect(await page.locator(`${P} .strip-details`).count(), 'keine Details').toBe(0);
  expect(await page.locator(`${P} .xs-hit .cell[aria-pressed=true]`).count(), 'Bild ohne Auswahl').toBe(0);
  expect((await highlight(app)).ids, 'Karte ohne Auswahl').toEqual([]);
  // Klick in der Karte wählt denselben Streifen in der Liste
  const b = bands(p);
  await app.click(-30, mid(b[1]));
  await app.settled();
  expect(await selStrip(app), 'Kartenklick wählt').toBe(p[1].id);
  expect(await page.locator(`${P} ul.strips > li:nth-child(2)`).getAttribute('class'), 'Liste folgt der Karte').toBe('open');
  expect(await page.locator(`${P} .xs-hit .cell[aria-pressed=true]`).getAttribute('data-strip'), 'Bild folgt der Karte').toBe(p[1].id);
  await healthy(app);
});

// ---------------------------------------------------------------- Streifen-Details

const LABEL = { drive: 'Fahrstreifen', bus: 'Busstreifen', tram: 'Stadtbahn/Metro', bike: 'Radweg', parking: 'Parken', median: 'Mittelinsel', sidewalk: 'Gehweg', green: 'Grünstreifen' };

test('Typ: alle 8 Typen mit Standardbreite, Fahrtrichtung und passenden Feldern', async ({ page, app }) => {
  const cid = await drawRoad(app);
  await openStrip(app, 2);
  const typeSel = `${DETAILS} select[data-action=strip-type]`;
  expect(await options(page.locator(typeSel)), 'Typen in der Auswahl').toEqual(TYPES.map(([t]) => [t, LABEL[t]]));
  const id = (await prof(app, cid))[2].id;
  for (const t of ['bus', 'tram', 'bike', 'parking', 'median', 'sidewalk', 'green', 'drive']) {
    await oneStep(app, () => choose(app, typeSel, t), `Typ ${t}`);
    const s = (await prof(app, cid))[2];
    expect([s.id, s.type, s.width], `Typ ${t}: Standardbreite`).toEqual([id, t, DEFAULT_W[t]]);
    expect(await selStrip(app), `${t}: bleibt gewählt`).toBe(id);
    expect(await page.locator(typeSel).inputValue(), `${t}: Auswahl`).toBe(t);
    expect(+(await page.locator(`${DETAILS} [data-action=strip-width] input`).inputValue()), `${t}: Breitenfeld`).toBe(DEFAULT_W[t]);
    expect(await page.locator(`${P} ul.strips > li:nth-child(3) .name`).textContent(), `${t}: Listenname`).toBe(LABEL[t]);
    expect(await page.locator(`${DETAILS} [data-action=strip-dir]`).count(), `${t}: Fahrtrichtung`).toBe(DIRECTIONAL.has(t) ? 1 : 0);
    expect(await fieldCount(page, DETAILS, 'Pfeile'), `${t}: Pfeile`).toBe(t === 'drive' || t === 'bus' ? 1 : 0);
    expect(await page.locator(`${DETAILS} [data-action=park-angle]`).count(), `${t}: Aufstellung`).toBe(t === 'parking' ? 1 : 0);
    expect(await page.locator(`${DETAILS} [data-action=strip-text]`).count(), `${t}: Schrift`).toBe(['drive', 'bus', 'bike'].includes(t) ? 1 : 0);
    expect(await fieldCount(page, DETAILS, 'Bepflanzung'), `${t}: Bepflanzung`).toBe(t === 'median' || t === 'green' ? 1 : 0);
    expect(await fieldCount(page, DETAILS, 'Markierung rechts'), `${t}: Markierung rechts`).toBe(1);
    expect(await page.locator(`${P} .xs-hit .cell:nth-child(3) .cell-dir`).count(), `${t}: Pfeil im Bild`).toBe(DIRECTIONAL.has(t) ? 1 : 0);
    if (t === 'bus') expect(await page.locator(`${DETAILS} [data-action=strip-text]`).getAttribute('placeholder'), 'Bus: Platzhalter').toBe('BUS');
    // Karte: Fläche mit neuem Typ
    const surf = (await roadShapes(app, 'surfaces', cid)).filter((f) => f.properties.stripId === id);
    expect(surf.length > 0 && surf.every((f) => f.properties.type === t), `${t}: Fläche in der Karte`).toBe(true);
  }
  await undo(app);
  expect((await prof(app, cid))[2].type, 'Rückgängig: wieder Grünstreifen').toBe('green');
  await healthy(app);
});

test('Breite: −/+ in 0,25-Schritten, Eingaben werden gerundet und begrenzt', async ({ page, app }) => {
  const cid = await drawRoad(app);
  await openStrip(app, 2);
  const W = `${DETAILS} [data-action=strip-width]`;
  const width = async () => (await prof(app, cid))[2].width;
  const areaOf = async () => {
    const id = (await prof(app, cid))[2].id;
    return (await roadShapes(app, 'surfaces', cid)).filter((f) => f.properties.stripId === id).reduce((a, f) => a + area(f.pts), 0);
  };
  const a0 = await areaOf();
  expect(await width(), 'Ausgang').toBe(3);
  await oneStep(app, () => ui(app, `${W} button[title=kleiner]`), '−');
  expect(await width(), '−').toBe(2.75);
  await oneStep(app, () => ui(app, `${W} button[title=größer]`), '+');
  await oneStep(app, () => ui(app, `${W} button[title=größer]`), '+ +');
  expect(await width(), '+ +').toBe(3.25);
  expect((await areaOf()) / a0, 'Fläche in der Karte wächst mit').toBeCloseTo(3.25 / 3, 0.02);
  expect(await page.locator(`${P} .profile-scale`).textContent(), 'Summe folgt').toBe('links15,25 mrechts');
  const typeIn = async (text) => {
    const inp = page.locator(`${W} input`);
    await inp.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type(text);
    await page.keyboard.press('Tab');
    await app.settled();
  };
  for (const [text, want] of [
    ['3,7', 3.75],
    ['0', 0.25],
    ['99', 30],
    ['2.4', 2.5],
  ]) {
    const before = await width();
    const n = await undoLen(app);
    await typeIn(text);
    expect(await width(), `Eingabe „${text}“`).toBe(want);
    expect(await undoLen(app), `„${text}“: ein Schritt`).toBe(n + (want === before ? 0 : 1));
    expect(+(await page.locator(`${W} input`).inputValue()), `„${text}“: Feld zeigt den Wert`).toBe(want);
  }
  const n = await undoLen(app);
  await typeIn('abc');
  expect(await width(), 'Eingabe „abc“: unverändert').toBe(2.5);
  expect(await undoLen(app), '„abc“: kein Schritt').toBe(n);
  // Grenzen der Knöpfe
  await typeIn('0,5');
  await ui(app, `${W} button[title=kleiner]`);
  expect(await width(), 'bis 0,25').toBe(0.25);
  expect(await page.locator(`${W} input`).getAttribute('min'), 'min').toBe('0.25');
  expect(await page.locator(`${W} input`).getAttribute('max'), 'max').toBe('30');
  await ui(app, `${W} button[title=kleiner]`);
  expect(await width(), 'nicht unter 0,25').toBe(0.25);
  await typeIn('30');
  await ui(app, `${W} button[title=größer]`);
  expect(await width(), 'nicht über 30').toBe(30);
  await healthy(app);
});

test('Breite am Anschlag: −/+ ohne Wirkung legen keinen leeren Undo-Schritt an', async ({ page, app }) => {
  const cid = await drawRoad(app);
  await openStrip(app, 2);
  const W = `${DETAILS} [data-action=strip-width]`;
  const width = async () => (await prof(app, cid))[2].width;
  await page.locator(`${W} input`).click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('0,25');
  await page.keyboard.press('Tab');
  await app.settled();
  expect(await width(), 'Ausgang 0,25').toBe(0.25);
  const n = await undoLen(app);
  await ui(app, `${W} button[title=kleiner]`);
  const steps = (await undoLen(app)) - n;
  expect(await width(), 'bleibt 0,25').toBe(0.25);
  // Fehler: der Klick ändert nichts, Strg+Z danach auch nicht
  expect(steps, '− bei 0,25: kein leerer Undo-Schritt').toBe(0);
});

test('Fahrtrichtung Vorwärts/Rückwärts ändert dir und die Pfeile in der Karte', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  const b = bands(p);
  const arrows = async (k) => inBand(await roadShapes(app, 'markings', cid), b[k]);
  const a2 = await arrows(2);
  const a3 = await arrows(3);
  expect(a2.length, 'Pfeile im Streifen 3').toBeGreaterThan(0);
  expect(a3.length, 'Pfeile im Streifen 4').toBeGreaterThan(0);
  expect(sig(a3, mid(b[3])), 'Gegenrichtung: andere Pfeile').not.toBe(sig(a2, mid(b[2])));
  await openStrip(app, 3);
  const dirSel = `${DETAILS} [data-action=strip-dir]`;
  expect(await page.locator(`${dirSel} button`).allTextContents(), 'Knöpfe').toEqual(['Vorwärts', 'Rückwärts']);
  expect(await page.locator(`${dirSel} button.on`).getAttribute('data-value'), 'Vorwärts aktiv').toBe('1');
  await oneStep(app, () => ui(app, `${dirSel} button[data-value="-1"]`), 'Rückwärts');
  expect((await prof(app, cid))[3].dir, 'dir').toBe(-1);
  expect(await page.locator(`${dirSel} button.on`).getAttribute('data-value'), 'Rückwärts aktiv').toBe('-1');
  // gleiche Pfeile wie der Nachbar in Gegenrichtung (um eine Streifenbreite versetzt)
  expect(sig(await arrows(3), mid(b[3])), 'Pfeile gedreht').toBe(sig(a2, mid(b[2])));
  await oneStep(app, () => ui(app, `${dirSel} button[data-value="1"]`), 'Vorwärts');
  expect((await prof(app, cid))[3].dir, 'dir zurück').toBe(1);
  expect(sig(await arrows(3), mid(b[3])), 'Pfeile wie vorher').toBe(sig(a3, mid(b[3])));
  // erneuter Klick auf die aktive Richtung ändert nichts
  const n = await undoLen(app);
  await ui(app, `${dirSel} button[data-value="1"]`);
  expect(await undoLen(app), 'aktive Richtung: kein Schritt').toBe(n);
  await healthy(app);
});

test('Pfeile bei Fahr- und Busstreifen: Automatisch und 7 Arten, Markierung folgt', async ({ page, app }) => {
  // Kreuzung mit vier Armen: alle Abbiegerichtungen möglich
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[0, -60], [0, 60]]);
  const west = (await app.corridors()).find((r) => r.points.some(([x]) => x < -59) && r.points.some(([x, y]) => Math.abs(x) < 0.5 && Math.abs(y) < 0.5));
  expect(west, 'westlicher Arm').toBeTruthy();
  await app.ev((id) => window.__streetlab.editor.select(id), west.id);
  await app.settled();
  await openStrip(app, 3);
  const turnSel = () => fieldSel(page, DETAILS, 'Pfeile');
  expect(await options(turnSel()), 'Optionen').toEqual([
    ['', 'Automatisch'],
    ['straight', 'Geradeaus'],
    ['left', 'Links'],
    ['right', 'Rechts'],
    ['left-straight', 'Links und geradeaus'],
    ['right-straight', 'Rechts und geradeaus'],
    ['left-right', 'Links und rechts'],
    ['all', 'Alle Richtungen'],
  ]);
  const arrowsIn = async (band) =>
    inBand(
      shapes((await mapFeatures(app, 'markings')).filter((f) => f.properties?.kind === 'arrow')).filter((s) => s.c[0] < -1 && s.c[0] > -60),
      band,
      0,
    );
  let b = bands(await prof(app, west.id));
  expect((await arrowsIn(b[3])).length, 'Automatisch bei einer Spur: keine Pfeile').toBe(0);
  const seen = new Map();
  for (const t of TURNS) {
    await oneStep(app, () => choose(app, turnSel(), t), `Pfeil ${t}`);
    expect((await prof(app, west.id))[3].turn, `turn ${t}`).toBe(t);
    const a = await arrowsIn(b[3]);
    expect(a.length, `${t}: Pfeile in der Karte`).toBeGreaterThan(0);
    const s = sig(a);
    expect(seen.has(s) ? seen.get(s) : null, `${t}: eigene Pfeilform`).toBe(null);
    seen.set(s, t);
    app.record(`Pfeile ${t}`, a.length);
  }
  await oneStep(app, () => choose(app, turnSel(), ''), 'Automatisch');
  expect((await prof(app, west.id))[3].turn, 'Automatisch: turn entfernt').toBe(undefined);
  expect((await arrowsIn(b[3])).length, 'Automatisch: wieder keine Pfeile').toBe(0);
  // Busstreifen hat dieselbe Auswahl
  await oneStep(app, () => choose(app, `${DETAILS} select[data-action=strip-type]`, 'bus'), 'Busstreifen');
  expect(await options(turnSel()), 'Bus: Optionen').toHaveLength(8);
  b = bands(await prof(app, west.id));
  await oneStep(app, () => choose(app, turnSel(), 'left'), 'Bus links');
  expect((await prof(app, west.id))[3].turn, 'Bus: turn').toBe('left');
  expect((await arrowsIn(b[3])).length, 'Bus: Pfeile in der Karte').toBeGreaterThan(0);
  await healthy(app);
});

test('Parken: Längs, Schräg, Senkrecht setzen Breite und Winkel', async ({ page, app }) => {
  const cid = await drawRoad(app);
  await openStrip(app, 1);
  const seg = `${DETAILS} [data-action=park-angle]`;
  expect(await page.locator(`${seg} button`).allTextContents(), 'Knöpfe').toEqual(['Längs', 'Schräg', 'Senkrecht']);
  expect(await page.locator(`${seg} button.on`).textContent(), 'Längs aktiv').toBe('Längs');
  const decor0 = sig(await roadShapes(app, 'decor', cid));
  const sigs = new Set([decor0]);
  for (const [v, w, angle] of [
    ['45', 4.6, 45],
    ['90', 5.0, 90],
    ['0', 2.0, undefined],
  ]) {
    await oneStep(app, () => ui(app, `${seg} button[data-value="${v}"]`), `Winkel ${v}`);
    const s = (await prof(app, cid))[1];
    expect(s.width, `Winkel ${v}: Breite`).toBe(w);
    expect(s.parkAngle, `Winkel ${v}: parkAngle`).toBe(angle);
    expect(await page.locator(`${seg} button.on`).getAttribute('data-value'), `${v} aktiv`).toBe(v);
    expect(await page.locator(`${P} ul.strips > li:nth-child(2) .muted`).textContent(), `${v}: Breite in der Liste`).toBe(`${w.toFixed(2).replace('.', ',')} m`);
    const d = sig(await roadShapes(app, 'decor', cid));
    if (v !== '0') {
      expect(sigs.has(d), `${v}: Parkstände in der Karte ändern sich`).toBe(false);
      sigs.add(d);
    } else expect(d, 'Längs: Karte wie am Anfang').toBe(decor0);
  }
  await healthy(app);
});

test('Schrift: Großbuchstaben, leer entfernt, höchstens 8 Zeichen, erst bei change', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  const b = bands(p);
  const marks = async () => inBand(await roadShapes(app, 'markings', cid), b[2]).length;
  const m0 = await marks();
  await openStrip(app, 2);
  const inp = () => page.locator(`${DETAILS} [data-action=strip-text]`);
  expect(await inp().getAttribute('placeholder'), 'Platzhalter').toBe('z. B. 30, TAXI');
  expect(await inp().getAttribute('maxlength'), 'maxlength').toBe('8');
  const n = await undoLen(app);
  await inp().click();
  await page.keyboard.type('bus ');
  await app.settled();
  expect((await prof(app, cid))[2].text, 'beim Tippen noch nicht übernommen').toBe(undefined);
  expect(await undoLen(app), 'beim Tippen kein Schritt').toBe(n);
  await page.keyboard.press('Tab');
  await app.settled();
  expect((await prof(app, cid))[2].text, 'übernommen bei change').toBe('BUS');
  expect(await undoLen(app), 'ein Schritt').toBe(n + 1);
  expect(await inp().inputValue(), 'Feld zeigt BUS').toBe('BUS');
  const m1 = await marks();
  expect(m1, 'Schrift in der Karte').toBeGreaterThan(m0);
  // höchstens 8 Zeichen
  await inp().click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('abcdefghij');
  expect(await inp().inputValue(), 'Feld begrenzt').toBe('abcdefgh');
  await page.keyboard.press('Tab');
  await app.settled();
  expect((await prof(app, cid))[2].text, '8 Zeichen').toBe('ABCDEFGH');
  // leer → entfernt
  await inp().click();
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('   ');
  await page.keyboard.press('Tab');
  await app.settled();
  expect((await prof(app, cid))[2].text, 'leer: entfernt').toBe(undefined);
  expect(await marks(), 'Karte ohne Schrift').toBe(m0);
  expect(await undoLen(app), 'drei Schritte').toBe(n + 3);
  // Enter übernimmt ebenfalls
  await inp().click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type(' 30');
  await page.keyboard.press('Enter');
  await app.settled();
  expect((await prof(app, cid))[2].text, 'Enter übernimmt').toBe('30');
  await undo(app);
  expect((await prof(app, cid))[2].text, 'Rückgängig').toBe(undefined);
  await healthy(app);
});

test('Bepflanzung: Grünstreifen Standard Bäume, Mittelinsel mit Pflaster und 5 Arten', async ({ page, app }) => {
  const cid = await drawRoad(app);
  await openStrip(app, 0);
  await oneStep(app, () => choose(app, `${DETAILS} select[data-action=strip-type]`, 'green'), 'Grünstreifen');
  const plant = () => fieldSel(page, DETAILS, 'Bepflanzung');
  expect(await options(plant()), 'Grünstreifen: 5 Arten').toEqual([
    ['trees', 'Bäume'],
    ['mixed', 'Bäume + Büsche'],
    ['bushes', 'Büsche'],
    ['flowers', 'Blumen'],
    ['lawn', 'Rasen'],
  ]);
  expect(await plant().inputValue(), 'Standard Bäume').toBe('trees');
  expect((await prof(app, cid))[0].planting, 'ohne Eintrag').toBe(undefined);
  const decorIn = async () => inBand(await roadShapes(app, 'decor', cid), bands(await prof(app, cid))[0], 0);
  const trees0 = sig(await decorIn());
  expect((await decorIn()).length, 'Bäume in der Karte').toBeGreaterThan(0);
  const seen = new Map([[trees0, 'trees (Standard)']]);
  for (const v of ['mixed', 'bushes', 'flowers', 'lawn', 'trees']) {
    await oneStep(app, () => choose(app, plant(), v), `Bepflanzung ${v}`);
    expect((await prof(app, cid))[0].planting, v).toBe(v);
    const d = await decorIn();
    if (v === 'lawn') expect(d.length, 'Rasen: nichts darauf').toBe(0);
    else if (v === 'trees') expect(sig(d), 'Bäume wie Standard').toBe(trees0);
    else {
      expect(d.length, `${v}: Bepflanzung in der Karte`).toBeGreaterThan(0);
      expect(seen.get(sig(d)) ?? null, `${v}: eigenes Bild`).toBe(null);
      seen.set(sig(d), v);
    }
  }
  // Mittelinsel: zusätzlich „Keine (Pflaster)“
  await oneStep(app, () => choose(app, `${DETAILS} select[data-action=strip-type]`, 'median'), 'Mittelinsel');
  expect(await options(plant()), 'Mittelinsel: Pflaster + 5').toEqual([
    ['', 'Keine (Pflaster)'],
    ['trees', 'Bäume'],
    ['mixed', 'Bäume + Büsche'],
    ['bushes', 'Büsche'],
    ['flowers', 'Blumen'],
    ['lawn', 'Rasen'],
  ]);
  // Bepflanzung bleibt beim Typwechsel erhalten
  expect(await plant().inputValue(), 'übernommen').toBe('trees');
  await oneStep(app, () => choose(app, plant(), ''), 'Pflaster');
  expect((await prof(app, cid))[0].planting, 'Pflaster: ohne Bepflanzung').toBe(undefined);
  expect((await decorIn()).length, 'Pflaster: nichts darauf').toBe(0);
  for (const v of PLANTINGS) {
    await oneStep(app, () => choose(app, plant(), v), `Insel ${v}`);
    expect((await prof(app, cid))[0].planting, `Insel ${v}`).toBe(v);
    expect((await decorIn()).length > 0, `Insel ${v}: Karte`).toBe(v !== 'lawn');
  }
  await healthy(app);
});

test('Markierung rechts: 5 Linienarten ändern die Markierung, nicht beim letzten Streifen', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  const edge = bands(p)[2][0];
  const lineNear = async () => (await roadShapes(app, 'markings', cid)).filter((s) => Math.abs(s.c[1] - edge) < 0.3);
  await openStrip(app, 5);
  expect(await fieldCount(page, DETAILS, 'Markierung rechts'), 'letzter Streifen: ohne').toBe(0);
  await openStrip(app, 0);
  expect(await fieldCount(page, DETAILS, 'Markierung rechts'), 'erster Streifen: mit').toBe(1);
  await openStrip(app, 2);
  const sel = () => fieldSel(page, DETAILS, 'Markierung rechts');
  expect(await options(sel()), 'Optionen').toEqual(LINES.map((v) => [v, { auto: 'Automatisch', none: 'keine Linie', dashed: 'Leitlinie (gestrichelt)', solid: 'durchgezogen', wide: 'Breitstrich' }[v]]));
  expect(await sel().inputValue(), 'Automatisch').toBe('auto');
  const auto = sig(await lineNear());
  const res = {};
  for (const v of ['none', 'dashed', 'solid', 'wide', 'auto']) {
    await oneStep(app, () => choose(app, sel(), v), `Linie ${v}`);
    expect((await prof(app, cid))[2].lineRight, v).toBe(v);
    const l = await lineNear();
    res[v] = { n: l.length, area: l.reduce((a, s) => a + area(s.pts), 0), sig: sig(l) };
  }
  expect(res.none.n, 'keine Linie').toBe(0);
  expect(res.dashed.n, 'gestrichelt: viele Striche').toBeGreaterThan(res.solid.n);
  expect(res.wide.area, 'Breitstrich breiter als durchgezogen').toBeGreaterThan(res.solid.area * 1.3);
  expect(res.solid.area, 'durchgezogen mehr Fläche als gestrichelt').toBeGreaterThan(res.dashed.area);
  expect(new Set(['none', 'dashed', 'solid', 'wide'].map((v) => res[v].sig)).size, 'vier verschiedene Bilder').toBe(4);
  expect(res.auto.sig, 'Automatisch wie vorher').toBe(auto);
  app.record('Automatisch entspricht', ['dashed', 'solid', 'wide', 'none'].find((v) => res[v].sig === auto) ?? 'eigene');
  await healthy(app);
});

test('Verschieben links/rechts tauscht die Reihenfolge, am Rand gesperrt', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  const ids = p.map((s) => s.id);
  const btn = (t) => `${DETAILS} button[title="Nach ${t} verschieben"]`;
  const disabled = async () => [await page.locator(btn('links')).isDisabled(), await page.locator(btn('rechts')).isDisabled()];
  await openStrip(app, 0);
  expect(await disabled(), 'erster: links gesperrt').toEqual([true, false]);
  await openStrip(app, 5);
  expect(await disabled(), 'letzter: rechts gesperrt').toEqual([false, true]);
  await openStrip(app, 2);
  await oneStep(app, () => ui(app, btn('links')), 'links');
  expect((await prof(app, cid)).map((s) => s.id), 'nach links').toEqual([ids[0], ids[2], ids[1], ids[3], ids[4], ids[5]]);
  expect(await selStrip(app), 'bleibt gewählt').toBe(ids[2]);
  expect(await page.locator(`${P} ul.strips > li:nth-child(2)`).getAttribute('class'), 'Details wandern mit').toBe('open');
  await oneStep(app, () => ui(app, btn('links')), 'links 2');
  expect((await prof(app, cid)).map((s) => s.id), 'ganz links').toEqual([ids[2], ids[0], ids[1], ids[3], ids[4], ids[5]]);
  expect(await disabled(), 'jetzt am Rand').toEqual([true, false]);
  await oneStep(app, () => ui(app, btn('rechts')), 'rechts');
  await oneStep(app, () => ui(app, btn('rechts')), 'rechts 2');
  await oneStep(app, () => ui(app, btn('rechts')), 'rechts 3');
  const now = [ids[0], ids[1], ids[3], ids[2], ids[4], ids[5]];
  expect((await prof(app, cid)).map((s) => s.id), 'drei nach rechts').toEqual(now);
  expect(await page.locator(`${P} .xs-hit .cell`).evaluateAll((cs) => cs.map((c) => c.dataset.strip)), 'Bild folgt').toEqual(now);
  // Karte: Streifen liegt jetzt rechts (südlich) seines alten rechten Nachbarn
  const surf = await roadShapes(app, 'surfaces', cid);
  const y = (id) => surf.find((f) => f.properties.stripId === id).c[1];
  expect(y(ids[2]), 'Karte: Streifen 3 jetzt rechts von 4').toBeLessThan(y(ids[3]));
  for (let i = 0; i < 5; i++) await undo(app);
  expect((await prof(app, cid)).map((s) => s.id), 'Rückgängig: Ausgang').toEqual(ids);
  await healthy(app);
});

test('Einfügen links/rechts: Kopie mit gleichem Typ, Breite und Richtung, neue ID, gewählt', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  await openStrip(app, 3);
  await oneStep(app, () => ui(app, `${DETAILS} .actions button[title="Neuen Streifen links einfügen"]`), 'Links');
  let q = await prof(app, cid);
  expect(q.length, 'ein Streifen mehr').toBe(7);
  const nl = q[3];
  expect([nl.type, nl.width, nl.dir, nl.lineRight], 'Kopie links').toEqual(['drive', 3, 1, 'auto']);
  expect(p.some((s) => s.id === nl.id), 'neue ID').toBe(false);
  expect(q[4].id, 'Original rückt nach rechts').toBe(p[3].id);
  expect(await selStrip(app), 'neuer Streifen gewählt').toBe(nl.id);
  expect(await page.locator(`${P} ul.strips > li:nth-child(4)`).getAttribute('class'), 'Details beim neuen').toBe('open');
  await oneStep(app, () => ui(app, `${DETAILS} .actions button[title="Neuen Streifen rechts einfügen"]`), 'Rechts');
  q = await prof(app, cid);
  const nr = q[4];
  expect(q.length, 'zwei mehr').toBe(8);
  expect([nr.type, nr.width, nr.dir], 'Kopie rechts').toEqual(['drive', 3, 1]);
  expect(new Set(q.map((s) => s.id)).size, 'alle IDs verschieden').toBe(8);
  expect(await selStrip(app), 'rechts eingefügter gewählt').toBe(nr.id);
  // Kopie eines geänderten Streifens übernimmt Breite und Richtung
  await openStrip(app, 2);
  await ui(app, `${DETAILS} [data-action=strip-width] button[title=größer]`);
  await ui(app, `${DETAILS} [data-action=strip-dir] button[data-value="1"]`);
  await ui(app, `${DETAILS} .actions button[title="Neuen Streifen links einfügen"]`);
  q = await prof(app, cid);
  expect([q[2].type, q[2].width, q[2].dir], 'Kopie des geänderten Streifens').toEqual(['drive', 3.25, 1]);
  expect(await page.locator(`${P} .profile-scale`).textContent(), 'Summe').toBe('links24,50 mrechts');
  const ids = new Set((await roadShapes(app, 'surfaces', cid)).map((f) => f.properties.stripId).filter(Boolean));
  expect(q.every((s) => ids.has(s.id)), 'alle Streifen in der Karte').toBe(true);
  await healthy(app);
});

test('Entfernen: gesperrt bei nur einem Streifen, danach keine Auswahl', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  await openStrip(app, 2);
  await oneStep(app, () => ui(app, `${DETAILS} [data-action=strip-delete]`), 'Entfernen');
  const q = await prof(app, cid);
  expect(q.map((s) => s.id), 'Streifen weg').toEqual(p.filter((_, i) => i !== 2).map((s) => s.id));
  expect(await selStrip(app), 'keine Auswahl').toBe(null);
  expect(await page.locator(`${P} ul.strips > li.open`).count(), 'keine Details').toBe(0);
  expect((await roadShapes(app, 'surfaces', cid)).some((f) => f.properties.stripId === p[2].id), 'aus der Karte weg').toBe(false);
  expect((await highlight(app)).filters, 'keine Hervorhebung').toEqual([highlightFilter(null)]);
  for (let k = 0; k < 4; k++) {
    await openStrip(app, 0);
    expect(await page.locator(`${DETAILS} [data-action=strip-delete]`).isDisabled(), `noch ${5 - k} Streifen: frei`).toBe(false);
    await ui(app, `${DETAILS} [data-action=strip-delete]`);
  }
  const last = await prof(app, cid);
  expect(last.map((s) => s.id), 'ein Streifen übrig').toEqual([p[5].id]);
  await openStrip(app, 0);
  expect(await page.locator(`${DETAILS} [data-action=strip-delete]`).isDisabled(), 'letzter Streifen: gesperrt').toBe(true);
  await healthy(app, 'ein Streifen');
  await undo(app);
  expect((await prof(app, cid)).length, 'Rückgängig: zwei').toBe(2);
});

test('Streifen hinzufügen: in der Mitte eingefügt und gewählt, Leer-Option tut nichts', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const add = `${P} select[data-action=add-strip]`;
  expect(await options(page.locator(add)), 'Optionen').toEqual([['', 'Streifen hinzufügen …'], ...TYPES.map(([t]) => [t, LABEL[t]])]);
  await oneStep(app, () => choose(app, add, 'bike'), 'Radweg');
  let q = await prof(app, cid);
  expect([q.length, q[3].type, q[3].width, q[3].dir, q[3].lineRight], 'Radweg in der Mitte').toEqual([7, 'bike', 2, 1, 'auto']);
  expect(await selStrip(app), 'gewählt').toBe(q[3].id);
  expect(await page.locator(`${P} ul.strips > li:nth-child(4)`).getAttribute('class'), 'Details offen').toBe('open');
  expect(await page.locator(add).inputValue(), 'Auswahl zurückgesetzt').toBe('');
  await oneStep(app, () => choose(app, add, 'tram'), 'Stadtbahn');
  q = await prof(app, cid);
  expect([q.length, q[3].type, q[3].width], 'Stadtbahn bei floor(7/2)').toEqual([8, 'tram', 3.2]);
  expect(await selStrip(app), 'Stadtbahn gewählt').toBe(q[3].id);
  // Leer-Option: kein Streifen, kein Schritt
  const n = await undoLen(app);
  await page.locator(add).evaluate((el) => {
    el.value = '';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await app.settled();
  expect(await undoLen(app), 'Leer-Option: kein Schritt').toBe(n);
  expect((await prof(app, cid)).length, 'Leer-Option: nichts eingefügt').toBe(8);
  await healthy(app);
});

test('Kurven glätten an/aus ändert die Fläche und wird gespeichert', async ({ page, app }) => {
  const cid = await drawRoad(app, [[-60, -20], [0, 25], [60, -20]]);
  const toggle = () => page.locator(`${P} label.toggle`, { hasText: 'Kurven glätten' });
  expect(await toggle().locator('input').isChecked(), 'an').toBe(true);
  expect((await corridor(app, cid)).smooth, 'smooth').toBe(true);
  const s0 = await roadShapes(app, 'surfaces', cid);
  const flip = async () => {
    await toggle().click();
    await app.settled();
  };
  await oneStep(app, flip, 'aus');
  expect((await corridor(app, cid)).smooth, 'smooth aus').toBe(false);
  expect(await toggle().locator('input').isChecked(), 'Schalter aus').toBe(false);
  const s1 = await roadShapes(app, 'surfaces', cid);
  expect(sig(s1), 'Fläche ändert sich').not.toBe(sig(s0));
  // geknickt: die Fahrbahn reicht am Knick weiter hinaus
  const top = (list) => Math.max(...list.flatMap((s) => s.pts.map((p) => p[1])));
  expect(top(s1), 'Knick reicht weiter hinaus').toBeGreaterThan(top(s0) + 0.5);
  await oneStep(app, flip, 'an');
  expect((await corridor(app, cid)).smooth, 'smooth an').toBe(true);
  expect(sig(await roadShapes(app, 'surfaces', cid)), 'Fläche wie vorher').toBe(sig(s0));
  await flip();
  await app.reload();
  expect((await corridor(app, cid)).smooth, 'nach Neuladen aus').toBe(false);
  await healthy(app);
});

test('Höchstgeschwindigkeit: Ohne Schild und 10 bis 100 km/h im Netz, Schilder in der Karte', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const sel = `${P} select[data-action=speed]`;
  expect(await options(page.locator(sel)), 'Optionen').toEqual([['', 'Ohne Schild'], ...SPEEDS.map((v) => [String(v), `${v} km/h`])]);
  const signShapes = async () => shapes((await mapFeatures(app, 'decor')).filter((f) => f.properties?.roadId === cid && f.properties?.kind === 'sign'));
  expect((await signShapes()).length, 'ohne Schild').toBe(0);
  let prev = null;
  for (const v of SPEEDS) {
    await oneStep(app, () => choose(app, sel, v), `${v} km/h`);
    expect((await corridor(app, cid)).speed, `${v} im Netz`).toBe(v);
    expect(await app.ev((c) => window.__streetlab.store.road(c).speed, cid), `${v} abgeleitet`).toBe(v);
    expect(await page.locator(sel).inputValue(), `${v} angezeigt`).toBe(String(v));
    const s = await signShapes();
    expect(s.length, `${v}: Schilder`).toBeGreaterThan(0);
    expect(sig(s) === prev, `${v}: anderes Schild als vorher`).toBe(false);
    prev = sig(s);
  }
  await oneStep(app, () => choose(app, sel, ''), 'Ohne Schild');
  expect((await corridor(app, cid)).speed, 'Ohne Schild: entfernt').toBe(undefined);
  expect((await signShapes()).length, 'keine Schilder').toBe(0);
  await choose(app, sel, '50');
  await app.reload();
  expect((await corridor(app, cid)).speed, 'nach Neuladen').toBe(50);
  await healthy(app);
});

// ---------------------------------------------------------------- Kartenfenster

/** Streifen in der Karte anklicken (Straße entlang der x-Achse) */
async function clickStrip(app, cid, i, x = -30) {
  const b = bands(await prof(app, cid));
  await app.click(x, mid(b[i]));
  await app.settled();
}

test('Kartenfenster: Klick auf einen Streifen öffnet kompakte Details ohne Markierung rechts', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  await app.key('Escape');
  expect(await page.locator(`${D} .me`).count(), 'vorher zu').toBe(0);
  await clickStrip(app, cid, 2);
  expect(await page.locator(`${D} .me`).count(), 'Kartenfenster offen').toBe(1);
  expect(await page.locator(`${D} .me-head .kicker`).textContent(), 'Straßenname').toBe('Straße 1');
  expect(await page.locator(`${D} .me-head > span:last-child`).textContent(), 'Streifen').toBe('Fahrstreifen · 3,00 m');
  expect(await selStrip(app), 'Inspektor wählt mit').toBe(p[2].id);
  expect(await page.locator(`${P} ul.strips > li:nth-child(3)`).getAttribute('class'), 'Inspektor zeigt Details').toBe('open');
  expect((await highlight(app)).ids, 'Karte hebt hervor').toEqual([p[2].id]);
  // kompakt: ohne Markierung rechts, sonst dieselben Felder
  const dockFields = await page.locator(`${D} .strip-details .field > label`).allTextContents();
  const panelFields = await page.locator(`${DETAILS} .field > label`).allTextContents();
  expect(dockFields, 'Felder im Kartenfenster').toEqual(['Breite', 'Fahrtrichtung', 'Pfeile', 'Schrift']);
  expect(panelFields, 'Felder im Inspektor').toEqual(['Breite', 'Fahrtrichtung', 'Pfeile', 'Schrift', 'Markierung rechts']);
  expect(await page.locator(`${D} .strip-details .actions button`).count(), 'Aktionen').toBe(5);
  // anderer Streifen per Karte
  await clickStrip(app, cid, 4);
  expect(await page.locator(`${D} .me-head > span:last-child`).textContent(), 'Parken').toBe('Parken · 2,00 m');
  expect(await page.locator(`${D} [data-action=park-angle]`).count(), 'Aufstellung').toBe(1);
  expect(await selStrip(app), 'Auswahl folgt').toBe(p[4].id);
  // Kreuz schließt, Auswahl bleibt
  await ui(app, `${D} .dock-close`);
  expect(await page.locator(`${D} .me`).count(), 'Kreuz schließt').toBe(0);
  expect(await selStrip(app), 'Auswahl bleibt nach Kreuz').toBe(p[4].id);
  // Esc schließt und hebt die Auswahl auf
  await clickStrip(app, cid, 0);
  expect(await page.locator(`${D} .me-head > span:last-child`).textContent(), 'Gehweg').toBe('Gehweg · 2,50 m');
  await app.key('Escape');
  expect(await page.locator(`${D} .me`).count(), 'Esc schließt').toBe(0);
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Esc hebt Auswahl auf').toBe(null);
  // Klick neben die Straße schließt
  await clickStrip(app, cid, 1);
  expect(await page.locator(`${D} .me`).count(), 'wieder offen').toBe(1);
  await app.click(-30, 40);
  await app.settled();
  expect(await page.locator(`${D} .me`).count(), 'Klick daneben schließt').toBe(0);
  expect(await undoLen(app), 'nur Ansehen: kein Schritt').toBe(1);
  await healthy(app);
});

test('Kartenfenster: Änderungen wie im Inspektor, je ein Undo-Schritt', async ({ page, app }) => {
  const cid = await drawRoad(app);
  const p = await prof(app, cid);
  await clickStrip(app, cid, 2);
  await oneStep(app, () => choose(app, `${D} select[data-action=strip-type]`, 'bus'), 'Typ');
  let s = (await prof(app, cid))[2];
  expect([s.id, s.type, s.width], 'Busstreifen').toEqual([p[2].id, 'bus', 3.5]);
  expect(await page.locator(`${D} .me-head > span:last-child`).textContent(), 'Kopf folgt').toBe('Busstreifen · 3,50 m');
  expect(await page.locator(`${P} ul.strips > li:nth-child(3) .name`).textContent(), 'Inspektor folgt').toBe('Busstreifen');
  await oneStep(app, () => ui(app, `${D} [data-action=strip-width] button[title=größer]`), 'Breite');
  expect((await prof(app, cid))[2].width, 'Breite').toBe(3.75);
  await oneStep(app, () => ui(app, `${D} [data-action=strip-dir] button[data-value="1"]`), 'Richtung');
  expect((await prof(app, cid))[2].dir, 'Richtung').toBe(1);
  await oneStep(app, () => choose(app, fieldSel(page, D, 'Pfeile'), 'right'), 'Pfeile');
  expect((await prof(app, cid))[2].turn, 'Pfeile').toBe('right');
  // Verschieben im Kartenfenster
  await oneStep(app, () => ui(app, `${D} button[title="Nach links verschieben"]`), 'Verschieben');
  expect((await prof(app, cid)).map((x) => x.id), 'verschoben').toEqual([p[0].id, p[2].id, p[1].id, p[3].id, p[4].id, p[5].id]);
  expect(await page.locator(`${D} .me`).count(), 'bleibt offen').toBe(1);
  // Einfügen: Kartenfenster und Auswahl folgen dem neuen Streifen
  await oneStep(app, () => ui(app, `${D} button[title="Neuen Streifen rechts einfügen"]`), 'Einfügen');
  const q = await prof(app, cid);
  expect([q[2].type, q[2].width, q[2].dir], 'Kopie').toEqual(['bus', 3.75, 1]);
  expect(await selStrip(app), 'neuer gewählt').toBe(q[2].id);
  expect((await highlight(app)).ids, 'Karte hebt neuen hervor').toEqual([q[2].id]);
  expect(await page.locator(`${D} .me-head > span:last-child`).textContent(), 'Kartenfenster beim neuen').toBe('Busstreifen · 3,75 m');
  // Parken im Kartenfenster
  await clickStrip(app, cid, 0);
  await oneStep(app, () => choose(app, `${D} select[data-action=strip-type]`, 'parking'), 'Parken');
  await oneStep(app, () => ui(app, `${D} [data-action=park-angle] button[data-value="90"]`), 'Senkrecht');
  s = (await prof(app, cid))[0];
  expect([s.type, s.width, s.parkAngle], 'senkrecht').toEqual(['parking', 5, 90]);
  // Entfernen schließt das Kartenfenster
  await oneStep(app, () => ui(app, `${D} [data-action=strip-delete]`), 'Entfernen');
  expect((await prof(app, cid)).length, 'entfernt').toBe(6);
  expect(await page.locator(`${D} .me`).count(), 'Entfernen schließt').toBe(0);
  await healthy(app);
  // alles rückgängig
  for (let i = 0; i < 9; i++) await undo(app);
  expect(await prof(app, cid), 'neun Schritte zurück: Ausgang').toEqual(p);
});

test('Kartenfenster: Tippen im Schrift-Feld wird durch Neuberechnung nicht unterbrochen', async ({ page, app }) => {
  const cid = await drawRoad(app);
  await clickStrip(app, cid, 3);
  const inp = page.locator(`${D} [data-action=strip-text]`);
  await inp.click();
  await inp.evaluate((el) => (el.dataset.e2e = 'mark'));
  await page.keyboard.type('TA');
  // Neuberechnung von außen (anderes Feld der Straße)
  await app.ev((c) => {
    const S = window.__streetlab;
    S.store.edit((net) => S.net.setCorridorProps(net, c, { speed: 30 }), { reason: 'structure' });
  }, cid);
  await app.settled();
  const st = await app.ev(() => ({ mark: document.activeElement?.dataset?.e2e ?? null, value: document.activeElement?.value ?? null, inDock: document.getElementById('dock').contains(document.activeElement) }));
  expect(st, 'Feld bleibt mit Fokus und Inhalt').toEqual({ mark: 'mark', value: 'TA', inDock: true });
  expect((await corridor(app, cid)).speed, 'Neuberechnung lief').toBe(30);
  await page.keyboard.type('xi');
  await page.keyboard.press('Enter');
  await app.settled();
  expect((await prof(app, cid))[3].text, 'übernommen').toBe('TAXI');
  // nach dem Verlassen zeigt das Kartenfenster den neuen Stand
  await app.ev(() => document.activeElement?.blur());
  await clickStrip(app, cid, 3);
  expect(await page.locator(`${D} [data-action=strip-text]`).inputValue(), 'neu geöffnet').toBe('TAXI');
  expect(await page.locator(`${P} ul.strips > li.open [data-action=strip-text]`).inputValue(), 'Inspektor zeigt TAXI').toBe('TAXI');
  await healthy(app);
});

// ---------------------------------------------------------------- Extremfälle, Undo, Speichern

test('Extremfälle: 1 Streifen, 20 Streifen, Gesamtbreite 60 m sauber dargestellt', { timeout: 150000 }, async ({ page, app }) => {
  const cid = await drawRoad(app);
  // 20 Streifen: 14× rechts einfügen (kopiert den Gehweg)
  await openStrip(app, 0);
  for (let i = 0; i < 14; i++) await ui(app, `${DETAILS} .actions button[title="Neuen Streifen rechts einfügen"]`);
  let p = await prof(app, cid);
  expect(p.length, '20 Streifen').toBe(20);
  expect(await page.locator(`${P} .xs-hit .cell`).count(), '20 Zellen').toBe(20);
  expect(await page.locator(`${P} .profile-scale`).textContent(), 'Summe 50 m').toBe('links50,00 mrechts');
  await healthy(app, '20 Streifen');
  const surf = await roadShapes(app, 'surfaces', cid);
  expect(p.every((s) => surf.some((f) => f.properties.stripId === s.id)), 'alle 20 in der Karte').toBe(true);
  // 60 m
  const setWidth = async (i, text) => {
    if (!(await page.locator(`${P} ul.strips > li:nth-child(${i + 1})`).getAttribute('class'))?.includes('open')) await openStrip(app, i);
    await page.locator(`${DETAILS} [data-action=strip-width] input`).click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type(text);
    await page.keyboard.press('Tab');
    await app.settled();
  };
  await setWidth(0, '12');
  await setWidth(1, '3');
  p = await prof(app, cid);
  expect(p.reduce((a, s) => a + s.width, 0), 'Gesamtbreite').toBe(60);
  expect(await page.locator(`${P} .profile-scale`).textContent(), 'Summe 60 m').toBe('links60,00 mrechts');
  await healthy(app, '60 m');
  // Fläche in der Karte so breit wie der Querschnitt
  const ys = (await roadShapes(app, 'surfaces', cid)).flatMap((s) => s.pts.map((q) => q[1]));
  expect(Math.max(...ys) - Math.min(...ys), 'Breite in der Karte').toBeCloseTo(60, 0.3);
  // 1 Streifen: Vorlage Fußweg
  await ui(app, `${P} [data-action=preset]`);
  await ui(app, `${D} [data-preset="20"]`);
  p = await prof(app, cid);
  expect(spec(p), 'ein Streifen').toEqual([['sidewalk', 3, 1, null]]);
  await openStrip(app, 0);
  expect(await page.locator(`${DETAILS} [data-action=strip-delete]`).isDisabled(), 'Entfernen gesperrt').toBe(true);
  expect(await page.locator(`${DETAILS} button[title="Nach links verschieben"]`).isDisabled(), 'links gesperrt').toBe(true);
  expect(await page.locator(`${DETAILS} button[title="Nach rechts verschieben"]`).isDisabled(), 'rechts gesperrt').toBe(true);
  expect(await fieldCount(page, DETAILS, 'Markierung rechts'), 'ohne Markierung rechts').toBe(0);
  await healthy(app, '1 Streifen');
  // ein einzelner, 30 m breiter Fahrstreifen
  await choose(app, `${DETAILS} select[data-action=strip-type]`, 'drive');
  await setWidth(0, '30');
  expect(spec(await prof(app, cid)), '30-m-Fahrstreifen').toEqual([['drive', 30, 1, null]]);
  await healthy(app, '30-m-Fahrstreifen');
});

test('Jede Änderung ein Undo-Schritt, Rückgängig/Wiederholen exakt, Neuladen behält alles', { timeout: 180000 }, async ({ page, app }) => {
  const cid = await drawRoad(app);
  const start = (await app.project()).net;
  const steps = [];
  const step = async (note, fn) => {
    await oneStep(app, fn, note);
    steps.push(note);
  };
  const name = page.locator(`${P} .inspector-head input.title-input`);
  await step('Name', async () => {
    await name.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Neckarallee');
    await app.settled();
  });
  await step('Vorlage', async () => {
    await ui(app, `${P} [data-action=preset]`);
    await ui(app, `${D} [data-preset="3"]`);
  });
  await openStrip(app, 2);
  await step('Pfeile', () => choose(app, fieldSel(page, DETAILS, 'Pfeile'), 'left-straight'));
  await step('Richtung', () => ui(app, `${DETAILS} [data-action=strip-dir] button[data-value="1"]`));
  await step('Breite', () => ui(app, `${DETAILS} [data-action=strip-width] button[title=größer]`));
  await step('Schrift', async () => {
    await page.locator(`${DETAILS} [data-action=strip-text]`).click();
    await page.keyboard.type('taxi');
    await page.keyboard.press('Tab');
    await app.settled();
  });
  await step('Markierung', () => choose(app, fieldSel(page, DETAILS, 'Markierung rechts'), 'solid'));
  await openStrip(app, 1);
  await step('Bepflanzung Grün', () => choose(app, fieldSel(page, DETAILS, 'Bepflanzung'), 'flowers'));
  await openStrip(app, 3);
  await step('Bepflanzung Insel', () => choose(app, fieldSel(page, DETAILS, 'Bepflanzung'), 'bushes'));
  await openStrip(app, 0);
  await step('Typ', () => choose(app, `${DETAILS} select[data-action=strip-type]`, 'parking'));
  await step('Parkwinkel', () => ui(app, `${DETAILS} [data-action=park-angle] button[data-value="45"]`));
  await step('Verschieben', () => ui(app, `${DETAILS} button[title="Nach rechts verschieben"]`));
  await step('Einfügen', () => ui(app, `${DETAILS} .actions button[title="Neuen Streifen links einfügen"]`));
  await step('Entfernen', () => ui(app, `${DETAILS} [data-action=strip-delete]`));
  await step('Hinzufügen', () => choose(app, `${P} select[data-action=add-strip]`, 'bike'));
  await step('Glätten', async () => {
    await page.locator(`${P} label.toggle`, { hasText: 'Kurven glätten' }).click();
    await app.settled();
  });
  await step('Geschwindigkeit', () => choose(app, `${P} select[data-action=speed]`, '40'));
  await step('Richtung drehen', () => ui(app, `${P} [data-action=reverse]`));
  const done = await app.project();
  const c = done.net.corridors[cid];
  expect([c.name, c.smooth, c.speed], 'Straße').toEqual(['Neckarallee', false, 40]);
  const prof1 = c.cross[0].profile;
  expect(prof1.map((s) => s.type), 'Querschnitt').toEqual(['sidewalk', 'green', 'drive', 'median', 'bike', 'drive', 'parking', 'green']);
  const taxi = prof1.find((s) => s.text === 'TAXI');
  expect(taxi && [taxi.type, taxi.turn, taxi.width, taxi.dir], 'Fahrstreifen mit Schrift (gedreht)').toEqual(['drive', 'left-straight', 3.5, -1]);
  expect(prof1.some((s) => s.type === 'parking' && s.parkAngle === 45 && s.width === 4.6), 'Schrägparken').toBe(true);
  expect(prof1.some((s) => s.planting === 'flowers') && prof1.some((s) => s.type === 'median' && s.planting === 'bushes'), 'Bepflanzung').toBe(true);
  expect(prof1.some((s) => s.lineRight === 'solid'), 'Markierung').toBe(true);
  app.record('Schritte', steps);
  await healthy(app, 'nach allen Änderungen');
  // alles zurück
  for (let i = 0; i < steps.length; i++) await undo(app);
  expect((await app.project()).net, `${steps.length}× Rückgängig: Ausgang`).toEqual(start);
  expect(await app.ev(() => window.__streetlab.store.canUndo), 'nur das Zeichnen bleibt').toBe(true);
  for (let i = 0; i < steps.length; i++) await redo(app);
  expect((await app.project()).net, `${steps.length}× Wiederholen: Endstand`).toEqual(done.net);
  // Neuladen behält alles
  const before = await app.project();
  await app.reload();
  expect(await app.project(), 'Stand nach Neuladen').toEqual(before);
  expect(await app.saveState()).toBe('saved');
  await app.ev((c) => window.__streetlab.editor.select(c), cid);
  await app.settled();
  expect(await name.inputValue(), 'Name im Inspektor').toBe('Neckarallee');
  expect(await page.locator(`${P} select[data-action=speed]`).inputValue(), 'Geschwindigkeit im Inspektor').toBe('40');
  expect(await page.locator(`${P} label.toggle`, { hasText: 'Kurven glätten' }).locator('input').isChecked(), 'Glätten aus').toBe(false);
  const i = before.net.corridors[cid].cross[0].profile.findIndex((s) => s.text === 'TAXI');
  await openStrip(app, i);
  expect(await page.locator(`${DETAILS} [data-action=strip-text]`).inputValue(), 'Schrift im Inspektor').toBe('TAXI');
  expect(await fieldSel(page, DETAILS, 'Pfeile').inputValue(), 'Pfeile im Inspektor').toBe('left-straight');
  await healthy(app, 'nach Neuladen');
});
