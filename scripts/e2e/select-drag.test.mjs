// Auswählen und Ziehen: Punkte, Knoten, Stützpunkte, ganze Straße, Breiten-Griffe.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, ll, test, xy } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));

// ---------------------------------------------------------------- Szenen (feste IDs)

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
/** Wohnstraße, 15 m: Kanten links +7,5 · +5 · +3 · 0 · −3 · −5 · −7,5 */
const wohn = (p) => [S(`${p}gl`, 'sidewalk', 2.5), S(`${p}pl`, 'parking', 2), S(`${p}fl`, 'drive', 3, -1), S(`${p}fr`, 'drive', 3, 1), S(`${p}pr`, 'parking', 2), S(`${p}gr`, 'sidewalk', 2.5)];
/** Hauptstraße, 15,5 m: Kanten +7,75 · +5,25 · +3,25 · 0 · −3,25 · −5,25 · −7,75 */
const haupt = (p) => [S(`${p}gl`, 'sidewalk', 2.5), S(`${p}bl`, 'bike', 2, -1), S(`${p}fl`, 'drive', 3.25, -1), S(`${p}fr`, 'drive', 3.25, 1), S(`${p}br`, 'bike', 2, 1), S(`${p}gr`, 'sidewalk', 2.5)];
const road = (id, name, pts, profile, extra = {}) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile: profile ?? wohn(id), smooth: false, ...extra });
const scene = (roads, extra = {}) => ({ version: 1, name: 'E2E', basemap: 'none', view: { center: ll(0, 0), zoom: 17.6 }, roads, ...extra });

/** gerade Straße mit Stützpunkt bei x = −10 (Breiten-Griffe bei x = 0) */
const achse = (extra) => road('A', 'Achse', [[-50, 0], [-10, 0], [50, 0]], null, extra);
/** Kreuzung bei (0, 0): vier Arme */
const kreuz = () => [road('H1', 'West', [[-50, 0], [0, 0]]), road('H2', 'Ost', [[0, 0], [50, 0]]), road('V1', 'Süd', [[0, -40], [0, 0]]), road('V2', 'Nord', [[0, 0], [0, 40]])];

// ---------------------------------------------------------------- Hilfen

/** Meter → ganze Seitenpixel (deterministisch) */
const P = async (app, x, y) => {
  const p = await app.px(x, y);
  return { x: Math.round(p.x), y: Math.round(p.y) };
};
/** Seitenpixel → Meter */
const M = (app, p) => app.ev((q) => {
  const S = window.__streetlab;
  const r = document.getElementById('map').getBoundingClientRect();
  return S.map.unproject([q.x - r.left, q.y - r.top]).toArray();
}, p).then(xy);

/** Zug in Seitenpixeln, optional mit Tasten (Alt) */
async function dragPx(app, a, b, { steps = 12, mods = [], button = 'left', settle = true, via = [] } = {}) {
  const { page } = app;
  await page.mouse.move(a.x, a.y, { steps: 4 });
  for (const m of mods) await page.keyboard.down(m);
  await page.mouse.down({ button });
  for (const v of via) await page.mouse.move(v.x, v.y, { steps });
  await page.mouse.move(b.x, b.y, { steps });
  await page.mouse.up({ button });
  for (const m of mods) await page.keyboard.up(m);
  if (settle) await app.settled();
}
/** Zug in Metern */
const dragM = async (app, a, b, o) => dragPx(app, await P(app, ...a), await P(app, ...b), o);

const sel = (app) =>
  app.ev(() => {
    const e = window.__streetlab.editor;
    return { id: e.selectedId, strip: e.selectedStrip, sec: e.selectedSection, node: e.selectedNode, mode: e.mode };
  });
const depth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const rawNet = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));

/** Netz in Metern: Knoten mit Lage und Armzahl, Straßenzüge mit Enden und Stützpunkten */
async function netM(app) {
  const n = await rawNet(app);
  const arms = (id) => Object.values(n.corridors).reduce((k, c) => k + (c.a === id) + (c.b === id), 0);
  const nodes = Object.fromEntries(Object.values(n.nodes).map((x) => [x.id, { pos: xy(x.pos), arms: arms(x.id) }]));
  const corridors = Object.fromEntries(
    Object.values(n.corridors).map((c) => [c.id, { a: c.a, b: c.b, A: nodes[c.a].pos, B: nodes[c.b].pos, shape: c.shape.map(xy), cross: c.cross.map((e) => e.profile.map((s) => s.width)), structures: c.structures }]),
  );
  return { raw: n, nodes, corridors, nodeCount: Object.keys(nodes).length, corridorCount: Object.keys(corridors).length };
}

const near = (p, q, tol) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
const fmt = (p) => `(${p[0].toFixed(2)}, ${p[1].toFixed(2)})`;

/** gezeichnete Features einer Ebene (doppelte aus Kachelrändern entfernt) */
async function rendered(app, layer) {
  const fs = await app.ev((l) => window.__streetlab.map.queryRenderedFeatures({ layers: [l] }).map((f) => ({ c: f.geometry.coordinates, props: f.properties })), layer);
  const seen = new Set();
  return fs
    .filter((f) => {
      const k = JSON.stringify(f);
      return seen.has(k) ? false : (seen.add(k), true);
    })
    .map((f) => ({ ...f.props, m: f.c.length === 2 && typeof f.c[0] === 'number' ? xy(f.c) : null }));
}
/** Features an einer Bildschirmstelle */
const featuresAt = (app, p, layers) =>
  app.ev(([q, ls]) => {
    const S = window.__streetlab;
    const r = document.getElementById('map').getBoundingClientRect();
    return S.map.queryRenderedFeatures([q.x - r.left, q.y - r.top], { layers: ls.filter((l) => S.map.getLayer(l)) }).map((f) => ({ layer: f.layer.id, ...f.properties }));
  }, [p, layers]);
const cursor = (app) => app.ev(() => window.__streetlab.map.getCanvas().style.cursor);
const SURFACES = ['surfaces-t', 'surfaces-b1', 'surfaces-b2', ...Array.from({ length: 40 }, (_, i) => `surfaces-${i}`), 'surfaces-active'];

/** Meter je Pixel an der Kartenmitte */
const mpp = (app) => app.ev(() => {
  const m = window.__streetlab.map;
  return (40075016.686 * Math.cos((m.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** m.getZoom());
});

/** linke Außenkante wie model.leftEdge (Fahrbahn = Fahr-, Bus-, Bahn- plus anliegende Rad-/Parkstreifen) */
const CARRIAGEWAY = new Set(['drive', 'bus', 'tram', 'bike', 'parking']);
function leftEdge(profile) {
  const total = profile.reduce((s, x) => s + x.width, 0);
  const core = profile.map((s, i) => (['drive', 'bus', 'tram'].includes(s.type) ? i : -1)).filter((i) => i >= 0);
  if (!core.length) return total / 2;
  let first = core[0], last = core[core.length - 1];
  while (first > 0 && CARRIAGEWAY.has(profile[first - 1].type)) first--;
  while (last < profile.length - 1 && CARRIAGEWAY.has(profile[last + 1].type)) last++;
  let before = 0, block = 0;
  profile.forEach((s, i) => (i < first ? (before += s.width) : i <= last ? (block += s.width) : 0));
  return before + block / 2;
}
const edgeOffset = (profile, k) => leftEdge(profile) - profile.slice(0, k + 1).reduce((s, x) => s + x.width, 0);

/** Überschrift des Inspektors (letzter Teil, ohne Zurück-Knopf) */
const kicker = (page) => page.locator('#panel .inspector-head .kicker').evaluate((el) => el.lastChild.textContent);

/**
 * Einrasten auf einen Knoten legt während des Zugs zwei Knoten übereinander; der Store meldet das
 * in der Entwicklung als Invarianten-Fehler. Eigener Test unten — in den übrigen Zügen erlaubt.
 */
const OVERLAP = /Netz-Invarianten verletzt: \[Knoten \S+ und \S+ liegen übereinander\]$/;

/** Karte setzen (app.jump liefert das Kartenobjekt zurück: langsam, teils abgebrochen) */
const jump = async (app, x, y, zoom) => {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
};

/** Einträge der Straßenliste im Projekt-Inspektor */
const roadList = (page) => page.locator('#panel section.group').first().locator('ul.list > li');

/** Straße per Klick auf ihre Fläche wählen */
async function pick(app, x, y) {
  await app.click(x, y);
  await app.settled();
}

/** gleiche Projektstände bis auf Rundung (1e-9) */
function sameDoc(a, b, tol = 1e-9) {
  const walk = (x, y, path) => {
    if (typeof x === 'number' && typeof y === 'number') return Math.abs(x - y) <= tol ? null : `${path}: ${x} ≠ ${y}`;
    if (Array.isArray(x) || (x && typeof x === 'object')) {
      if (!y || typeof y !== 'object') return `${path}: Typ`;
      const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
      for (const k of keys) {
        const r = walk(x[k], y[k], `${path}.${k}`);
        if (r) return r;
      }
      return null;
    }
    return x === y ? null : `${path}: ${JSON.stringify(x)} ≠ ${JSON.stringify(y)}`;
  };
  return walk(a, b, '');
}

// ---------------------------------------------------------------- Klicks

test('Klick auf Straßenfläche wählt Straße, Abschnitt und Streifen', { project: scene([road('A', 'Achse', [[-50, 0], [0, 0], [50, 0]], wohn('a'), { sections: [{ index: 1, profile: haupt('h') }] })]) }, async ({ app, page, expect }) => {
  // Abschnitt 2, Fahrstreifen rechts (−3,25 … 0)
  await pick(app, 25, -1.6);
  let s = await sel(app);
  expect(s.id, 'Straße').toBe('A');
  expect(s.sec, 'Abschnitt 2').toBe(1);
  expect(s.strip, 'Streifen an der Klickstelle').toBe('hfr');
  expect(await kicker(page), 'Inspektor: Straße').toBe('Straße');
  expect(await page.locator('#panel .title-input').inputValue(), 'Inspektor: Name').toBe('Achse');
  expect(await page.locator('#panel [data-action=sections] button.on').getAttribute('data-value'), 'Inspektor: Abschnitt 2 aktiv').toBe('1');
  expect(await page.locator('#panel ul.strips li.open').count(), 'genau ein Streifen aufgeklappt').toBe(1);
  expect(await page.locator('#panel ul.strips li.open .name').textContent(), 'aufgeklappt: Fahrstreifen').toBe('Fahrstreifen');
  expect(await page.locator('#panel ul.strips li.open .strip-details').count(), 'Details sichtbar').toBe(1);
  expect(await page.locator('#dock .dock-card .me .me-head').textContent(), 'Kartenfenster').toMatch(/Achse\s*Fahrstreifen · 3,25 m/);
  expect(await app.ev(() => JSON.stringify(window.__streetlab.map.getFilter('strip-select-active') ?? window.__streetlab.map.getFilter('strip-select-0'))), 'Hervorhebung des Streifens').toContain('hfr');

  // Abschnitt 1, Gehweg links (+5 … +7,5)
  await pick(app, -25, 6.2);
  s = await sel(app);
  expect([s.id, s.sec, s.strip], 'Abschnitt 1, Gehweg links').toEqual(['A', 0, 'agl']);
  expect(await page.locator('#panel [data-action=sections] button.on').getAttribute('data-value'), 'Inspektor: Abschnitt 1').toBe('0');
  expect(await page.locator('#panel ul.strips li.open .name').textContent()).toBe('Gehweg');
  expect(await page.locator('#dock .dock-card .me .me-head').textContent()).toMatch(/Gehweg · 2,50 m/);
  // Parkstreifen rechts (−3 … −5)
  await pick(app, -30, -4);
  expect((await sel(app)).strip, 'Parken rechts').toBe('apr');
  expect(await page.locator('#dock .dock-card .me .me-head').textContent()).toMatch(/Parken · 2,00 m/);
  app.record('auswahl', await sel(app));
  await app.expectHealthy();
});

test('Klick auf Kreuzungsfläche wählt den Knoten', { project: scene(kreuz()) }, async ({ app, page, expect }) => {
  const center = (await app.nodes()).find((n) => n.arms === 4);
  expect(!!center, 'Kreuzung mit vier Armen').toBeTruthy();
  await pick(app, 2, 2);
  const s = await sel(app);
  expect(s.node, 'Knoten gewählt').toBe(center.id);
  expect(s.id, 'keine Straße gewählt').toBe(null);
  expect(await kicker(page), 'Inspektor').toBe('Knotenpunkt');
  expect(await page.locator('#dock .dock-card .me .me-head .kicker').textContent(), 'Kartenfenster Knoten').toBe('Knotenpunkt');
  // Griff nur am Knoten, keine Breiten-Griffe
  const v = await rendered(app, 'edit-vertices');
  expect(v.length, 'ein Griff').toBe(1);
  expect(v[0].index, 'Knotengriff').toBe(-1);
  expect(near(v[0].m, [0, 0], 0.05), `Griff auf dem Knoten ${fmt(v[0].m)}`).toBeTruthy();
  expect((await rendered(app, 'width-handles')).length, 'keine Breiten-Griffe').toBe(0);
  await app.expectHealthy();
});

test('Klick ins Leere hebt die Auswahl auf und schließt das Kartenfenster', { project: scene([achse()]) }, async ({ app, page, expect }) => {
  await pick(app, -30, 1);
  expect((await sel(app)).id).toBe('A');
  expect(await page.locator('#dock .dock-card').count(), 'Kartenfenster offen').toBe(1);
  await pick(app, -30, 40);
  const s = await sel(app);
  expect([s.id, s.node, s.strip], 'Auswahl leer').toEqual([null, null, null]);
  expect(await page.locator('#dock .dock-card').count(), 'Kartenfenster zu').toBe(0);
  expect(await kicker(page), 'Inspektor: Projekt').toBe('Projekt');
  expect(await page.locator('#panel section.group h3').first().textContent()).toBe('Straßen · 1');
  for (const l of ['edit-vertices', 'edit-midpoints', 'width-handles']) expect((await rendered(app, l)).length, `${l} leer`).toBe(0);
  // auch aus einer Knotenauswahl heraus
  await app.setProject(scene(kreuz()));
  await pick(app, 2, 2);
  expect((await sel(app)).node).toBeTruthy();
  await pick(app, 30, 30);
  expect((await sel(app)).node, 'Knotenauswahl aufgehoben').toBe(null);
  expect(await page.locator('#dock .dock-card').count()).toBe(0);
});

/** Brücke über „unten“: Platte ±8,1 m, Schatten 1,6 m nach Osten versetzt */
const bridgeScene = (pts, from, to) => scene([road('U', 'unten', [[-60, 0], [60, 0]], haupt('u')), road('B', 'bruecke', pts, wohn('b'), { structures: [{ kind: 'bridge', layer: 1, from, to }] })]);

test('Klick auf Brückenschatten oder Tunnelöffnung geht zur Straße darunter durch', {
  project: bridgeScene([[0, -60], [0, -30], [0, -10], [0, 10], [0, 30], [0, 60]], 1, 4),
}, async ({ app, expect }) => {
  // Platte wählt die Brücke
  await pick(app, 3, -2);
  expect((await sel(app)).id, 'Klick auf die Platte').toBe('B');
  await app.key('Escape');
  // nah heran: Schatten östlich neben der Platte (Plattenrand 8,1 m)
  await jump(app, 9, -2, 20);
  const p = await P(app, 9.1, -2.5);
  const under = await featuresAt(app, p, ['bshadow-b1', ...SURFACES]);
  expect(under.some((f) => f.layer === 'bshadow-b1' && f.kind === 'shadow'), `Schatten liegt an der Klickstelle: ${JSON.stringify(under.map((f) => f.layer + ':' + (f.kind ?? f.type)))}`).toBeTruthy();
  expect(under.some((f) => f.roadId === 'B'), 'Platte liegt nicht an der Klickstelle').toBeFalsy();
  await app.click(9.1, -2.5);
  await app.settled();
  const s = await sel(app);
  expect(s.id, 'Klick in den Schatten wählt die Straße darunter').toBe('U');
  expect(s.strip, 'Streifen der Straße darunter').toBe('ufr');

  // Tunnel: dunkle Öffnung (pass) über der Tunnelfahrbahn
  await app.setProject(scene([road('T', 'tunnel', [[-60, -40], [-20, -40], [20, -40], [60, -40]], wohn('t'), { structures: [{ kind: 'tunnel', layer: -1, from: 1, to: 2 }] })]));
  await jump(app, 0, -40, 17.6);
  const q = await P(app, -15, -41);
  const at = await featuresAt(app, q, SURFACES);
  expect(at[0]?.kind === 'mouth' && at[0]?.pass === true, `oberstes Element ist die Tunnelöffnung: ${JSON.stringify(at.map((f) => f.kind ?? f.type))}`).toBeTruthy();
  await app.click(-15, -41);
  await app.settled();
  const t = await sel(app);
  expect(t.id, 'Klick auf die Öffnung wählt die Tunnelstraße').toBe('T');
  expect(t.strip, 'Streifen im Tunnel').toBe('tfr');
  await app.expectHealthy();
});

test('Gerade Brücke ohne Zwischenpunkte wirft einen Schatten neben die Platte', { project: bridgeScene([[0, -60], [0, -30], [0, 30], [0, 60]], 1, 2) }, async ({ app, expect }) => {
  await jump(app, 9, -2, 20);
  const hits = [];
  for (const y of [-12, -2.5, 8]) {
    const f = await featuresAt(app, await P(app, 9.1, y), ['bshadow-b1']);
    hits.push(f.some((x) => x.kind === 'shadow'));
  }
  expect(hits, 'Schatten 1,6 m östlich neben der Platte (Mitte der 60-m-Brücke)').toEqual([true, true, true]);
});

// ---------------------------------------------------------------- Griffe

test('Griffe der gewählten Straße: Knoten, Stützpunkte, Mitten, Breiten; Cursor „move“', { project: scene([achse()]) }, async ({ app, expect }) => {
  // Abschnittsgrenze bei 75 % (x = 25) ohne Stützpunkt: Hilfspunkt in der Sicht
  await app.ev(() => {
    const S = window.__streetlab;
    S.store.edit((net) => S.net.addBoundary(net, 'A', 0.75), { reason: 'structure' });
  });
  await app.settled();
  const r = await app.ev(() => window.__streetlab.store.project.roads[0].points.length);
  expect(r, 'abgeleitete Straße mit Hilfspunkt').toBe(4);
  await pick(app, -30, 1);
  const v = await rendered(app, 'edit-vertices');
  expect(v.length, 'Griffe: zwei Knoten + ein Stützpunkt').toBe(3);
  expect(v.some((f) => near(f.m, [25, 0], 1)), 'kein Griff am Hilfspunkt der Abschnittsgrenze').toBeFalsy();
  for (const q of [[-50, 0], [-10, 0], [50, 0]]) expect(v.some((f) => near(f.m, q, 0.05)), `Griff bei ${fmt(q)}`).toBeTruthy();
  const mid = await rendered(app, 'edit-midpoints');
  expect(mid.length, 'Mittelpunkt je Strecke der Sicht').toBe(3);
  const w = await rendered(app, 'width-handles');
  expect(w.length, 'Breiten-Griffe: Streifen + 1').toBe(7);
  expect(w.map((f) => f.k).sort((a, b) => a - b), 'Kanten −1 … 5').toEqual([-1, 0, 1, 2, 3, 4, 5]);
  // Lage: Mitte von Abschnitt 1 (x = −12,5), quer an den Kanten
  const off = { '-1': 7.5, 0: 5, 1: 3, 2: 0, 3: -3, 4: -5, 5: -7.5 };
  for (const f of w) expect(near(f.m, [-12.5, off[f.k]], 0.05), `Griff k=${f.k} bei ${fmt(f.m)}`).toBeTruthy();

  // Cursor über Griffen
  await app.move(-30, 30);
  expect(await cursor(app), 'Cursor im Leeren').toBe('');
  for (const [x, y, what] of [[-50, 0, 'Knoten'], [-10, 0, 'Stützpunkt'], [-30, 0, 'Mittelpunkt'], [-12.5, -7.5, 'Breiten-Griff']]) {
    await app.move(x, y);
    expect(await cursor(app), `Cursor über ${what}`).toBe('move');
    await app.move(-30, 30);
    expect(await cursor(app), `Cursor zurück im Leeren (${what})`).toBe('');
  }
  // Abschnitt 2 gewählt: Breiten-Griffe in dessen Mitte (x = 37,5)
  await pick(app, 40, 1);
  expect((await sel(app)).sec).toBe(1);
  const w2 = await rendered(app, 'width-handles');
  expect(w2.length === 7 && w2.every((f) => Math.abs(f.m[0] - 37.5) < 0.05), `Griffe Abschnitt 2 bei x=37,5: ${w2.map((f) => fmt(f.m)).join(' ')}`).toBeTruthy();
});

// ---------------------------------------------------------------- Enden und Knoten ziehen

test('Freies Ende ziehen folgt der Maus, gemeinsamer Knoten zieht Nachbarn mit', { project: scene([road('A', 'West', [[-50, 0], [0, 0]]), road('B', 'Nord', [[0, 0], [0, 40]])]) }, async ({ app, page, expect }) => {
  await pick(app, -30, 1);
  const before = await netM(app);
  const a = await P(app, -50, 0);
  const b = await P(app, -45, -20);
  await dragPx(app, a, b);
  const target = await M(app, b);
  let n = await netM(app);
  expect(near(n.corridors.A.A, target, 0.01), `Ende an der Maus ${fmt(n.corridors.A.A)} ≈ ${fmt(target)}`).toBeTruthy();
  expect(n.corridors.A.B, 'anderes Ende bleibt').toEqual(before.corridors.A.B);
  expect(n.corridors.B, 'Nachbarstraße unverändert').toEqual(before.corridors.B);
  expect(n.nodeCount, 'Knotenzahl gleich').toBe(3);
  await app.expectHealthy('freies Ende: ');

  // gemeinsamer Knoten (0, 0): beide Straßen folgen
  const q = await P(app, 6, -12);
  await dragPx(app, await P(app, 0, 0), q);
  const to = await M(app, q);
  n = await netM(app);
  expect(near(n.corridors.A.B, to, 0.01) && near(n.corridors.B.A, to, 0.01), `beide Enden am Knoten ${fmt(n.corridors.A.B)} / ${fmt(n.corridors.B.A)}`).toBeTruthy();
  expect(n.corridors.A.b, 'gleicher Knoten').toBe(n.corridors.B.a);
  expect(near(n.corridors.B.B, [0, 40], 1e-6), 'fernes Ende der Nachbarstraße bleibt').toBeTruthy();
  expect(n.nodeCount).toBe(3);
  await app.expectHealthy('Knoten: ');

  // während des Zugs: gezogene Straßen nur in der Ebene „active“, danach wieder im Paket
  const where = () =>
    app.ev((ls) => {
      const m = window.__streetlab.map;
      const count = (layers, id) => m.queryRenderedFeatures({ layers: layers.filter((l) => m.getLayer(l)) }).filter((f) => f.properties.roadId === id).length;
      const rest = ls.filter((l) => l !== 'surfaces-active');
      return { activeA: count(['surfaces-active'], 'A'), activeB: count(['surfaces-active'], 'B'), restA: count(rest, 'A'), restB: count(rest, 'B') };
    }, SURFACES);
  const from = await P(app, ...n.corridors.A.A);
  const via = await P(app, -40, -30);
  await page.mouse.move(from.x, from.y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(via.x, via.y, { steps: 6 });
  await app.settled();
  const during = await where();
  expect(during.activeA > 0 && during.restA === 0, `im Zug: West nur in „active“ ${JSON.stringify(during)}`).toBeTruthy();
  expect(during.activeB + during.restB > 0, 'Nord bleibt sichtbar').toBeTruthy();
  await page.mouse.up();
  await app.settled();
  const after = await where();
  expect(after.activeA === 0 && after.activeB === 0 && after.restA > 0 && after.restB > 0, `nach dem Zug: alles wieder im Paket ${JSON.stringify(after)}`).toBeTruthy();
  expect(near((await netM(app)).corridors.A.A, await M(app, via), 0.01), 'Endlage an der Maus').toBeTruthy();
});

test('Ende auf Knoten verschmilzt, auf Mittellinie teilt (T), knapp daneben nichts', { project: scene([road('A', 'Zubringer', [[-50, -20], [-10, -20]]), road('B', 'Nord', [[10, -20], [10, 20]]), road('C', 'Ost', [[10, -20], [50, -20]])]) }, async ({ app, expect }) => {
  app.allowConsole(OVERLAP);
  // a) auf den Knoten (10, −20) mit zwei Armen
  await pick(app, -30, -19);
  let n = await netM(app);
  const target = Object.entries(n.nodes).find(([, x]) => near(x.pos, [10, -20], 1e-6))[0];
  expect(n.nodes[target].arms, 'Zielknoten vorher').toBe(2);
  await dragM(app, [-10, -20], [10, -20]);
  n = await netM(app);
  expect(n.nodeCount, 'Knoten verschmolzen').toBe(4);
  expect(n.corridors.A.b, 'Ende hängt am Zielknoten').toBe(target);
  expect(n.nodes[target].arms, 'Armzahl addiert').toBe(3);
  await app.expectHealthy('verschmolzen: ');

  // b) auf die Mittellinie einer Straße
  await app.setProject(scene([road('A', 'Zubringer', [[-50, 0], [-15, 0]]), road('V', 'Quer', [[0, -40], [0, 40]])]));
  await pick(app, -30, 1);
  await dragM(app, [-15, 0], [0, 10]);
  n = await netM(app);
  expect(n.corridorCount, 'Quer geteilt').toBe(3);
  const t = Object.values(n.nodes).filter((x) => x.arms === 3);
  expect(t.length, 'T-Knoten').toBe(1);
  expect(Math.abs(t[0].pos[0]) < 1e-6 && Math.abs(t[0].pos[1] - 10) < 0.3, `T-Knoten auf der Mittellinie ${fmt(t[0].pos)}`).toBeTruthy();
  expect(n.corridors.A.b === Object.keys(n.nodes).find((k) => n.nodes[k].arms === 3), 'Zubringer endet am T-Knoten').toBeTruthy();
  await app.expectHealthy('T: ');

  // c) knapp außerhalb des Fangs am Ende einer Straße: bleibt frei
  await app.setProject(scene([road('A', 'Zubringer', [[-50, 20], [-15, 20]]), road('E', 'Ende', [[20, 0], [60, 0]])]));
  await pick(app, -30, 21);
  const radius = Math.max(18, 7.5 / (await mpp(app)) + 6);
  const e = await P(app, 20, 0);
  const drop = { x: e.x - Math.ceil(radius) - 3, y: e.y };
  await dragPx(app, await P(app, -15, 20), drop);
  n = await netM(app);
  expect(n.nodeCount, 'kein Verschmelzen').toBe(4);
  expect(Math.max(...Object.values(n.nodes).map((x) => x.arms)), 'alle Enden frei').toBe(1);
  expect(near(n.corridors.A.B, await M(app, drop), 0.01), 'Ende an der Maus').toBeTruthy();
  await app.expectHealthy('knapp daneben: ');
});

test('Ende auf einen Knoten ziehen meldet unterwegs keine Invarianten-Verletzung', { project: scene([road('A', 'Zubringer', [[-50, -20], [-10, -20]]), road('B', 'Nord', [[10, -20], [10, 20]])]) }, async ({ app, expect }) => {
  const logged = [];
  app.page.on('console', (m) => m.type() === 'error' && logged.push(m.text()));
  app.allowConsole(OVERLAP);
  await pick(app, -30, -19);
  await dragM(app, [-10, -20], [10, -20], { steps: 12 });
  const n = await netM(app);
  expect(n.nodeCount, 'am Ende verschmolzen').toBe(3);
  expect(logged.filter((t) => OVERLAP.test(t)).length, `Konsolenfehler während des Zugs: ${logged[0] ?? '–'}`).toBe(0);
});

test('Freies Ende rastet großzügig ein, Knoten mit mehreren Armen nur in 12 px', { project: scene([road('A', 'Frei', [[-50, 30], [-10, 30]]), road('T', 'Ziel', [[20, 0], [60, 0]])]) }, async ({ app, expect }) => {
  app.allowConsole(OVERLAP);
  const m = await mpp(app);
  const generous = 7.5 / m + 6; // halbe Breite des Ziels + 6 px
  expect(generous, 'großer Fang größer als 12 px').toBeGreaterThan(20);
  const e = await P(app, 20, 0);
  // freies Ende: 8 px innerhalb des großen Fangs → rastet auf das Ende von „Ziel“
  await pick(app, -30, 31);
  await dragPx(app, await P(app, -10, 30), { x: e.x, y: e.y - Math.floor(generous) + 8 });
  let n = await netM(app);
  expect(n.nodeCount, 'eingerastet und verschmolzen').toBe(3);
  expect(n.corridors.A.b, 'gemeinsamer Knoten').toBe(n.corridors.T.a);
  expect(near(n.corridors.A.B, [20, 0], 1e-6), `Ende exakt auf dem Zielende ${fmt(n.corridors.A.B)}`).toBeTruthy();
  await app.expectHealthy('frei: ');

  // Knoten mit zwei Armen: gleicher Abstand → kein Fang
  await app.setProject(scene([road('A', 'Frei', [[-50, 30], [-10, 30]]), road('A2', 'Ast', [[-10, 30], [-10, 60]]), road('T', 'Ziel', [[20, 0], [60, 0]])]));
  await pick(app, -30, 31);
  const drop = { x: e.x, y: e.y - Math.floor(generous) + 8 };
  await dragPx(app, await P(app, -10, 30), drop);
  n = await netM(app);
  expect(n.nodeCount, 'Knoten mit zwei Armen rastet nicht großzügig ein').toBe(5);
  expect(n.corridors.A.b, 'Ast bleibt am Knoten').toBe(n.corridors.A2.a);
  expect(near(n.corridors.A.B, await M(app, drop), 0.01), 'Knoten an der Maus').toBeTruthy();
  // 16 px: außerhalb von 12 px
  await dragPx(app, drop, { x: e.x, y: e.y - 16 });
  expect((await netM(app)).nodeCount, '16 px: kein Fang').toBe(5);
  // 8 px: rastet ein und verschmilzt
  await dragPx(app, { x: e.x, y: e.y - 16 }, { x: e.x, y: e.y - 8 });
  n = await netM(app);
  expect(n.nodeCount, '8 px: verschmolzen').toBe(4);
  expect(n.nodes[n.corridors.T.a].arms, 'drei Arme am Zielknoten').toBe(3);
  expect(near(n.corridors.A2.A, [20, 0], 1e-6), 'Ast folgt dem Knoten').toBeTruthy();
  await app.expectHealthy('Knoten: ');
});

test('Ende über eine Straße hinweg erzeugt keinen Kreuzungsknoten', { project: scene([road('H', 'Quer', [[-50, 0], [50, 0]]), road('V', 'Zieh', [[20, -40], [20, -15]])]) }, async ({ app, expect }) => {
  await pick(app, 20, -30);
  await dragM(app, [20, -15], [20, 25], { steps: 30 });
  const n = await netM(app);
  expect(n.corridorCount, 'keine Teilung').toBe(2);
  expect(n.nodeCount, 'kein neuer Knoten').toBe(4);
  expect(Math.max(...Object.values(n.nodes).map((x) => x.arms)), 'kein Kreuzungsknoten').toBe(1);
  expect(near(n.corridors.V.B, [20, 25], 0.3), `Ende über der Straße ${fmt(n.corridors.V.B)}`).toBeTruthy();
  expect(n.corridors.H.shape.length, 'kein Punkt in der überquerten Straße').toBe(0);
  await app.expectHealthy();
});

test('Alt + Ende ziehen löst nur diese Straße vom Knoten, Alt am freien Ende zieht normal', { project: scene([road('A', 'West', [[-50, 0], [0, 0]]), road('B', 'Nord', [[0, 0], [0, 40]])]) }, async ({ app, expect }) => {
  await pick(app, -30, 1);
  const before = await netM(app);
  const d0 = await depth(app);
  const q = await P(app, -10, -20);
  await dragPx(app, await P(app, 0, 0), q, { mods: ['Alt'] });
  let n = await netM(app);
  expect(n.nodeCount, 'neuer Knoten für das gelöste Ende').toBe(4);
  expect(n.corridors.A.b === n.corridors.B.a, 'Enden getrennt').toBeFalsy();
  expect(n.corridors.B.a, 'Nord behält den Knoten').toBe(before.corridors.B.a);
  expect(near(n.corridors.B.A, [0, 0], 1e-9), 'Nord bleibt liegen').toBeTruthy();
  expect(near(n.corridors.A.B, await M(app, q), 0.3), `gelöstes Ende an der Maus ${fmt(n.corridors.A.B)}`).toBeTruthy();
  expect(n.nodes[n.corridors.A.b].arms, 'gelöstes Ende frei').toBe(1);
  expect((await depth(app)) - d0, 'Lösen und Ziehen ein Schritt').toBe(1);
  await app.expectHealthy('Alt am Knoten: ');
  await app.undo();
  expect(sameDoc((await netM(app)).raw, before.raw), 'Rückgängig: wieder verbunden').toBe(null);

  // Alt am freien Ende: kein Lösen, nur Ziehen
  const r = await P(app, -45, -15);
  await dragPx(app, await P(app, -50, 0), r, { mods: ['Alt'] });
  n = await netM(app);
  expect(n.nodeCount, 'Knotenzahl gleich').toBe(3);
  expect(n.corridors.A.a, 'gleicher Knoten').toBe(before.corridors.A.a);
  expect(near(n.corridors.A.A, await M(app, r), 0.01), 'freies Ende an der Maus').toBeTruthy();
  await app.expectHealthy('Alt frei: ');
});

// ---------------------------------------------------------------- Stützpunkte und Mittelpunkte

test('Stützpunkt ziehen bewegt nur ihn, fängt an anderen Straßen, Alt hebt den Fang auf', { project: scene([achse(), road('T', 'Nachbar', [[-30, -30], [10, -30]])]) }, async ({ app, expect }) => {
  await pick(app, -30, 1);
  const before = await netM(app);
  const q = await P(app, -5, 12);
  await dragPx(app, await P(app, -10, 0), q);
  let n = await netM(app);
  expect(n.corridors.A.shape.length, 'ein Stützpunkt').toBe(1);
  expect(near(n.corridors.A.shape[0], await M(app, q), 0.01), `Stützpunkt an der Maus ${fmt(n.corridors.A.shape[0])}`).toBeTruthy();
  expect(JSON.stringify(n.raw.nodes), 'Knoten unverändert').toBe(JSON.stringify(before.raw.nodes));
  expect(n.corridors.T, 'andere Straße unverändert').toEqual(before.corridors.T);
  await app.expectHealthy('Stützpunkt: ');

  // 8 px neben dem Ende von „Nachbar“: rastet exakt ein, verbindet aber nichts
  const e = await P(app, 10, -30);
  await dragPx(app, q, { x: e.x + 8, y: e.y });
  n = await netM(app);
  const endT = before.raw.nodes[before.corridors.T.b].pos;
  const sh = n.raw.corridors.A.shape[0];
  expect(Math.abs(sh[0] - endT[0]) < 1e-12 && Math.abs(sh[1] - endT[1]) < 1e-12, `Stützpunkt exakt auf dem Ende ${fmt(n.corridors.A.shape[0])}`).toBeTruthy();
  expect(n.nodeCount, 'keine neue Verbindung').toBe(before.nodeCount);
  await app.undo();
  // gleicher Zug mit Alt: kein Fang
  const drop = { x: e.x + 8, y: e.y };
  await dragPx(app, q, drop, { mods: ['Alt'] });
  n = await netM(app);
  expect(near(n.corridors.A.shape[0], await M(app, drop), 0.01), `Alt: Stützpunkt an der Maus ${fmt(n.corridors.A.shape[0])}`).toBeTruthy();
  expect(near(n.corridors.A.shape[0], [10, -30], 1), 'Alt: nicht eingerastet').toBeFalsy();
  await app.expectHealthy('Alt: ');
});

test('Mittelpunkt ziehen fügt einen Stützpunkt ein und zieht ihn (ein Schritt)', { project: scene([achse()]) }, async ({ app, expect }) => {
  await pick(app, -30, 1);
  const before = await netM(app);
  const d0 = await depth(app);
  const q = await P(app, 20, 15);
  await dragPx(app, await P(app, 20, 0), q, { steps: 20 });
  const n = await netM(app);
  expect(n.corridors.A.shape.length, 'Stützpunkt eingefügt').toBe(2);
  expect(near(n.corridors.A.shape[0], [-10, 0], 1e-9), 'alter Stützpunkt bleibt vorn').toBeTruthy();
  expect(near(n.corridors.A.shape[1], await M(app, q), 0.01), `neuer Stützpunkt an der Maus ${fmt(n.corridors.A.shape[1])}`).toBeTruthy();
  expect((await depth(app)) - d0, 'Einfügen und Ziehen: ein Schritt').toBe(1);
  // neue Griffe: vier Punkte, drei Mitten
  expect((await rendered(app, 'edit-vertices')).length).toBe(4);
  expect((await rendered(app, 'edit-midpoints')).length).toBe(3);
  await app.expectHealthy();
  await app.undo();
  expect(sameDoc((await netM(app)).raw, before.raw), 'ein Strg+Z: wie vorher').toBe(null);
});

test('Rechtsklick: Stützpunkt weg, freies Ende gekürzt, sonst nichts, kein Kontextmenü', { project: scene([achse(), road('Q', 'Quer', [[50, -40], [50, 0], [50, 40]])]) }, async ({ app, page, expect }) => {
  await app.ev(() => {
    window.__ctx = [];
    window.addEventListener('contextmenu', (e) => window.__ctx.push(e.defaultPrevented));
  });
  await pick(app, -30, 1);
  const n0 = await netM(app);
  expect(n0.nodes[n0.corridors.A.b].arms, 'Ende an der Kreuzung').toBe(3);
  const rclick = async (x, y) => {
    await app.click(x, y, { button: 'right' });
    await app.settled();
  };
  // Stützpunkt entfernen
  await rclick(-10, 0);
  let n = await netM(app);
  expect(n.corridors.A.shape.length, 'Stützpunkt entfernt').toBe(0);
  expect(n.corridors.A.A, 'Enden bleiben').toEqual(n0.corridors.A.A);
  await app.undo();
  // freies Ende mit Stützpunkt: auf den Stützpunkt gekürzt
  await rclick(-50, 0);
  n = await netM(app);
  expect(n.corridors.A.shape.length, 'Stützpunkt wird Ende').toBe(0);
  expect(near(n.corridors.A.A, [-10, 0], 1e-9), `Ende auf dem Stützpunkt ${fmt(n.corridors.A.A)}`).toBeTruthy();
  expect(n.nodeCount, 'Knotenzahl gleich').toBe(n0.nodeCount);
  // freies Ende ohne Stützpunkt: nichts
  const d = await depth(app);
  await rclick(-10, 0);
  expect(sameDoc((await netM(app)).raw, n.raw), 'freies Ende ohne Stützpunkt: unverändert').toBe(null);
  expect(await depth(app), 'kein Schritt').toBe(d);
  // Ende an der Kreuzung: nichts
  await rclick(50, 0);
  expect(sameDoc((await netM(app)).raw, n.raw), 'Ende an der Kreuzung: unverändert').toBe(null);
  expect(await depth(app), 'kein Schritt').toBe(d);
  const ctx = await app.ev(() => window.__ctx);
  expect(ctx.length, 'vier Rechtsklicks').toBe(4);
  expect(ctx.every(Boolean), `Browser-Kontextmenü unterdrückt: ${JSON.stringify(ctx)}`).toBeTruthy();
  expect((await sel(app)).id, 'Straße bleibt gewählt').toBe('A');
  await app.expectHealthy();
});

// ---------------------------------------------------------------- ganze Straße

const zug = () => [road('A', 'Mitte', [[-40, 0], [-10, 5], [30, 0]]), road('B', 'Nord', [[30, 0], [30, 40]]), road('C', 'Süd', [[-40, 0], [-40, -30]])];

test('Ganze Straße verschieben: alle Punkte gleich, Nachbarn bleiben am Knoten; < 4 px = Klick', { project: scene(zug()) }, async ({ app, expect }) => {
  await pick(app, 15, 4);
  const before = await netM(app);
  const d0 = await depth(app);
  const a = await P(app, 15, 4);
  const b = await P(app, 25, 12);
  await dragPx(app, a, b, { steps: 20 });
  const [ma, mb] = [await M(app, a), await M(app, b)];
  const dx = mb[0] - ma[0], dy = mb[1] - ma[1];
  const n = await netM(app);
  const moved = (p, q) => near([q[0] - p[0], q[1] - p[1]], [dx, dy], 0.01);
  expect(moved(before.corridors.A.A, n.corridors.A.A) && moved(before.corridors.A.B, n.corridors.A.B), 'beide Knoten verschoben').toBeTruthy();
  expect(before.corridors.A.shape.every((p, i) => moved(p, n.corridors.A.shape[i])), 'Stützpunkte verschoben').toBeTruthy();
  // alle Punkte um denselben Betrag (Grad)
  const r0 = before.raw, r1 = n.raw;
  const pts = (r, c) => [r.nodes[c.a].pos, ...c.shape, r.nodes[c.b].pos];
  const deltas = pts(r0, r0.corridors.A).map((p, i) => [pts(r1, r1.corridors.A)[i][0] - p[0], pts(r1, r1.corridors.A)[i][1] - p[1]]);
  expect(deltas.every((q) => Math.abs(q[0] - deltas[0][0]) < 1e-12 && Math.abs(q[1] - deltas[0][1]) < 1e-12), 'gleicher Versatz für alle Punkte').toBeTruthy();
  expect(n.corridors.B.a, 'Nord hängt am Knoten').toBe(n.corridors.A.b);
  expect(near(n.corridors.B.A, n.corridors.A.B, 1e-9) && near(n.corridors.B.B, [30, 40], 1e-6), 'Nord: Ende wandert mit, fernes Ende bleibt').toBeTruthy();
  expect(near(n.corridors.C.A, n.corridors.A.A, 1e-9) && near(n.corridors.C.B, [-40, -30], 1e-6), 'Süd: Ende wandert mit, fernes Ende bleibt').toBeTruthy();
  expect(n.nodeCount, 'Knotenzahl gleich').toBe(before.nodeCount);
  expect((await depth(app)) - d0, 'ein Schritt').toBe(1);
  expect((await sel(app)).id, 'Straße bleibt gewählt').toBe('A');
  expect(await cursor(app), 'Cursor zurückgesetzt').toBe('');
  await app.expectHealthy('verschoben: ');

  // Zug unter 4 px: Klick wählt den Streifen
  await app.key('Escape');
  await roadList(app.page).filter({ hasText: 'Mitte' }).click();
  await app.settled();
  expect((await sel(app)).strip, 'aus der Liste: kein Streifen').toBe(null);
  const n1 = await netM(app);
  const d1 = await depth(app);
  const c = await P(app, 27, 8.4); // Fahrstreifen der verschobenen Straße
  await dragPx(app, c, { x: c.x + 2, y: c.y + 1 }, { steps: 2 });
  expect(sameDoc((await netM(app)).raw, n1.raw), '2 px: nichts verschoben').toBe(null);
  expect(await depth(app), 'kein Schritt').toBe(d1);
  const s = await sel(app);
  expect(s.id === 'A' && !!s.strip, `als Klick: Streifen gewählt (${s.strip})`).toBeTruthy();
});

test('Alt + Straße verschieben löst die Enden, Nachbarn bleiben liegen', { project: scene(zug()) }, async ({ app, expect }) => {
  await pick(app, 15, 4);
  const before = await netM(app);
  const d0 = await depth(app);
  await dragM(app, [15, 4], [25, 12], { mods: ['Alt'], steps: 20 });
  const n = await netM(app);
  expect(n.nodeCount, 'zwei neue Knoten').toBe(before.nodeCount + 2);
  expect(n.corridors.B, 'Nord unverändert').toEqual(before.corridors.B);
  expect(n.corridors.C, 'Süd unverändert').toEqual(before.corridors.C);
  expect(n.corridors.A.a !== before.corridors.A.a && n.corridors.A.b !== before.corridors.A.b, 'eigene Knoten').toBeTruthy();
  expect(n.nodes[n.corridors.A.a].arms === 1 && n.nodes[n.corridors.A.b].arms === 1, 'Enden frei').toBeTruthy();
  expect(near(n.corridors.A.A, [before.corridors.A.A[0] + 10, before.corridors.A.A[1] + 8], 0.4), `Anfang verschoben ${fmt(n.corridors.A.A)}`).toBeTruthy();
  expect(near(n.corridors.A.shape[0], [0, 13], 0.4), `Stützpunkt verschoben ${fmt(n.corridors.A.shape[0])}`).toBeTruthy();
  expect((await depth(app)) - d0, 'Lösen und Verschieben: ein Schritt').toBe(1);
  await app.expectHealthy();
  await app.undo();
  expect(sameDoc((await netM(app)).raw, before.raw), 'Rückgängig: verbunden wie vorher').toBe(null);
});

test('Straße hin- und zurückschieben ergibt denselben Stand', { project: scene(zug()) }, async ({ app, expect }) => {
  await pick(app, 15, 4);
  const before = await app.project();
  const a = await P(app, 15, 4);
  const b = await P(app, 27, -9);
  await dragPx(app, a, b, { steps: 15 });
  expect(sameDoc((await app.project()).net, before.net, 1e-7), 'erst verschoben').not.toBe(null);
  await dragPx(app, b, a, { steps: 15 });
  const after = await app.project();
  expect(sameDoc(after, before), 'gleicher Stand bis 1e-9').toBe(null);
  await app.expectHealthy();
});

test('Ziehen auf der Kreuzungsfläche am Ende der gewählten Straße verschiebt die Straße', { project: scene(kreuz()) }, async ({ app, expect }) => {
  await pick(app, -30, 1);
  expect((await sel(app)).id).toBe('H1');
  const before = await netM(app);
  const start = await P(app, 3, 3);
  const under = await featuresAt(app, start, SURFACES);
  expect(!!under[0]?.node, `Kreuzungsfläche an der Griffstelle: ${JSON.stringify(under.map((f) => f.kind ?? f.type))}`).toBeTruthy();
  const end = await P(app, -2, -9);
  await dragPx(app, start, end, { steps: 15 });
  const [ms, me] = [await M(app, start), await M(app, end)];
  const d = [me[0] - ms[0], me[1] - ms[1]];
  const n = await netM(app);
  expect(near(n.corridors.H1.A, [-50 + d[0], d[1]], 0.01) && near(n.corridors.H1.B, d, 0.01), `West verschoben um ${fmt(d)}`).toBeTruthy();
  for (const id of ['H2', 'V1', 'V2']) {
    const c = n.corridors[id];
    const at = c.a === n.corridors.H1.b ? c.A : c.B;
    expect(near(at, d, 0.01), `${id}: Ende am Knoten wandert mit`).toBeTruthy();
  }
  expect(n.nodeCount).toBe(before.nodeCount);
  expect((await sel(app)).id, 'Straße bleibt gewählt').toBe('H1');
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Breiten

test('Breiten-Griffe: Kante folgt der Maus, Rundung 0,05 m, Minimum 0,3 m, Fahrbahn und Gehweg', { project: scene([achse()]) }, async ({ app, expect }) => {
  await pick(app, -30, 1);
  await jump(app, 0, 0, 19);
  /** Griff k zur Querlage y (m) ziehen; liefert Breiten, Kante und Mauslage */
  const pull = async (k, y) => {
    const h = (await rendered(app, 'width-handles')).find((f) => f.k === k);
    const from = await P(app, ...h.m);
    const to = await P(app, h.m[0], y);
    await dragPx(app, from, to, { steps: 10 });
    const mouse = (await M(app, to))[1];
    const prof = (await rawNet(app)).corridors.A.cross[0].profile;
    const handle = (await rendered(app, 'width-handles')).find((f) => f.k === k);
    return { prof, widths: prof.map((s) => s.width), edge: edgeOffset(prof, k), mouse, handle: handle.m[1] };
  };
  const round = (w) => Math.abs(w * 20 - Math.round(w * 20)) < 1e-9;
  // Fahrstreifen: Mittelkante (k = 2) nach rechts — Fahrbahnmitte bleibt auf der Linie
  let r = await pull(2, -1.13);
  expect(r.widths, 'nur der linke Fahrstreifen breiter').toEqual([2.5, 2, r.widths[2], 3, 2, 2.5]);
  expect(r.widths[2], 'Fahrstreifen breiter').toBeGreaterThan(5);
  expect(round(r.widths[2]), `Rundung 0,05 m (${r.widths[2]})`).toBeTruthy();
  expect(Math.abs(r.edge - r.mouse) <= 0.1, `Kante ${r.edge.toFixed(3)} an der Maus ${r.mouse.toFixed(3)}`).toBeTruthy();
  expect(Math.abs(r.handle - r.edge) <= 0.02, `Griff steht an der Kante (${r.handle.toFixed(3)})`).toBeTruthy();
  await app.undo();
  // Gehweg rechts (k = 5) nach außen
  r = await pull(5, -9.07);
  expect(r.widths.slice(0, 5), 'übrige Streifen gleich').toEqual([2.5, 2, 3, 3, 2]);
  expect(round(r.widths[5]) && r.widths[5] > 4, `Gehweg breiter, gerundet (${r.widths[5]})`).toBeTruthy();
  expect(Math.abs(r.edge - r.mouse) <= 0.1, `Gehwegkante ${r.edge.toFixed(3)} an der Maus ${r.mouse.toFixed(3)}`).toBeTruthy();
  expect(Math.abs(r.handle - r.edge) <= 0.02, 'Griff an der Gehwegkante').toBeTruthy();
  // Fahrbahnstreifen „Parken rechts“ (k = 4) weit nach innen: Minimum 0,3 m
  r = await pull(4, -1.5);
  expect(r.widths[4], 'Minimum 0,3 m').toBe(0.3);
  // linker Außengriff (k = −1) ändert den ersten Streifen
  r = await pull(-1, 9.31);
  expect(r.widths[0] > 4 && round(r.widths[0]), `erster Streifen breiter (${r.widths[0]})`).toBeTruthy();
  expect(r.widths.slice(1, 4), 'mittlere Streifen gleich').toEqual([2, 3, 3]);
  expect(Math.abs(r.edge - r.mouse) <= 0.1, `linke Außenkante ${r.edge.toFixed(3)} an der Maus ${r.mouse.toFixed(3)}`).toBeTruthy();
  app.record('breiten', r.widths);
  await app.expectHealthy();
});

test('Breitenzug in Abschnitt 2 ändert nur Abschnitt 2; keine Breiten-Griffe in anderen Modi', { project: scene([road('A', 'Achse', [[-50, 0], [0, 0], [50, 0]], wohn('a'), { sections: [{ index: 1, profile: haupt('h') }] })]) }, async ({ app, page, expect }) => {
  await pick(app, 25, -1.6);
  expect((await sel(app)).sec).toBe(1);
  const before = await netM(app);
  const w = await rendered(app, 'width-handles');
  expect(w.length === 7 && w.every((f) => Math.abs(f.m[0] - 25) < 0.05), 'Griffe in der Mitte von Abschnitt 2').toBeTruthy();
  const h = w.find((f) => f.k === -1);
  expect(Math.abs(h.m[1] - 7.75) < 0.05, 'linke Außenkante 7,75 m').toBeTruthy();
  await dragM(app, h.m, [25, 9.5], { steps: 10 });
  const n = await netM(app);
  expect(n.corridors.A.cross[0], 'Abschnitt 1 unverändert').toEqual(before.corridors.A.cross[0]);
  expect(n.corridors.A.cross[1][0], 'Gehweg links in Abschnitt 2 breiter').toBeGreaterThan(3.5);
  expect(n.corridors.A.cross[1].slice(1), 'übrige Streifen in Abschnitt 2 gleich').toEqual(before.corridors.A.cross[1].slice(1));
  expect(await page.locator('#panel ul.strips li .muted').first().textContent(), 'Inspektor zeigt die neue Breite').toBe(`${n.corridors.A.cross[1][0].toFixed(2).replace('.', ',')} m`);
  await app.expectHealthy();

  // Teilen-Modus und Abschnitt-Ziehen: Straße bleibt gewählt, aber keine Breiten-Griffe
  for (const [key, mode] of [['s', 'split'], ['a', 'section']]) {
    await page.keyboard.press(key);
    await expect.poll(async () => (await app.mode()) === mode, { message: `Modus ${mode}` });
    await app.settled();
    expect((await sel(app)).id, `${mode}: Straße gewählt`).toBe('A');
    expect((await rendered(app, 'width-handles')).length, `${mode}: keine Breiten-Griffe`).toBe(0);
    await app.key('Escape');
    expect(await app.mode()).toBe('select');
    await pick(app, 25, -1.6);
    expect((await rendered(app, 'width-handles')).length, 'Auswahl: Griffe wieder da').toBe(7);
  }
  // Spurbearbeitung: Breiten-Griffe aus
  await app.ev(() => {
    const e = window.__streetlab.editor;
    e.laneEdit = true;
    e.refreshOverlays();
  });
  await app.settled();
  expect((await rendered(app, 'width-handles')).length, 'Spurbearbeitung: keine Breiten-Griffe').toBe(0);
});

// ---------------------------------------------------------------- Knoten gewählt

test('Knoten gewählt: Griff zieht alle Straßenenden, Loslassen auf Knoten verschmilzt und hebt die Auswahl auf', { project: scene([...kreuz(), road('E', 'Fern', [[30, 25], [55, 25]])]) }, async ({ app, page, expect }) => {
  app.allowConsole(OVERLAP);
  await pick(app, 2, 2);
  const id = (await sel(app)).node;
  expect(!!id, 'Knoten gewählt').toBeTruthy();
  const q = await P(app, 5, -6);
  await dragPx(app, await P(app, 0, 0), q);
  const to = await M(app, q);
  let n = await netM(app);
  expect(near(n.nodes[id].pos, to, 0.01), `Knoten an der Maus ${fmt(n.nodes[id].pos)}`).toBeTruthy();
  for (const c of ['H1', 'H2', 'V1', 'V2']) {
    const x = n.corridors[c];
    expect(near(x.a === id ? x.A : x.B, to, 1e-9), `${c}: Ende folgt`).toBeTruthy();
  }
  expect((await sel(app)).node, 'Knoten bleibt gewählt').toBe(id);
  const v = await rendered(app, 'edit-vertices');
  expect(v.length === 1 && near(v[0].m, to, 0.05), 'Griff am neuen Ort').toBeTruthy();
  await app.expectHealthy('Knoten gezogen: ');

  // auf den Anfang von „Fern“ loslassen
  await dragPx(app, q, await P(app, 30, 25), { steps: 20 });
  n = await netM(app);
  expect(n.nodes[id], 'gezogener Knoten aufgegangen').toBe(undefined);
  const keep = n.corridors.E.a;
  expect(n.nodes[keep].arms, 'fünf Arme am Zielknoten').toBe(5);
  expect(near(n.nodes[keep].pos, [30, 25], 1e-6), 'Zielknoten bleibt liegen').toBeTruthy();
  const s = await sel(app);
  expect([s.node, s.id], 'Auswahl aufgehoben').toEqual([null, null]);
  expect(await kicker(page), 'Inspektor: Projekt').toBe('Projekt');
  await app.expectHealthy('verschmolzen: ');
});

// ---------------------------------------------------------------- Rückgängig je Zug

const undoScene = () => scene([...zug(), road('E', 'Fern', [[-20, 30], [0, 30]])]);

test('Jeder Zug ist genau ein Rückgängig-Schritt, Wiederholen stellt die Endlage her', { project: undoScene() }, async ({ app, expect }) => {
  app.allowConsole(OVERLAP);
  // je Fall frischer Stand: was, von, nach, Straße, Klickstelle zum Wählen, Tasten
  const cases = [
    ['freies Ende', [0, 30], [8, 38], 'E', [-10, 31]],
    ['Knoten mit Nachbarn', [30, 0], [36, -8], 'A', [15, 4]],
    ['Stützpunkt', [-10, 5], [-12, 14], 'A', [15, 4]],
    ['Mittelpunkt', [10, 2.5], [12, -9], 'A', [15, 4]],
    ['ganze Straße', [15, 4], [20, -6], 'A', [15, 4]],
    ['Breiten-Griff', null, null, 'A', [15, 4]],
    ['Alt am Knoten', [30, 0], [26, -12], 'A', [15, 4], ['Alt']],
    ['Ende auf Knoten', [0, 30], [-40, 0], 'E', [-10, 31]],
  ];
  for (const [what, from, to, id, at, mods] of cases) {
    await app.setProject(undoScene());
    await pick(app, ...at);
    expect((await sel(app)).id, `${what}: gewählt`).toBe(id);
    const start = await app.project();
    const d0 = await depth(app);
    let a = from, b = to;
    if (!a) {
      const h = (await rendered(app, 'width-handles')).find((f) => f.k === 5);
      a = h.m;
      b = [h.m[0] + 0.5, h.m[1] - 2.5];
    }
    await dragM(app, a, b, { steps: 30, mods: mods ?? [] });
    const end = await app.project();
    expect(sameDoc(end, start, 1e-7), `${what}: Zug ändert etwas`).not.toBe(null);
    expect((await depth(app)) - d0, `${what}: ein Schritt nach 30 Mausereignissen`).toBe(1);
    await app.expectHealthy(`${what}: `);
    await app.undo();
    expect(sameDoc(await app.project(), start), `${what}: ein Strg+Z = Ausgangsstand`).toBe(null);
    await app.redo();
    expect(sameDoc(await app.project(), end), `${what}: Wiederholen = Endlage`).toBe(null);
    app.record(what, (await netM(app)).nodeCount);
  }
});

test('Griff ohne Bewegung: kein Schritt, Stand unverändert; Klick nach einem Zug ändert die Auswahl nicht', { project: scene([...zug(), road('E', 'Fern', [[-20, 30], [0, 30]])]) }, async ({ app, page, expect }) => {
  await pick(app, 15, 4);
  const start = await app.project();
  const d0 = await depth(app);
  const w = (await rendered(app, 'width-handles')).find((f) => f.k === 3);
  for (const [what, p] of [['Knoten', [30, 0]], ['Stützpunkt', [-10, 5]], ['Breiten-Griff', w.m]]) {
    const q = await P(app, ...p);
    await page.mouse.move(q.x, q.y, { steps: 4 });
    await page.mouse.down();
    await page.mouse.up();
    await app.settled();
    expect(await depth(app), `${what}: kein Schritt`).toBe(d0);
    expect(sameDoc(await app.project(), start), `${what}: Stand unverändert`).toBe(null);
  }
  // Knoten gewählt: Griff ohne Bewegung
  await app.key('Escape');
  await pick(app, -40, 0);
  const node = (await sel(app)).node;
  expect(!!node, 'Knoten gewählt').toBeTruthy();
  const q = await P(app, -40, 0);
  await page.mouse.move(q.x, q.y, { steps: 2 });
  await page.mouse.down();
  await page.mouse.up();
  await app.settled();
  expect(await depth(app), 'Knotengriff: kein Schritt').toBe(d0);
  expect(sameDoc(await app.project(), start), 'Knotengriff: unverändert').toBe(null);

  // Zug hinaus und fast zurück (unter 3 px): die Karte meldet einen Klick, er wird übergangen
  await app.key('Escape');
  await roadList(page).filter({ hasText: 'Mitte' }).click();
  await app.settled();
  expect((await sel(app)).strip, 'aus der Liste: kein Streifen').toBe(null);
  const e = await P(app, -10, 5);
  await dragPx(app, e, { x: e.x + 1, y: e.y }, { via: [{ x: e.x + 40, y: e.y - 30 }], steps: 8 });
  const s = await sel(app);
  expect([s.id, s.strip, s.node], 'Auswahl nach dem Zug unverändert').toEqual(['A', null, null]);
  expect((await depth(app)) - d0, 'der Zug selbst ist ein Schritt').toBe(1);
});

test('Mittelpunkt-Griff ohne Bewegung fügt keinen Stützpunkt ein', { project: scene([achse()]) }, async ({ app, page, expect }) => {
  await pick(app, -30, 1);
  const start = await app.project();
  const d0 = await depth(app);
  const q = await P(app, 20, 0);
  await page.mouse.move(q.x, q.y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.up();
  await app.settled();
  expect((await rawNet(app)).corridors.A.shape.length, 'kein neuer Stützpunkt').toBe(1);
  expect(await depth(app), 'kein Rückgängig-Schritt').toBe(d0);
  expect(sameDoc(await app.project(), start), 'Stand unverändert').toBe(null);
});

test('Loslassen über Seitenleiste oder Werkzeug-Dock beendet den Zug sauber', { project: scene(zug()) }, async ({ app, page, expect }) => {
  app.allowConsole(OVERLAP);
  const panel = await page.locator('#panel').boundingBox();
  const dock = await page.locator('.tooldock').boundingBox();
  expect(!!panel && !!dock, 'Seitenleiste und Dock vorhanden').toBeTruthy();
  const targets = [
    ['Seitenleiste', { x: Math.round(panel.x + 60), y: Math.round(panel.y + 300) }],
    ['Dock', { x: Math.round(dock.x + dock.width / 2), y: Math.round(dock.y + dock.height / 2) }],
  ];
  const kinds = [
    ['Knoten', [30, 0]],
    ['Stützpunkt', [-10, 5]],
    ['ganze Straße', [15, 4]],
    ['Breiten-Griff', null],
  ];
  const problems = [];
  for (const [where, over] of targets) {
    for (const [what, p0] of kinds) {
      await app.setProject(scene(zug()));
      await pick(app, 15, 4);
      const p = p0 ?? (await rendered(app, 'width-handles')).find((f) => f.k === 5).m;
      const start = await app.project();
      await dragPx(app, await P(app, ...p), over, { steps: 15, settle: false });
      await app.settled();
      const atRelease = await app.project();
      const tag = `${what} → ${where}`;
      if (sameDoc(atRelease, start, 1e-7) === null) problems.push(`${tag}: Zug hat nichts bewegt`);
      const active = await app.ev(() => {
        const e = window.__streetlab.editor;
        return !!(e.drag || e.roadDrag || e.widthDrag);
      });
      if (active) problems.push(`${tag}: Zug läuft nach dem Loslassen weiter`);
      // Maus ohne Taste zurück über die Karte: nichts darf mehr folgen
      await app.move(-20, -25, 10);
      await app.move(10, 20, 10);
      await app.settled();
      if (sameDoc(await app.project(), atRelease) !== null) problems.push(`${tag}: folgt der Maus ohne Taste`);
      if ((await cursor(app)) === 'grabbing') problems.push(`${tag}: Cursor bleibt „grabbing“`);
      const bad = await app.checkNet();
      if (bad.length) problems.push(`${tag}: Netz ungültig (${bad[0]})`);
      // hängenden Zug mit einem Klick ins Leere beenden
      await app.click(-45, 38);
      await app.settled();
    }
  }
  expect(problems.length, `Probleme beim Loslassen außerhalb der Karte: ${problems.join(' · ')}`).toBe(0);
});

// ---------------------------------------------------------------- großes Projekt, Zoom, Liste, Neuladen

test('Fixture mein-stadtteil: Ziehen bleibt flüssig und gesund', { project: fixture('mein-stadtteil.json'), timeout: 120000 }, async ({ app, expect }) => {
  await app.expectHealthy('geladen: ');
  // Messung der Bauzeit je Bild während der Züge
  await app.ev(() => {
    const S = window.__streetlab;
    S.__ms = [];
    let last = S.lastBuildMs;
    const tick = () => {
      if (S.lastBuildMs !== last) S.__ms.push((last = S.lastBuildMs));
      S.__raf = requestAnimationFrame(tick);
    };
    tick();
  });
  /** sichtbarer Punkt einer Straße mit gewünschter Art (shape, a/b) oder Fläche */
  const target = (kind) =>
    app.ev((kind) => {
      const S = window.__streetlab;
      const r = document.getElementById('map').getBoundingClientRect();
      const inside = (p) => p.x > 150 && p.x < r.width - 150 && p.y > 150 && p.y < r.height - 200;
      for (const road of S.store.project.roads) {
        const refs = S.store.refs[road.id];
        for (let i = 0; i < road.points.length; i++) {
          const p = S.map.project(road.points[i]);
          if (!inside(p)) continue;
          if (kind === 'surface' && i < road.points.length - 1) {
            const q = S.map.project(road.points[i + 1]);
            if (Math.hypot(q.x - p.x, q.y - p.y) < 80 || !inside(q)) continue;
            return { id: road.id, at: [p.x + (q.x - p.x) * 0.3 + r.left, p.y + (q.y - p.y) * 0.3 + r.top] };
          }
          if (kind === 'shape' && refs[i].kind === 'shape') return { id: road.id, at: [p.x + r.left, p.y + r.top] };
          if (kind === 'end' && (refs[i].kind === 'a' || refs[i].kind === 'b')) return { id: road.id, at: [p.x + r.left, p.y + r.top] };
        }
      }
      return null;
    }, kind);
  for (const [kind, dx, dy] of [['shape', 30, -20], ['end', -25, 25], ['surface', 20, 15]]) {
    const t = await target(kind);
    expect(!!t, `${kind}: sichtbarer Griff`).toBeTruthy();
    await app.ev((id) => window.__streetlab.editor.select(id), t.id);
    await app.settled();
    const before = await app.project();
    const a = { x: Math.round(t.at[0]), y: Math.round(t.at[1]) };
    await dragPx(app, a, { x: a.x + dx, y: a.y + dy }, { steps: 30 });
    expect(sameDoc(await app.project(), before, 1e-7), `${kind}: Zug wirkt`).not.toBe(null);
    await app.expectHealthy(`${kind}: `);
  }
  const ms = await app.ev(() => {
    cancelAnimationFrame(window.__streetlab.__raf);
    return window.__streetlab.__ms;
  });
  expect(ms.length, 'Bilder während der Züge gerechnet').toBeGreaterThan(10);
  const sorted = [...ms].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  expect(median, `Bauzeit je Bild (Median, ms; Werte ${sorted.slice(-5).map((x) => x.toFixed(1)).join(', ')})`).toBeLessThan(50);
});

test('Zoom 15: Treffer und Griffe funktionieren noch', { project: scene([road('A', 'Lang', [[-300, 0], [-100, 0], [300, 0]])], { view: { center: ll(0, 0), zoom: 15 } }) }, async ({ app, expect }) => {
  expect(Math.abs((await app.ev(() => window.__streetlab.map.getZoom())) - 15) < 1e-9, 'Zoom 15').toBeTruthy();
  // Klick auf die Fahrbahnmitte (9 px breite Straße) wählt sie
  await pick(app, -200, 0.5);
  expect((await sel(app)).id, 'Treffer bei Zoom 15').toBe('A');
  const v = await rendered(app, 'edit-vertices');
  expect(v.length, 'Griffe: zwei Enden und ein Stützpunkt').toBe(3);
  expect((await rendered(app, 'width-handles')).length, 'Breiten-Griffe da').toBe(7);
  // Ende ziehen
  await dragM(app, [-300, 0], [-280, -60]);
  let n = await netM(app);
  expect(near(n.corridors.A.A, [-280, -60], 2), `Ende gezogen ${fmt(n.corridors.A.A)}`).toBeTruthy();
  // Stützpunkt ziehen
  await dragM(app, [-100, 0], [-120, 40]);
  n = await netM(app);
  expect(near(n.corridors.A.shape[0], [-120, 40], 2), `Stützpunkt gezogen ${fmt(n.corridors.A.shape[0])}`).toBeTruthy();
  // Straße verschieben (auf der Fläche, nicht am Griff)
  const before = n;
  await dragM(app, [200, 9.5], [200, 49.5]);
  n = await netM(app);
  expect(near(n.corridors.A.shape[0], [before.corridors.A.shape[0][0], before.corridors.A.shape[0][1] + 40], 2), 'Straße verschoben').toBeTruthy();
  // Kreuzungsfläche wählt den Knoten
  await app.key('Escape');
  await app.setProject(scene([road('A', 'Lang', [[-300, 0], [0, 0], [300, 0]]), road('B', 'Quer', [[0, -250], [0, 0], [0, 250]])], { view: { center: ll(0, 0), zoom: 15 } }));
  await jump(app, 0, 0, 15);
  await pick(app, 1, 1);
  expect(!!(await sel(app)).node, 'Kreuzung bei Zoom 15 getroffen').toBeTruthy();
  await app.expectHealthy();
});

test('Projekt-Inspektor „Straßen · N“: Eintrag wählt und zoomt, Bauwerk und Breite', {
  project: scene([road('A', 'Achse', [[-50, 0], [50, 0]]), road('U', 'Überführung', [[-20, -60], [-20, -20], [-20, 20], [-20, 60]], haupt('u'), { structures: [{ kind: 'bridge', layer: 1, from: 1, to: 2 }] }), road('K', 'Kleiner Weg', [[60, 60], [90, 80]], [S('kw', 'sidewalk', 3)])]),
}, async ({ app, page, expect }) => {
  expect(await page.locator('#panel section.group h3').first().textContent(), 'Überschrift').toBe('Straßen · 3');
  const items = roadList(page);
  expect(await items.count(), 'drei Einträge').toBe(3);
  const rows = await items.evaluateAll((ls) => ls.map((l) => [l.children[0].textContent, l.children[1].textContent]));
  expect(rows, 'Name, Bauwerk, Gesamtbreite').toEqual([
    ['Achse', '15,00 m'],
    ['Überführung · Brücke', '15,50 m'],
    ['Kleiner Weg', '3,00 m'],
  ]);
  const right = await items.nth(1).evaluate((l) => [l.children[1].getBoundingClientRect().right, l.getBoundingClientRect().right]);
  expect(right[1] - right[0] < 24, `Breite rechtsbündig (${right.map(Math.round)})`).toBeTruthy();
  // Klick: wählt und zoomt auf die Straße
  const expected = await app.ev(() => {
    const S = window.__streetlab;
    const r = S.store.road('K');
    const lng = r.points.map((p) => p[0]), lat = r.points.map((p) => p[1]);
    const cam = S.map.cameraForBounds([[Math.min(...lng), Math.min(...lat)], [Math.max(...lng), Math.max(...lat)]], { padding: 120, maxZoom: 19 });
    return { zoom: cam.zoom, center: [cam.center.lng, cam.center.lat] };
  });
  await items.nth(2).click();
  await app.settled();
  expect((await sel(app)).id, 'Eintrag wählt die Straße').toBe('K');
  const view = await app.ev(() => ({ zoom: window.__streetlab.map.getZoom(), center: window.__streetlab.map.getCenter().toArray() }));
  expect(Math.abs(view.zoom - expected.zoom) < 1e-6, `Zoom ${view.zoom} wie fitBounds ${expected.zoom}`).toBeTruthy();
  expect(near(xy(view.center), xy(expected.center), 0.05), 'Mitte auf der Straße').toBeTruthy();
  expect(view.zoom, 'herangezoomt').toBeGreaterThan(17.6);
  expect(await page.locator('#panel .title-input').inputValue(), 'Inspektor zeigt die Straße').toBe('Kleiner Weg');
  // zurück zur Liste, Brücke wählen
  await page.locator('#panel button.back').click();
  await app.settled();
  await roadList(page).filter({ hasText: 'Überführung' }).click();
  await app.settled();
  expect((await sel(app)).id).toBe('U');
  expect(await page.locator('[data-action=structure] button.on').getAttribute('data-value'), 'Inspektor: Brücke').toBe('bridge');
  const b = await app.ev(() => window.__streetlab.map.getBounds().toArray());
  const inView = (p) => p[0] >= b[0][0] && p[0] <= b[1][0] && p[1] >= b[0][1] && p[1] <= b[1][1];
  expect([ll(-20, -60), ll(-20, 60)].every(inView), 'ganze Straße im Bild').toBeTruthy();
});

test('Neuladen nach jedem Zug zeigt die Endlage', { project: undoScene() }, async ({ app, expect }) => {
  const steps = [
    ['freies Ende', 'E', [-10, 31], [0, 30], [6, 40]],
    ['Knoten', 'A', [15, 4], [30, 0], [34, -6]],
    ['Stützpunkt', 'A', [15, 4], [-10, 5], [-8, 15]],
    ['Mittelpunkt', 'A', [15, 4], [-25, 2.5], [-28, -6]],
    ['ganze Straße', 'A', [15, 4], [15, 4], [18, -5]],
    ['Breite', 'A', [15, 4], null, null],
  ];
  for (const [what, id, at, from, to] of steps) {
    await app.setProject(undoScene());
    await pick(app, ...at);
    expect((await sel(app)).id, `${what}: gewählt`).toBe(id);
    let a = from, b = to;
    if (!a) {
      const h = (await rendered(app, 'width-handles')).find((f) => f.k === -1);
      a = h.m;
      b = [h.m[0], h.m[1] + 2];
    }
    const start = await app.project();
    await dragM(app, a, b, { steps: 15 });
    const end = await app.project();
    expect(sameDoc(end, start, 1e-7), `${what}: Zug wirkt`).not.toBe(null);
    await app.reload();
    expect(await app.project(), `${what}: nach Neuladen Endlage`).toEqual(end);
    expect(await app.saveState(), `${what}: gespeichert`).toBe('saved');
    const n = await netM(app);
    const r = await app.ev(() => window.__streetlab.store.project.roads.length);
    expect(r, `${what}: alle Straßen gezeichnet`).toBe(n.corridorCount);
    await app.expectHealthy(`${what}: `);
  }
});

test('Gerade Straße aus zwei Punkten: Mittelgriff unter dem mittleren Breiten-Griff', { project: scene([road('A', 'Kurz', [[-50, 0], [50, 0]])]) }, async ({ app, page, expect }) => {
  await pick(app, -30, 1);
  const w = (await rendered(app, 'width-handles')).find((f) => f.k === 2);
  const mid = await rendered(app, 'edit-midpoints');
  expect(near(w.m, mid[0].m, 0.05), 'Mittelpunkt und Breiten-Griff k=2 liegen aufeinander').toBeTruthy();
  const before = await netM(app);
  const d0 = await depth(app);
  const a = await P(app, 0, 0);
  const b = await P(app, 0, -1.5);
  await dragPx(app, a, b, { steps: 10 });
  const after = await netM(app);
  // danach ohne Taste weiterbewegen: nichts darf mehr folgen
  await app.move(20, -20, 10);
  await app.settled();
  const later = await netM(app);
  expect(sameDoc(later.raw, after.raw), 'nach dem Loslassen folgt nichts mehr der Maus').toBe(null);
  expect((await depth(app)) - d0, 'genau ein Schritt').toBe(1);
  const changedWidth = JSON.stringify(after.corridors.A.cross) !== JSON.stringify(before.corridors.A.cross);
  const changedShape = after.corridors.A.shape.length !== before.corridors.A.shape.length;
  expect(changedWidth !== changedShape, `entweder Breite oder Stützpunkt (Breite: ${changedWidth}, Stützpunkt: ${changedShape})`).toBeTruthy();
  await app.expectHealthy();
});
