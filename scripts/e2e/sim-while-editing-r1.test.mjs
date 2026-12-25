// Simulation und Werkzeuge: Zufahrtspunkte beim Zeichnen, Messen, Abschnitt, Auswahl, Löschen.
import { ExpectError, expect, ll, xy, test } from './lib.mjs';

const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
const SIG = { kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: false, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 };

/** Hauptstraße mit drei Querstraßen, Ampeln */
function mainStreet() {
  const xs = [0, 200, 400];
  let n = 0;
  const S = (type, width, dir = 1) => ({ id: `u${n++}`, type, width, dir, lineRight: 'auto' });
  const prof = () => [S('sidewalk', 2.5), S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2.5)];
  return {
    version: 1,
    name: 'Simulation beim Bearbeiten',
    view: { center: ll(200, 0), zoom: 16.4 },
    roads: [
      { id: 'haupt', name: 'Hauptstraße', profile: prof(), points: [[-200, 0], ...xs.map((x) => [x, 0]), [600, 0]].map(([x, y]) => ll(x, y)) },
      ...xs.map((x, i) => ({ id: 'q' + i, name: 'Querstraße ' + (i + 1), profile: prof(), points: [ll(x, -150), ll(x, 0), ll(x, 150)] })),
    ],
    junctions: Object.fromEntries(xs.map((x) => [key(ll(x, 0)), { ...SIG }])),
  };
}
const PROJECT = { project: mainStreet() };
const ALL = ['haupt-4:b', 'haupt:a', 'q0-2:b', 'q0:a', 'q1-2:b', 'q1:a', 'q2-2:b', 'q2:a'];

// ---------------------------------------------------------------- Hilfen

/** Abweichungen sammeln, am Ende gemeinsam melden */
function collect() {
  const list = [];
  return {
    check: (cond, msg) => void (!cond && list.push(msg)),
    /** Block mit harten Erwartungen; Fehler wird gesammelt */
    soft: async (label, fn) => {
      try {
        await fn();
      } catch (e) {
        list.push(`${label}: ${e?.message ?? e}`);
      }
    },
    done: (note) => {
      if (list.length) throw new ExpectError(`${note}: ${list.join(' · ')}`);
    },
  };
}

const entryIds = (app) => app.ev(() => window.__streetlab.sim.entries.map((e) => e.id).sort());

/** Simulation starten und sofort anhalten (Zeit 0), Zufahrten abwarten */
async function pausedSim(app) {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
  });
  await expect.poll(async () => JSON.stringify(await entryIds(app)) === JSON.stringify(ALL), { message: 'acht Zufahrten' });
  const s = await app.ev(() => ({ running: window.__streetlab.sim.running, active: window.__streetlab.sim.active }));
  expect(s, 'Simulation pausiert').toEqual({ running: false, active: true });
}

/** Karte auf den Zufahrtspunkt; Seitenpixel, sobald er gezeichnet ist */
async function entryPx(app, id, zoom = 17.5) {
  await app.ev(
    ([id, z]) => {
      const S = window.__streetlab;
      S.map.jumpTo({ center: S.sim.entries.find((x) => x.id === id).lngLat, zoom: z });
    },
    [id, zoom],
  );
  await app.settled();
  return expect.poll(
    () =>
      app.ev((id) => {
        const S = window.__streetlab;
        const e = S.sim.entries.find((x) => x.id === id);
        if (!e) return false;
        const p = S.map.project(e.lngLat);
        const hit = S.map.queryRenderedFeatures([p.x, p.y], { layers: ['sim-entries'] }).some((f) => f.properties.id === id);
        const r = document.getElementById('map').getBoundingClientRect();
        return hit && { x: Math.round(p.x + r.left), y: Math.round(p.y + r.top), lngLat: e.lngLat };
      }, id),
    { message: `Zufahrtspunkt ${id} gezeichnet` },
  );
}

/** Lage des Zufahrtspunkts in Metern */
const entryXY = (app, id) => app.ev((id) => window.__streetlab.sim.entries.find((x) => x.id === id)?.lngLat, id).then((q) => q && xy(q));

const cursor = (app) => app.ev(() => window.__streetlab.map.getCanvas().style.cursor);
const draftLen = (app) => app.ev(() => window.__streetlab.editor.draft.length);
const selected = (app) => app.ev(() => window.__streetlab.editor.selectedId);
/** angedockter Zufahrts-Editor: ID oder null */
const dockEntry = (app) => app.ev(() => document.querySelector('#dock .sim-entry')?.getAttribute('data-entry') ?? null);
const dockCards = (app) => app.page.locator('#dock .dock-card').count();
const measureResult = (app) => app.ev(() => ({ ...window.__streetlab.measure.result }));
const crossOf = (app, id) => app.ev((id) => JSON.stringify(window.__streetlab.store.project.net.corridors[id]?.cross ?? null), id);
const viewOf = (app) => app.ev(() => ({ c: window.__streetlab.map.getCenter().toArray(), z: window.__streetlab.map.getZoom() }));

/** Maus an Seitenpixel, mit Anfahrt */
const moveTo = (page, p, steps = 6) => page.mouse.move(p.x, p.y, { steps });
async function clickAt(app, p) {
  await moveTo(app.page, p);
  await app.page.mouse.down();
  await app.page.mouse.up();
  await app.settled();
}

// ---------------------------------------------------------------- Zeichnen

test('Zeichnen, Simulation pausiert: Klick auf Zufahrtspunkt setzt Entwurfspunkt, kein Zufahrts-Editor', PROJECT, async ({ app, expect }) => {
  await pausedSim(app);
  const p = await entryPx(app, 'haupt:a');
  const marker = await entryXY(app, 'haupt:a');
  const before = await app.counts();
  await app.tool('draw');
  await clickAt(app, p);
  const draft = await draftLen(app);
  const open = await dockEntry(app);
  app.record('zeichnen', { draft, open });
  const c = collect();
  c.check(!(draft > 0 && open), `doppeltes Verhalten: Entwurfspunkt (${draft}) und Zufahrts-Editor (${open}) zugleich`);
  c.check(draft === 1, `Entwurfspunkt erwartet, Entwurf hat ${draft} Punkte`);
  c.check(open === null, `Zufahrts-Editor im Zeichenmodus geöffnet (${open})`);
  c.check((await app.mode()) === 'draw', `Werkzeug gewechselt: ${await app.mode()}`);

  // Entwurf weiterführen: Straße beginnt am Zufahrtspunkt
  await c.soft('Straße fertigstellen', async () => {
    await app.click(marker[0] - 40, marker[1] + 40);
    await app.key('Enter');
    expect((await app.counts()).corridors, 'neue Straße').toBe(before.corridors + 1);
    const id = await selected(app);
    const road = (await app.corridors()).find((r) => r.id === id);
    expect(!!road, 'neue Straße gewählt').toBe(true);
    const d = Math.hypot(road.points[0][0] - marker[0], road.points[0][1] - marker[1]);
    expect(d, `Anfang am Zufahrtspunkt ${JSON.stringify(road.points[0])}`).toBeLessThan(10);
    await app.expectHealthy();
  });
  c.done('Klick auf Zufahrt im Zeichenmodus');
});

// ---------------------------------------------------------------- Messen und Abschnitt

test('Messen, Simulation pausiert: Klick auf Zufahrtspunkt öffnet keinen Editor, Messung bleibt', PROJECT, async ({ page, app, expect }) => {
  await pausedSim(app);
  const p = await entryPx(app, 'haupt:a');
  const m = await entryXY(app, 'haupt:a');
  const before = await app.project();
  await app.tool('measure');
  // zwei Punkte abseits der Straße, dann der Zufahrtspunkt
  const a = [m[0] - 40, m[1] + 30];
  const b = [m[0] - 20, m[1] + 30];
  await app.click(...a);
  await app.click(...b);
  await app.settled();
  expect((await measureResult(app)).points, 'zwei Messpunkte').toBe(2);
  await clickAt(app, p);
  let r = await measureResult(app);
  const open = await dockEntry(app);
  app.record('messen', { points: r.points, open });
  const c = collect();
  c.check(open === null, `Zufahrts-Editor beim Messen geöffnet (${open})`);
  c.check(r.points === 3, `Messung hat ${r.points} statt 3 Punkte`);
  c.check((await app.mode()) === 'measure', `Werkzeug gewechselt: ${await app.mode()}`);
  c.check(await page.locator('[data-dialog=measure]').isVisible(), 'Messfeld nicht sichtbar');

  // abschließen: Länge = beide Strecken
  await c.soft('Messung abschließen', async () => {
    await page.keyboard.press('Enter');
    await app.settled();
    r = await measureResult(app);
    const want = Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.hypot(m[0] - b[0], m[1] - b[1]);
    expect(r.done, 'Messung abgeschlossen').toBe(true);
    expect(r.points, 'Punkte nach Enter').toBe(3);
    expect(r.length, 'Gesamtlänge').toBeCloseTo(want, 0.5);
    expect(await page.locator('[data-measure=length]').getAttribute('data-value'), 'Anzeige').toBe(r.length.toFixed(2));
    expect(await app.project(), 'Netz unverändert').toEqual(before);
    await app.expectHealthy();
  });
  c.done('Klick auf Zufahrt beim Messen');
});

test('Abschnitt ziehen, Simulation pausiert: Klick und Zug auf Zufahrtspunkt öffnen keinen Editor', PROJECT, async ({ page, app, expect }) => {
  await pausedSim(app);
  let p = await entryPx(app, 'haupt:a');
  const cross0 = await crossOf(app, 'haupt');
  const counts0 = await app.counts();
  await app.tool('section');
  const c = collect();
  // Klick auf den Punkt
  await clickAt(app, p);
  let open = await dockEntry(app);
  app.record('abschnitt-klick', open);
  c.check(open === null, `Klick: Zufahrts-Editor geöffnet (${open})`);
  c.check((await app.mode()) === 'section', `Klick: Werkzeug gewechselt (${await app.mode()})`);
  c.check((await crossOf(app, 'haupt')) === cross0, 'Klick: Querschnitt geändert');
  await page.keyboard.press('Escape');
  await app.tool('section');
  // Zug vom Punkt aus entlang der Straße
  p = await entryPx(app, 'haupt:a');
  await moveTo(page, p);
  await page.mouse.down();
  await page.mouse.move(p.x + 120, p.y, { steps: 10 });
  await page.mouse.up();
  await app.settled();
  open = await dockEntry(app);
  app.record('abschnitt-zug', open);
  c.check(open === null, `Zug: Zufahrts-Editor geöffnet (${open})`);
  c.check((await app.mode()) === 'section', `Zug: Werkzeug gewechselt (${await app.mode()})`);
  c.check((await crossOf(app, 'haupt')) === cross0, 'Zug vom Punkt außerhalb der Straße: Querschnitt geändert');
  c.check(JSON.stringify(await app.counts()) === JSON.stringify(counts0), 'Netz geändert');

  // das Werkzeug wirkt danach weiter
  await c.soft('Abschnitt danach', async () => {
    await app.drag([-170, 0], [-90, 0]);
    expect(await app.mode(), 'Werkzeug bleibt').toBe('section');
    expect(await selected(app), 'Straße des Abschnitts gewählt').toBe('haupt');
    expect(await dockEntry(app), 'kein Zufahrts-Editor').toBe(null);
    await app.expectHealthy();
  });
  c.done('Abschnitt ziehen am Zufahrtspunkt');
});

// ---------------------------------------------------------------- Mauszeiger

for (const [mode, label] of [
  ['draw', 'Zeichnen'],
  ['curve', 'Kurve'],
  ['measure', 'Messen'],
]) {
  test(`${label}: Mauszeiger bleibt Fadenkreuz über Zufahrtspunkt und danach`, PROJECT, async ({ page, app, expect }) => {
    await pausedSim(app);
    const p = await entryPx(app, 'haupt:a');
    const away = { x: p.x, y: p.y - 80 };
    await app.tool(mode);
    await moveTo(page, away);
    await app.settled();
    expect(await cursor(app), 'vor dem Punkt').toBe('crosshair');
    await moveTo(page, p);
    await app.settled();
    // Punkt liegt wirklich unter der Maus
    expect(await app.ev(([x, y]) => {
      const r = document.getElementById('map').getBoundingClientRect();
      return window.__streetlab.map.queryRenderedFeatures([x - r.left, y - r.top], { layers: ['sim-entries'] }).length;
    }, [p.x, p.y]), 'Zufahrt unter der Maus').toBe(1);
    const over = await cursor(app);
    await moveTo(page, away);
    await app.settled();
    const after = await cursor(app);
    app.record('zeiger', { over, after });
    const c = collect();
    c.check(over === 'crosshair', `über dem Punkt: „${over}“ statt Fadenkreuz`);
    c.check(after === 'crosshair', `nach dem Verlassen: „${after}“ statt Fadenkreuz`);
    c.check((await app.mode()) === mode, `Werkzeug gewechselt: ${await app.mode()}`);
    if (mode !== 'measure') c.check((await draftLen(app)) === 0, 'Entwurfspunkt durch Bewegen');
    else c.check((await measureResult(app)).points === 0, 'Messpunkt durch Bewegen');
    c.check((await dockEntry(app)) === null, 'Zufahrts-Editor durch Bewegen');
    await c.soft('Zustand', () => app.expectHealthy());
    c.done(`Mauszeiger ${label}`);
  });
}

// ---------------------------------------------------------------- Auswahl

test('Auswahl: Straße gewählt, Klick auf Zufahrtspunkt öffnet Editor, Auswahl definiert, Esc schließt', PROJECT, async ({ page, app, expect }) => {
  await pausedSim(app);
  const p = await entryPx(app, 'haupt:a');
  await app.click(-150, 0);
  await app.settled();
  expect(await selected(app), 'Straße gewählt').toBe('haupt');
  expect(await dockEntry(app), 'noch kein Zufahrts-Editor').toBe(null);
  expect(await dockCards(app), 'Streifen-Editor angedockt').toBe(1);
  const view0 = await viewOf(app);

  await clickAt(app, p);
  const open = await dockEntry(app);
  const sel = await selected(app);
  const vertices = await app.ev(() => window.__streetlab.map.getSource('edit-vertices').serialize().data.features.length);
  app.record('auswahl', { open, sel, vertices });
  expect(open, 'Zufahrts-Editor offen').toBe('haupt:a');
  expect(await dockCards(app), 'nur eine Karte angedockt').toBe(1);
  expect(await page.locator('#dock .sim-entry .title').innerText(), 'Name').toBe('Hauptstraße · West');
  expect(sel === null || sel === 'haupt', `Auswahl aufgehoben oder bleibt (${sel})`).toBe(true);
  // Griffe passen zur Auswahl
  if (sel === null) expect(vertices, 'ohne Auswahl keine Griffe').toBe(0);
  else expect(vertices, 'Auswahl mit Griffen').toBeGreaterThan(0);
  expect(await app.mode(), 'Werkzeug').toBe('select');
  const view1 = await viewOf(app);
  expect(view1.z, 'Zoom unverändert').toBeCloseTo(view0.z, 1e-6);
  expect(Math.abs(view1.c[0] - view0.c[0]) + Math.abs(view1.c[1] - view0.c[1]), 'Kartenmitte unverändert').toBeLessThan(1e-9);

  await page.keyboard.press('Escape');
  await app.settled();
  expect(await dockCards(app), 'Esc schließt den Editor').toBe(0);
  expect(await selected(app), 'nach Esc keine Auswahl').toBe(null);
  expect(await app.mode()).toBe('select');
  expect(await app.ev(() => window.__streetlab.sim.active), 'Simulation besteht').toBe(true);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Löschen und Rückgängig

test('Zufahrts-Editor offen, Straße gelöscht und Rückgängig: Editor schließt oder aktualisiert sich', PROJECT, async ({ page, app, expect }) => {
  await pausedSim(app);
  let p = await entryPx(app, 'haupt:a');
  const corridors0 = (await app.counts()).corridors;
  // Straße wählen, löschen, zurückholen
  await app.click(-150, 0);
  await app.settled();
  expect(await selected(app)).toBe('haupt');
  await app.key('Delete');
  expect((await app.corridors()).some((r) => r.id === 'haupt'), 'Straße gelöscht').toBe(false);
  await expect.poll(async () => !(await entryIds(app)).includes('haupt:a'), { message: 'Zufahrt mit der Straße weg' });
  await app.undo();
  expect((await app.counts()).corridors, 'Rückgängig: Straße zurück').toBe(corridors0);
  await expect.poll(async () => (await entryIds(app)).includes('haupt:a'), { message: 'Zufahrt wieder da' });

  // Editor öffnen, dann Löschen wiederholen
  p = await entryPx(app, 'haupt:a');
  await clickAt(app, p);
  expect(await dockEntry(app), 'Zufahrts-Editor offen').toBe('haupt:a');
  await app.redo();
  expect((await app.corridors()).some((r) => r.id === 'haupt'), 'Wiederholen: Straße gelöscht').toBe(false);
  await expect.poll(async () => !(await entryIds(app)).includes('haupt:a'), { message: 'Zufahrt nach Wiederholen weg' });
  await app.settled();
  const c = collect();
  const ids = await entryIds(app);
  const shown = await dockEntry(app);
  app.record('geloescht', { shown, ids });
  c.check(shown === null || ids.includes(shown), `Editor zeigt gelöschte Zufahrt ${shown}`);

  // Rückgängig: Straße und Zufahrt zurück, Editor passend
  await app.undo();
  await expect.poll(async () => (await entryIds(app)).includes('haupt:a'), { message: 'Zufahrt nach Rückgängig da' });
  await app.settled();
  const shown2 = await dockEntry(app);
  app.record('zurueck', shown2);
  c.check(shown2 === null || (await entryIds(app)).includes(shown2), `nach Rückgängig zeigt der Editor ${shown2}`);
  c.check((await page.locator('#dock .sim-entry').count()) <= 1, 'mehr als ein Zufahrts-Editor');
  await c.soft('Zustand', () => app.expectHealthy());
  c.done('Editor bei gelöschter Zufahrt');
});
