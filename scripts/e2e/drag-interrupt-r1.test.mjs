// Tasten und Ereignisse mitten in einem laufenden Zug: Knoten, Stützpunkt, Straße, Breite.
import { expect as expectFn, ll, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- Szenen (feste IDs)

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
/** Wohnstraße, 15 m: Kanten links +7,5 · +5 · +3 · 0 · −3 · −5 · −7,5 */
const wohn = (p) => [S(`${p}gl`, 'sidewalk', 2.5), S(`${p}pl`, 'parking', 2), S(`${p}fl`, 'drive', 3, -1), S(`${p}fr`, 'drive', 3, 1), S(`${p}pr`, 'parking', 2), S(`${p}gr`, 'sidewalk', 2.5)];
const road = (id, name, pts) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile: wohn(id), smooth: false });
const scene = (roads) => ({ version: 1, name: 'E2E', basemap: 'none', view: { center: ll(0, 0), zoom: 17.6 }, roads });

/** Achse: freie Enden bei x = ±50, Stützpunkt bei x = −10, Breiten-Griffe bei x = 0 */
const ACHSE = scene([road('A', 'Achse', [[-50, 0], [-10, 0], [50, 0]])]);
/** Einmündung bei (0, 0): West, Ost, Nord */
const T = scene([road('A', 'West', [[-50, 0], [0, 0]]), road('B', 'Ost', [[0, 0], [50, 0]]), road('C', 'Nord', [[0, 0], [0, 40]])]);

// ---------------------------------------------------------------- Hilfen

/** Meter → ganze Seitenpixel (deterministisch) */
const P = async (app, x, y) => {
  const p = await app.px(x, y);
  return { x: Math.round(p.x), y: Math.round(p.y) };
};
/** Seitenpixel → Meter */
const M = (app, p) =>
  app
    .ev((q) => {
      const r = document.getElementById('map').getBoundingClientRect();
      return window.__streetlab.map.unproject([q.x - r.left, q.y - r.top]).toArray();
    }, p)
    .then(xy);

const near = (p, q, tol) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
const fmt = (p) => (p ? `(${p[0].toFixed(2)}, ${p[1].toFixed(2)})` : 'fehlt');

/** zwei Bilder abwarten (Zeichnen nach Tastendruck) */
const frames = (app) => app.ev(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/** Taste mitten im Zug (ohne auf Ruhe zu warten) */
const tap = async (app, key) => {
  await app.page.keyboard.press(key);
  await frames(app);
};

/** Maus auf Meter-Punkt bewegen, Seitenpixel zurück */
const moveTo = async (app, at, steps = 8) => {
  const p = await P(app, ...at);
  await app.page.mouse.move(p.x, p.y, { steps });
  return p;
};
/** Anfahren und Maustaste drücken */
const press = async (app, at) => {
  const p = await moveTo(app, at, 4);
  await app.page.mouse.down();
  return p;
};
const release = async (app) => {
  await app.page.mouse.up();
  await app.settled();
};

const depth = (app) => app.ev(() => ({ undo: window.__streetlab.store.undoStack.length, redo: window.__streetlab.store.redoStack.length }));
const sel = (app) => app.ev(() => ({ id: window.__streetlab.editor.selectedId, node: window.__streetlab.editor.selectedNode, mode: window.__streetlab.editor.mode }));

/** laufende Züge, Cursor, Ziehen-Klasse, Ebene „active“ */
const dragState = (app) =>
  app.ev(async () => {
    const S = window.__streetlab;
    const e = S.editor;
    const active = await S.map.getSource('surfaces-active').getData();
    return {
      drag: !!e.drag,
      road: !!e.roadDrag,
      width: !!e.widthDrag,
      cursor: S.map.getCanvas().style.cursor,
      dragging: document.documentElement.classList.contains('map-dragging'),
      active: active?.features?.length ?? 0,
    };
  });

/** Netz in Metern, Schlüssel sortiert (vergleichbar) */
async function netM(app) {
  const n = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
  const nodes = Object.fromEntries(Object.keys(n.nodes).sort().map((k) => [k, xy(n.nodes[k].pos)]));
  const corridors = Object.fromEntries(
    Object.keys(n.corridors)
      .sort()
      .map((k) => {
        const c = n.corridors[k];
        return [k, { a: c.a, b: c.b, A: nodes[c.a] ?? null, B: nodes[c.b] ?? null, shape: c.shape.map(xy), widths: c.cross.map((e) => e.profile.map((s) => s.width)) }];
      }),
  );
  return { nodes, corridors };
}
/** gleiche Netze bis auf Rundung (1e-6 m) */
const sameNet = (a, b) => {
  const r = (v) => JSON.stringify(v, (_, x) => (typeof x === 'number' ? Math.round(x * 1e6) / 1e6 : x));
  return r(a) === r(b);
};

/** gezeichnete Punkte einer Ebene in Metern (doppelte aus Kachelrändern entfernt) */
async function rendered(app, layer) {
  const fs = await app.ev((l) => window.__streetlab.map.queryRenderedFeatures({ layers: [l] }).map((f) => ({ c: f.geometry.coordinates, props: f.properties })), layer);
  const seen = new Set();
  return fs
    .filter((f) => {
      const k = JSON.stringify(f);
      return seen.has(k) ? false : (seen.add(k), true);
    })
    .map((f) => ({ ...f.props, m: xy(f.c) }));
}

/** Straße per Klick auf ihre Fläche wählen */
async function pick(app, expect, x, y, id) {
  await app.click(x, y);
  await app.settled();
  expect((await sel(app)).id, `Straße ${id} gewählt`).toBe(id);
}

/** Auswahl passt zum Netz: gewählte Straße existiert, Griffe liegen auf ihren Punkten, sonst keine Griffe */
async function expectSelection(app, expect, note) {
  const s = await sel(app);
  const v = await rendered(app, 'edit-vertices');
  if (!s.id) {
    if (!s.node) expect(v.length, `${note}: keine Griffe ohne Auswahl`).toBe(0);
    return s;
  }
  const pts = await app.ev((id) => window.__streetlab.store.road(id)?.points ?? null, s.id);
  expect(!!pts, `${note}: gewählte Straße ${s.id} existiert`).toBeTruthy();
  const m = pts.map(xy);
  expect(v.length, `${note}: Griffe je Punkt`).toBe(m.length);
  for (const q of m) expect(v.some((f) => near(f.m, q, 0.05)), `${note}: Griff bei ${fmt(q)}`).toBeTruthy();
  return s;
}

/** kein Zug mehr offen, Ebene „active“ leer, kein Greif-Cursor */
async function expectDragEnded(app, expect, note) {
  const st = await dragState(app);
  expect(st.drag || st.road || st.width, `${note}: Zug beendet ${JSON.stringify(st)}`).toBe(false);
  expect(st.active, `${note}: Ebene „active“ leer`).toBe(0);
  expect(st.cursor, `${note}: kein Greif-Cursor`).not.toBe('grabbing');
  expect(st.dragging, `${note}: Bedienfelder wieder klickbar (map-dragging)`).toBe(false);
  return st;
}

/** Netz-Invarianten, Darstellung, keine Fehler */
async function healthy(app, note) {
  await app.expectHealthy(`${note}: `);
}

const endOf = (n, cid, end = 'B') => n.corridors[cid]?.[end] ?? null;

// ---------------------------------------------------------------- Esc

test('Esc während Endpunkt-Zug, dann loslassen: End- oder Ausgangslage, höchstens ein Schritt, Auswahl stimmig', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const before = await netM(app);
  const d0 = await depth(app);
  await press(app, [50, 0]);
  const at = await moveTo(app, [50, 20]);
  await tap(app, 'Escape');
  await release(app);
  const after = await netM(app);
  const d1 = await depth(app);
  const target = await M(app, at);
  const end = endOf(after, 'A');
  const atEnd = near(end, target, 0.01);
  const atStart = near(end, [50, 0], 1e-6);
  expect(atEnd || atStart, `Ende bei ${fmt(end)}: erwartet Endlage ${fmt(target)} oder Ausgangslage (50, 0)`).toBeTruthy();
  expect(d1.undo - d0.undo, 'Rückgängig-Schritte').toBe(atEnd ? 1 : 0);
  expect(after.corridors.A.A, 'anderes Ende bleibt').toEqual(before.corridors.A.A);
  expect(after.corridors.A.shape, 'Stützpunkt bleibt').toEqual(before.corridors.A.shape);
  await expectDragEnded(app, expect, 'nach Esc');
  const s = await expectSelection(app, expect, 'nach Esc');
  expect(s.id === null || s.id === 'A', `Auswahl ${s.id}`).toBeTruthy();
  await healthy(app, 'nach Esc');
  app.record('esc1', { atEnd, sel: s.id });

  // weiterbewegen nach Esc ändert nichts mehr
  await moveTo(app, [50, 35]);
  await app.settled();
  expect(sameNet(await netM(app), after), 'Mausbewegung nach dem Loslassen ändert das Netz nicht').toBeTruthy();

  if (atEnd) {
    await app.undo();
    expect(sameNet(await netM(app), before), 'Rückgängig: Ausgangslage').toBeTruthy();
    await app.redo();
    expect(sameNet(await netM(app), after), 'Wiederholen: Endlage').toBeTruthy();
  }

  // zweiter Zug: Esc, weiterziehen, dann loslassen
  if ((await sel(app)).id !== 'A') await pick(app, expect, -30, 1, 'A');
  const before2 = await netM(app);
  const d2 = await depth(app);
  const from2 = endOf(before2, 'A');
  await press(app, from2);
  await moveTo(app, [40, 20]);
  await tap(app, 'Escape');
  const at2 = await moveTo(app, [30, 30]);
  await release(app);
  const after2 = await netM(app);
  const end2 = endOf(after2, 'A');
  const t2 = await M(app, at2);
  const ok2 = near(end2, t2, 0.01) || near(end2, from2, 1e-6);
  expect(ok2, `Esc + weiterziehen: Ende ${fmt(end2)}, erwartet Loslass-Lage ${fmt(t2)} oder Ausgangslage ${fmt(from2)}`).toBeTruthy();
  expect((await depth(app)).undo - d2.undo, 'Esc + weiterziehen: Schritte').toBe(near(end2, from2, 1e-6) ? 0 : 1);
  await expectDragEnded(app, expect, 'Esc + weiterziehen');
  await expectSelection(app, expect, 'Esc + weiterziehen');
  await healthy(app, 'Esc + weiterziehen');
});

// ---------------------------------------------------------------- Strg+Z / Strg+Y

test('Strg+Z während Endpunkt-Zug: kein halber Zug, Stapel konsistent', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const s0 = await netM(app);
  // vorheriger Schritt: Stützpunkt verschieben
  await press(app, [-10, 0]);
  await moveTo(app, [-10, 6]);
  await release(app);
  const s1 = await netM(app);
  expect(near(s1.corridors.A.shape[0], s0.corridors.A.shape[0], 1), 'Stützpunkt verschoben').toBeFalsy();
  const d1 = await depth(app);

  await press(app, [50, 0]);
  await moveTo(app, [50, 20]);
  await tap(app, 'Control+z');
  // mitten im Zug: höchstens der Zug selbst ist zurückgenommen, der Schritt davor bleibt
  const mid = await netM(app);
  expect(mid.corridors.A?.shape, 'Strg+Z im Zug nimmt den vorherigen Schritt nicht zurück').toEqual(s1.corridors.A.shape);
  const at = await moveTo(app, [50, 30]);
  await release(app);
  const s2 = await netM(app);
  const d2 = await depth(app);
  const target = await M(app, at);
  expect(near(endOf(s2, 'A'), target, 0.01), `Ende an der Loslass-Lage ${fmt(endOf(s2, 'A'))} ≈ ${fmt(target)}`).toBeTruthy();
  expect(s2.corridors.A.shape, 'Stützpunkt wie nach dem ersten Schritt').toEqual(s1.corridors.A.shape);
  expect(d2.undo, 'genau ein Schritt für den Zug').toBe(d1.undo + 1);
  await expectDragEnded(app, expect, 'Strg+Z im Zug');
  await expectSelection(app, expect, 'Strg+Z im Zug');
  await healthy(app, 'Strg+Z im Zug');

  // danach definierte Stände
  await app.undo();
  expect(sameNet(await netM(app), s1), 'Strg+Z: Stand vor dem Zug').toBeTruthy();
  await app.undo();
  expect(sameNet(await netM(app), s0), 'Strg+Z: Ausgangsstand').toBeTruthy();
  await app.redo();
  expect(sameNet(await netM(app), s1), 'Strg+Y: Stützpunkt wieder verschoben').toBeTruthy();
  await app.redo();
  expect(sameNet(await netM(app), s2), 'Strg+Y: Zug wieder da').toBeTruthy();
  await healthy(app, 'nach Rückgängig/Wiederholen');
});

test('Strg+Y während Endpunkt-Zug: kein halber Zug, Stapel konsistent', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const s0 = await netM(app);
  await press(app, [-10, 0]);
  await moveTo(app, [-10, 6]);
  await release(app);
  const s1 = await netM(app);
  await app.undo();
  expect(sameNet(await netM(app), s0), 'zurückgenommen').toBeTruthy();
  expect((await depth(app)).redo, 'ein Schritt zum Wiederholen').toBe(1);

  await press(app, [50, 0]);
  await moveTo(app, [50, 20]);
  await tap(app, 'Control+y');
  const at = await moveTo(app, [50, 30]);
  await release(app);
  const s2 = await netM(app);
  const target = await M(app, at);
  expect(near(endOf(s2, 'A'), target, 0.01), `Ende an der Loslass-Lage ${fmt(endOf(s2, 'A'))} ≈ ${fmt(target)}`).toBeTruthy();
  const redone = sameNet(s2.corridors.A.shape, s1.corridors.A.shape);
  expect(redone || sameNet(s2.corridors.A.shape, s0.corridors.A.shape), 'Stützpunkt: alt oder wiederhergestellt, nichts dazwischen').toBeTruthy();
  const d2 = await depth(app);
  expect(d2.undo, 'Schritte: Zug (+ ggf. wiederholter Schritt)').toBe(redone ? 2 : 1);
  expect(d2.redo, 'Wiederholen-Stapel nach neuem Zug leer').toBe(0);
  await expectDragEnded(app, expect, 'Strg+Y im Zug');
  await expectSelection(app, expect, 'Strg+Y im Zug');
  await healthy(app, 'Strg+Y im Zug');
  app.record('redone', redone);

  await app.undo();
  const back = await netM(app);
  expect(near(endOf(back, 'A'), [50, 0], 1e-6), `Strg+Z: Ende zurück ${fmt(endOf(back, 'A'))}`).toBeTruthy();
  await app.redo();
  expect(sameNet(await netM(app), s2), 'Strg+Y: Zug wieder da').toBeTruthy();
  await healthy(app, 'nach Rückgängig/Wiederholen');
});

test('Strg+Z vor der ersten Bewegung nimmt die gezogene Straße zurück: kein Fehler, kein Geisterknoten', async ({ app, expect }) => {
  await app.draw([[-50, 0], [50, 0]]);
  const s1 = await netM(app);
  const id = Object.keys(s1.corridors)[0];
  expect((await sel(app)).id, 'neue Straße gewählt').toBe(id);
  await app.settled();
  await press(app, [50, 0]);
  await tap(app, 'Control+z');
  expect(Object.keys((await netM(app)).corridors), 'Straße zurückgenommen').toHaveLength(0);
  await moveTo(app, [50, 20]);
  await moveTo(app, [50, 30]);
  await release(app);
  const s2 = await netM(app);
  expect(s2, 'Netz leer, kein halber Zug').toEqual({ nodes: {}, corridors: {} });
  await expectDragEnded(app, expect, 'nach Zug ohne Straße');
  await expectSelection(app, expect, 'nach Zug ohne Straße');
  await healthy(app, 'nach Zug ohne Straße');
  await app.redo();
  expect(sameNet(await netM(app), s1), 'Strg+Y: Straße unverändert wieder da').toBeTruthy();
  await app.undo();
  expect(Object.keys((await netM(app)).corridors), 'Strg+Z: wieder leer').toHaveLength(0);
  await healthy(app, 'Ende');
});

// ---------------------------------------------------------------- Entf

/** Entf im Zug: Straße bleibt (Zug endet dort) oder ist weg und der Zug endet sauber */
async function deleteDuring(app, expect, { grab, to, then, note }) {
  const before = await netM(app);
  const d0 = await depth(app);
  await press(app, grab);
  await moveTo(app, to);
  await tap(app, 'Delete');
  await moveTo(app, then);
  await release(app);
  const after = await netM(app);
  const gone = !after.corridors.A;
  await expectDragEnded(app, expect, note);
  await expectSelection(app, expect, note);
  await healthy(app, note);
  if (gone) {
    expect(Object.keys(after.corridors), `${note}: nur A gelöscht`).toEqual(Object.keys(before.corridors).filter((k) => k !== 'A'));
    // Löschen ist rückgängig machbar und stellt den Stand vor dem Zug her (ggf. zwei Schritte)
    const n = (await depth(app)).undo - d0.undo;
    expect(n >= 1 && n <= 2, `${note}: Schritte ${n}`).toBeTruthy();
    for (let i = 0; i < n; i++) await app.undo();
    expect(sameNet(await netM(app), before), `${note}: Rückgängig stellt Stand vor dem Zug her`).toBeTruthy();
  } else {
    expect(Object.keys(after.corridors), `${note}: Straßen unverändert`).toEqual(Object.keys(before.corridors));
  }
  await healthy(app, `${note} (Ende)`);
  return gone;
}

test('Entf während Endpunkt-Zug: Straße bleibt oder Zug endet sauber', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const gone = await deleteDuring(app, expect, { grab: [50, 0], to: [50, 20], then: [50, 30], note: 'Entf im Endpunkt-Zug' });
  app.record('gone', gone);
});

test('Entf während Stützpunkt-Zug: Straße bleibt oder Zug endet sauber', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const gone = await deleteDuring(app, expect, { grab: [-10, 0], to: [-10, 10], then: [-10, 20], note: 'Entf im Stützpunkt-Zug' });
  app.record('gone', gone);
});

test('Entf während Straßen- und Breitenzug: Straße bleibt oder Zug endet sauber', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const g1 = await deleteDuring(app, expect, { grab: [-38, 4], to: [-38, 14], then: [-38, 20], note: 'Entf im Straßenzug' });
  if (g1 || (await sel(app)).id !== 'A') {
    // Straße wiederherstellen und neu wählen
    if (!(await netM(app)).corridors.A) await app.undo();
    await app.key('Escape');
    await pick(app, expect, -30, 1, 'A');
  }
  const y = (await netM(app)).corridors.A.A[1];
  const g2 = await deleteDuring(app, expect, { grab: [0, y - 7.5], to: [0, y - 9], then: [0, y - 10], note: 'Entf im Breitenzug' });
  app.record('gone', [g1, g2]);
});

// ---------------------------------------------------------------- Werkzeugtasten

/**
 * Taste im Endpunkt-Zug. Erlaubt: Zug läuft bis zum Loslassen weiter (Ende an der Loslass-Lage),
 * Zug endet beim Tastendruck (Ende dort, danach folgt nichts mehr) oder Zug verworfen.
 */
async function keyDuring(app, expect, key, check) {
  await pick(app, expect, -30, 1, 'A');
  const before = await netM(app);
  const d0 = await depth(app);
  await press(app, [50, 0]);
  const p1 = await moveTo(app, [50, 20]);
  const m1 = await M(app, p1);
  await tap(app, key);
  const st1 = await dragState(app);
  const mid = await netM(app);
  expect(near(endOf(mid, 'A'), m1, 0.01) || near(endOf(mid, 'A'), [50, 0], 1e-6), `${key}: kein Sprung beim Tastendruck ${fmt(endOf(mid, 'A'))}`).toBeTruthy();
  const p2 = await moveTo(app, [50, 30]);
  const m2 = await M(app, p2);
  const st2 = await dragState(app);
  const moving = await netM(app);
  if (st2.drag) expect(near(endOf(moving, 'A'), m2, 0.01), `${key}: Zug läuft noch, Ende folgt aber nicht der Maus (${fmt(endOf(moving, 'A'))} statt ${fmt(m2)})`).toBeTruthy();
  await release(app);
  const after = await netM(app);
  const end = endOf(after, 'A');
  const n = (await depth(app)).undo - d0.undo;
  const atRelease = near(end, m2, 0.01);
  const atKey = !st1.drag && near(end, m1, 0.01);
  const atStart = near(end, [50, 0], 1e-6);
  expect(atRelease || atKey || atStart, `${key}: Endlage ${fmt(end)} — erwartet Loslass-Lage ${fmt(m2)}${st1.drag ? '' : `, Tastendruck-Lage ${fmt(m1)}`} oder Ausgangslage`).toBeTruthy();
  expect(n, `${key}: Rückgängig-Schritte`).toBe(atStart ? 0 : 1);
  expect(after.corridors.A.A, `${key}: anderes Ende bleibt`).toEqual(before.corridors.A.A);
  expect(Object.keys(after.corridors), `${key}: keine neue Straße`).toEqual(['A']);
  expect(Object.keys(after.nodes).length, `${key}: keine neuen Knoten`).toBe(2);
  await expectDragEnded(app, expect, key);
  await check(after);
  await healthy(app, key);
  if (!atStart) {
    await app.undo();
    expect(sameNet(await netM(app), before), `${key}: Rückgängig stellt Ausgangslage her`).toBeTruthy();
  }
  app.record(key, { atRelease, atKey, atStart, st1: st1.drag });
}

/** Entwurf des Zeichenwerkzeugs (Punkte, Vorschau) */
const draftState = (app) =>
  app.ev(async () => {
    const S = window.__streetlab;
    const e = S.editor;
    const d = await S.map.getSource('draft').getData();
    const pts = (d?.features ?? []).filter((f) => f.geometry.type === 'Point' && !f.properties?.snap);
    return { draft: e.draft.length, curve: e.curve, road: !!e.draftRoad(), lines: (d?.features ?? []).filter((f) => f.geometry.type === 'LineString').length, fixed: pts.length };
  });

test('D während Endpunkt-Zug: Zug endet sauber, kein Punkt im Zeichenwerkzeug', { project: ACHSE }, async ({ app, expect }) => {
  await keyDuring(app, expect, 'd', async () => {
    expect((await sel(app)).mode, 'Zeichnen aktiv').toBe('draw');
    const d = await draftState(app);
    expect(d.draft, 'kein Entwurfspunkt').toBe(0);
    expect(d.road, 'keine Entwurfsstraße').toBe(false);
    expect(d.lines, 'keine Entwurfslinie').toBe(0);
  });
});

test('K während Endpunkt-Zug: Zug endet sauber, kein Anfang im Kurvenwerkzeug', { project: ACHSE }, async ({ app, expect }) => {
  await keyDuring(app, expect, 'k', async () => {
    expect((await sel(app)).mode, 'Kurve aktiv').toBe('curve');
    const d = await draftState(app);
    expect(d.curve, 'kein Kurvenanfang').toBe(null);
    expect(d.road, 'keine Entwurfsstraße').toBe(false);
  });
});

test('R während Endpunkt-Zug: Zug endet sauber, kein Kreisverkehr', { project: ACHSE }, async ({ app, expect }) => {
  await keyDuring(app, expect, 'r', async () => {
    expect((await sel(app)).mode, 'Kreisverkehr aktiv').toBe('roundabout');
    const prev = await app.ev(async () => (await window.__streetlab.map.getSource('rb-preview').getData())?.features?.length ?? 0);
    expect(prev, 'keine Kreisverkehr-Vorschau').toBe(0);
    expect(await app.ev(() => window.__streetlab.map.dragPan.isEnabled()), 'Karte wieder verschiebbar').toBe(true);
  });
});

test('M während Endpunkt-Zug: Zug endet sauber, kein Messpunkt', { project: ACHSE }, async ({ app, expect }) => {
  await keyDuring(app, expect, 'm', async () => {
    expect((await sel(app)).mode, 'Messen aktiv').toBe('measure');
    const r = await app.ev(() => window.__streetlab.measure.result);
    expect(r.points, 'kein Messpunkt').toBe(0);
  });
});

test('P während Endpunkt-Zug: Seitenleiste ein/aus, Karte ändert Größe, keine falsche Endlage', { project: ACHSE }, async ({ app, expect }) => {
  const w0 = await app.ev(() => window.__streetlab.map.getCanvas().clientWidth);
  const hidden0 = await app.ev(() => document.documentElement.classList.contains('panel-hidden'));
  await keyDuring(app, expect, 'p', async () => {
    expect((await sel(app)).mode, 'Auswahl bleibt').toBe('select');
    expect(await app.ev(() => document.documentElement.classList.contains('panel-hidden')), 'Seitenleiste umgeschaltet').toBe(!hidden0);
    const w1 = await app.ev(() => window.__streetlab.map.getCanvas().clientWidth);
    expect(w1 !== w0, `Karte hat andere Breite (${w0} → ${w1})`).toBeTruthy();
    await expectSelection(app, expect, 'nach P');
  });
});

// ---------------------------------------------------------------- Leertaste

test('Leertaste während Endpunkt-Zug: Simulation startet, Zug läuft weiter, ein Schritt', { project: ACHSE, timeout: 60000 }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const before = await netM(app);
  const d0 = await depth(app);
  await press(app, [50, 0]);
  await moveTo(app, [50, 20]);
  await tap(app, ' ');
  expect(await app.ev(() => window.__streetlab.sim.running), 'Simulation läuft').toBe(true);
  expect((await dragState(app)).drag, 'Zug läuft weiter').toBe(true);
  await spySim(app);
  const at = await moveTo(app, [50, 30]);
  const target = await M(app, at);
  expect(near(endOf(await netM(app), 'A'), target, 0.01), 'Ende folgt der Maus bei laufender Simulation').toBeTruthy();
  await release(app);
  const after = await netM(app);
  expect(near(endOf(after, 'A'), target, 0.01), `Ende an der Loslass-Lage ${fmt(endOf(after, 'A'))} ≈ ${fmt(target)}`).toBeTruthy();
  expect((await depth(app)).undo - d0.undo, 'genau ein Rückgängig-Schritt').toBe(1);
  await expectDragEnded(app, expect, 'Leertaste im Zug');
  await expectSelection(app, expect, 'Leertaste im Zug');
  await expectFn.poll(() => app.ev(() => window.__e2e.rebuilds >= 1 && !window.__streetlab.sim.net.__e2e), { timeout: 10000, message: 'Simulation übernimmt das gezogene Netz' });
  await expectSimNear(app, expect, endOf(after, 'A'), 'nach dem Zug');
  expect(await app.ev(() => window.__streetlab.sim.running), 'Simulation läuft weiter').toBe(true);
  await healthy(app, 'Leertaste im Zug');
  await app.undo();
  expect(sameNet(await netM(app), before), 'Rückgängig: Ausgangslage').toBeTruthy();
  await tap(app, ' ');
  expect(await app.ev(() => window.__streetlab.sim.running), 'Leertaste hält an').toBe(false);
  await healthy(app, 'Ende');
});

// ---------------------------------------------------------------- Fokusverlust

/** Fenster verliert den Fokus (z. B. Alt+Tab mit gedrückter Maus): Loslassen kommt nie an */
const blur = (app) => app.ev(() => window.dispatchEvent(new Event('blur')));
/** Maus ohne gedrückte Taste über die Karte (Rückkehr ins Fenster) */
const hover = async (app, at) => {
  const p = await P(app, ...at);
  await app.ev((q) => {
    const c = window.__streetlab.map.getCanvas();
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: q.x, clientY: q.y, bubbles: true, buttons: 0 }));
  }, p);
  await frames(app);
};

async function blurDuring(app, expect, { grab, to, after, note, check }) {
  const before = await netM(app);
  const d0 = await depth(app);
  await press(app, grab);
  await moveTo(app, to);
  const during = await dragState(app);
  expect(during.drag || during.road || during.width, `${note}: Zug läuft`).toBe(true);
  const mid = await netM(app);
  expect(sameNet(mid, before), `${note}: Zug hat etwas bewegt`).toBe(false);
  await blur(app);
  await frames(app);
  await expectDragEnded(app, expect, `${note} nach Fokusverlust`);
  expect((await dragState(app)).cursor, `${note}: Cursor zurückgesetzt`).toBe('');
  expect((await depth(app)).undo - d0.undo, `${note}: ein Rückgängig-Schritt`).toBe(1);
  // zurück im Fenster, ohne Taste: nichts folgt mehr der Maus
  await hover(app, after);
  expect(sameNet(await netM(app), mid), `${note}: Maus ohne Taste bewegt nichts mehr`).toBeTruthy();
  await app.page.mouse.up();
  await app.settled();
  expect(sameNet(await netM(app), mid), `${note}: späteres Loslassen ändert nichts`).toBeTruthy();
  expect((await depth(app)).undo - d0.undo, `${note}: weiterhin ein Schritt`).toBe(1);
  await check?.(mid);
  await expectSelection(app, expect, note);
  await healthy(app, note);
  await app.undo();
  expect(sameNet(await netM(app), before), `${note}: Rückgängig stellt Ausgangslage her`).toBeTruthy();
}

test('Fokusverlust während Knoten-Zug: Zug endet, Cursor zurück, ein Schritt', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  await blurDuring(app, expect, { grab: [50, 0], to: [50, 20], after: [20, 30], note: 'Knoten-Zug' });
});

test('Fokusverlust während Straßen-Zug: Zug endet, Cursor zurück, ein Schritt', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  await blurDuring(app, expect, { grab: [-38, 4], to: [-38, 16], after: [-20, 30], note: 'Straßen-Zug' });
});

test('Fokusverlust während Breiten-Zug: Zug endet, Cursor zurück, ein Schritt', { project: ACHSE }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  await blurDuring(app, expect, {
    grab: [0, -7.5],
    to: [0, -9.5],
    after: [0, -14],
    note: 'Breiten-Zug',
    check: async (mid) => expect(mid.corridors.A.widths[0][5], 'Gehweg rechts verbreitert').toBeGreaterThan(3.5),
  });
});

// ---------------------------------------------------------------- Ziehen bei laufender Simulation

/** Simulation beobachten: Neuaufbauten, neue Worker, Uhrzeiten */
async function spySim(app) {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    if (window.__e2e) return;
    const spy = (window.__e2e = { rebuilds: 0, launches: 0, times: [] });
    const rb = s.rebuild.bind(s);
    s.rebuild = () => {
      spy.rebuilds++;
      return rb();
    };
    const la = s.launch.bind(s);
    s.launch = (...a) => {
      spy.launches++;
      return la(...a);
    };
    const os = s.onStats;
    s.onStats = (st) => {
      if (st) spy.times.push(st.time);
      os(st);
    };
    if (s.net) s.net.__e2e = true;
  });
}
const simState = (app) =>
  app.ev(() => {
    const s = window.__streetlab.sim;
    const e = window.__e2e;
    return { running: s.running, error: s.error, time: s.stats?.time ?? null, rebuilds: e.rebuilds, launches: e.launches, times: e.times.slice(), marked: !!s.net?.__e2e };
  });
/** Netz der Simulation neu markieren (Neuaufbau erkennbar) */
const markSimNet = (app) => app.ev(() => (window.__streetlab.sim.net.__e2e = true));

/** Simulation starten und laufen lassen, bis Kennzahlen kommen */
async function runSim(app) {
  await app.page.keyboard.press(' ');
  await expectFn.poll(() => app.ev(() => window.__streetlab.sim.running && (window.__streetlab.sim.stats?.time ?? 0) > 0.5), { timeout: 20000, message: 'Simulation läuft' });
  await spySim(app);
}

/** Simulationsnetz hat einen Knoten oder ein Kantenende bei p (Meter) */
async function expectSimNear(app, expect, p, note) {
  const d = await app.ev((q) => {
    const net = window.__streetlab.sim.net;
    let best = Infinity;
    const pts = [...net.edges.flatMap((e) => [e.shape[0], e.shape[e.shape.length - 1]]), ...[...net.nodes.values()].map((n) => n.pos)];
    for (const v of pts) {
      const ll = net.toLngLat(v);
      const k = Math.cos((ll[1] * Math.PI) / 180);
      best = Math.min(best, Math.hypot((ll[0] - q[0]) * 111320 * k, (ll[1] - q[1]) * 111320));
    }
    return best;
  }, ll(...p));
  expect(d, `${note}: Simulationsnetz endet bei ${fmt(p)} (Abstand ${d.toFixed(2)} m)`).toBeLessThan(0.5);
}

/** Uhr läuft nur vorwärts und weiter; Neuaufbau nach Zug und nach Rückgängig */
async function simDrag(app, expect, { grab, to, note, check, simCheck }) {
  await runSim(app);
  const d0 = await depth(app);
  const before = await netM(app);
  const s0 = await simState(app);
  await press(app, grab);
  await moveTo(app, [(grab[0] + to[0]) / 2, (grab[1] + to[1]) / 2]);
  const at = await moveTo(app, to);
  const target = await M(app, at);
  await release(app);
  const after = await netM(app);
  expect((await depth(app)).undo - d0.undo, `${note}: ein Rückgängig-Schritt`).toBe(1);
  await check(after, target, before);
  await expectDragEnded(app, expect, note);
  // Neuaufbau mit neuem Netz, läuft weiter
  await expectFn.poll(async () => {
    const s = await simState(app);
    return s.rebuilds > s0.rebuilds && !s.marked;
  }, { timeout: 10000, message: `${note}: Simulation baut das Netz neu auf` });
  await simCheck?.(after);
  const s1 = await simState(app);
  await expectFn.poll(async () => (await simState(app)).times.length >= s1.times.length + 3, { timeout: 15000, message: `${note}: Kennzahlen nach dem Neuaufbau` });
  const s2 = await simState(app);
  expect(s2.running, `${note}: Simulation läuft weiter`).toBe(true);
  expect(s2.error, `${note}: keine Simulationsmeldung`).toBe(null);
  expect(s2.times.at(-1), `${note}: Uhr läuft weiter`).toBeGreaterThan(s1.times.at(-1) ?? s0.time);
  const back = s2.times.findIndex((t, i) => i && t < s2.times[i - 1]);
  expect(back, `${note}: Uhr springt nicht zurück (${s2.times.map((t) => t.toFixed(1)).join(' ')})`).toBe(-1);
  expect(s2.times[0], `${note}: Uhr nach dem Neuaufbau nicht vor dem Stand davor`).toBeGreaterThanOrEqual(s0.time);
  await healthy(app, note);

  // Rückgängig: wieder Neuaufbau
  await markSimNet(app);
  const r0 = (await simState(app)).rebuilds;
  await app.undo();
  expect(sameNet(await netM(app), before), `${note}: Rückgängig stellt Ausgangslage her`).toBeTruthy();
  await expectFn.poll(async () => {
    const s = await simState(app);
    return s.rebuilds > r0 && !s.marked;
  }, { timeout: 10000, message: `${note}: Neuaufbau nach Rückgängig` });
  const s3 = await simState(app);
  await expectFn.poll(async () => (await simState(app)).times.length >= s3.times.length + 2, { timeout: 15000, message: `${note}: Kennzahlen nach Rückgängig` });
  const s4 = await simState(app);
  expect(s4.running, `${note}: läuft nach Rückgängig weiter`).toBe(true);
  expect(s4.error, `${note}: keine Meldung nach Rückgängig`).toBe(null);
  const back2 = s4.times.findIndex((t, i) => i && t < s4.times[i - 1]);
  expect(back2, `${note}: Uhr springt nach Rückgängig nicht zurück`).toBe(-1);
  await healthy(app, `${note} (Rückgängig)`);
  // anhalten: weitere Zeit läuft nicht in den Fingerabdruck
  await tap(app, ' ');
  expect(await app.ev(() => window.__streetlab.sim.running), `${note}: angehalten`).toBe(false);
  return { s0, s2, s4 };
}

test('Knoten ziehen bei laufender Simulation: Neuaufbau, läuft weiter, Uhr stetig, Rückgängig baut neu auf', { project: T, timeout: 90000 }, async ({ app, expect }) => {
  await pick(app, expect, -30, 1, 'A');
  const { s0, s2 } = await simDrag(app, expect, {
    grab: [0, 0],
    to: [6, 8],
    note: 'Knoten',
    check: async (after, target) => {
      const n = after.corridors.A.b;
      expect(near(after.nodes[n], target, 0.01), `Knoten an der Maus ${fmt(after.nodes[n])} ≈ ${fmt(target)}`).toBeTruthy();
      expect(after.corridors.B.a === n && after.corridors.C.a === n, 'alle drei Arme hängen am Knoten').toBeTruthy();
    },
    simCheck: (after) => expectSimNear(app, expect, after.nodes[after.corridors.A.b], 'Knoten (verschobene Einmündung)'),
  });
  // Knoten verschoben: Spurlängen ändern sich, neuer Worker
  expect(s2.launches, 'neuer Simulationslauf mit neuem Netz').toBeGreaterThan(s0.launches);
});

test('Straße ziehen bei laufender Simulation: Neuaufbau, läuft weiter, Uhr stetig, Rückgängig baut neu auf', { project: T, timeout: 90000 }, async ({ app, expect }) => {
  await pick(app, expect, 1, 30, 'C');
  await simDrag(app, expect, {
    grab: [3, 30],
    to: [13, 30],
    note: 'Straße',
    check: async (after, target, before) => {
      const dx = after.corridors.C.B[0] - before.corridors.C.B[0];
      const dy = after.corridors.C.B[1] - before.corridors.C.B[1];
      expect(dx, `Straße nach rechts verschoben (dx ${dx.toFixed(2)})`).toBeCloseTo(10, 0.3);
      expect(Math.abs(dy), 'kaum quer').toBeLessThan(0.3);
      expect(near(after.corridors.C.A, [before.corridors.C.A[0] + dx, before.corridors.C.A[1] + dy], 1e-6), 'beide Enden gleich verschoben').toBeTruthy();
      expect(after.corridors.A.B, 'West folgt dem Knoten').toEqual(after.corridors.C.A);
    },
    simCheck: (after) => expectSimNear(app, expect, after.corridors.C.B, 'Straße (Ende Nord)'),
  });
});

test('Breite ziehen bei laufender Simulation: Neuaufbau, läuft weiter, Uhr stetig, Rückgängig baut neu auf', { project: T, timeout: 90000 }, async ({ app, expect }) => {
  await pick(app, expect, 1, 30, 'C');
  const handles = await rendered(app, 'width-handles');
  const h = handles.find((f) => f.k === 5);
  expect(!!h && near(h.m, [7.5, 20], 0.05), `Breiten-Griff rechts bei (7,5, 20): ${fmt(h?.m)}`).toBeTruthy();
  await simDrag(app, expect, {
    grab: [7.5, 20],
    to: [9.5, 20],
    note: 'Breite',
    check: async (after, target) => {
      const w = after.corridors.C.widths[0][5];
      expect(w, `Gehweg rechts folgt der Maus (${w})`).toBeCloseTo(2.5 + (target[0] - 7.5), 0.06);
      expect(after.corridors.C.widths[0].slice(0, 5), 'übrige Streifen unverändert').toEqual([2.5, 2, 3, 3, 2]);
    },
  });
});
