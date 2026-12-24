// Straßen zeichnen: gerade, Fang, Richtungsfang, Anschluss, Kreuzen (Editor, Netz-Operationen).
import { ll, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- Hilfen

const near = (p, q, tol) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const fmt = (p) => `(${p[0].toFixed(2)}, ${p[1].toFixed(2)})`;
/** Winkel zwischen zwei Richtungen in Grad (0…180) */
const angle = (u, v) => {
  const c = (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v));
  return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
};
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
/** Abstand eines Punkts von der Strecke a–b */
const segDist = (p, a, b) => {
  const d = sub(b, a), l2 = d[0] ** 2 + d[1] ** 2;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / l2));
  return dist(p, [a[0] + t * d[0], a[1] + t * d[1]]);
};
/** Punkt in Richtung `deg` (Grad gegen den Uhrzeigersinn zur Richtung dir) im Abstand r von p */
const ray = (p, dir, deg, r) => {
  const l = Math.hypot(...dir), a = (deg * Math.PI) / 180;
  const u = [dir[0] / l, dir[1] / l];
  return [p[0] + r * (u[0] * Math.cos(a) - u[1] * Math.sin(a)), p[1] + r * (u[0] * Math.sin(a) + u[1] * Math.cos(a))];
};

// Vorlagen (src/model.ts PRESETS): Typ, Breite, Richtung
const PRESET_0 = [['sidewalk', 2.5, 1], ['parking', 2, 1], ['drive', 3, -1], ['drive', 3, 1], ['parking', 2, 1], ['sidewalk', 2.5, 1]];
const PRESET_1 = [['sidewalk', 3, 1], ['drive', 3.25, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['drive', 3.25, 1], ['sidewalk', 3, 1]];
const PRESET_5 = [['sidewalk', 2.5, 1], ['parking', 2, 1], ['bike', 2.5, -1], ['bike', 2.5, 1], ['parking', 2, 1], ['sidewalk', 2.5, 1]];
const strips = (profile) => profile.map((s) => [s.type, s.width, s.dir]);

/** Netz wie gespeichert (Grad) */
const rawNet = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));

/** Netz in Metern: Knoten mit Armzahl, Straßenzüge mit Endlagen */
async function netM(app) {
  const raw = await rawNet(app);
  const arms = {};
  for (const c of Object.values(raw.corridors)) for (const k of [c.a, c.b]) arms[k] = (arms[k] ?? 0) + 1;
  const nodes = Object.values(raw.nodes).map((n) => ({ id: n.id, pos: xy(n.pos), arms: arms[n.id] ?? 0 }));
  const corridors = Object.values(raw.corridors).map((c) => ({ ...c, shape: c.shape.map(xy), pa: xy(raw.nodes[c.a].pos), pb: xy(raw.nodes[c.b].pos) }));
  return { raw, nodes, corridors, node: (id) => nodes.find((n) => n.id === id), armsOf: (k) => nodes.filter((n) => n.arms === k) };
}

const sortKeys = (v) =>
  Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
/** Vergleich unabhängig von der Reihenfolge der Schlüssel */
const canon = (v) => JSON.stringify(sortKeys(v));
/** kurzer Unterschied zweier Netze (IDs) */
const netDiff = (a, b) => {
  const d = (x, y) => Object.keys(x).filter((k) => !(k in y) || canon(x[k]) !== canon(y[k]));
  return `Knoten ${d(a.nodes, b.nodes).join(',') || '–'} / ${d(b.nodes, a.nodes).join(',') || '–'}, Straßenzüge ${d(a.corridors, b.corridors).join(',') || '–'} / ${d(b.corridors, a.corridors).join(',') || '–'}`;
};

const undoDepth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const selectedId = (app) => app.ev(() => window.__streetlab.editor.selectedId);
const zoom = (app) => app.ev(() => window.__streetlab.map.getZoom());
/** Karte springen (app.jump gibt das Kartenobjekt zurück — sehr langsam) */
async function jump(app, x, y, z) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), z]);
  await app.settled();
}

/** Entwurf, Cursorpunkt, Beschriftung, Hilfslinie, Vorschau, Umrandung */
async function draftState(app) {
  const s = await app.ev(() => {
    const e = window.__streetlab.editor;
    const m = window.__streetlab.map;
    const l = document.querySelector('.snap-label');
    const data = (id) => m.getSource(id)._data;
    return {
      draft: e.draft.map((p) => [...p]),
      hover: e.hover ? [...e.hover] : null,
      label: l && getComputedStyle(l).display !== 'none' ? l.textContent : '',
      guideOn: l?.dataset.guide === 'on',
      guides: data('draft').features.filter((f) => f.properties?.guide),
      surfaces: data('draft-surfaces').features,
      affected: data('affected').features,
    };
  });
  return {
    ...s,
    draftM: s.draft.map(xy),
    hoverM: s.hover && xy(s.hover),
    guides: s.guides.map((f) => f.geometry.coordinates.map(xy)),
  };
}

/** neuer Entwurf im Zeichenmodus */
async function freshDraw(app) {
  if ((await app.mode()) === 'draw') await app.page.keyboard.press('Escape');
  await app.tool('draw');
}

/** Rückgängig stellt das Netz vorher her, Wiederholen das Netz nachher, Neuladen behält den Stand */
async function roundTrip(app, expect, before, note = '') {
  const after = await rawNet(app);
  await app.undo();
  const undone = await rawNet(app);
  expect(canon(undone) === canon(before), `${note}Rückgängig stellt IDs und Geometrie her (${netDiff(undone, before)})`).toBeTruthy();
  await app.expectHealthy(`${note}nach Rückgängig: `);
  await app.redo();
  const redone = await rawNet(app);
  expect(canon(redone) === canon(after), `${note}Wiederholen stellt die neue Straße her (${netDiff(redone, after)})`).toBeTruthy();
  await app.expectHealthy(`${note}nach Wiederholen: `);
  const doc = await app.project();
  await app.reload();
  expect(canon(await app.project()) === canon(doc), `${note}Neuladen behält den Stand`).toBeTruthy();
  expect(await app.saveState(), `${note}Speicherzustand nach Neuladen`).toBe('saved');
  await app.expectHealthy(`${note}nach Neuladen: `);
  await skipIds(app);
}

/**
 * Nach Neuladen beginnt der feste Zufall von vorn: uid() wiederholt IDs, neue Knoten
 * überschrieben sonst vorhandene. Folge im App-Code weiterdrehen.
 */
const skipIds = (app) =>
  app.ev(() => {
    const scratch = { nodes: {}, corridors: {} };
    for (let i = 0; i < 5000; i++) window.__streetlab.net.addNode(scratch, [0, 0]);
  });

/** die zuletzt angelegte Straße (nicht in `before`) */
const newCorridors = (n, before) => n.corridors.filter((c) => !(c.id in before.corridors));

// ---------------------------------------------------------------- gerade Straßen

test('gerade Straße: zwei Klicks und Enter', async ({ app, page, expect }) => {
  expect(await undoDepth(app), 'leer: kein Rückgängig-Schritt').toBe(0);
  const before = await rawNet(app);
  await app.draw([[-60, 0], [60, 0]]);
  const n = await netM(app);
  expect(await app.counts(), 'ein Straßenzug, zwei Knoten').toEqual({ corridors: 1, nodes: 2, roads: 1 });
  const [c] = n.corridors;
  expect(c.name, 'Name').toBe('Straße 1');
  expect(c.smooth, 'geglättet').toBe(true);
  expect(c.shape, 'keine inneren Stützpunkte').toHaveLength(0);
  expect(c.cross, 'ein Querschnitt').toHaveLength(1);
  expect(c.cross[0].at, 'Querschnitt ab 0').toBe(0);
  expect(strips(c.cross[0].profile), 'Profil = Vorlage 0').toEqual(PRESET_0);
  expect(c.cross[0].profile.reduce((s, x) => s + x.width, 0), 'Breite 15 m').toBeCloseTo(15, 1e-9);
  expect(new Set(c.cross[0].profile.map((x) => x.id)).size, 'eigene Streifen-IDs').toBe(6);
  expect(near(c.pa, [-60, 0], 0.3) && near(c.pb, [60, 0], 0.3), `Enden an den Klickstellen ${fmt(c.pa)} ${fmt(c.pb)}`).toBeTruthy();
  expect(await app.mode(), 'Modus nach Enter').toBe('select');
  expect(await selectedId(app), 'neue Straße gewählt').toBe(c.id);
  expect(await undoDepth(app), 'ein Rückgängig-Schritt').toBe(1);
  // Seitenleiste nennt Straße und Breite
  await expect.poll(async () => {
    // Name steht im Eingabefeld
    const t = await page.evaluate(() => { const el = document.getElementById('panel'); return el.innerText + ' ' + [...el.querySelectorAll('input')].map((i) => i.value).join(' '); });
    return t.includes('Straße 1') && t.includes('15,00 m');
  }, { message: 'Seitenleiste: Straße 1 · 15,00 m' });
  // Darstellung: Flächen der neuen Straße in der Karte
  const shown = await app.ev((id) => window.__streetlab.map.queryRenderedFeatures().filter((f) => f.layer.id.startsWith('surfaces-') && f.properties?.roadId === id).length, c.id);
  expect(shown, 'Flächen der Straße gezeichnet').toBeGreaterThan(0);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('fünf Punkte ohne Fang: Stützpunkte an den Klickstellen, nur Enden sind Knoten', async ({ app, expect }) => {
  await app.key('g');
  expect(await app.ev(() => window.__streetlab.editor.snapping), 'Fang aus').toBe(false);
  const pts = [[-60, -10], [-30, 10], [0, -10], [30, 10], [60, -10]];
  const before = await rawNet(app);
  await app.draw(pts);
  const n = await netM(app);
  expect(await app.counts(), 'ein Straßenzug, zwei Knoten').toEqual({ corridors: 1, nodes: 2, roads: 1 });
  const [c] = n.corridors;
  expect(c.shape, 'drei innere Stützpunkte').toHaveLength(3);
  const all = [c.pa, ...c.shape, c.pb];
  all.forEach((p, i) => expect(near(p, pts[i], 0.3), `Punkt ${i + 1} ${fmt(p)} an ${fmt(pts[i])}`).toBeTruthy());
  expect(n.nodes.every((k) => k.arms === 1), 'beide Knoten sind freie Enden').toBeTruthy();
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('Doppelklick beendet, doppelter Punkt verworfen, kein Zoom im Zeichenmodus', async ({ app, page, expect }) => {
  const z0 = await zoom(app);
  await app.tool('draw');
  await app.click(-60, 0);
  const p = await app.px(60, 0);
  await page.mouse.move(p.x, p.y, { steps: 4 });
  await page.mouse.dblclick(p.x, p.y);
  await app.settled();
  expect(await app.counts(), 'eine Straße').toEqual({ corridors: 1, nodes: 2, roads: 1 });
  const [c] = (await netM(app)).corridors;
  expect(c.shape, 'doppelter Punkt verworfen (keine inneren Stützpunkte)').toHaveLength(0);
  expect(near(c.pb, [60, 0], 0.3), `Ende am Doppelklick ${fmt(c.pb)}`).toBeTruthy();
  expect(await app.mode(), 'Modus nach Doppelklick').toBe('select');
  expect(await zoom(app), 'Doppelklick im Zeichenmodus zoomt nicht').toBe(z0);
  await app.expectHealthy();

  // in select zoomt Doppelklick wieder
  const q = await app.px(-40, 40);
  await page.mouse.move(q.x, q.y, { steps: 4 });
  await page.mouse.dblclick(q.x, q.y);
  await expect.poll(async () => (await zoom(app)) > z0 + 0.5, { message: 'Doppelklick in select zoomt hinein' });
  await app.settled();
  expect((await app.counts()).corridors, 'keine weitere Straße').toBe(1);
  await app.expectHealthy();
});

test('ein Punkt mit Enter, Enter ohne Punkte, Esc mit Entwurf: keine Straße', async ({ app, page, expect }) => {
  // Enter in select: nichts
  await app.key('Enter');
  expect(await app.mode(), 'Enter in select').toBe('select');
  // ein Punkt + Enter
  await app.tool('draw');
  await app.click(0, 0);
  expect((await draftState(app)).draft, 'ein Entwurfspunkt').toHaveLength(1);
  await app.key('Enter');
  expect(await app.counts(), 'ein Punkt: keine Straße').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await app.mode(), 'ein Punkt: Modus select').toBe('select');
  // Enter ohne Punkte
  await app.tool('draw');
  await app.key('Enter');
  expect(await app.counts(), 'ohne Punkte: keine Straße').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await app.mode(), 'ohne Punkte: Werkzeug endet').toBe('select');
  // Esc mit Entwurf aus zwei Punkten
  await app.tool('draw');
  await app.click(-40, 10);
  await app.click(30, 10);
  await app.move(40, 20);
  let s = await draftState(app);
  expect(s.draft, 'zwei Entwurfspunkte').toHaveLength(2);
  expect(s.surfaces.length, 'Vorschau sichtbar').toBeGreaterThan(0);
  await app.key('Escape');
  s = await draftState(app);
  expect(await app.counts(), 'Esc: keine Straße').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await app.mode(), 'Esc: Modus select').toBe('select');
  expect(s.draft, 'Esc: Entwurf weg').toHaveLength(0);
  expect(s.surfaces, 'Esc: Vorschau weg').toHaveLength(0);
  expect(s.label, 'Esc: Beschriftung weg').toBe('');
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  expect(await page.locator('[data-action="undo"]').count(), 'Rückgängig-Knopf vorhanden').toBe(1);
  await app.expectHealthy();
});

test('Vorschau: Entwurfsfläche mit echtem Querschnitt und Längenbeschriftung', async ({ app, expect }) => {
  await app.tool('draw');
  await app.move(-40, 0);
  let s = await draftState(app);
  expect(s.surfaces, 'vor dem ersten Klick keine Fläche').toHaveLength(0);
  expect(s.label, 'vor dem ersten Klick keine Beschriftung').toBe('');
  await app.click(-40, 0);
  await app.move(-35, 0);
  s = await draftState(app);
  expect(s.surfaces.length, 'Entwurfsfläche').toBe(6);
  expect(s.surfaces.every((f) => f.properties.roadId === '__draft'), 'Flächen gehören zum Entwurf').toBeTruthy();
  expect(s.surfaces.map((f) => f.properties.type), 'Streifen der Vorlage').toEqual(PRESET_0.map((x) => x[0]));
  // Querschnitt quer zur Achse: ±7,5 m
  const ys = s.surfaces.flatMap((f) => f.geometry.coordinates.flat().map((q) => xy(q)[1]));
  const yAnchor = s.draftM[0][1];
  expect(Math.max(...ys) - yAnchor, 'Fläche reicht 7,5 m nach links').toBeCloseTo(7.5, 0.15);
  expect(yAnchor - Math.min(...ys), 'Fläche reicht 7,5 m nach rechts').toBeCloseTo(7.5, 0.15);
  // unter 10 m eine Nachkommastelle mit Komma
  expect(s.label, 'Beschriftung unter 10 m').toMatch(/^\d,\d m$/);
  const shortLen = parseFloat(s.label.replace(',', '.'));
  expect(shortLen, 'Länge passt zur Maus').toBeCloseTo(dist(s.draftM[0], s.hoverM), 0.051);
  expect(shortLen, 'etwa 5 m').toBeCloseTo(5, 0.3);
  app.record('kurz', s.label);
  await app.move(-10, 0);
  s = await draftState(app);
  expect(s.label, 'Beschriftung ab 10 m ganzzahlig').toMatch(/^\d+ m$/);
  expect(parseInt(s.label, 10), 'etwa 30 m').toBeCloseTo(30, 1);
  app.record('lang', s.label);
  expect(s.guideOn, 'ohne Fang keine Hilfslinien-Farbe').toBe(false);
  await app.key('Escape');
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Fang an Straßen

test('Fang am Straßenende: gemeinsamer Knoten mit zwei Armen', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const before = await rawNet(app);
  const end = (await netM(app)).corridors[0];
  await app.tool('draw');
  await app.click(59, 5); // 5 m neben dem Ende, in der Fahrbahn
  const s = await draftState(app);
  expect(s.draftM[0], 'Start rastet genau am Ende ein').toEqual(end.pb);
  await app.click(60, 40);
  await app.key('Enter');
  const n = await netM(app);
  expect(n.nodes.length, 'Knotenzahl +1').toBe(3);
  const [c] = newCorridors(n, before);
  expect(c.a, 'gleicher Knoten wie das Straßenende').toBe(end.b);
  expect(n.node(end.b).arms, 'Knoten hat zwei Arme').toBe(2);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('Start auf der Mittellinie teilt die Straße: T-Knoten', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const before = await rawNet(app);
  const orig = Object.keys(before.corridors)[0];
  await app.tool('draw');
  await app.click(0, 1.5);
  const s = await draftState(app);
  const o = (await netM(app)).corridors[0];
  expect(segDist(s.draftM[0], o.pa, o.pb), `Start liegt auf der Mittellinie ${fmt(s.draftM[0])}`).toBeLessThan(0.01);
  await app.click(0, 40);
  await app.key('Enter');
  const n = await netM(app);
  expect(n.corridors.length, 'drei Straßenzüge').toBe(3);
  const t = n.armsOf(3);
  expect(t, 'ein T-Knoten').toHaveLength(1);
  expect(near(t[0].pos, [0, 0], 0.5), `T-Knoten bei ${fmt(t[0].pos)}`).toBeTruthy();
  expect(n.corridors.some((c) => c.id === orig), 'erster Teil behält die ID').toBeTruthy();
  const [c] = newCorridors(n, before).filter((x) => x.name !== 'Straße 1');
  expect(c?.a, 'neue Straße beginnt am T-Knoten').toBe(t[0].id);
  expect(c?.name, 'Name ohne Lücke trotz Teilen').toBe('Straße 2');
  app.record('name', c?.name);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('Ende auf der Mittellinie: Einmündung', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const before = await rawNet(app);
  await app.tool('draw');
  await app.click(0, 40);
  await app.click(1, 1.5);
  await app.key('Enter');
  const n = await netM(app);
  expect(n.corridors.length, 'drei Straßenzüge').toBe(3);
  const t = n.armsOf(3);
  expect(t, 'ein T-Knoten').toHaveLength(1);
  expect(Math.abs(t[0].pos[1]) < 0.5 && Math.abs(t[0].pos[0]) < 2, `T-Knoten auf der Straße ${fmt(t[0].pos)}`).toBeTruthy();
  const c = n.corridors.find((x) => x.name === 'Straße 2');
  expect(c?.b, 'neue Straße endet am T-Knoten').toBe(t[0].id);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('beide Enden auf derselben Straße: zwei T-Knoten', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const before = await rawNet(app);
  await app.draw([[-30, 1], [0, 30], [30, 1]]);
  const n = await netM(app);
  const t = n.armsOf(3).sort((a, b) => a.pos[0] - b.pos[0]);
  expect(t, 'zwei T-Knoten').toHaveLength(2);
  // Scheitel rastet auf 45° zur Straße mit ganzer Länge ein, das Ende per 90° genau auf die Straße
  expect(near(t[0].pos, [-30, 0], 0.5) && near(t[1].pos, [30, 0], 1.2), `T-Knoten ${fmt(t[0].pos)} ${fmt(t[1].pos)}`).toBeTruthy();
  expect(n.corridors.length, 'Bestand dreigeteilt + neue Straße').toBe(4);
  expect(n.nodes.length, 'vier Knoten').toBe(4);
  const c = n.corridors.find((x) => x.name !== 'Straße 1');
  expect(angle(sub(c.shape[0], c.pa), sub(c.pb, c.shape[0])), 'zweites Stück genau 90° zum ersten').toBeCloseTo(90, 0.05);
  expect([c.a, c.b].sort(), 'neue Straße verbindet beide T-Knoten').toEqual([t[0].id, t[1].id].sort());
  expect(c.shape, 'Scheitelpunkt bleibt Stützpunkt').toHaveLength(1);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

// ---------------------------------------------------------------- Kreuzen

test('Kreuzen: Knoten mit vier Armen am Schnittpunkt', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const before = await rawNet(app);
  await app.draw([[0, -50], [0, 50]]);
  const n = await netM(app);
  const x = n.armsOf(4);
  expect(x, 'ein Kreuzungsknoten').toHaveLength(1);
  expect(near(x[0].pos, [0, 0], 0.5), `am Schnittpunkt ${fmt(x[0].pos)}`).toBeTruthy();
  expect(n.corridors.length, 'vier Straßenzüge').toBe(4);
  expect(n.nodes.length, 'fünf Knoten').toBe(5);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('Kreuzen über drei parallele Straßen: drei Kreuzungsknoten', async ({ app, expect }) => {
  for (const y of [-30, 0, 30]) await app.draw([[-60, y], [60, y]]);
  expect((await app.counts()).corridors, 'drei Parallelen').toBe(3);
  const before = await rawNet(app);
  await app.draw([[10, -50], [10, 50]]);
  const n = await netM(app);
  const x = n.armsOf(4).sort((a, b) => a.pos[1] - b.pos[1]);
  expect(x, 'drei Kreuzungsknoten').toHaveLength(3);
  [-30, 0, 30].forEach((y, i) => expect(near(x[i].pos, [10, y], 0.5), `Kreuzung ${i + 1} bei ${fmt(x[i].pos)}`).toBeTruthy());
  expect(n.corridors.length, 'zehn Straßenzüge').toBe(10);
  expect(n.nodes.length, 'elf Knoten').toBe(11);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('Schnitt unter 1 m vor einem Ende: kein zusätzlicher Knoten', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  // 0,5 m vor dem Ende der bestehenden Straße
  await app.draw([[59.5, -30], [59.5, 30]]);
  let n = await netM(app);
  expect(n.armsOf(4).length + n.armsOf(3).length, 'kein Knoten nahe dem Ende der Bestandsstraße').toBe(0);
  expect(await app.counts(), 'zwei Straßenzüge, vier Knoten').toEqual({ corridors: 2, nodes: 4, roads: 2 });
  await app.expectHealthy('Ende Bestand: ');
  // 0,6 m vor dem Ende der neuen Straße (ohne Fang, sonst rastet das Ende ein)
  await app.key('g');
  await app.draw([[0, -30], [0, 0.6]]);
  n = await netM(app);
  expect(n.armsOf(4).length + n.armsOf(3).length, 'kein Knoten nahe dem Ende der neuen Straße').toBe(0);
  expect(await app.counts(), 'drei Straßenzüge, sechs Knoten').toEqual({ corridors: 3, nodes: 6, roads: 3 });
  await app.expectHealthy('Ende neu: ');
});

test('Kreuzen durch einen vorhandenen Knoten: kein doppelter Knoten', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[0, -50], [0, 50]]);
  const before = await netM(app);
  const cross = before.armsOf(4)[0];
  await app.draw([[-40, -40], [40, 40]]);
  const n = await netM(app);
  expect(n.nodes.length, 'nur die beiden neuen Enden').toBe(before.nodes.length + 2);
  expect(n.armsOf(4).map((k) => k.id), 'Kreuzungsknoten unverändert').toEqual([cross.id]);
  expect(n.nodes.filter((k) => k.id !== cross.id && dist(k.pos, cross.pos) < 1), 'kein zweiter Knoten am Kreuzungspunkt').toHaveLength(0);
  // Durchfahrt am Knoten ohne Anschluss (Schnitt am Ende der Teilstücke)
  app.record('Arme am Knoten', n.node(cross.id).arms);
  await app.expectHealthy();
  await roundTrip(app, expect, before.raw);
});

test('Schleife: Start und Ende am selben Knoten', async ({ app, expect }) => {
  await app.draw([[-60, 0], [40, 0]]);
  const before = await rawNet(app);
  const end = (await netM(app)).corridors[0];
  await app.tool('draw');
  await app.click(40, 0);
  await app.click(70, 25);
  await app.click(70, -25);
  await app.click(41, 1);
  const s = await draftState(app);
  expect(s.draftM[0], 'Start am Straßenende').toEqual(end.pb);
  expect(s.draftM[3], 'Ende am selben Punkt').toEqual(end.pb);
  await app.key('Enter');
  const n = await netM(app);
  const loop = n.corridors.filter((x) => x.name === 'Straße 2');
  // geschlossene Schleife: zwei Hälften über einen Zwischenknoten
  expect(loop, 'Schleife in zwei Hälften').toHaveLength(2);
  const [c, d] = loop[0].a === end.b ? loop : [loop[1], loop[0]];
  expect(c.a, 'Start am Knoten').toBe(end.b);
  expect(c.b !== end.b && d.a === c.b, 'Hälften treffen sich am Zwischenknoten').toBeTruthy();
  expect(d.b, 'Ende zurück am Startknoten').toBe(end.b);
  expect(n.node(end.b).arms, 'Startknoten: Straße 1 + beide Hälften').toBe(3);
  expect(n.node(c.b).arms, 'Zwischenknoten mit zwei Armen').toBe(2);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('Ring schließen am eigenen ersten Entwurfspunkt', async ({ app, expect }) => {
  await app.tool('draw');
  for (const [x, y] of [[-40, -20], [40, -20], [40, 30], [-40, 30]]) await app.click(x, y);
  await app.move(-39, -19);
  const s = await draftState(app);
  expect(s.hover, 'Cursor rastet am ersten Entwurfspunkt ein').toEqual(s.draft[0]);
  await app.click(-39, -19);
  await app.key('Enter');
  // geschlossener Ring wie beim Import: zwei Hälften, keine Schleife a = b
  const n = await netM(app);
  expect(n.corridors.length, 'Ring angelegt (zwei Hälften)').toBe(2);
  expect(n.nodes.map((k) => k.arms), 'Ring geschlossen: jeder Knoten mit zwei Armen').toEqual([2, 2]);
  expect(n.corridors.map((c) => c.name), 'beide Hälften heißen gleich').toEqual(['Straße 1', 'Straße 1']);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Richtungsfang

test('Richtungsfang ab dem zweiten Stück: geradeaus, 90°, 45°, Hilfslinie', async ({ app, expect }) => {
  await app.tool('draw');
  await app.click(-60, 20);
  await app.click(-30, 20);
  let s = await draftState(app);
  const [P, A] = s.draftM;
  const dir = sub(A, P);
  // 2° Abweichung → genau geradeaus
  await app.move(...ray(A, dir, 2, 30.4));
  s = await draftState(app);
  expect(angle(dir, sub(s.hoverM, A)), 'genau geradeaus').toBeLessThan(0.05);
  expect(s.label, 'Beschriftung geradeaus').toMatch(/^\d+ m · geradeaus$/);
  expect(s.guideOn, 'Beschriftung als Hilfslinie markiert').toBe(true);
  expect(s.guides, 'eine Hilfslinie (guide=true)').toHaveLength(1);
  expect(near(s.guides[0][0], A, 1e-6), 'Hilfslinie beginnt am letzten Punkt').toBeTruthy();
  expect(angle(dir, sub(s.guides[0][1], A)), 'Hilfslinie in Fangrichtung').toBeLessThan(0.05);
  app.record('geradeaus', s.label);
  // 88° → 90°
  await app.move(...ray(A, dir, 88, 25));
  s = await draftState(app);
  expect(angle(dir, sub(s.hoverM, A)), 'genau 90°').toBeCloseTo(90, 0.05);
  expect(s.label, 'Beschriftung 90°').toMatch(/^\d+ m · 90°$/);
  app.record('90', s.label);
  // 44° → 45°
  const p45 = ray(A, dir, 44, 25);
  await app.move(...p45);
  s = await draftState(app);
  expect(angle(dir, sub(s.hoverM, A)), 'genau 45°').toBeCloseTo(45, 0.05);
  expect(s.label, 'Beschriftung 45°').toMatch(/^\d+ m · 45°$/);
  app.record('45', s.label);
  // Klick übernimmt den gefangenen Punkt
  const hover = s.hover;
  await app.click(...p45);
  s = await draftState(app);
  expect(s.draft[2], 'Klick setzt den gefangenen Punkt').toEqual(hover);
  expect(s.guides, 'nach dem Klick keine Hilfslinie').toHaveLength(0);
  await app.key('Enter');
  const [c] = (await netM(app)).corridors;
  expect(angle(sub(c.shape[0], c.pa), sub(c.pb, c.shape[0])), 'Straße knickt um 45°').toBeCloseTo(45, 0.05);
  await app.expectHealthy();
});

test('Richtungsfang am Straßenende: Verlängerung, 90° und 45° zur Straße', async ({ app, expect }) => {
  await app.draw([[-60, 0], [20, 0]]);
  const o = (await netM(app)).corridors[0];
  const dir = sub(o.pb, o.pa);
  await app.tool('draw');
  await app.click(20, 0);
  let s = await draftState(app);
  expect(s.draftM[0], 'Start am Straßenende').toEqual(o.pb);
  const A = s.draftM[0];
  const cases = [
    [0, 30, 'Verlängerung'],
    [88, 30, '90° zur Straße'],
    [-91.5, 30, '90° zur Straße'],
    [44, 30, '45° zur Straße'],
  ];
  for (const [deg, r, label] of cases) {
    await app.move(...ray(A, dir, deg, r));
    s = await draftState(app);
    const want = Math.round(Math.abs(deg) / 45) * 45;
    expect(angle(dir, sub(s.hoverM, A)), `${label}: Winkel`).toBeCloseTo(want, 0.05);
    expect(s.label, `${label}: Beschriftung`).toMatch(new RegExp(`^\\d+ m · ${label}$`));
    app.record(`ende ${deg}`, s.label);
  }
  await app.key('Escape');
  await app.expectHealthy();
});

test('Richtungsfang von der Straßenmitte: rechtwinklig und 45°', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const o = (await netM(app)).corridors[0];
  const dir = sub(o.pb, o.pa);
  await app.tool('draw');
  await app.click(0, 1.5);
  let s = await draftState(app);
  const A = s.draftM[0];
  expect(segDist(A, o.pa, o.pb), 'Start auf der Mittellinie').toBeLessThan(0.01);
  await app.move(...ray(A, dir, 92, 30));
  s = await draftState(app);
  expect(angle(dir, sub(s.hoverM, A)), 'rechtwinklig').toBeCloseTo(90, 0.05);
  expect(s.label, 'Beschriftung rechtwinklig').toMatch(/^\d+ m · rechtwinklig$/);
  await app.move(...ray(A, dir, 133, 30));
  s = await draftState(app);
  expect(angle(dir, sub(s.hoverM, A)), '135° zur Straßenrichtung').toBeCloseTo(135, 0.05);
  expect(s.label, 'Beschriftung 45° zur Straße').toMatch(/^\d+ m · 45° zur Straße$/);
  app.record('mitte', s.label);
  await app.key('Escape');
  await app.expectHealthy();
});

test('Nachbarstraße: parallel und rechtwinklig zu Straße 1', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const o = (await netM(app)).corridors[0];
  const dir = sub(o.pb, o.pa);
  await app.tool('draw');
  await app.click(-40, 10);
  let s = await draftState(app);
  let A = s.draftM[0];
  expect(segDist(A, o.pa, o.pb) > 9, 'Start frei neben der Straße').toBeTruthy();
  await app.move(0, 10.5);
  s = await draftState(app);
  expect(angle(dir, sub(s.hoverM, A)), 'parallel').toBeLessThan(0.05);
  expect(s.label, 'Beschriftung parallel').toMatch(/^\d+ m · parallel zu Straße 1$/);
  app.record('parallel', s.label);

  await freshDraw(app);
  await app.click(-40, 40);
  s = await draftState(app);
  A = s.draftM[0];
  await app.move(-39.5, 12);
  s = await draftState(app);
  expect(angle(dir, sub(s.hoverM, A)), 'rechtwinklig').toBeCloseTo(90, 0.05);
  expect(s.label, 'Beschriftung rechtwinklig').toMatch(/^\d+ m · rechtwinklig zu Straße 1$/);
  app.record('rechtwinklig', s.label);
  // weiter als 60 px von der Straße: keine Nachbar-Richtung
  await app.move(-39.5, 30);
  s = await draftState(app);
  expect(s.label.includes('Straße 1'), `ohne Nachbarstraße in 60 px: „${s.label}“`).toBe(false);
  await app.key('Escape');
  await app.expectHealthy();
});

test('Strahl trifft eine Straße: Anschluss genau auf der Mittellinie, T-Knoten', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const before = await rawNet(app);
  const o = (await netM(app)).corridors[0];
  await app.tool('draw');
  await app.click(-40, 40);
  await app.move(-39.6, 2.5);
  let s = await draftState(app);
  expect(segDist(s.hoverM, o.pa, o.pb), `Punkt auf der Mittellinie ${fmt(s.hoverM)}`).toBeLessThan(0.005);
  expect(s.label, 'Beschriftung endet auf Anschluss').toMatch(/ · Anschluss$/);
  expect(s.affected, 'Zielstraße umrandet').toHaveLength(1);
  app.record('anschluss', s.label);
  await app.click(-39.6, 2.5);
  await app.key('Enter');
  const n = await netM(app);
  const t = n.armsOf(3);
  expect(t, 'T-Knoten').toHaveLength(1);
  expect(n.corridors.length, 'drei Straßenzüge').toBe(3);
  expect(n.corridors.find((c) => c.name === 'Straße 2')?.b, 'neue Straße endet am T-Knoten').toBe(t[0].id);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

test('ohne Schnitt: Länge auf ganze Meter gerundet', async ({ app, expect }) => {
  await app.tool('draw');
  await app.click(-60, -20);
  await app.click(-40, -20);
  const s0 = await draftState(app);
  const [P, A] = s0.draftM;
  const dir = sub(A, P);
  for (const r of [7.1, 17.15, 23.85, 41.1, 62.9]) {
    await app.move(...ray(A, dir, 1, r));
    const s = await draftState(app);
    const d = dist(A, s.hoverM);
    expect(Math.abs(d - Math.round(d)), `Abstand ${d.toFixed(3)} m ganzzahlig`).toBeLessThan(0.05);
    expect(Math.round(d), `Länge zu ${r} m`).toBe(Math.round(r));
    expect(s.label, 'Beschriftung').toBe(`${Math.round(d) < 10 ? Math.round(d) + ',0' : Math.round(d)} m · geradeaus`);
  }
  await app.key('Escape');
  await app.expectHealthy();
});

test('Zielstraße wird beim Fang blau umrandet, ohne Fang nicht', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await app.tool('draw');
  await app.move(59, 5);
  let s = await draftState(app);
  expect(s.affected, 'Umrandung beim Fang am Ende').toHaveLength(1);
  expect(s.affected[0].geometry.type, 'als Polygon').toBe('Polygon');
  const ring = s.affected[0].geometry.coordinates[0].map(xy);
  const xs = ring.map((q) => q[0]), ys = ring.map((q) => q[1]);
  expect(Math.min(...xs) < -59 && Math.max(...xs) > 59, 'Umrandung über die ganze Länge').toBeTruthy();
  const w = Math.max(...ys) - Math.min(...ys);
  expect(w >= 15 && w <= 16.5, `Umrandung in Straßenbreite (${w.toFixed(2)} m)`).toBeTruthy();
  await app.move(0, 1.5);
  s = await draftState(app);
  expect(s.affected, 'Umrandung beim Fang auf der Mittellinie').toHaveLength(1);
  await app.move(0, 40);
  s = await draftState(app);
  expect(s.affected, 'frei: keine Umrandung').toHaveLength(0);
  await app.key('g');
  await app.move(59, 5);
  s = await draftState(app);
  expect(s.affected, 'Fang aus: keine Umrandung').toHaveLength(0);
  await app.key('Escape');
  await app.expectHealthy();
});

test('Fang aus (G): Punkte unter dem Cursor, eigener Knoten, Kreuzung trotzdem', async ({ app, page, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const end = (await netM(app)).corridors[0];
  await app.key('g');
  expect(await app.ev(() => [window.__streetlab.editor.snapping, localStorage.getItem('streetlab.snapping')]), 'Fang aus und gemerkt').toEqual([false, '0']);
  const btn = page.locator('[data-action="snapping"]');
  expect(await btn.getAttribute('aria-pressed'), 'Schalter zeigt aus').toBe('false');
  expect(await btn.locator('.tip > span').textContent(), 'Hinweis am Schalter').toBe('Fang ist aus · Alt fängt');
  await app.ev(() => window.addEventListener('mousemove', (e) => (window.__e2eMouse = [e.clientX, e.clientY]), true));
  const under = () =>
    app.ev(() => {
      const r = window.__streetlab.map.getCanvasContainer().getBoundingClientRect();
      const [x, y] = window.__e2eMouse;
      return window.__streetlab.map.unproject([x - r.left, y - r.top]).toArray();
    });
  await app.tool('draw');
  await app.move(59, 5);
  let s = await draftState(app);
  const u = await under();
  expect(Math.abs(s.hover[0] - u[0]) < 1e-9 && Math.abs(s.hover[1] - u[1]) < 1e-9, 'Cursorpunkt genau unter der Maus').toBeTruthy();
  expect(s.affected, 'keine Umrandung').toHaveLength(0);
  await app.click(59, 5);
  s = await draftState(app);
  expect(s.draft[0], 'gesetzter Punkt unter der Maus').toEqual(u);
  await app.click(59, 40);
  await app.key('Enter');
  let n = await netM(app);
  expect(n.nodes.length, 'eigener Knoten am Start').toBe(4);
  expect(n.node(end.b).arms, 'Straßenende bleibt frei').toBe(1);
  await app.expectHealthy('eigener Knoten: ');
  // Kreuzen hängt nicht vom Fang ab
  const before = await rawNet(app);
  await app.draw([[0, -50], [0, 50]]);
  n = await netM(app);
  expect(n.armsOf(4), 'Kreuzungsknoten ohne Fang').toHaveLength(1);
  expect(near(n.armsOf(4)[0].pos, [0, 0], 0.5), 'Kreuzung am Schnittpunkt').toBeTruthy();
  await app.expectHealthy('Kreuzung: ');
  await roundTrip(app, expect, before, 'Kreuzung: ');
  expect(await app.ev(() => window.__streetlab.editor.snapping), 'Fang bleibt nach Neuladen aus').toBe(false);
});

test('Alt kehrt den Fang für diesen Punkt um', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const end = (await netM(app)).corridors[0];
  // Fang an + Alt: frei
  await app.tool('draw');
  await app.click(59, 5, { modifiers: ['Alt'] });
  let s = await draftState(app);
  expect(dist(s.draftM[0], end.pb) > 4, `Alt bei Fang an: Punkt frei ${fmt(s.draftM[0])}`).toBeTruthy();
  expect(near(s.draftM[0], [59, 5], 0.3), 'Punkt an der Klickstelle').toBeTruthy();
  await app.click(59, 40);
  await app.key('Enter');
  let n = await netM(app);
  expect(n.nodes.length, 'Alt-Punkt bekommt eigenen Knoten').toBe(4);
  expect(n.node(end.b).arms, 'Ende bleibt frei').toBe(1);
  // Fang aus + Alt: fängt
  await app.key('g');
  const before = await rawNet(app);
  await app.tool('draw');
  await app.click(-59, 5, { modifiers: ['Alt'] });
  s = await draftState(app);
  expect(s.draftM[0], 'Alt bei Fang aus: rastet am Ende ein').toEqual(end.pa);
  await app.click(-59, 40);
  await app.key('Enter');
  n = await netM(app);
  expect(n.nodes.length, 'kein neuer Knoten am Start').toBe(5);
  expect(n.node(end.a).arms, 'Ende hat zwei Arme').toBe(2);
  await app.expectHealthy();
  await roundTrip(app, expect, before);
});

// ---------------------------------------------------------------- Vorlage, Ebene, Namen

test('gewählte Vorlage aus Galerie und Palette gilt für neue Straßen', async ({ app, page, expect }) => {
  await app.tool('draw');
  await page.click('[data-action="draw-preset"]');
  const picker = page.locator('[data-dialog="presets"]');
  await picker.locator('[role="tab"]', { hasText: 'Hauptverkehr' }).click();
  const card = picker.locator('[data-preset="1"]');
  expect(await card.locator('.preset-meta').innerText(), 'Karte nennt Streifen und Breite').toContain('6 Streifen · 19,00 m');
  await card.click();
  await app.settled();
  expect(await page.locator('.mode-hint .preset-button-name').textContent(), 'Hinweis zeigt die Vorlage').toBe('Hauptstraße 2+2');
  expect((await draftState(app)).draft, 'Klick in der Galerie setzt keinen Punkt').toHaveLength(0);
  expect(await app.mode(), 'Zeichnen läuft weiter').toBe('draw');
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[-60, 40], [60, 40]]);
  let n = await netM(app);
  for (const c of n.corridors) expect(strips(c.cross[0].profile), `${c.name}: Hauptstraße 2+2`).toEqual(PRESET_1);
  // Palette
  await page.keyboard.press('Control+k');
  await expect.poll(() => page.locator('[data-dialog="palette"]').isVisible(), { message: 'Palette offen' });
  await page.keyboard.type('Fahrradstraße');
  await page.locator('[data-command="preset-5"]').click();
  await expect.poll(async () => !(await page.locator('[data-dialog="palette"]').isVisible()), { message: 'Palette zu' });
  await app.ev(() => document.activeElement?.blur());
  await app.draw([[-60, -40], [60, -40]]);
  await app.draw([[-60, -20], [60, -20]]);
  n = await netM(app);
  const fahrrad = n.corridors.filter((c) => c.name === 'Straße 3' || c.name === 'Straße 4');
  expect(fahrrad, 'zwei Straßen mit Palettenwahl').toHaveLength(2);
  for (const c of fahrrad) expect(strips(c.cross[0].profile), `${c.name}: Fahrradstraße`).toEqual(PRESET_5);
  await app.expectHealthy();
});

test('Brücke und Tunnel aus dem Hinweis: Bauwerk über die ganze Länge, Kreuzen ohne Knoten', async ({ app, page, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const before = await rawNet(app);
  await app.tool('draw');
  await page.selectOption('[data-action="draw-level"]', 'bridge');
  await app.ev(() => document.activeElement?.blur());
  expect(await app.ev(() => window.__streetlab.editor.drawStructure), 'Bauwerk für neue Straßen').toEqual({ kind: 'bridge', layer: 1 });
  await app.click(-20, -50);
  await app.move(-20, 50);
  expect((await draftState(app)).surfaces.some((f) => f.properties.lv === 1), 'Vorschau als Brücke').toBeTruthy();
  await app.click(-20, 50);
  await app.key('Enter');
  let n = await netM(app);
  const bridge = n.corridors.find((c) => c.name === 'Straße 2');
  expect(sortKeys(bridge.structures), 'Brücke Ebene 1 von 0 bis 1').toEqual([sortKeys({ kind: 'bridge', layer: 1, from: 0, to: 1 })]);
  expect(await app.counts(), 'Brücke kreuzt ohne Knoten').toEqual({ corridors: 2, nodes: 4, roads: 2 });
  await app.expectHealthy('Brücke: ');
  await app.tool('draw');
  expect(await page.locator('[data-action="draw-level"]').inputValue(), 'Ebene bleibt für die nächste Straße gewählt').toBe('bridge');
  await app.key('Escape');
  await roundTrip(app, expect, before, 'Brücke: ');

  await app.tool('draw');
  await page.selectOption('[data-action="draw-level"]', 'tunnel');
  await app.ev(() => document.activeElement?.blur());
  await app.draw([[20, -50], [20, 50]]);
  n = await netM(app);
  const tunnel = n.corridors.find((c) => c.name === 'Straße 3');
  expect(sortKeys(tunnel.structures), 'Tunnel Ebene −1 von 0 bis 1').toEqual([sortKeys({ kind: 'tunnel', layer: -1, from: 0, to: 1 })]);
  expect(await app.counts(), 'Tunnel kreuzt ohne Knoten').toEqual({ corridors: 3, nodes: 6, roads: 3 });
  await app.expectHealthy('Tunnel: ');
  // zurück aufs Gelände: Kreuzen erzeugt wieder einen Knoten
  await app.tool('draw');
  await page.selectOption('[data-action="draw-level"]', 'ground');
  await app.ev(() => document.activeElement?.blur());
  await app.draw([[40, -50], [40, 50]]);
  n = await netM(app);
  expect(n.armsOf(4), 'Gelände kreuzt mit Knoten').toHaveLength(1);
  expect(n.corridors.find((c) => c.name === 'Straße 4')?.structures, 'ebenerdig ohne Bauwerk').toBe(undefined);
  await app.expectHealthy('Gelände: ');
});

test('Namen Straße N: nächste freie Nummer, auch nach Teilen und Löschen', async ({ app, expect }) => {
  const names = async () => (await netM(app)).corridors.map((c) => c.name).sort();
  await app.draw([[-60, 0], [60, 0]]);
  expect(await names(), 'erste Straße').toEqual(['Straße 1']);
  await app.draw([[0, -50], [0, 50]]);
  // gekreuzt: beide geteilt, Teile behalten den Namen
  expect(await names(), 'nach dem Kreuzen').toEqual(['Straße 1', 'Straße 1', 'Straße 2', 'Straße 2']);
  await app.draw([[-70, -55], [-40, -55]]);
  // Teilen zählt nicht mit: keine Lücke
  expect(await names(), 'dritte Straße heißt Straße 3').toEqual(['Straße 1', 'Straße 1', 'Straße 2', 'Straße 2', 'Straße 3']);
  // einen Teil von Straße 1 löschen: 4 Straßenzüge
  await app.key('Escape');
  await app.click(-25, 0);
  await app.settled();
  const sel = await selectedId(app);
  expect((await netM(app)).corridors.find((c) => c.id === sel)?.name, 'Teil von Straße 1 gewählt').toBe('Straße 1');
  await app.key('Delete');
  expect(await names(), 'nach dem Löschen').toEqual(['Straße 1', 'Straße 2', 'Straße 2', 'Straße 3']);
  await app.draw([[40, 40], [70, 40]]);
  const list = await names();
  // kein Name doppelt
  expect(list, 'Namen nach Löschen').toEqual(['Straße 1', 'Straße 2', 'Straße 2', 'Straße 3', 'Straße 4']);
  // Anfang teilt eine Straße: trotzdem nächste Nummer
  await app.draw([[-60, -55], [-60, -20]]);
  await app.draw([[-60, -40], [-90, -40]]);
  expect((await names()).filter((x) => x === 'Straße 5' || x === 'Straße 6').sort(), 'Start auf Straße 5 → Straße 6').toEqual(['Straße 5', 'Straße 5', 'Straße 6']);
  app.record('namen', list);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Bedienung und Randfälle

test('Klick auf Dock oder Seitenleiste setzt keinen Punkt, Werkzeugwechsel verwirft den Entwurf', async ({ app, page, expect }) => {
  await app.tool('draw');
  await app.click(-40, 0);
  expect((await draftState(app)).draft, 'ein Punkt').toHaveLength(1);
  await page.locator('.mode-hint .mh-text').click();
  await page.locator('#panel').click({ position: { x: 150, y: 20 } });
  await page.click('[data-action="snapping"]');
  await page.click('[data-action="snapping"]');
  expect(await app.ev(() => window.__streetlab.editor.snapping), 'Fang wieder an').toBe(true);
  let s = await draftState(app);
  expect(s.draft, 'Klicks auf Hinweis, Seitenleiste und Dock setzen keinen Punkt').toHaveLength(1);
  expect(await app.mode(), 'Zeichnen läuft weiter').toBe('draw');
  // Werkzeugwechsel per Taste
  await app.click(30, 0);
  await app.key('k');
  expect(await app.mode(), 'K: Kurve').toBe('curve');
  s = await draftState(app);
  expect(s.draft, 'Entwurf verworfen').toHaveLength(0);
  expect(s.surfaces, 'Vorschau weg').toHaveLength(0);
  await app.key('d');
  expect(await app.mode(), 'D: Zeichnen').toBe('draw');
  expect((await draftState(app)).draft, 'neuer Entwurf leer').toHaveLength(0);
  await app.key('Enter');
  expect(await app.counts(), 'keine Straße').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  // Werkzeugwechsel per Dock-Knopf
  await app.tool('draw');
  await app.click(-40, 20);
  await app.click(30, 20);
  await page.click('[data-tool="select"]');
  await app.settled();
  expect(await app.mode(), 'Dock: Auswahl').toBe('select');
  expect((await draftState(app)).draft, 'Entwurf verworfen').toHaveLength(0);
  expect(await app.counts(), 'keine Straße').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  await app.expectHealthy();
});

test('sehr kurze Straße (0,2 m): angelegt oder verworfen, Netz sauber', async ({ app, expect }) => {
  await jump(app, 0, 0, 21);
  // Fang an: der zweite Punkt rastet am ersten ein → verworfen
  await app.draw([[0, 0], [0.2, 0]]);
  expect(await app.counts(), 'Fang an: verworfen').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await app.mode(), 'Modus select').toBe('select');
  await app.expectHealthy('Fang an: ');
  // Fang aus: 0,2 m lange Straße
  await app.key('g');
  await app.draw([[0, 0], [0.2, 0]]);
  let n = await netM(app);
  expect(n.corridors, 'Fang aus: angelegt').toHaveLength(1);
  expect(dist(n.corridors[0].pa, n.corridors[0].pb), 'Länge 0,2 m').toBeCloseTo(0.2, 0.05);
  await app.expectHealthy('Fang aus, Zoom 21: ');
  // bei Zoom 17,6 liegen 0,2 m unter einem Pixel
  await jump(app, 10, 10, 17.6);
  await app.draw([[10, 10], [10.2, 10]]);
  n = await netM(app);
  app.record('kurz 17,6', n.corridors.length);
  expect(n.corridors.length === 1 || n.corridors.length === 2, 'angelegt oder verworfen').toBeTruthy();
  await app.expectHealthy('Zoom 17,6: ');
});

test('Zeichnen bei Zoom 14 und 21: Fang in Pixeln, Ergebnis gültig', async ({ app, expect }) => {
  // Zoom 14: 1 px ≈ 3 m — 39 m neben dem Ende fängt noch
  await jump(app, 0, 0, 14);
  await app.draw([[-600, 0], [600, 0]]);
  let n = await netM(app);
  const a = n.corridors[0];
  await app.draw([[630, 25], [600, 400]]);
  n = await netM(app);
  expect(n.nodes.length, 'Zoom 14: Start am Ende eingerastet').toBe(3);
  expect(n.node(a.b).arms, 'Zoom 14: Ende hat zwei Arme').toBe(2);
  expect(await zoom(app), 'Zoom bleibt 14').toBe(14);
  await app.expectHealthy('Zoom 14: ');
  // Zoom 21: 1 px ≈ 3 cm — Fang in halber Fahrbahnbreite, 11 m daneben nicht mehr
  await jump(app, 0, 300, 21);
  await app.draw([[-12, 295], [8, 295]]);
  n = await netM(app);
  const b = n.corridors.find((c) => c.name === 'Straße 3');
  const before = await rawNet(app);
  await app.draw([[10, 297.5], [10, 308]]);
  n = await netM(app);
  expect(n.node(b.b).arms, 'Zoom 21: 3 m neben dem Ende eingerastet').toBe(2);
  await roundTrip(app, expect, before, 'Zoom 21: ');
  expect(await zoom(app), 'Neuladen behält Zoom 21').toBeCloseTo(21, 1e-6);
  const nodes = n.nodes.length;
  await app.draw([[-10, 306], [-3, 306]]);
  n = await netM(app);
  expect(n.nodes.length, 'Zoom 21: 11 m daneben eigener Knoten').toBe(nodes + 2);
  expect(await zoom(app), 'Zoom bleibt 21').toBe(21);
  await app.expectHealthy('Zoom 21: ');
});
