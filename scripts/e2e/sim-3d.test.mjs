// Fahrzeuge als Körper in der 3D-Ansicht.
import { expect, ll, test, xy } from './lib.mjs';
import { scenes } from '../scenes.mjs';

const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
const SIG = { kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: false, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 };

/** Hauptstraße mit zwei Ampelkreuzungen */
function mainStreet(sim) {
  let n = 0;
  const S = (type, width, dir = 1) => ({ id: `u${n++}`, type, width, dir, lineRight: 'auto' });
  const prof = () => [S('sidewalk', 2.5), S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2.5)];
  const xs = [0, 200];
  return {
    version: 1,
    name: 'Simulation 3D',
    view: { center: ll(100, 0), zoom: 16.8 },
    roads: [
      { id: 'haupt', name: 'Hauptstraße', profile: prof(), points: [[-300, 0], ...xs.map((x) => [x, 0]), [500, 0]].map(([x, y]) => ll(x, y)) },
      ...xs.map((x, i) => ({ id: 'q' + i, name: 'Querstraße ' + (i + 1), profile: prof(), points: [ll(x, -200), ll(x, 0), ll(x, 200)] })),
    ],
    junctions: Object.fromEntries(xs.map((x) => [key(ll(x, 0)), { ...SIG }])),
    ...(sim ? { sim } : {}),
  };
}

/** Raster für Tausende Fahrzeuge */
function grid() {
  let n = 0;
  const S = (type, width, dir = 1) => ({ id: `g${n++}`, type, width, dir, lineRight: 'auto' });
  const prof = () => [S('drive', 3.25, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('drive', 3.25, 1)];
  const at = [-600, -300, 0, 300, 600];
  return {
    version: 1,
    name: 'Raster',
    view: { center: ll(0, 0), zoom: 15.5 },
    roads: [
      ...at.map((y, i) => ({ id: 'h' + i, name: 'Ost-West ' + i, profile: prof(), points: [ll(-700, y), ll(700, y)] })),
      ...at.map((x, i) => ({ id: 'v' + i, name: 'Nord-Süd ' + i, profile: prof(), points: [ll(x, -700), ll(x, 700)] })),
    ],
  };
}

/** Grundriss je Form in Metern (Länge, Breite) */
const SIZE = { car: [4.5, 1.8], van: [5.5, 2.0], truck: [10.2, 2.5], bus: [12, 2.54] };

// ---------------------------------------------------------------- Hilfen

const layers = (app) =>
  app.ev(() => {
    const s = window.__streetlab.sim;
    return [s.layerDown, s.layer, s.layerUp].map((l) => ({ id: l.id, mode: l.mode, drawn: l.drawn, rendering: l.renderingMode }));
  });
const pitch = (app) => app.ev(() => Math.round(window.__streetlab.map.getPitch()));

/** angehalten vorspulen: fester Stand */
async function frozen(app, seconds) {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
    window.__streetlab.daylight.setMode('day');
  });
  await app.ev((t) => window.__streetlab.sim.fastForward(t), seconds);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null && window.__streetlab.sim.layer.drawn > 0), { timeout: 30000, message: 'vorgespult und gezeichnet' });
}

/** allein stehendes Fahrzeug im Gelände */
const lonely = (app, gap = 28) =>
  app.ev(
    ([gap, SIZE]) => {
      const f = window.__streetlab.sim.layer.frame;
      const MESHES = ['car', 'van', 'truck', 'bus', 'bike', 'tram', 'signal'];
      const unmerc = (x, y) => [x * 360 - 180, (360 / Math.PI) * Math.atan(Math.exp(((180 - y * 360) * Math.PI) / 180)) - 90];
      const all = [];
      let at = 0;
      f.counts.forEach((n, slot) => {
        for (let i = 0; i < n; i++, at++) {
          const o = at * 7;
          all.push({ kind: MESHES[slot % 7], group: Math.floor(slot / 7), ll: unmerc(f.buf[o] + f.ref[0], f.buf[o + 1] + f.ref[1]), h: [f.buf[o + 2], f.buf[o + 3]] });
        }
      });
      const k = 111320 * Math.cos((all[0]?.ll[1] ?? 48.78) * (Math.PI / 180));
      const dist = (a, b) => Math.hypot((a.ll[0] - b.ll[0]) * k, (a.ll[1] - b.ll[1]) * 111320);
      const rank = { bus: 4, truck: 3, van: 2, car: 1 };
      const ok = all.filter((v) => v.group === 1 && SIZE[v.kind] && all.every((w) => w === v || dist(v, w) > gap));
      ok.sort((a, b) => rank[b.kind] - rank[a.kind] || a.ll[0] - b.ll[0] || a.ll[1] - b.ll[1]);
      return ok[0] ?? null;
    },
    [gap, SIZE],
  );

/** Karte auf ein Fahrzeug richten */
async function look(app, v, { zoom = 19, pitch = 0, bearing = 0 } = {}) {
  await app.ev(([c, z, p, b]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z, pitch: p, bearing: b }), [v.ll, zoom, pitch, bearing]);
  await app.settled();
}

/** Fahrtrichtung als Kartenrichtung (Grad) */
const azimuth = (v) => (Math.atan2(v.h[0], v.h[1]) * 180) / Math.PI;

/** Ausschnitt mit und ohne Fahrzeugebene vergleichen */
const probe = (app, v) =>
  app.ev(
    async ([v, size]) => {
      const S = window.__streetlab, m = S.map, layer = S.sim.layer;
      const gl = m.painter.context.gl;
      const [len, wid] = size;
      const k = 111320 * Math.cos((v.ll[1] * Math.PI) / 180);
      const at = (fx, fy) => m.project([v.ll[0] + (fx * v.h[0] - fy * v.h[1]) / k, v.ll[1] + (fx * v.h[1] + fy * v.h[0]) / 111320]);
      const c = at(0, 0);
      const e = m.project([v.ll[0] + 1 / k, v.ll[1]]);
      const ppm = Math.hypot(e.x - c.x, e.y - c.y);
      const foot = [at(len / 2, wid / 2), at(len / 2, -wid / 2), at(-len / 2, wid / 2), at(-len / 2, -wid / 2)];
      const box = (ps) => ({ x0: Math.min(...ps.map((p) => p.x)), x1: Math.max(...ps.map((p) => p.x)), y0: Math.min(...ps.map((p) => p.y)), y1: Math.max(...ps.map((p) => p.y)) });
      const half = Math.ceil((len / 2 + 6) * ppm);
      const x = Math.round(c.x) - half, y = Math.round(c.y) - half, w = 2 * half, h = 2 * half;
      let mode = 'off';
      const read = (show) =>
        new Promise((res) => {
          layer.visible = show;
          m.once('render', () => {
            if (show) mode = layer.mode;
            const px = new Uint8Array(w * h * 4);
            gl.readPixels(x, gl.drawingBufferHeight - y - h, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
            res(px);
          });
          m.triggerRepaint();
        });
      const on = await read(true);
      const off = await read(false);
      layer.visible = true;
      m.triggerRepaint();
      let n = 0, x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, bright = 0, red = 0, warm = 0;
      for (let r = 0; r < h; r++)
        for (let q = 0; q < w; q++) {
          const i = (r * w + q) * 4;
          const d = Math.abs(on[i] - off[i]) + Math.abs(on[i + 1] - off[i + 1]) + Math.abs(on[i + 2] - off[i + 2]);
          if (d < 24) continue;
          n++;
          // Zeilen von unten gelesen
          const sx = x + q, sy = y + h - 1 - r;
          x0 = Math.min(x0, sx), x1 = Math.max(x1, sx), y0 = Math.min(y0, sy), y1 = Math.max(y1, sy);
          const [R, G, B] = [on[i], on[i + 1], on[i + 2]];
          bright = Math.max(bright, Math.min(R, G, B));
          if (R > 150 && G < 90 && B < 90) red++;
          if (R > 215 && G > 200 && B > 160) warm++;
        }
      return { n, diff: { x0, x1, y0, y1 }, foot: box(foot), ppm, bright, red, warm, mode };
    },
    [v, SIZE[v.kind]],
  );

/** Prüfgebäude relativ zum Fahrzeug; null entfernt */
const building = (app, v, rect, height = 0) => {
  const [vx, vy] = xy(v.ll);
  const ring = rect && [[rect[0], rect[1]], [rect[2], rect[1]], [rect[2], rect[3]], [rect[0], rect[3]], [rect[0], rect[1]]].map(([x, y]) => ll(vx + x, vy + y));
  return app.ev(
    ([ring, height]) => {
      const m = window.__streetlab.map;
      if (m.getLayer('e2e-bld')) m.removeLayer('e2e-bld');
      if (m.getSource('e2e-bld')) m.removeSource('e2e-bld');
      if (!ring) return;
      m.addSource('e2e-bld', { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } } });
      m.addLayer({ id: 'e2e-bld', type: 'fill-extrusion', source: 'e2e-bld', paint: { 'fill-extrusion-color': '#d9d3c7', 'fill-extrusion-height': height, 'fill-extrusion-opacity': 1 } }, 'ambience-shade');
    },
    [ring, height],
  );
};

// ---------------------------------------------------------------- Tests

test('3D an während der Fahrt: Körper bei gekippter Karte, Symbole in der Draufsicht, Tunnel flach', { project: mainStreet() }, async ({ page, app, expect }) => {
  await page.click('[data-action=sim-toggle]');
  await expect.poll(async () => (await layers(app))[1].drawn > 0, { timeout: 15000, message: 'Fahrzeuge gezeichnet' });
  let ls = await layers(app);
  expect(ls[1].mode, 'Draufsicht: Symbole').toBe('flat');
  expect(ls.map((l) => l.rendering), 'Draufsicht: keine Tiefe').toEqual(['2d', '2d', '2d']);
  const seen = [];
  for (let round = 0; round < 3; round++) {
    // 3D-Gebäude an: Karte kippt
    await page.click('#panel [data-action=buildings]');
    await expect.poll(async () => (await pitch(app)) === 55, { message: `Runde ${round}: Schrägansicht` });
    ls = await expect.poll(async () => {
      const x = await layers(app);
      return x[1].mode === 'solid' && x[1].drawn > 0 ? x : false;
    }, { message: `Runde ${round}: Körper gezeichnet` });
    expect(ls.map((l) => l.rendering), 'gekippt: Tiefe im Gelände und auf Brücken, Tunnel ohne').toEqual(['2d', '3d', '3d']);
    seen.push(ls[1].mode);
    // aus: zurück zur Draufsicht
    await page.click('#panel [data-action=buildings]');
    await expect.poll(async () => (await pitch(app)) === 0, { message: `Runde ${round}: Draufsicht` });
    ls = await expect.poll(async () => {
      const x = await layers(app);
      return x[1].mode === 'flat' && x[1].drawn > 0 ? x : false;
    }, { message: `Runde ${round}: Symbole gezeichnet` });
    expect(ls.map((l) => l.rendering), 'Draufsicht: wieder ohne Tiefe').toEqual(['2d', '2d', '2d']);
    seen.push(ls[1].mode);
  }
  // Fahrt lief weiter
  expect(await app.ev(() => window.__streetlab.sim.running), 'läuft noch').toBe(true);
  await page.click('[data-action=sim-toggle]');
  app.record('modi', seen);
  await app.expectHealthy();
});

test('Pixelprobe: Körper hat Höhe bei Neigung 60°, Draufsicht flach wie der Grundriss', { project: mainStreet() }, async ({ app, expect }) => {
  await frozen(app, 90);
  const v = await lonely(app);
  expect(v, 'allein stehendes Fahrzeug').toBeTruthy();
  await look(app, v, { pitch: 0 });
  const top = await probe(app, v);
  expect(top.mode, 'Draufsicht: Symbole').toBe('flat');
  expect(top.n, 'Draufsicht: Fahrzeug sichtbar').toBeGreaterThan(SIZE[v.kind][0] * SIZE[v.kind][1] * top.ppm ** 2 * 0.5);
  // Umriss wie der Grundriss (plus Schlagschatten)
  const tol = top.ppm * 0.8 + 2;
  for (const [a, b] of [['x0', 'x0'], ['x1', 'x1'], ['y0', 'y0'], ['y1', 'y1']])
    expect(Math.abs(top.diff[a] - top.foot[b]), `Draufsicht: Kante ${a} am Grundriss`).toBeLessThanOrEqual(tol);

  await look(app, v, { pitch: 60, bearing: 30 });
  const tilt = await probe(app, v);
  expect(tilt.mode, 'gekippt: Körper').toBe('solid');
  expect(tilt.n, 'gekippt: Fläche nicht leer').toBeGreaterThan(SIZE[v.kind][0] * SIZE[v.kind][1] * tilt.ppm ** 2 * 0.3);
  // Umriss ragt über den Grundriss
  const rise = (tilt.foot.y0 - tilt.diff.y0) / tilt.ppm;
  expect(rise, 'gekippt: Höhe über dem Grundriss (m)').toBeGreaterThan(0.9);
  expect(tilt.diff.y1 - tilt.foot.y1, 'gekippt: unten am Grundriss').toBeLessThanOrEqual(tol);
  app.record('fahrzeug', v.kind);
  await app.expectHealthy();
});

test('Gebäude verdeckt Fahrzeug dahinter, Fahrzeug davor bleibt sichtbar', { project: mainStreet() }, async ({ app, expect }) => {
  await frozen(app, 90);
  const v = await lonely(app);
  expect(v, 'allein stehendes Fahrzeug').toBeTruthy();
  // Blick nach Norden: Kamera im Süden
  await look(app, v, { pitch: 60, bearing: 0 });
  const free = await probe(app, v);
  expect(free.n, 'ohne Gebäude sichtbar').toBeGreaterThan(50);
  // hohes Gebäude vor dem Fahrzeug
  await building(app, v, [-18, -16, 18, -6.5], 30);
  await app.settled();
  const hidden = await probe(app, v);
  expect(hidden.mode, 'Körper').toBe('solid');
  expect(hidden.n, 'hinter dem Gebäude verdeckt').toBeLessThanOrEqual(3);
  // Gebäude hinter dem Fahrzeug
  await building(app, v, [-18, 6.5, 18, 16], 30);
  await app.settled();
  const front = await probe(app, v);
  expect(front.n, 'vor dem Gebäude sichtbar').toBeGreaterThan(free.n * 0.8);
  await building(app, v, null);
  app.record('verdeckt', [free.n > 50, hidden.n <= 3, front.n > free.n * 0.8]);
  await app.expectHealthy();
});

test('Nacht in 3D: Rücklichter und Scheinwerfer leuchten, ohne Fehler', { project: mainStreet() }, async ({ app, expect }) => {
  await frozen(app, 90);
  const v = await lonely(app);
  expect(v, 'allein stehendes Fahrzeug').toBeTruthy();
  await app.ev(() => window.__streetlab.daylight.setMode('night'));
  await app.settled();
  expect(await app.ev(() => window.__streetlab.sim.layer.night), 'Fahrzeuge kennen die Nacht').toBe(1);
  // von hinten: Rücklichter
  await look(app, v, { zoom: 19.5, pitch: 60, bearing: azimuth(v) });
  const back = await probe(app, v);
  expect(back.mode, 'Körper').toBe('solid');
  expect(back.red, 'von hinten: rote Rücklichter').toBeGreaterThan(2);
  // von vorn: helle Scheinwerfer
  await look(app, v, { zoom: 19.5, pitch: 60, bearing: azimuth(v) + 180 });
  const front = await probe(app, v);
  expect(front.warm, 'von vorn: helle Scheinwerfer').toBeGreaterThan(2);
  // Tag: Fahrzeug sichtbar
  await app.ev(() => window.__streetlab.daylight.setMode('day'));
  await app.settled();
  const day = await probe(app, v);
  expect(day.n, 'Tag: Fahrzeug sichtbar').toBeGreaterThan(50);
  app.record('nacht', [back.red > 2, front.warm > 2]);
  await app.expectHealthy();
});

test('Brücke in 3D: Gelände und Brücke als Körper, Tunnel bleibt flach', { project: { ...structuredClone(scenes.bridge), basemap: 'none' } }, async ({ app, expect }) => {
  await frozen(app, 120);
  await app.ev(() => void window.__streetlab.map.jumpTo({ pitch: 60, bearing: 20, zoom: 17.6 }));
  await app.settled();
  const ls = await expect.poll(async () => {
    const x = await layers(app);
    return x[1].mode === 'solid' ? x : false;
  }, { message: 'Körper' });
  expect(ls.map((l) => l.rendering), 'Tiefe nur über dem Tunnel').toEqual(['2d', '3d', '3d']);
  const up = await app.ev(() => window.__streetlab.sim.layerUp.frame?.counts.slice(14).reduce((a, b) => a + b, 0) ?? 0);
  if (up > 0) expect(ls[2].mode, 'Brücke: Körper').toBe('solid');
  expect(ls[0].mode === 'off' || ls[0].mode === 'flat', 'Tunnel nie Körper').toBe(true);
  app.record('brücke', ls.map((l) => l.rendering));
  await app.expectHealthy();
});

test('Brückenfahrzeug liegt über dem Fahrzeug darunter (künstliches Bild)', { project: mainStreet() }, async ({ app, expect }) => {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
    window.__streetlab.daylight.setMode('day');
  });
  await expect.poll(() => app.ev(() => window.__streetlab.sim.frames > 0), { message: 'erstes Bild' });
  const at = ll(100, 40);
  await look(app, { ll: at }, { zoom: 20, pitch: 60, bearing: 10 });
  // Bus unten, blauer Pkw darüber
  const blue = (set) =>
    app.ev(
      async ([at, set]) => {
        const S = window.__streetlab, m = S.map;
        const merc = (lng, lat) => [(lng + 180) / 360, (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360];
        const p = merc(...at);
        const counts = new Array(21).fill(0);
        const rows = [];
        if (set.bus) (counts[7 + 3] = 1), rows.push([0, 0, 1, 0, 10, 0, 0]);
        if (set.car) (counts[14] = 1), rows.push([0, 0, 1, 0, 11, 0, 0]);
        const buf = new Float32Array(rows.flat());
        for (const l of [S.sim.layerDown, S.sim.layer, S.sim.layerUp]) l.setFrame({ buf, counts, ref: p });
        const gl = m.painter.context.gl;
        const c = m.project(at);
        const half = 60;
        return new Promise((res) => {
          m.once('render', () => {
            const w = 2 * half, px = new Uint8Array(w * w * 4);
            gl.readPixels(Math.round(c.x) - half, gl.drawingBufferHeight - Math.round(c.y) - half, w, w, gl.RGBA, gl.UNSIGNED_BYTE, px);
            let n = 0;
            for (let i = 0; i < px.length; i += 4) if (px[i + 2] > 150 && px[i] < 110 && px[i + 2] - px[i] > 70) n++;
            res({ n, modes: [S.sim.layer.mode, S.sim.layerUp.mode] });
          });
          m.triggerRepaint();
        });
      },
      [at, set],
    );
  const alone = await blue({ car: true });
  expect(alone.modes, 'Körper im Gelände und auf der Brücke').toEqual(['off', 'solid']);
  expect(alone.n, 'Pkw allein sichtbar').toBeGreaterThan(200);
  const both = await blue({ car: true, bus: true });
  expect(both.modes, 'beide Ebenen gezeichnet').toEqual(['solid', 'solid']);
  expect(both.n, 'Pkw auf der Brücke über dem Bus sichtbar').toBeGreaterThan(alone.n * 0.9);
  app.record('brücke-oben', both.n > alone.n * 0.9);
  await app.expectHealthy();
});

test('Last in 3D: 3000 zusätzliche Fahrzeuge als Körper', { project: grid(), timeout: 120000 }, async ({ page, app, expect }) => {
  await page.click('#panel [data-action=buildings]');
  await expect.poll(async () => (await pitch(app)) === 55, { message: 'Schrägansicht' });
  await page.click('[data-action=sim-toggle]');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.stats?.time > 0.5), { timeout: 15000, message: 'läuft' });
  await app.ev(() => window.__streetlab.sim.populate(3000));
  const f0 = await app.ev(() => window.__streetlab.sim.frames);
  await expect.poll(() => app.ev((f0) => window.__streetlab.sim.frames >= f0 + 20, f0), { timeout: 30000, message: 'Bilder laufen weiter' });
  const st = await expect.poll(async () => {
    const x = await layers(app);
    const n = await app.ev(() => window.__streetlab.sim.stats?.vehicles ?? 0);
    if (x[1].mode !== 'solid' || n < 2500) throw new Error(`${x[1].mode}, ${x[1].drawn} gezeichnet, ${n} im Netz`);
    const lod = await app.ev(() => ({ ...window.__streetlab.sim.layer.stats }));
    return { ...lod, n };
  }, { timeout: 15000, message: 'viele Körper gezeichnet' });
  // nah Körper, fern Symbole oder Kästen, außerhalb der Ansicht ausgelassen — keins geht verloren
  expect(st.solid, 'Körper in der Nähe').toBeGreaterThan(0);
  expect(st.solid + st.flat + st.box + st.culled, 'alle Fahrzeuge erfasst').toBeGreaterThan(st.n * 0.95);
  await page.click('[data-action=sim-toggle]');
  await app.expectHealthy();
});
