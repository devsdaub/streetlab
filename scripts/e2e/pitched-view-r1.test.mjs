// Bearbeiten in der Schrägansicht mit 3D-Gebäuden (Neigung 55°, mit rechter Maustaste gedreht):
// Zeichnen, Richtungsfang, Auswahl, Griffe, Rechtsklick, Messen, Kreisel, Abschnitt, Lasso,
// Neuladen, Ausschalten und PNG-Export. Gebäude kommen aus erzeugten Vektorkacheln.
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { ll, test, xy } from './lib.mjs';
import { encodeTile } from '../mvt.mjs';

// Edge öffnet für Downloads kurz eigene Ziele; deren Schließen ist kein Testfehler
process.on('unhandledRejection', (e) => {
  if (e?.name === 'TargetClosedError') return;
  throw e;
});

// ---------------------------------------------------------------- Szenen

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
/** Wohnstraße, 15 m: Kanten links +7,5 · +5 · +3 · 0 · −3 · −5 · −7,5 */
const wohn = (p) => [S(`${p}gl`, 'sidewalk', 2.5), S(`${p}pl`, 'parking', 2), S(`${p}fl`, 'drive', 3, -1), S(`${p}fr`, 'drive', 3, 1), S(`${p}pr`, 'parking', 2), S(`${p}gr`, 'sidewalk', 2.5)];
/** Wohnstraße ohne Parken, 11 m (anders als die Vorlage fürs Abschnitt-Ziehen) */
const schmal = (p) => [S(`${p}gl`, 'sidewalk', 2.5), S(`${p}fl`, 'drive', 3, -1), S(`${p}fr`, 'drive', 3, 1), S(`${p}gr`, 'sidewalk', 2.5)];
const road = (id, name, pts, profile = wohn) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile: profile(id), smooth: false });
const ZOOM = 18;
const scene = (roads, name = 'Schräg') => ({ version: 1, name, basemap: 'none', view: { center: ll(0, 0), zoom: ZOOM }, roads });
/** Kreuzung bei (0, 0) mit vier Armen */
const kreuz = (p = wohn) => [road('W', 'West', [[-40, 0], [0, 0]], p), road('O', 'Ost', [[0, 0], [40, 0]], p), road('S', 'Süd', [[0, -30], [0, 0]], p), road('N', 'Nord', [[0, 0], [0, 30]], p)];

// ---------------------------------------------------------------- Gebäude-Kacheln

const box = (x0, y0, x1, y1) => [ll(x0, y0), ll(x1, y0), ll(x1, y1), ll(x0, y1), ll(x0, y0)];
const HOUSES = [
  { ring: box(-50, 35, -20, 55), props: { render_height: 30, render_min_height: 0 } },
  { ring: box(15, 40, 45, 60), props: { render_height: 12, render_min_height: 0 } },
  { ring: box(-60, -60, -45, -48), props: { render_height: 20, render_min_height: 0, hide_3d: true } },
];

/** OpenFreeMap aus erzeugten Kacheln (Seitenroute geht vor die leere Standardantwort) */
async function serveBuildings(page) {
  const requests = [];
  await page.route(/tiles\.openfreemap\.org/, (route) => {
    const u = route.request().url();
    requests.push(u);
    const m = /\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(u);
    if (!m)
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/planet/e2e3d/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14, vector_layers: [{ id: 'building' }] }),
      });
    const [z, x, y] = m.slice(1).map(Number);
    return route.fulfill({ status: 200, contentType: 'application/x-protobuf', body: encodeTile(z, x, y, 'building', HOUSES) });
  });
  return requests;
}

// ---------------------------------------------------------------- Hilfen

const near = (p, q, tol) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
const fmt = (p) => (p ? `(${p[0].toFixed(2)}, ${p[1].toFixed(2)})` : String(p));
const r3 = (v) => Math.round(v * 1000) / 1000;
const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** Meter → ganze Seitenpixel (deterministisch) */
const P = async (app, x, y) => {
  const p = await app.px(x, y);
  return { x: Math.round(p.x), y: Math.round(p.y) };
};
/** Seitenpixel → Meter (Bodenebene, auch schräg) */
const M = (app, p) =>
  app
    .ev((q) => {
      const r = document.getElementById('map').getBoundingClientRect();
      return window.__streetlab.map.unproject([q.x - r.left, q.y - r.top]).toArray();
    }, p)
    .then(xy);

async function clickPx(app, p, button = 'left') {
  await app.page.mouse.move(p.x, p.y, { steps: 4 });
  await app.page.mouse.down({ button });
  await app.page.mouse.up({ button });
}
/** Zug in Seitenpixeln, optional über Zwischenpunkte */
async function dragPx(app, a, b, { steps = 12, button = 'left', via = [] } = {}) {
  const { page } = app;
  await page.mouse.move(a.x, a.y, { steps: 4 });
  await page.mouse.down({ button });
  for (const v of via) await page.mouse.move(v.x, v.y, { steps });
  await page.mouse.move(b.x, b.y, { steps });
  await page.mouse.up({ button });
  await app.settled();
}

const SURFACES = ['surfaces-b2', 'surfaces-b1', 'surfaces-t', 'surfaces-active', ...Array.from({ length: 40 }, (_, i) => `surfaces-${i}`)];
const camera = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    return { pitch: Math.round(m.getPitch() * 1000) / 1000, bearing: Math.round(m.getBearing() * 1000) / 1000, rotate: m.dragRotate.isEnabled(), layer: m.getLayer('buildings-3d')?.type ?? null, source: !!m.getSource('buildings') };
  });
const mapCenter = (app) => app.ev(() => window.__streetlab.map.getCenter().toArray());
const mapZoom = (app) => app.ev(() => window.__streetlab.map.getZoom());
const depth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const sel = (app) =>
  app.ev(() => {
    const e = window.__streetlab.editor;
    return { id: e.selectedId, strip: e.selectedStrip, node: e.selectedNode, mode: e.mode };
  });
const rawNet = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
/** Höhen der gezeichneten Gebäude */
const buildingHeights = (app) =>
  app.ev(() => [...new Set(window.__streetlab.map.queryRenderedFeatures({ layers: ['buildings-3d'] }).map((f) => f.properties.render_height))].sort((a, b) => a - b));

/** gezeichnete Features einer Ebene (Doppelte aus Kachelrändern entfernt), Punkte in Metern */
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

/** Klicks auf Flächen der Kreuzungsszene: Straße sofort prüfen, Streifenfehler sammeln */
const HITS = [
  [[28, 6.25], 'O', 'Ogl'],
  [[28, -4], 'O', 'Opr'],
  [[-30, -6.25], 'W', 'Wgr'],
  [[-6.25, 20], 'N', 'Ngl'],
  [[1.5, -22], 'S', 'Sfr'],
  [[20, -41.5], 'A', 'Afr'],
];
async function clickHits(app, expect) {
  const errors = [];
  for (const [[x, y], id, strip] of HITS) {
    await app.key('Escape');
    const p = await P(app, x, y);
    await clickPx(app, p);
    await app.settled();
    const s = await sel(app);
    expect([s.id, s.node], `Klick ${fmt([x, y])}: Straße`).toEqual([id, null]);
    // Streifen genau unter diesem Bildpunkt
    const under = (await featuresAt(app, p, SURFACES)).map((f) => f.stripId).filter(Boolean);
    if (under[0] !== strip) errors.push(`${fmt([x, y])}: unter dem Klick ${under[0]} statt ${strip}`);
    if (s.strip !== strip) errors.push(`${fmt([x, y])}: gewählt ${s.strip} statt ${strip} (unter dem Klick ${under[0]})`);
  }
  await app.key('Escape');
  return errors;
}

/** Winkel zwischen zwei Richtungen in Grad (0…180) */
const angle = (u, v) => {
  const c = (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v));
  return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
};
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const unit = (v) => {
  const l = Math.hypot(v[0], v[1]);
  return [v[0] / l, v[1] / l];
};
/** Fläche eines Rings in m² (Punkte in Metern) */
const shoelace = (ring) => {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) / 2;
};

/** 3D-Gebäude über die Seitenleiste einschalten: Schrägansicht 55°, Gebäude gezeichnet */
async function buildingsOn(app, expect) {
  await app.key('Escape');
  await app.key('Escape');
  await app.page.click('#panel [data-action=buildings]');
  await expect.poll(async () => (await camera(app)).pitch === 55, { message: 'Schrägansicht 55°' });
  await app.settled();
  await expect.poll(async () => JSON.stringify(await buildingHeights(app)) === '[12,30]', { timeout: 10000, message: 'Gebäude aus den erzeugten Kacheln gezeichnet' });
  const c = await camera(app);
  expect(c, '3D an').toEqual({ pitch: 55, bearing: 0, rotate: true, layer: 'fill-extrusion', source: true });
}

/** Mitte der Karte in Seitenpixeln */
const mapMid = (app) =>
  app.ev(() => {
    const r = document.getElementById('map').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });

/** Rechts-Ziehen waagrecht um dx Pixel (0,8° je Pixel); Start optional */
async function rightDrag(app, dx, from = null, back = false) {
  const a = from ?? (await mapMid(app));
  const b = { x: a.x + dx, y: a.y };
  if (back) await dragPx(app, a, a, { button: 'right', steps: 8, via: [b] });
  else await dragPx(app, a, b, { button: 'right', steps: 8 });
}
/** um 30° drehen: 37 px × 0,8° = 29,6° (Mausereignisse liefern ganze Pixel) */
const BEARING = 29.6;
async function rotate30(app, expect) {
  await app.ev(() => void window.__streetlab.map.getCanvas().focus());
  await rightDrag(app, 37);
  const c = await camera(app);
  expect(Math.abs(c.bearing - BEARING) < 1e-6 && c.pitch === 55, `gedreht um 29,6°, Neigung bleibt (${JSON.stringify(c)})`).toBeTruthy();
}
/** Schrägansicht mit Gebäuden und Drehung einrichten */
async function pitched(app, expect) {
  const requests = await serveBuildings(app.page);
  await buildingsOn(app, expect);
  await rotate30(app, expect);
  expect(requests.some((u) => /\/14\/\d+\/\d+\.pbf$/.test(u)), 'Vektorkacheln Zoom 14 abgerufen').toBeTruthy();
  return requests;
}

/** Fold öffnen (Klick auf die Überschrift) */
async function fold(app, id) {
  const isOpen = await app.ev((id) => document.querySelector(`#panel details[data-fold="${id}"]`)?.open, id);
  if (!isOpen) await app.page.click(`#panel details[data-fold="${id}"] > summary`);
  await app.settled();
}

/** n Downloads abwarten, die `trigger` auslöst; Inhalt je Dateiname */
async function downloads(app, n, trigger, { timeout = 60000 } = {}) {
  const files = {};
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      app.page.off('download', on);
      reject(new Error(`nur ${Object.keys(files).length} von ${n} Downloads`));
    }, timeout);
    const on = async (d) => {
      try {
        files[d.suggestedFilename()] = readFileSync(await d.path());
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

/** Stil, mit dem die unsichtbare Exportkarte entsteht (setStyle mitschreiben) */
const spyExportStyle = (app) =>
  app.ev(() => {
    window.__styles = [];
    const proto = window.__streetlab.map.constructor.prototype;
    if (proto.__spied) return;
    proto.__spied = true;
    const orig = proto.setStyle;
    proto.setStyle = function (style, opts) {
      if (style && typeof style === 'object' && this !== window.__streetlab.map)
        window.__styles.push({ layers: style.layers.map((l) => ({ id: l.id, type: l.type })), sources: Object.fromEntries(Object.entries(style.sources).map(([k, s]) => [k, s.type])) });
      return orig.call(this, style, opts);
    };
  });

/** PNG (8 bit, RGB oder RGBA) entpacken */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('keine PNG-Datei');
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), depthBits = buf[24], type = buf[25];
  if (depthBits !== 8 || (type !== 2 && type !== 6)) throw new Error(`PNG-Format ${depthBits}/${type} nicht unterstützt`);
  const idat = [];
  for (let off = 8; off < buf.length; ) {
    const len = buf.readUInt32BE(off);
    const t = buf.toString('ascii', off + 4, off + 8);
    if (t === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
    if (t === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = type === 6 ? 4 : 3, stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev ? prev[x] : 0, c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 255;
    }
  }
  return { w, h, px: (x, y) => [...out.subarray(y * stride + x * bpp, y * stride + x * bpp + 3)] };
}

/**
 * Zeichnen mit Richtungsfang: Straße mit zwei Klicks, dann an ihrer Mitte beginnen und den Cursor
 * 3° neben die Senkrechte setzen — der Fang muss genau 90° zur Straße (in Metern) ergeben.
 */
async function drawAndSnap(app) {
  const { page } = app;
  const out = {};
  // zwei Klicks
  await app.tool('draw');
  const a = await P(app, -40, -10), b = await P(app, 35, 18);
  await clickPx(app, a);
  await clickPx(app, b);
  await page.keyboard.press('Enter');
  await app.settled();
  const wa = await M(app, a), wb = await M(app, b);
  const [r1] = await app.corridors();
  out.first = { points: r1.points, wa, wb };
  // an der Mitte beginnen (rastet auf die Mittellinie)
  await app.tool('draw');
  const mid = await P(app, (wa[0] + wb[0]) / 2, (wa[1] + wb[1]) / 2);
  await clickPx(app, mid);
  const anchor = xy(await app.ev(() => window.__streetlab.editor.draft[0]));
  const u = unit(sub(wb, wa));
  const n = [-u[1], u[0]];
  const t = (87 * Math.PI) / 180;
  const target = [anchor[0] + 30 * (Math.cos(t) * u[0] + Math.sin(t) * n[0]), anchor[1] + 30 * (Math.cos(t) * u[1] + Math.sin(t) * n[1])];
  const tp = await P(app, ...target);
  await page.mouse.move(tp.x, tp.y, { steps: 6 });
  await app.settled();
  out.label = await page.locator('#map .snap-label').first().evaluate((el) => (el.style.display === 'none' ? '' : el.textContent));
  out.guide = await app.ev(() => !!window.__streetlab.editor.guide);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.press('Enter');
  await app.settled();
  const roads = await app.corridors();
  // neue Straße: beginnt an der Mitte
  const second = roads.find((r) => near(r.points[0], anchor, 0.01) && !near(r.points.at(-1), wa, 0.5) && !near(r.points.at(-1), wb, 0.5));
  out.anchor = anchor;
  out.anchorOnLine = Math.abs((anchor[0] - wa[0]) * n[0] + (anchor[1] - wa[1]) * n[1]);
  out.end = second?.points.at(-1) ?? null;
  out.angle = second ? angle(sub(second.points.at(-1), anchor), u) : null;
  out.length = second ? Math.hypot(...sub(second.points.at(-1), anchor)) : null;
  out.corridors = roads.length;
  return out;
}

/** Messen: drei Punkte, Klick auf den ersten schließt die Fläche */
async function measureTriangle(app) {
  await app.tool('measure');
  const pts = [[-30, -15], [25, -15], [25, 20]];
  const px = [];
  for (const [x, y] of pts) {
    const p = await P(app, x, y);
    px.push(p);
    await clickPx(app, p);
  }
  await clickPx(app, px[0]);
  await app.settled();
  const res = await app.ev(() => ({ ...window.__streetlab.measure.result }));
  const ui = await app.ev(() => ({
    len: document.querySelector('[data-measure=length]')?.dataset.value,
    area: document.querySelector('[data-measure=area]')?.textContent,
    cap: document.querySelector('[data-measure=caption]')?.textContent,
  }));
  const world = [];
  for (const p of px) world.push(await M(app, p));
  const exp = { length: world.reduce((s, p, i) => s + Math.hypot(...sub(world[(i + 1) % 3], p)), 0), area: shoelace(world) };
  await app.key('Escape');
  return { res, ui, exp };
}

/** Kreisel aufziehen: auf die Kreuzung drücken, 15 m schräg nach außen ziehen */
async function pullRoundabout(app, center) {
  await app.tool('roundabout');
  const a = await P(app, 0, 0);
  const b = await P(app, 15 / Math.SQRT2, 15 / Math.SQRT2);
  await dragPx(app, a, b, { steps: 10 });
  const mouse = await M(app, b);
  const j = await app.ev((id) => window.__streetlab.store.project.net.nodes[id]?.junction ?? null, center);
  const s = await sel(app);
  await app.key('Escape');
  return { kind: j?.kind ?? null, r: j?.rbRadius ?? null, dist: Math.hypot(...mouse), node: s.node };
}

/** Abschnitt ziehen entlang West von x = −35 bis −10 (25 m) */
async function brushWest(app) {
  await app.tool('section');
  const a = await P(app, -35, 1), b = await P(app, -10, 1);
  const { page } = app;
  await page.mouse.move(a.x, a.y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 12 });
  const label = await page.locator('#map .snap-label[data-guide=on]').evaluateAll((els) => els.map((e) => (e.style.display === 'none' ? '' : e.textContent)).filter(Boolean));
  await page.mouse.up();
  await app.settled();
  const ats = (await rawNet(app)).corridors.W.cross.map((e) => e.at);
  const wa = await M(app, a), wb = await M(app, b);
  await app.key('Escape');
  return { ats, label, from: wa[0] + 40, to: wb[0] + 40 };
}

/** Lasso für „Bestand übernehmen“ um ein Rechteck 60 × 50 m */
async function lasso(app) {
  await app.tool('import');
  const corners = [[-30, -25], [30, -25], [30, 25], [-30, 25], [-30, -25]];
  const px = [];
  for (const c of corners) px.push(await P(app, ...c));
  const { page } = app;
  await page.mouse.move(px[0].x, px[0].y, { steps: 4 });
  await page.mouse.down();
  for (const p of px.slice(1)) await page.mouse.move(p.x, p.y, { steps: 16 });
  await page.mouse.up();
  await app.settled();
  const ring = (await app.ev(() => window.__streetlab.importer.ring)) ?? [];
  const size = await page.locator('[data-dialog=osm-import] .me-head span').last().textContent().catch(() => null);
  const world = [];
  for (const p of px.slice(0, 4)) world.push(await M(app, p));
  await app.key('Escape');
  return { area: shoelace(ring.map(xy)), points: ring.length, size, exp: shoelace(world) };
}

// ================================================================ Tests

test('Schräg · 3D an, rechts gedreht: zwei Klicks treffen die Weltpunkte, Richtungsfang 90° zur Straße', { project: scene([]) }, async ({ page, app, expect }) => {
  // vorher: keine Abrufe, Draufsicht, Drehen gesperrt
  expect(await camera(app), 'Standard').toEqual({ pitch: 0, bearing: 0, rotate: false, layer: null, source: false });
  await pitched(app, expect);
  await app.screenshot('schraeg-leer');

  const r = await drawAndSnap(app);
  const [p0, p1] = r.first.points;
  expect(r.first.points.length, 'erste Straße: zwei Punkte').toBe(2);
  expect(near(p0, r.first.wa, 0.02) && near(p1, r.first.wb, 0.02), `Punkte = Bodenpunkte unter den Klicks ${fmt(p0)} ${fmt(p1)} / ${fmt(r.first.wa)} ${fmt(r.first.wb)}`).toBeTruthy();
  expect(near(p0, [-40, -10], 0.5) && near(p1, [35, 18], 0.5), `Punkte an den Zielpunkten ±0,5 m ${fmt(p0)} ${fmt(p1)}`).toBeTruthy();
  expect(r.anchorOnLine < 0.01, `Anfang rastet auf die Mittellinie (${r3(r.anchorOnLine)} m)`).toBeTruthy();
  expect(r.corridors, 'erste Straße an der Mitte geteilt + neue Straße').toBe(3);
  expect(Math.abs(r.angle - 90) <= 0.5, `neue Straße steht 90° zur ersten (in Metern ${r.angle?.toFixed(2)}°, Länge ${r.length?.toFixed(2)} m, Anzeige „${r.label}“)`).toBeTruthy();
  expect(r.label, 'Fang meldet „rechtwinklig“').toContain('rechtwinklig');
  expect(r.guide, 'Hilfslinie sichtbar').toBe(true);
  expect(Math.abs(r.length - Math.round(r.length)) < 0.02, `Länge in ganzen Metern (${r.length?.toFixed(3)} m)`).toBeTruthy();
  expect(await camera(app), 'Kamera unverändert').toEqual({ pitch: 55, bearing: BEARING, rotate: true, layer: 'fill-extrusion', source: true });
  await app.expectHealthy();
  app.record('zeichnen', { first: r.first.points.map((p) => p.map(r3)), angle: r3(r.angle), length: r3(r.length) });
});

test('Schräg · Klick wählt Straße, Streifen und Knoten; Griffe Ende, Stützpunkt, Mitte, Breite landen unter der Maus', {
  project: scene([...kreuz(), road('A', 'Achse', [[-45, -40], [-10, -40], [45, -40]])]),
}, async ({ page, app, expect }) => {
  const center = (await app.nodes()).find((n) => n.arms === 4);
  expect(!!center, 'Kreuzung mit vier Armen').toBeTruthy();
  // Vergleich: in der Draufsicht wählt jeder Klick den Streifen darunter
  expect(await clickHits(app, expect), 'Draufsicht: Klick wählt den Streifen unter der Maus').toEqual([]);
  await pitched(app, expect);
  const stripErrors = await clickHits(app, expect);
  // Kreuzung: Knoten
  await app.key('Escape');
  await clickPx(app, await P(app, 2, 2));
  await app.settled();
  let s = await sel(app);
  expect([s.id, s.node], 'Klick auf die Kreuzung wählt den Knoten').toEqual([null, center.id]);
  const nodeHandle = await rendered(app, 'edit-vertices');
  expect(nodeHandle.length === 1 && near(nodeHandle[0].m, [0, 0], 0.05), `Knotengriff auf dem Knoten ${fmt(nodeHandle[0]?.m)}`).toBeTruthy();
  // ins Leere: nichts gewählt
  await clickPx(app, await P(app, 25, 22));
  await app.settled();
  s = await sel(app);
  expect([s.id, s.node], 'Klick ins Leere').toEqual([null, null]);

  // Straße A wählen: Griffe an den richtigen Stellen und unter der Maus greifbar
  await clickPx(app, await P(app, 30, -41.5));
  await app.settled();
  expect((await sel(app)).id, 'A gewählt').toBe('A');
  const verts = (await rendered(app, 'edit-vertices')).sort((p, q) => p.index - q.index);
  expect(verts.map((v) => v.index), 'Griffe Enden + Stützpunkt').toEqual([0, 1, 2]);
  expect(near(verts[0].m, [-45, -40], 0.05) && near(verts[1].m, [-10, -40], 0.05) && near(verts[2].m, [45, -40], 0.05), `Griffe ${verts.map((v) => fmt(v.m)).join(' ')}`).toBeTruthy();
  for (const v of verts) {
    const at = await featuresAt(app, await P(app, ...v.m), ['edit-vertices']);
    expect(at.some((f) => f.index === v.index), `Griff ${v.index} liegt unter seinem Bildpunkt`).toBeTruthy();
  }
  let d0 = await depth(app);

  // Breite: linke Außenkante (k = −1) 3 m nach außen
  const wh = await rendered(app, 'width-handles');
  const hl = wh.find((f) => f.k === -1), hr = wh.find((f) => f.k === 5);
  expect(!!hl && !!hr, 'Breiten-Griffe da').toBeTruthy();
  expect(near(hl.m, [0, -32.5], 0.05) && near(hr.m, [0, -47.5], 0.05), `Breiten-Griffe an den Außenkanten ${fmt(hl.m)} ${fmt(hr.m)}`).toBeTruthy();
  const nrm = unit(sub(hl.m, hr.m));
  const wTo = await P(app, hl.m[0] + 3 * nrm[0], hl.m[1] + 3 * nrm[1]);
  await dragPx(app, await P(app, ...hl.m), wTo);
  const wMouse = await M(app, wTo);
  let net = await rawNet(app);
  const widths = net.corridors.A.cross[0].profile.map((x) => x.width);
  const hl2 = (await rendered(app, 'width-handles')).find((f) => f.k === -1);
  expect(widths.slice(1), 'übrige Streifen gleich').toEqual([2, 3, 3, 2, 2.5]);
  expect(Math.abs(widths[0] - 5.5) <= 0.1, `Gehweg 2,5 → 5,5 m (${widths[0]})`).toBeTruthy();
  const dq = sub(hl2.m, wMouse);
  const across = Math.abs(dq[0] * nrm[0] + dq[1] * nrm[1]), along = Math.abs(dq[0] * nrm[1] - dq[1] * nrm[0]);
  expect(across <= 0.1 && along <= 0.3, `Breiten-Griff unter der Maus ${fmt(hl2.m)} / ${fmt(wMouse)} (quer ${across.toFixed(3)} m, längs ${along.toFixed(3)} m)`).toBeTruthy();
  expect(await depth(app), 'Breite: ein Schritt').toBe(++d0);

  // Ende (45, −40) → (40, −50)
  const eTo = await P(app, 40, -50);
  await dragPx(app, await P(app, 45, -40), eTo);
  const eMouse = await M(app, eTo);
  net = await rawNet(app);
  const endPos = xy(net.nodes[net.corridors.A.b].pos);
  expect(near(endPos, eMouse, 0.02) && near(endPos, [40, -50], 0.5), `Ende unter der Maus ${fmt(endPos)} / ${fmt(eMouse)}`).toBeTruthy();
  expect(await depth(app), 'Ende: ein Schritt').toBe(++d0);

  // Stützpunkt (−10, −40) → (−15, −48)
  const sTo = await P(app, -15, -48);
  await dragPx(app, await P(app, -10, -40), sTo);
  const sMouse = await M(app, sTo);
  net = await rawNet(app);
  const shape = net.corridors.A.shape.map(xy);
  expect(shape.length === 1 && near(shape[0], sMouse, 0.02) && near(shape[0], [-15, -48], 0.5), `Stützpunkt unter der Maus ${fmt(shape[0])} / ${fmt(sMouse)}`).toBeTruthy();
  expect(await depth(app), 'Stützpunkt: ein Schritt').toBe(++d0);

  // Mitte der zweiten Strecke → neuer Stützpunkt bei (12, −56)
  const mids = (await rendered(app, 'edit-midpoints')).sort((p, q) => p.index - q.index);
  const m1 = mids.find((m) => m.index === 1);
  const expMid = [(shape[0][0] + endPos[0]) / 2, (shape[0][1] + endPos[1]) / 2];
  expect(!!m1 && near(m1.m, expMid, 0.05), `Mittelgriff in der Mitte ${fmt(m1?.m)} / ${fmt(expMid)}`).toBeTruthy();
  const mTo = await P(app, 12, -56);
  await dragPx(app, await P(app, ...m1.m), mTo);
  const mMouse = await M(app, mTo);
  net = await rawNet(app);
  const shape2 = net.corridors.A.shape.map(xy);
  expect(shape2.length, 'Stützpunkt eingefügt').toBe(2);
  expect(near(shape2[1], mMouse, 0.02) && near(shape2[1], [12, -56], 0.5), `neuer Stützpunkt unter der Maus ${fmt(shape2[1])} / ${fmt(mMouse)}`).toBeTruthy();
  expect(near(shape2[0], shape[0], 1e-6), 'alter Stützpunkt bleibt').toBeTruthy();
  expect(await depth(app), 'Mitte: ein Schritt').toBe(++d0);
  // Griff wird an der neuen Stelle gezeichnet
  const v2 = (await rendered(app, 'edit-vertices')).find((v) => v.index === 2);
  expect(near(v2.m, mMouse, 0.02), `Griff am neuen Stützpunkt ${fmt(v2.m)}`).toBeTruthy();

  expect(await camera(app), 'Kamera unverändert').toEqual({ pitch: 55, bearing: BEARING, rotate: true, layer: 'fill-extrusion', source: true });
  await app.expectHealthy();
  await app.screenshot('griffe');
  expect(stripErrors, 'Klick wählt den Streifen unter der Maus').toEqual([]);
  app.record('griffe', { widths, endPos: endPos.map(r3), shape: shape2.map((p) => p.map(r3)) });
});

test('Schräg · Rechtsklick löscht Stützpunkt trotz Drehen mit rechter Maustaste; Rechts-Ziehen dreht nur', {
  project: scene([road('A', 'Achse', [[-40, 0], [-15, 0], [10, 0], [40, 0]])]),
}, async ({ page, app, expect }) => {
  await app.ev(() => {
    window.__ctx = [];
    window.addEventListener('contextmenu', (e) => window.__ctx.push(e.defaultPrevented));
  });
  await pitched(app, expect);
  await clickPx(app, await P(app, -27, 4));
  await app.settled();
  expect((await sel(app)).id, 'A gewählt').toBe('A');
  const shapeOf = async () => (await rawNet(app)).corridors.A.shape.map(xy);
  expect((await shapeOf()).length, 'zwei Stützpunkte').toBe(2);
  let d = await depth(app);

  // Rechtsklick ohne Bewegung auf (−15, 0): weg, Kamera bleibt
  await clickPx(app, await P(app, -15, 0), 'right');
  await app.settled();
  let shape = await shapeOf();
  expect(shape.length === 1 && near(shape[0], [10, 0], 1e-6), `Stützpunkt (−15, 0) gelöscht: ${shape.map(fmt).join(' ')}`).toBeTruthy();
  expect(await depth(app), 'ein Schritt').toBe(++d);
  expect((await camera(app)).bearing, 'Rechtsklick dreht nicht').toBe(BEARING);

  // Rechts-Ziehen ab dem Stützpunkt hin und zurück: dreht und zurück, löscht nichts
  const v = await P(app, 10, 0);
  await rightDrag(app, 40, v, true);
  let c = await camera(app);
  expect(Math.abs(c.bearing - BEARING) < 1e-6, `hin und zurück: Drehung wieder ${BEARING}° (${c.bearing})`).toBeTruthy();
  expect((await shapeOf()).length, 'Rechts-Ziehen hin und zurück löscht nichts').toBe(1);
  expect(await depth(app), 'kein Schritt').toBe(d);

  // Rechts-Ziehen ab dem Stützpunkt nach rechts: dreht um 32°, löscht nichts
  await rightDrag(app, 40, v);
  c = await camera(app);
  const turned = r3(BEARING + 32);
  expect(c.bearing, 'Rechts-Ziehen dreht um 40 × 0,8°').toBe(turned);
  expect(c.pitch, 'Neigung bleibt').toBe(55);
  expect((await shapeOf()).length, 'Rechts-Ziehen löscht nichts').toBe(1);
  expect(await depth(app), 'kein Schritt').toBe(d);
  expect((await sel(app)).id, 'Auswahl bleibt').toBe('A');

  // nach dem Drehen: Rechtsklick auf das freie Ende (40, 0) kürzt auf den Stützpunkt
  await clickPx(app, await P(app, 40, 0), 'right');
  await app.settled();
  const net = await rawNet(app);
  const b = xy(net.nodes[net.corridors.A.b].pos);
  expect(near(b, [10, 0], 1e-6) && net.corridors.A.shape.length === 0, `freies Ende auf den Stützpunkt gekürzt ${fmt(b)}`).toBeTruthy();
  expect(await depth(app), 'ein Schritt').toBe(++d);
  // Rechtsklick auf den letzten Stützpunkt in der gedrehten Ansicht
  const ctx = await app.ev(() => window.__ctx);
  expect(ctx.length >= 2 && ctx.every(Boolean), `Browser-Kontextmenü unterdrückt ${JSON.stringify(ctx)}`).toBeTruthy();
  expect((await camera(app)).bearing, 'Kamera nach Rechtsklick').toBe(turned);
  await app.expectHealthy();
  app.record('rechtsklick', { b: b.map(r3), bearing: turned });
});

test('Schräg · Messen, Kreisel aufziehen, Abschnitt ziehen, Lasso: Länge, Radius, Fläche wie in der Draufsicht', { project: scene(kreuz(schmal)), timeout: 150000 }, async ({ page, app, expect }) => {
  const center = (await app.nodes()).find((n) => n.arms === 4);
  // Draufsicht
  const flat = {
    measure: await measureTriangle(app),
    rb: await pullRoundabout(app, center.id),
  };
  await app.undo();
  flat.brush = await brushWest(app);
  await app.undo();
  flat.lasso = await lasso(app);
  expect(await depth(app), 'Draufsicht: alles zurückgenommen').toBe(0);

  await pitched(app, expect);
  const tilt = {
    measure: await measureTriangle(app),
    rb: await pullRoundabout(app, center.id),
  };
  await app.undo();
  tilt.brush = await brushWest(app);
  await app.undo();
  tilt.lasso = await lasso(app);

  // Messen
  for (const [k, m] of [['Draufsicht', flat.measure], ['schräg', tilt.measure]]) {
    expect(m.res.closed && m.res.points === 3, `${k}: Fläche geschlossen`).toBeTruthy();
    expect(Math.abs(m.res.length - m.exp.length) < 0.01 && Math.abs(m.res.area - m.exp.area) < 0.1, `${k}: Werte = Bodenpunkte (${m.res.length.toFixed(2)} m, ${m.res.area.toFixed(1)} m²)`).toBeTruthy();
    expect(Math.abs(m.res.length - 155.19) <= 1.5, `${k}: Umfang 155,2 m ± 1,5 (${m.res.length.toFixed(2)})`).toBeTruthy();
    expect(Math.abs(m.res.area - 962.5) <= 15, `${k}: Fläche 962,5 m² ± 15 (${m.res.area.toFixed(1)})`).toBeTruthy();
    expect(m.ui.cap, `${k}: Beschriftung`).toBe('Umfang');
    expect(m.ui.area, `${k}: Flächenanzeige`).toMatch(/^Fläche \d{3} m²$/);
  }
  expect(Math.abs(tilt.measure.res.length - flat.measure.res.length) <= 1, `Umfang schräg ${tilt.measure.res.length.toFixed(2)} ≈ Draufsicht ${flat.measure.res.length.toFixed(2)}`).toBeTruthy();
  expect(Math.abs(tilt.measure.res.area - flat.measure.res.area) <= 15, `Fläche schräg ${tilt.measure.res.area.toFixed(1)} ≈ Draufsicht ${flat.measure.res.area.toFixed(1)}`).toBeTruthy();

  // Kreisel
  expect(flat.rb, 'Draufsicht: Kreisel 15 m').toEqual({ kind: 'roundabout', r: 15, dist: flat.rb.dist, node: center.id });
  expect(tilt.rb, 'schräg: Kreisel 15 m').toEqual({ kind: 'roundabout', r: 15, dist: tilt.rb.dist, node: center.id });
  expect(Math.abs(tilt.rb.dist - 15) < 0.25, `Maus 15 m vom Knoten (${tilt.rb.dist.toFixed(2)})`).toBeTruthy();

  // Abschnitt: 5 … 30 m entlang West (40 m)
  for (const [k, b] of [['Draufsicht', flat.brush], ['schräg', tilt.brush]]) {
    expect(b.ats.length, `${k}: neuer Abschnitt mit Rückkehr`).toBe(3);
    expect(Math.abs(b.ats[1] * 40 - b.from) < 0.05 && Math.abs(b.ats[2] * 40 - b.to) < 0.05, `${k}: Abschnitt unter der Maus ${b.ats.map((a) => (a * 40).toFixed(2)).join(' / ')} m vs ${b.from.toFixed(2)} … ${b.to.toFixed(2)}`).toBeTruthy();
    expect(Math.abs(b.ats[1] * 40 - 5) <= 0.5 && Math.abs(b.ats[2] * 40 - 30) <= 0.5, `${k}: 5 … 30 m ± 0,5`).toBeTruthy();
    expect(b.label.length === 1 && /^25 m · /.test(b.label[0]), `${k}: Anzeige 25 m (${b.label.join(' | ')})`).toBeTruthy();
  }

  // Lasso
  for (const [k, l] of [['Draufsicht', flat.lasso], ['schräg', tilt.lasso]]) {
    expect(l.points >= 4, `${k}: Lasso geschlossen (${l.points} Punkte)`).toBeTruthy();
    expect(Math.abs(l.area - l.exp) / l.exp < 0.01, `${k}: Fläche = Bodenfläche unter dem Lasso (${l.area.toFixed(0)} / ${l.exp.toFixed(0)} m²)`).toBeTruthy();
    expect(Math.abs(l.area - 3000) / 3000 < 0.02, `${k}: 3.000 m² ± 2 % (${l.area.toFixed(0)})`).toBeTruthy();
    expect(l.size, `${k}: Dialog zeigt die Fläche`).toMatch(/^\d\.\d{3} m²$/);
  }
  expect(Math.abs(tilt.lasso.area - flat.lasso.area) / flat.lasso.area < 0.02, `Lasso schräg ${tilt.lasso.area.toFixed(0)} ≈ Draufsicht ${flat.lasso.area.toFixed(0)} m²`).toBeTruthy();
  expect(app.net.overpass.length, 'kein Abruf bei Overpass').toBe(0);
  expect(await depth(app), 'nichts übrig').toBe(0);
  await app.expectHealthy();
  app.record('werkzeuge', { flatR: flat.rb.r, tiltR: tilt.rb.r, ats: [flat.brush.ats, tilt.brush.ats].map((a) => a.map(r3)), lasso: [Math.round(flat.lasso.area), Math.round(tilt.lasso.area)] });
});

test('Schräg · Neuladen mit 3D an: Schrägansicht zurück, Ansicht ohne Verfälschung gespeichert, kein Rückgängig-Schritt', {
  project: scene([road('A', 'Achse', [[-40, 0], [40, 0]])]),
}, async ({ page, app, expect }) => {
  await pitched(app, expect);
  // im Schrägen verschieben (linke Maustaste im Leeren)
  const a = await P(app, 20, 25);
  await dragPx(app, a, { x: a.x - 60, y: a.y + 40 }, { steps: 10 });
  const center = await mapCenter(app);
  const zoom = await mapZoom(app);
  expect(near(xy(center), [0, 0], 1), 'Karte verschoben').toBeFalsy();
  const doc = await app.project();
  expect(Object.keys(doc.view).sort(), 'Ansicht: nur Mitte und Zoom').toEqual(['center', 'zoom']);
  expect(doc.view.center.map(r6.bind(null)).every((v, i) => Math.abs(doc.view.center[i] - center[i]) < 1e-9), `gespeicherte Mitte = Kartenmitte ${JSON.stringify(doc.view.center)} / ${JSON.stringify(center)}`).toBeTruthy();
  expect(Math.abs(doc.view.zoom - zoom) < 1e-9 && Math.abs(zoom - ZOOM) < 1e-9, `Zoom unverändert (${zoom})`).toBeTruthy();
  expect(await depth(app), 'Ansicht ändern: kein Rückgängig-Schritt').toBe(0);
  expect(await app.saveState(), 'gespeichert').toBe('saved');
  expect(await app.ev(() => localStorage.getItem('streetlab.buildings')), 'Wahl gespeichert').toBe('1');
  const before = await camera(app);

  await app.reload();
  await expect.poll(async () => (await camera(app)).pitch === 55, { message: 'Schrägansicht nach Neuladen' });
  await app.settled();
  await expect.poll(async () => JSON.stringify(await buildingHeights(app)) === '[12,30]', { timeout: 10000, message: 'Gebäude nach Neuladen' });
  const c = await camera(app);
  expect([c.pitch, c.rotate, c.layer, c.source], 'nach Neuladen: 3D an, Drehen frei').toEqual([55, true, 'fill-extrusion', true]);
  const center2 = await mapCenter(app);
  expect(Math.abs(center2[0] - center[0]) < 1e-9 && Math.abs(center2[1] - center[1]) < 1e-9, `Mitte nach Neuladen ${JSON.stringify(center2)} / ${JSON.stringify(center)}`).toBeTruthy();
  expect(Math.abs((await mapZoom(app)) - zoom) < 1e-9, 'Zoom nach Neuladen').toBeTruthy();
  const doc2 = await app.project();
  expect(doc2.view, 'gespeicherte Ansicht nach Neuladen unverändert').toEqual(doc.view);
  expect(doc2.net, 'Netz unverändert').toEqual(doc.net);
  expect(await depth(app), 'nach Neuladen: kein Rückgängig-Schritt').toBe(0);
  expect(await app.saveState(), 'nach Neuladen gespeichert').toBe('saved');
  expect(await page.locator('#panel [data-action=buildings] input').isChecked(), 'Schalter an').toBe(true);
  // Bearbeiten geht weiter: Klick wählt die Straße
  await clickPx(app, await P(app, 20, -4));
  await app.settled();
  expect((await sel(app)).id, 'Straße nach Neuladen anklickbar').toBe('A');
  await app.expectHealthy();
  app.record('neuladen', { bearingVorher: before.bearing, bearingNachher: c.bearing, center: center.map((v) => r6(v * 100) / 100) });
});

test('Schräg · 3D aus nach Drehen: Norden und Draufsicht, alle Werkzeuge wie vorher', { project: scene([]), timeout: 150000 }, async ({ page, app, expect }) => {
  /** Ablauf in der Draufsicht: Zeichnen + Fang, Auswahl, Ende ziehen, Rechts-Ziehen, Messen */
  const routine = async () => {
    const out = {};
    const d0 = await depth(app);
    const r = await drawAndSnap(app);
    out.first = r.first.points.map((p) => p.map(r3));
    out.label = r.label;
    out.angle = r3(r.angle ?? -1);
    out.length = r3(r.length ?? -1);
    // Auswahl: Teil an P1
    const wa = r.first.wa, wb = r.first.wb;
    const q = [wa[0] + 0.2 * (wb[0] - wa[0]), wa[1] + 0.2 * (wb[1] - wa[1])];
    await clickPx(app, await P(app, ...q));
    await app.settled();
    const s = await sel(app);
    out.selected = !!s.id;
    // freies Ende P1 → (−45, −22)
    const to = await P(app, -45, -22);
    await dragPx(app, await P(app, ...wa), to);
    const mouse = await M(app, to);
    const net = await rawNet(app);
    const c = net.corridors[s.id];
    const end = c ? xy(net.nodes[near(xy(net.nodes[c.a].pos), mouse, 0.05) ? c.a : c.b].pos) : null;
    out.endUnderMouse = !!end && near(end, mouse, 0.02);
    out.end = end?.map(r3) ?? null;
    // Rechts-Ziehen im Leeren: in der Draufsicht keine Drehung
    await rightDrag(app, 40, await P(app, 30, -30));
    out.camera = await camera(app);
    out.depth = (await depth(app)) - d0;
    await app.key('Escape');
    const m = await measureTriangle(app);
    out.measure = { length: r3(m.res.length), area: r3(m.res.area), closed: m.res.closed };
    return out;
  };
  const before = await routine();
  expect(before.camera, 'vorher: Draufsicht, Drehen gesperrt').toEqual({ pitch: 0, bearing: 0, rotate: false, layer: null, source: false });
  expect(before.label, 'vorher: Fang rechtwinklig').toContain('rechtwinklig');
  expect(Math.abs(before.angle - 90) <= 0.5, `vorher: 90° (${before.angle})`).toBeTruthy();
  expect(before.endUnderMouse, 'vorher: Ende unter der Maus').toBe(true);

  // leeres Projekt, 3D an, drehen, 3D aus
  await app.setProject(scene([]));
  await pitched(app, expect);
  await page.click('#panel [data-action=buildings]');
  await expect.poll(async () => {
    const c = await camera(app);
    return c.pitch === 0 && c.bearing === 0;
  }, { message: 'zurück nach Norden und in die Draufsicht' });
  await app.settled();
  expect(await camera(app), 'aus: Norden, Draufsicht, Drehen gesperrt, Ebene und Quelle weg').toEqual({ pitch: 0, bearing: 0, rotate: false, layer: null, source: false });
  expect(await app.ev(() => localStorage.getItem('streetlab.buildings')), 'aus gespeichert').toBe('0');
  expect(await page.locator('#panel [data-notice=buildings]').count(), 'Hinweis weg').toBe(0);
  const center = xy(await mapCenter(app));
  expect(near(center, [0, 0], 1e-4), `Mitte bleibt ${fmt(center)}`).toBeTruthy();

  const after = await routine();
  expect(after, 'Werkzeuge wie vorher (gleiche Ergebnisse)').toEqual(before);
  await app.expectHealthy();
  app.record('aus', after);
});

test('Schräg · PNG-Export aus gedrehter Schrägansicht ist eine genordete Draufsicht ohne Verzerrung', {
  project: scene([road('H', 'Quer', [[-60, 20], [60, 20]]), road('V', 'Längs', [[30, -60], [30, 5]])], 'Schräg'),
  timeout: 150000,
}, async ({ page, app, expect }) => {
  const requests = await pitched(app, expect);
  await spyExportStyle(app);
  await fold(app, 'export');
  await page.click('#panel [data-action=export-scale] button[data-value="1"]');
  await app.settled();
  const n0 = requests.length;
  const center = await mapCenter(app);
  const zoom = await mapZoom(app);
  const size = await app.ev(() => {
    const c = window.__streetlab.map.getContainer();
    return [c.clientWidth, c.clientHeight];
  });
  const files = await downloads(app, 1, () => page.click('#panel [data-action=export-png]'));
  expect(Object.keys(files), 'Dateiname').toEqual(['Schräg.png']);
  const png = decodePng(files['Schräg.png']);
  expect([png.w, png.h], 'Bildmaße = Kartengröße').toEqual(size);
  const [style] = await app.ev(() => window.__styles);
  expect(style.layers.filter((l) => l.type === 'fill-extrusion').length, 'keine 3D-Ebene').toBe(0);
  expect(Object.values(style.sources).filter((t) => t === 'vector').length, 'keine Vektorkacheln').toBe(0);
  expect(requests.length, 'Export ruft keine Gebäudekacheln ab').toBe(n0);
  expect(await camera(app), 'Karte bleibt schräg und gedreht').toEqual({ pitch: 55, bearing: BEARING, rotate: true, layer: 'fill-extrusion', source: true });

  // Bildlage: genordet, Maßstab der Draufsicht bei diesem Zoom
  const mpp = (40075016.686 * Math.cos((center[1] * Math.PI) / 180)) / (512 * 2 ** zoom);
  const [cx, cy] = xy(center);
  const col = (x) => Math.round(png.w / 2 + (x - cx) / mpp);
  const row = (y) => Math.round(png.h / 2 - (y - cy) / mpp);
  const bg = png.px(col(-40), row(-40));
  const diff = (c, ref) => Math.max(...c.map((v, i) => Math.abs(v - ref[i])));
  const WALK = [0xd4, 0xc0, 0xa6];
  const isWalk = (x, y) => diff(png.px(x, y), WALK) <= 24;
  const isBg = (x, y) => diff(png.px(x, y), bg) <= 6;
  const mean = (c) => (c[0] + c[1] + c[2]) / 3;
  /** heller als der Hintergrund: Fahrbahn, Gehweg, Markierung (nicht der Schatten) */
  const isSurface = (x, y) => mean(png.px(x, y)) > mean(bg) + 10;
  /** Außenkanten (Gehwege) quer zur Straße um (x, y): erste und letzte Gehweg-Zeile bzw. -Spalte im Fenster */
  const band = (x, y, vertical, win = 70) => {
    const hits = [];
    for (let k = -win; k <= win; k++) if (vertical ? isWalk(x, y + k) : isWalk(x + k, y)) hits.push((vertical ? y : x) + k);
    if (!hits.length) return null;
    const lo = hits[0], hi = hits.at(-1);
    return { lo, hi, mid: (lo + hi) / 2, len: hi - lo + 1 };
  };
  const width = 15 / mpp;
  // Querstraße (y = 20): waagrecht, gleich breit links und rechts
  const hL = band(col(-40), row(20), true), hR = band(col(45), row(20), true);
  expect(!!hL && !!hR, 'Querstraße im Bild').toBeTruthy();
  expect(Math.abs(hL.mid - row(20)) <= 2 && Math.abs(hR.mid - row(20)) <= 2, `Querstraße auf ihrer Zeile ${hL.mid}/${hR.mid} (erwartet ${row(20)}) — nicht gedreht`).toBeTruthy();
  expect(Math.abs(hL.len - width) <= 3 && Math.abs(hR.len - width) <= 3, `Querstraße 15 m breit: ${hL.len}/${hR.len} px (erwartet ${width.toFixed(1)})`).toBeTruthy();
  expect(Math.abs(hL.len - hR.len) <= 1, 'Querstraße links und rechts gleich breit').toBeTruthy();
  // Längsstraße (x = 30): senkrecht, oben und unten gleich breit (keine Perspektive)
  const vT = band(col(30), row(-10), false), vB = band(col(30), row(-50), false);
  expect(!!vT && !!vB, 'Längsstraße im Bild').toBeTruthy();
  expect(Math.abs(vT.mid - col(30)) <= 2 && Math.abs(vB.mid - col(30)) <= 2, `Längsstraße auf ihrer Spalte ${vT.mid}/${vB.mid} (erwartet ${col(30)})`).toBeTruthy();
  expect(Math.abs(vT.len - width) <= 3 && Math.abs(vB.len - width) <= 3, `Längsstraße 15 m breit: ${vT.len}/${vB.len} px`).toBeTruthy();
  expect(Math.abs(vT.len - vB.len) <= 1, 'Längsstraße oben und unten gleich breit').toBeTruthy();
  // Enden: Querstraße bei x = ±60, Längsstraße oben bei y = 5 (Zeile bzw. Spalte, wo der Hintergrund beginnt)
  const edge = (x, y, dx, dy) => {
    while (isSurface(x + dx, y + dy) || isSurface(x + 2 * dx, y + 2 * dy) || isSurface(x + 3 * dx, y + 3 * dy)) [x, y] = [x + dx, y + dy];
    return dx ? x : y;
  };
  const ends = { west: edge(col(-50), row(17), -1, 0), east: edge(col(50), row(17), 1, 0), top: edge(col(31), row(-20), 0, -1) };
  expect(Math.abs(ends.west - col(-60)) <= 3 && Math.abs(ends.east - col(60)) <= 3, `Querstraße von x = −60 bis 60 (Spalten ${ends.west}…${ends.east}, erwartet ${col(-60)}…${col(60)})`).toBeTruthy();
  expect(Math.abs(ends.top - row(5)) <= 3, `Längsstraße endet bei y = 5 (Zeile ${ends.top}, erwartet ${row(5)})`).toBeTruthy();
  // keine Gebäude im Bild: Hausflächen haben die Hintergrundfarbe
  for (const [x, y] of [[-35, 45], [30, 50]]) expect(isBg(col(x), row(y)), `kein Gebäude bei ${fmt([x, y])}`).toBeTruthy();
  await app.expectHealthy();
  app.record('png', { size, h: [hL, hR].map((b) => [b.lo, b.hi]), v: [vT, vB].map((b) => [b.lo, b.hi]), ends });
});
