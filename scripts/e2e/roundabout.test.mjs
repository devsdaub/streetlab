// Kreisverkehre: aufziehen (R), Mini-Kreisel, Spuren, Inspektor, Bauform, Darstellung, Simulation.
import { ll, test } from './lib.mjs';

// ---------------------------------------------------------------- Szenen

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
const prof = (k) => [S(`${k}1`, 'sidewalk', 2.5), S(`${k}2`, 'drive', 3.25, -1), S(`${k}3`, 'drive', 3.25), S(`${k}4`, 'sidewalk', 2.5)];
const einbahn = (k) => [S(`${k}1`, 'drive', 3.25), S(`${k}2`, 'drive', 3.25), S(`${k}3`, 'sidewalk', 2.5)];
const road = (id, pts, profile = prof(id)) => ({ id, name: id, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: true });
/** Schlüssel alter Projekte: Koordinaten */
const jkey = (x, y) => ll(x, y).map((v) => v.toFixed(8)).join(',');
const scene = (roads, { zoom = 19, center = [0, 0], junctions } = {}) => ({ version: 1, name: 'Kreisel', view: { center: ll(...center), zoom }, roads, ...(junctions ? { junctions } : {}) });

/** Kreuzung mit n Armen um (0, 0), Armlänge len */
const star = (n, len = 90) =>
  n === 4
    ? [road('quer', [[-len, 0], [0, 0], [len, 0]]), road('laengs', [[0, -len], [0, 0], [0, len]])]
    : n === 3
      ? [road('quer', [[-len, 0], [0, 0], [len, 0]]), road('stich', [[0, 0], [0, -len]])]
      : Array.from({ length: n }, (_, i) => {
          const w = (i / n) * 2 * Math.PI + 0.3;
          return road(`arm${i}`, [[0, 0], [len * Math.cos(w), len * Math.sin(w)]]);
        });

const cross = (extra = {}) => ({ kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: true, control: 'stoplines', rbRadius: 15, rbLane: 6.5, rbLanes: 1, ...extra });
const rbSet = (extra = {}) => cross({ kind: 'roundabout', control: 'none', stopLines: false, rbRadius: 20, ...extra });

const four = (st, zoom) => scene(star(4), { zoom, ...(st ? { junctions: { [jkey(0, 0)]: st } } : {}) });

// ---------------------------------------------------------------- Hilfen

/** Knoten bei (x, y) */
async function nodeAt(app, x = 0, y = 0) {
  const ns = await app.nodes();
  const n = ns.map((n) => ({ ...n, d: Math.hypot(app.xy(n.pos)[0] - x, app.xy(n.pos)[1] - y) })).sort((a, b) => a.d - b.d)[0];
  return n && n.d < 0.5 ? n : null;
}
const junction = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes[id]?.junction ?? null)), id);
const selected = (app) => app.ev(() => window.__streetlab.editor.selectedNode);
/** Netz ohne Ansicht (Ansicht ändert sich beim Verschieben) */
const netState = (app) => app.ev(() => JSON.stringify(window.__streetlab.store.project.net));
const center = (app) => app.ev(() => window.__streetlab.map.getCenter().toArray());
/** sichtbare Beschriftung des Werkzeugs */
const label = (app) => app.ev(() => [...document.querySelectorAll('.snap-label')].find((l) => l.style.display === 'block')?.textContent ?? '');
/** Vorschau: Teile mit Radien in Metern um (cx, cy) */
async function preview(app, cx = 0, cy = 0) {
  const fc = await app.ev(() => {
    const s = window.__streetlab.map.getSource('rb-preview');
    return JSON.parse(JSON.stringify(s.serialize().data ?? s._data ?? null));
  });
  const radius = (ring) => {
    const ds = ring.map((p) => {
      const [x, y] = app.xy(p);
      return Math.hypot(x - cx, y - cy);
    });
    return { min: Math.min(...ds), max: Math.max(...ds) };
  };
  return (fc?.features ?? []).map((f) => ({ part: f.properties.part, rings: f.geometry.coordinates.map(radius) }));
}
/** ganze Pixel: die Seite sieht genau diese Stelle */
const pxi = async (app, x, y) => {
  const p = await app.px(x, y);
  return { x: Math.round(p.x), y: Math.round(p.y) };
};

/**
 * Drücken bei a, ziehen nach b (Meter oder {x, y} Pixel), dabei Beschriftung und Vorschau lesen,
 * dann loslassen (bzw. while(app) vor dem Loslassen).
 */
async function rbDrag(app, a, b, { steps = 8, cx = 0, cy = 0, before } = {}) {
  const pa = a.x !== undefined ? a : await pxi(app, ...a);
  const pb = b === null ? pa : b.x !== undefined ? b : await pxi(app, ...b);
  await app.page.mouse.move(pa.x, pa.y, { steps: 2 });
  await app.page.mouse.down();
  if (b !== null) await app.page.mouse.move(pb.x, pb.y, { steps });
  const seen = { label: await label(app), preview: await preview(app, cx, cy), pb };
  if (before) await before(seen);
  await app.page.mouse.up();
  await nudge(app, pb);
  seen.after = { label: await label(app), preview: await preview(app, cx, cy) };
  return seen;
}

/** nach dem Loslassen etwas bewegen: MapLibre beendet das Verschieben erst beim nächsten Ereignis */
async function nudge(app, p) {
  await app.page.mouse.move(p.x + 2, p.y + 1);
  await app.settled();
}
/** Karte verschieben (Meter) */
async function pan(app, a, b) {
  const pa = await pxi(app, ...a);
  const pb = await pxi(app, ...b);
  await app.page.mouse.move(pa.x, pa.y, { steps: 2 });
  await app.page.mouse.down();
  await app.page.mouse.move(pb.x, pb.y, { steps: 12 });
  await app.page.mouse.up();
  await nudge(app, pb);
}

/** Inspektor-Feld (Beschriftung) */
const fieldSel = (name) => `#panel .field:has(> label:text-is("${name}"))`;
async function sliderInfo(app, name) {
  const i = app.page.locator(`${fieldSel(name)} input[type=range]`);
  if (!(await i.count())) return null;
  return { min: +(await i.getAttribute('min')), max: +(await i.getAttribute('max')), step: +(await i.getAttribute('step')), value: +(await i.inputValue()) };
}
/** Schieber per Tastatur bedienen (Home/End/Pfeile): echte input/change-Ereignisse */
async function sliderKey(app, name, key, times = 1) {
  // Inspektor baut nach jeder Änderung neu auf: Fokus je Taste neu setzen
  for (let k = 0; k < times; k++) {
    await app.page.locator(`${fieldSel(name)} input[type=range]`).focus();
    await app.page.keyboard.press(key);
    await app.settled();
  }
}
/** Knoten per Klick im Auswahlwerkzeug wählen */
async function pickNode(app, x = 0, y = 0) {
  await app.tool('select');
  await app.click(x, y);
  await app.settled();
}
const texts = (app, sel) => app.page.locator(sel).evaluateAll((es) => es.map((e) => e.textContent.trim()));
/** sichtbare Kreuzungsflächen an der Bildschirmstelle (Meter) */
const renderedAt = async (app, id, x = 0, y = 0) => {
  const p = await app.px(x, y);
  return app.ev(
    ([p, id]) => {
      const r = document.getElementById('map').getBoundingClientRect();
      return window.__streetlab.map
        .queryRenderedFeatures([p.x - r.left, p.y - r.top])
        .filter((f) => f.properties?.node === id)
        .map((f) => ({ layer: f.layer.id, kind: f.properties.kind ?? null, color: f.properties.color ?? null }));
    },
    [p, id],
  );
};

// ---------------------------------------------------------------- Aufziehen

test('R auf 4-armiger Kreuzung, 20 m ziehen: Vorschau, Beschriftung, Kreisverkehr', { project: four(cross({ control: 'signals' })) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  expect(n?.arms, 'Kreuzung mit vier Armen').toBe(4);
  // Spurverbindung festlegen, damit das Entfernen prüfbar ist
  await app.ev((id) => {
    const S = window.__streetlab;
    const info = S.editor.getInfo(id);
    const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike);
    const to = info.links.filter((l) => l.from === inL.id).map((l) => l.to).slice(0, 1);
    const st = structuredClone(S.store.project.net.nodes[id].junction);
    st.connections = { [inL.id]: to };
    S.store.edit((net) => S.net.setJunction(net, id, st), { reason: 'structure' });
  }, n.id);
  await app.settled();
  expect(Object.keys((await junction(app, n.id)).connections ?? {}), 'Spurverbindung gesetzt').toHaveLength(1);

  await app.tool('roundabout');
  expect(await app.mode()).toBe('roundabout');
  const seen = await rbDrag(app, [1, -0.5], [12, 16]);
  expect(seen.label, 'Beschriftung').toBe('r 20 m · 4 Arme · Kreisverkehr');
  const ring = seen.preview.find((f) => f.part === 'ring');
  const island = seen.preview.find((f) => f.part === 'island');
  expect(!!ring && !!island, `Vorschau Ring und Insel ${JSON.stringify(seen.preview)}`).toBeTruthy();
  expect(ring.rings[0].max, 'Ring außen 20 m').toBeCloseTo(20, 0.05);
  expect(ring.rings[1].max, 'Ring innen 13,5 m').toBeCloseTo(13.5, 0.05);
  expect(island.rings[0].max, 'Insel 13,5 m').toBeCloseTo(13.5, 0.05);
  // nach dem Loslassen: Vorschau und Beschriftung weg
  expect(seen.after.preview, 'Vorschau nach Loslassen').toHaveLength(0);
  expect(seen.after.label, 'Beschriftung nach Loslassen').toBe('');

  const j = await junction(app, n.id);
  expect({ kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane, control: j.control }, 'Einstellungen').toEqual({ kind: 'roundabout', rbRadius: 20, rbLane: 6.5, control: 'none' });
  expect(j.connections, 'Spurverbindungen entfernt').toBe(undefined);
  expect(await selected(app), 'Knoten gewählt').toBe(n.id);
  expect(await app.page.locator('#panel .inspector-head .title').innerText(), 'Inspektor').toBe('Kreisverkehr');
  expect((await app.counts()).corridors, 'Straßen unverändert').toBe(4);
  // sichtbar: Mittelinsel bepflanzt
  const vis = await renderedAt(app, n.id);
  expect(vis.some((f) => f.kind === 'green'), `bepflanzte Insel sichtbar ${JSON.stringify(vis)}`).toBeTruthy();
  await app.expectHealthy();
  app.record('junction', j);
  // ein Rückgängig-Schritt: Ampel und Spurverbindung zurück
  await app.undo();
  const u = await junction(app, n.id);
  expect([u.kind, u.control, Object.keys(u.connections ?? {}).length], 'Rückgängig').toEqual(['cross', 'signals', 1]);
  await app.redo();
  expect(await junction(app, n.id), 'Wiederholen').toEqual(j);
});

test('Radius auf 0,5 m gerundet', { project: four(null, 20) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await app.tool('roundabout');
  const c = await pxi(app, 0, 0);
  for (const target of [17.3, 16.2, 22.7]) {
    const b = await pxi(app, target * 0.6, target * 0.8);
    // Rohabstand der Pixelstelle wie in der Seite
    const raw = await app.ev(([b, q]) => {
      const m = window.__streetlab.map;
      const r = document.getElementById('map').getBoundingClientRect();
      const p = m.unproject([b.x - r.left, b.y - r.top]).toArray();
      const k = Math.cos((q[1] * Math.PI) / 180);
      return Math.hypot((p[0] - q[0]) * 111320 * k, (p[1] - q[1]) * 111320);
    }, [b, n.pos]);
    const want = Math.round(raw * 2) / 2;
    expect(Math.abs(raw - want), `Rohwert ${raw} liegt nicht auf halben Metern`).toBeGreaterThan(0.05);
    const seen = await rbDrag(app, c, b);
    const j = await junction(app, n.id);
    expect(j.rbRadius, `Radius aus ${raw.toFixed(3)} m`).toBe(want);
    expect((j.rbRadius * 2) % 1, 'halbe Meter').toBe(0);
    expect(seen.label, 'Beschriftung mit Komma').toBe(`r ${String(want).replace('.', ',')} m · 4 Arme · Kreisverkehr`);
    app.record(`r${target}`, j.rbRadius);
  }
  await app.expectHealthy();
});

test('Klick ohne Ziehen: 15 m auf Kreuzung, bisheriger Radius am Kreisel', { project: scene([...star(4, 50), road('b-quer', [[70, 0], [120, 0], [170, 0]]), road('b-laengs', [[120, -50], [120, 0], [120, 50]])], { zoom: 17.6, center: [60, 0], junctions: { [jkey(120, 0)]: rbSet({ rbRadius: 22, rbLane: 8 }) } }) }, async ({ app, expect }) => {
  const a = await nodeAt(app, 0, 0);
  const b = await nodeAt(app, 120, 0);
  expect([a?.arms, b?.arms], 'zwei Kreuzungen').toEqual([4, 4]);
  await app.tool('roundabout');
  let seen = await rbDrag(app, [0, 0], null);
  expect(seen.label, 'Beschriftung beim Drücken').toBe('r 15 m · 4 Arme · Kreisverkehr');
  let j = await junction(app, a.id);
  expect({ kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane }, 'Klick auf Kreuzung').toEqual({ kind: 'roundabout', rbRadius: 15, rbLane: 6.5 });

  seen = await rbDrag(app, [120, 0], null);
  expect(seen.label, 'Beschriftung am Kreisel').toBe('r 22 m · 4 Arme · Kreisverkehr');
  j = await junction(app, b.id);
  expect({ kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane }, 'Klick auf Kreisel').toEqual({ kind: 'roundabout', rbRadius: 22, rbLane: 8 });
  expect(await selected(app), 'zuletzt geklickter Knoten gewählt').toBe(b.id);
  // weniger als 4 px bewegt zählt als Klick
  const p = await pxi(app, 0, 0);
  await rbDrag(app, p, { x: p.x + 3, y: p.y });
  expect((await junction(app, a.id)).rbRadius, '3 px bewegt: Radius bleibt').toBe(15);
  await app.expectHealthy();
});

test('Mini-Kreisel unter 10 m, Grenzen 6 und 40 m', { project: four(null, 18) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await app.tool('roundabout');
  let seen = await rbDrag(app, [0, 0], [8, 0]);
  expect(seen.label, '8 m').toBe('r 8 m · 4 Arme · Mini-Kreisel');
  const ring = seen.preview.find((f) => f.part === 'ring');
  expect(ring.rings[1].max, 'Vorschau: 6 m Fahrbahn, Insel 2 m').toBeCloseTo(2, 0.05);
  let j = await junction(app, n.id);
  expect({ kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane, control: j.control }, '8 m').toEqual({ kind: 'mini', rbRadius: 8, rbLane: 6, control: 'none' });

  seen = await rbDrag(app, [0, 0], [0, 2]);
  expect(seen.label, '2 m → Minimum').toBe('r 6 m · 4 Arme · Mini-Kreisel');
  j = await junction(app, n.id);
  expect({ kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane }, '2 m').toEqual({ kind: 'mini', rbRadius: 6, rbLane: 6 });
  // Vorschau beim Minimum: Fahrbahn höchstens r − 1
  expect(seen.preview.find((f) => f.part === 'island').rings[0].max, 'Insel bei 6 m').toBeCloseTo(1, 0.05);

  seen = await rbDrag(app, [0, 0], [-80, 0]);
  expect(seen.label, '80 m → Maximum').toBe('r 40 m · 4 Arme · Kreisverkehr');
  j = await junction(app, n.id);
  expect({ kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane }, '80 m').toEqual({ kind: 'roundabout', rbRadius: 40, rbLane: 6.5 });

  // Grenze: 9,5 m noch Mini, 10 m Kreisverkehr
  seen = await rbDrag(app, [0, 0], [0, -9.5]);
  expect(seen.label, '9,5 m').toBe('r 9,5 m · 4 Arme · Mini-Kreisel');
  seen = await rbDrag(app, [0, 0], [0, -10]);
  expect(seen.label, '10 m').toBe('r 10 m · 4 Arme · Kreisverkehr');
  expect((await junction(app, n.id)).kind).toBe('roundabout');
  await app.expectHealthy();
});

test('bestehenden Kreisverkehr neu bemessen: Kreisfahrbahn und Fahrstreifen bleiben', { project: four(rbSet({ rbRadius: 20, rbLane: 9, rbLanes: 2, radius: 8, crossing: 'zebra' })) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await app.tool('roundabout');
  const seen = await rbDrag(app, [0, 0], [0, 25]);
  expect(seen.label).toBe('r 25 m · 4 Arme · Kreisverkehr');
  expect(seen.preview.find((f) => f.part === 'ring').rings[1].max, 'Vorschau mit 9 m Kreisfahrbahn').toBeCloseTo(16, 0.05);
  const j = await junction(app, n.id);
  expect({ kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane, rbLanes: j.rbLanes, radius: j.radius, crossing: j.crossing }, 'nach Neubemessen').toEqual({ kind: 'roundabout', rbRadius: 25, rbLane: 9, rbLanes: 2, radius: 8, crossing: 'zebra' });
  // kleiner: 12 m, Fahrbahn bleibt 9
  await rbDrag(app, [0, 0], [12, 0]);
  const k = await junction(app, n.id);
  expect([k.rbRadius, k.rbLane, k.rbLanes], 'auf 12 m').toEqual([12, 9, 2]);
  await app.expectHealthy();
});

test('daneben drücken oder Knoten mit weniger als drei Armen: Karte verschiebt sich', { project: scene([...star(4, 60), road('a', [[-50, -30], [-25, -30]]), road('b', [[-25, -30], [-10, -50]], einbahn('b'))], { zoom: 18.6 }) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await app.tool('roundabout');
  const before = await netState(app);
  // 35 px neben der Kreuzung
  const c = await pxi(app, 0, 0);
  let c0 = await center(app);
  let seen = await rbDrag(app, { x: c.x + 25, y: c.y - 25 }, { x: c.x + 125, y: c.y - 85 });
  expect(seen.label, 'keine Beschriftung').toBe('');
  expect(seen.preview, 'keine Vorschau').toHaveLength(0);
  expect(await netState(app), '35 px daneben: Netz unverändert').toBe(before);
  let c1 = await center(app);
  expect(Math.hypot(...app.xy(c1).map((v, i) => v - app.xy(c0)[i])), 'Karte verschoben (m)').toBeGreaterThan(5);
  expect(await app.mode(), 'Werkzeug bleibt').toBe('roundabout');

  // Knoten mit zwei Armen (Knick) und Straßenende
  const ns = await app.nodes();
  const two = ns.find((x) => Math.hypot(app.xy(x.pos)[0] + 25, app.xy(x.pos)[1] + 30) < 0.5);
  const end = ns.find((x) => Math.hypot(app.xy(x.pos)[0] + 50, app.xy(x.pos)[1] + 30) < 0.5);
  expect(end?.arms, 'Straßenende').toBe(1);
  expect(two?.arms, 'Knick mit zwei Armen').toBe(2);
  for (const [x, y, what] of [[-25, -30, 'Knick'], [-50, -30, 'Straßenende']]) {
    c0 = await center(app);
    seen = await rbDrag(app, [x, y], [x + 10, y + 6]);
    expect(seen.label, `${what}: keine Beschriftung`).toBe('');
    expect(await netState(app), `${what}: Netz unverändert`).toBe(before);
    c1 = await center(app);
    expect(Math.hypot(...app.xy(c1).map((v, i) => v - app.xy(c0)[i])), `${what}: Karte verschoben`).toBeGreaterThan(5);
  }
  // Gegenprobe: 25 px neben der Kreuzung greift noch
  const c2 = await pxi(app, 0, 0);
  seen = await rbDrag(app, { x: c2.x + 18, y: c2.y + 17 }, null);
  expect(seen.label, '25 px daneben greift').toBe('r 15 m · 4 Arme · Kreisverkehr');
  expect((await junction(app, n.id)).kind).toBe('roundabout');
  await app.expectHealthy();
});

test('T-Kreuzung wird Kreisel mit drei Armen', { project: scene(star(3)) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  expect(n.arms).toBe(3);
  await app.tool('roundabout');
  const seen = await rbDrag(app, [0, 0], [-14, 0]);
  expect(seen.label).toBe('r 14 m · 3 Arme · Kreisverkehr');
  const j = await junction(app, n.id);
  expect([j.kind, j.rbRadius], 'T-Kreuzung').toEqual(['roundabout', 14]);
  const info = await app.ev((id) => window.__streetlab.editor.getInfo(id).arms.length, n.id);
  expect(info, 'gebaute Kreuzung mit drei Armen').toBe(3);
  await app.expectHealthy();
});

test('Kreuzungsbereich wird als Ganzes Kreisel, Mitte = Bereichsmitte', {
  project: scene(
    [
      road('dd-nord', [[8, -70], [8, -8], [8, 8], [8, 70]], einbahn('n')),
      road('dd-sued', [[-8, 70], [-8, 8], [-8, -8], [-8, -70]], einbahn('s')),
      road('dd-ost', [[-70, -8], [-8, -8], [8, -8], [70, -8]], einbahn('o')),
      road('dd-west', [[70, 8], [8, 8], [-8, 8], [-70, 8]], einbahn('w')),
    ],
    { zoom: 18.6, junctions: { [jkey(8, 8)]: cross({ control: 'signals', crossing: 'furt' }) } },
  ),
}, async ({ app, expect }) => {
  const corner = await nodeAt(app, 8, 8);
  const info = await app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.editor.getInfo(id))), corner.id);
  expect(info.nodes, 'Bereich aus vier Knoten').toHaveLength(4);
  const [mx, my] = app.xy(info.center);
  expect(Math.hypot(mx, my), `Bereichsmitte bei (0, 0): ${mx}, ${my}`).toBeLessThan(0.5);
  await app.tool('roundabout');
  // Mitte des Bereichs ist kein Knoten: Drücken dort greift über die Bereichsmitte
  const seen = await rbDrag(app, [0, 0], [0, 22], { cx: mx, cy: my });
  expect(seen.label, 'Beschriftung').toBe(`r 22 m · ${info.arms.length} Arme · Kreisverkehr`);
  const ring = seen.preview.find((f) => f.part === 'ring');
  expect(ring.rings[0].min, 'Vorschau um die Bereichsmitte (innen)').toBeCloseTo(22, 0.05);
  expect(ring.rings[0].max, 'Vorschau um die Bereichsmitte (außen)').toBeCloseTo(22, 0.05);
  const sts = await Promise.all(info.nodes.map((id) => junction(app, id)));
  expect(sts.map((s) => `${s?.kind}/${s?.rbRadius}/${s?.control}`), 'alle Knoten').toEqual(info.nodes.map(() => 'roundabout/22/none'));
  const after = await app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.editor.getInfo(id))), corner.id);
  expect(after.nodes.length, 'weiter ein Bereich').toBe(4);
  expect(Math.hypot(...app.xy(after.center)), 'Kreismitte = Bereichsmitte').toBeLessThan(0.5);
  expect(info.nodes.includes(await selected(app)), 'Knoten des Bereichs gewählt').toBeTruthy();
  await app.expectHealthy();
});

test('Loslassen über der Seitenleiste wendet an', { project: four(null, 18) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await app.tool('roundabout');
  const panel = await app.ev(() => {
    const r = document.getElementById('panel').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width };
  });
  expect(panel.w, 'Seitenleiste offen').toBeGreaterThan(100);
  const seen = await rbDrag(app, [0, 0], { x: panel.x, y: panel.y }, { steps: 16 });
  const m = seen.label.match(/^r (\d+(?:,\d)?) m · 4 Arme · Kreisverkehr$/);
  expect(!!m, `Beschriftung „${seen.label}“`).toBeTruthy();
  const j = await junction(app, n.id);
  expect(j.kind, 'angewendet').toBe('roundabout');
  expect(j.rbRadius, 'Radius wie angezeigt').toBe(+m[1].replace(',', '.'));
  expect(seen.after.preview, 'Vorschau weg').toHaveLength(0);
  await app.expectHealthy();
});

test('Werkzeugwechsel während des Zugs: keine Änderung', { project: four(null, 19) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await app.tool('roundabout');
  const before = await netState(app);
  let mid = null;
  const seen = await rbDrag(app, [0, 0], [0, 18], {
    before: async (s) => {
      expect(s.label, 'Zug läuft').toBe('r 18 m · 4 Arme · Kreisverkehr');
      await app.page.keyboard.press('v');
      await expect.poll(async () => (await app.mode()) === 'select', { message: 'Auswahlwerkzeug' });
      mid = { label: await label(app), preview: await preview(app) };
      // weiterziehen nach dem Wechsel
      const q = await pxi(app, 0, 30);
      await app.page.mouse.move(q.x, q.y, { steps: 4 });
    },
  });
  expect(mid.label, 'Beschriftung weg').toBe('');
  expect(mid.preview, 'Vorschau weg').toHaveLength(0);
  expect(seen.after.preview).toHaveLength(0);
  expect(await netState(app), 'Netz unverändert').toBe(before);
  expect((await junction(app, n.id))?.kind ?? 'cross', 'Kreuzung bleibt').toBe('cross');
  // Kartenverschieben geht wieder
  const c0 = await center(app);
  await pan(app, [30, 30], [50, 40]);
  const c1 = await center(app);
  expect(Math.hypot(...app.xy(c1).map((v, i) => v - app.xy(c0)[i])), 'Karte verschiebbar').toBeGreaterThan(5);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Inspektor

test('Inspektor Kreisverkehr: Grenzen der Schieber, Fahrstreifen im Kreis', { project: four(rbSet({ rbRadius: 20, rbLane: 6.5, radius: 6 })) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await pickNode(app);
  expect(await selected(app)).toBe(n.id);
  expect(await app.page.locator('#panel .inspector-head .title').innerText()).toBe('Kreisverkehr');
  expect(await sliderInfo(app, 'Außenradius'), 'Außenradius').toEqual({ min: 10, max: 40, step: 0.5, value: 20 });
  expect(await sliderInfo(app, 'Kreisfahrbahn'), 'Kreisfahrbahn').toEqual({ min: 4, max: 12, step: 0.25, value: 6.5 });
  expect(await sliderInfo(app, 'Ein- und Ausfahrt'), 'Ein- und Ausfahrt').toEqual({ min: 3, max: 20, step: 0.5, value: 6 });
  expect(await sliderInfo(app, 'Eckradius'), 'kein Eckradius').toBe(null);

  const val = async (k) => (await junction(app, n.id))[k];
  await sliderKey(app, 'Außenradius', 'Home');
  expect(await val('rbRadius'), 'Außenradius Minimum').toBe(10);
  await sliderKey(app, 'Außenradius', 'End');
  expect(await val('rbRadius'), 'Außenradius Maximum').toBe(40);
  await sliderKey(app, 'Außenradius', 'ArrowLeft', 3);
  expect(await val('rbRadius'), 'Außenradius in 0,5-m-Schritten').toBe(38.5);
  await sliderKey(app, 'Kreisfahrbahn', 'End');
  expect(await val('rbLane'), 'Kreisfahrbahn Maximum').toBe(12);
  await sliderKey(app, 'Kreisfahrbahn', 'Home');
  expect(await val('rbLane'), 'Kreisfahrbahn Minimum').toBe(4);
  await sliderKey(app, 'Ein- und Ausfahrt', 'Home');
  expect(await val('radius'), 'Ein- und Ausfahrt Minimum').toBe(3);
  await sliderKey(app, 'Ein- und Ausfahrt', 'End');
  expect(await val('radius'), 'Ein- und Ausfahrt Maximum').toBe(20);

  const seg = `${fieldSel('Fahrstreifen im Kreis')} .segmented`;
  expect(await texts(app, `${seg} button`), 'Fahrstreifen-Segment').toEqual(['Einer', 'Zwei']);
  expect(await app.page.locator(`${seg} button.on`).innerText()).toBe('Einer');
  await app.page.click(`${seg} button[data-value="2"]`);
  await app.settled();
  let j = await junction(app, n.id);
  expect([j.rbLanes, j.rbLane], 'Zwei: Kreisfahrbahn auf 9 m').toEqual([2, 9]);
  expect(await app.page.locator(`${seg} button.on`).innerText()).toBe('Zwei');
  expect((await sliderInfo(app, 'Kreisfahrbahn')).value, 'Schieber zeigt 9').toBe(9);
  await app.page.click(`${seg} button[data-value="1"]`);
  await app.settled();
  j = await junction(app, n.id);
  expect([j.rbLanes, j.rbLane], 'Einer: Kreisfahrbahn bleibt').toEqual([1, 9]);
  // breite Fahrbahn bleibt bei Zwei
  await sliderKey(app, 'Kreisfahrbahn', 'End');
  await app.page.click(`${seg} button[data-value="2"]`);
  await app.settled();
  j = await junction(app, n.id);
  expect([j.rbLanes, j.rbLane], 'Zwei bei 12 m').toEqual([2, 12]);
  await app.expectHealthy();
  app.record('junction', j);
});

test('Inspektor Mini-Kreisel: Außenradius ab 6, kein Fahrstreifen-Segment', { project: four(rbSet({ kind: 'mini', rbRadius: 8, rbLane: 6 })) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await pickNode(app);
  expect(await app.page.locator('#panel .inspector-head .title').innerText()).toBe('Mini-Kreisel');
  expect(await sliderInfo(app, 'Außenradius'), 'Außenradius').toEqual({ min: 6, max: 40, step: 0.5, value: 8 });
  expect(await sliderInfo(app, 'Kreisfahrbahn'), 'Kreisfahrbahn').toEqual({ min: 4, max: 12, step: 0.25, value: 6 });
  expect((await sliderInfo(app, 'Ein- und Ausfahrt'))?.min, 'Ein- und Ausfahrt').toBe(3);
  expect(await app.page.locator(fieldSel('Fahrstreifen im Kreis')).count(), 'kein Fahrstreifen-Segment').toBe(0);
  await sliderKey(app, 'Außenradius', 'Home');
  expect((await junction(app, n.id)).rbRadius, 'Minimum 6').toBe(6);
  expect((await junction(app, n.id)).kind, 'bleibt Mini').toBe('mini');
  await app.expectHealthy();
});

test('Bauform im Inspektor: Kreuzung → Mini → Kreisverkehr → Kreuzung', { project: four(cross({ radius: 8, control: 'signals', crossing: 'zebra' })) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await pickNode(app);
  const kind = (k) => app.page.click(`#panel [data-action=kind] button[data-value=${k}]`).then(() => app.settled());
  const pick = async () => {
    const j = await junction(app, n.id);
    return { kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane };
  };
  expect(await texts(app, '#panel [data-action=kind] button'), 'Bauformen').toEqual(['Kreuzung', 'Kreisverkehr', 'Mini-Kreisel']);
  expect(await app.page.locator('#panel [data-action=kind] button.on').innerText()).toBe('Kreuzung');
  await kind('mini');
  expect(await pick(), 'Kreuzung → Mini').toEqual({ kind: 'mini', rbRadius: 9, rbLane: 6 });
  expect(await app.page.locator('#panel .inspector-head .title').innerText()).toBe('Mini-Kreisel');
  await kind('roundabout');
  expect(await pick(), 'Mini → Kreisverkehr').toEqual({ kind: 'roundabout', rbRadius: 15, rbLane: 6.5 });
  // Kreisverkehr → Mini → wieder 9/6
  await kind('mini');
  expect(await pick(), 'Kreisverkehr → Mini').toEqual({ kind: 'mini', rbRadius: 9, rbLane: 6 });
  await kind('roundabout');
  await kind('cross');
  const j = await junction(app, n.id);
  expect({ kind: j.kind, radius: j.radius, control: j.control, crossing: j.crossing }, 'Kreuzungseinstellungen zurück').toEqual({ kind: 'cross', radius: 8, control: 'signals', crossing: 'zebra' });
  expect(await sliderInfo(app, 'Eckradius'), 'Eckradius').toEqual({ min: 1, max: 20, step: 0.5, value: 8 });
  expect(await app.page.locator('#panel select[data-action=control]').inputValue(), 'Regelung').toBe('signals');
  expect(await app.page.locator(fieldSel('Außenradius')).count(), 'kein Außenradius').toBe(0);
  await app.expectHealthy();
});

test('Bauform in der Schnellbearbeitung: Mini → Kreisverkehr setzt 15/6,5', { project: four(cross({ radius: 8, control: 'signals' })) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await pickNode(app);
  const seg = '#dock .me .segmented';
  await expect.poll(async () => (await app.page.locator(seg).count()) === 1, { message: 'Schnellbearbeitung offen' });
  const kind = (k) => app.page.click(`${seg} button[data-value=${k}]`).then(() => app.settled());
  const pick = async () => {
    const j = await junction(app, n.id);
    return { kind: j.kind, rbRadius: j.rbRadius, rbLane: j.rbLane };
  };
  await kind('mini');
  expect(await pick(), 'Kreuzung → Mini').toEqual({ kind: 'mini', rbRadius: 9, rbLane: 6 });
  await kind('roundabout');
  expect(await pick(), 'Mini → Kreisverkehr (wie im Inspektor)').toEqual({ kind: 'roundabout', rbRadius: 15, rbLane: 6.5 });
  await kind('cross');
  expect((await junction(app, n.id)).control, 'Regelung zurück').toBe('signals');
  await app.expectHealthy();
});

test('Kreisverkehr im Inspektor: ohne Regelung, Abbiegespuren, Spurverbindungen, Radfurt, Leitlinien', { project: four(cross({ crossing: 'zebra' })) }, async ({ app, expect }) => {
  await pickNode(app);
  const count = (sel) => app.page.locator(sel).count();
  const groups = () => texts(app, '#panel section.group > h3');
  const toggles = () => texts(app, '#panel .toggle-label');
  // Gegenprobe Kreuzung: alles da
  expect(await count('#panel select[data-action=control]'), 'Kreuzung: Regelung').toBe(1);
  expect(await count('#panel [data-action=turn-left]'), 'Kreuzung: Linksabbieger').toBe(4);
  expect(await count('#panel [data-action=turn-right]'), 'Kreuzung: Rechtsabbieger').toBe(4);
  expect(await count('#panel [data-action=lane-edit]'), 'Kreuzung: Spurverbindungen').toBe(1);
  expect(await toggles(), 'Kreuzung: Schalter').toEqual(['Radfurt über die Kreuzung', 'Abbiegeleitlinien zeichnen']);
  expect(await count('#panel select[data-action=arm-crossing]'), 'Kreuzung: Querung je Arm').toBe(4);

  for (const k of ['roundabout', 'mini']) {
    await app.page.click(`#panel [data-action=kind] button[data-value=${k}]`);
    await app.settled();
    const g = await groups();
    expect(g.includes('Regelung') || g.includes('Spurverbindungen'), `${k}: Gruppen ${g.join(', ')}`).toBeFalsy();
    expect(g, `${k}: Bauform und Zufahrten`).toEqual(['Bauform', 'Zufahrten']);
    expect(await count('#panel select[data-action=control]'), `${k}: keine Regelung`).toBe(0);
    expect(await count('#panel select[data-action=role]'), `${k}: keine Vorfahrt je Arm`).toBe(0);
    expect(await count('#panel [data-action=turn-left]') + (await count('#panel [data-action=turn-right]')), `${k}: keine Abbiegespur-Knöpfe`).toBe(0);
    expect(await count('#panel [data-action=lane-edit]'), `${k}: keine Spurverbindungen`).toBe(0);
    expect(await toggles(), `${k}: keine Radfurt, keine Leitlinien`).toEqual([]);
    expect(await count('#panel select[data-action=arm-crossing]'), `${k}: Querung je Arm bleibt`).toBe(4);
    expect(await count('#panel select[data-action=crossing]'), `${k}: Querung (alle) bleibt`).toBe(1);
  }
  // Querung je Arm im Kreisverkehr setzen
  await app.page.click('#panel [data-action=kind] button[data-value=roundabout]');
  await app.settled();
  await app.page.locator('#panel select[data-action=arm-crossing]').first().selectOption('none');
  await app.settled();
  const n = await nodeAt(app);
  const j = await junction(app, n.id);
  expect(Object.values(j.armCrossing ?? {}), 'Querung je Arm gesetzt').toEqual(['none']);
  expect(j.kind).toBe('roundabout');
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Darstellung

for (const arms of [3, 4, 5]) {
  test(`Darstellung ${arms} Arme, Radien 6 bis 40`, { project: scene(star(arms), { zoom: 19 }), timeout: 120000 }, async ({ app, expect }) => {
    const n = await nodeAt(app);
    expect(n.arms, 'Arme').toBe(arms);
    await app.tool('roundabout');
    for (const r of [6, 9.5, 10, 25, 40]) {
      const seen = await rbDrag(app, [0, 0], [-r * 0.8, r * 0.6]);
      const mini = r < 10;
      expect(seen.label, `r ${r}`).toBe(`r ${String(r).replace('.', ',')} m · ${arms} Arme · ${mini ? 'Mini-Kreisel' : 'Kreisverkehr'}`);
      const j = await junction(app, n.id);
      expect([j.kind, j.rbRadius, j.rbLane], `r ${r}: Einstellungen`).toEqual([mini ? 'mini' : 'roundabout', r, mini ? 6 : 6.5]);
      const info = await app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.editor.getInfo(id))), n.id);
      expect(info.arms.length, `r ${r}: gebaute Arme`).toBe(arms);
      await app.expectHealthy(`${arms} Arme, r ${r}: `);
      // sichtbar in der Mitte
      const vis = await renderedAt(app, n.id);
      const green = vis.some((f) => f.kind === 'green');
      const painted = vis.some((f) => f.kind === 'island' && f.color === '#e9e4d8');
      if (mini) {
        expect(painted, `r ${r}: aufgemalte, überfahrbare Insel ${JSON.stringify(vis)}`).toBeTruthy();
        expect(green, `r ${r}: keine bepflanzte Insel`).toBeFalsy();
      } else {
        expect(green, `r ${r}: bepflanzte Insel ${JSON.stringify(vis)}`).toBeTruthy();
        expect(painted, `r ${r}: keine aufgemalte Insel`).toBeFalsy();
      }
      // am Außenring: Fahrbahn des Kreisels
      const ringAt = await renderedAt(app, n.id, 0, -(r - Math.min(mini ? 6 : 6.5, r - 1) / 2));
      expect(ringAt.length, `r ${r}: Kreisfahrbahn sichtbar`).toBeGreaterThan(0);
      app.record(`r${r}`, vis.map((f) => f.kind).sort());
    }
    await app.screenshot(`${arms}-arme`);
  });
}

// ---------------------------------------------------------------- Simulation, Rückgängig, Speichern

test('Simulation: Fahrzeuge fahren durch den Kreisel', { project: scene(star(4, 150), { zoom: 17.6 }), timeout: 120000 }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  await app.tool('roundabout');
  await rbDrag(app, [0, 0], [20, 0]);
  expect((await junction(app, n.id)).kind).toBe('roundabout');
  await app.ev(() => window.__streetlab.sim.fastForward(600));
  const ring = await app.ev(() => [...window.__streetlab.sim.net.nodes.values()].filter((x) => x.kind === 'junction').map((x) => ({ kind: x.junctionKind, ring: x.ring })));
  expect(ring, 'Spurnetz: ein Kreisverkehr-Knoten mit Ring').toEqual([{ kind: 'roundabout', ring: 20 - 6.5 / 2 }]);
  const st = await expect.poll(async () => {
    const s = await app.ev(() => window.__streetlab.sim.stats);
    return s && s.time >= 590 && s;
  }, { timeout: 20000, message: 'Kennzahlen nach dem Vorspulen' });
  expect(st.arrived, `angekommen nach ${Math.round(st.time)} s`).toBeGreaterThan(0);
  expect(await app.ev(() => window.__streetlab.sim.error ?? null), 'kein Simulationsfehler').toBe(null);
  await app.ev(() => window.__streetlab.sim.stop());
  await app.expectHealthy();
});

test('Rückgängig, Wiederholen und Neuladen', { project: four(cross({ control: 'signals', radius: 7 })) }, async ({ app, expect }) => {
  const n = await nodeAt(app);
  const orig = await junction(app, n.id);
  await app.tool('roundabout');
  await rbDrag(app, [0, 0], [0, 18]);
  const rb = await junction(app, n.id);
  expect([rb.kind, rb.rbRadius, rb.control], 'aufgezogen').toEqual(['roundabout', 18, 'none']);
  await rbDrag(app, [0, 0], [0, 8]);
  expect((await junction(app, n.id)).kind, 'Mini').toBe('mini');

  await app.undo();
  expect(await junction(app, n.id), 'Rückgängig: Kreisverkehr 18 m').toEqual(rb);
  await app.undo();
  expect(await junction(app, n.id), 'Rückgängig: Kreuzung mit Ampel').toEqual(orig);
  await app.expectHealthy('nach Rückgängig: ');
  await app.redo();
  expect(await junction(app, n.id), 'Wiederholen: Kreisverkehr').toEqual(rb);
  await app.redo();
  const mini = await junction(app, n.id);
  expect([mini.kind, mini.rbRadius, mini.rbLane], 'Wiederholen: Mini').toEqual(['mini', 8, 6]);

  const before = await app.project();
  await app.reload();
  expect(await app.project(), 'Stand nach Neuladen').toEqual(before);
  expect(await app.saveState()).toBe('saved');
  const n2 = await nodeAt(app);
  expect(await junction(app, n2.id), 'Mini nach Neuladen').toEqual(mini);
  await pickNode(app);
  expect(await app.page.locator('#panel .inspector-head .title').innerText(), 'Inspektor nach Neuladen').toBe('Mini-Kreisel');
  const vis = await renderedAt(app, n2.id);
  expect(vis.some((f) => f.kind === 'island' && f.color === '#e9e4d8'), 'Mini-Insel nach Neuladen sichtbar').toBeTruthy();
  await app.expectHealthy('nach Neuladen: ');
});
