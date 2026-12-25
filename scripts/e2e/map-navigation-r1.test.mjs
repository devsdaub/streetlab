// Kartennavigation: Zoom-Knöpfe, Kompass, Tastatur, Shift-Box-Zoom, Mausrad, Doppelklick, Fenstergrößen, Pixeldichte 2.
import { readFileSync } from 'node:fs';
import { ExpectError, expect, ll, test, xy } from './lib.mjs';

// Edge öffnet für Downloads kurz eigene Ziele; deren Schließen ist kein Testfehler
process.on('unhandledRejection', (e) => {
  if (e?.name === 'TargetClosedError') return;
  throw e;
});

// ---------------------------------------------------------------- Szenen

const S = (type, width, dir = 1) => ({ id: '', type, width, dir, lineRight: 'auto' });
/** Streifen-IDs je Projekt fortlaufend */
const ids = (p) => {
  let i = 0;
  for (const r of p.roads) for (const st of r.profile) st.id = `mn${i++}`;
  return p;
};
/** 15,5 m: Gehweg, Rad, zwei Fahrstreifen, Rad, Gehweg */
const HAUPT = () => [S('sidewalk', 2.5), S('bike', 2, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 2, 1), S('sidewalk', 2.5)];
const road = (id, name, pts, profile = HAUPT()) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: true });
const view = (x = 0, y = 0, zoom = 17.6) => ({ center: ll(x, y), zoom });
/** eine gerade Hauptstraße, 120 m lang */
const ONE = (extra = {}) => ids({ version: 1, name: 'Gerade', view: view(), roads: [road('h', 'Hauptstraße', [[-60, 0], [60, 0]])], ...extra });

// ---------------------------------------------------------------- Hilfen

/** Mausklick trifft auf ±1 px genau (Chrome schneidet Bruchteile ab): Meter bei Zoom ≥ 17,6 */
const TOL = 0.45;
const near = (p, q, tol) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
const fmt = (p) => `(${p[0].toFixed(2)}, ${p[1].toFixed(2)})`;

/** Kamera der Karte */
const camera = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    return { zoom: m.getZoom(), center: m.getCenter().toArray(), bearing: m.getBearing(), pitch: m.getPitch() };
  });
const undoDepth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const rev = (app) => app.ev(() => window.__streetlab.store.rev);
const savedView = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.view ?? null)));
/** Projekt ohne Ansicht (Netz, Einstellungen) */
const docNoView = async (app) => {
  const d = await app.project();
  delete d.view;
  return d;
};
const sameCam = (a, b) =>
  Math.abs(a.zoom - b.zoom) < 1e-9 && Math.abs(a.center[0] - b.center[0]) < 1e-9 && Math.abs(a.center[1] - b.center[1]) < 1e-9 && Math.abs(a.bearing - b.bearing) < 1e-9 && Math.abs(a.pitch - b.pitch) < 1e-9;

/** Karte springen, Drehung bleibt (app.jump serialisiert die Karte) */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo(z == null ? { center: c } : { center: c, zoom: z }), [ll(x, y), zoom ?? null]);
  await app.settled();
}
const setMode = async (app, m) => {
  await app.ev((m) => window.__streetlab.editor.setMode(m), m);
  await app.settled();
};
const press = async (app, k) => {
  await app.page.keyboard.press(k);
  await app.settled();
};

/** Fokus auf die Karte: Klick auf eine freie Stelle im Auswahlmodus */
async function focusMap(app, x = 0, y = 90) {
  await app.click(x, y);
  await app.settled();
  const f = await app.ev(() => document.activeElement === window.__streetlab.map.getCanvas());
  if (!f) throw new ExpectError('Karte hat nach Klick keinen Fokus');
}

/** Statusleiste und erwartete Werte aus Zoom und Breite */
const statusView = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    const z = m.getZoom();
    const mpp = (40075016.686 * Math.cos((m.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** z);
    const num = (n, d = 1) => n.toFixed(d).replace('.', ',');
    return {
      zoom: document.querySelector('[data-status=zoom]').textContent,
      scale: document.querySelector('[data-status=scale]').textContent,
      expZoom: `Zoom ${num(z)}`,
      expScale: mpp < 1 ? `1 px ≈ ${num(mpp * 100, 0)} cm` : `1 px ≈ ${num(mpp, mpp < 10 ? 1 : 0)} m`,
    };
  });

const boxOf = (page, sel) =>
  page.$eval(sel, (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const NAV = '.maplibregl-ctrl-top-right .maplibregl-ctrl-group';

/** Knöpfe oben rechts: Lage, sichtbar, nicht verdeckt */
const navButtons = (page) =>
  page.$$eval(`${'.maplibregl-ctrl-top-right'} button`, (els) =>
    els.map((b) => {
      const r = b.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        cls: b.className.split(' ')[0],
        title: b.title,
        aria: b.getAttribute('aria-label'),
        shown: getComputedStyle(b).display !== 'none' && getComputedStyle(b).visibility !== 'hidden' && r.width > 0,
        free: b.contains(top),
        x: r.left,
        y: r.top,
        w: r.width,
        h: r.height,
      };
    }),
  );

/** Befehl über die Palette ausführen */
async function palette(app, text, id) {
  await app.page.keyboard.press('Control+k');
  await app.page.keyboard.type(text);
  await app.page.click(`.pal-item[data-command="${id}"]`);
  await app.settled();
}

/** Shift-Zug von a nach b (Meter) */
async function shiftDrag(app, a, b, { steps = 10 } = {}) {
  const p = await app.px(...a), q = await app.px(...b);
  await app.page.mouse.move(p.x, p.y, { steps: 3 });
  await app.page.keyboard.down('Shift');
  await app.page.mouse.down();
  await app.page.mouse.move(q.x, q.y, { steps });
  await app.page.mouse.up();
  await app.page.keyboard.up('Shift');
  await app.settled();
}
async function plainDrag(app, a, b, { steps = 10 } = {}) {
  const p = await app.px(...a), q = await app.px(...b);
  await app.page.mouse.move(p.x, p.y, { steps: 3 });
  await app.page.mouse.down();
  await app.page.mouse.move(q.x, q.y, { steps });
  await app.page.mouse.up();
  await app.settled();
}

/** sichtbare Reste eines Zugs */
const leftovers = (app) =>
  app.ev(() => {
    const S = window.__streetlab, m = S.map;
    const len = (id) => m.getSource(id).serialize().data.features?.length ?? 0;
    return {
      boxzoom: !!document.querySelector('.maplibregl-boxzoom'),
      crosshair: m.getCanvasContainer().classList.contains('maplibregl-crosshair'),
      dragPan: m.dragPan.isEnabled(),
      mapDragging: document.documentElement.classList.contains('map-dragging'),
      editorDrag: !!(S.editor.drag || S.editor.roadDrag || S.editor.widthDrag),
      labels: [...document.querySelectorAll('.snap-label')].filter((l) => l.style.display === 'block').map((l) => l.textContent),
      brush: len('brush'),
      rb: len('rb-preview'),
      active: ['surfaces-active', 'markings-active', 'decor-active'].reduce((s, id) => s + len(id), 0),
    };
  });
const CLEAN = { boxzoom: false, crosshair: false, dragPan: true, mapDragging: false, editorDrag: false, labels: [], brush: 0, rb: 0, active: 0 };

/** Features einer per setData geführten Quelle */
const sourceFeatures = (app, id) => app.ev((id) => window.__streetlab.map.getSource(id).serialize().data.features ?? [], id);
const editorState = (app) =>
  app.ev(() => {
    const e = window.__streetlab.editor;
    return { draft: e.draft.map((p) => [...p]), hover: e.hover && [...e.hover], arc: e.arc && { pts: e.arc.pts.map((p) => [...p]), label: e.arc.label }, curve: e.curve && JSON.parse(JSON.stringify(e.curve)) };
  });
const snapLabel = (app) =>
  app.ev(() => {
    const l = [...document.querySelectorAll('.snap-label')].find((x) => x.style.display === 'block');
    return l ? { text: l.textContent, transform: l.style.transform } : null;
  });

/** Breiten-Griffe der gewählten Straße in Metern */
const widthHandles = async (app) => (await sourceFeatures(app, 'width-handles')).map((f) => ({ k: f.properties.k, p: xy(f.geometry.coordinates) }));

/** Breiten-Griff an der rechten Außenkante um `metres` nach außen ziehen; Griff folgt der Maus */
async function dragOuterHandle(app, expect, metres, note) {
  const hs = await widthHandles(app);
  expect(hs.length, `${note}: Breiten-Griffe da`).toBeGreaterThan(2);
  const first = hs.find((h) => h.k === -1), last = hs.reduce((a, b) => (b.k > a.k ? b : a));
  const d = Math.hypot(last.p[0] - first.p[0], last.p[1] - first.p[1]);
  const n = [(last.p[0] - first.p[0]) / d, (last.p[1] - first.p[1]) / d];
  const target = [last.p[0] + n[0] * metres, last.p[1] + n[1] * metres];
  const widthsNow = () => app.ev(() => window.__streetlab.store.road(window.__streetlab.editor.selectedId).profile.map((s) => s.width));
  const before = await widthsNow();
  const u0 = await undoDepth(app);
  await app.drag(last.p, target, { steps: 14 });
  const after = await widthHandles(app);
  const moved = after.find((h) => h.k === last.k);
  expect(near(moved.p, target, 0.5), `${note}: Griff folgt der Maus ${fmt(moved.p)} ≈ ${fmt(target)}`).toBe(true);
  expect(await undoDepth(app), `${note}: ein Rückgängig-Schritt`).toBe(u0 + 1);
  const widths = await widthsNow();
  return { before, widths, target };
}

/** PNG (8 bit, RGB oder RGBA): nur Kopf */
function pngSize(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('keine PNG-Datei');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

const parseInfo = (s) => {
  const m = /^(\d+) × (\d+) px · (\d+,\d) cm pro Pixel$/.exec(s ?? '');
  return m ? { w: +m[1], h: +m[2], cm: +m[3].replace(',', '.') } : null;
};
const exportInfo = (app) => app.ev(() => document.querySelector('#panel details[data-fold=export] .fold-body > p.muted.small')?.textContent ?? null);
const expectedInfo = (app, scale) =>
  app.ev((scale) => {
    const m = window.__streetlab.map;
    const c = m.getContainer();
    const shrink = Math.min(1, Math.sqrt(100e6 / (c.clientWidth * c.clientHeight * scale * scale)));
    const eff = scale * shrink;
    const mpp = (40075016.686 * Math.cos((m.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** m.getZoom()) / eff;
    return { w: Math.floor(c.clientWidth * eff), h: Math.floor(c.clientHeight * eff), cm: +(mpp * 100).toFixed(1) };
  }, scale);
async function fold(app, id, open = true) {
  const isOpen = await app.ev((id) => document.querySelector(`#panel details[data-fold="${id}"]`)?.open, id);
  if (isOpen !== open) await app.page.click(`#panel details[data-fold="${id}"] > summary`);
  await app.settled();
}

/** Netz, Darstellung, keine Fehler */
async function healthy(app, expect, note = '') {
  expect((await app.checkNet()).slice(0, 5), `${note}Netz-Invarianten`).toEqual([]);
  const r = await app.checkRender();
  expect((r.errs ?? r).slice(0, 5), `${note}Darstellungsregeln`).toEqual([]);
  expect(app.errors.slice(0, 5), `${note}Fehler im Browser`).toEqual([]);
}

/** Winkel zwischen zwei Strecken in Grad (0…180) */
/** Kompassnadel zeigt nach Norden */
const NORTH = ['', 'rotate(0deg)'];
const compassIcon = (app) => app.ev(() => document.querySelector('.maplibregl-ctrl-compass .maplibregl-ctrl-icon').style.transform);

/** Netz ohne Zufalls-IDs der Streifen: Lage, Querschnitte, Knoten */
const shape = (doc) => {
  const net = doc.net ?? doc;
  const r = (v) => Math.round(v * 1e7) / 1e7;
  return {
    corridors: Object.values(net.corridors ?? {})
      .map((c) => ({ id: c.id, a: c.a, b: c.b, shape: (c.shape ?? []).map((p) => p.map(r)), cross: (c.cross ?? []).map((e) => [r(e.at), e.profile.map((x) => `${x.type}:${x.width}:${x.dir}`)]), structures: c.structures ?? null }))
      .sort((x, y) => (x.id < y.id ? -1 : 1)),
    nodes: Object.values(net.nodes ?? {})
      .map((n) => ({ id: n.id, pos: n.pos.map(r), kind: n.junction?.kind ?? null, rb: n.junction?.rbRadius ?? null }))
      .sort((x, y) => (x.id < y.id ? -1 : 1)),
  };
};

const angle = (a, b, c) => {
  const u = [a[0] - b[0], a[1] - b[1]], v = [c[0] - b[0], c[1] - b[1]];
  return (Math.acos((u[0] * v[0] + u[1] * v[1]) / (Math.hypot(...u) * Math.hypot(...v))) * 180) / Math.PI;
};

// ================================================================ Zoom-Knöpfe

test('Zoom-Knöpfe: + und − ändern den Zoom, Statusleiste und Maßstab folgen, Ansicht gespeichert ohne Rückgängig-Schritt', { project: ONE() }, async ({ page, app, expect }) => {
  const doc0 = await docNoView(app);
  const cam0 = await camera(app);
  expect(cam0.zoom, 'Startzoom').toBeCloseTo(17.6, 1e-9);
  let sv = await statusView(app);
  expect([sv.zoom, sv.scale], 'Statusleiste am Start').toEqual([sv.expZoom, sv.expScale]);
  const steps = [];
  for (const [btn, dz] of [['zoom-in', 1], ['zoom-in', 1], ['zoom-out', -1], ['zoom-out', -1], ['zoom-out', -1]]) {
    const before = await camera(app);
    const r0 = await rev(app);
    await page.click(`.maplibregl-ctrl-${btn}`);
    await app.settled();
    const cam = await camera(app);
    expect(cam.zoom, `${btn}: Zoom`).toBeCloseTo(before.zoom + dz, 1e-6);
    expect(near(cam.center, before.center, 1e-9), `${btn}: Mitte bleibt`).toBe(true);
    sv = await statusView(app);
    expect([sv.zoom, sv.scale], `${btn}: Statusleiste folgt`).toEqual([sv.expZoom, sv.expScale]);
    expect(await undoDepth(app), `${btn}: kein Rückgängig-Schritt`).toBe(0);
    expect(await rev(app), `${btn}: Ansicht zum Speichern vorgemerkt`).toBeGreaterThan(r0);
    expect(await app.saveState(), `${btn}: gespeichert`).toBe('saved');
    const v = await savedView(app);
    expect(v.zoom, `${btn}: Zoom in der gespeicherten Ansicht`).toBeCloseTo(cam.zoom, 1e-6);
    steps.push([btn, +cam.zoom.toFixed(3), sv.zoom, sv.scale]);
  }
  expect(steps.map((s) => s[2]), 'Zoom-Texte').toEqual(['Zoom 18,6', 'Zoom 19,6', 'Zoom 18,6', 'Zoom 17,6', 'Zoom 16,6']);
  expect(await docNoView(app), 'Netz unverändert').toEqual(doc0);
  // Strg+Z holt keinen Zoom zurück
  await focusMap(app);
  await app.undo();
  expect((await camera(app)).zoom, 'Rückgängig ändert den Zoom nicht').toBeCloseTo(16.6, 1e-6);
  expect(await docNoView(app), 'Rückgängig ohne Schritt ändert nichts').toEqual(doc0);
  // Neuladen: gespeicherte Ansicht
  await app.reload();
  const cam = await camera(app);
  expect(cam.zoom, 'Zoom nach Neuladen').toBeCloseTo(16.6, 1e-6);
  expect(near(cam.center, cam0.center, 1e-9), 'Mitte nach Neuladen').toBe(true);
  sv = await statusView(app);
  expect([sv.zoom, sv.scale], 'Statusleiste nach Neuladen').toEqual(['Zoom 16,6', sv.expScale]);
  expect(await undoDepth(app), 'kein Rückgängig-Schritt nach Neuladen').toBe(0);
  app.record('zoomknoepfe', steps);
  await healthy(app, expect);
});

test('Zoom-Knöpfe: frei von Kopfzeile, mit Seitenleiste ein/aus und im Fenster 1280×800 erreichbar', { project: ONE(), viewport: { width: 1280, height: 800 } }, async ({ page, app, expect }) => {
  const results = [];
  for (const panel of ['offen', 'zu', 'offen']) {
    const hidden = await app.ev(() => document.documentElement.classList.contains('panel-hidden'));
    if ((panel === 'zu') !== hidden) {
      const r0 = await rev(app);
      await page.click('[data-action=toggle-panel]');
      await expect.poll(async () => (await app.ev(() => document.documentElement.classList.contains('panel-hidden'))) === (panel === 'zu'), { message: `Seitenleiste ${panel}` });
      // Übergang der Seitenleiste abwarten
      await expect.poll(async () => {
        const a = await boxOf(page, '#map');
        await new Promise((r) => setTimeout(r, 120));
        const b = await boxOf(page, '#map');
        return a.w === b.w;
      }, { message: 'Karte ruht' });
      await app.settled();
      expect(await rev(app), `Seitenleiste ${panel}: Ansicht nicht neu gespeichert`).toBe(r0);
      expect(await undoDepth(app), `Seitenleiste ${panel}: kein Rückgängig-Schritt`).toBe(0);
    }
    const map = await boxOf(page, '#map');
    const top = await boxOf(page, '.topbar');
    const nav = await boxOf(page, NAV);
    const tab = await boxOf(page, '[data-action=panel-tab]');
    expect(overlap(nav, top), `${panel}: Zoom-Knöpfe überlappen Kopfzeile ${JSON.stringify([nav, top])}`).toBe(false);
    expect(overlap(nav, tab), `${panel}: Zoom-Knöpfe überlappen Seitenleisten-Lasche`).toBe(false);
    expect(nav.x >= map.x && nav.y >= map.y && nav.x + nav.w <= map.x + map.w + 0.5 && nav.y + nav.h <= map.y + map.h, `${panel}: Knöpfe in der Karte ${JSON.stringify([nav, map])}`).toBe(true);
    expect(map.x + map.w - (nav.x + nav.w), `${panel}: Abstand zum rechten Kartenrand`).toBeLessThan(20);
    expect(nav.x + nav.w, `${panel}: im Fenster`).toBeLessThanOrEqual(1280);
    const btns = await navButtons(page);
    expect(btns.map((b) => b.cls).slice(0, 2), `${panel}: Knöpfe`).toEqual(['maplibregl-ctrl-zoom-in', 'maplibregl-ctrl-zoom-out']);
    expect(btns.filter((b) => b.shown && !b.free).map((b) => b.cls), `${panel}: verdeckte Knöpfe`).toEqual([]);
    // Klick wirkt
    const z0 = (await camera(app)).zoom;
    await page.click('.maplibregl-ctrl-zoom-in');
    await app.settled();
    expect((await camera(app)).zoom, `${panel}: + wirkt`).toBeCloseTo(z0 + 1, 1e-6);
    await page.click('.maplibregl-ctrl-zoom-out');
    await app.settled();
    expect((await camera(app)).zoom, `${panel}: − wirkt`).toBeCloseTo(z0, 1e-6);
    results.push([panel, Math.round(nav.x), Math.round(nav.y), Math.round(top.x + top.w)]);
  }
  expect(results[1][1], 'ohne Seitenleiste rücken die Knöpfe nach rechts').toBeGreaterThan(results[0][1]);
  expect(results[2][1], 'mit Seitenleiste zurück').toBe(results[0][1]);
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  app.record('lage', results);
  await healthy(app, expect);
});

test('Kartenknöpfe oben rechts: deutsche Beschriftung (Vergrößern, Verkleinern, Norden)', async ({ page, expect }) => {
  const btns = await navButtons(page);
  const titles = btns.map((b) => [b.cls, b.title, b.aria]);
  for (const [cls, title, aria] of titles) {
    expect(/^[A-Z][a-z]+ (in|out)$|bearing|north/i.test(title ?? ''), `${cls}: englischer Tooltip „${title}“`).toBe(false);
    expect(title === aria, `${cls}: Tooltip und aria-label gleich`).toBe(true);
  }
});

// ================================================================ Kompass

test('Kompass: sichtbar, solange Drehen möglich ist; Klick setzt Norden und ändert am Projekt nichts', { project: ONE() }, async ({ page, app, expect }) => {
  const canRotate = await app.ev(() => !window.__streetlab.map.keyboard._rotationDisabled || window.__streetlab.map.dragRotate.isEnabled());
  const compass = (await navButtons(page)).find((b) => b.cls === 'maplibregl-ctrl-compass');
  expect(!!compass?.shown, `Kompass sichtbar = Drehen möglich (${canRotate})`).toBe(canRotate);
  app.record('drehenMoeglich', canRotate);
  if (!canRotate) return;
  expect(compass.free, 'Kompass nicht verdeckt').toBe(true);
  const icon = () => compassIcon(app);
  expect(NORTH.includes(await icon()), 'Nadel nach Norden').toBe(true);
  // Klick bei Norden: nichts passiert
  const doc0 = await app.project();
  const r0 = await rev(app);
  await page.click('.maplibregl-ctrl-compass');
  await app.settled();
  expect((await camera(app)).bearing, 'Norden bleibt').toBeCloseTo(0, 1e-9);
  expect(await rev(app), 'nichts gespeichert').toBe(r0);
  // drehen per Shift+Pfeil
  await focusMap(app);
  await press(app, 'Shift+ArrowLeft');
  await press(app, 'Shift+ArrowLeft');
  const cam = await camera(app);
  expect(cam.bearing, 'zweimal Shift+← = −30°').toBeCloseTo(-30, 1e-6);
  expect(await icon(), 'Nadel zeigt die Drehung').toBe('rotate(30deg)');
  const r1 = await rev(app);
  const u1 = await undoDepth(app);
  await page.click('.maplibregl-ctrl-compass');
  await app.settled();
  const after = await camera(app);
  expect(after.bearing, 'Klick setzt Norden').toBeCloseTo(0, 1e-9);
  expect(Math.abs(after.zoom - cam.zoom) < 1e-9 && near(after.center, cam.center, 1e-9), 'Mitte und Zoom bleiben').toBe(true);
  expect(NORTH.includes(await icon()), 'Nadel wieder nach Norden').toBe(true);
  expect(await app.project(), 'Projekt unverändert').toEqual(doc0);
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(u1);
  expect(await rev(app), 'nichts neu gespeichert').toBe(r1);
  expect(await app.saveState()).toBe('saved');
  await healthy(app, expect);
});

// ================================================================ Tastatur

test('Tastatur auf der Karte: Pfeiltasten verschieben um 100 px, + und − zoomen auf ganze Stufen, Ansicht gespeichert', { project: ONE() }, async ({ app, expect }) => {
  const doc0 = await docNoView(app);
  await focusMap(app);
  const rows = [];
  for (const [key, dx, dy] of [['ArrowLeft', 100, 0], ['ArrowRight', -100, 0], ['ArrowUp', 0, 100], ['ArrowDown', 0, -100], ['ArrowRight', -100, 0]]) {
    const c0 = (await camera(app)).center;
    const p0 = await app.ev((c) => window.__streetlab.map.project(c), c0);
    const r0 = await rev(app);
    await press(app, key);
    const p1 = await app.ev((c) => window.__streetlab.map.project(c), c0);
    expect([Math.round(p1.x - p0.x), Math.round(p1.y - p0.y)], `${key}: Karte verschoben`).toEqual([dx, dy]);
    expect(await rev(app), `${key}: Ansicht vorgemerkt`).toBeGreaterThan(r0);
    const v = await savedView(app);
    expect(near(v.center, (await camera(app)).center, 1e-9), `${key}: Mitte gespeichert`).toBe(true);
    rows.push(key);
  }
  // ganze Stufe: gerundeter Zoom ± 1 (17,6 → 19)
  for (const [key, z] of [['Equal', 19], ['NumpadAdd', 20], ['Minus', 19], ['NumpadSubtract', 18], ['Minus', 17]]) {
    await press(app, key);
    const cam = await camera(app);
    expect(cam.zoom, `${key}: Zoom auf ganze Stufe`).toBeCloseTo(z, 1e-6);
    expect((await savedView(app)).zoom, `${key}: Zoom gespeichert`).toBeCloseTo(z, 1e-6);
    const sv = await statusView(app);
    expect([sv.zoom, sv.scale], `${key}: Statusleiste`).toEqual([sv.expZoom, sv.expScale]);
    rows.push([key, z]);
  }
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  expect(await app.mode(), 'kein Werkzeug ausgelöst').toBe('select');
  expect(await docNoView(app), 'Netz unverändert').toEqual(doc0);
  expect((await camera(app)).bearing, 'keine Drehung').toBeCloseTo(0, 1e-9);
  app.record('tasten', rows);
  await healthy(app, expect);
});

test('Shift+Pfeil dreht die Karte: Zeichnen, Fang 90°/45°, Messen, Breiten-Griffe und Kreisel-Radius rechnen bei Bearing ≠ 0 richtig', { project: ids({ version: 1, name: 'Gedreht', view: view(), roads: [road('a', 'Ast', [[-80, -60], [-20, -60]])] }), timeout: 150000 }, async ({ page, app, expect }) => {
  // Drehen mit der Maus ist in der Draufsicht gesperrt
  expect(await app.ev(() => window.__streetlab.map.dragRotate.isEnabled()), 'Drehen mit rechter Maustaste aus').toBe(false);
  await app.drag([0, 60], [40, 80], { button: 'right' });
  expect((await camera(app)).bearing, 'Rechtsziehen dreht nicht').toBeCloseTo(0, 1e-9);
  await focusMap(app, 0, 60);
  await press(app, 'Shift+ArrowLeft');
  await press(app, 'Shift+ArrowLeft');
  const b = (await camera(app)).bearing;
  app.record('bearing', +b.toFixed(6));
  if (Math.abs(b) < 1e-9) {
    // Drehen gesperrt: auch Shift+→ bleibt wirkungslos
    await press(app, 'Shift+ArrowRight');
    expect((await camera(app)).bearing, 'Drehen gesperrt').toBeCloseTo(0, 1e-9);
    return;
  }
  expect(b, 'zweimal Shift+← = −30°').toBeCloseTo(-30, 1e-6);
  expect(await undoDepth(app), 'Drehen ist kein Bearbeitungsschritt').toBe(0);

  // 1. Zeichnen: Endpunkte an der Welt
  await jump(app, -50, 0);
  await app.draw([[-80, 20], [-20, 20]]);
  let rs = await app.corridors();
  let drawn = rs.find((r) => near(r.points[0], [-80, 20], 0.5));
  expect(!!drawn, `Straße ab (−80, 20): ${JSON.stringify(rs.map((r) => r.points.map(fmt)))}`).toBe(true);
  expect(near(drawn.points.at(-1), [-20, 20], TOL), `Ende ${fmt(drawn.points.at(-1))}`).toBe(true);

  // 2. Fang 90°: zweites Stück knapp neben der Senkrechten rastet genau ein
  await jump(app, 40, 30);
  await app.tool('draw');
  await app.click(20, 0);
  await app.click(60, 0);
  await app.move(61.5, 32, 6);
  await app.settled();
  let es = await editorState(app);
  let lbl = await snapLabel(app);
  expect(lbl?.text ?? '', 'Hinweis 90°').toMatch(/· 90°$/);
  const a90 = angle(xy(es.draft[0]), xy(es.draft[1]), xy(es.hover));
  expect(a90, `Winkel ${a90.toFixed(3)}°`).toBeCloseTo(90, 0.05);
  const len90 = Math.hypot(...[0, 1].map((i) => xy(es.hover)[i] - xy(es.draft[1])[i]));
  expect(Math.abs(len90 - Math.round(len90)), `Länge ganze Meter (${len90.toFixed(3)})`).toBeLessThan(0.02);
  expect(lbl.text, 'Länge im Hinweis').toBe(`${Math.round(len90)} m · 90°`);
  // 3. Fang 45° am dritten Punkt
  await app.click(61.5, 32);
  es = await editorState(app);
  const p3 = xy(es.draft[2]);
  const dir = [p3[0] - xy(es.draft[1])[0], p3[1] - xy(es.draft[1])[1]];
  const l = Math.hypot(...dir);
  const u = [dir[0] / l, dir[1] / l];
  // 20 m, um 45° gegen den Uhrzeigersinn abgeknickt, leicht daneben
  const r45 = [(u[0] - u[1]) / Math.SQRT2, (u[0] + u[1]) / Math.SQRT2];
  const r45n = [-r45[1], r45[0]];
  const t45 = [p3[0] + r45[0] * 20 + r45n[0] * 0.6, p3[1] + r45[1] * 20 + r45n[1] * 0.6];
  await app.move(...t45, 6);
  await app.settled();
  es = await editorState(app);
  lbl = await snapLabel(app);
  expect(lbl?.text ?? '', 'Hinweis 45°').toMatch(/· 45°$/);
  const a45 = angle(xy(es.draft[1]), xy(es.draft[2]), xy(es.hover));
  expect(a45, `Innenwinkel ${a45.toFixed(3)}° (45° Abknicken)`).toBeCloseTo(135, 0.05);
  const len45 = Math.hypot(xy(es.hover)[0] - p3[0], xy(es.hover)[1] - p3[1]);
  expect(Math.abs(len45 - 20), `Länge 20 m (${len45.toFixed(3)})`).toBeLessThan(0.02);
  await app.click(...t45);
  await press(app, 'Enter');
  rs = await app.corridors();
  drawn = rs.find((r) => near(r.points[0], [20, 0], 0.5) || near(r.points.at(-1), [20, 0], 0.5));
  expect(!!drawn, 'Fangstraße angelegt').toBe(true);

  // 4. Messen: 100 m, Fang 10 px an Knoten
  await jump(app, -30, 60);
  await app.tool('measure');
  await app.click(-80, 60);
  await app.click(20, 60);
  await press(app, 'Enter');
  const m1 = await app.ev(() => window.__streetlab.measure.result);
  expect(m1.length, `Messung ${m1.length.toFixed(3)} m`).toBeCloseTo(100, TOL);
  await app.ev(() => document.querySelector('[data-action=measure-new]').click());
  await jump(app, -40, -40);
  const nodeA = (await app.nodes()).find((n) => near(xy(n.pos), [-20, -60], 0.01));
  expect(!!nodeA, 'Knoten am Ende des Asts').toBe(true);
  const node = xy(nodeA.pos);
  const np = await app.px(...node);
  for (const [off, snapped] of [[8, true], [12, false]]) {
    await app.page.mouse.move(np.x + off * Math.SQRT1_2, np.y + off * Math.SQRT1_2, { steps: 4 });
    await app.page.mouse.down();
    await app.page.mouse.up();
    await app.settled();
    const pts = await app.ev(() => window.__streetlab.measure.pts.map((p) => [...p]));
    const hit = near(xy(pts.at(-1)), node, 1e-6);
    expect(hit, `Messen: ${off} px neben dem Knoten ${snapped ? 'gefangen' : 'frei'}`).toBe(snapped);
  }
  await setMode(app, 'select');

  // 5. Breiten-Griff folgt der Maus
  await jump(app, -50, -60);
  await app.click(-65, -60);
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Ast gewählt').toBe('a');
  const wd = await dragOuterHandle(app, expect, 1.5, 'gedreht');
  expect(wd.widths.at(-1), `äußerster Streifen breiter (${wd.before.at(-1)} → ${wd.widths.at(-1)})`).toBeGreaterThan(wd.before.at(-1) + 1);

  // 6. Kreisel-Radius: Kreuzung bei (60, −50), 20 m nach Osten und 12,5 m nach Norden ziehen
  await jump(app, 60, -50);
  await app.draw([[30, -50], [90, -50]]);
  await app.draw([[60, -80], [60, -20]]);
  await app.key('Escape');
  const cross = (await app.nodes()).find((n) => n.arms === 4);
  expect(!!cross && near(xy(cross.pos), [60, -50], TOL), 'Kreuzung bei (60, −50)').toBe(true);
  await app.tool('roundabout');
  const rbOf = () => app.ev((id) => window.__streetlab.store.project.net.nodes[id]?.junction ?? null, cross.id);
  for (const [to, r] of [[[80, -50], 20], [[60, -37.5], 12.5]]) {
    await app.drag(xy(cross.pos), to, { steps: 14 });
    const j = await rbOf();
    expect([j?.kind, j?.rbRadius], `Kreisel bis ${fmt(to)}`).toEqual(['roundabout', r]);
  }
  expect((await camera(app)).bearing, 'Drehung blieb erhalten').toBeCloseTo(-30, 1e-6);
  app.record('gedreht', { a90: +a90.toFixed(2), len90: Math.round(len90), a45: +a45.toFixed(2), measure: +m1.length.toFixed(2), width: wd.widths.at(-1) });
  await healthy(app, expect);
});

/** Shift+← ×2, Shift+↑ ×2: gedreht und geneigt (oder gesperrt) */
async function tilt(app) {
  await focusMap(app);
  for (const k of ['Shift+ArrowLeft', 'Shift+ArrowLeft', 'Shift+ArrowUp', 'Shift+ArrowUp']) await press(app, k);
  return camera(app);
}

test('Shift+↑ neigt die Karte in der Draufsicht: gesperrt, oder Fang 90° und ganze Meter stimmen auch geneigt', { project: ONE() }, async ({ app, expect }) => {
  const cam = await tilt(app);
  app.record('neigung', +cam.pitch.toFixed(3));
  if (Math.abs(cam.pitch) < 1e-9) return;
  expect(cam.pitch, 'zweimal Shift+↑ = 20°').toBeCloseTo(20, 1e-6);
  expect(await undoDepth(app), 'Neigen ist kein Bearbeitungsschritt').toBe(0);
  await jump(app, 40, 50);
  await app.tool('draw');
  await app.click(20, 40);
  await app.click(60, 40);
  await app.move(61.5, 72, 6);
  await app.settled();
  const es = await editorState(app);
  const lbl = await snapLabel(app);
  expect(lbl?.text ?? '', 'Hinweis 90°').toMatch(/· 90°$/);
  const a = angle(xy(es.draft[0]), xy(es.draft[1]), xy(es.hover));
  const len = Math.hypot(xy(es.hover)[0] - xy(es.draft[1])[0], xy(es.hover)[1] - xy(es.draft[1])[1]);
  const shown = +/^(\d+) m/.exec(lbl.text)[1];
  app.record('geneigt', { winkel: +a.toFixed(2), laenge: +len.toFixed(2), angezeigt: shown });
  await press(app, 'Escape');
  expect(a, `geneigt: 90°-Fang ergibt in der Welt ${a.toFixed(2)}° (gesetzt ${len.toFixed(2)} m, angezeigt ${shown} m)`).toBeCloseTo(90, 0.1);
  expect(Math.abs(len - shown), `geneigt: angezeigt ${shown} m, gesetzt ${len.toFixed(2)} m`).toBeLessThan(0.05);
});

test('Kompass bei geneigter Karte: Klick setzt Norden und Draufsicht, Projekt unverändert', { project: ONE() }, async ({ page, app, expect }) => {
  const cam = await tilt(app);
  if (Math.abs(cam.pitch) < 1e-9 && Math.abs(cam.bearing) < 1e-9) return;
  const doc0 = await app.project();
  await page.click('.maplibregl-ctrl-compass');
  await app.settled();
  const after = await camera(app);
  app.record('kompassGeneigt', [+after.bearing.toFixed(3), +after.pitch.toFixed(3)]);
  expect(after.bearing, 'Kompass: Norden').toBeCloseTo(0, 1e-9);
  expect(await app.project(), 'Projekt unverändert').toEqual(doc0);
  expect(after.pitch, 'Kompass: zurück in die Draufsicht (Neigung 0)').toBeCloseTo(0, 1e-9);
});

test('Neuladen mit Bearing ≠ 0: Mitte und Zoom bleiben, Drehung und Kompass passen zusammen, Zeichnen trifft', { project: ONE() }, async ({ page, app, expect }) => {
  await focusMap(app);
  await press(app, 'ArrowLeft');
  await press(app, 'Shift+ArrowRight');
  await press(app, 'Shift+ArrowRight');
  await press(app, 'Shift+ArrowRight');
  const before = await camera(app);
  if (Math.abs(before.bearing) < 1e-9) {
    app.record('neuladen', 'gesperrt');
    return;
  }
  expect(before.bearing, 'dreimal Shift+→').toBeCloseTo(45, 1e-6);
  const saved = await savedView(app);
  await app.reload();
  const cam = await camera(app);
  expect(cam.zoom, 'Zoom bleibt').toBeCloseTo(saved.zoom, 1e-9);
  expect(near(cam.center, saved.center, 1e-9), 'Mitte bleibt').toBe(true);
  const kept = Math.abs(cam.bearing - before.bearing) < 1e-6;
  expect(kept || Math.abs(cam.bearing) < 1e-9, `Drehung nach Neuladen ${cam.bearing}: gespeichert oder Norden`).toBe(true);
  const icon = await compassIcon(app);
  expect(kept ? icon === `rotate(${-before.bearing}deg)` : NORTH.includes(icon), `Kompass passt zur Drehung (${icon})`).toBe(true);
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  // Zeichnen trifft die Welt
  await app.draw([[-40, 40], [40, 40]]);
  const rs = await app.corridors();
  const d = rs.find((r) => near(r.points[0], [-40, 40], TOL));
  expect(!!d && near(d.points.at(-1), [40, 40], TOL), `gezeichnet ${JSON.stringify(rs.map((r) => r.points.map(fmt)))}`).toBe(true);
  app.record('neuladen', kept ? 'gespeichert' : 'norden');
  await healthy(app, expect);
});

test('Pfeiltasten und +/− bei Fokus in Eingabefeld, Palette oder Dock wirken nicht auf die Karte', { project: ONE() }, async ({ page, app, expect }) => {
  const KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Shift+ArrowLeft', 'Shift+ArrowUp', 'Equal', 'NumpadAdd', 'Minus', 'NumpadSubtract'];
  // Gegenprobe: mit Fokus auf der Karte wirkt ←
  await focusMap(app);
  const c0 = await camera(app);
  await press(app, 'ArrowLeft');
  expect(sameCam(await camera(app), c0), 'Gegenprobe: Karte reagiert').toBe(false);
  // Eingabefeld: Name der gewählten Straße
  await app.click(-20, 0);
  await app.settled();
  const input = page.locator('#panel input.title-input');
  await expect.poll(async () => (await input.count()) === 1 && (await input.inputValue()) === 'Hauptstraße', { message: 'Namensfeld im Inspektor' });
  const name0 = await input.inputValue();
  await input.focus();
  const roads0 = await app.corridors();
  let cam = await camera(app);
  for (const k of KEYS) await press(app, k);
  expect(sameCam(await camera(app), cam), 'Eingabefeld: Karte unverändert').toBe(true);
  // getippter Text ist Eingabe, keine Kartentaste: Namen wiederherstellen
  expect(await input.inputValue(), 'Zeichen landen im Feld').not.toBe(name0);
  await page.keyboard.press('Control+a');
  await page.keyboard.type(name0);
  expect(await input.inputValue(), 'Name wiederhergestellt').toBe(name0);
  await page.keyboard.press('Tab');
  await app.settled();
  expect(await app.corridors(), 'Eingabefeld: Straßen unverändert').toEqual(roads0);
  // Palette
  await page.keyboard.press('Control+k');
  await expect.poll(() => app.ev(() => !document.querySelector('[data-dialog=palette]').hidden), { message: 'Palette offen' });
  cam = await camera(app);
  for (const k of KEYS) await press(app, k);
  expect(sameCam(await camera(app), cam), 'Palette: Karte unverändert').toBe(true);
  await press(app, 'Escape');
  // Werkzeug-Dock
  await page.focus('.tooldock [data-tool=draw]');
  cam = await camera(app);
  for (const k of KEYS) await press(app, k);
  expect(sameCam(await camera(app), cam), 'Dock: Karte unverändert').toBe(true);
  expect(await app.ev(() => !!document.activeElement.closest('.tooldock')), 'Fokus bleibt im Dock').toBe(true);
  expect(await app.mode(), 'kein Werkzeug ausgelöst').toBe('select');
  expect(await app.corridors(), 'Straßen unverändert').toEqual(roads0);
  await healthy(app, expect);
});

// ================================================================ Shift / Box-Zoom

test('Shift+Klick im Zeichenmodus: Punkt oder kein Box-Zoom, Entwurf bleibt', async ({ page, app, expect }) => {
  await app.tool('draw');
  await app.click(-40, 30);
  await app.click(0, 30);
  const z0 = (await camera(app)).zoom;
  // ruhiger Shift+Klick
  await app.click(40, 30, { modifiers: ['Shift'] });
  await app.settled();
  let es = await editorState(app);
  expect((await camera(app)).zoom, 'ruhiger Shift+Klick: kein Zoom').toBeCloseTo(z0, 1e-9);
  expect(es.draft.length === 2 || es.draft.length === 3, `Entwurf ${es.draft.length} Punkte`).toBe(true);
  expect(near(xy(es.draft[0]), [-40, 30], TOL) && near(xy(es.draft[1]), [0, 30], TOL), 'Entwurfspunkte bleiben').toBe(true);
  if (es.draft.length === 3) expect(near(xy(es.draft[2]), [40, 30], TOL), 'Shift+Klick setzt den Punkt an die Stelle').toBe(true);
  const quiet = es.draft.length === 3 ? 'punkt' : 'nichts';
  expect(await app.mode(), 'Zeichnen läuft').toBe('draw');
  expect(await leftovers(app), 'keine Reste').toEqual({ ...CLEAN, labels: (await leftovers(app)).labels });
  // Shift+Klick mit 5 px Zittern
  const n0 = es.draft.length;
  const p = await app.px(40, 50);
  await page.mouse.move(p.x, p.y, { steps: 3 });
  await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(p.x + 4, p.y + 3, { steps: 3 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await app.settled();
  es = await editorState(app);
  expect(es.draft.length === n0 || es.draft.length === n0 + 1, 'Entwurf bleibt').toBe(true);
  expect(near(xy(es.draft[0]), [-40, 30], TOL) && near(xy(es.draft[1]), [0, 30], TOL), 'Entwurfspunkte bleiben nach Zittern').toBe(true);
  expect(await app.mode(), 'Zeichnen läuft nach Zittern').toBe('draw');
  const zj = (await camera(app)).zoom;
  app.record('shiftKlick', { quiet, jitterZoom: +(zj - z0).toFixed(3) });
  expect(zj, `Shift+Klick mit 5 px Zittern im Zeichenmodus: Box-Zoom von ${z0} auf ${zj.toFixed(2)}`).toBeCloseTo(z0, 1e-9);
  await press(app, 'Enter');
  await healthy(app, expect);
});

test('Shift-Ziehen in Auswählen, Abschnitt und Kreisel: kein Box-Zoom zusammen mit einem Zug, kein halber Zustand', { project: ids({ version: 1, name: 'Kreuz', view: view(), roads: [road('w', 'West-Ost', [[-80, 0], [0, 0], [80, 0]]), road('n', 'Nord-Süd', [[0, -70], [0, 0], [0, 70]])] }), timeout: 150000 }, async ({ page, app, expect }) => {
  await app.settled();
  const outcome = {};
  const nodeAt0 = (await app.nodes()).find((n) => n.arms === 4);
  expect(!!nodeAt0, 'Kreuzung').toBe(true);
  /** Shift-Zug prüfen: entweder Box-Zoom ohne Projektänderung, oder genau die Werkzeug-Aktion ohne Zoom */
  const check = async (label, mode, a, b, prepare) => {
    await jump(app, 0, 0, 17.6);
    await setMode(app, mode);
    if (prepare) await prepare();
    const doc0 = await app.project();
    const u0 = await undoDepth(app);
    const z0 = (await camera(app)).zoom;
    await shiftDrag(app, a, b);
    const left = await leftovers(app);
    expect(left, `${label}: keine Reste nach Shift-Zug`).toEqual(CLEAN);
    const zoomed = Math.abs((await camera(app)).zoom - z0) > 1e-6;
    const changed = JSON.stringify(await docNoView(app)) !== JSON.stringify((({ view: _v, ...d }) => d)(doc0));
    const u1 = await undoDepth(app);
    expect(zoomed && changed, `${label}: Box-Zoom und Werkzeug-Zug zugleich`).toBe(false);
    expect(u1 - u0, `${label}: Rückgängig-Schritte`).toBe(changed ? 1 : 0);
    // ein weiterer Mauszug ohne Taste setzt nichts fort
    const mid = await docNoView(app);
    const q = await app.px(...b);
    await page.mouse.move(q.x + 30, q.y + 20, { steps: 5 });
    await app.settled();
    expect(await docNoView(app), `${label}: Mausbewegung danach ändert nichts`).toEqual(mid);
    let same = null;
    if (changed) {
      // gleiche Wirkung wie ohne Shift
      const shifted = shape(await app.project());
      await app.undo();
      expect(shape(await app.project()), `${label}: Rückgängig stellt her`).toEqual(shape(doc0));
      await jump(app, 0, 0, 17.6);
      if (prepare) await prepare();
      await plainDrag(app, a, b);
      same = JSON.stringify(shape(await app.project())) === JSON.stringify(shifted);
      expect(shape(await app.project()), `${label}: Shift-Zug wirkt wie der normale Zug`).toEqual(shifted);
      await app.undo();
    }
    outcome[label] = zoomed ? 'box-zoom' : changed ? 'werkzeug' : 'nichts';
    await setMode(app, 'select');
    await app.ev(() => window.__streetlab.editor.select(null));
  };
  await check('Auswählen leer', 'select', [-40, 30], [-20, 45]);
  await check('Auswählen Straße', 'select', [-50, 0], [-50, 20], async () => {
    await app.click(-50, 0);
    await app.settled();
  });
  await check('Abschnitt', 'section', [-60, 0], [-25, 0]);
  await check('Abschnitt neben Straße', 'section', [-40, 40], [-20, 55]);
  await check('Kreisel', 'roundabout', xy(nodeAt0.pos), [18, 0]);
  expect(outcome['Auswählen leer'], 'leere Karte: Box-Zoom von MapLibre').toBe('box-zoom');
  app.record('shiftZug', outcome);
  await healthy(app, expect);
});

// ================================================================ Mausrad

/**
 * Mausrad an der aktuellen Mausposition, Ruhe abwarten. MapLibre unterscheidet Rad und Touchpad
 * nach dem Abstand zum letzten Radereignis: mehr als 400 ms Pause macht es eindeutig zum Rad.
 */
const WHEEL_GAP = 450;
async function wheel(app, dy) {
  await new Promise((r) => setTimeout(r, WHEEL_GAP));
  const z0 = (await camera(app)).zoom;
  await app.page.mouse.wheel(0, dy);
  await expect.poll(async () => Math.abs((await camera(app)).zoom - z0) > 0.01, { message: `Mausrad ${dy} zoomt` });
  await app.settled();
}
/** feste Ansicht nach dem Mausrad (dessen Endmitte schwankt in den letzten Stellen) */
const settle = (app, x, y, zoom) => jump(app, x, y, zoom);
const geoUnderMouse = (app, p) => app.ev((p) => window.__streetlab.map.unproject([p.x - document.getElementById('map').getBoundingClientRect().left, p.y - document.getElementById('map').getBoundingClientRect().top]).toArray(), p);

test('Mausrad mitten im Zeichnen: Entwurf bleibt an der Welt, Vorschau und Beschriftung folgen', async ({ page, app, expect }) => {
  await app.tool('draw');
  await app.click(-40, 30);
  await app.click(0, 30);
  const p = await app.px(20, 45);
  await page.mouse.move(p.x, p.y, { steps: 4 });
  await app.settled();
  const s0 = await editorState(app);
  const l0 = await snapLabel(app);
  expect(!!l0, 'Beschriftung am Cursor').toBe(true);
  const surf0 = (await sourceFeatures(app, 'draft-surfaces')).length;
  expect(surf0, 'Vorschau mit Querschnitt').toBeGreaterThan(0);
  const z0 = (await camera(app)).zoom;
  for (const dy of [-240, 160]) {
    await wheel(app, dy);
    const z = (await camera(app)).zoom;
    expect(Math.abs(z - z0) > 0.05 || dy > 0, `Mausrad ${dy}: Zoom ändert sich`).toBe(true);
    const s = await editorState(app);
    expect(s.draft, `Mausrad ${dy}: Entwurfspunkte an der Welt`).toEqual(s0.draft);
    const g = xy(await geoUnderMouse(app, p));
    expect(near(g, xy(s.hover), TOL), `Mausrad ${dy}: Vorschaupunkt bleibt unter dem Cursor ${fmt(g)} ≈ ${fmt(xy(s.hover))}`).toBe(true);
    const l = await snapLabel(app);
    expect(l, `Mausrad ${dy}: Beschriftung bleibt am Cursor`).toEqual(l0);
    const pts = (await sourceFeatures(app, 'draft')).filter((f) => f.geometry.type === 'Point').map((f) => f.geometry.coordinates);
    expect(pts.slice(0, 2), `Mausrad ${dy}: Entwurfspunkte in der Karte`).toEqual(s0.draft);
    expect((await sourceFeatures(app, 'draft-surfaces')).length, `Mausrad ${dy}: Vorschau bleibt`).toBeGreaterThan(0);
  }
  // anderer Maßstab, Maus weiter: Vorschau und Länge folgen
  await settle(app, 0, 30, 18.3);
  await app.move(30, 45, 4);
  await app.settled();
  const s1 = await editorState(app);
  const l1 = await snapLabel(app);
  const anchor = xy(s1.draft.at(-1));
  const d = Math.hypot(xy(s1.hover)[0] - anchor[0], xy(s1.hover)[1] - anchor[1]);
  expect(l1.text.startsWith(`${d.toFixed(d < 10 ? 1 : 0).replace('.', ',')} m`), `Länge folgt: ${l1.text} ≈ ${d.toFixed(1)} m`).toBe(true);
  await app.click(30, 45);
  await press(app, 'Enter');
  const rs = await app.corridors();
  expect(rs.length, 'eine Straße').toBe(1);
  const pts = rs[0].points;
  expect(near(pts[0], [-40, 30], TOL) && near(pts.at(-1), xy(s1.hover), 0.05), `Straße ${JSON.stringify(pts.map(fmt))}`).toBe(true);
  await healthy(app, expect);
});

test('Mausrad in der Kurve: Bogen bleibt an der Welt, Beschriftung gleich, Klick legt denselben Bogen an', async ({ page, app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.key('Escape');
  await app.tool('curve');
  await app.click(0, 0);
  await app.move(30, 20, 6);
  await app.settled();
  const s0 = await editorState(app);
  const l0 = await snapLabel(app);
  expect(!!s0.arc && s0.arc.pts.length > 3, 'Bogen in der Vorschau').toBe(true);
  expect(l0?.text ?? '', 'Beschriftung Länge · Radius').toMatch(/^\d+ m · r \d+ m/);
  for (const dy of [-240, 160]) {
    await wheel(app, dy);
    const s = await editorState(app);
    expect(s.arc, `Mausrad ${dy}: Bogen unverändert an der Welt`).toEqual(s0.arc);
    expect(await snapLabel(app), `Mausrad ${dy}: Beschriftung bleibt`).toEqual(l0);
    const line = (await sourceFeatures(app, 'draft')).find((f) => f.geometry.type === 'LineString' && !f.properties?.guide);
    expect(line?.geometry.coordinates, `Mausrad ${dy}: Bogen in der Karte`).toEqual(s0.arc.pts);
  }
  // anderer Maßstab, zur selben Weltstelle: Bogen dorthin, Länge in der Beschriftung passt
  await settle(app, 10, 10, 18.3);
  const end = xy(s0.hover);
  await app.move(end[0] + 3, end[1], 4);
  await app.move(...end, 4);
  await app.settled();
  const s1 = await editorState(app);
  expect(near(xy(s1.arc.pts.at(-1)), end, TOL), 'Bogen endet an derselben Stelle').toBe(true);
  const arcLen = s1.arc.pts.reduce((s, p, i, a) => (i ? s + Math.hypot(xy(p)[0] - xy(a[i - 1])[0], xy(p)[1] - xy(a[i - 1])[1]) : 0), 0);
  const shown = +/^(\d+) m/.exec(s1.arc.label)[1];
  expect(Math.abs(shown - arcLen), `Beschriftung ${s1.arc.label} ≈ ${arcLen.toFixed(1)} m`).toBeLessThan(1);
  expect((await snapLabel(app))?.text, 'Beschriftung am Cursor folgt').toBe(s1.arc.label);
  await app.click(...end);
  await app.settled();
  await press(app, 'Escape');
  const rs = await app.corridors();
  const c = rs.find((r) => r.points.length > 2);
  expect(!!c, `Bogen angelegt ${JSON.stringify(rs.map((r) => r.points.length))}`).toBe(true);
  expect(near(c.points[0], [0, 0], TOL), 'Bogen beginnt am Straßenende').toBe(true);
  expect(near(c.points.at(-1), end, TOL), `Bogenende ${fmt(c.points.at(-1))} ≈ ${fmt(end)}`).toBe(true);
  await healthy(app, expect);
});

test('Mausrad beim Messen: Messpunkte und Beschriftungen bleiben an der Welt, Summe folgt', async ({ page, app, expect }) => {
  await app.tool('measure');
  await app.click(0, -40);
  await app.click(50, -40);
  await app.move(50, 0, 6);
  await app.settled();
  const read = () =>
    app.ev(() => ({
      pts: window.__streetlab.measure.pts.map((p) => [...p]),
      len: document.querySelector('[data-measure=length]').textContent,
      value: +document.querySelector('[data-measure=length]').dataset.value,
      labels: window.__streetlab.map.getSource('measure').serialize().data.features.filter((f) => f.properties.part === 'label').map((f) => [f.properties.text, f.geometry.coordinates]),
    }));
  const r0 = await read();
  expect(r0.value, `Live-Summe ${r0.len}`).toBeCloseTo(90, 0.4);
  expect(r0.len, 'Format unter 100 m').toMatch(/^\d+,\d m$/);
  for (const dy of [-240, 160]) {
    await wheel(app, dy);
    expect(await read(), `Mausrad ${dy}: Messung unverändert`).toEqual(r0);
  }
  await settle(app, 25, -20, 18.3);
  await app.move(50, 10, 4);
  await app.settled();
  const r1 = await read();
  expect(r1.value, `Summe folgt der Maus (${r1.len})`).toBeCloseTo(100, 0.4);
  await app.click(50, 10);
  await press(app, 'Enter');
  const r = await app.ev(() => window.__streetlab.measure.result);
  expect(r.points, 'Messung 3 Punkte').toBe(3);
  expect(r.length, 'Messung 100 m').toBeCloseTo(100, TOL);
  expect((await read()).pts.slice(0, 2), 'erste Punkte unverändert').toEqual(r0.pts);
  expect(await app.counts(), 'kein Eingriff ins Projekt').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  await healthy(app, expect);
});

test('Mausrad beim Lasso: schon gezogene Lassopunkte bleiben an ihren Geo-Positionen', async ({ page, app, expect }) => {
  await app.tool('import');
  const ring = async () => {
    const d = await app.ev(() => window.__streetlab.map.getSource('import-box').serialize().data);
    const g = d.features?.[0]?.geometry;
    const pts = g?.type === 'Polygon' ? g.coordinates[0] : g?.coordinates ?? [];
    return pts.map(xy);
  };
  const a = await app.px(-30, -30);
  await page.mouse.move(a.x, a.y, { steps: 3 });
  await page.mouse.down();
  for (const [x, y] of [[30, -30], [30, 30]]) await app.move(x, y, 8);
  const r0 = await ring();
  expect(r0.length, 'Lasso gezogen').toBeGreaterThan(5);
  expect(near(r0[0], [-30, -30], 0.6), `Lasso-Anfang ${fmt(r0[0])}`).toBe(true);
  await new Promise((r) => setTimeout(r, WHEEL_GAP));
  await page.mouse.wheel(0, -240);
  await expect.poll(async () => Math.abs((await camera(app)).zoom - 17.6) > 0.05, { message: 'Mausrad zoomt' });
  await app.move(-30, 30, 8);
  const r1 = await ring();
  const moved = r0.map((p, i) => Math.hypot(p[0] - r1[i][0], p[1] - r1[i][1]));
  const worst = Math.max(...moved);
  await page.mouse.up();
  await app.settled();
  await press(app, 'Escape');
  await settle(app, 0, 0, 17.6);
  expect(app.net.overpass, 'keine Abfrage').toEqual([]);
  expect(+worst.toFixed(1), `Lassopunkte nach Mausrad verschoben um bis zu ${worst.toFixed(1)} m (Anfang ${fmt(r0[0])} → ${fmt(r1[0])})`).toBeLessThan(0.6);
});

// ================================================================ Doppelklick

test('Doppelklick in Auswählen auf eine Straße: zoomt und wählt, kein Rückgängig-Schritt', { project: ONE() }, async ({ page, app, expect }) => {
  const doc0 = await docNoView(app);
  const p = await app.px(-20, 3);
  await page.mouse.move(p.x, p.y, { steps: 3 });
  await page.mouse.dblclick(p.x, p.y);
  await app.settled();
  const cam = await camera(app);
  expect(cam.zoom, 'Zoom +1').toBeCloseTo(18.6, 1e-6);
  expect(near(xy(await geoUnderMouse(app, p)), [-20, 3], TOL), 'Zoom um die Klickstelle').toBe(true);
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Straße gewählt').toBe('h');
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  expect(await docNoView(app), 'Netz unverändert').toEqual(doc0);
  expect((await savedView(app)).zoom, 'Ansicht gespeichert').toBeCloseTo(18.6, 1e-6);
  expect(await app.saveState()).toBe('saved');
  await healthy(app, expect);
});

test('Doppelklick nach Werkzeugwechsel über die Palette: in Zeichnen, Kurve und Messen kein Zoom, in Auswählen schon', { project: ONE(), timeout: 120000 }, async ({ page, app, expect }) => {
  const dbl = async (x, y) => {
    const p = await app.px(x, y);
    await page.mouse.move(p.x, p.y, { steps: 3 });
    await page.mouse.dblclick(p.x, p.y);
    await app.settled();
  };
  const seq = [
    ['Messen', 'tool-measure', 'measure'],
    ['Straße zeichnen', 'tool-draw', 'draw'],
    ['Kurve', 'tool-curve', 'curve'],
    ['Messen', 'tool-measure', 'measure'],
    ['Kurve', 'tool-curve', 'curve'],
    ['Straße zeichnen', 'tool-draw', 'draw'],
  ];
  const doc0 = await docNoView(app);
  const rows = [];
  for (const [text, id, mode] of seq) {
    await palette(app, text, id);
    expect(await app.mode(), `Palette → ${mode}`).toBe(mode);
    expect(await app.ev(() => window.__streetlab.map.doubleClickZoom.isEnabled()), `${mode}: Doppelklick-Zoom aus`).toBe(false);
    const z0 = (await camera(app)).zoom;
    await dbl(-20, 40);
    expect((await camera(app)).zoom, `${mode}: kein Zoom`).toBeCloseTo(z0, 1e-9);
    rows.push([mode, await app.mode()]);
    if ((await app.mode()) !== 'select') await setMode(app, 'select');
    // zurück ins Werkzeug für den direkten Wechsel
    await palette(app, text, id);
  }
  await palette(app, 'Auswählen', 'tool-select');
  expect(await app.ev(() => window.__streetlab.map.doubleClickZoom.isEnabled()), 'Auswählen: Doppelklick-Zoom an').toBe(true);
  const z0 = (await camera(app)).zoom;
  await dbl(-20, 3);
  expect((await camera(app)).zoom, 'Auswählen: Doppelklick zoomt').toBeCloseTo(z0 + 1, 1e-6);
  expect(await docNoView(app), 'Netz unverändert').toEqual(doc0);
  app.record('dblclick', rows);
  await healthy(app, expect);
});

// ================================================================ Fenstergröße

test('Fenstergröße zur Laufzeit 1400×900 → 1024×700 → 1920×1080: keine Speicherung, kein Rückgängig, Dock und Hinweis frei, Export-Info folgt', { project: ONE() }, async ({ page, app, expect }) => {
  await fold(app, 'export');
  await app.tool('draw');
  await app.settled();
  const r0 = await rev(app);
  const v0 = await savedView(app);
  const c0 = await camera(app);
  const rows = [];
  for (const [w, hgt] of [[1400, 900], [1024, 700], [1920, 1080], [1400, 900]]) {
    await page.setViewportSize({ width: w, height: hgt });
    await expect.poll(async () => (await boxOf(page, '#stage')).h === hgt, { message: `Fenster ${w}×${hgt}` });
    await app.settled();
    await app.settled();
    expect(await rev(app), `${w}×${hgt}: Ansicht nicht gespeichert`).toBe(r0);
    expect(await savedView(app), `${w}×${hgt}: gespeicherte Ansicht unverändert`).toEqual(v0);
    expect(await undoDepth(app), `${w}×${hgt}: kein Rückgängig-Schritt`).toBe(0);
    const cam = await camera(app);
    expect(near(cam.center, c0.center, 1e-9) && Math.abs(cam.zoom - c0.zoom) < 1e-9, `${w}×${hgt}: Mitte und Zoom bleiben`).toBe(true);
    const dock = await boxOf(page, '.tooldock');
    await expect.poll(async () => (await page.$eval('.mode-hint', (el) => getComputedStyle(el).opacity)) === '1', { message: 'Hinweis sichtbar' });
    const hint = await boxOf(page, '.mode-hint');
    const top = await boxOf(page, '.topbar');
    const nav = await boxOf(page, NAV);
    expect(overlap(dock, hint), `${w}×${hgt}: Dock überlappt Hinweis ${JSON.stringify([dock, hint])}`).toBe(false);
    for (const [n, b] of Object.entries({ dock, hint, top, nav })) expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= w + 0.5 && b.y + b.h <= hgt + 0.5, `${w}×${hgt}: ${n} im Fenster ${JSON.stringify(b)}`).toBe(true);
    expect(overlap(nav, top), `${w}×${hgt}: Zoom-Knöpfe überlappen Kopfzeile`).toBe(false);
    const info = parseInfo(await exportInfo(app));
    const exp = await expectedInfo(app, 2);
    expect([info?.w, info?.h, info?.cm], `${w}×${hgt}: Export-Info folgt`).toEqual([exp.w, exp.h, exp.cm]);
    rows.push([w, hgt, info.w, info.h]);
  }
  expect(rows[1][2], 'schmaleres Fenster: kleineres Bild').toBeLessThan(rows[0][2]);
  expect(rows[2][2], 'breiteres Fenster: größeres Bild').toBeGreaterThan(rows[0][2]);
  expect(rows[3].slice(2), 'zurück: gleiche Bildgröße').toEqual(rows[0].slice(2));
  // nächste echte Bewegung wird wieder gespeichert
  await page.click('.maplibregl-ctrl-zoom-in');
  await app.settled();
  expect((await savedView(app)).zoom, 'Zoom danach gespeichert').toBeCloseTo(c0.zoom + 1, 1e-6);
  expect(await undoDepth(app)).toBe(0);
  app.record('fenster', rows);
  await healthy(app, expect);
});

// ================================================================ Pixeldichte 2

test('Gerät mit deviceScaleFactor 2: Fang 10 px beim Messen und 12 px am Entwurf (je ±2 px geprüft), Klicktreffer, Griffe, PNG-Maße = Info', { project: ONE(), timeout: 150000 }, async ({ page, app, expect }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 2, mobile: false });
  await app.reload();
  const dpr = await app.ev(() => ({ dpr: window.devicePixelRatio, cw: window.__streetlab.map.getCanvas().width, w: window.__streetlab.map.getCanvas().clientWidth }));
  expect(dpr.dpr, 'Pixeldichte 2').toBe(2);
  expect(dpr.cw, 'Zeichenfläche doppelt so breit').toBe(dpr.w * 2);
  // Klicktreffer: Straße wählen
  await app.click(-25, 3);
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Klick wählt die Straße').toBe('h');
  // Breiten-Griff folgt der Maus
  const wd = await dragOuterHandle(app, expect, 1, 'DPR 2');
  expect(wd.widths.at(-1), 'äußerer Streifen breiter').toBeGreaterThan(wd.before.at(-1) + 0.5);
  // Endpunkt ziehen
  await app.drag([60, 0], [60, 20]);
  const [r] = await app.corridors();
  expect(near(r.points.at(-1), [60, 20], TOL), `Ende verschoben ${fmt(r.points.at(-1))}`).toBe(true);
  await app.key('Escape');
  // Messen: Fang 10 px am Knoten
  await app.tool('measure');
  const node = r.points[0];
  const np = await app.px(...node);
  for (const [off, snapped] of [[8, true], [12, false]]) {
    await page.mouse.move(np.x, np.y - off, { steps: 4 });
    await page.mouse.down();
    await page.mouse.up();
    await app.settled();
    const last = xy(await app.ev(() => [...window.__streetlab.measure.pts.at(-1)]));
    expect(near(last, node, 1e-3), `Messen: ${off} px neben dem Knoten ${snapped ? 'gefangen' : 'frei'} (${fmt(last)})`).toBe(snapped);
  }
  await setMode(app, 'select');
  // Zeichnen: Fang 12 px am eigenen Entwurfspunkt
  await jump(app, 0, 60);
  await app.tool('draw');
  await app.click(-30, 60);
  await app.click(10, 60);
  const ap = await app.px(-30, 60);
  const first = (await editorState(app)).draft[0];
  for (const [off, snapped] of [[10, true], [14, false]]) {
    await page.mouse.move(ap.x, ap.y + off, { steps: 4 });
    await app.settled();
    const h = (await editorState(app)).hover;
    expect(near(xy(h), xy(first), 1e-6), `Zeichnen: ${off} px neben dem Entwurfspunkt ${snapped ? 'gefangen' : 'frei'}`).toBe(snapped);
  }
  await press(app, 'Escape');
  // PNG: Bildmaße = Info
  await fold(app, 'export');
  await page.click('#panel [data-action=export-scale] button[data-value="1"]');
  await app.settled();
  const info = parseInfo(await exportInfo(app));
  const exp = await expectedInfo(app, 1);
  expect([info?.w, info?.h], 'Info in CSS-Pixeln × Faktor').toEqual([exp.w, exp.h]);
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), page.click('#panel [data-action=export-png]')]);
  const size = pngSize(readFileSync(await dl.path()));
  expect([size.w, size.h], 'PNG-Bildmaße = Info').toEqual([info.w, info.h]);
  await expect.poll(async () => !(await page.locator('#panel [data-action=export-png]').isDisabled()), { message: 'Export fertig', timeout: 30000 });
  app.record('dpr2', { info: [info.w, info.h], png: [size.w, size.h], width: wd.widths.at(-1) });
  await healthy(app, expect);
});
