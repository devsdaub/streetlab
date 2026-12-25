// Kreisverkehr mit anderen Werkzeugen: Zeichnen, Kurve, Ziehen, Löschen, Teilen, Bauwerk, Import, Export, Palette.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, hashSeed, ll, test, xy } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';

// Edge öffnet für Downloads kurz eigene Ziele; deren Schließen ist kein Testfehler
process.on('unhandledRejection', (e) => {
  if (e?.name === 'TargetClosedError') return;
  throw e;
});

// ---------------------------------------------------------------- Szenen

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
const prof = (k) => [S(`${k}1`, 'sidewalk', 2.5), S(`${k}2`, 'drive', 3.25, -1), S(`${k}3`, 'drive', 3.25), S(`${k}4`, 'sidewalk', 2.5)];
const road = (id, pts, profile = prof(id)) => ({ id, name: id, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: true });
/** Schlüssel alter Projekte: Koordinaten */
const jkey = (x, y) => ll(x, y).map((v) => v.toFixed(8)).join(',');
const scene = (roads, { zoom = 18, center = [0, 0], junctions } = {}) => ({ version: 1, name: 'Kreisel-Kombi', view: { center: ll(...center), zoom }, roads, ...(junctions ? { junctions } : {}) });

const cross = (extra = {}) => ({ kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: true, control: 'stoplines', rbRadius: 15, rbLane: 6.5, rbLanes: 1, ...extra });
const rbSet = (extra = {}) => cross({ kind: 'roundabout', control: 'none', stopLines: false, rbRadius: 20, ...extra });

/** Kreuzung mit vier Armen um (cx, 0), Armlänge len */
const four = (len = 60, cx = 0, k = '') => [road(`quer${k}`, [[cx - len, 0], [cx, 0], [cx + len, 0]]), road(`laengs${k}`, [[cx, -len], [cx, 0], [cx, len]])];
/** 4-armiger Kreisverkehr r 20, Kreisfahrbahn 7, zwei Streifen (Einstellungen prüfbar) */
const RB = () => rbSet({ rbRadius: 20, rbLane: 7, rbLanes: 2, radius: 7 });
const rbScene = (extra = {}) => scene(four(60), { junctions: { [jkey(0, 0)]: RB() }, ...extra });
/** T-Kreuzung um (0, 0) */
const tee = () => scene([road('quer', [[-60, 0], [0, 0], [60, 0]]), road('stich', [[0, 0], [0, -60]])]);

const TOAST_LIFT = 'Kreuzung aufgelöst: die Straßen kreuzen jetzt ohne Knoten';
const GREEN = '#5f7046';
const MINI_ISLAND = '#e9e4d8';

// ---------------------------------------------------------------- Hilfen

const dist = (p, x = 0, y = 0) => Math.hypot(p[0] - x, p[1] - y);
/** Knoten bei (x, y) */
async function nodeAt(app, x = 0, y = 0, tol = 0.5) {
  const ns = await app.nodes();
  const n = ns.map((n) => ({ ...n, d: dist(app.xy(n.pos), x, y) })).sort((a, b) => a.d - b.d)[0];
  return n && n.d < tol ? n : null;
}
const junction = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes[id]?.junction ?? null)), id);
const netJson = (app) => app.ev(() => JSON.stringify(window.__streetlab.store.project.net));
const getNet = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
const undoLen = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const selectedNode = (app) => app.ev(() => window.__streetlab.editor.selectedNode);
const selectedRoad = (app) => app.ev(() => window.__streetlab.editor.selectedId);
const info = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.editor.getInfo(id) ?? null)), id);
/** Arme je Straßenzug-Ende am Knoten */
const armCount = (net, id) => Object.values(net.corridors).reduce((k, c) => k + (c.a === id) + (c.b === id), 0);
/** Punkte eines Straßenzugs in Metern */
const ptsOf = (net, c) => [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos].map(xy);
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
};
/** Straßenzug, dessen Mittellinie dem Punkt am nächsten liegt */
const corridorAt = (net, x, y) => {
  let best = null;
  for (const c of Object.values(net.corridors)) {
    const P = ptsOf(net, c);
    const d = Math.min(...P.slice(1).map((q, i) => segDist([x, y], P[i], q)));
    if (!best || d < best.d) best = { c, d };
  }
  return best && best.d < 3 ? best.c : null;
};

/** Netz, Darstellungsregeln (checkRender liefert { errs, built }), keine Browserfehler */
async function healthy(app, expect, note = '') {
  expect((await app.checkNet()).slice(0, 5), `${note}Netz-Invarianten`).toEqual([]);
  const r = await app.checkRender();
  expect((r.errs ?? r).slice(0, 5), `${note}Darstellungsregeln`).toEqual([]);
  expect(app.errors.slice(0, 5), `${note}Fehler im Browser`).toEqual([]);
}

/** gebaute Flächen eines Knotens (Darstellung wie in der Karte, Meter) */
async function nodeSurfaces(app, id) {
  const { built } = await app.checkRender();
  return built.surfaces.features
    .filter((f) => f.properties.node === id && f.geometry.type === 'Polygon')
    .map((f) => ({ kind: f.properties.kind ?? null, color: f.properties.color, ring: f.geometry.coordinates[0].map(xy) }));
}
/** alle Kreisflächen (Insel, Mittelinsel) im Bild, je Knoten */
async function islands(app) {
  const { built } = await app.checkRender();
  return built.surfaces.features
    .filter((f) => f.properties.node && (f.properties.kind === 'green' || (f.properties.kind === 'island' && f.properties.color === MINI_ISLAND)))
    .map((f) => {
      const ring = f.geometry.coordinates[0].map(xy);
      const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
      const c = [(Math.max(...xs) + Math.min(...xs)) / 2, (Math.max(...ys) + Math.min(...ys)) / 2];
      return { node: f.properties.node, kind: f.properties.kind, c, r: Math.max(...ring.map((p) => dist(p, ...c))) };
    });
}
/** Mittelpunkt und Radius der bepflanzten Insel eines Knotens */
async function greenOf(app, id) {
  const g = (await islands(app)).filter((x) => x.node === id && x.kind === 'green');
  return g.length === 1 ? g[0] : null;
}
/** Fingerabdruck der Kreuzungsfläche (gerundet) */
const surfSig = (list) => JSON.stringify(list.map((f) => [f.kind, f.ring.map((p) => p.map((v) => Math.round(v * 10) / 10))]));
/** nächster Abstand der Flächen eines Straßenzugs zur Mitte */
async function roadReach(app, roadId, cx = 0, cy = 0) {
  const { built } = await app.checkRender();
  const ds = built.surfaces.features
    .filter((f) => f.properties.roadId === roadId && !f.properties.node && f.geometry.type === 'Polygon')
    .flatMap((f) => f.geometry.coordinates[0].map((p) => dist(xy(p), cx, cy)));
  return ds.length ? Math.min(...ds) : null;
}

/** Toasts ab jetzt mitschreiben (sie verschwinden nach 3,5 s) */
const watchToasts = (app) =>
  app.ev(() => {
    window.__toasts = [];
    const seen = new WeakSet();
    const grab = () => {
      for (const el of document.querySelectorAll('#toasts .toast')) {
        if (seen.has(el)) continue;
        seen.add(el);
        window.__toasts.push({ kind: el.dataset.toast, text: el.querySelector('.toast-text')?.textContent ?? '' });
      }
    };
    grab();
    new MutationObserver(grab).observe(document.body, { subtree: true, childList: true });
  });
const toasts = (app) => app.ev(() => window.__toasts.slice());

/** sichtbare Beschriftung eines Werkzeugs */
const label = (app) => app.ev(() => [...document.querySelectorAll('.snap-label')].find((l) => l.style.display === 'block')?.textContent ?? '');
/** ganze Pixel */
const pxi = async (app, x, y) => {
  const p = await app.px(x, y);
  return { x: Math.round(p.x), y: Math.round(p.y) };
};
/** nach dem Loslassen etwas bewegen: MapLibre beendet das Verschieben erst beim nächsten Ereignis */
async function nudge(app, p) {
  await app.page.mouse.move(p.x + 2, p.y + 1);
  await app.settled();
}
/** Kreisverkehr-Werkzeug: drücken bei a, ziehen nach b (null = nur klicken); Beschriftung vor dem Loslassen */
async function rbDrag(app, a, b) {
  const pa = await pxi(app, ...a);
  const pb = b === null ? pa : await pxi(app, ...b);
  await app.page.mouse.move(pa.x, pa.y, { steps: 2 });
  await app.page.mouse.down();
  if (b !== null) await app.page.mouse.move(pb.x, pb.y, { steps: 8 });
  const seen = await label(app);
  await app.page.mouse.up();
  await nudge(app, pb);
  return seen;
}
/** im Auswahlwerkzeug an (x, y) klicken */
async function pick(app, x, y) {
  if ((await app.mode()) !== 'select') await app.key('Escape');
  await app.click(x, y);
  await app.settled();
}
/** Abschnitt-Ziel wählen (Werkzeug bleibt aktiv) */
async function setBrushTarget(app, target) {
  await app.tool('section');
  await app.page.selectOption('select[data-action=brush-target]', target);
}
/** Abschnitt ziehen entlang der Punkte (Meter); Beschriftung kurz vor dem Loslassen */
async function brush(app, path) {
  const pts = [];
  for (const [x, y] of path) pts.push(await app.px(x, y));
  await app.page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
  await app.page.mouse.down();
  for (const q of pts.slice(1)) await app.page.mouse.move(q.x, q.y, { steps: 8 });
  const l = await label(app);
  await app.page.mouse.up();
  await app.settled();
  return l;
}
/** Knoten im Kreis um (0, 0) außer der Mitte */
const nodesInRing = async (app, r, cx = 0, cy = 0) => (await app.nodes()).map((n) => ({ ...n, d: dist(app.xy(n.pos), cx, cy) })).filter((n) => n.d > 0.5 && n.d < r);
/** Einstellungen, die ein Kreisverkehr behalten muss */
const rbKeep = (j) => j && { kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane, rbLanes: j.rbLanes, radius: j.radius, control: j.control };

/** n Downloads abwarten, die `trigger` auslöst; Inhalt je Dateiname */
async function downloads(app, n, trigger, { timeout = 30000 } = {}) {
  const files = {};
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      app.page.off('download', on);
      reject(new Error(`nur ${Object.keys(files).length} von ${n} Downloads`));
    }, timeout);
    const on = async (d) => {
      try {
        files[d.suggestedFilename()] = readFileSync(await d.path()).toString('utf8');
      } catch (e) {
        files[d.suggestedFilename()] = `FEHLER ${e.message}`;
      }
      if (Object.keys(files).length >= n) {
        clearTimeout(timer);
        app.page.off('download', on);
        resolve();
      }
    };
    app.page.on('download', on);
  });
  await trigger();
  await done;
  return files;
}
/** Fold der Seitenleiste öffnen */
async function fold(app, id) {
  const open = await app.ev((id) => document.querySelector(`#panel details[data-fold="${id}"]`)?.open, id);
  if (!open) await app.page.click(`#panel details[data-fold="${id}"] > summary`);
  await app.settled();
}
/** SVG: Teilpfade je Farbe mit Ausdehnung und Mitte (SVG-Einheiten = m, y nach unten) */
function svgShapes(svg) {
  const out = [];
  for (const m of svg.matchAll(/<path fill="([^"]+)"(?: fill-opacity="[\d.]+")? d="([^"]+)"\/>/g))
    for (const sub of m[2].split('Z').filter(Boolean)) {
      const pts = sub.replace(/^M/, '').split('L').map((s) => s.trim().split(/\s+/).map(Number));
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      out.push({ fill: m[1], n: pts.length, w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys), c: [(Math.max(...xs) + Math.min(...xs)) / 2, (Math.max(...ys) + Math.min(...ys)) / 2] });
    }
  return out;
}
const attrs = (tag) => Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
const sumoNodes = (xml) => [...xml.matchAll(/<node [^>]*\/>/g)].map((m) => attrs(m[0]));
const sumoEdges = (xml) => [...xml.matchAll(/<edge ([^>]*)>([\s\S]*?)<\/edge>/g)].map((m) => ({ ...attrs(m[1]), lanes: [...m[2].matchAll(/<lane [^>]*\/>/g)].map((l) => attrs(l[0])) }));
const sumoConns = (xml) => [...xml.matchAll(/<connection [^>]*\/>/g)].map((m) => attrs(m[0]));

// ---------------------------------------------------------------- Zeichnen

test('D: neuer Arm in den Mittelknoten eines 4-armigen Kreisels → 5 Arme, Einstellungen bleiben, Fläche neu; Rückgängig/Wiederholen/Neuladen', { project: rbScene() }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  expect(n?.arms, 'vier Arme').toBe(4);
  const j0 = await junction(app, n.id);
  const before = await netJson(app);
  const surf0 = await nodeSurfaces(app, n.id);
  expect(surf0.some((f) => f.kind === 'green'), 'Insel vorher').toBe(true);
  const ids0 = { nodes: Object.keys(JSON.parse(before).nodes).sort(), corridors: Object.keys(JSON.parse(before).corridors).sort() };

  await app.draw([[40, 45], [0, 0]]);
  const n5 = await nodeAt(app);
  expect(n5.id, 'derselbe Mittelknoten').toBe(n.id);
  expect(n5.arms, 'fünf Arme').toBe(5);
  expect(await junction(app, n.id), 'Kreisel-Einstellungen unverändert').toEqual(j0);
  expect((await info(app, n.id)).arms.length, 'gebaute Kreuzung mit fünf Armen').toBe(5);
  const surf1 = await nodeSurfaces(app, n.id);
  expect(surfSig(surf1) !== surfSig(surf0), 'Kreisfläche neu gebaut').toBe(true);
  const g = await greenOf(app, n.id);
  expect(!!g && dist(g.c) < 0.3, `Insel in der Mitte ${JSON.stringify(g)}`).toBe(true);
  // neuer Arm endet am Kreis, nicht in der Insel
  const net = await getNet(app);
  const fresh = Object.keys(net.corridors).find((id) => !ids0.corridors.includes(id));
  expect(!!fresh, 'neuer Straßenzug').toBe(true);
  const reach = await roadReach(app, fresh);
  expect(reach, `neuer Arm endet außerhalb der Kreisfahrbahn (${reach?.toFixed(2)} m)`).toBeGreaterThan(19.5);
  await healthy(app, expect);
  const after = await netJson(app);

  await app.undo();
  const u = JSON.parse(await netJson(app));
  expect({ nodes: Object.keys(u.nodes).sort(), corridors: Object.keys(u.corridors).sort() }, 'Rückgängig: gleiche IDs').toEqual(ids0);
  expect(await netJson(app), 'Rückgängig: Netz wie vorher').toBe(before);
  expect((await nodeAt(app)).arms, 'Rückgängig: vier Arme').toBe(4);
  expect(surfSig(await nodeSurfaces(app, n.id)), 'Rückgängig: Fläche wie vorher').toBe(surfSig(surf0));
  await app.redo();
  expect((await nodeAt(app)).arms, 'Wiederholen: fünf Arme').toBe(5);
  expect(await netJson(app), 'Wiederholen: Netz wie nach dem Zeichnen').toBe(after);

  const doc = await app.project();
  await app.reload();
  expect(await app.project(), 'Neuladen behält Stand').toEqual(doc);
  expect((await nodeAt(app)).arms, 'Neuladen: fünf Arme').toBe(5);
  expect(await junction(app, n.id), 'Neuladen: Einstellungen').toEqual(j0);
  await healthy(app, expect, 'nach Neuladen: ');
  app.record('j', j0);
});

test('D: Zeichnen endet auf dem Kreisring (nicht in der Mitte) → schließt am Mittelknoten an, kein Knoten in der Kreisfläche', { project: rbScene() }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  const s0 = await netJson(app);
  // zwei Endpunkte im Ring: 3 m neben dem Ostarm und frei zwischen Ost- und Nordarm; je danach zurück
  const got = [];
  for (const [x, y, what] of [[12, 3, 'neben dem Ostarm'], [10, 10, 'zwischen zwei Armen']]) {
    await app.draw([[45, 40], [x, y]]);
    const inRing = await nodesInRing(app, 20);
    const st = await junction(app, n.id);
    got.push({
      what,
      knotenImRing: inRing.map((k) => `${k.arms} Arm${k.arms > 1 ? 'e' : ''} bei (${app.xy(k.pos).map((v) => v.toFixed(1)).join(', ')})`),
      armeMitte: (await nodeAt(app))?.arms ?? null,
      kreisel: JSON.stringify(rbKeep(st)) === JSON.stringify(rbKeep(j0)),
      netz: (await app.checkNet()).length === 0,
    });
    await app.undo();
    expect(await netJson(app), `${what}: Rückgängig`).toBe(s0);
  }
  // Vorgabe: Ende im Kreis schließt am Mittelknoten an (kein T-Knoten, kein freies Ende im Ring)
  expect(got, 'Ende im Kreisring').toEqual(got.map(({ what }) => ({ what, knotenImRing: [], armeMitte: 5, kreisel: true, netz: true })));
  await healthy(app, expect);
});

test('D: gerade Straße über den Mittelknoten durch den Kreisel → kein doppelter Knoten, Kreisel behält Einstellungen', { project: rbScene() }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  await app.draw([[-40, -40], [40, 40]]);
  const net = await getNet(app);
  const near = Object.values(net.nodes).filter((k) => dist(xy(k.pos)) < 20);
  expect(near.map((k) => k.id), 'genau ein Knoten in der Kreisfläche (der Mittelknoten)').toEqual([n.id]);
  const diag = corridorAt(net, 25, 25);
  expect(!!diag, 'neue Straße vorhanden').toBe(true);
  // die neue Straße läuft nicht ohne Anschluss über den Kreisel
  const crossesFree = Object.values(net.corridors).some((c) => c.a !== n.id && c.b !== n.id && ptsOf(net, c).slice(1).some((q, i, l) => segDist([0, 0], i ? l[i - 1] : ptsOf(net, c)[0], q) < 1));
  expect(crossesFree, 'keine Straße quert den Kreisel ohne Knoten').toBe(false);
  expect((await nodeAt(app)).arms, 'sechs Arme am Kreisel').toBe(6);
  expect(rbKeep(await junction(app, n.id)), 'Kreisel-Einstellungen').toEqual(rbKeep(j0));
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Kurve

test('K: Kurve aus einem Kreisel-Arm heraus und Kurve in den Kreiselknoten → Kreisel bleibt, Armzahl stimmt', { project: rbScene() }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  // 1. aus dem Ende des Ostarms tangential heraus
  await app.tool('curve');
  await app.click(60, 0);
  await app.click(80, 25);
  await app.key('Escape');
  const far = await nodeAt(app, 60, 0);
  expect(far?.arms, 'Kurve hängt am Ende des Ostarms').toBe(2);
  expect((await nodeAt(app)).arms, 'Kreisel weiter vier Arme').toBe(4);
  expect(await junction(app, n.id), 'Kreisel unverändert').toEqual(j0);
  const c1 = await app.counts();
  expect(c1.corridors, 'ein Straßenzug dazu').toBe(5);
  // 2. frei beginnen (Richtung Westen), r 60 m, kommt auf der Diagonale im Mittelknoten an
  await app.tool('curve');
  await app.click(42.43, 17.57);
  await app.click(30, 17.57);
  await app.click(0, 0);
  await app.key('Escape');
  const m = await nodeAt(app);
  expect(m.id, 'derselbe Mittelknoten').toBe(n.id);
  expect(m.arms, 'fünf Arme').toBe(5);
  expect(await junction(app, n.id), 'Kreisel-Einstellungen bleiben').toEqual(j0);
  expect((await info(app, n.id)).arms.length, 'gebaute Arme').toBe(5);
  expect(!!(await greenOf(app, n.id)), 'Insel bleibt').toBe(true);
  expect(await nodesInRing(app, 20), 'kein Knoten in der Kreisfläche').toEqual([]);
  expect((await app.counts()).corridors, 'zwei Kurven dazu').toBe(6);
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Löschen

test('Entf: Arm löschen → 3 Arme, Kreisel bleibt; zweiter Arm → Durchgangsknoten ohne Kreisfläche, Einstellung bleibt am Knoten; Rückgängig je Schritt exakt', { project: rbScene() }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  const s0 = await netJson(app);
  await pick(app, -40, 0);
  expect(!!(await selectedRoad(app)), 'Westarm gewählt').toBe(true);
  await app.key('Delete');
  expect((await nodeAt(app)).arms, 'drei Arme').toBe(3);
  expect(await junction(app, n.id), 'Kreisel-Einstellungen bleiben').toEqual(j0);
  expect((await info(app, n.id)).arms.length, 'gebaute Arme').toBe(3);
  expect(!!(await greenOf(app, n.id)), 'Insel bleibt').toBe(true);
  await healthy(app, expect, '3 Arme: ');
  const s1 = await netJson(app);

  await pick(app, 40, 0);
  await app.key('Delete');
  const two = await nodeAt(app);
  expect(two?.id, 'Knoten bleibt (Einstellung verhindert das Zusammenfügen)').toBe(n.id);
  expect(two.arms, 'zwei Arme').toBe(2);
  // Vorgabe: die Einstellung bleibt am Knoten (kommt ein Arm dazu, ist es wieder ein Kreisel)
  expect(await junction(app, n.id), 'Einstellung bleibt').toEqual(j0);
  expect(await nodeSurfaces(app, n.id), 'keine Kreisfläche am Durchgangsknoten').toEqual([]);
  expect(await islands(app), 'keine Insel im Bild').toEqual([]);
  await healthy(app, expect, '2 Arme: ');

  await app.undo();
  expect(await netJson(app), 'Rückgängig: drei Arme exakt').toBe(s1);
  expect(!!(await greenOf(app, n.id)), 'Rückgängig: Insel wieder da').toBe(true);
  await app.undo();
  expect(await netJson(app), 'Rückgängig: vier Arme exakt').toBe(s0);
  expect((await info(app, n.id)).arms.length, 'Rückgängig: gebaute Arme').toBe(4);
  await healthy(app, expect, 'nach Rückgängig: ');
});

// ---------------------------------------------------------------- Ziehen

test('Ziehen: fernes Armende und Mittelknoten → Fläche folgt, Einstellungen bleiben, je ein Rückgängig-Schritt', { project: rbScene() }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  const s0 = await netJson(app);
  const surf0 = await nodeSurfaces(app, n.id);
  // 1. Ostarm wählen, Ende (60, 0) nach (60, 18)
  await pick(app, 45, 0);
  expect(!!(await selectedRoad(app)), 'Ostarm gewählt').toBe(true);
  let u0 = await undoLen(app);
  await app.drag([60, 0], [60, 18]);
  const far = await nodeAt(app, 60, 18, 0.6);
  expect(!!far, 'Armende gezogen').toBe(true);
  expect(await junction(app, n.id), 'Einstellungen bleiben').toEqual(j0);
  expect(surfSig(await nodeSurfaces(app, n.id)) !== surfSig(surf0), 'Kreisfläche folgt dem Arm').toBe(true);
  expect(await undoLen(app), 'ein Rückgängig-Schritt').toBe(u0 + 1);
  await healthy(app, expect, 'Armende: ');
  await app.undo();
  expect(await netJson(app), 'Rückgängig: Armende zurück').toBe(s0);

  // 2. Mittelknoten wählen und ziehen
  await pick(app, 0, 0);
  expect(await selectedNode(app), 'Mittelknoten gewählt').toBe(n.id);
  u0 = await undoLen(app);
  await app.drag([0, 0], [8, 6]);
  const moved = await nodeAt(app, 8, 6, 0.6);
  expect(moved?.id, 'Mittelknoten verschoben').toBe(n.id);
  expect(moved.arms, 'vier Arme').toBe(4);
  expect(await junction(app, n.id), 'Einstellungen bleiben').toEqual(j0);
  const g = await greenOf(app, n.id);
  const [mx, my] = app.xy(moved.pos);
  expect(!!g && dist(g.c, mx, my) < 0.3, `Insel folgt dem Knoten ${JSON.stringify(g)}`).toBe(true);
  expect(await undoLen(app), 'ein Rückgängig-Schritt').toBe(u0 + 1);
  await healthy(app, expect, 'Mittelknoten: ');
  await app.undo();
  expect(await netJson(app), 'Rückgängig: Knoten zurück').toBe(s0);
  expect(dist((await greenOf(app, n.id)).c), 'Rückgängig: Insel in der Mitte').toBeLessThan(0.3);
});

// ---------------------------------------------------------------- Teilen

test('S: Arm nahe am Kreisel teilen, andere Vorlage → Kreisel unverändert, Verziehung außerhalb der Kreisfläche', { project: rbScene(), timeout: 120000 }, async ({ page, app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  const surf0 = await nodeSurfaces(app, n.id);
  await pick(app, 40, 0);
  const cid = await selectedRoad(app);
  expect(!!cid, 'Ostarm gewählt').toBe(true);
  await page.keyboard.press('s');
  await expect.poll(async () => (await app.mode()) === 'split', { message: 'Teilen aktiv' });
  await app.click(26, 0);
  await app.settled();
  let net = await getNet(app);
  expect(net.corridors[cid].cross.length, 'eine Abschnittsgrenze').toBe(2);
  const at = net.corridors[cid].cross[1].at;
  const P = ptsOf(net, net.corridors[cid]);
  const bx = P[0][0] + (P.at(-1)[0] - P[0][0]) * at;
  expect(Math.abs(bx - 26), `Grenze bei x = 26 (${bx.toFixed(2)})`).toBeLessThan(0.6);
  await page.click('#panel [data-action="preset"]');
  await page.click('#dock .picker-tabs button:has-text("Alle")');
  await page.click('#dock .preset[data-preset="3"]');
  await app.settled();
  net = await getNet(app);
  const types = net.corridors[cid].cross.map((e) => e.profile.map((s) => s.type).join(','));
  expect(types[0] !== types[1], `zwei verschiedene Querschnitte ${JSON.stringify(types)}`).toBe(true);
  expect(await junction(app, n.id), 'Kreisel-Einstellungen unverändert').toEqual(j0);
  expect((await info(app, n.id)).arms.length, 'vier Arme').toBe(4);
  const ts = await app.ev(() => {
    const s = window.__streetlab;
    const net = s.store.project.net;
    const keys = [...Object.keys(net.nodes), ...Object.values(net.corridors).flatMap((c) => c.cross.slice(1).map((_, i) => `ev:${c.id}:${i + 1}`))];
    return keys.map((k) => s.editor.getTransition(k)).filter(Boolean).map((t) => ({ key: t.key, length: t.length, ends: t.ends.map((e) => e.pos) }));
  });
  expect(ts.map((t) => t.key), 'genau eine Verziehung an der Grenze').toEqual([`ev:${cid}:1`]);
  const dmin = Math.min(...ts[0].ends.map((p) => dist(xy(p))));
  expect(dmin, `Verziehung beginnt außerhalb des Kreisels (r 20, nächster Punkt ${dmin.toFixed(2)} m)`).toBeGreaterThan(20);
  // gewählt ist der äußere Abschnitt: Zufahrt am Kreisel behält ihren Querschnitt, Kreisfläche bleibt gleich
  const c = net.corridors[cid];
  const atNode = (c.a === n.id ? c.cross[0] : c.cross.at(-1)).profile.map((x) => x.type).join(',');
  expect(atNode, 'Zufahrt am Kreisel unverändert').toBe(prof('x').map((x) => x.type).join(','));
  expect(surfSig(await nodeSurfaces(app, n.id)), 'Kreisfläche unverändert').toBe(surfSig(surf0));
  await healthy(app, expect);
  app.record('verziehung', { len: +ts[0].length.toFixed(2), dmin: +dmin.toFixed(1) });
});

// ---------------------------------------------------------------- Knoten lösen

test('Knoten lösen am Kreisverkehr → Arme getrennt, Einstellung bleibt nur am verbleibenden Arm (ohne Fläche); Rückgängig stellt Kreisel her', { project: rbScene() }, async ({ page, app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  const s0 = await netJson(app);
  await pick(app, 0, 0);
  expect(await selectedNode(app), 'Kreisel gewählt').toBe(n.id);
  expect(await page.locator('#panel .inspector-head .title').innerText(), 'Inspektor').toBe('Kreisverkehr');
  const u0 = await undoLen(app);
  await page.click('#panel [data-action=detach]');
  await app.settled();
  const net = await getNet(app);
  expect(armCount(net, n.id), 'ein Arm bleibt am Knoten').toBe(1);
  const loose = Object.values(net.nodes).filter((k) => k.id !== n.id && dist(xy(k.pos)) < 3);
  expect(loose.map((k) => armCount(net, k.id)), 'drei eigene Enden 1,5 m daneben').toEqual([1, 1, 1]);
  expect(loose.every((k) => Math.abs(dist(xy(k.pos)) - 1.5) < 0.05), 'Abstand 1,5 m').toBe(true);
  // Vorgabe: Einstellung bleibt am Knoten des ersten Arms, andere Enden ohne Einstellung
  expect(await junction(app, n.id), 'Einstellung am verbleibenden Arm').toEqual(j0);
  expect(loose.map((k) => k.junction ?? null), 'getrennte Enden ohne Einstellung').toEqual([null, null, null]);
  expect(await islands(app), 'keine Kreisfläche mehr').toEqual([]);
  expect(await undoLen(app), 'ein Rückgängig-Schritt').toBe(u0 + 1);
  await healthy(app, expect, 'gelöst: ');
  await app.undo();
  expect(await netJson(app), 'Rückgängig: Netz exakt').toBe(s0);
  expect(await junction(app, n.id), 'Rückgängig: Einstellung').toEqual(j0);
  expect((await info(app, n.id)).arms.length, 'Rückgängig: vier Arme gebaut').toBe(4);
  expect(!!(await greenOf(app, n.id)), 'Rückgängig: Insel').toBe(true);
  await healthy(app, expect, 'nach Rückgängig: ');
});

// ---------------------------------------------------------------- Bauwerk

test('A mit Ziel Brücke über einen Arm bis in den Kreisel → aufgelöst wie Kreuzung, Toast, Netz gesund; Rückgängig stellt Kreisel her', { project: rbScene() }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  const j0 = await junction(app, n.id);
  const s0 = await netJson(app);
  await watchToasts(app);
  await setBrushTarget(app, 'bridge');
  const l = await brush(app, [[-50, 0], [-25, 0], [-2, 0]]);
  expect(l, 'Beschriftung').toMatch(/^\d+ m · Brücke/);
  await app.key('Escape');
  const net = await getNet(app);
  expect((await toasts(app)).map((t) => `${t.kind}: ${t.text}`), 'Hinweis').toContain(`success: ${TOAST_LIFT}`);
  expect(!!net.nodes[n.id], 'Kreiselknoten aufgelöst').toBe(false);
  expect(Object.values(net.nodes).filter((k) => k.junction).length, 'keine Kreuzungseinstellung mehr').toBe(0);
  expect(await app.counts(), 'zwei durchgehende Straßen').toEqual({ corridors: 2, nodes: 4, roads: 2 });
  const ew = corridorAt(net, -30, 0);
  expect(ew.id, 'Ost-West ein Straßenzug').toBe(corridorAt(net, 30, 0)?.id);
  expect((ew.structures ?? []).map((s) => `${s.kind}/${s.layer}`), 'Brücke Ebene 1').toEqual(['bridge/1']);
  expect(await islands(app), 'keine Insel').toEqual([]);
  await healthy(app, expect);
  await app.undo();
  expect(await netJson(app), 'Rückgängig: Kreisel exakt zurück').toBe(s0);
  expect(await junction(app, n.id), 'Rückgängig: Einstellungen').toEqual(j0);
});

// ---------------------------------------------------------------- Import

let fixIdx = null;
const fixtures = () => {
  if (fixIdx) return fixIdx;
  const elements = [];
  for (const f of ['osm-stuttgart.json', 'osm-echterdingen.json', 'osm-wilhelma.json']) elements.push(...JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8')).elements);
  return (fixIdx = indexData({ elements }));
};
/** Lasso als Kreis (Meter) */
async function lasso(app, cx, cy, r, n = 40) {
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const a = (k / n) * 2 * Math.PI;
    pts.push(await app.px(cx + r * Math.cos(a), cy + r * Math.sin(a)));
  }
  await app.page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
  await app.page.mouse.down();
  for (const q of pts.slice(1)) await app.page.mouse.move(q.x, q.y, { steps: 2 });
  await app.page.mouse.up();
}
/** Kreisverkehr Böblinger Straße in osm-echterdingen (Stuttgart und Wilhelma haben keinen) */
const ECHT = [-11788, -14872];

test('R auf gerade importiertem Kreisel (osm-echterdingen): Radius ziehen, im Inspektor auf Kreuzung → wirkt, je ein Rückgängig-Schritt', { project: scene([], { center: ECHT, zoom: 17 }), timeout: 150000 }, async ({ page, app, expect }) => {
  // fester Zufall im Umrechner (IDs)
  let k = 0;
  await page.route(/\/src\/osmworker\.ts/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.text();
      const seed = (hashSeed('rb-import') + 7919 * ++k) >>> 0;
      const prelude = `{let a=${seed};Math.random=()=>{a=(a+0x6d2b79f5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}\n`;
      await route.fulfill({ response: res, body: prelude + body });
    } catch {
      /* Seite geschlossen */
    }
  });
  app.net.onOverpass = (route) => {
    const box = boxOfQuery(route.request().postData());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(box ? overpass(fixtures(), box) : { elements: [] }) });
  };
  await app.ev(() => (window.__streetlab.fastOverpass = true));
  await app.tool('import');
  await lasso(app, ...ECHT, 110);
  await page.waitForSelector('[data-dialog="osm-import"]', { timeout: 5000 });
  await page.click('[data-action="osm-run"]');
  await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 90000 });
  await app.settled();
  const sub = await page.locator('[data-dialog="osm-done"] .me-sub').first().textContent();
  expect(/ (\d+) Kreisverkehre/.exec(sub)?.[1] ?? '0', `Bilanz „${sub}“`).not.toBe('0');
  await page.keyboard.press('Escape');
  await app.settled();
  const net = await getNet(app);
  const rbs = Object.values(net.nodes).filter((x) => x.junction && x.junction.kind !== 'cross').map((x) => ({ id: x.id, d: dist(xy(x.pos), ...ECHT), st: x.junction }));
  expect(rbs.length, 'importierter Kreisverkehr').toBeGreaterThan(0);
  const rb = rbs.sort((a, b) => a.d - b.d)[0];
  expect(rb.d, `Kreisel an der Böblinger Straße (${rb.d.toFixed(1)} m)`).toBeLessThan(25);
  const inf = await info(app, rb.id);
  const center = xy(inf.nodes.length > 1 ? inf.center : net.nodes[rb.id].pos);
  const members = inf.nodes;
  const st0 = await Promise.all(members.map((m) => junction(app, m)));
  // app.jump gibt die Karte zurück, deren Serialisierung bricht ab
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(...center), 18.5]);
  await app.settled();

  // Radius ziehen: 18 m
  const u0 = await undoLen(app);
  await app.tool('roundabout');
  const seen = await rbDrag(app, center, [center[0], center[1] + 18]);
  expect(seen, 'Beschriftung').toBe(`r 18 m · ${inf.arms.length} Arme · Kreisverkehr`);
  for (const m of members) expect(rbKeep(await junction(app, m)).rbRadius, `Radius 18 an ${m}`).toBe(18);
  expect((await junction(app, rb.id)).kind, 'Kreisverkehr').toBe('roundabout');
  expect(await undoLen(app), 'ein Rückgängig-Schritt (Radius)').toBe(u0 + 1);
  await healthy(app, expect, 'Radius: ');
  const afterR = await netJson(app);

  // im Inspektor auf Kreuzung
  await app.key('Escape');
  await pick(app, ...center);
  expect(members.includes(await selectedNode(app)), 'Kreisel gewählt').toBe(true);
  await page.click('#panel [data-action=kind] button[data-value=cross]');
  await app.settled();
  for (const m of members) expect((await junction(app, m)).kind, `Kreuzung an ${m}`).toBe('cross');
  expect(await page.locator('#panel .inspector-head .title').innerText(), 'Inspektor zeigt Kreuzung').not.toBe('Kreisverkehr');
  expect((await islands(app)).filter((x) => members.includes(x.node)), 'keine Insel mehr').toEqual([]);
  expect(await undoLen(app), 'ein Rückgängig-Schritt (Bauform)').toBe(u0 + 2);
  await healthy(app, expect, 'Kreuzung: ');

  await app.undo();
  expect(await netJson(app), 'Rückgängig: Kreisel 18 m').toBe(afterR);
  await app.undo();
  expect(await Promise.all(members.map((m) => junction(app, m))), 'Rückgängig: importierte Einstellungen').toEqual(st0);
  app.record('import', { arms: inf.arms.length, members: members.length, st0: st0.map(rbKeep) });
});

// ---------------------------------------------------------------- Export

test('Export: SVG mit Kreisfläche und Inseln, SUMO-Dateien gültig, keine Verbindung durch die Insel', {
  project: scene([road('quer', [[-60, 0], [0, 0], [120, 0], [180, 0]]), road('l1', [[0, -60], [0, 0], [0, 60]]), road('l2', [[120, -60], [120, 0], [120, 60]])], {
    zoom: 17,
    center: [60, 0],
    junctions: { [jkey(0, 0)]: rbSet({ rbRadius: 20, rbLane: 6.5 }), [jkey(120, 0)]: rbSet({ kind: 'mini', rbRadius: 8, rbLane: 6 }) },
  }),
  timeout: 120000,
}, async ({ page, app, expect }) => {
  const big = await nodeAt(app, 0, 0), mini = await nodeAt(app, 120, 0);
  expect([big?.arms, mini?.arms], 'zwei Kreisel mit vier Armen').toEqual([4, 4]);
  await healthy(app, expect);
  await fold(app, 'export');
  const name = (await app.project()).name;

  const svg = Object.values(await downloads(app, 1, () => page.click('#panel [data-action=export-svg]')))[0];
  const shapes = svgShapes(svg);
  const green = shapes.filter((s) => s.fill === GREEN && s.n > 30);
  expect(green.length, 'eine bepflanzte Mittelinsel').toBe(1);
  expect(green[0].w, 'Mittelinsel: Durchmesser 2·(20 − 6,5 − 1,8)').toBeCloseTo(23.4, 0.3);
  expect(green[0].h, 'Mittelinsel rund').toBeCloseTo(23.4, 0.3);
  const apron = shapes.filter((s) => s.fill === '#d4c0a6' && s.n > 60 && Math.abs(s.w - 27) < 0.4 && Math.abs(s.h - 27) < 0.4);
  expect(apron.length, 'Kreisfläche: überfahrbarer Innenring 27 m').toBe(1);
  const isl = shapes.filter((s) => s.fill === MINI_ISLAND && s.n > 30);
  expect(isl.length, 'aufgemalte Mini-Insel').toBe(1);
  expect(isl[0].w, 'Mini-Insel 4 m').toBeCloseTo(4, 0.2);
  expect(isl[0].c[0] - green[0].c[0], 'Abstand der Inseln 120 m').toBeCloseTo(120, 0.3);
  expect(isl[0].c[1] - green[0].c[1], 'Inseln auf einer Höhe').toBeCloseTo(0, 0.3);
  expect(Math.abs(apron[0].c[0] - green[0].c[0]) + Math.abs(apron[0].c[1] - green[0].c[1]), 'Innenring um die Insel').toBeLessThan(0.3);

  const files = await downloads(app, 4, () => page.click('#panel [data-action=export-sumo]'));
  expect(Object.keys(files).sort(), 'vier Dateien').toEqual([`${name}.con.xml`, `${name}.edg.xml`, `${name}.netccfg`, `${name}.nod.xml`]);
  for (const [f, tag] of [['nod.xml', 'nodes'], ['edg.xml', 'edges'], ['con.xml', 'connections']]) {
    const x = files[`${name}.${f}`];
    expect(x.startsWith('<?xml version="1.0" encoding="UTF-8"?>') && x.includes(`<${tag}>`) && x.trim().endsWith(`</${tag}>`), `${f}: XML mit <${tag}>`).toBe(true);
    expect(/="[^"]*"[^ />\n]/.test(x.replace(/<\?xml[^>]*\?>/, '')), `${f}: Attribute getrennt`).toBe(false);
  }
  const nodes = sumoNodes(files[`${name}.nod.xml`]);
  const edges = sumoEdges(files[`${name}.edg.xml`]);
  const conns = sumoConns(files[`${name}.con.xml`]);
  const junc = nodes.filter((x) => x.type !== 'dead_end');
  expect(junc.map((x) => x.type), 'zwei Kreisel-Knoten (priority)').toEqual(['priority', 'priority']);
  const jx = junc.map((x) => +x.x).sort((a, b) => a - b);
  expect(Math.round(jx[1] - jx[0]), 'Kreisel 120 m auseinander').toBe(120);
  expect(nodes.filter((x) => x.type === 'dead_end').length, 'sechs Enden').toBe(6);
  const byId = new Map(edges.map((e) => [e.id, e]));
  const nodeIds = new Set(nodes.map((x) => x.id));
  expect(edges.every((e) => nodeIds.has(e.from) && nodeIds.has(e.to) && +e.numLanes === e.lanes.length), 'Kanten gültig').toBe(true);
  const ok = (c) => byId.has(c.from) && byId.has(c.to) && byId.get(c.from).to === byId.get(c.to).from && +c.fromLane < +byId.get(c.from).numLanes && +c.toLane < +byId.get(c.to).numLanes;
  expect(conns.filter((c) => !ok(c)), 'Verbindungen gültig').toEqual([]);
  expect(conns.filter((c) => byId.get(c.from).from === byId.get(c.to).to && byId.get(c.from).name === byId.get(c.to).name), 'kein Wenden').toEqual([]);
  // je Kreisel: jede Zufahrt zu jeder anderen Ausfahrt (4 × 3)
  const at = (id) => conns.filter((c) => byId.get(c.from).to === id).length;
  expect(junc.map((x) => at(x.id)), 'zwölf Fahrten je Kreisel').toEqual([12, 12]);

  // Fahrwege derselben Verbindungen: alle auf der Kreisfahrbahn, keiner durch die Insel
  const paths = await app.ev(async () => {
    const S = window.__streetlab;
    const { buildNetwork } = await import('/src/network.ts');
    const infos = new Map(Object.keys(S.store.project.net.nodes).map((id) => [id, S.editor.getInfo(id)]).filter(([, v]) => v));
    const net = buildNetwork(S.store.project, infos);
    return net.conns.filter((c) => c.explicit).map((c) => ({ from: c.from, to: c.to, fromLane: c.fromLane, toLane: c.toLane, pts: c.pts }));
  });
  const sig = (c) => `${c.from}>${c.to}:${c.fromLane}>${c.toLane}`;
  expect(paths.map(sig).sort(), 'Fahrwege = SUMO-Verbindungen').toEqual(conns.map(sig).sort());
  for (const x of junc) {
    const island = x === junc.find((q) => +q.x === jx[0]) ? 20 - 6.5 : Math.max(1.5, 8 - 6);
    const mine = paths.filter((c) => byId.get(c.from).to === x.id);
    const dmin = Math.min(...mine.flatMap((c) => c.pts.map((p) => Math.hypot(p[0] - +x.x, p[1] - +x.y))));
    expect(dmin, `Knoten ${x.id}: Fahrwege außerhalb der Insel (r ${island}), nächster ${dmin.toFixed(2)} m`).toBeGreaterThan(island);
  }
  app.record('export', { svg: shapes.length, nodes: nodes.length, edges: edges.length, conns: conns.length });
});

// ---------------------------------------------------------------- Palette

test('Palette tool-roundabout, Klick ohne Ziehen auf T-Kreuzung = Taste R', { project: tee() }, async ({ page, app, expect }) => {
  const n = await nodeAt(app);
  expect(n?.arms, 'T-Kreuzung').toBe(3);
  const s0 = await netJson(app);
  await page.keyboard.press('Control+k');
  await expect.poll(() => app.ev(() => !document.querySelector('[data-dialog=palette]').hidden), { message: 'Palette offen' });
  await page.fill('[data-dialog=palette] .pal-input', 'Kreisverkehr');
  await page.locator('#pal-list [data-command="tool-roundabout"]').click();
  await expect.poll(() => app.ev(() => document.querySelector('[data-dialog=palette]').hidden), { message: 'Palette zu' });
  expect(await app.mode(), 'Werkzeug Kreisverkehr').toBe('roundabout');
  const seenPal = await rbDrag(app, [0, 0], null);
  const viaPal = await netJson(app);
  const jPal = await junction(app, n.id);
  expect(seenPal, 'Beschriftung (Palette)').toBe('r 15 m · 3 Arme · Kreisverkehr');
  expect([jPal.kind, jPal.rbRadius, jPal.rbLane, jPal.control], 'Kreisverkehr 15 m').toEqual(['roundabout', 15, 6.5, 'none']);
  expect(await selectedNode(app), 'Knoten gewählt').toBe(n.id);

  await app.undo();
  expect(await netJson(app), 'Rückgängig').toBe(s0);
  await app.key('Escape');
  await page.keyboard.press('r');
  await expect.poll(async () => (await app.mode()) === 'roundabout', { message: 'Taste R' });
  const seenKey = await rbDrag(app, [0, 0], null);
  expect(seenKey, 'gleiche Beschriftung').toBe(seenPal);
  expect(await netJson(app), 'gleiches Ergebnis wie über die Palette').toBe(viaPal);
  expect(await selectedNode(app), 'Knoten gewählt').toBe(n.id);
  await healthy(app, expect);
});
