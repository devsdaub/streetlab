// Messen: Strecke, Fläche, Fang, Tasten (src/measure.ts, Moduswechsel in main.ts/editor.ts).
import { emptyProject, ll, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- Hilfen

/** Rastermaß in Metern, auf ganze Pixel ausgerichtet */
const U = 12.5;
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const fmt = (p) => `(${p[0].toFixed(2)}, ${p[1].toFixed(2)})`;
const INFO_FEW = 'Weitere Punkte · Doppelklick oder Enter beendet';
const INFO_MANY = 'Ersten Punkt anklicken für die Fläche · Enter beendet';
/** Rundungsgrenze 100 m hat einen eigenen Test */
const norm = (t) => (t === '100,0 m' ? '100 m' : t);

/** Projekt mit Ansicht um den Meterpunkt c */
const at = (c, zoom = 18) => ({ project: emptyProject({ view: { center: ll(...c), zoom } }) });

/**
 * Ansicht so legen, dass `unit` Meter ganze Pixel sind und der Ursprung auf einem
 * Pixel liegt — Mausklicks landen sonst gerundet daneben.
 */
async function alignView(app, expect, unit = U) {
  await app.ev(([o, u]) => {
    const m = window.__streetlab.map;
    const s = m.project(u).x - m.project(o).x;
    m.jumpTo({ zoom: m.getZoom() + Math.log2(Math.round(s) / s) });
    const p = m.project(o);
    m.panBy([p.x - Math.round(p.x), p.y - Math.round(p.y)], { duration: 0 });
  }, [ll(0, 0), ll(unit, 0)]);
  await app.settled();
  // Vorbedingung: Raster liegt auf ganzen Pixeln
  const grid = unit === U ? [[0, 0], [8 * U, 0], [8 * U, 4 * U], [-4 * U, 2 * U]] : [[0, 0], [unit, 0], [unit, unit]];
  for (const [x, y] of grid) {
    const p = await app.px(x, y);
    // nur sichtbare Rasterpunkte
    if (p.x < 0 || p.y < 0) continue;
    expect(Math.abs(p.x - Math.round(p.x)) + Math.abs(p.y - Math.round(p.y)), `Raster ${x},${y} ganzzahlig (${p.x}, ${p.y})`).toBeLessThan(0.02);
  }
}

/** Seitenpixel eines Meterpunkts, gerundet, plus Versatz in Pixeln */
async function spot(app, x, y, dx = 0, dy = 0) {
  const p = await app.px(x, y);
  return { x: Math.round(p.x) + dx, y: Math.round(p.y) + dy };
}

/** Maus hinfahren (Meter, Pixelversatz) */
async function hover(app, x, y, dx = 0, dy = 0) {
  const p = await spot(app, x, y, dx, dy);
  await app.page.mouse.move(p.x, p.y, { steps: 4 });
  await app.settled();
}

/** Klick genau auf den Meterpunkt (gerundete Pixel), optional mit Versatz */
async function clickM(app, x, y, dx = 0, dy = 0) {
  const p = await spot(app, x, y, dx, dy);
  await app.page.mouse.move(p.x, p.y, { steps: 4 });
  await app.page.mouse.down();
  await app.page.mouse.up();
  await app.settled();
}

/** Doppelklick auf den Meterpunkt */
async function dblM(app, x, y) {
  const p = await spot(app, x, y);
  await app.page.mouse.move(p.x, p.y, { steps: 4 });
  await app.page.mouse.dblclick(p.x, p.y);
  await app.settled();
}

/** Zustand von Messung, Box und Kartenquelle */
const state = (app) =>
  app
    .ev(() => {
      const S = window.__streetlab;
      const M = S.measure;
      const box = document.querySelector('[data-dialog="measure"]');
      const q = (k) => box.querySelector(`[data-measure="${k}"]`);
      const data = S.map.getSource('measure')._data;
      const feats = data?.features ?? [];
      const of = (part) => feats.filter((f) => f.properties.part === part);
      return {
        pts: M.pts.map((p) => [p[0], p[1]]),
        result: { ...M.result },
        hidden: box.hidden,
        shown: getComputedStyle(box).display !== 'none' && box.getBoundingClientRect().width > 0,
        caption: q('caption').textContent,
        length: q('length').textContent,
        value: +q('length').dataset.value,
        area: q('area').textContent,
        areaValue: +q('area').dataset.value,
        info: q('info').textContent,
        labels: of('label').map((f) => f.properties.text),
        rawLength: q('length').textContent,
        lines: of('line').filter((f) => !f.properties.preview).map((f) => f.geometry.coordinates),
        previews: of('line').filter((f) => f.properties.preview).map((f) => f.geometry.coordinates),
        points: of('point').map((f) => ({ at: f.geometry.coordinates, first: f.properties.first, snap: f.properties.snap })),
        fill: of('area').length,
        features: feats.length,
      };
    })
    .then((s) => ({ ...s, ptsM: s.pts.map(xy), rawLabels: s.labels, labels: s.labels.map(norm), length: norm(s.length) }));

/** Projekt, Rückgängig-Stapel und Speicherstand */
const footprint = (app) =>
  app.ev(() => {
    const st = window.__streetlab.store;
    return { doc: JSON.stringify(st.doc()), undo: st.undoStack.length, redo: st.canRedo, save: st.saveState };
  });

const editorSel = (app) =>
  app.ev(() => {
    const e = window.__streetlab.editor;
    return { road: e.selectedId ?? null, node: e.selectedNode ?? null };
  });

/** Karte springen (app.jump liefert das Kartenobjekt zurück) */
async function jump(app, x, y, z) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), z]);
  await app.settled();
}

const dblZoomOn = (app) => app.ev(() => window.__streetlab.map.doubleClickZoom.isEnabled());
const zoom = (app) => app.ev(() => window.__streetlab.map.getZoom());

/** Punktfolge setzen und prüfen, dass jeder Punkt genau sitzt */
async function measurePath(app, expect, pts) {
  for (const [x, y] of pts) await clickM(app, x, y);
  const s = await state(app);
  expect(s.pts.length, 'gesetzte Punkte').toBe(pts.length);
  s.ptsM.forEach((p, i) => expect(dist(p, pts[i]), `Punkt ${i + 1} ${fmt(p)} statt ${fmt(pts[i])}`).toBeLessThan(0.02));
  return s;
}

const TRIANGLE = [[0, 0], [100, 0], [100, 50]];

// ---------------------------------------------------------------- Einschalten

test('M schaltet Messen ein: Auswahl weg, Box „Ersten Punkt setzen“, Doppelklick-Zoom aus', at([30, 0]), async ({ app, page, expect }) => {
  await app.draw([[0, 0], [60, 0]]);
  expect((await editorSel(app)).road, 'neue Straße gewählt').toBeTruthy();
  expect(await dblZoomOn(app), 'Doppelklick-Zoom im Auswählen').toBe(true);
  const box = page.locator('[data-dialog="measure"]');
  expect(await box.isVisible(), 'Box vor dem Messen').toBe(false);

  await app.key('m');
  expect(await app.mode()).toBe('measure');
  expect(await editorSel(app), 'Auswahl aufgehoben').toEqual({ road: null, node: null });
  expect(await dblZoomOn(app), 'Doppelklick-Zoom im Messen').toBe(false);
  expect(await box.isVisible(), 'Box sichtbar').toBe(true);
  const s = await state(app);
  expect(s.length, 'Wertfeld').toBe('Ersten Punkt setzen');
  expect(s.caption, 'Beschriftung leer').toBe('');
  expect(s.area, 'Fläche leer').toBe('');
  expect(s.info, 'Hinweis leer').toBe('');
  expect(s.features, 'Kartenquelle leer').toBe(0);
  expect(s.result, 'Messung leer').toEqual({ points: 0, length: 0, area: 0, closed: false, done: false });
  expect(await page.locator('[data-tool="measure"]').getAttribute('aria-pressed'), 'Dock-Knopf gedrückt').toBe('true');
  expect(await page.locator('[data-tool="select"]').getAttribute('aria-pressed'), 'Auswählen nicht gedrückt').toBe('false');
  expect(await app.ev(() => window.__streetlab.map.getCanvas().style.cursor), 'Fadenkreuz').toBe('crosshair');
  app.record('start', s.length);
});

// ---------------------------------------------------------------- Strecke

test('Strecke (0,0)→(100,0)→(100,50): 150 m, Teillängen, Live-Vorschau, Hinweise', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');

  await clickM(app, 0, 0);
  let s = await state(app);
  expect(s.pts.length, '1. Klick').toBe(1);
  expect(s.caption).toBe('Strecke');
  expect(s.info, 'Hinweis bei 1 Punkt').toBe(INFO_FEW);
  expect(s.points.filter((p) => p.first).length, 'erster Punkt markiert').toBe(1);

  // Vorschau zum Cursor zählt mit
  await hover(app, 100, 0);
  s = await state(app);
  expect(s.previews.length, 'gestrichelte Vorschau').toBe(1);
  expect(s.value, 'Vorschau 100 m').toBeCloseTo(100, 0.1);
  expect(s.length, 'Vorschau-Text').toBe('100 m');
  expect(s.result.length, 'Messwert ohne Vorschau').toBe(0);

  await clickM(app, 100, 0);
  s = await state(app);
  expect(s.info, 'Hinweis bei 2 Punkten').toBe(INFO_FEW);
  expect(s.labels, 'Teillänge 1').toEqual(['100 m']);
  await hover(app, 100, 50);
  s = await state(app);
  expect(s.value, 'Vorschau 150 m').toBeCloseTo(150, 0.1);
  expect(s.previews.length).toBe(1);

  await clickM(app, 100, 50);
  s = await state(app);
  s.ptsM.forEach((p, i) => expect(dist(p, TRIANGLE[i]), `Punkt ${i + 1} ${fmt(p)}`).toBeLessThan(0.02));
  expect(s.value, 'Strecke data-value').toBeCloseTo(150, 0.1);
  expect(s.result.length, 'Messwert').toBeCloseTo(150, 0.1);
  expect(s.length).toBe('150 m');
  expect(s.caption).toBe('Strecke');
  expect(s.labels, 'Teillängen').toEqual(['100 m', '50,0 m']);
  expect(s.info, 'Hinweis ab 3 Punkten').toBe(INFO_MANY);
  expect(s.lines.length, 'Linie gezeichnet').toBe(1);
  expect(s.lines[0].length, 'Linie mit 3 Punkten').toBe(3);
  expect(s.area, 'keine Fläche').toBe('');
  expect(s.fill).toBe(0);

  // Cursor weiter: Vorschau zählt weiter mit
  await hover(app, 100, 100);
  s = await state(app);
  expect(s.value, 'Vorschau 200 m').toBeCloseTo(200, 0.1);
  expect(s.length).toBe('200 m');
  expect(s.result.length, 'Messwert bleibt').toBeCloseTo(150, 0.1);
  expect(s.points.length, 'drei Punkte + Vorschaupunkt').toBe(4);

  // dargestellt: Linie, Vorschau, Punkte
  const shown = await app.ev(() => {
    const m = window.__streetlab.map;
    const n = (l) => m.queryRenderedFeatures({ layers: [l] }).length;
    return { line: n('draft-measure-line'), preview: n('draft-measure-preview'), points: n('draft-measure-points') };
  });
  expect(shown.line, 'Linie dargestellt').toBeGreaterThan(0);
  expect(shown.preview, 'Vorschau dargestellt').toBeGreaterThan(0);
  expect(shown.points, 'Punkte dargestellt').toBeGreaterThanOrEqual(4);
  app.record('strecke', [s.value, s.labels]);
  await app.screenshot('strecke');
});

test('Klick auf ersten Punkt (< 10 px) schließt die Fläche: Umfang, 2.500 m²', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  await measurePath(app, expect, TRIANGLE);
  // 6 px neben dem ersten Punkt
  await clickM(app, 0, 0, 4, -4);
  const s = await state(app);
  expect(s.result.closed, 'Fläche geschlossen').toBe(true);
  expect(s.result.done, 'abgeschlossen').toBe(true);
  expect(s.pts.length, 'kein zusätzlicher Punkt').toBe(3);
  expect(s.caption).toBe('Umfang');
  const perim = 150 + Math.hypot(100, 50);
  expect(s.value, 'Umfang data-value').toBeCloseTo(perim, 0.1);
  expect(s.length).toBe('262 m');
  expect(s.area).toBe('Fläche 2.500 m²');
  expect(s.areaValue, 'Fläche data-value').toBeCloseTo(2500, 1);
  expect(s.info).toBe('Klick beginnt neu');
  expect(s.labels, 'Teillängen samt Schlussstrecke').toEqual(['100 m', '50,0 m', '112 m']);
  expect(s.fill, 'Flächen-Feature').toBe(1);
  expect(s.previews.length, 'keine Vorschau nach Abschluss').toBe(0);
  expect(s.lines[0].length, 'Ring geschlossen').toBe(4);
  const filled = await app.ev(() => window.__streetlab.map.queryRenderedFeatures({ layers: ['draft-measure-fill'] }).length);
  expect(filled, 'Fläche dargestellt').toBeGreaterThan(0);
  // Maus bewegen ändert nichts mehr
  await hover(app, 60, 80);
  const s2 = await state(app);
  expect(s2.value, 'Wert bleibt nach Mausbewegung').toBeCloseTo(perim, 0.1);
  expect(s2.previews.length).toBe(0);
  app.record('flaeche', [s.length, s.area]);
  await app.screenshot('flaeche');
});

test('Erster Punkt schließt erst ab 3 Punkten und nur unter 10 px', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  // bei 2 Punkten: Klick nahe dem ersten setzt einen Punkt
  await measurePath(app, expect, [[0, 0], [100, 0]]);
  await clickM(app, 0, 0, 5, 0);
  let s = await state(app);
  expect(s.pts.length, 'bei 2 Punkten neuer Punkt').toBe(3);
  expect(s.result.closed).toBe(false);
  await app.key('Backspace');
  // bei 3 Punkten, aber 12 px daneben: neuer Punkt statt Fläche
  await clickM(app, 100, 50);
  await clickM(app, 0, 0, 12, 0);
  s = await state(app);
  expect(s.pts.length, '12 px daneben: neuer Punkt').toBe(4);
  expect(s.result.closed, 'nicht geschlossen').toBe(false);
  expect(s.caption).toBe('Strecke');
  // jetzt 9 px daneben: schließt
  await clickM(app, 0, 0, 0, 9);
  s = await state(app);
  expect(s.result.closed, '9 px: geschlossen').toBe(true);
  expect(s.pts.length).toBe(4);
  expect(s.caption).toBe('Umfang');
  app.record('schliessen', s.pts.length);
});

// ---------------------------------------------------------------- Abschließen

test('Enter beendet bei ≥ 2 Punkten, bei 1 Punkt ohne Wirkung', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  await app.key('Enter');
  let s = await state(app);
  expect(s.result.done, 'Enter ohne Punkte').toBe(false);
  expect(s.length).toBe('Ersten Punkt setzen');

  await clickM(app, 0, 0);
  await app.key('Enter');
  s = await state(app);
  expect(s.result.done, 'Enter bei 1 Punkt').toBe(false);
  expect(s.info, 'Hinweis bei 1 Punkt bleibt').toBe(INFO_FEW);
  await clickM(app, 100, 0);
  expect((await state(app)).pts.length, 'Punkt nach Enter weiter setzbar').toBe(2);

  await app.key('Enter');
  s = await state(app);
  expect(s.result.done, 'Enter bei 2 Punkten').toBe(true);
  expect(s.result.closed).toBe(false);
  expect(s.info).toBe('2 Punkte · Klick beginnt neu');
  expect(s.caption).toBe('Strecke');
  expect(s.value).toBeCloseTo(100, 0.1);
  expect(s.previews.length, 'keine Vorschau').toBe(0);
  expect(await app.mode(), 'Modus bleibt').toBe('measure');

  // mit drei Punkten
  await measurePath(app, expect, TRIANGLE);
  await app.key('Enter');
  s = await state(app);
  expect(s.info).toBe('3 Punkte · Klick beginnt neu');
  expect(s.value).toBeCloseTo(150, 0.1);
  app.record('enter', s.info);
});

test('Doppelklick beendet ohne doppelten Punkt, bei 1 Punkt ohne Wirkung, kein Zoom', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  const z0 = await zoom(app);
  // Doppelklick als erster Punkt: ein Punkt, keine Wirkung
  await dblM(app, 0, 0);
  let s = await state(app);
  expect(s.pts.length, 'Doppelklick am Anfang: ein Punkt').toBe(1);
  expect(s.result.done, 'bei 1 Punkt nicht beendet').toBe(false);
  expect(await zoom(app), 'kein Doppelklick-Zoom').toBeCloseTo(z0, 1e-9);

  await clickM(app, 100, 0);
  await dblM(app, 100, 50);
  s = await state(app);
  expect(s.pts.length, 'Doppelklick setzt genau einen Punkt').toBe(3);
  s.ptsM.forEach((p, i) => expect(dist(p, TRIANGLE[i]), `Punkt ${i + 1} ${fmt(p)}`).toBeLessThan(0.02));
  expect(s.result.done, 'beendet').toBe(true);
  expect(s.info).toBe('3 Punkte · Klick beginnt neu');
  expect(s.value).toBeCloseTo(150, 0.1);
  expect(s.labels, 'keine Null-Strecke').toEqual(['100 m', '50,0 m']);
  expect(await zoom(app), 'Zoom unverändert').toBeCloseTo(z0, 1e-9);
  expect(await app.mode()).toBe('measure');
  app.record('doppelklick', s.info);
});

// ---------------------------------------------------------------- Rücktaste

test('Rücktaste entfernt den letzten Punkt, nicht nach Abschluss, nicht im Eingabefeld', at([50, 25]), async ({ app, page, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  await measurePath(app, expect, TRIANGLE);
  await app.key('Backspace');
  let s = await state(app);
  expect(s.pts.length, 'nach Rücktaste').toBe(2);
  expect(s.labels).toEqual(['100 m']);
  expect(s.info, 'Hinweis zurück').toBe(INFO_FEW);
  expect(s.result.length).toBeCloseTo(100, 0.1);

  // im Eingabefeld: Rücktaste gehört dem Feld
  const title = page.locator('#panel input.title-input');
  const name0 = await title.inputValue();
  await title.focus();
  await title.evaluate((el) => el.setSelectionRange(0, 0));
  await page.keyboard.press('Backspace');
  await app.settled();
  s = await state(app);
  expect(s.pts.length, 'Rücktaste im Eingabefeld').toBe(2);
  expect(await title.inputValue(), 'Feld unverändert').toBe(name0);
  expect(await app.mode(), 'Modus bleibt').toBe('measure');
  await title.evaluate((el) => el.blur());

  await app.key('Backspace');
  await app.key('Backspace');
  s = await state(app);
  expect(s.pts.length, 'alle Punkte weg').toBe(0);
  expect(s.length).toBe('Ersten Punkt setzen');
  expect(s.caption).toBe('');
  await app.key('Backspace');
  expect((await state(app)).pts.length, 'Rücktaste ohne Punkte').toBe(0);

  // nach Abschluss (Enter) keine Wirkung
  await measurePath(app, expect, TRIANGLE);
  await app.key('Enter');
  await app.key('Backspace');
  s = await state(app);
  expect(s.pts.length, 'nach Enter').toBe(3);
  expect(s.result.done).toBe(true);
  // nach geschlossener Fläche keine Wirkung (Klick beginnt neu)
  await measurePath(app, expect, TRIANGLE);
  await clickM(app, 0, 0, 3, 3);
  expect((await state(app)).result.closed, 'Fläche').toBe(true);
  await app.key('Backspace');
  s = await state(app);
  expect(s.result.closed, 'Fläche bleibt').toBe(true);
  expect(s.pts.length, 'nach Fläche').toBe(3);
  expect(s.area).toBe('Fläche 2.500 m²');
  expect((await app.counts()).roads, 'Rücktaste löscht keine Straße').toBe(0);
  app.record('ruecktaste', s.pts.length);
});

// ---------------------------------------------------------------- Neu beginnen

test('Nach Abschluss beginnt der nächste Klick neu, „Neu“ leert', at([50, 25]), async ({ app, page, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  await measurePath(app, expect, TRIANGLE);
  await app.key('Enter');
  await clickM(app, -50, 25);
  let s = await state(app);
  expect(s.pts.length, 'neuer Anfang nach Enter').toBe(1);
  expect(dist(s.ptsM[0], [-50, 25]), 'neuer erster Punkt').toBeLessThan(0.02);
  expect(s.result.done).toBe(false);
  expect(s.info).toBe(INFO_FEW);
  expect(s.labels, 'alte Teillängen weg').toEqual([]);
  expect(s.points.filter((p) => p.first).length).toBe(1);

  // nach geschlossener Fläche ebenso
  await clickM(app, 0, 0);
  await clickM(app, 100, 0);
  await clickM(app, -50, 25, 3, 3);
  expect((await state(app)).result.closed, 'Fläche').toBe(true);
  await clickM(app, 100, 50);
  s = await state(app);
  expect(s.pts.length, 'neuer Anfang nach Fläche').toBe(1);
  expect(s.result.closed).toBe(false);
  expect(s.area).toBe('');
  expect(s.fill).toBe(0);

  // „Neu“ leert, Box bleibt
  await clickM(app, 0, 0);
  await page.click('[data-action="measure-new"]');
  await app.settled();
  s = await state(app);
  expect(s.pts.length, 'nach „Neu“').toBe(0);
  expect(s.features, 'Kartenquelle leer').toBe(0);
  expect(s.length).toBe('Ersten Punkt setzen');
  expect(s.info).toBe('');
  expect(s.shown, 'Box bleibt sichtbar').toBe(true);
  expect(await app.mode()).toBe('measure');
  // „Neu“ mitten in der Messung
  await measurePath(app, expect, [[0, 0], [100, 0]]);
  await page.click('[data-action="measure-new"]');
  await app.settled();
  expect((await state(app)).pts.length, '„Neu“ mitten in der Messung').toBe(0);
  await clickM(app, 100, 50);
  s = await state(app);
  expect(s.pts.length, 'danach wieder messbar').toBe(1);
  app.record('neu', s.pts.length);
});

// ---------------------------------------------------------------- Fang

test('Fang an Knoten und Stützpunkten (≤ 10 px), gefangener Vorschaupunkt dicker', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.draw([[0, 0], [60, 0], [60, 40]]);
  const net = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
  const [c] = Object.values(net.corridors);
  const nodeA = net.nodes[c.a].pos, nodeB = net.nodes[c.b].pos;
  const innerLL = c.shape.find((q) => dist(xy(q), [60, 0]) < 0.5);
  expect(!!innerLL, `Stützpunkt bei (60,0) in ${JSON.stringify(c.shape.map(xy).map(fmt))}`).toBeTruthy();
  const inner = xy(innerLL);
  const doc0 = await footprint(app);
  await app.tool('measure');
  const [ax, ay] = xy(nodeA);
  const [bx, by] = xy(nodeB);
  const [ix, iy] = inner;

  // Vorschau ohne Punkt: kein Vorschaupunkt
  await hover(app, ax, ay, 6, 3);
  expect((await state(app)).points.length, 'ohne ersten Punkt kein Vorschaupunkt').toBe(0);

  // Klick 7 px neben dem Knoten: genau auf den Knoten
  await clickM(app, ax, ay, 5, -5);
  let s = await state(app);
  expect(s.pts[0], 'erster Punkt auf Knoten').toEqual(nodeA);

  // Vorschau nahe Stützpunkt: gefangen, dicker umrandet
  await hover(app, ix, iy, -6, 6);
  s = await state(app);
  const live = s.points.find((p) => !p.first && dist(xy(p.at), inner) < 1e-6);
  expect(!!live, `Vorschaupunkt auf Stützpunkt (${JSON.stringify(s.points)})`).toBeTruthy();
  expect(live.snap, 'Vorschaupunkt gefangen').toBe(true);
  expect(s.value, 'Vorschau bis Stützpunkt').toBeCloseTo(dist(xy(nodeA), inner), 0.05);
  const style = await app.ev(() => {
    const m = window.__streetlab.map;
    const fs = m.queryRenderedFeatures({ layers: ['draft-measure-points'] });
    return { expr: m.getPaintProperty('draft-measure-points', 'circle-stroke-width'), rendered: fs.map((f) => ({ snap: f.properties.snap, first: f.properties.first })) };
  });
  expect(style.expr, 'Randbreite nach Fang').toEqual(['case', ['get', 'snap'], 3.5, 2]);
  expect(style.rendered.some((f) => f.snap === true), `gefangener Punkt dargestellt ${JSON.stringify(style.rendered)}`).toBeTruthy();

  // ungefangen: 14 px daneben
  await hover(app, ix, iy, 14, 0);
  s = await state(app);
  const free = s.points.find((p) => !p.first);
  expect(free.snap, '14 px: nicht gefangen').toBe(false);
  expect(dist(xy(free.at), inner), 'freier Punkt liegt an der Maus').toBeGreaterThan(1);
  const rendered = await app.ev(() => window.__streetlab.map.queryRenderedFeatures({ layers: ['draft-measure-points'] }).map((f) => f.properties.snap));
  expect(rendered.every((v) => v === false), `kein dick umrandeter Punkt ${JSON.stringify(rendered)}`).toBeTruthy();

  // Grenze: 9 px gefangen, 11 px nicht
  await hover(app, ix, iy, 0, -9);
  expect((await state(app)).points.find((p) => !p.first).snap, '9 px gefangen').toBe(true);
  await hover(app, ix, iy, 0, -11);
  expect((await state(app)).points.find((p) => !p.first).snap, '11 px nicht gefangen').toBe(false);

  // Klick neben Stützpunkt und Endknoten
  await clickM(app, ix, iy, 6, -4);
  await clickM(app, bx, by, -3, 7);
  s = await state(app);
  expect(s.pts.length).toBe(3);
  expect(s.pts[1], 'zweiter Punkt auf Stützpunkt').toEqual(innerLL);
  expect(s.pts[2], 'dritter Punkt auf Endknoten').toEqual(nodeB);
  expect(s.result.length, 'Länge entlang der Straße').toBeCloseTo(dist(xy(nodeA), inner) + dist(inner, xy(nodeB)), 0.05);

  // Fang verändert das Netz nicht
  const doc1 = await footprint(app);
  expect(doc1.doc === doc0.doc, 'Projekt unverändert').toBeTruthy();
  expect(doc1.undo, 'kein Rückgängig-Schritt').toBe(doc0.undo);
  await app.expectHealthy();
  app.record('fang', s.result.length.toFixed(2));
});

// ---------------------------------------------------------------- Formate

test('Formate: unter 100 m eine Nachkommastelle, ab 100 m ganze Meter', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  const cases = [
    [[0, 0], [37.5, 0], '37,5 m', 37.5],
    [[0, 0], [12.5, 0], '12,5 m', 12.5],
    [[0, 0], [0, 87.5], '87,5 m', 87.5],
    [[-50, 0], [100, 0], '150 m', 150],
    [[-50, 0], [50, 25], '103 m', Math.hypot(100, 25)],
  ];
  const seen = [];
  for (const [a, b, text, v] of cases) {
    await newMeasure(app);
    await clickM(app, ...a);
    await clickM(app, ...b);
    await app.key('Enter');
    const s = await state(app);
    expect(s.value, `data-value ${text}`).toBeCloseTo(v, 0.05);
    expect(s.rawLength, `Anzeige ${v} m`).toBe(text);
    expect(s.rawLabels, `Teillänge ${v} m`).toEqual([text]);
    seen.push(s.length);
  }
  app.record('formate', seen);
});

test('Formate: Rundungsgrenzen — 100 m, 99,97 m, 999,8 m und 9.999,8 m² wechseln die Einheit', at([50, 0]), async ({ app, expect }) => {
  const bad = [];
  const check = (what, got, want) => got !== want && bad.push(`${what}: „${got}“ statt „${want}“`);
  // genau 100 m wie im Streckentest (Gleitkomma knapp darunter)
  await alignView(app, expect);
  await app.tool('measure');
  await clickM(app, 0, 0);
  await clickM(app, 100, 0);
  let s = await state(app);
  expect(s.value, '100 m data-value').toBeCloseTo(100, 0.01);
  check(`Länge 100 m (Messwert ${s.result.length})`, s.rawLength, '100 m');
  app.record('genau-100', [s.value, s.rawLength]);
  await newMeasure(app);
  // 99,97 m: gerundet 100, also ganze Meter
  await alignView(app, expect, 99.97);
  await clickM(app, 0, 0);
  await clickM(app, 99.97, 0);
  s = await state(app);
  expect(s.value, '99,97 m data-value').toBeCloseTo(99.97, 0.01);
  check('Länge 99,97 m', s.rawLength, '100 m');
  check('Teillänge 99,97 m', s.rawLabels[0], '100 m');
  app.record('grenze-100', [s.value, s.rawLength]);

  // 9.999,8 m²: gerundet 1 ha
  await newMeasure(app);
  await jump(app, 50, 50, 17.6);
  await alignView(app, expect, 99.999);
  await clickM(app, 0, 0);
  await clickM(app, 99.999, 0);
  await clickM(app, 99.999, 99.999);
  await clickM(app, 0, 99.999);
  await clickM(app, 0, 0, 3, 3);
  s = await state(app);
  expect(s.result.closed, 'Quadrat geschlossen').toBe(true);
  expect(s.areaValue, 'Fläche knapp unter 1 ha').toBeLessThan(10000);
  expect(s.areaValue).toBeGreaterThan(9999.5);
  check(`Fläche ${s.areaValue} m²`, s.area, 'Fläche 1,00 ha');
  app.record('grenze-ha', [s.areaValue, s.area]);

  // 999,8 m: gerundet 1 km
  await app.key('Escape');
  await jump(app, 500, 0, 14.6);
  await alignView(app, expect, 999.8);
  await app.tool('measure');
  await clickM(app, 0, 0);
  await clickM(app, 999.8, 0);
  s = await state(app);
  expect(s.value, '999,8 m data-value').toBeCloseTo(999.8, 0.01);
  check('Länge 999,8 m', s.rawLength, '1,00 km');
  app.record('grenze-1000', [s.value, s.rawLength]);
  expect(bad, 'Rundungsgrenzen').toEqual([]);
});

test('Formate: ab 1000 m in Kilometern „1,25 km“', at([625, 0], 14.6), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  await clickM(app, 0, 0);
  await clickM(app, 1250, 0);
  let s = await state(app);
  expect(s.value).toBeCloseTo(1250, 0.5);
  expect(s.length).toBe('1,25 km');
  expect(s.labels).toEqual(['1,25 km']);
  await clickM(app, 1250, 100);
  s = await state(app);
  expect(s.length, '1350 m').toBe('1,35 km');
  expect(s.labels).toEqual(['1,25 km', '100 m']);
  app.record('km', s.labels);
});

test('Formate: ab 1 ha in Hektar „1,50 ha“', at([75, 50], 17.6), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.tool('measure');
  const rect = [[0, 0], [150, 0], [150, 100], [0, 100]];
  await measurePath(app, expect, rect);
  await clickM(app, 0, 0, 3, 3);
  const s = await state(app);
  expect(s.result.closed).toBe(true);
  expect(s.areaValue, 'Fläche data-value').toBeCloseTo(15000, 5);
  expect(s.area).toBe('Fläche 1,50 ha');
  expect(s.value, 'Umfang').toBeCloseTo(500, 0.2);
  expect(s.length).toBe('500 m');
  expect(s.labels).toEqual(['150 m', '100 m', '150 m', '100 m']);
  app.record('ha', s.area);
});

/** Messung über „Neu“ leeren */
async function newMeasure(app) {
  await app.page.click('[data-action="measure-new"]');
  await app.settled();
}

// ---------------------------------------------------------------- kein Eingriff

test('Messen greift nicht ins Projekt ein und wählt keine Straßen', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  await app.draw([[-30, 20], [130, 20]]);
  expect((await app.counts()).roads, 'Straße gezeichnet').toBe(1);
  await app.key('Escape');
  const before = await footprint(app);
  expect(before.save).toBe('saved');
  expect(before.undo, 'ein Schritt fürs Zeichnen').toBe(1);
  const counts0 = await app.counts();

  await app.tool('measure');
  // Klick mitten auf die Straße: Punkt, keine Auswahl
  await clickM(app, 30, 20);
  expect(await editorSel(app), 'keine Auswahl').toEqual({ road: null, node: null });
  await clickM(app, 100, 0);
  await clickM(app, 100, 50);
  await clickM(app, 30, 20, 3, 3);
  let s = await state(app);
  expect(s.result.closed, 'Fläche über der Straße').toBe(true);
  await app.key('Enter');
  await dblM(app, 0, 0);
  await clickM(app, 100, 0);
  await app.key('Backspace');
  await newMeasure(app);
  await clickM(app, -30, 20);
  await clickM(app, 130, 20);
  await app.key('Enter');
  expect(await editorSel(app), 'weiterhin keine Auswahl').toEqual({ road: null, node: null });
  const dock = await app.ev(() => document.getElementById('dock').children.length);
  expect(dock, 'kein Bearbeitungsfenster').toBe(0);

  const after = await footprint(app);
  expect(after.doc === before.doc, 'Projekt unverändert').toBeTruthy();
  expect(after.undo, 'kein Rückgängig-Schritt').toBe(before.undo);
  expect(after.redo, 'Wiederholen unverändert').toBe(before.redo);
  expect(after.save, 'Speicherstand').toBe('saved');
  expect(await app.counts(), 'Netz unverändert').toEqual(counts0);

  // Strg+Z nimmt die Straße zurück, nicht die Messung
  s = await state(app);
  await app.key('Escape');
  await app.undo();
  expect((await app.counts()).roads, 'Rückgängig betrifft das Zeichnen').toBe(0);
  await app.expectHealthy();
  app.record('kein-eingriff', s.result.points);
});

// ---------------------------------------------------------------- Verlassen

const LEAVE = [
  ['M', async (app) => app.key('m'), 'select'],
  ['V', async (app) => app.key('v'), 'select'],
  ['Esc', async (app) => app.key('Escape'), 'select'],
  ['D', async (app) => app.key('d'), 'draw'],
  ['Dock Abschnitt', async (app) => (await app.page.click('[data-tool="section"]'), app.settled()), 'section'],
  ['Dock Auswählen', async (app) => (await app.page.click('[data-tool="select"]'), app.settled()), 'select'],
];

test('Werkzeug verlassen (M, V, Esc, anderes Werkzeug): Messung und Box weg, neu leer', at([50, 25]), async ({ app, page, expect }) => {
  await alignView(app, expect);
  const box = page.locator('[data-dialog="measure"]');
  const seen = [];
  for (const [how, leave, mode] of LEAVE) {
    await app.tool('measure');
    await measurePath(app, expect, TRIANGLE);
    await hover(app, 50, 60);
    expect((await state(app)).previews.length, `${how}: Vorschau vorher`).toBe(1);
    await leave(app);
    expect(await app.mode(), `${how}: Modus`).toBe(mode);
    const s = await state(app);
    expect(s.pts.length, `${how}: Punkte weg`).toBe(0);
    expect(s.features, `${how}: Kartenquelle leer`).toBe(0);
    expect(s.hidden, `${how}: Box versteckt`).toBe(true);
    expect(await box.isVisible(), `${how}: Box unsichtbar`).toBe(false);
    const drawn = await app.ev(() => window.__streetlab.map.queryRenderedFeatures({ layers: ['draft-measure-line', 'draft-measure-points', 'draft-measure-preview'] }).length);
    expect(drawn, `${how}: nichts mehr dargestellt`).toBe(0);
    // Maus und Klick außerhalb des Messens zeichnen nichts
    await hover(app, 20, 30);
    expect((await state(app)).features, `${how}: Maus zeichnet nichts`).toBe(0);
    if (mode === 'draw') expect(await dblZoomOn(app), `${how}: Doppelklick-Zoom aus im Zeichnen`).toBe(false);
    else expect(await dblZoomOn(app), `${how}: Doppelklick-Zoom wieder an`).toBe(true);

    // erneut betreten: leer
    await app.tool('measure');
    const r = await state(app);
    expect(r.pts.length, `${how}: neu leer`).toBe(0);
    expect(r.length, `${how}: neu „Ersten Punkt setzen“`).toBe('Ersten Punkt setzen');
    expect(r.info).toBe('');
    expect(r.features).toBe(0);
    expect(await box.isVisible(), `${how}: Box wieder da`).toBe(true);
    await app.key('Escape');
    seen.push(`${how}:${mode}`);
  }
  expect((await app.counts()).roads, 'keine Straße entstanden').toBe(0);
  app.record('verlassen', seen);
});

test('Enter im Messmodus beendet nur die Messung, legt keine Straße an', at([50, 25]), async ({ app, expect }) => {
  await alignView(app, expect);
  // Zeichnen begonnen, dann zum Messen gewechselt
  await app.tool('draw');
  await clickM(app, -50, -20);
  await clickM(app, 50, -20);
  await app.tool('measure');
  await measurePath(app, expect, TRIANGLE);
  await app.key('Enter');
  const s = await state(app);
  expect(s.result.done, 'Messung beendet').toBe(true);
  expect(await app.mode(), 'bleibt im Messen').toBe('measure');
  expect(await app.counts(), 'keine Straße').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await app.ev(() => window.__streetlab.store.undoStack.length), 'kein Rückgängig-Schritt').toBe(0);
  // zweites Enter: nichts Neues
  await app.key('Enter');
  expect(await app.counts(), 'zweites Enter').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect((await state(app)).pts.length).toBe(3);
  // zurück im Zeichnen: alter Entwurf verworfen
  await app.tool('draw');
  await app.key('Enter');
  expect((await app.counts()).roads, 'Entwurf vom Zeichnen verworfen').toBe(0);
  expect(await app.mode()).toBe('select');
  await app.expectHealthy();
  app.record('enter-keine-strasse', s.info);
});
