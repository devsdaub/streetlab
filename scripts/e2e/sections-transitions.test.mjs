// Bedientests: Abschnitte, Abschnitt ziehen, Bauwerke, Verziehungen, Abbiegespuren.
import { ll, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- Szenen

let sid = 0;
const S = (type, width, dir = 1) => ({ id: `st${sid++}`, type, width, dir, lineRight: 'auto' });
/** 6 Streifen, 15 m */
const wohn = () => [S('sidewalk', 2.5), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('parking', 2), S('sidewalk', 2.5)];
/** 7 Streifen, 20,5 m (wie Vorlage 3) */
const allee = () => [S('sidewalk', 3), S('green', 2.5), S('drive', 3.25, -1), S('median', 3), S('drive', 3.25, 1), S('green', 2.5), S('sidewalk', 3)];
const einbahn = () => [S('sidewalk', 2.5), S('parking', 2), S('drive', 3.5, 1), S('bike', 1.5, -1), S('sidewalk', 2.5)];
const radweg = () => [S('bike', 1.6, -1), S('bike', 1.6, 1)];
const road = (id, pts, profile, extra = {}) => ({ id, name: id, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: true, ...extra });
const scene = (roads, [cx, cy] = [0, 0], zoom = 17.6) => ({ version: 1, name: 'Abschnitte', view: { center: ll(cx, cy), zoom }, roads });
/** Projekt mit großzügigem Zeitlimit */
const opt = (project) => ({ project, timeout: 150000 });

/** Vorlage „Allee mit Mittelinsel“ */
const ALLEE = 3;
const ALLEE_NAME = 'Allee mit Mittelinsel';
const ALLEE_TYPES = ['sidewalk', 'green', 'drive', 'median', 'drive', 'green', 'sidewalk'];
const WOHN_TYPES = ['sidewalk', 'parking', 'drive', 'drive', 'parking', 'sidewalk'];

/** gerade Straße, 150 m: Lage s = x + 75 */
const straight = () => scene([road('A', [[-75, 0], [75, 0]], wohn())]);
/** gleiche Straße, Verziehung in Kartenmitte */
const straightNear = () => scene([road('A', [[-75, 0], [75, 0]], wohn())], [-55, 0], 19);
/** Kreuzung mit vier Armen, S wählbar lang */
const cross4 = (sLen = 80) =>
  scene([road('W', [[-100, 0], [0, 0]], wohn()), road('E', [[0, 0], [100, 0]], wohn()), road('N', [[0, 0], [0, 80]], wohn()), road('S', [[0, -sLen], [0, 0]], wohn())]);
/** Bogen R = 60 m um (0, 60), 210°…330° */
const arcPt = (deg) => [60 * Math.cos((deg * Math.PI) / 180), 60 + 60 * Math.sin((deg * Math.PI) / 180)];

/** geglättete Mittellinie (Catmull-Rom), dicht abgetastet */
function smoothLine(pts) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const lerp = (a, b, ta, tb, t) => [a[0] * ((tb - t) / (tb - ta)) + b[0] * ((t - ta) / (tb - ta)), a[1] * ((tb - t) / (tb - ta)) + b[1] * ((t - ta) / (tb - ta))];
  const ext = [[2 * pts[0][0] - pts[1][0], 2 * pts[0][1] - pts[1][1]], ...pts, [2 * pts.at(-1)[0] - pts.at(-2)[0], 2 * pts.at(-1)[1] - pts.at(-2)[1]]];
  const out = [pts[0]];
  for (let i = 1; i < ext.length - 2; i++) {
    const [p0, p1, p2, p3] = [ext[i - 1], ext[i], ext[i + 1], ext[i + 2]];
    const t1 = Math.sqrt(d(p0, p1)), t2 = t1 + Math.sqrt(d(p1, p2)), t3 = t2 + Math.sqrt(d(p2, p3));
    for (let k = 1; k <= 200; k++) {
      const t = t1 + ((t2 - t1) * k) / 200;
      const a1 = lerp(p0, p1, 0, t1, t), a2 = lerp(p1, p2, t1, t2, t), a3 = lerp(p2, p3, t2, t3, t);
      out.push(lerp(lerp(a1, a2, 0, t2, t), lerp(a2, a3, t1, t3, t), t1, t2, t));
    }
  }
  const cum = [0];
  for (let i = 1; i < out.length; i++) cum.push(cum[i - 1] + d(out[i - 1], out[i]));
  /** Punkt bei Bogenlänge s */
  const at = (s) => {
    const i = Math.max(1, cum.findIndex((c) => c >= s));
    const u = (s - cum[i - 1]) / (cum[i] - cum[i - 1]);
    return [out[i - 1][0] + (out[i][0] - out[i - 1][0]) * u, out[i - 1][1] + (out[i][1] - out[i - 1][1]) * u];
  };
  /** Bogenlänge der nächsten Stelle zu q und Abstand */
  const locate = (q) => {
    let best = { s: 0, d: Infinity };
    out.forEach((p, i) => d(p, q) < best.d && (best = { s: cum[i], d: d(p, q) }));
    return best;
  };
  return { length: cum.at(-1), at, locate };
}

/** Werte mit sortierten Schlüsseln */
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);

// ---------------------------------------------------------------- Hilfen

const near = (a, b, tol) => Math.abs(a - b) <= tol;
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);

/** Querschnitte eines Straßenzugs, Lage in m */
const crossOf = (app, cid) =>
  app.ev((cid) => {
    const s = window.__streetlab;
    const net = s.store.project.net;
    const c = net.corridors[cid];
    if (!c) return null;
    const L = s.net.corridorLength(net, c);
    return c.cross.map((e) => ({
      s: e.at * L,
      types: e.profile.map((x) => x.type),
      ids: e.profile.map((x) => x.id),
      strips: e.profile.map((x) => ({ id: x.id, type: x.type, dir: x.dir, width: x.width, turn: x.turn ?? null })),
      transition: e.transition ?? null,
      links: e.links ?? null,
    }));
  }, cid);

const structuresOf = (app, cid) =>
  app.ev((cid) => {
    const s = window.__streetlab;
    const net = s.store.project.net;
    const c = net.corridors[cid];
    const L = s.net.corridorLength(net, c);
    return (c.structures ?? []).map((x) => ({ kind: x.kind, layer: x.layer, from: x.from, to: x.to, s0: x.from * L, s1: x.to * L }));
  }, cid);

const netJson = async (app) => JSON.stringify(canon(await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)))));
const ui = (app) =>
  app.ev(() => {
    const s = window.__streetlab;
    return { undo: s.store.undoStack.length, mode: s.editor.mode, sel: s.editor.selectedId, sec: s.editor.selectedSection, pan: s.map.dragPan.isEnabled(), edit: s.editor.transitionEdit, lane: s.editor.selectedLane };
  });
const stripLinks = (app) => app.ev(() => ({ ...(window.__streetlab.store.project.stripLinks ?? {}) }));

/** alle Verziehungen aus dem letzten Rendern */
const transitions = (app) =>
  app.ev(() => {
    const s = window.__streetlab;
    const net = s.store.project.net;
    const keys = [...Object.keys(net.nodes), ...Object.values(net.corridors).flatMap((c) => c.cross.slice(1).map((_, i) => `ev:${c.id}:${i + 1}`))];
    return keys
      .map((k) => s.editor.getTransition(k))
      .filter(Boolean)
      .map((t) => ({ key: t.key, A: t.A.length, B: t.B.length, length: t.length, auto: t.auto, pairs: t.pairs, ends: t.ends }));
  });

/** sichtbare Beschriftung des Abschnitt-Werkzeugs */
const brushLabel = (page) =>
  page.evaluate(() => [...document.querySelectorAll('.snap-label')].find((l) => l.style.display === 'block' && /weiter ziehen/.test(l.textContent))?.textContent ?? null);

/** gerenderte Vorschau-Fläche (Ausdehnung in m) oder null */
const brushPreview = async (app) => {
  const coords = await app.ev(() =>
    window.__streetlab.map.queryRenderedFeatures({ layers: ['draft-brush-fill'] }).flatMap((f) => (f.geometry.type === 'Polygon' ? f.geometry.coordinates.flat() : f.geometry.coordinates.flat(2))),
  );
  if (!coords.length) return null;
  const m = coords.map(xy);
  return { x0: Math.min(...m.map((p) => p[0])), x1: Math.max(...m.map((p) => p[0])), y0: Math.min(...m.map((p) => p[1])), y1: Math.max(...m.map((p) => p[1])) };
};

/** Abschnitt ziehen, Beschriftung und Vorschau lesen */
async function brushDrag(app, expect, from, to, { steps = 12, preview = false, before } = {}) {
  const { page } = app;
  const p = await app.px(...from);
  const q = await app.px(...to);
  await page.mouse.move(p.x, p.y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(q.x, q.y, { steps });
  const info = { label: await brushLabel(page), preview: null };
  if (preview) info.preview = await expect.poll(() => brushPreview(app), { message: 'Vorschau-Fläche' });
  if (before) await before(info);
  await page.mouse.up();
  await app.settled();
  return info;
}

/** Vorlage im Hinweis des Werkzeugs wählen */
async function choosePreset(app, i) {
  await app.page.click('[data-action="draw-preset"]');
  await app.page.click('#dock .picker-tabs button:has-text("Alle")');
  await app.page.click(`#dock .preset[data-preset="${i}"]`);
  await app.settled();
}

/** Ziel des Abschnitt-Werkzeugs wählen */
async function chooseTarget(app, v) {
  await app.page.selectOption('select[data-action="brush-target"]', v);
  await app.page.evaluate(() => document.activeElement?.blur());
  await app.settled();
}

/** Karte setzen, ohne Karte zurückzugeben */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}

const toasts = (page) => page.locator('#toasts .toast-text').allTextContents();
/** erschienene Hinweise mitschreiben */
const watchToasts = (page) =>
  page.evaluate(() => {
    window.__toastLog = [];
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) if (n.classList?.contains('toast')) window.__toastLog.push(n.querySelector('.toast-text')?.textContent ?? '');
    }).observe(document.body, { childList: true, subtree: true });
  });
const toastLog = (page) => page.evaluate(() => [...window.__toastLog]);

/** Netz, Darstellungsregeln, keine Fehler */
async function healthy(app, expect, note = '') {
  expect(await app.checkNet(), `${note}Netz-Invarianten`).toEqual([]);
  const r = await app.checkRender();
  expect(r.errs ?? r, `${note}Darstellungsregeln`).toEqual([]);
  expect(app.errors, `${note}Fehler`).toEqual([]);
}

/** Spurenden in der Karte (Seitenpixel, Meter) */
const laneEnds = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    const r = document.getElementById('map').getBoundingClientRect();
    return m.queryRenderedFeatures({ layers: ['lane-ends'] }).map((f) => {
      const p = m.project(f.geometry.coordinates);
      return { id: f.properties.id, kind: f.properties.kind, selected: f.properties.selected, x: p.x + r.left, y: p.y + r.top, c: f.geometry.coordinates };
    });
  });

/** Kartenfenster der Verziehung per Klick öffnen */
async function openTransition(app, expect, x, y) {
  await app.click(x, y);
  await app.settled();
  await expect.poll(async () => (await app.page.locator('#dock .me-head .kicker').textContent().catch(() => null)) === 'Verziehung', { message: 'Kartenfenster Verziehung' });
}

const dockHead = async (page) => [await page.locator('#dock .me-head .kicker').textContent(), await page.locator('#dock .me-head > span:not(.kicker)').textContent()];
const autoButton = (page) => page.locator('#dock .me button:has-text("Länge automatisch")');

/** Abschnitt Allee 20…70 m auf A */
async function brushAllee(app, expect) {
  await app.tool('section');
  await choosePreset(app, ALLEE);
  await brushDrag(app, expect, [-55, 0.5], [-5, 0.5]);
}

/** Klick auf den Knoten öffnet ihn im Inspektor */
async function selectNode(app, expect, x, y) {
  await app.tool('select');
  await app.click(x, y);
  await app.settled();
  await expect.poll(async () => (await app.ev(() => window.__streetlab.editor.selectedNode)) !== null, { message: 'Knoten gewählt' });
  await expect.poll(async () => (await app.page.locator('#panel .arm').count()) > 0, { message: 'Zufahrten im Inspektor' });
}

const turnButton = (page, arm, turn) => page.locator(`#panel .arm[data-arm="${arm}"] [data-action="turn-${turn}"]`);

// ---------------------------------------------------------------- Abschnitte im Inspektor

test(
  'Abschnitte: Segment „2“ wählt Abschnitt 2 mit Profil und Breiten-Griffen in seiner Mitte',
  { timeout: 150000, project: scene([road('A', [[-75, 0], [-25, 0], [25, 0], [75, 0]], wohn(), { sections: [{ index: 1, profile: allee() }, { index: 2, profile: wohn() }] })]) },
  async ({ page, app, expect }) => {
    await app.click(-50, -1.5);
    await app.settled();
    expect(await ui(app).then((u) => [u.sel, u.sec]), 'Straße A, Abschnitt 1 gewählt').toEqual(['A', 0]);
    const seg = page.locator('#panel [data-action="sections"] button');
    expect(await seg.allTextContents(), 'Segmente').toEqual(['1', '2', '3']);
    expect(await page.locator('#panel [data-action="sections"] button.on').textContent()).toBe('1');

    const handles = async () => (await app.ev(() => window.__streetlab.map.queryRenderedFeatures({ layers: ['width-handles'] }).map((f) => f.geometry.coordinates))).map(xy);
    const expectSection = async (n, names, cx, width) => {
      await page.click(`#panel [data-action="sections"] button[data-value="${n - 1}"]`);
      await app.settled();
      expect((await ui(app)).sec, `Abschnitt ${n} im Editor`).toBe(n - 1);
      expect(await page.locator('#panel [data-action="sections"] button.on').textContent(), `Segment ${n} aktiv`).toBe(String(n));
      expect(await page.locator('#panel .strips .name').allTextContents(), `Querschnitt von Abschnitt ${n}`).toEqual(names);
      const hs = await expect.poll(async () => {
        const h = await handles();
        return h.length === names.length + 1 && h.every((p) => near(p[0], cx, 0.6)) ? h : false;
      }, { message: `Breiten-Griffe in der Mitte von Abschnitt ${n} (x = ${cx})` });
      const ys = hs.map((p) => p[1]);
      expect(Math.max(...ys) - Math.min(...ys), `Griffe überspannen die Breite von Abschnitt ${n}`).toBeCloseTo(width, 0.3);
      app.record(`griffe-${n}`, hs.map((p) => p.map((v) => +v.toFixed(1))));
    };
    const W = ['Gehweg', 'Parken', 'Fahrstreifen', 'Fahrstreifen', 'Parken', 'Gehweg'];
    await expectSection(2, ['Gehweg', 'Grünstreifen', 'Fahrstreifen', 'Mittelinsel', 'Fahrstreifen', 'Grünstreifen', 'Gehweg'], 0, 20.5);
    await expectSection(3, W, 50, 15);
    await expectSection(1, W, -50, 15);
    await healthy(app, expect);
  },
);

test('Abschnitte: Teilen und andere Vorlage ergibt eine Verziehung mit automatischer Länge', opt(straight()), async ({ page, app, expect }) => {
  await app.click(-50, -1.5);
  await app.settled();
  const before = await netJson(app);
  const undo0 = (await ui(app)).undo;
  await page.click('#panel [data-action="split"]');
  expect(await app.mode(), 'Teilen aktiv').toBe('split');
  await app.click(0, -1.5);
  await app.settled();
  let cr = await crossOf(app, 'A');
  expect(cr.length, 'eine Grenze').toBe(2);
  expect(cr[1].s, 'Grenze an der Klickstelle').toBeCloseTo(75, 0.5);
  expect(cr[1].types, 'gleicher Querschnitt nach dem Teilen').toEqual(WOHN_TYPES);
  expect(await ui(app).then((u) => [u.mode, u.sec]), 'zurück im Auswählen, Abschnitt 2 gewählt').toEqual(['select', 1]);

  await page.click('#panel [data-action="preset"]');
  await page.click('#dock .picker-tabs button:has-text("Alle")');
  await page.click(`#dock .preset[data-preset="${ALLEE}"]`);
  await app.settled();
  cr = await crossOf(app, 'A');
  expect(cr.map((e) => e.types), 'Abschnitt 2 hat die Vorlage, Abschnitt 1 nicht').toEqual([WOHN_TYPES, ALLEE_TYPES]);
  const ts = await transitions(app);
  expect(ts.map((t) => [t.key, t.A, t.B, t.auto]), 'genau eine Verziehung').toEqual([['ev:A:1', 6, 7, true]]);
  expect(ts[0].length, 'automatische Länge 20 m').toBeCloseTo(20, 0.01);
  expect((await ui(app)).undo, 'zwei Rückgängig-Schritte').toBe(undo0 + 2);
  await healthy(app, expect);

  await app.undo();
  expect((await crossOf(app, 'A')).map((e) => e.types), 'Rückgängig: Vorlage weg').toEqual([WOHN_TYPES, WOHN_TYPES]);
  await app.undo();
  expect(await netJson(app), 'Rückgängig: Grenze weg').toBe(before);
});

// ---------------------------------------------------------------- Abschnitt ziehen

test('Abschnitte: Ziehen 20→70 m setzt die Vorlage nur dazwischen, mit Beschriftung, Vorschau und Auswahl', opt(straight()), async ({ page, app, expect }) => {
  const before = await crossOf(app, 'A');
  const net0 = await netJson(app);
  await app.tool('section');
  await choosePreset(app, ALLEE);
  expect(await page.locator('[data-action="draw-preset"] .preset-button-name').textContent(), 'Vorlage im Hinweis').toBe(ALLEE_NAME);
  const undo0 = (await ui(app)).undo;
  const info = await brushDrag(app, expect, [-55, 0.5], [-5, 0.5], { preview: true });
  expect(info.label, 'Beschriftung beim Ziehen').toBe(`50 m · ${ALLEE_NAME} · weiter ziehen nimmt mehr`);
  expect(info.preview.x0, 'Vorschau beginnt bei 20 m').toBeCloseTo(-55, 0.6);
  expect(info.preview.x1, 'Vorschau endet bei 70 m').toBeCloseTo(-5, 0.6);
  expect(info.preview.y1 - info.preview.y0, 'Vorschau so breit wie der breitere Querschnitt').toBeGreaterThan(20);
  app.record('label', info.label);

  const cr = await crossOf(app, 'A');
  expect(cr.length, 'zwei Grenzen').toBe(3);
  expect(cr[1].s, 'Grenze bei 20 m').toBeCloseTo(20, 0.5);
  expect(cr[2].s, 'Grenze bei 70 m').toBeCloseTo(70, 0.5);
  expect(cr.map((e) => e.types), 'Vorlage nur dazwischen').toEqual([WOHN_TYPES, ALLEE_TYPES, WOHN_TYPES]);
  expect(cr[0].ids, 'davor unverändert (gleiche Streifen)').toEqual(before[0].ids);
  expect(cr[2].ids, 'danach unverändert (gleiche Streifen)').toEqual(before[0].ids);
  expect(cr[1].ids.some((id) => before[0].ids.includes(id)), 'neuer Abschnitt mit eigenen Streifen').toBeFalsy();
  const u = await ui(app);
  expect([u.sel, u.sec, u.mode, u.pan], 'Straße und neuer Abschnitt gewählt, Werkzeug bleibt').toEqual(['A', 1, 'section', true]);
  expect(u.undo, 'ein Rückgängig-Schritt').toBe(undo0 + 1);
  expect(await page.locator('#panel [data-action="sections"] button.on').textContent(), 'Inspektor zeigt Abschnitt 2').toBe('2');
  expect(await brushLabel(page), 'Beschriftung nach dem Loslassen weg').toBe(null);
  await expect.poll(async () => (await brushPreview(app)) === null, { message: 'Vorschau nach dem Loslassen weg' });
  expect((await transitions(app)).map((t) => [t.key, t.A, t.B, t.auto]), 'zwei automatische Verziehungen').toEqual([
    ['ev:A:1', 6, 7, true],
    ['ev:A:2', 7, 6, true],
  ]);
  await healthy(app, expect);
  await app.screenshot('abschnitt');

  await app.undo();
  expect(await netJson(app), 'ein Strg+Z nimmt den ganzen Zug zurück').toBe(net0);
});

test('Abschnitte: rückwärts gezogen (70→20 m) ergibt dasselbe', opt(straight()), async ({ app, expect }) => {
  await app.tool('section');
  await choosePreset(app, ALLEE);
  await brushDrag(app, expect, [-55, 0.5], [-5, 0.5]);
  const fwd = await crossOf(app, 'A');
  await app.undo();
  expect((await crossOf(app, 'A')).length, 'zurückgenommen').toBe(1);
  const info = await brushDrag(app, expect, [-5, -0.5], [-55, -0.5]);
  expect(info.label, 'gleiche Beschriftung').toBe(`50 m · ${ALLEE_NAME} · weiter ziehen nimmt mehr`);
  const back = await crossOf(app, 'A');
  expect(back.map((e) => e.types), 'gleiche Querschnitte').toEqual(fwd.map((e) => e.types));
  expect(back.length).toBe(3);
  for (const k of [1, 2]) expect(back[k].s, `Grenze ${k} wie vorwärts`).toBeCloseTo(fwd[k].s, 0.6);
  expect(await ui(app).then((u) => [u.sel, u.sec]), 'neuer Abschnitt gewählt').toEqual(['A', 1]);
  await healthy(app, expect);
});

test('Abschnitte: bis knapp vor das Ende gezogen reicht bis zum Ende, ohne Mini-Grenze', opt(straight()), async ({ app, expect }) => {
  await app.tool('section');
  await choosePreset(app, ALLEE);
  // Ende: 0,25 m vor dem Straßenende
  await brushDrag(app, expect, [25, 0.5], [74.75, 0.5]);
  let cr = await crossOf(app, 'A');
  expect(cr.map((e) => e.types), 'neuer Querschnitt bis zum Ende').toEqual([WOHN_TYPES, ALLEE_TYPES]);
  expect(cr[1].s, 'eine Grenze bei 100 m').toBeCloseTo(100, 0.5);
  await app.undo();
  // Anfang: 0,25 m nach dem Straßenanfang
  await brushDrag(app, expect, [-74.75, 0.5], [-25, 0.5]);
  cr = await crossOf(app, 'A');
  expect(cr.map((e) => e.types), 'neuer Querschnitt ab dem Anfang').toEqual([ALLEE_TYPES, WOHN_TYPES]);
  expect(cr[1].s, 'eine Grenze bei 50 m').toBeCloseTo(50, 0.5);
  expect(await ui(app).then((u) => [u.sel, u.sec]), 'erster Abschnitt gewählt').toEqual(['A', 0]);
  await healthy(app, expect);
});

test('Abschnitte: Zug kürzer als 3 m ändert nichts und legt keinen Rückgängig-Schritt an', opt(straight()), async ({ app, expect }) => {
  await app.tool('section');
  await choosePreset(app, ALLEE);
  const net0 = await netJson(app);
  const undo0 = (await ui(app)).undo;
  const info = await brushDrag(app, expect, [-20, 0.5], [-18, 0.5], { preview: true });
  expect(info.label, 'Beschriftung zeigt die kurze Länge').toBe(`2 m · ${ALLEE_NAME} · weiter ziehen nimmt mehr`);
  expect(await netJson(app), 'Netz unverändert').toBe(net0);
  const u = await ui(app);
  expect(u.undo, 'kein Rückgängig-Schritt').toBe(undo0);
  expect([u.mode, u.pan], 'Werkzeug bleibt, Karte wieder verschiebbar').toEqual(['section', true]);
  expect(await brushLabel(app.page), 'Beschriftung weg').toBe(null);
  await expect.poll(async () => (await brushPreview(app)) === null, { message: 'Vorschau weg' });
  // reiner Klick ebenso
  await app.click(10, 0.5);
  await app.settled();
  expect(await netJson(app), 'Klick: Netz unverändert').toBe(net0);
  expect((await ui(app)).undo, 'Klick: kein Rückgängig-Schritt').toBe(undo0);
});

test('Abschnitte: Ziehen neben jeder Straße verschiebt die Karte', opt(straight()), async ({ page, app, expect }) => {
  await app.tool('section');
  const net0 = await netJson(app);
  const undo0 = (await ui(app)).undo;
  const center = async () => xy(await app.ev(() => window.__streetlab.map.getCenter().toArray()));
  const c0 = await center();
  // 9 m neben der Mitte: außerhalb
  const p = await app.px(-20, 9);
  await page.mouse.move(p.x, p.y, { steps: 4 });
  await page.mouse.down();
  expect(await brushLabel(page), 'kein Abschnitt-Zug').toBe(null);
  await page.mouse.move(p.x + 120, p.y + 80, { steps: 20 });
  await page.mouse.up();
  await app.settled();
  const c1 = await center();
  // Pixel je Meter
  const ppm = (await app.px(1, 0)).x - (await app.px(0, 0)).x;
  // Karte folgt der Maus
  expect(c0[0] - c1[0], 'Karte nach rechts verschoben (m)').toBeGreaterThan((120 / ppm) * 0.8);
  expect(c1[1] - c0[1], 'Karte nach unten verschoben (m)').toBeGreaterThan((80 / ppm) * 0.8);
  expect(await netJson(app), 'Netz unverändert').toBe(net0);
  expect((await ui(app)).undo, 'kein Rückgängig-Schritt').toBe(undo0);
  expect(await app.mode(), 'Werkzeug bleibt').toBe('section');
  // Ansicht zurück (Endstand unabhängig vom Nachlauf der Karte)
  await jump(app, 0, 0, 17.6);
});

test(
  'Abschnitte: über das Ende hinaus auf eine andere Straße gezogen bleibt auf der ersten',
  { timeout: 150000, project: scene([road('A', [[-75, 0], [75, 0]], wohn()), road('B', [[75, 0], [75, 80]], wohn())], [10, 20]) },
  async ({ app, expect }) => {
    const b0 = await crossOf(app, 'B');
    await app.tool('section');
    await choosePreset(app, ALLEE);
    const info = await brushDrag(app, expect, [25, 0.5], [75.5, 40]);
    expect(info.label, 'Länge endet am Straßenende').toBe(`50 m · ${ALLEE_NAME} · weiter ziehen nimmt mehr`);
    const a = await crossOf(app, 'A');
    expect(a.map((e) => e.types), 'A: neuer Querschnitt bis zum Ende').toEqual([WOHN_TYPES, ALLEE_TYPES]);
    expect(a[1].s, 'A: Grenze bei 100 m').toBeCloseTo(100, 0.5);
    expect(await crossOf(app, 'B'), 'B unverändert').toEqual(b0);
    expect(await ui(app).then((u) => [u.sel, u.sec]), 'A gewählt').toEqual(['A', 1]);
    await healthy(app, expect);
  },
);

test('Abschnitte: Loslassen über Seitenleiste und Werkzeug-Dock beendet den Zug sauber', opt(straight()), async ({ page, app, expect }) => {
  await app.tool('section');
  await choosePreset(app, ALLEE);
  const undo0 = (await ui(app)).undo;
  const release = async (from, target, note) => {
    const p = await app.px(...from);
    await page.mouse.move(p.x, p.y, { steps: 4 });
    await page.mouse.down();
    await page.mouse.move(target.x, target.y, { steps: 16 });
    expect(await brushLabel(page), `${note}: Beschriftung während des Zugs`).toMatch(/ m · Allee mit Mittelinsel · weiter ziehen nimmt mehr$/);
    await page.mouse.up();
    await app.settled();
    const u = await ui(app);
    expect([u.mode, u.pan], `${note}: Werkzeug bleibt, Karte verschiebbar`).toEqual(['section', true]);
    expect(await brushLabel(page), `${note}: Beschriftung weg`).toBe(null);
    await expect.poll(async () => (await brushPreview(app)) === null, { message: `${note}: Vorschau weg` });
    // weitere Mausbewegung ohne Taste ändert nichts mehr
    const net = await netJson(app);
    const q = await app.px(-70, 0.5);
    await page.mouse.move(q.x, q.y, { steps: 6 });
    await app.settled();
    expect(await netJson(app), `${note}: kein Zug mehr nach dem Loslassen`).toBe(net);
    expect(await brushLabel(page), `${note}: keine Beschriftung beim Bewegen`).toBe(null);
  };
  const panel = await page.locator('#panel').boundingBox();
  await release([25, 0.5], { x: panel.x + panel.width / 2, y: (await app.px(0, 0)).y }, 'Seitenleiste');
  let cr = await crossOf(app, 'A');
  expect(cr.map((e) => e.types), 'Seitenleiste: Abschnitt bis zum Ende').toEqual([WOHN_TYPES, ALLEE_TYPES]);
  expect(cr[1].s).toBeCloseTo(100, 0.5);

  const dock = await page.locator('.tooldock').boundingBox();
  const dockPt = { x: dock.x + dock.width / 2, y: dock.y + dock.height / 2 };
  const dockM = xy(await app.ev(([x, y]) => window.__streetlab.map.unproject([x, y]).toArray(), [dockPt.x, dockPt.y]));
  await release([-55, 0.5], dockPt, 'Werkzeug-Dock');
  cr = await crossOf(app, 'A');
  expect(cr.map((e) => e.types), 'Dock: zweiter Abschnitt bis unter den Mauspunkt').toEqual([WOHN_TYPES, ALLEE_TYPES, WOHN_TYPES, ALLEE_TYPES]);
  expect(cr[1].s, 'Dock: Anfang bei 20 m').toBeCloseTo(20, 0.5);
  expect(cr[2].s, 'Dock: Ende auf Höhe des Mauspunkts').toBeCloseTo(dockM[0] + 75, 0.6);
  expect((await ui(app)).undo, 'je Zug ein Rückgängig-Schritt').toBe(undo0 + 2);
  expect(await app.mode(), 'kein Werkzeug über das Dock ausgelöst').toBe('section');
  await healthy(app, expect);
});

test('Abschnitte: Werkzeugwechsel mitten im Zug ändert nichts', opt(straight()), async ({ page, app, expect }) => {
  await app.tool('section');
  await choosePreset(app, ALLEE);
  const net0 = await netJson(app);
  const undo0 = (await ui(app)).undo;
  const center0 = await app.ev(() => window.__streetlab.map.getCenter().toArray());
  for (const [key, note] of [
    ['v', 'Taste V'],
    ['Escape', 'Esc'],
  ]) {
    await app.tool('section');
    const p = await app.px(-55, 0.5);
    const q = await app.px(-5, 0.5);
    await page.mouse.move(p.x, p.y, { steps: 4 });
    await page.mouse.down();
    await page.mouse.move(q.x, q.y, { steps: 10 });
    expect(await brushLabel(page), `${note}: Zug läuft`).toBe(`50 m · ${ALLEE_NAME} · weiter ziehen nimmt mehr`);
    await page.keyboard.press(key);
    await expect.poll(async () => (await app.mode()) === 'select', { message: `${note}: Auswählen aktiv` });
    expect(await brushLabel(page), `${note}: Beschriftung weg`).toBe(null);
    await expect.poll(async () => (await brushPreview(app)) === null, { message: `${note}: Vorschau weg` });
    const r = await app.px(10, 0.5);
    await page.mouse.move(r.x, r.y, { steps: 6 });
    await page.mouse.up();
    await app.settled();
    expect(await netJson(app), `${note}: Netz unverändert`).toBe(net0);
    expect((await ui(app)).undo, `${note}: kein Rückgängig-Schritt`).toBe(undo0);
    expect((await ui(app)).pan, `${note}: Karte wieder verschiebbar`).toBe(true);
    const c = await app.ev(() => window.__streetlab.map.getCenter().toArray());
    expect(dist(xy(c), xy(center0)) < 0.01, `${note}: Karte nicht verschoben (${JSON.stringify(xy(c))})`).toBeTruthy();
  }
});

// ---------------------------------------------------------------- Bauwerke per Abschnitt

test('Abschnitte: Ziel Brücke setzt ein Bauwerk statt des Querschnitts', opt(straight()), async ({ page, app, expect }) => {
  const before = await crossOf(app, 'A');
  await app.tool('section');
  expect(await page.locator('[data-action="draw-preset"]').count(), 'Vorlagen-Knopf bei Querschnitt').toBe(1);
  await chooseTarget(app, 'bridge');
  expect(await page.locator('[data-action="draw-preset"]').count(), 'Vorlagen-Knopf verschwindet').toBe(0);
  const info = await brushDrag(app, expect, [-45, 0.5], [15, 0.5]);
  expect(info.label, 'Beschriftung').toBe('60 m · Brücke · weiter ziehen nimmt mehr');
  const st = await structuresOf(app, 'A');
  expect(st.map((x) => [x.kind, x.layer]), 'eine Brücke auf Ebene 1').toEqual([['bridge', 1]]);
  expect(st[0].s0, 'Brücke ab 30 m').toBeCloseTo(30, 0.5);
  expect(st[0].s1, 'Brücke bis 90 m').toBeCloseTo(90, 0.5);
  expect(await crossOf(app, 'A'), 'Querschnitt unverändert').toEqual(before);
  expect((await toasts(page)).filter((t) => t.startsWith('Kreuzung aufgelöst')), 'keine Kreuzung aufgelöst').toEqual([]);
  expect((await ui(app)).sel, 'Straße gewählt').toBe('A');
  await healthy(app, expect);
  await chooseTarget(app, 'profile');
  expect(await page.locator('[data-action="draw-preset"]').count(), 'Vorlagen-Knopf wieder da').toBe(1);
  await app.undo();
  expect(await structuresOf(app, 'A'), 'Rückgängig: Brücke weg').toEqual([]);
});

test('Abschnitte: Ziel Tunnel und Gelände (ebenerdig) setzen und teilen Bauwerke', opt(straight()), async ({ app, expect }) => {
  await app.tool('section');
  await chooseTarget(app, 'tunnel');
  let info = await brushDrag(app, expect, [-45, 0.5], [15, 0.5]);
  expect(info.label).toBe('60 m · Tunnel · weiter ziehen nimmt mehr');
  let st = await structuresOf(app, 'A');
  expect(st.map((x) => [x.kind, x.layer]), 'Tunnel auf Ebene −1').toEqual([['tunnel', -1]]);
  expect(st[0].s0).toBeCloseTo(30, 0.5);
  expect(st[0].s1).toBeCloseTo(90, 0.5);
  await chooseTarget(app, 'ground');
  info = await brushDrag(app, expect, [-25, 0.5], [-5, 0.5]);
  expect(info.label).toBe('20 m · ebenerdig · weiter ziehen nimmt mehr');
  st = await structuresOf(app, 'A');
  expect(st.map((x) => [x.kind, x.layer]), 'Tunnel in zwei Teilen').toEqual([
    ['tunnel', -1],
    ['tunnel', -1],
  ]);
  expect([st[0].s0, st[0].s1, st[1].s0, st[1].s1].map((v) => Math.round(v)), 'ebenerdig zwischen 50 und 70 m').toEqual([30, 50, 70, 90]);
  expect((await crossOf(app, 'A')).length, 'kein Querschnittswechsel').toBe(1);
  await healthy(app, expect);
  await app.undo();
  expect((await structuresOf(app, 'A')).length, 'Rückgängig: ein Tunnel').toBe(1);
});

test('Abschnitte: Brücke bis in den Kreuzungsbereich reicht bis an den Knoten und löst die Kreuzung auf', opt(cross4()), async ({ page, app, expect }) => {
  const net0 = await netJson(app);
  expect((await app.nodes()).filter((n) => n.arms === 4).length, 'Kreuzung vorher').toBe(1);
  await app.tool('section');
  await chooseTarget(app, 'bridge');
  // Ende 3 m vor dem Knoten
  await brushDrag(app, expect, [-70, 0.5], [-3, 0.5]);
  expect((await app.nodes()).filter((n) => n.arms > 2), 'kein Kreuzungsknoten mehr').toEqual([]);
  const c = await app.counts();
  expect([c.corridors, c.nodes], 'zwei durchlaufende Straßen').toEqual([2, 4]);
  const st = await structuresOf(app, 'W');
  expect(st.map((x) => [x.kind, x.layer]), 'Brücke').toEqual([['bridge', 1]]);
  expect(st[0].s0, 'Brücke ab 30 m').toBeCloseTo(30, 0.5);
  // halbe Querstraße (7,5 m) plus 4 m
  expect(st[0].s1, 'Brücke reicht über die Querstraße').toBeCloseTo(111.5, 0.5);
  await expect.poll(async () => (await toasts(page)).includes('Kreuzung aufgelöst: die Straßen kreuzen jetzt ohne Knoten'), { message: 'Hinweis „Kreuzung aufgelöst …“' });
  await healthy(app, expect);
  await app.screenshot('bruecke');
  await app.undo();
  expect(await netJson(app), 'Rückgängig stellt Kreuzung her').toBe(net0);
});

test('Abschnitte: Brücke bis an eine Einmündung reicht bis an den Knoten, ohne Auflösung', { timeout: 150000, project: scene([road('W', [[-100, 0], [0, 0]], wohn()), road('E', [[0, 0], [100, 0]], wohn()), road('N', [[0, 0], [0, 80]], wohn())]) }, async ({ page, app, expect }) => {
  await app.tool('section');
  await chooseTarget(app, 'bridge');
  // außerhalb des Kreuzungsbereichs: endet an der Mausposition
  await brushDrag(app, expect, [-70, 0.5], [-15, 0.5]);
  let st = await structuresOf(app, 'W');
  expect(st[0].s1, 'Ende bei 85 m').toBeCloseTo(85, 0.5);
  await app.undo();
  await brushDrag(app, expect, [-70, 0.5], [-5, 0.5]);
  st = await structuresOf(app, 'W');
  expect([st[0].kind, st[0].to], 'Brücke bis an den Knoten').toEqual(['bridge', 1]);
  expect((await app.nodes()).filter((n) => n.arms === 3).length, 'Einmündung bleibt').toBe(1);
  expect((await toasts(page)).filter((t) => t.startsWith('Kreuzung aufgelöst')), 'kein Hinweis').toEqual([]);
  expect(app.errors).toEqual([]);
  expect(await app.checkNet()).toEqual([]);
});

/** Abschnitt auf dem Bogen ziehen, Grenzen messen */
async function curveBoundaries(app, expect, s0, s1) {
  await app.tool('section');
  await choosePreset(app, ALLEE);
  const line = smoothLine(CURVE_PTS);
  const [p0, p1] = [line.at(s0), line.at(s1)];
  await brushDrag(app, expect, p0, p1);
  const r = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.road('K'))));
  expect((r.sections ?? []).length, 'zwei Grenzen').toBe(2);
  const bounds = r.sections.map((s) => xy(r.points[s.index]));
  return { line, bounds, d: [dist(bounds[0], p0), dist(bounds[1], p1)] };
}
const CURVE_PTS = [210, 240, 270, 300, 330].map(arcPt);
const curveScene = () => ({ timeout: 150000, project: scene([road('K', CURVE_PTS, wohn())], [0, 20]) });

test('Abschnitte: Grenze in einer geglätteten Kurve liegt an der Mausposition (±1 m)', curveScene(), async ({ app, expect }) => {
  // Mauspunkte auf der Mittellinie, fern der Stützpunkte
  const { line, bounds, d } = await curveBoundaries(app, expect, 45, 80);
  app.record('kurve', d.map((v) => +v.toFixed(2)));
  expect(d[0], `erste Grenze ${d[0].toFixed(2)} m neben dem Mauspunkt`).toBeLessThanOrEqual(1);
  expect(d[1], `zweite Grenze ${d[1].toFixed(2)} m neben dem Mauspunkt`).toBeLessThanOrEqual(1);
  // Grenzen auf der Linie, richtige Bogenlänge
  const loc = bounds.map((b) => line.locate(b));
  for (const l of loc) expect(l.d, 'Grenze auf der geglätteten Mittellinie').toBeLessThan(0.1);
  expect(loc[0].s, 'erste Grenze bei 45 m Bogenlänge').toBeCloseTo(45, 1);
  expect(loc[1].s, 'zweite Grenze bei 80 m Bogenlänge').toBeCloseTo(80, 1);
  expect((await crossOf(app, 'K')).map((e) => e.types)).toEqual([WOHN_TYPES, ALLEE_TYPES, WOHN_TYPES]);
  await healthy(app, expect);
});

test('Abschnitte: Grenze knapp neben einem Kurven-Stützpunkt liegt ebenfalls innerhalb ±1 m', curveScene(), async ({ app, expect }) => {
  // 95 m: gut 1 m hinter Stützpunkt
  const { d } = await curveBoundaries(app, expect, 35, 95);
  app.record('kurve-stuetzpunkt', d.map((v) => +v.toFixed(2)));
  expect(d[0], `erste Grenze ${d[0].toFixed(2)} m neben dem Mauspunkt`).toBeLessThanOrEqual(1);
  expect(d[1], `zweite Grenze ${d[1].toFixed(2)} m neben dem Mauspunkt`).toBeLessThanOrEqual(1);
});

// ---------------------------------------------------------------- Kartenfenster Verziehung

test('Abschnitte: Kartenfenster Verziehung zeigt Kopf, Länge, Zuordnung je Streifen und auslaufende Streifen', opt(straightNear()), async ({ page, app, expect }) => {
  await brushAllee(app, expect);
  await app.tool('select');
  await openTransition(app, expect, -55, -1.5);
  expect(await dockHead(page), 'Kopf').toEqual(['Verziehung', '6 → 7 Streifen']);
  const slider = page.locator('#dock .slider input');
  expect(await slider.evaluate((el) => [el.min, el.max, el.step, el.value]), 'Länge 4–60 m, automatisch 16 m').toEqual(['4', '60', '1', '16']);
  expect(await autoButton(page).count(), 'kein „Länge automatisch“ bei automatischer Länge').toBe(0);

  // Zuordnung je Streifen danach
  const rows = page.locator('#dock .me-map-row');
  expect(await rows.count(), 'eine Zeile je Streifen danach').toBe(7);
  expect(await page.locator('#dock .me-map-row .me-b').allTextContents()).toEqual([
    'Gehweg · 3,00 m',
    'Grünstreifen · 2,50 m',
    'Fahrstreifen · 3,25 m',
    'Mittelinsel · 3,00 m',
    'Fahrstreifen · 3,25 m',
    'Grünstreifen · 2,50 m',
    'Gehweg · 3,00 m',
  ]);
  const opts = await page.locator('#dock .me-map-row select').evaluateAll((ss) => ss.map((s) => [...s.options].map((o) => o.text)));
  const before = ['1. Gehweg · 2,50 m', '2. Parken · 2,00 m', '3. Fahrstreifen · 3,00 m', '4. Fahrstreifen · 3,00 m', '5. Parken · 2,00 m', '6. Gehweg · 2,50 m'];
  const autos = ['Gehweg · 2,50 m', 'neu', 'Fahrstreifen · 3,00 m', 'neu', 'Fahrstreifen · 3,00 m', 'neu', 'Gehweg · 2,50 m'];
  opts.forEach((o, i) => expect(o, `Auswahl Zeile ${i + 1}`).toEqual([`Automatisch: ${autos[i]}`, 'Neu, wächst heraus', ...before]));
  expect(await page.locator('#dock .me-map-row select').evaluateAll((ss) => ss.map((s) => s.value)), 'alle automatisch').toEqual(Array(7).fill('auto'));
  const ending = () => page.locator('#dock .me-sub', { hasText: 'Läuft aus' }).textContent();
  expect(await ending(), 'auslaufende Streifen').toBe('Läuft aus: Parken · 2,00 m, Parken · 2,00 m');

  // Grünstreifen geht aus dem Parkstreifen hervor
  const [A, B] = await crossOf(app, 'A').then((c) => [c[0].ids, c[1].ids]);
  const key = 'ev:A:1';
  const undo0 = (await ui(app)).undo;
  await rows.nth(1).locator('select').selectOption(A[1]);
  await app.settled();
  let links = await stripLinks(app);
  expect([links[`${key}|${B[1]}`], links[`${key}|${A[1]}`]], 'Zuordnung in beide Richtungen').toEqual([A[1], B[1]]);
  expect(await rows.nth(1).locator('select').inputValue(), 'Auswahl zeigt die Zuordnung').toBe(A[1]);
  expect(await ending(), 'nur noch ein Parkstreifen läuft aus').toBe('Läuft aus: Parken · 2,00 m');
  await rows.nth(1).locator('select').selectOption('new');
  await app.settled();
  links = await stripLinks(app);
  expect([links[`${key}|${B[1]}`], links[`${key}|${A[1]}`]], 'neu: wächst heraus').toEqual(['', undefined]);
  await rows.nth(1).locator('select').selectOption('auto');
  await app.settled();
  expect(await stripLinks(app), 'automatisch: keine Zuordnung').toEqual({});
  expect((await ui(app)).undo, 'je Auswahl ein Rückgängig-Schritt').toBe(undo0 + 3);
  await page.evaluate(() => document.activeElement?.blur());

  // Länge per Schieber und Tastatur
  const bb = await slider.boundingBox();
  await page.mouse.click(bb.x + bb.width * 0.15, bb.y + bb.height / 2);
  await app.settled();
  const v = +(await slider.inputValue());
  expect(v > 4 && v < 16, `Schieber-Wert ${v}`).toBeTruthy();
  expect((await crossOf(app, 'A'))[1].transition, 'Länge gespeichert').toBe(v);
  await expect.poll(async () => (await transitions(app)).find((t) => t.key === key)?.length === v, { message: `Verziehung ${v} m lang` });
  await page.keyboard.press('End');
  await app.settled();
  expect((await crossOf(app, 'A'))[1].transition, 'Ende: 60 m').toBe(60);
  await page.keyboard.press('Home');
  await app.settled();
  expect((await crossOf(app, 'A'))[1].transition, 'Anfang: 4 m').toBe(4);
  let t = (await transitions(app)).find((x) => x.key === key);
  expect([t.length, t.auto], 'Verziehung 4 m, nicht automatisch').toEqual([4, false]);
  // neu öffnen: „Länge automatisch“ erscheint
  await openTransition(app, expect, -55, -1.5);
  await expect.poll(async () => (await autoButton(page).count()) === 1, { message: '„Länge automatisch“ sichtbar' });
  expect(await slider.inputValue(), 'Schieber zeigt 4 m').toBe('4');
  await autoButton(page).click();
  await app.settled();
  expect((await crossOf(app, 'A'))[1].transition, 'Länge zurückgesetzt').toBe(null);
  await expect.poll(async () => (await autoButton(page).count()) === 0, { message: '„Länge automatisch“ weg' });
  t = (await transitions(app)).find((x) => x.key === key);
  expect([Math.round(t.length), t.auto], 'wieder automatisch').toEqual([16, true]);
  await healthy(app, expect);
  await app.undo();
  expect((await crossOf(app, 'A'))[1].transition, 'Rückgängig: Länge 4 m').toBe(4);
});

test('Abschnitte: Länge per Schieber blendet „Länge automatisch“ sofort ein', opt(straightNear()), async ({ page, app, expect }) => {
  await brushAllee(app, expect);
  await app.tool('select');
  await openTransition(app, expect, -55, -1.5);
  const slider = page.locator('#dock .slider input');
  const bb = await slider.boundingBox();
  await page.mouse.click(bb.x + bb.width * 0.15, bb.y + bb.height / 2);
  await app.settled();
  const v = +(await slider.inputValue());
  expect((await crossOf(app, 'A'))[1].transition, 'Länge gespeichert').toBe(v);
  // Zurücksetzen-Knopf gehört sofort dazu
  await expect.poll(async () => (await autoButton(page).count()) === 1, { timeout: 2000, message: '„Länge automatisch“ nach dem Ändern der Länge sichtbar' });
});

test('Abschnitte: In der Karte verbinden – grün wählt, rot verbindet und löst, Esc beendet', opt(straightNear()), async ({ page, app, expect }) => {
  await brushAllee(app, expect);
  await app.tool('select');
  await openTransition(app, expect, -55, -1.5);
  const key = 'ev:A:1';
  const [A, B] = await crossOf(app, 'A').then((c) => [c[0].ids, c[1].ids]);
  const btn = page.locator('#dock [data-action="transition-edit"]');
  expect(await btn.textContent()).toBe('In der Karte verbinden');
  expect(await laneEnds(app), 'keine Punkte vor dem Verbinden').toEqual([]);
  await btn.click();
  await app.settled();
  expect(await btn.textContent(), 'Knopf wechselt').toBe('Verbinden beenden');
  expect((await ui(app)).edit, 'Verbinden aktiv').toBe(key);
  expect(await page.locator('#dock .me-sub', { hasText: 'Grünen Punkt' }).count(), 'Anleitung sichtbar').toBe(1);

  let ends = await expect.poll(async () => {
    const e = await laneEnds(app);
    return e.length === 13 ? e : false;
  }, { message: '13 Spurenden (6 davor, 7 danach)' });
  const greens = ends.filter((e) => e.kind === 'in');
  const reds = ends.filter((e) => e.kind === 'out');
  expect(greens.map((e) => e.id).sort(), 'grün = Streifen davor').toEqual([...A].sort());
  expect(reds.map((e) => e.id).sort(), 'rot = Streifen danach').toEqual([...B].sort());
  const gx = greens.map((e) => xy(e.c)[0]), rx = reds.map((e) => xy(e.c)[0]);
  expect(Math.max(...gx) < Math.min(...rx), 'grün vor rot in Zeichenrichtung').toBeTruthy();
  const zone = (await transitions(app)).find((t) => t.key === key);
  expect(Math.min(...rx) - Math.max(...gx), 'Abstand = Länge der Verziehung').toBeCloseTo(zone.length, 0.3);

  const green = greens.find((e) => e.id === A[2]);
  const red = reds.find((e) => e.id === B[2]);
  const undo0 = (await ui(app)).undo;
  const click = async (e) => {
    await page.mouse.click(e.x, e.y);
    await app.settled();
  };
  // grün wählt
  await click(green);
  expect((await ui(app)).lane, 'grüner Punkt gewählt').toBe(A[2]);
  ends = await laneEnds(app);
  expect(ends.filter((e) => e.selected).map((e) => e.id), 'Punkt hervorgehoben').toEqual([A[2]]);
  expect((await ui(app)).undo, 'Wählen ändert nichts').toBe(undo0);
  // rot verbindet
  await click(red);
  let links = await stripLinks(app);
  expect(links, 'verbunden: key|b = a und zurück').toEqual({ [`${key}|${B[2]}`]: A[2], [`${key}|${A[2]}`]: B[2] });
  expect((await transitions(app)).find((t) => t.key === key).pairs.find((p) => p.b === B[2])?.a, 'Verziehung nutzt die Zuordnung').toBe(A[2]);
  expect((await ui(app)).undo, 'ein Rückgängig-Schritt').toBe(undo0 + 1);
  // nochmals löst
  await click(red);
  expect(await stripLinks(app), 'gelöst').toEqual({});
  // rot allein: neu, nochmals: automatisch
  await click(green);
  expect((await ui(app)).lane, 'grün abgewählt').toBe(null);
  await click(red);
  expect(await stripLinks(app), 'rot allein: neu').toEqual({ [`${key}|${B[2]}`]: '' });
  expect(await page.locator('#dock .me-map-row').nth(2).locator('select').inputValue(), 'Kartenfenster zeigt „neu“').toBe('new');
  await click(red);
  expect(await stripLinks(app), 'rot allein nochmals: automatisch').toEqual({});
  expect((await ui(app)).edit, 'Verbinden bleibt aktiv').toBe(key);

  // Knopf beendet
  await btn.click();
  await app.settled();
  expect(await btn.textContent()).toBe('In der Karte verbinden');
  await expect.poll(async () => (await laneEnds(app)).length === 0, { message: 'Punkte weg nach „Verbinden beenden“' });
  // Esc schließt das Fenster und beendet das Verbinden
  await btn.click();
  await app.settled();
  await expect.poll(async () => (await laneEnds(app)).length === 13, { message: 'Punkte wieder da' });
  await app.key('Escape');
  expect(await page.locator('#dock .me').count(), 'Fenster geschlossen').toBe(0);
  expect((await ui(app)).edit, 'Verbinden beendet').toBe(null);
  await expect.poll(async () => (await laneEnds(app)).length === 0, { message: 'Punkte weg nach Esc' });
  await app.undo();
  expect(await stripLinks(app), 'Rückgängig: „neu“ wieder da').toEqual({ [`${key}|${B[2]}`]: '' });
  await healthy(app, expect);
});

test(
  'Abschnitte: Verziehung an einem Durchgangsknoten lässt sich ebenso bearbeiten',
  { timeout: 150000, project: scene([road('A', [[-90, 0], [-20, 0]], wohn()), road('B', [[-20, 0], [60, 0]], allee())], [-20, 0], 19) },
  async ({ page, app, expect }) => {
    const node = (await app.nodes()).find((n) => n.arms === 2).id;
    const net0 = await netJson(app);
    let t = (await transitions(app)).find((x) => x.key === node);
    expect(t && [t.A, t.B, t.auto], 'Verziehung am Knoten').toEqual([6, 7, true]);
    await openTransition(app, expect, -20, -1.5);
    expect(await dockHead(page)).toEqual(['Verziehung', '6 → 7 Streifen']);
    const A = (await crossOf(app, 'A'))[0].ids;
    const B = (await crossOf(app, 'B'))[0].ids;
    // Länge
    const slider = page.locator('#dock .slider input');
    await slider.focus();
    await page.keyboard.press('Home');
    await app.settled();
    await page.keyboard.press('ArrowRight');
    await app.settled();
    expect(await app.ev((id) => window.__streetlab.store.project.net.nodes[id].junction?.transition, node), 'Länge am Knoten').toBe(5);
    t = (await transitions(app)).find((x) => x.key === node);
    expect([t.length, t.auto], 'Verziehung 5 m').toEqual([5, false]);
    await page.evaluate(() => document.activeElement?.blur());
    // Verbinden in der Karte
    await page.click('#dock [data-action="transition-edit"]');
    await app.settled();
    const ends = await expect.poll(async () => {
      const e = await laneEnds(app);
      return e.length === 13 ? e : false;
    }, { message: 'Spurenden am Knoten' });
    const green = ends.find((e) => e.kind === 'in' && e.id === A[3]);
    const red = ends.find((e) => e.kind === 'out' && e.id === B[4]);
    await page.mouse.click(green.x, green.y);
    await app.settled();
    await page.mouse.click(red.x, red.y);
    await app.settled();
    expect(await stripLinks(app), 'Zuordnung mit Knoten-Schlüssel').toEqual({ [`${node}|${B[4]}`]: A[3], [`${node}|${A[3]}`]: B[4] });
    expect(await app.ev((id) => window.__streetlab.store.project.net.nodes[id].links, node), 'am Knoten gespeichert').toEqual({ [B[4]]: A[3], [A[3]]: B[4] });
    await healthy(app, expect);
    const saved = await netJson(app);
    for (let i = 0; i < 3; i++) await app.undo();
    expect(await netJson(app), 'Rückgängig (Zuordnung, 5 m, 4 m): Knoten wie vorher').toBe(net0);
    for (let i = 0; i < 3; i++) await app.redo();
    expect(await netJson(app), 'Wiederholen').toBe(saved);
    await app.reload();
    expect(await netJson(app), 'Neuladen behält Länge und Zuordnung').toBe(saved);
  },
);

// ---------------------------------------------------------------- Abbiegespuren

test('Abschnitte: Abbiegespuren links und rechts an Zufahrten mit Ende a und b', opt(cross4(30)), async ({ page, app, expect }) => {
  const net0 = await netJson(app);
  await selectNode(app, expect, 0, 0);
  expect(await page.locator('#panel .arm-name').allTextContents(), 'Zufahrten').toEqual(['W aus Westen', 'E aus Osten', 'N aus Norden', 'S aus Süden']);
  const arrows = () =>
    app.ev(() => {
      const m = window.__streetlab.map;
      const layers = m.getStyle().layers.filter((l) => l.id.startsWith('markings-')).map((l) => l.id);
      return m.queryRenderedFeatures({ layers }).filter((f) => f.properties.kind === 'arrow').length;
    });
  const arrows0 = await arrows();
  const orig = {};
  for (const c of ['W', 'E', 'N', 'S']) orig[c] = (await crossOf(app, c))[0].ids;
  const lane = (s) => `${s.type}${s.dir > 0 ? '+' : '-'}${s.turn ? `(${s.turn})` : ''}`;
  const cases = [
    // Zufahrt, Straße, Richtung, Ende, Grenze, Querschnitt
    ['W aus Westen', 'W', 'left', 'b', 50, ['sidewalk+', 'parking+', 'drive-', 'drive+(left)', 'drive+(straight)', 'parking+', 'sidewalk+'], 3],
    ['E aus Osten', 'E', 'left', 'a', 50, ['sidewalk+', 'parking+', 'drive-(straight)', 'drive-(left)', 'drive+', 'parking+', 'sidewalk+'], 3],
    // N ist 80 m lang: 60 % = 48 m < 50 m
    ['N aus Norden', 'N', 'right', 'a', 48, ['sidewalk+', 'parking+', 'drive-(right)', 'drive-(straight)', 'drive+', 'parking+', 'sidewalk+'], 2],
    // S ist 30 m lang: 60 % = 18 m
    ['S aus Süden', 'S', 'right', 'b', 12, ['sidewalk+', 'parking+', 'drive-', 'drive+(straight)', 'drive+(right)', 'parking+', 'sidewalk+'], 4],
  ];
  let undo = (await ui(app)).undo;
  for (const [arm, cid, turn, end, at, expected, idx] of cases) {
    await turnButton(page, arm, turn).click();
    await app.settled();
    const cr = await crossOf(app, cid);
    expect(cr.length, `${arm}: eine Grenze`).toBe(2);
    expect(cr[1].s, `${arm}: Grenze bei ${at} m`).toBeCloseTo(at, 0.05);
    const turned = end === 'b' ? cr[1] : cr[0];
    const plain = end === 'b' ? cr[0] : cr[1];
    expect(turned.strips.map(lane), `${arm}: Querschnitt am Knoten`).toEqual(expected);
    expect(plain.strips.map(lane), `${arm}: Rest unverändert`).toEqual(['sidewalk+', 'parking+', 'drive-', 'drive+', 'parking+', 'sidewalk+']);
    const added = turned.strips[idx];
    expect([added.turn, added.width, added.dir], `${arm}: neuer Streifen 3,0 m mit Pfeil`).toEqual([turn, 3, end === 'b' ? 1 : -1]);
    expect(plain.ids, `${arm}: Rest behält seine Streifen`).toEqual(orig[cid]);
    expect(turned.ids.some((id) => orig[cid].includes(id)), `${arm}: neuer Querschnitt am Knoten`).toBeFalsy();
    const t = (await transitions(app)).find((x) => x.key === `ev:${cid}:1`);
    expect(t && [t.A, t.B], `${arm}: Verziehung`).toEqual(end === 'b' ? [6, 7] : [7, 6]);
    expect((await ui(app)).undo, `${arm}: ein Rückgängig-Schritt`).toBe(++undo);
  }
  await expect.poll(async () => (await arrows()) >= arrows0 + 8, { message: 'Pfeile auf Abbiege- und Geradeausstreifen' });
  await healthy(app, expect);
  await app.screenshot('abbiegespuren');
  for (let i = 0; i < cases.length; i++) await app.undo();
  expect(await netJson(app), 'Rückgängig: alle Abbiegespuren weg').toBe(net0);
});

test(
  'Abschnitte: Abbiegespur auf zu kurzer Straße, Einbahnstraße oder Radweg geht nicht',
  { timeout: 150000, project: scene([road('W', [[-100, 0], [0, 0]], wohn()), road('O', [[0, 0], [60, 0]], einbahn()), road('R', [[0, 0], [0, 50]], radweg()), road('K', [[0, -4], [0, 0]], wohn())]) },
  async ({ page, app, expect }) => {
    await selectNode(app, expect, 0, 0);
    expect(await page.locator('#panel .arm-name').allTextContents()).toEqual(['W aus Westen', 'O aus Osten', 'R aus Norden', 'K aus Süden']);
    const net0 = await netJson(app);
    const undo0 = (await ui(app)).undo;
    const msg = 'Hier lässt sich keine Abbiegespur anlegen: In dieser Zufahrt gibt es keinen Fahrstreifen.';
    await watchToasts(page);
    let n = 0;
    for (const [arm, turn, note] of [
      ['K aus Süden', 'left', 'Straße unter 5 m'],
      ['O aus Osten', 'left', 'Einbahnstraße (kein Fahrstreifen zum Knoten)'],
      ['O aus Osten', 'right', 'Einbahnstraße rechts'],
      ['R aus Norden', 'left', 'Radweg'],
    ]) {
      await turnButton(page, arm, turn).click();
      await app.settled();
      n++;
      await expect.poll(async () => (await toastLog(page)).length === n, { message: `${note}: Hinweis` });
      expect((await toastLog(page)).at(-1), `${note}: Text des Hinweises`).toBe(msg);
      expect(await netJson(app), `${note}: nichts geändert`).toBe(net0);
      expect((await ui(app)).undo, `${note}: kein Rückgängig-Schritt`).toBe(undo0);
    }
    expect(await toastLog(page), 'je Versuch genau ein Hinweis').toEqual(Array(4).fill(msg));
    expect(app.errors).toEqual([]);
  },
);

test('Abschnitte: zweimal Linksabbieger ergibt einen zweiten Abbiegestreifen', opt(cross4()), async ({ page, app, expect }) => {
  await selectNode(app, expect, 0, 0);
  await turnButton(page, 'W aus Westen', 'left').click();
  await app.settled();
  await turnButton(page, 'W aus Westen', 'left').click();
  await app.settled();
  const cr = await crossOf(app, 'W');
  expect(cr.length, 'weiterhin eine Grenze').toBe(2);
  expect(cr[1].s).toBeCloseTo(50, 0.05);
  expect(cr[1].strips.map((s) => `${s.type}${s.dir > 0 ? '+' : '-'}${s.turn ? `(${s.turn})` : ''}`), 'zwei Linksabbieger nebeneinander').toEqual([
    'sidewalk+',
    'parking+',
    'drive-',
    'drive+(left)',
    'drive+(left)',
    'drive+(straight)',
    'parking+',
    'sidewalk+',
  ]);
  const t = (await transitions(app)).find((x) => x.key === 'ev:W:1');
  expect([t.A, t.B], 'Verziehung 6 → 8').toEqual([6, 8]);
  await healthy(app, expect);
  await app.undo();
  expect((await crossOf(app, 'W'))[1].strips.filter((s) => s.turn === 'left').length, 'Rückgängig: ein Linksabbieger').toBe(1);
});

test('Abschnitte: Klick auf die Kreuzungsmitte bei gewählter Straße wählt jedes Mal den Knoten', opt(cross4()), async ({ page, app, expect }) => {
  await app.tool('section');
  await chooseTarget(app, 'bridge');
  await brushDrag(app, expect, [20, 0.5], [60, 0.5]);
  await chooseTarget(app, 'profile');
  await app.tool('select');
  for (let i = 0; i < 12; i++) {
    // E wählen, dann Klick auf den Endpunkt-Griff in der Mitte
    await app.click(40, 0.5);
    await app.settled();
    await expect.poll(async () => (await ui(app)).sel === 'E', { message: `Versuch ${i + 1}: E gewählt` });
    // langsamer Klick: Karte rendert zwischen Drücken und Loslassen
    const c = await app.px(0, 0);
    await page.mouse.move(c.x, c.y, { steps: 4 });
    await page.mouse.down();
    await page.waitForTimeout(250);
    // ohne Bewegung bleibt die Kreuzung in ihrer Ebene
    const hold = await app.ev(([x, y]) => {
      const m = window.__streetlab.map;
      const r = m.getContainer().getBoundingClientRect();
      const box = [[x - r.left - 3, y - r.top - 3], [x - r.left + 3, y - r.top + 3]];
      return m.queryRenderedFeatures(box).filter((f) => f.properties?.node).map((f) => f.layer.id);
    }, [c.x, c.y]);
    expect(hold.some((id) => id.startsWith('surfaces-') && id !== 'surfaces-active'), `Versuch ${i + 1}: Kreuzung beim Drücken auf der Karte (${hold})`).toBeTruthy();
    await page.mouse.up();
    await app.settled();
    const s = await app.ev(() => [window.__streetlab.editor.selectedId, window.__streetlab.editor.selectedNode]);
    expect(s[0] === null && s[1] !== null, `Versuch ${i + 1}: Knoten gewählt (${JSON.stringify(s)})`).toBeTruthy();
  }
  expect(app.errors).toEqual([]);
});

// ---------------------------------------------------------------- Rückgängig, Neuladen

test('Abschnitte: Rückgängig nimmt jede Operation einzeln zurück, Wiederholen stellt sie her', opt(cross4()), async ({ page, app, expect }) => {
  const snaps = [await netJson(app)];
  const step = async (note, fn) => {
    const undo = (await ui(app)).undo;
    await fn();
    await app.settled();
    const s = await netJson(app);
    expect(s !== snaps.at(-1), `${note}: Netz geändert`).toBeTruthy();
    expect((await ui(app)).undo, `${note}: genau ein Rückgängig-Schritt`).toBe(undo + 1);
    snaps.push(s);
  };
  await step('Abschnitt ziehen', async () => {
    await app.tool('section');
    await choosePreset(app, ALLEE);
    await brushDrag(app, expect, [-90, 0.5], [-50, 0.5]);
  });
  await step('Brücke', async () => {
    await chooseTarget(app, 'bridge');
    await brushDrag(app, expect, [20, 0.5], [60, 0.5]);
    await chooseTarget(app, 'profile');
  });
  await step('Abbiegespur', async () => {
    await selectNode(app, expect, 0, 0);
    await turnButton(page, 'N aus Norden', 'left').click();
  });
  const A = (await crossOf(app, 'W'))[0].ids;
  const B = (await crossOf(app, 'W'))[1].ids;
  await step('Zuordnung', async () => {
    await openTransition(app, expect, -90, -1.5);
    await page.locator('#dock .me-map-row').nth(1).locator('select').selectOption(A[1]);
  });
  await step('Länge', async () => {
    await page.locator('#dock .slider input').focus();
    await page.keyboard.press('Home');
  });
  await page.evaluate(() => document.activeElement?.blur());
  expect(await stripLinks(app), 'Zuordnung gesetzt').toEqual({ [`ev:W:1|${B[1]}`]: A[1], [`ev:W:1|${A[1]}`]: B[1] });
  expect((await crossOf(app, 'W'))[1].transition, 'Länge gesetzt').toBe(4);
  await healthy(app, expect);
  for (let k = snaps.length - 2; k >= 0; k--) {
    await app.undo();
    expect(await netJson(app), `Rückgängig bis Stand ${k}`).toBe(snaps[k]);
  }
  for (let k = 1; k < snaps.length; k++) {
    await app.redo();
    expect(await netJson(app), `Wiederholen bis Stand ${k}`).toBe(snaps[k]);
  }
  await healthy(app, expect, 'nach Wiederholen: ');
});

test('Abschnitte: Neuladen behält Abschnitte, Verziehungslängen und Zuordnungen', opt(straightNear()), async ({ page, app, expect }) => {
  await brushAllee(app, expect);
  await app.tool('select');
  await openTransition(app, expect, -55, -1.5);
  const [A, B] = await crossOf(app, 'A').then((c) => [c[0].ids, c[1].ids]);
  await page.locator('#dock .me-map-row').nth(1).locator('select').selectOption(A[4]);
  await app.settled();
  await page.locator('#dock .slider input').focus();
  await page.keyboard.press('Home');
  for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowRight');
  await app.settled();
  await page.evaluate(() => document.activeElement?.blur());
  const doc = await app.project();
  const links = await stripLinks(app);
  const cr = await crossOf(app, 'A');
  expect(links, 'Zuordnung').toEqual({ [`ev:A:1|${B[1]}`]: A[4], [`ev:A:1|${A[4]}`]: B[1] });
  expect(cr.map((e) => e.transition), 'Länge 12 m').toEqual([null, 12, null]);
  await app.reload();
  expect(await app.saveState(), 'gespeichert').toBe('saved');
  expect(await app.project(), 'Projekt gleich nach Neuladen').toEqual(doc);
  expect(await stripLinks(app), 'Zuordnung nach Neuladen').toEqual(links);
  expect((await crossOf(app, 'A')).map((e) => [Math.round(e.s), e.types.length, e.transition]), 'Abschnitte und Länge nach Neuladen').toEqual([
    [0, 6, null],
    [20, 7, 12],
    [70, 6, null],
  ]);
  const t = (await transitions(app)).find((x) => x.key === 'ev:A:1');
  expect([t.length, t.auto, t.pairs.find((p) => p.b === B[1])?.a], 'Verziehung nach Neuladen').toEqual([12, false, A[4]]);
  await healthy(app, expect);
});
