// Projektwechsel, Neues Projekt und Hochladen bei aktivem Werkzeug oder laufendem Vorgang.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, hashSeed, ll, test } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';

// ---------------------------------------------------------------- Szenen

/** Streifen mit festen IDs je Straße */
const strips = (p, defs) => defs.map(([type, width, dir = 1], i) => ({ id: `${p}-${i}`, type, width, dir, lineRight: 'auto' }));
const wohn = (p) => strips(p, [['sidewalk', 2.5], ['parking', 2], ['drive', 3, -1], ['drive', 3, 1], ['parking', 2], ['sidewalk', 2.5]]);
const allee = (p) => strips(p, [['sidewalk', 3], ['green', 2.5], ['drive', 3.25, -1], ['median', 3], ['drive', 3.25, 1], ['green', 2.5], ['sidewalk', 3]]);
const road = (id, name, pts, profile, extra = {}) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: true, ...extra });
const scene = (name, roads, [cx, cy] = [0, 0], zoom = 17.6) => ({ version: 1, name, basemap: 'none', view: { center: ll(cx, cy), zoom }, roads });

/** A: Kreuzung mit vier Armen */
const PA = () => scene('Projekt A', [road('ow', 'Hauptstraße', [[-60, 0], [0, 0], [60, 0]], wohn('ow')), road('ns', 'Querweg', [[0, -60], [0, 0], [0, 60]], wohn('ns'))]);
/** B: zwei parallele Straßen, weit weg von den Klickpunkten */
const PB = () => scene('Projekt B', [road('bg', 'Bergstraße', [[-70, 45], [70, 45]], wohn('bg')), road('tl', 'Talweg', [[-70, -45], [70, -45]], wohn('tl'))]);
/** T: Straße mit Querschnittswechsel (Verziehung bei x = 0) */
const PT = () => scene('Projekt T', [road('la', 'Lindenallee', [[-75, 0], [0, 0], [75, 0]], wohn('la'), { sections: [{ index: 1, profile: allee('lb') }] })]);

// ---------------------------------------------------------------- Hilfen

/**
 * Sammelnde Erwartungen: jede Abweichung wird gemerkt, done() meldet alle auf einmal
 * (zeigt bei einem Fehler der App die ganze Wirkung, nicht nur die erste).
 */
function softly(expect) {
  const fails = [];
  const wrap = (o) => Object.fromEntries(Object.entries(o).filter(([, f]) => typeof f === 'function').map(([k, f]) => [k, (...a) => {
    try {
      f(...a);
    } catch (e) {
      fails.push(e.message.replace(/\s+/g, ' '));
    }
  }]));
  const x = (actual, note) => {
    const e = expect(actual, note);
    return Object.assign(wrap(e), { not: wrap(e.not) });
  };
  x.fails = fails;
  x.done = () => {
    if (fails.length) throw new Error(`${fails.length} Abweichung${fails.length > 1 ? 'en' : ''}: ${fails.join(' · ')}`);
  };
  return x;
}

/** Werte mit sortierten Schlüsseln (Vergleich unabhängig von der Reihenfolge) */
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const netOf = async (app) => JSON.stringify(canon((await app.project()).net));
/** kurze Beschreibung eines Netzes für Meldungen */
const netSummary = (json) => {
  if (!json) return 'nichts';
  const n = JSON.parse(json);
  const names = [...new Set(Object.values(n.corridors).map((c) => c.name))].sort();
  return `${Object.keys(n.corridors).length} Straßenzüge [${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''}]`;
};
/** Netz gleich dem erwarteten (Meldung mit Kurzfassung) */
const sameNet = (x, actual, expected, note) => x(actual === expected ? 'gleich' : `${netSummary(actual)} statt ${netSummary(expected)}`, note).toBe('gleich');

/** gespeicherter Stand eines Projekts im Browser (Netz, Name) */
const stored = (app, id) =>
  app
    .ev(async (id) => {
      const raw = await window.__streetlab.store.lib.readDoc(id);
      if (raw === undefined) return null;
      const d = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return { name: d.name, net: d.net };
    }, id)
    .then((d) => d && { name: d.name, net: JSON.stringify(canon(d.net)) });

const sleep = (app, ms) => app.ev((ms) => new Promise((r) => setTimeout(r, ms)), ms);

/** weiteres Projekt anlegen, danach zurück zum aktuellen; gibt die ID zurück */
const addProject = async (app, raw) => {
  const id = await app.ev(async (raw) => {
    const s = window.__streetlab.store;
    const back = s.projectId;
    await s.importDoc(raw, raw.name);
    const id = s.projectId;
    await s.openProject(back);
    return id;
  }, raw);
  await app.settled();
  return id;
};

/** Kopie des aktuellen Projekts (gleiche IDs) unter anderem Namen */
const copyProject = async (app, name) => {
  const id = await app.ev(async (name) => {
    const s = window.__streetlab.store;
    const back = s.projectId;
    const d = JSON.parse(s.exportJson());
    d.name = name;
    await s.importDoc(d, name);
    const id = s.projectId;
    await s.openProject(back);
    return id;
  }, name);
  await app.settled();
  return id;
};

const projectId = (app) => app.ev(() => window.__streetlab.store.projectId);

/** Palette öffnen und suchen */
async function paletteSearch(app, query) {
  await app.page.keyboard.press('Control+k');
  await app.page.waitForSelector('[data-dialog=palette]:not([hidden])');
  await app.page.keyboard.type(query);
}

/** Palette öffnen, suchen, Befehl ausführen */
async function palette(app, query, command) {
  await paletteSearch(app, query);
  const item = app.page.locator(`[data-dialog=palette] [data-command="${command}"]`);
  await item.waitFor({ timeout: 3000 });
  await item.click();
}

/** anderes Projekt über die Palette öffnen und warten */
async function openViaPalette(app, expect, id) {
  await palette(app, 'Projekt öffnen', `project-open-${id}`);
  await expect.poll(async () => (await projectId(app)) === id, { message: `Projekt ${id} geöffnet` });
  await app.settled();
}

/** „Neues Projekt“ über die Palette; gibt die neue ID zurück */
async function newViaPalette(app, expect) {
  const before = await projectId(app);
  await palette(app, 'Neues Projekt', 'project-new');
  const id = await expect.poll(async () => {
    const id = await projectId(app);
    return id !== before ? id : false;
  }, { message: 'neues Projekt geöffnet' });
  await app.settled();
  return id;
}

/** Projektdatei über die Palette hochladen (Dateidialog) */
async function uploadViaPalette(app, expect, name, content) {
  const before = await projectId(app);
  await paletteSearch(app, 'hochladen');
  const item = app.page.locator('[data-dialog=palette] [data-command="project-upload"]');
  await item.waitFor({ timeout: 3000 });
  const [chooser] = await Promise.all([app.page.waitForEvent('filechooser', { timeout: 5000 }), item.click()]);
  await chooser.setFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(content)) });
  const id = await expect.poll(async () => {
    const id = await projectId(app);
    return id !== before ? id : false;
  }, { message: 'hochgeladenes Projekt geöffnet' });
  await app.settled();
  return id;
}

/** Stand von Editor, Dock, Hinweis und Überlagerungen */
const ui = (app) =>
  app.ev(() => {
    const s = window.__streetlab;
    const e = s.editor;
    const hint = document.querySelector('.mode-hint');
    const feats = (id) => s.map.getSource(id)?._data?.features ?? [];
    const overlays = {};
    for (const id of ['draft-surfaces', 'draft-markings', 'affected', 'edit-line', 'edit-vertices', 'edit-midpoints', 'width-handles', 'lane-links', 'lane-ends', 'brush', 'import-box', 'import-tiles'])
      overlays[id] = feats(id).length;
    const draftFeats = feats('draft');
    return {
      mode: e.mode,
      hintMode: hint?.dataset.mode ?? null,
      hintShown: !!hint?.classList.contains('show'),
      hintTitle: hint?.classList.contains('show') ? (hint.querySelector('.mh-text b')?.textContent ?? null) : null,
      pressed: [...document.querySelectorAll('[data-tool][aria-pressed="true"]')].map((b) => b.dataset.tool),
      sel: e.selectedId,
      selExists: !e.selectedId || !!s.store.road(e.selectedId),
      node: e.selectedNode,
      strip: e.selectedStrip,
      laneEdit: e.laneEdit,
      lane: e.selectedLane,
      transitionEdit: e.transitionEdit,
      draftPts: e.draft.length,
      curve: !!e.curve,
      draftRoad: !!e.draftRoad(),
      draftLines: draftFeats.filter((f) => f.geometry.type === 'LineString').length,
      overlays,
      dock: document.getElementById('dock').innerHTML,
      dockKicker: document.querySelector('#dock .me-head .kicker')?.textContent ?? null,
      dialog: document.querySelector('#dock [data-dialog]')?.dataset.dialog ?? null,
      inspector: document.querySelector('#panel .inspector-head .kicker')?.textContent?.trim() ?? null,
      canUndo: s.store.canUndo,
      canRedo: s.store.canRedo,
      id: s.store.projectId,
      name: s.store.project.name,
      title: document.querySelector('.tb-project')?.textContent ?? null,
    };
  });

/** Hinweis, Dock und Projektname passen zum Editor */
function expectConsistent(u, x, note = '') {
  x(u.hintMode, `${note}Modus-Hinweis gehört zum Modus ${u.mode}`).toBe(u.mode);
  x(u.hintShown, `${note}Modus-Hinweis sichtbar nur bei Werkzeug`).toBe(u.mode !== 'select');
  x(u.pressed, `${note}Dock: genau das aktive Werkzeug gedrückt`).toEqual([u.mode]);
  x(u.selExists, `${note}Auswahl ${u.sel} existiert`).toBe(true);
  x(u.title, `${note}Projektname oben`).toBe(u.name);
  x(u.draftLines, `${note}Entwurfslinie nur mit Entwurf`).toBe(u.draftRoad ? 1 : 0);
}

/** Kartenfenster als kurzer Text für Meldungen */
const dockText = (u) => (u.dock ? `offen (${u.dialog ?? u.dockKicker ?? 'Inhalt'})` : 'zu');

/** Straßenzüge, die durch einen der Punkte (m) laufen */
const roadsThrough = async (app, pts, tol = 1.5) => {
  const rs = await app.corridors();
  return rs.filter((r) => pts.some(([x, y]) => r.points.some(([px, py]) => Math.hypot(px - x, py - y) < tol))).map((r) => r.name);
};

/**
 * Abschluss jedes Falls: Rückgängig leer, Neuladen, aktuelles und andere Projekte wie erwartet,
 * Netz und Darstellung gesund, keine Fehler.
 */
async function finish(app, x, { current, others = [] }) {
  x(await app.ev(() => window.__streetlab.store.canUndo), 'Rückgängig-Stapel leer').toBe(false);
  await app.reload();
  x(await projectId(app), 'nach Neuladen aktuelles Projekt').toBe(current.id);
  sameNet(x, await netOf(app), current.net, 'aktuelles Projekt nach Neuladen');
  if (current.name) x((await app.project()).name, 'Name nach Neuladen').toBe(current.name);
  for (const o of others) sameNet(x, (await stored(app, o.id))?.net, o.net, `Projekt „${o.label}“ nach Neuladen gespeichert`);
  x(await app.ev(() => window.__streetlab.store.canUndo), 'nach Neuladen Rückgängig leer').toBe(false);
  try {
    await app.expectHealthy('nach Neuladen: ');
  } catch (e) {
    x.fails.push(e.message.replace(/\s+/g, ' '));
  }
  x.done();
}

// ---------------------------------------------------------------- Bestand übernehmen (wie osm-import)

let fixIdx = null;
const fixtures = () => {
  if (fixIdx) return fixIdx;
  const elements = [];
  for (const f of ['osm-stuttgart.json', 'osm-echterdingen.json', 'osm-wilhelma.json'])
    elements.push(...JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8')).elements);
  return (fixIdx = indexData({ elements }));
};
const answer = (route) => {
  const box = boxOfQuery(route.request().postData());
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(box ? overpass(fixtures(), box) : { elements: [] }) });
};
/** Sammelpause der App plus Spielraum */
const PACE_MS = 2700;

/** fester Zufall im Rechner, je Kachel einzeln übernehmen, Antworten anhaltbar */
async function importSetup(page, app, name) {
  let n = 0;
  await page.route(/\/src\/osmworker\.ts/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.text();
      const seed = (hashSeed(name) + 7919 * ++n) >>> 0;
      const prelude = `{let a=${seed};Math.random=()=>{a=(a+0x6d2b79f5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}\n`;
      await route.fulfill({ response: res, body: prelude + body });
    } catch {
      /* Seite geschlossen */
    }
  });
  await app.ev((PACE_MS) => {
    const w = window;
    const W = w.Worker;
    w.Worker = class extends W {
      constructor(url, o) {
        super(url, o);
        if (!String(url).includes('osmworker')) return;
        this.__q = Promise.resolve();
        this.__open = 0;
        this.__last = 0;
        this.addEventListener('message', () => {
          this.__open--;
          this.__last = performance.now();
        });
      }
      postMessage(m, t) {
        if (this.__q === undefined || (m?.type !== 'tile' && m?.type !== 'finish')) return super.postMessage(m, t);
        this.__q = this.__q.then(async () => {
          while (m.type === 'tile' && (this.__open > 0 || (this.__last && performance.now() - this.__last < PACE_MS))) await new Promise((r) => setTimeout(r, 25));
          this.__open++;
          super.postMessage(m, t);
        });
      }
    };
  }, PACE_MS);
  const io = {
    count: 0,
    respond: null,
    _waiting: [],
    hold(route) {
      return new Promise((r) => this._waiting.push(r)).then(() => answer(route));
    },
    release() {
      for (const r of this._waiting.splice(0)) r();
    },
  };
  app.net.onOverpass = async (route) => {
    const nr = io.count++;
    const own = io.respond?.(route, nr);
    if (own) return own;
    return answer(route);
  };
  return io;
}

/** Lasso als Kreis (Meter), Karte vorher passend gesetzt */
async function lasso(app, cx, cy, r, n = 48) {
  const zoom = +(17.6 - Math.log2(r / (250 * 0.26))).toFixed(2);
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(cx, cy), zoom]);
  await app.settled();
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const a = (k / n) * 2 * Math.PI;
    pts.push(await app.px(cx + r * Math.cos(a), cy + r * Math.sin(a)));
  }
  const { page } = app;
  await page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
  await page.mouse.down();
  for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 2 });
  await page.mouse.up();
}

const waitFor = (app, fn, arg, message, timeout = 40000) =>
  app.page.waitForFunction(fn, arg, { timeout, polling: 50 }).catch((e) => {
    throw new Error(`${message}: ${e.message.split('\n')[0]}`);
  });

/** Lasso über vier Kacheln (wie osm-import) */
const C4 = [241, -195, 150];

test('Wechsel: Import läuft (2 von 4 Kacheln), Strg+K öffnet anderes Projekt – keine Kacheln im neuen, Fortschritt und Raster weg', { timeout: 150000, project: scene('Projekt A', []) }, async ({ page, app, expect }) => {
  const x = softly(expect);
  const A = await projectId(app);
  const B = await addProject(app, PB());
  const netB = (await stored(app, B)).net;
  const io = await importSetup(page, app, 'wechsel-import');
  io.respond = (route, nr) => (nr === 2 ? io.hold(route) : null);
  await app.tool('import');
  await lasso(app, ...C4);
  await page.waitForSelector('[data-dialog="osm-import"]');
  await page.click('[data-action="osm-run"]');
  await waitFor(app, () => (window.__streetlab.map.getSource('import-tiles')._data?.features ?? []).map((f) => f.properties.state).join(',') === 'done,done,load,wait', null, 'Kacheln done,done,load,wait');
  await waitFor(app, () => window.__streetlab.importer.job?.committed, null, 'erste Kacheln übernommen');
  await app.settled();
  const part = (await app.counts()).corridors;
  expect(part, 'zwei Kacheln schon übernommen').toBeGreaterThan(0);
  expect(await page.locator('[data-dialog="osm-progress"]').count(), 'Fortschritt sichtbar').toBe(1);
  const netA = await netOf(app);

  // anderes Projekt mitten im Import über Strg+K öffnen
  await openViaPalette(app, expect, B);
  let u = await ui(app);
  x(u.name, 'Name B').toBe('Projekt B');
  x(dockText(u), 'Fortschrittsfenster nach dem Wechsel').toBe('zu');
  x(u.overlays['import-tiles'], 'Kachelraster nach dem Wechsel').toBe(0);
  x(u.overlays['import-box'], 'Lasso nach dem Wechsel').toBe(0);
  sameNet(x, await netOf(app), netB, 'B sofort nach dem Wechsel wie gespeichert');
  expectConsistent(u, x, 'nach Wechsel: ');

  // zurückgehaltene Antwort freigeben: nichts darf in B landen
  io.release();
  await expect.poll(async () => !(await app.ev(() => window.__streetlab.importer.busy)), { timeout: 60000, message: 'Import beendet oder angehalten' });
  await sleep(app, PACE_MS + 500);
  await app.settled();
  sameNet(x, await netOf(app), netB, 'nach Freigabe keine Kacheln im neuen Projekt');
  sameNet(x, (await stored(app, A))?.net, netA, 'A enthält genau das bis zum Wechsel Übernommene');
  u = await ui(app);
  x(dockText(u), 'Import-Fenster im neuen Projekt nach Freigabe').toBe('zu');
  x(u.overlays['import-tiles'], 'Raster nach Freigabe').toBe(0);
  expectConsistent(u, x, 'nach Freigabe: ');
  app.record('import', { part });
  await finish(app, x, { current: { id: B, net: netB, name: 'Projekt B' }, others: [{ id: A, net: netA, label: 'A' }] });
});

// ---------------------------------------------------------------- Zeichnen und Kurve

const DRAFT = [[-45, 25], [-15, 32]];
const HOVER = [-5, 40];
/** nächster Klick im neuen Projekt (frei): Zeichnen beliebig, Kurve vor dem alten Anfang (60, 0) */
const NEXT = { draw: [40, -25], curve: [95, 25] };

for (const tool of ['draw', 'curve'])
  for (const how of ['open', 'new'])
    test(`Wechsel: ${tool === 'draw' ? 'Zeichnen mit zwei Entwurfspunkten' : 'Kurve mit Anfang'}, Palette ${how === 'open' ? 'öffnet anderes Projekt' : '„Neues Projekt“'} – kein Entwurf, nächster Klick ohne alte Punkte`, { project: PA() }, async ({ page, app, expect }) => {
      const x = softly(expect);
      const A = await projectId(app);
      const netA = await netOf(app);
      const B = how === 'open' ? await addProject(app, PB()) : null;
      const netB = B ? (await stored(app, B)).net : null;
      let old;
      if (tool === 'draw') {
        await app.tool('draw');
        for (const p of DRAFT) await app.click(...p);
        await app.move(...HOVER);
        old = [...DRAFT];
      } else {
        // Anfang am Straßenende: Richtung steht, der nächste Klick baut den Bogen
        await app.tool('curve');
        await app.click(60, 0);
        await app.move(90, 18);
        old = [[60, 0]];
      }
      await app.settled();
      let u = await ui(app);
      expect([u.mode, u.draftRoad, u.draftLines], 'Entwurf mit Vorschau vor dem Wechsel').toEqual([tool, true, 1]);
      expect(u.overlays['draft-surfaces'], 'Vorschau-Fläche vor dem Wechsel').toBeGreaterThan(0);

      const target = how === 'open' ? (await openViaPalette(app, expect, B), B) : await newViaPalette(app, expect);
      u = await ui(app);
      x(u.name, 'Projektname').toBe(how === 'open' ? 'Projekt B' : 'Neues Projekt');
      x(u.draftPts, 'Entwurfspunkte im neuen Projekt').toBe(0);
      x(u.curve, 'Kurvenanfang im neuen Projekt').toBe(false);
      x(u.draftRoad, 'Entwurfsstraße im neuen Projekt').toBe(false);
      x(u.overlays['draft-surfaces'] + u.overlays['draft-markings'], 'Vorschau-Fläche im neuen Projekt').toBe(0);
      x(u.canUndo, 'Rückgängig leer').toBe(false);
      expectConsistent(u, x, 'nach Wechsel: ');
      const netT = await netOf(app);
      if (B) sameNet(x, netT, netB, 'B nach dem Wechsel wie gespeichert');
      else x(netSummary(netT), 'neues Projekt leer').toBe('0 Straßenzüge []');

      // nächster Klick und Enter: keine Straße aus alten Punkten
      await app.click(...NEXT[tool]);
      await page.keyboard.press('Enter');
      await app.settled();
      x(await roadsThrough(app, old), 'Straßen durch die alten Punkte nach Klick + Enter').toEqual([]);
      sameNet(x, await netOf(app), netT, 'Netz im neuen Projekt nach Klick + Enter');
      expectConsistent(await ui(app), x, 'nach Klick: ');
      await app.key('Escape');
      x((await ui(app)).mode, 'Esc: Auswählen').toBe('select');
      await finish(app, x, {
        current: { id: target, net: netT },
        others: [{ id: A, net: netA, label: 'A' }],
      });
    });

// ---------------------------------------------------------------- Messen

test('Wechsel: Messen mit drei Punkten, Palette öffnet anderes Projekt – Messung weg oder unverändert, Netz unberührt', { project: PA() }, async ({ page, app, expect }) => {
  const x = softly(expect);
  const A = await projectId(app);
  const netA = await netOf(app);
  const B = await addProject(app, PB());
  const netB = (await stored(app, B)).net;
  await app.tool('measure');
  for (const p of [[-40, 20], [20, 30], [30, -25]]) await app.click(...p);
  await page.keyboard.press('Enter');
  await app.settled();
  const meas = () =>
    app.ev(() => {
      const m = window.__streetlab.measure;
      const box = document.querySelector('[data-dialog=measure]');
      return { result: m.result, hidden: box.hidden, len: box.querySelector('[data-measure=length]').textContent, feats: (window.__streetlab.map.getSource('measure')._data?.features ?? []).length };
    });
  const before = await meas();
  expect([before.result.points, before.result.done, before.hidden], 'Messung abgeschlossen sichtbar').toEqual([3, true, false]);
  expect(before.feats, 'Messung in der Karte').toBeGreaterThan(0);

  await openViaPalette(app, expect, B);
  const after = await meas();
  const gone = after.result.points === 0 && after.feats === 0;
  const same = JSON.stringify(after) === JSON.stringify(before);
  x(gone || same, `Messung weg oder unverändert (${JSON.stringify(after)})`).toBe(true);
  if (gone) x(after.hidden, 'Messung weg: Box nur im Messen sichtbar').toBe((await app.mode()) !== 'measure');
  sameNet(x, await netOf(app), netB, 'B nach dem Wechsel');
  const u = await ui(app);
  expectConsistent(u, x, 'nach Wechsel: ');
  x(u.canUndo, 'Rückgängig leer').toBe(false);

  // weiterer Klick und Enter im neuen Projekt: misst höchstens, baut nichts
  await app.click(-30, -10);
  await page.keyboard.press('Enter');
  await app.settled();
  sameNet(x, await netOf(app), netB, 'B nach Klick + Enter');
  await app.key('Escape');
  const esc = await meas();
  x([esc.result.points, esc.feats, esc.hidden], 'Esc: Messung weg, Box zu').toEqual([0, 0, true]);
  x(await app.mode(), 'Esc: Auswählen').toBe('select');
  app.record('messen', { len: before.len, gone });
  await finish(app, x, { current: { id: B, net: netB }, others: [{ id: A, net: netA, label: 'A' }] });
});

// ---------------------------------------------------------------- Spurbearbeitung, Verziehung

const kicker = (page) => page.locator('#dock .me-head .kicker').textContent({ timeout: 1000 }).catch(() => null);

for (const target of ['anderes', 'Kopie'])
  test(`Wechsel: Spurbearbeitung im Kartenfenster offen, Palette öffnet ${target === 'Kopie' ? 'Kopie mit gleichen IDs' : 'anderes Projekt'} – Fenster zu, keine Overlays, Esc normal`, { project: PA() }, async ({ page, app, expect }) => {
    const x = softly(expect);
    const A = await projectId(app);
    const netA = await netOf(app);
    const B = target === 'Kopie' ? await copyProject(app, 'Kopie A') : await addProject(app, PB());
    const netB = (await stored(app, B)).net;
    await app.click(0, 0);
    await app.settled();
    await expect.poll(async () => (await kicker(page)) === 'Knotenpunkt', { message: 'Kartenfenster Knotenpunkt' });
    await page.locator('#dock .me > button.btn').click();
    await app.settled();
    let u = await ui(app);
    expect([u.laneEdit, !!u.node], 'Spurbearbeitung an').toEqual([true, true]);
    expect(u.overlays['lane-links'], 'Spurverbindungen sichtbar').toBeGreaterThan(0);

    await openViaPalette(app, expect, B);
    u = await ui(app);
    x(dockText(u), 'Kartenfenster nach dem Wechsel').toBe('zu');
    x([u.laneEdit, u.node, u.lane, u.sel, u.transitionEdit], 'Spurbearbeitung und Auswahl aus').toEqual([false, null, null, null, null]);
    x(['lane-links', 'lane-ends', 'edit-line', 'edit-vertices', 'edit-midpoints', 'width-handles', 'affected'].map((k) => u.overlays[k]), 'Overlays des alten Projekts').toEqual([0, 0, 0, 0, 0, 0, 0]);
    x(u.inspector, 'Inspektor zeigt das Projekt').toBe('Projekt');
    x(u.canUndo, 'Rückgängig leer').toBe(false);
    expectConsistent(u, x, 'nach Wechsel: ');
    await app.key('Escape');
    u = await ui(app);
    x([u.mode, dockText(u), u.laneEdit, u.node], 'Esc wirkt normal').toEqual(['select', 'zu', false, null]);
    sameNet(x, await netOf(app), netB, 'B nach dem Wechsel');
    await finish(app, x, { current: { id: B, net: netB }, others: [{ id: A, net: netA, label: 'A' }] });
  });

for (const target of ['anderes', 'Kopie'])
  test(`Wechsel: Verziehung „In der Karte verbinden“ offen, Palette öffnet ${target === 'Kopie' ? 'Kopie mit gleichen IDs' : 'anderes Projekt'} – Fenster zu, keine Spurenden, Esc normal`, { project: PT() }, async ({ page, app, expect }) => {
    const x = softly(expect);
    const A = await projectId(app);
    const netA = await netOf(app);
    const B = target === 'Kopie' ? await copyProject(app, 'Kopie T') : await addProject(app, PB());
    const netB = (await stored(app, B)).net;
    await app.click(3, -1.5);
    await app.settled();
    await expect.poll(async () => (await kicker(page)) === 'Verziehung', { message: 'Kartenfenster Verziehung' });
    await page.click('#dock [data-action="transition-edit"]');
    await app.settled();
    expect(!!(await ui(app)).transitionEdit, 'Verbinden aktiv').toBe(true);
    await expect.poll(async () => (await ui(app)).overlays['lane-ends'] > 0, { message: 'Spurenden sichtbar' });

    await openViaPalette(app, expect, B);
    let u = await ui(app);
    x(dockText(u), 'Kartenfenster nach dem Wechsel').toBe('zu');
    x([u.transitionEdit, u.lane, u.sel, u.node, u.laneEdit], 'Verbinden und Auswahl aus').toEqual([null, null, null, null, false]);
    x(['lane-ends', 'lane-links', 'edit-line', 'width-handles'].map((k) => u.overlays[k]), 'Spurenden und Griffe des alten Projekts').toEqual([0, 0, 0, 0]);
    x(u.inspector, 'Inspektor zeigt das Projekt').toBe('Projekt');
    x(u.canUndo, 'Rückgängig leer').toBe(false);
    expectConsistent(u, x, 'nach Wechsel: ');
    await app.key('Escape');
    u = await ui(app);
    x([u.mode, dockText(u), u.transitionEdit, u.sel], 'Esc wirkt normal').toEqual(['select', 'zu', null, null]);
    sameNet(x, await netOf(app), netB, 'B nach dem Wechsel');
    await finish(app, x, { current: { id: B, net: netB }, others: [{ id: A, net: netA, label: 'A' }] });
  });

// ---------------------------------------------------------------- Videoaufnahme

test('Wechsel: Videoaufnahme läuft, Palette öffnet anderes Projekt – Aufnahme läuft weiter oder endet mit Datei, Statusleiste stimmt', { project: PA() }, async ({ page, app, expect }) => {
  const x = softly(expect);
  const A = await projectId(app);
  const netA = await netOf(app);
  const B = await addProject(app, PB());
  const netB = (await stored(app, B)).net;
  // feste Aufnahme: liefert beim Beenden ein Stück Daten; Downloads werden mitgeschrieben
  await app.ev(() => {
    window.MediaRecorder = class {
      static isTypeSupported(t) {
        return t === 'video/webm;codecs=vp8';
      }
      constructor(stream) {
        this.stream = stream;
        this.state = 'inactive';
      }
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob(['webm-e2e'], { type: 'video/webm' }) });
          this.onstop?.();
        }, 0);
      }
    };
    window.__files = [];
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__files.push(this.download);
    };
  });
  const rec = page.locator('#statusbar [data-status=rec]');
  const recState = () => app.ev(() => window.__streetlab.recorder.recording);
  await palette(app, 'Video aufnehmen', 'record');
  await app.settled();
  expect(await recState(), 'Aufnahme läuft').toBe(true);
  expect(await rec.isVisible(), 'Statusleiste zeigt die Aufnahme').toBe(true);

  await openViaPalette(app, expect, B);
  const running = await recState();
  const files = await app.ev(() => [...window.__files]);
  x(running || files.length === 1, `Aufnahme läuft weiter oder endete mit Datei (${files})`).toBe(true);
  x(await rec.isVisible(), 'Statusleisten-Anzeige folgt der Aufnahme').toBe(running);
  if (running) x((await rec.textContent()).replace(/\s/g, ''), 'Anzeige mit Laufzeit').toMatch(/^Aufnahme\d+:\d\dKlickbeendet$/);
  // Palette bietet passend Start bzw. Beenden an
  await paletteSearch(app, 'Aufnahme');
  const ids = await page.$$eval('[data-dialog=palette] [data-command]', (l) => l.map((e) => e.dataset.command));
  await page.keyboard.press('Escape');
  x(ids.includes('record-stop'), 'Palette: Beenden nur bei laufender Aufnahme').toBe(running);
  sameNet(x, await netOf(app), netB, 'B nach dem Wechsel');
  expectConsistent(await ui(app), x, 'nach Wechsel: ');

  if (running) {
    await rec.click();
    await expect.poll(async () => (await app.ev(() => window.__files.length)) === 1, { message: 'Datei gespeichert' });
    await app.settled();
  }
  const [name] = await app.ev(() => window.__files);
  x(name, 'Datei nach dem Projektnamen (feste Uhr)').toMatch(/^Projekt (A|B)-2026-07-15-10\d\d\.webm$/);
  x(await recState(), 'Aufnahme beendet').toBe(false);
  x(await rec.isVisible(), 'Anzeige weg').toBe(false);
  app.record('video', { running, name: String(name).replace(/-\d{4}\.webm$/, '') });
  await finish(app, x, { current: { id: B, net: netB }, others: [{ id: A, net: netA, label: 'A' }] });
});

// ---------------------------------------------------------------- Hochladen und Ersetzen bei aktivem Werkzeug

/** Werkzeug mit laufendem Vorgang: Entwurf, Kurvenanfang bzw. gezogener Abschnitt */
async function busyTool(app, tool, expect, { roadEnd, along }) {
  if (tool === 'draw') {
    await app.tool('draw');
    for (const p of DRAFT) await app.click(...p);
    await app.move(...HOVER);
    await app.settled();
    return DRAFT;
  }
  if (tool === 'curve') {
    await app.tool('curve');
    await app.click(...roadEnd);
    await app.move(roadEnd[0] + 30, roadEnd[1] + 15);
    await app.settled();
    return [roadEnd];
  }
  await app.tool('section');
  await app.drag(along[0], along[1]);
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Abschnitt gezogen: Straße gewählt').toBeTruthy();
  return [];
}

const TOOL_NAME = { draw: 'Zeichnen', curve: 'Kurve', section: 'Abschnitt ziehen' };
const HINT_TITLE = { draw: 'Straße zeichnen', curve: 'Kurve', section: 'Abschnitt ziehen' };

for (const tool of ['draw', 'curve', 'section'])
  test(`Hochladen bei aktivem Werkzeug „${TOOL_NAME[tool]}“: Hinweis, Dock und Editor konsistent, kein alter Entwurf`, { project: PA() }, async ({ page, app, expect }) => {
    const x = softly(expect);
    const A = await projectId(app);
    const old = await busyTool(app, tool, expect, { roadEnd: [60, 0], along: [[-50, 0.5], [-20, 0.5]] });
    const netA = await netOf(app);
    let u = await ui(app);
    expect(u.mode, 'Werkzeug aktiv').toBe(tool);
    if (tool !== 'section') expect(u.draftRoad, 'Entwurf sichtbar').toBe(true);

    const B = await uploadViaPalette(app, expect, 'Projekt B.streetlab.json', PB());
    u = await ui(app);
    x(u.name, 'hochgeladenes Projekt').toBe('Projekt B');
    x((await app.corridors()).map((r) => r.name).sort(), 'Straßen aus der Datei').toEqual(['Bergstraße', 'Talweg']);
    x([u.draftPts, u.curve, u.draftRoad, u.overlays['draft-surfaces'], u.overlays.brush], 'Entwurf, Kurvenanfang, Vorschau, Pinsel nach dem Hochladen').toEqual([0, false, false, 0, 0]);
    x([u.sel, u.node], 'keine Auswahl aus dem alten Projekt').toEqual([null, null]);
    x(u.inspector, 'Inspektor zeigt das Projekt').toBe('Projekt');
    x(u.canUndo, 'Rückgängig leer').toBe(false);
    expectConsistent(u, x, 'nach Hochladen: ');
    if (u.mode !== 'select') x(u.hintTitle, 'Hinweis nennt das Werkzeug').toBe(HINT_TITLE[u.mode]);
    const netB = await netOf(app);
    if (tool !== 'section') {
      await app.click(...NEXT[tool]);
      await page.keyboard.press('Enter');
      await app.settled();
      x(await roadsThrough(app, old), 'Straßen aus alten Punkten nach Klick + Enter').toEqual([]);
      sameNet(x, await netOf(app), netB, 'B nach Klick + Enter');
      expectConsistent(await ui(app), x, 'nach Klick: ');
    }
    await app.key('Escape');
    x((await ui(app)).mode, 'Esc: Auswählen').toBe('select');
    await finish(app, x, { current: { id: B, net: netB, name: 'Projekt B' }, others: [{ id: A, net: netA, label: 'A' }] });
  });

for (const tool of ['draw', 'curve', 'section'])
  test(`Rückgängig eines Ersetzens bei aktivem Werkzeug „${TOOL_NAME[tool]}“: Projekt zurück, Hinweis, Dock und Editor konsistent`, { project: PA() }, async ({ app, expect }) => {
    const x = softly(expect);
    const A = await projectId(app);
    const netA = await netOf(app);
    await app.setProject(PB());
    expect((await app.project()).name, 'ersetzt').toBe('Projekt B');
    await busyTool(app, tool, expect, { roadEnd: [70, 45], along: [[-50, 45.5], [-20, 45.5]] });
    expect((await ui(app)).mode, 'Werkzeug aktiv').toBe(tool);
    // Abschnitt: erst den Abschnitt, dann das Ersetzen zurücknehmen
    if (tool === 'section') {
      await app.undo();
      expect((await ui(app)).mode, 'Werkzeug bleibt').toBe('section');
    }
    await app.undo();
    let u = await ui(app);
    x(u.id, 'gleiches Projekt').toBe(A);
    x(u.name, 'Name zurück').toBe('Projekt A');
    sameNet(x, await netOf(app), netA, 'Netz von A zurück');
    x(u.mode, 'Werkzeug bleibt aktiv').toBe(tool);
    x([u.sel, u.node], 'keine Auswahl aus dem ersetzten Stand').toEqual([null, null]);
    x(u.inspector, 'Inspektor zeigt das Projekt').toBe('Projekt');
    x(u.canUndo, 'Rückgängig-Stapel leer').toBe(false);
    x(u.canRedo, 'Wiederholen möglich').toBe(true);
    expectConsistent(u, x, 'nach Rückgängig: ');
    x(u.hintTitle, 'Hinweis nennt das Werkzeug').toBe(HINT_TITLE[tool]);
    await app.key('Escape');
    u = await ui(app);
    x([u.mode, u.draftPts, u.curve, u.draftLines], 'Esc: Auswählen, Entwurf weg').toEqual(['select', 0, false, 0]);
    sameNet(x, await netOf(app), netA, 'A nach Esc');
    x(await app.ev(() => window.__streetlab.store.projects().length), 'kein weiteres Projekt').toBe(1);
    await finish(app, x, { current: { id: A, net: netA, name: 'Projekt A' } });
  });
