// Freie Straßenenden (Sackgasse): runder Abschluss, Schalter gerade/Wendehammer, Anschluss, Import-Naht, Simulation.
import { ll, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- Hilfen

const P = '#panel';
const CURB = '#ece4d8';
/** Fahrbahn und Seitenräume (Typen der Flächen) */
const DRIVE = new Set(['drive', 'bus', 'tram', 'bike', 'parking']);

let sid = 0;
const strip = ([type, width, dir = 1]) => ({ id: `s${++sid}`, type, width, dir, lineRight: 'auto' });
// Vorlagen (src/model.ts PRESETS)
const NARROW = [['sidewalk', 2.5], ['drive', 3.0, -1], ['drive', 3.0, 1], ['sidewalk', 2.5]];
const WIDE = [['sidewalk', 2.5], ['parking', 2], ['bike', 1.85, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['bike', 1.85, 1], ['parking', 2], ['sidewalk', 2.5]];
const AVENUE = [['sidewalk', 3.0], ['green', 2.5], ['drive', 3.25, -1], ['median', 3.0], ['drive', 3.25, 1], ['green', 2.5], ['sidewalk', 3.0]];
const COUNTRY_BIKE = [['green', 1.5], ['drive', 3.5, -1], ['drive', 3.5, 1], ['green', 2.0], ['bike', 1.5, -1], ['bike', 1.5, 1], ['green', 1.0]];
const FOOTWAY = [['sidewalk', 3.0]];

/**
 * Projektdatei aus Straßen in Metern: { id, pts: [[x, y] …], profile, osm?, ends?: { a?, b? } }.
 * Gleiche Endlage = gleicher Knoten; ends setzt Knotenfelder (osm, cap).
 */
function doc(roads, extra = {}) {
  const nodes = {}, corridors = {};
  const nodeAt = (p, fields = {}) => {
    const key = p.join(',');
    let n = Object.values(nodes).find((x) => x.key === key);
    if (!n) n = nodes[`n${Object.keys(nodes).length + 1}`] = { key, id: `n${Object.keys(nodes).length + 1}`, pos: ll(...p) };
    Object.assign(n, fields);
    return n.id;
  };
  for (const r of roads) {
    const a = nodeAt(r.pts[0], r.ends?.a), b = nodeAt(r.pts[r.pts.length - 1], r.ends?.b);
    corridors[r.id] = {
      id: r.id,
      name: r.id,
      a,
      b,
      shape: r.pts.slice(1, -1).map((p) => ll(...p)),
      cross: [{ at: 0, profile: r.profile.map(strip) }],
      smooth: true,
      ...(r.osm ? { osm: r.osm } : {}),
      ...(r.structures ? { structures: r.structures } : {}),
    };
  }
  for (const n of Object.values(nodes)) delete n.key;
  return { format: 'streetlab', schema: 3, name: 'Sackgasse', basemap: 'none', view: { center: ll(0, 0), zoom: 17.6 }, net: { nodes, corridors }, ...extra };
}

/** Features aller Kartenquellen einer Art, Ringe in Metern */
const mapFeatures = (app, kind) =>
  app
    .ev(async (kind) => {
      const S = window.__streetlab;
      const out = [];
      for (const id of Object.keys(S.map.getStyle().sources).sort()) {
        if (!id.startsWith(kind + '-')) continue;
        const d = await S.map.getSource(id).getData();
        for (const f of d.features ?? []) if (f.geometry.type === 'Polygon') out.push({ props: f.properties, ring: f.geometry.coordinates[0] });
      }
      return out;
    }, kind)
    .then((list) => list.map((f) => ({ ...f, pts: f.ring.map(xy) })));

const inside = ([x, y], r) => {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
const typeOf = (f) => f.props.kind ?? f.props.type;
/** Flächentypen an einem Punkt (Meter) */
const typesAt = (surf, p) => [...new Set(surf.filter((f) => inside(p, f.pts)).map(typeOf))].sort();
/** im Bild gezeichnete Flächen an einem Punkt (Meter) */
const renderedAt = async (app, p) => {
  const q = await app.px(...p);
  return app.ev((q) => {
    const m = window.__streetlab.map;
    const r = document.getElementById('map').getBoundingClientRect();
    return [...new Set(m.queryRenderedFeatures([q.x - r.left, q.y - r.top]).filter((f) => f.layer.id.startsWith('surfaces-')).map((f) => f.properties.kind ?? f.properties.type))].sort();
  }, q);
};
const capsOf = (surf) => surf.filter((f) => f.props.cap);
const maxX = (fs) => Math.max(-Infinity, ...fs.flatMap((f) => f.pts.map((p) => p[0])));
const minX = (fs) => Math.min(Infinity, ...fs.flatMap((f) => f.pts.map((p) => p[0])));
/** Querschnittsbreite links/rechts der Linie (wie model.ts leftEdge) */
function edges(profile) {
  const total = profile.reduce((s, x) => s + x.width, 0);
  const core = profile.map((s, i) => (['drive', 'bus', 'tram'].includes(s.type) ? i : -1)).filter((i) => i >= 0);
  if (!core.length) return [total / 2, -total / 2];
  let first = core[0], last = core[core.length - 1];
  while (first > 0 && DRIVE.has(profile[first - 1].type)) first--;
  while (last < profile.length - 1 && DRIVE.has(profile[last + 1].type)) last++;
  let before = 0, block = 0;
  profile.forEach((s, i) => (i < first ? (before += s.width) : i <= last ? (block += s.width) : 0));
  return [before + block / 2, before + block / 2 - total];
}

const undoLen = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const netOf = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}
async function ui(app, sel) {
  await app.page.locator(sel).click();
  await app.settled();
}
async function undo(app) {
  await app.ev(() => document.activeElement?.blur?.());
  await app.undo();
}
async function redo(app) {
  await app.ev(() => document.activeElement?.blur?.());
  await app.redo();
}
const selectRoad = (app, id) => app.ev((id) => window.__streetlab.editor.select(id), id).then(() => app.settled());

/**
 * Prüft ein rundes Ende bei x = xe (Straße entlang der x-Achse, Ende zeigt in Richtung dir):
 * Ecken des alten Rechtecks frei, Mitte des Bogens Fahrbahn, davor Gehweg, dahinter nichts.
 */
async function expectRound(app, expect, surf, xe, dir, [left, right], note) {
  const back = (d) => xe - dir * d;
  for (const y of [left - 0.3, right + 0.3]) {
    expect(typesAt(surf, [back(0.3), y]), `${note}: Ecke (${y.toFixed(1)}) frei`).toEqual([]);
  }
  expect(typesAt(surf, [xe + dir * 0.5, 0]), `${note}: hinter dem Ende nichts`).toEqual([]);
  const caps = capsOf(surf).filter((f) => f.pts.some((p) => Math.abs(p[0] - xe) < 15));
  expect(caps.length, `${note}: Bogenflächen`).toBeGreaterThan(0);
  const core = caps.find((f) => typeOf(f) === 'drive');
  expect(!!core, `${note}: Fahrbahn im Bogen`).toBe(true);
  // Mitte des Bogens: Fahrbahn
  const front = dir > 0 ? maxX([core]) : minX([core]);
  expect(typesAt(surf, [front - dir * 1, 0]), `${note}: Bogenmitte Fahrbahn`).toContain('drive');
  return { front, caps };
}

// ---------------------------------------------------------------- Zeichnen

test('Gezeichnete Straße: beide Enden rund, Markierungen enden vor dem Bogen', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const [c] = await app.corridors();
  const xa = c.points[0][0], xb = c.points[c.points.length - 1][0];
  const prof = (await app.view()).roads[0].profile;
  const lr = edges(prof);
  const surf = await mapFeatures(app, 'surfaces');
  const A = await expectRound(app, expect, surf, xa, -1, lr, 'Anfang');
  const B = await expectRound(app, expect, surf, xb, 1, lr, 'Ende');
  // Gehweg läuft vor der Fahrbahn herum
  expect(typesAt(surf, [xb - 0.5, 0]), 'Gehweg vor dem Bogen').toEqual(['sidewalk']);
  expect(typesAt(surf, [xa + 0.5, 0]), 'Gehweg vor dem Bogen (Anfang)').toEqual(['sidewalk']);
  // Parkstreifen enden vor dem Bogen
  const parking = surf.filter((f) => typeOf(f) === 'parking');
  // Bogenbeginn (Bogenflächen reichen 0,1 m ins gerade Stück)
  const s0b = Math.min(...B.caps.map((f) => minX([f]))) + 0.1;
  const s0a = Math.max(...A.caps.map((f) => maxX([f]))) - 0.1;
  expect(maxX(parking), 'Parken endet vor dem Bogen').toBeLessThanOrEqual(s0b + 0.05);
  expect(minX(parking), 'Parken endet vor dem Bogen (Anfang)').toBeGreaterThanOrEqual(s0a - 0.05);
  // Markierungen (außer Bordstein) enden vor dem Bogen
  const marks = (await mapFeatures(app, 'markings')).filter((f) => f.props.color !== CURB && f.props.roadId === c.id);
  expect(maxX(marks), 'Markierungen enden vor dem Bogen').toBeLessThanOrEqual(s0b + 0.05);
  expect(minX(marks), 'Markierungen enden vor dem Bogen (Anfang)').toBeGreaterThanOrEqual(s0a - 0.05);
  // Bordstein läuft im Bogen mit
  const curbs = (await mapFeatures(app, 'markings')).filter((f) => f.props.color === CURB && f.props.cap);
  expect(curbs.length, 'Bordstein im Bogen').toBeGreaterThan(0);
  // im Bild: Ecke frei, Bogenmitte Fahrbahn
  await jump(app, xb - 4, 0, 20);
  expect(await renderedAt(app, [xb - 0.3, lr[0] - 0.3]), 'gezeichnet: Ecke frei').toEqual([]);
  expect(await renderedAt(app, [B.front - 1, 0]), 'gezeichnet: Bogenmitte').toContain('drive');
  expect(await renderedAt(app, [xb - 0.5, 0]), 'gezeichnet: Gehweg vorn').toEqual(['sidewalk']);
  await app.expectHealthy();
  app.record('bogen', [A.front.toFixed(2), B.front.toFixed(2)]);
});

test('Anschluss an ein Ende: dort kein Bogen; Rückgängig und Löschen: wieder rund', async ({ app, page, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const [c] = await app.corridors();
  const xb = c.points[c.points.length - 1][0];
  const lr = edges((await app.view()).roads[0].profile);
  const capsNear = async (x, y) => capsOf(await mapFeatures(app, 'surfaces')).filter((f) => f.pts.some((p) => Math.hypot(p[0] - x, p[1] - y) < 12));
  expect((await capsNear(xb, 0)).length, 'vorher rund').toBeGreaterThan(0);
  // zwei Straßen ab dem Ende: T-Kreuzung
  await app.draw([[xb, 0], [xb, 50]]);
  await app.draw([[xb, 0], [xb, -50]]);
  const nodes = await app.nodes();
  expect(nodes.filter((n) => n.arms === 3).length, 'Kreuzung mit drei Armen').toBe(1);
  expect((await capsNear(xb, 0)).length, 'an der Kreuzung kein Bogen').toBe(0);
  expect(typesAt(await mapFeatures(app, 'surfaces'), [xb, 0]).length, 'Kreuzungsfläche vorhanden').toBeGreaterThan(0);
  // die neuen freien Enden der Querstraße sind rund
  expect((await capsNear(xb, 50)).length, 'Querstraße oben rund').toBeGreaterThan(0);
  expect((await capsNear(xb, -50)).length, 'Querstraße unten rund').toBeGreaterThan(0);
  await app.expectHealthy('Kreuzung: ');
  await undo(app);
  expect((await capsNear(xb, 0)).length, 'Rückgängig: Verlängerung, kein Bogen').toBe(0);
  await undo(app);
  expect((await capsNear(xb, 0)).length, 'Rückgängig: wieder rund').toBeGreaterThan(0);
  await redo(app);
  await redo(app);
  expect((await capsNear(xb, 0)).length, 'Wiederholen: kein Bogen').toBe(0);
  // Querstraßen löschen
  for (const r of (await app.corridors()).filter((r) => Math.abs(r.points[0][0] - xb) < 1 && Math.abs(r.points[r.points.length - 1][0] - xb) < 1)) {
    await selectRoad(app, r.id);
    await app.key('Delete');
  }
  expect((await app.corridors()).length, 'Querstraßen gelöscht').toBe(1);
  expect((await capsNear(xb, 0)).length, 'nach Löschen wieder rund').toBeGreaterThan(0);
  const surf = await mapFeatures(app, 'surfaces');
  expect(typesAt(surf, [xb - 0.3, lr[0] - 0.3]), 'Ecke wieder frei').toEqual([]);
  // Durchgangsknoten (zweite Straße als Verlängerung): kein Bogen
  await app.draw([[xb, 0], [xb + 50, 0]]);
  expect((await capsNear(xb, 0)).length, 'Verlängerung: kein Bogen am Übergang').toBe(0);
  expect((await capsNear(xb + 50, 0)).length, 'Verlängerung: neues Ende rund').toBeGreaterThan(0);
  await app.expectHealthy('Verlängerung: ');
  expect(page.isClosed(), 'Seite offen').toBe(false);
});

test('Schalter Ende: gerade, Wendehammer, rund — je ein Undo-Schritt, bleibt nach Neuladen', async ({ app, page, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const [c] = await app.corridors();
  const xb = c.points[c.points.length - 1][0];
  const lr = edges((await app.view()).roads[0].profile);
  const net0 = await netOf(app);
  const nodeB = net0.corridors[c.id].b;
  await selectRoad(app, c.id);
  expect(await page.locator(`${P} [data-action=cap-a] button`).count(), 'Schalter am Anfang').toBe(3);
  expect(await page.locator(`${P} [data-action=cap-b] button.on`).getAttribute('data-value'), 'Ende: rund').toBe('round');
  // gerade
  let n = await undoLen(app);
  await ui(app, `${P} [data-action=cap-b] button[data-value=flat]`);
  expect(await undoLen(app), 'gerade: ein Undo-Schritt').toBe(n + 1);
  expect((await netOf(app)).nodes[nodeB].cap, 'Knoten trägt gerade').toBe('flat');
  let surf = await mapFeatures(app, 'surfaces');
  expect(capsOf(surf).filter((f) => f.pts.some((p) => p[0] > 30)).length, 'gerade: kein Bogen').toBe(0);
  expect(typesAt(surf, [xb - 0.3, lr[0] - 0.3]), 'gerade: Ecke Gehweg').toEqual(['sidewalk']);
  expect(capsOf(surf).filter((f) => f.pts.some((p) => p[0] < -30)).length, 'Anfang bleibt rund').toBeGreaterThan(0);
  await app.expectHealthy('gerade: ');
  // Wendehammer: Wendefläche breiter als die Fahrbahn
  n = await undoLen(app);
  await ui(app, `${P} [data-action=cap-b] button[data-value=turn]`);
  expect(await undoLen(app), 'Wendehammer: ein Undo-Schritt').toBe(n + 1);
  surf = await mapFeatures(app, 'surfaces');
  const core = capsOf(surf).find((f) => typeOf(f) === 'drive' && f.pts.some((p) => p[0] > 30));
  expect(!!core, 'Wendefläche').toBe(true);
  const wide = Math.max(...core.pts.map((p) => p[1]));
  expect(wide, 'Wendefläche breiter als die Fahrbahn').toBeGreaterThan(8.5);
  const cx = core.pts.reduce((m, p) => (p[1] > m[1] ? p : m), core.pts[0])[0];
  expect(typesAt(surf, [cx, 7]), 'Wendefläche seitlich Fahrbahn').toContain('drive');
  expect(maxX(surf.filter((f) => f.props.roadId === c.id)), 'Wendehammer endet am Knoten').toBeLessThanOrEqual(xb + 0.2);
  await app.expectHealthy('Wendehammer: ');
  await jump(app, xb - 10, 0, 19);
  await app.screenshot('wendehammer');
  // Rückgängig: gerade; nochmal: rund
  await undo(app);
  expect((await netOf(app)).nodes[nodeB].cap, 'Rückgängig: gerade').toBe('flat');
  await undo(app);
  expect((await netOf(app)).nodes[nodeB].cap, 'Rückgängig: wieder Standard').toBe(undefined);
  expect(capsOf(await mapFeatures(app, 'surfaces')).filter((f) => f.pts.some((p) => p[0] > 30)).length, 'wieder rund').toBeGreaterThan(0);
  await redo(app);
  expect((await netOf(app)).nodes[nodeB].cap, 'Wiederholen: gerade').toBe('flat');
  // Neuladen behält den Stand
  await app.reload();
  expect((await netOf(app)).nodes[nodeB].cap, 'Neuladen: gerade').toBe('flat');
  expect(await app.saveState(), 'gespeichert').toBe('saved');
  expect(capsOf(await mapFeatures(app, 'surfaces')).filter((f) => f.pts.some((p) => p[0] > 30)).length, 'Neuladen: kein Bogen').toBe(0);
  await selectRoad(app, c.id);
  expect(await page.locator(`${P} [data-action=cap-b] button.on`).getAttribute('data-value'), 'Inspektor: gerade').toBe('flat');
  // zurück auf rund
  await ui(app, `${P} [data-action=cap-b] button[data-value=round]`);
  expect((await netOf(app)).nodes[nodeB].cap, 'rund gesetzt').toBe('round');
  await app.expectHealthy('rund: ');
  // Straßen am Ende: Schalter verschwindet für dieses Ende
  await app.draw([[xb, 0], [xb, 40]]);
  await app.draw([[xb, 0], [xb, -40]]);
  await selectRoad(app, c.id);
  expect(await page.locator(`${P} [data-action=cap-b]`).count(), 'Kreuzung: kein Schalter').toBe(0);
  expect(await page.locator(`${P} [data-action=cap-a]`).count(), 'freies Ende: Schalter').toBe(1);
});

// ---------------------------------------------------------------- Querschnitte

test('Breite Straße mit Gehweg, Radweg und Parken: Streifen enden vor dem Bogen, Gehweg läuft herum', { project: doc([{ id: 'w', pts: [[-70, 0], [70, 0]], profile: WIDE }]) }, async ({ app, expect }) => {
  const prof = (await app.view()).roads[0].profile;
  const lr = edges(prof);
  const surf = await mapFeatures(app, 'surfaces');
  const B = await expectRound(app, expect, surf, 70, 1, lr, 'Ende');
  await expectRound(app, expect, surf, -70, -1, lr, 'Anfang');
  const s0 = Math.min(...B.caps.map((f) => minX([f]))) + 0.1;
  for (const t of ['bike', 'parking']) expect(maxX(surf.filter((f) => typeOf(f) === t && !f.props.cap)), `${t} endet vor dem Bogen`).toBeLessThanOrEqual(s0 + 0.05);
  expect(B.caps.filter((f) => typeOf(f) === 'bike' || typeOf(f) === 'parking').length, 'kein Rad/Parken im Bogen').toBe(0);
  // Gehwege beider Seiten im Bogen, je zur Hälfte
  const walks = B.caps.filter((f) => typeOf(f) === 'sidewalk');
  expect(new Set(walks.map((f) => f.props.stripId)).size, 'Gehweg links und rechts im Bogen').toBe(2);
  // breite Fahrbahn: Ecken abgerundet, vorn gerade
  const core = B.caps.find((f) => typeOf(f) === 'drive');
  const frontPts = core.pts.filter((p) => p[0] > B.front - 0.05);
  expect(Math.max(...frontPts.map((p) => p[1])) - Math.min(...frontPts.map((p) => p[1])), 'gerades Stück vorn').toBeGreaterThan(1.5);
  const marks = (await mapFeatures(app, 'markings')).filter((f) => f.props.color !== CURB);
  expect(maxX(marks), 'Markierungen vor dem Bogen').toBeLessThanOrEqual(s0 + 0.05);
  // Pfeile nicht im Bogen (Pfeile sind Markierungen)
  expect(marks.filter((f) => f.pts.some((p) => p[0] > s0 + 0.05 || p[0] < -s0 - 0.05)).length, 'keine Markierung im Bogen').toBe(0);
  await app.expectHealthy();
  await jump(app, 58, 0, 19.3);
  await app.screenshot('breit');
});

test('Mittelinsel, ungleiche Seiten und Fußweg: sauber, ohne Regelverstoß', {
  project: doc([
    { id: 'allee', pts: [[-70, 0], [70, 0]], profile: AVENUE },
    { id: 'land', pts: [[-70, -60], [70, -60]], profile: COUNTRY_BIKE },
    { id: 'fuss', pts: [[-70, 60], [70, 60]], profile: FOOTWAY },
  ]),
}, async ({ app, expect }) => {
  const surf = await mapFeatures(app, 'surfaces');
  const of = (id) => surf.filter((f) => f.props.roadId === id);
  // Mittelinsel endet mit Nase vor dem Bogen
  const allee = of('allee');
  const caps = capsOf(allee).filter((f) => f.pts.some((p) => p[0] > 0));
  const s0 = Math.min(...caps.map((f) => minX([f])));
  expect(maxX(allee.filter((f) => typeOf(f) === 'median' && f.props.color !== '#3f4145')), 'Mittelinsel endet vor dem Bogen').toBeLessThan(s0 - 1);
  expect(caps.filter((f) => typeOf(f) === 'green').length, 'Grün läuft herum (je Seite)').toBe(2);
  // ungleiche Seiten: Radweg läuft im Bogen aus, keine Lücke zwischen Fahrbahn und Gehweg
  const land = capsOf(of('land')).filter((f) => f.pts.some((p) => p[0] > 0));
  expect(land.some((f) => typeOf(f) === 'bike'), 'Radweg im Bogen').toBe(true);
  const xe = maxX(land);
  expect(xe, 'Ende am Knoten').toBeLessThanOrEqual(70.2);
  // Fußweg: Halbkreis aus Gehweg
  const fuss = capsOf(of('fuss')).filter((f) => f.pts.some((p) => p[0] > 0));
  expect(fuss.map(typeOf), 'Fußweg rund').toEqual(['sidewalk']);
  expect(typesAt(surf, [69.7, 60 + 1.2]), 'Fußweg: Ecke frei').toEqual([]);
  expect(typesAt(surf, [69, 60]), 'Fußweg: Mitte Gehweg').toEqual(['sidewalk']);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Import, Bauwerke

test('Import-Naht bleibt gerade, echte OSM-Sackgasse rund, Brückenende unverändert', {
  project: doc([
    // importiert: Ende a echter OSM-Knoten, Ende b Naht (ohne OSM-ID)
    { id: 'osm', pts: [[-70, 0], [70, 0]], profile: NARROW, osm: [4711], ends: { a: { osm: 1001 } } },
    // Brücke bis zum Ende b
    { id: 'bruecke', pts: [[-70, -50], [0, -50], [70, -50]], profile: NARROW, structures: [{ kind: 'bridge', layer: 1, from: 0.5, to: 1 }] },
  ]),
}, async ({ app, page, expect }) => {
  const surf = await mapFeatures(app, 'surfaces');
  const caps = (id, side) => capsOf(surf).filter((f) => f.props.roadId === id && f.pts.some((p) => (side > 0 ? p[0] > 0 : p[0] < 0)));
  expect(caps('osm', -1).length, 'OSM-Sackgasse rund').toBeGreaterThan(0);
  expect(caps('osm', 1).length, 'Import-Naht gerade').toBe(0);
  expect(caps('bruecke', 1).length, 'Brückenende ohne Bogen').toBe(0);
  expect(caps('bruecke', -1).length, 'anderes Ende rund').toBeGreaterThan(0);
  await app.expectHealthy();
  // Inspektor zeigt die Naht als gerade; rund lässt sich wählen
  await selectRoad(app, 'osm');
  expect(await page.locator(`${P} [data-action=cap-b] button.on`).getAttribute('data-value'), 'Naht: gerade').toBe('flat');
  expect(await page.locator(`${P} [data-action=cap-a] button.on`).getAttribute('data-value'), 'Sackgasse: rund').toBe('round');
  await ui(app, `${P} [data-action=cap-b] button[data-value=round]`);
  expect(capsOf(await mapFeatures(app, 'surfaces')).filter((f) => f.props.roadId === 'osm' && f.pts.some((p) => p[0] > 0)).length, 'Naht auf rund gestellt').toBeGreaterThan(0);
  // Brückenende: kein Schalter
  await selectRoad(app, 'bruecke');
  expect(await page.locator(`${P} [data-action=cap-b]`).count(), 'Brückenende ohne Schalter').toBe(0);
  expect(await page.locator(`${P} [data-action=cap-a]`).count(), 'freies Ende mit Schalter').toBe(1);
});

// ---------------------------------------------------------------- Simulation

test('Simulation an offenen Zufahrten: gleich mit rundem und geradem Ende', {
  project: doc([
    { id: 'h1', pts: [[-80, 0], [0, 0]], profile: NARROW },
    { id: 'h2', pts: [[0, 0], [80, 0]], profile: NARROW },
    { id: 'quer', pts: [[0, 0], [0, 80]], profile: NARROW },
  ]),
}, async ({ app, expect }) => {
  // T-Kreuzung (Hauptstraße am Knoten geteilt)
  const nodes = await app.nodes();
  const ends = nodes.filter((n) => n.arms === 1);
  expect(ends.length, 'drei offene Enden').toBe(3);
  const run = () =>
    app.ev(async () => {
      const S = window.__streetlab;
      const [{ RoadRenderer }, { buildNetwork }, { Simulation }] = await Promise.all([import('/src/render.ts'), import('/src/network.ts'), import('/src/sim.ts')]);
      const p = S.store.project;
      const built = new RoadRenderer().build(p.roads, p.junctions);
      const net = buildNetwork(p, built.junctions);
      const sim = new Simulation(net);
      sim.flow = 600;
      const trace = [];
      for (let i = 0; i < 1500; i++) {
        sim.step(0.1);
        if (i % 100 === 99) trace.push(sim.vehicles.map((v) => `${v.id}:${v.track.id}:${v.s.toFixed(3)}`).join('|'));
      }
      const caps = built.surfaces.features.filter((f) => f.properties.cap).length;
      return { trace, arrived: sim.stats().arrived, entries: [...net.nodes.values()].filter((n) => n.kind === 'end').length, caps };
    });
  const round = await run();
  expect(round.caps, 'runde Enden gezeichnet').toBeGreaterThan(0);
  expect(round.entries, 'Zufahrten').toBe(3);
  expect(round.trace.at(-1).length, 'Fahrzeuge unterwegs').toBeGreaterThan(0);
  // alle Enden gerade
  await app.ev((ids) => window.__streetlab.store.edit((net) => ids.forEach((id) => window.__streetlab.net.setNodeCap(net, id, 'flat'))), ends.map((n) => n.id));
  await app.settled();
  const flat = await run();
  expect(flat.caps, 'gerade: keine Bögen').toBe(0);
  expect(flat.entries, 'gleiche Zufahrten').toBe(round.entries);
  expect(flat.trace, 'gleiche Fahrten').toEqual(round.trace);
  expect(flat.arrived, 'gleich viele angekommen').toBe(round.arrived);
  // Wendehammer ebenso
  await app.ev((ids) => window.__streetlab.store.edit((net) => ids.forEach((id) => window.__streetlab.net.setNodeCap(net, id, 'turn'))), ends.map((n) => n.id));
  await app.settled();
  const turn = await run();
  expect(turn.trace, 'Wendehammer: gleiche Fahrten').toEqual(round.trace);
  await app.expectHealthy();
  app.record('angekommen', round.arrived);
});
