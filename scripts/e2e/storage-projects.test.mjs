// Speichern: automatisch, Projekte, Datei, verknüpfte Datei, Migration, Fehlerfälle.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, ll, test } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol = 1e-6) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;

// ---------------------------------------------------------------- Hilfen

/** einfacher Querschnitt für Teststraßen */
const PROFILE = [
  { id: 'p1', type: 'sidewalk', width: 2.5, dir: 1, lineRight: 'auto' },
  { id: 'p2', type: 'drive', width: 3.25, dir: -1, lineRight: 'auto' },
  { id: 'p3', type: 'drive', width: 3.25, dir: 1, lineRight: 'auto' },
  { id: 'p4', type: 'sidewalk', width: 2.5, dir: 1, lineRight: 'auto' },
];

/** Straße über den Store anlegen (Meter), ohne auf das Speichern zu warten */
const addRoad = (app, a, b, name = 'Teststraße') =>
  app.ev(
    ([a, b, name, profile]) => {
      const S = window.__streetlab;
      return S.store.edit((net) => S.net.addCorridor(net, { pos: a }, [], { pos: b }, profile, name));
    },
    [ll(...a), ll(...b), name, PROFILE],
  );

/** Kurzstand des Stores */
const S = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const s = S.store;
    return {
      state: s.saveState,
      readonly: s.readonly,
      reason: s.readonlyReason,
      id: s.projectId,
      name: s.project.name,
      corridors: Object.keys(s.project.net.corridors).length,
      names: Object.values(s.project.net.corridors).map((c) => c.name).sort(),
      projects: s.projects().map((p) => ({ id: p.id, name: p.name, file: p.file ?? null, bytes: p.bytes, updated: p.updated })),
      file: s.file ? { ...s.file } : null,
      canUndo: s.canUndo,
      sel: S.editor.selectedId ?? null,
    };
  });

/** IndexedDB direkt lesen (eigene Verbindung) */
const idbGet = (app, key) =>
  app.ev(
    (key) =>
      new Promise((res, rej) => {
        const r = indexedDB.open('streetlab', 1);
        r.onsuccess = () => {
          const q = r.result.transaction('projects').objectStore('projects').get(key);
          q.onsuccess = () => {
            const v = q.result;
            r.result.close();
            // Datei-Handles lassen sich nicht übergeben
            res(v && typeof v === 'object' && v.kind === 'file' && typeof v.getFile === 'function' ? { handle: v.name } : v);
          };
          q.onerror = () => rej(q.error);
        };
        r.onerror = () => rej(r.error);
      }),
    key,
  );

const idbPut = (app, key, value) =>
  app.ev(
    ([key, value]) =>
      new Promise((res, rej) => {
        const r = indexedDB.open('streetlab', 1);
        r.onsuccess = () => {
          const tx = r.result.transaction('projects', 'readwrite');
          tx.objectStore('projects').put(value, key);
          tx.oncomplete = () => (r.result.close(), res());
          tx.onerror = () => rej(tx.error);
        };
        r.onerror = () => rej(r.error);
      }),
    [key, value],
  );

/** alle Einträge als Text (für byte-gleiche Vergleiche) */
const idbDump = (app) =>
  app.ev(
    () =>
      new Promise((res, rej) => {
        const r = indexedDB.open('streetlab', 1);
        r.onsuccess = () => {
          const out = {};
          const st = r.result.transaction('projects').objectStore('projects');
          const q = st.openCursor();
          q.onsuccess = () => {
            const c = q.result;
            if (!c) return r.result.close(), res(out);
            out[String(c.key)] = typeof c.value === 'string' ? c.value : JSON.stringify(c.value);
            c.continue();
          };
          q.onerror = () => rej(q.error);
        };
        r.onerror = () => rej(r.error);
      }),
  );

const docOf = async (app, id) => {
  const raw = await idbGet(app, `doc:${id}`);
  return raw === undefined ? undefined : JSON.parse(raw);
};

/** Speicherzustände und Schreibvorgänge mitschreiben; failPut = Schlüsselanfang, der scheitert */
const watchSaves = (app) =>
  app.ev(() => {
    const w = (window.__e2e = { log: [], puts: [], failPut: null });
    window.__streetlab.store.onSaveState((s) => w.log.push([s, performance.now()]));
    const P = IDBObjectStore.prototype;
    if (!P.__e2ePut) {
      P.__e2ePut = P.put;
      P.put = function (v, k) {
        const e = window.__e2e;
        if (e?.failPut && String(k).startsWith(e.failPut)) throw new Error('Speicher voll (Test)');
        e?.puts.push([String(k), performance.now()]);
        return P.__e2ePut.call(this, v, k);
      };
    }
  });

const states = (app) => app.ev(() => window.__e2e.log.map((x) => x[0]));
const docPuts = (app) => app.ev(() => window.__e2e.puts.filter((p) => p[0].startsWith('doc:')).length);
const resetLog = (app) => app.ev(() => ((window.__e2e.log.length = 0), (window.__e2e.puts.length = 0)));

/** Karte setzen (app.jump liefert das Kartenobjekt zurück — langsam) */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}

const waitState = (app, expect, s, timeout = 5000) => expect.poll(async () => (await app.saveState()) === s, { timeout, message: `Speicherzustand ${s}` });

/** erwarteten Fehler beim ersten Laden aus der Fehlerliste nehmen (vor allowConsole) */
function takeError(app, re, expect) {
  const i = app.errors.findIndex((e) => re.test(e));
  expect(i, `erwarteter Fehler ${re}`).toBeGreaterThanOrEqual(0);
  app.errors.splice(i, 1);
}

/** Gruppe „Projekte“ aufklappen (Seitenleiste im Projektmodus) */
async function openFold(page) {
  const d = page.locator('#panel details[data-fold=file]');
  if (!(await d.evaluate((el) => el.open))) await d.locator('summary').click();
}

const listItem = (page, id) => page.locator(`#panel li[data-project="${id}"]`);
const listIds = (page) => page.$$eval('#panel ul.projects li[data-project]', (l) => l.map((e) => e.dataset.project));

/** Dialoge (prompt, confirm) gezielt beantworten; unerwartete zählen als Fehler */
function dialogs(page, errors) {
  const queue = [];
  const seen = [];
  page.removeAllListeners('dialog');
  page.on('dialog', async (d) => {
    seen.push({ type: d.type(), message: d.message(), def: d.defaultValue() });
    const next = queue.shift();
    if (!next) {
      errors.push(`Dialog unerwartet: ${d.message()}`);
      return void d.dismiss().catch(() => {});
    }
    if (next.type && next.type !== d.type()) errors.push(`Dialog ${d.type()} statt ${next.type}`);
    await (next.accept ? d.accept(next.text) : d.dismiss()).catch(() => {});
  });
  return { next: (x) => queue.push(x), seen, open: () => queue.length };
}

/**
 * Download auslösen und lesen: der Klick auf den Download-Link wird abgefangen (Name und Blob),
 * echte Downloads lassen Edge beim Schließen des Kontexts eine verwaiste Seite melden.
 */
async function download(page, click) {
  const n = await page.evaluate(() => {
    const A = HTMLAnchorElement.prototype;
    if (!A.__e2eClick) {
      A.__e2eClick = A.click;
      A.click = function () {
        if (!this.download) return A.__e2eClick.call(this);
        const { href, download: name } = this;
        (window.__e2eDl ??= []).push(fetch(href).then((r) => r.text()).then((text) => ({ name, text, blob: href.startsWith('blob:') })));
      };
    }
    return (window.__e2eDl ??= []).length;
  });
  await click();
  await page.waitForFunction((n) => (window.__e2eDl?.length ?? 0) > n, n, { timeout: 5000 });
  const d = await page.evaluate((n) => window.__e2eDl[n], n);
  if (!d.blob) throw new Error(`Download ohne Blob-Adresse: ${d.name}`);
  return { name: d.name, text: d.text };
}

const banner = (page) =>
  page.evaluate(() => {
    const b = document.querySelector('.save-banner');
    if (!b || getComputedStyle(b).display === 'none') return null;
    return { state: b.dataset.state, text: b.querySelector('.save-banner-text')?.textContent ?? '', buttons: [...b.querySelectorAll('button')].map((x) => x.textContent) };
  });
const bannerButton = (page, label) => page.locator('.save-banner button', { hasText: label });

const toasts = (page) => page.$$eval('#toasts [data-toast]', (l) => l.map((e) => ({ kind: e.dataset.toast, text: e.querySelector('.toast-text')?.textContent ?? '' })));
const clearToasts = (page) => page.evaluate(() => document.getElementById('toasts')?.replaceChildren());

const statusbar = (page) => page.$eval('[data-status=save]', (e) => ({ state: e.dataset.state, text: e.textContent.trim() }));
const foldStatus = (page) => page.$eval('#panel [data-fold=file] [data-save-status]', (e) => ({ state: e.dataset.state, text: e.textContent }));

const mapView = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    const c = m.getCenter();
    return { center: [c.lng, c.lat], zoom: m.getZoom() };
  });
/** sichtbare Hintergrund-Ebenen der Karte */
const rasterOn = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    return m
      .getStyle()
      .layers.filter((l) => l.type === 'raster' && m.getLayoutProperty(l.id, 'visibility') !== 'none')
      .map((l) => l.id);
  });

async function upload(page, name, content) {
  await openFold(page);
  await page.setInputFiles('#panel input[data-action=project-upload]', {
    name,
    mimeType: 'application/json',
    buffer: Buffer.from(typeof content === 'string' ? content : JSON.stringify(content)),
  });
}

/** Palette öffnen und Befehls-IDs lesen */
async function paletteCommands(page, query = '') {
  await page.keyboard.press('Control+k');
  await page.waitForSelector('[data-dialog=palette]:not([hidden])');
  if (query) await page.keyboard.type(query);
  const ids = await page.$$eval('[data-dialog=palette] [data-command]', (l) => l.map((e) => e.dataset.command));
  return ids;
}
async function closePalette(page) {
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-dialog=palette][hidden]', { state: 'attached' });
}

/**
 * Dateidialoge als Dateien im privaten Dateisystem des Browsers (echte, speicherbare Handles).
 * Steuerung über localStorage „e2e.fs“: saveName, openName, query, request, failWrite, abort.
 */
function fsStub() {
  const cfg = () => JSON.parse(localStorage.getItem('e2e.fs') || '{}');
  const dir = () => navigator.storage.getDirectory();
  const abort = () => new DOMException('The user aborted a request.', 'AbortError');
  window.__e2ePicks = [];
  window.showSaveFilePicker = async (o) => {
    const c = cfg();
    window.__e2ePicks.push(o?.suggestedName ?? null);
    if (c.abort) throw abort();
    return (await dir()).getFileHandle(c.saveName || 'x.streetlab.json', { create: true });
  };
  window.showOpenFilePicker = async () => {
    const c = cfg();
    if (c.abort) throw abort();
    return [await (await dir()).getFileHandle(c.openName || 'y.streetlab.json')];
  };
  const H = FileSystemHandle.prototype;
  H.queryPermission = async function () {
    return cfg().query ?? 'granted';
  };
  H.requestPermission = async function () {
    const c = cfg();
    const v = c.request ?? 'granted';
    if (v === 'granted') localStorage.setItem('e2e.fs', JSON.stringify({ ...c, query: 'granted' }));
    return v;
  };
  const F = FileSystemFileHandle.prototype;
  if (!F.__e2eCw) F.__e2eCw = F.createWritable;
  F.createWritable = function (...a) {
    if (cfg().failWrite) return Promise.reject(new DOMException('Datei ist gesperrt (Test)', 'NoModificationAllowedError'));
    window.__e2eWrites = (window.__e2eWrites ?? 0) + 1;
    return F.__e2eCw.apply(this, a);
  };
}
async function installFs(page) {
  await page.addInitScript(fsStub);
  await page.evaluate(fsStub);
}
const fsCfg = (page, patch) =>
  page.evaluate((patch) => localStorage.setItem('e2e.fs', JSON.stringify({ ...JSON.parse(localStorage.getItem('e2e.fs') || '{}'), ...patch })), patch);
const fsRead = (page, name) =>
  page.evaluate(async (name) => {
    try {
      return await (await (await navigator.storage.getDirectory()).getFileHandle(name)).getFile().then((f) => f.text());
    } catch {
      return null;
    }
  }, name);
const fsWrite = (page, name, text) =>
  page.evaluate(
    async ([name, text]) => {
      const h = await (await navigator.storage.getDirectory()).getFileHandle(name, { create: true });
      const w = await h.createWritable();
      await w.write(text);
      await w.close();
    },
    [name, text],
  );

/** Netz mit einem Straßenzug im aktuellen Format */
const oneRoadNet = (prefix = 'q') => ({
  nodes: { [`${prefix}n1`]: { id: `${prefix}n1`, pos: ll(-40, 50) }, [`${prefix}n2`]: { id: `${prefix}n2`, pos: ll(40, 50) } },
  corridors: { [`${prefix}c1`]: { id: `${prefix}c1`, name: 'Dateistraße', a: `${prefix}n1`, b: `${prefix}n2`, shape: [], cross: [{ at: 0, profile: PROFILE }], smooth: true } },
});

// ---------------------------------------------------------------- automatisch speichern

test('Speichern: Änderung → dirty, saving, saved nach ~400 ms; Neuladen stellt Stand, Ansicht und Hintergrund her', async ({ page, app, expect }) => {
  await watchSaves(app);
  // Hintergrund und Ansicht setzen
  await page.selectOption('#panel select[data-action=basemap]', 'sat');
  await jump(app, 25, -10, 18.3);
  expect((await app.project()).basemap, 'Hintergrund im Stand').toBe('sat');
  await resetLog(app);

  const t = await app.ev(
    ([a, b, profile]) => {
      const S = window.__streetlab;
      const t0 = performance.now();
      S.store.edit((net) => S.net.addCorridor(net, { pos: a }, [], { pos: b }, profile, 'Zeitstraße'));
      return { t0, state: S.store.saveState };
    },
    [ll(-50, 0), ll(50, 0), PROFILE],
  );
  expect(t.state, 'direkt nach der Änderung').toBe('dirty');
  await waitState(app, expect, 'saved');
  const log = await app.ev(() => window.__e2e.log);
  expect(log.map((x) => x[0]), 'Zustandsfolge').toEqual(['dirty', 'saving', 'saved']);
  const delay = log[1][1] - t.t0;
  expect(delay, 'Verzögerung bis zum Speichern (ms)').toBeGreaterThanOrEqual(380);
  expect(delay, 'Verzögerung bis zum Speichern (ms)').toBeLessThan(1500);
  const puts = await app.ev(() => window.__e2e.puts.filter((p) => p[0].startsWith('doc:')).map((p) => p[1]));
  expect(puts, 'genau ein Schreibvorgang').toHaveLength(1);
  expect(puts[0] - t.t0, 'Schreiben nicht vor Ablauf der Verzögerung').toBeGreaterThanOrEqual(380);

  const s = await S(app);
  const stored = await docOf(app, s.id);
  const before = await app.project();
  expect(stored, 'IndexedDB = aktueller Stand').toEqual(before);
  const viewBefore = await mapView(app);

  await app.reload();
  expect(await app.project(), 'Stand nach Neuladen').toEqual(before);
  const v = await mapView(app);
  expect(near(v.center, viewBefore.center, 1e-7) && Math.abs(v.zoom - viewBefore.zoom) < 1e-4, `Ansicht nach Neuladen ${JSON.stringify(v)}`).toBeTruthy();
  expect(near(v.center, ll(25, -10), 1e-7), 'Ansicht = gesprungene Stelle').toBeTruthy();
  expect(await page.$eval('#panel select[data-action=basemap]', (e) => e.value), 'Auswahl Hintergrund').toBe('sat');
  expect(await rasterOn(app), 'sichtbarer Hintergrund').toEqual(['sat']);
  expect(await app.saveState()).toBe('saved');
  expect((await S(app)).names).toEqual(['Zeitstraße']);
  await app.expectHealthy();
  app.record('zustände', log.map((x) => x[0]));
});

test('Speichern: Verschieben und Zoomen speichert die Ansicht ohne Rückgängig-Schritt, Seitenleiste nicht', async ({ page, app, expect }) => {
  await watchSaves(app);
  expect((await S(app)).canUndo, 'Ausgangslage ohne Rückgängig').toBe(false);

  // Sprung
  await jump(app, 40, 30, 18);
  let doc = await docOf(app, (await S(app)).id);
  expect(near(doc.view.center, ll(40, 30), 1e-7) && Math.abs(doc.view.zoom - 18) < 1e-6, `gespeicherte Ansicht ${JSON.stringify(doc.view)}`).toBeTruthy();
  expect((await S(app)).canUndo, 'Sprung ohne Rückgängig').toBe(false);

  // Ziehen auf freier Fläche verschiebt die Karte
  const c0 = (await mapView(app)).center;
  await app.drag([0, 0], [-60, 0]);
  const c1 = (await mapView(app)).center;
  expect(c1[0] - c0[0], 'Karte nach Osten verschoben').toBeGreaterThan(0);
  doc = await docOf(app, (await S(app)).id);
  expect(near(doc.view.center, c1, 1e-7), 'gezogene Ansicht gespeichert').toBeTruthy();
  expect((await S(app)).canUndo, 'Ziehen ohne Rückgängig').toBe(false);
  expect((await S(app)).corridors, 'Ziehen der Karte baut keine Straße').toBe(0);

  // Mausrad
  const z0 = (await mapView(app)).zoom;
  const m = await page.$eval('#map', (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.move(m.x, m.y);
  await page.mouse.wheel(0, -400);
  await expect.poll(async () => (await mapView(app)).zoom > z0 + 0.1, { message: 'Zoom per Mausrad' });
  await app.settled();
  await expect.poll(async () => {
    const v = await mapView(app);
    const d = await docOf(app, (await S(app)).id);
    return Math.abs(d.view.zoom - v.zoom) < 1e-6 && near(d.view.center, v.center, 1e-9);
  }, { message: 'gezoomte Ansicht gespeichert' });
  expect((await S(app)).canUndo, 'Zoomen ohne Rückgängig').toBe(false);

  // Strg+Z ändert die Ansicht nicht
  const vz = await mapView(app);
  await app.undo();
  expect(await mapView(app), 'Rückgängig lässt Ansicht').toEqual(vz);

  // Seitenleiste ein/aus: Größenänderung speichert nicht
  await resetLog(app);
  const stView = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.view)));
  const mapW = () => page.$eval('#map', (e) => e.getBoundingClientRect().width);
  const w0 = await mapW();
  await page.keyboard.press('p');
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('panel-hidden')), { message: 'Seitenleiste zu' });
  await expect.poll(async () => (await mapW()) > w0 + 100, { message: 'Karte breiter' });
  await app.settled();
  await page.keyboard.press('p');
  await expect.poll(() => page.evaluate(() => !document.documentElement.classList.contains('panel-hidden')), { message: 'Seitenleiste auf' });
  await expect.poll(async () => Math.abs((await mapW()) - w0) < 1, { message: 'Karte wieder schmal' });
  await app.settled();
  expect(await states(app), 'keine Speicherzustände durch Größenänderung').toEqual([]);
  expect(await docPuts(app), 'kein Schreibvorgang durch Größenänderung').toBe(0);
  expect(await app.ev(() => window.__streetlab.store.project.view), 'Ansicht im Stand unverändert').toEqual(stView);

  // danach wird Bewegung wieder gespeichert
  await jump(app, -20, 10, 17.5);
  doc = await docOf(app, (await S(app)).id);
  expect(near(doc.view.center, ll(-20, 10), 1e-7) && Math.abs(doc.view.zoom - 17.5) < 1e-6, `Ansicht nach Seitenleiste gespeichert ${JSON.stringify(doc.view)}`).toBeTruthy();
  expect((await S(app)).canUndo).toBe(false);
});

test('Speichern: viele schnelle Änderungen → ein Schreibvorgang nach Ruhe mit dem letzten Stand', async ({ page, app, expect }) => {
  await watchSaves(app);
  const pts = Array.from({ length: 12 }, (_, i) => [ll(-60, i * 12), ll(60, i * 12)]);
  const r = await app.ev(
    async ([pts, profile]) => {
      const S = window.__streetlab;
      const w = window.__e2e;
      w.puts.length = 0;
      w.log.length = 0;
      for (let i = 0; i < pts.length; i++) {
        S.store.edit((net) => S.net.addCorridor(net, { pos: pts[i][0] }, [], { pos: pts[i][1] }, profile, `Schnell ${i}`));
        await new Promise((r) => setTimeout(r, 60));
      }
      return { puts: w.puts.filter((p) => p[0].startsWith('doc:')).length, state: S.store.saveState };
    },
    [pts, PROFILE],
  );
  expect(r.puts, 'während der Änderungen nichts geschrieben').toBe(0);
  expect(r.state).toBe('dirty');
  await waitState(app, expect, 'saved');
  await sleep(900); // keine Nachzügler
  expect(await docPuts(app), 'Schreibvorgänge').toBe(1);
  expect(await states(app), 'Zustandsfolge').toEqual(['dirty', 'saving', 'saved']);
  const doc = await docOf(app, (await S(app)).id);
  const names = Object.values(doc.net.corridors).map((c) => c.name);
  expect(names.length, 'alle Straßenzüge gespeichert').toBe(12);
  expect(names.includes('Schnell 11'), 'letzte Änderung gespeichert').toBeTruthy();
  await app.expectHealthy();
});

test('Speichern: Notkopie bei pagehide enthält den Stand und wird nach dem Neuladen übernommen', async ({ app, expect }) => {
  app.allowConsole(/Speichern fehlgeschlagen/);
  await watchSaves(app);
  const id = (await S(app)).id;
  // Browser bricht das Schreiben in IndexedDB beim Verlassen ab
  const pending = await app.ev(
    ([a, b, profile]) => {
      const S = window.__streetlab;
      window.__e2e.failPut = 'doc:';
      S.store.edit((net) => S.net.addCorridor(net, { pos: a }, [], { pos: b }, profile, 'Notstraße'));
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      return localStorage.getItem('streetlab.pending');
    },
    [ll(-40, 0), ll(40, 0), PROFILE],
  );
  expect(pending, 'Notkopie geschrieben').toBeTruthy();
  const p = JSON.parse(pending);
  expect(p.id, 'Notkopie für das aktuelle Projekt').toBe(id);
  const pdoc = JSON.parse(p.json);
  expect(pdoc.format === 'streetlab' && pdoc.schema === 3, 'Notkopie im Dateiformat').toBeTruthy();
  expect(Object.values(pdoc.net.corridors).map((c) => c.name), 'Notkopie enthält die Änderung').toEqual(['Notstraße']);
  await waitState(app, expect, 'error');
  expect(Object.keys((await docOf(app, id)).net.corridors), 'IndexedDB ohne die Änderung').toHaveLength(0);

  await app.reload();
  const s = await S(app);
  expect(s.id, 'gleiches Projekt').toBe(id);
  expect(s.names, 'Notkopie übernommen').toEqual(['Notstraße']);
  expect(await app.ev(() => localStorage.getItem('streetlab.pending')), 'Notkopie gelöscht').toBe(null);
  expect(Object.values((await docOf(app, id)).net.corridors).map((c) => c.name), 'in IndexedDB geschrieben').toEqual(['Notstraße']);
  expect(s.state).toBe('saved');
  expect(s.projects, 'kein zusätzliches Projekt').toHaveLength(1);
  await app.expectHealthy();
});

test('Speichern: visibilitychange hidden schreibt Notkopie und speichert sofort', async ({ app, expect }) => {
  await watchSaves(app);
  const id = (await S(app)).id;
  const r = await app.ev(
    ([a, b, profile]) => {
      const S = window.__streetlab;
      window.__e2e.puts.length = 0;
      const t0 = performance.now();
      S.store.edit((net) => S.net.addCorridor(net, { pos: a }, [], { pos: b }, profile, 'Versteckt'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.visibilityState;
      return { t0, pending: localStorage.getItem('streetlab.pending'), state: S.store.saveState, vis: document.visibilityState };
    },
    [ll(-40, 20), ll(40, 20), PROFILE],
  );
  expect(r.vis, 'Sichtbarkeit wiederhergestellt').toBe('visible');
  expect(JSON.parse(r.pending ?? '{}').id, 'Notkopie für das aktuelle Projekt').toBe(id);
  expect(Object.values(JSON.parse(JSON.parse(r.pending).json).net.corridors).map((c) => c.name)).toEqual(['Versteckt']);
  expect(r.state, 'Speichern beginnt sofort').toBe('saving');
  await waitState(app, expect, 'saved');
  const t = await app.ev(() => window.__e2e.puts.filter((p) => p[0].startsWith('doc:')).map((p) => p[1]));
  expect(t, 'ein Schreibvorgang').toHaveLength(1);
  expect(t[0] - r.t0, 'ohne die übliche Verzögerung').toBeLessThan(300);
  expect(await app.ev(() => localStorage.getItem('streetlab.pending')), 'Notkopie nach erfolgreichem Speichern gelöscht').toBe(null);
  expect(Object.values((await docOf(app, id)).net.corridors).map((c) => c.name)).toEqual(['Versteckt']);
});

// ---------------------------------------------------------------- Projekte

test('Projekte: Gruppe zeigt Status, Liste mit aktuellem Projekt fett, Datum, Größe und Datei', async ({ page, app, expect }) => {
  await installFs(page);
  await openFold(page);
  expect(await foldStatus(page), 'Status').toEqual({ state: 'saved', text: 'Gespeichert' });
  await addRoad(app, [-50, 0], [50, 0]);
  expect(await foldStatus(page), 'Status nach Änderung').toEqual({ state: 'dirty', text: 'Ungespeicherte Änderungen' });
  await app.settled();
  expect(await foldStatus(page), 'Status gespeichert').toEqual({ state: 'saved', text: 'Gespeichert' });
  expect(await statusbar(page), 'Statusleiste').toEqual({ state: 'saved', text: 'Im Browser gespeichert' });
  const first = (await S(app)).id;

  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== first, { message: 'neues Projekt' });
  await app.settled();
  await openFold(page);
  const s = await S(app);
  expect(await listIds(page), 'Reihenfolge: zuletzt gespeichert oben').toEqual([s.id, first]);
  const rows = await page.$$eval('#panel ul.projects li[data-project]', (l) =>
    l.map((e) => ({
      id: e.dataset.project,
      current: e.classList.contains('current'),
      bold: e.querySelector(':scope > span > b')?.textContent ?? null,
      name: e.querySelector(':scope > span')?.textContent,
      meta: e.querySelector(':scope > span.muted')?.textContent,
      open: !!e.querySelector('[data-action=project-open]'),
      rename: !!e.querySelector('[data-action=project-rename]'),
      del: !!e.querySelector('[data-action=project-delete]'),
    })),
  );
  const [cur, other] = rows;
  expect(cur.current && cur.bold === 'Neues Projekt', 'aktuelles Projekt fett').toBeTruthy();
  expect(other.current || other.bold !== null, 'anderes Projekt nicht fett').toBeFalsy();
  expect(other.name).toBe('E2E');
  expect([cur.open, other.open], 'Öffnen nur beim anderen').toEqual([false, true]);
  expect(cur.rename && cur.del && other.rename && other.del, 'Umbenennen und Löschen je Zeile').toBeTruthy();
  for (const [row, meta] of [[cur, s.projects.find((p) => p.id === s.id)], [other, s.projects.find((p) => p.id === first)]]) {
    const kb = Math.max(1, Math.round(meta.bytes / 1e3));
    expect(row.meta, 'Datum de-DE und Größe').toMatch(/^15\.07\.26, 10:0\d · \d+ KB$/);
    expect(row.meta.endsWith(` · ${kb} KB`), `Größe aus ${meta.bytes} Bytes`).toBeTruthy();
    expect(meta.bytes, 'Größe = gespeicherter Text').toBe((await idbGet(app, `doc:${row.id}`)).length);
  }

  // verknüpfte Datei erscheint in der Liste
  await page.click('#panel [data-action=project-link]');
  await expect.poll(async () => (await S(app)).file?.state === 'ok', { message: 'Datei verknüpft' });
  await app.settled();
  expect((await S(app)).projects.find((p) => p.id === s.id).file, 'Datei im Verzeichnis').toBe('x.streetlab.json');
  // Anzeige nach dem nächsten Aufbau der Seitenleiste (sofort: eigener Test)
  await addRoad(app, [-50, 30], [50, 30], 'Neu aufbauen');
  await app.settled();
  await openFold(page);
  const meta = await listItem(page, s.id).locator('span.muted').textContent();
  expect(meta, 'Liste mit Datei').toMatch(/^15\.07\.26, 10:0\d · \d+ KB · ↔ x\.streetlab\.json$/);
  expect(await page.textContent('#panel [data-file]'), 'Datei-Zeile').toBe('Datei: x.streetlab.json');
  expect(await page.locator('#panel [data-action=project-unlink]').count(), 'Lösen').toBe(1);
  expect(await page.locator('#panel [data-action=project-link]').count(), 'kein zweites Verknüpfen').toBe(0);
});

test('Projekte: Seitenleiste folgt Umbenennen, Löschen, Verknüpfen und Lösen sofort', async ({ page, app, expect }) => {
  await installFs(page);
  const dlg = dialogs(page, app.errors);
  const A = (await S(app)).id;
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== A, { message: 'B' });
  await app.settled();
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).projects.length === 3, { message: 'C' });
  await app.settled();
  const { id: C, projects } = await S(app);
  const B = projects.find((p) => p.id !== A && p.id !== C).id;
  const seen = {};
  const settle = async () => (await app.settled(), await sleep(300), await openFold(page));
  const text = (id) => listItem(page, id).locator(':scope > span').first().textContent();

  dlg.next({ type: 'prompt', accept: true, text: 'Aktuell neu' });
  await listItem(page, C).locator('[data-action=project-rename]').click();
  await settle();
  seen.umbenennenAktuell = (await text(C)) === 'Aktuell neu';
  dlg.next({ type: 'prompt', accept: true, text: 'Anders neu' });
  await listItem(page, A).locator('[data-action=project-rename]').click();
  await settle();
  seen.umbenennenAnderes = (await text(A)) === 'Anders neu';
  dlg.next({ type: 'confirm', accept: true });
  await listItem(page, B).locator('[data-action=project-delete]').click();
  await settle();
  seen.loeschenAnderes = !(await listIds(page)).includes(B);
  await page.click('#panel [data-action=project-link]');
  await expect.poll(async () => (await S(app)).file?.state === 'ok', { message: 'verknüpft' });
  await settle();
  seen.verknuepfenListe = ((await listItem(page, C).locator('span.muted').textContent()) ?? '').includes('↔ x.streetlab.json');
  seen.verknuepfenZeile = (await page.locator('#panel [data-action=project-unlink]').count()) === 1;
  // Seitenleiste durch eine Änderung neu aufbauen, dann über „Lösen“ trennen
  await addRoad(app, [-50, 0], [50, 0], 'Neu aufbauen');
  await settle();
  await page.click('#panel [data-action=project-unlink]');
  await expect.poll(async () => (await S(app)).file === null, { message: 'gelöst' });
  await settle();
  seen.loesenZeile = (await page.locator('#panel [data-action=project-link]').count()) === 1 && (await page.locator('#panel [data-action=project-unlink]').count()) === 0;
  expect(seen, 'Seitenleiste ohne Neuaufbau aktuell').toEqual({ umbenennenAktuell: true, umbenennenAnderes: true, loeschenAnderes: true, verknuepfenListe: true, verknuepfenZeile: true, loesenZeile: true });
});

test('Projekte: Neues Projekt ist leer, übernimmt die Ansicht, Rückgängig leer, altes bleibt', async ({ page, app, expect }) => {
  await addRoad(app, [-50, 0], [50, 0], 'Alte Straße');
  await app.settled();
  await jump(app, 15, 25, 18.4);
  const old = await S(app);
  const oldView = await app.ev(() => window.__streetlab.store.project.view);
  expect(old.canUndo, 'altes Projekt hat Rückgängig').toBe(true);
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== old.id, { message: 'neues Projekt offen' });
  await app.settled();
  const s = await S(app);
  expect(s.name).toBe('Neues Projekt');
  expect(s.corridors, 'leer').toBe(0);
  expect(s.canUndo, 'Rückgängig leer').toBe(false);
  expect(s.projects.map((p) => p.name).sort(), 'altes Projekt bleibt').toEqual(['E2E', 'Neues Projekt']);
  expect(await app.ev(() => window.__streetlab.store.project.view), 'Ansicht übernommen').toEqual(oldView);
  const v = await mapView(app);
  expect(near(v.center, ll(15, 25), 1e-7) && Math.abs(v.zoom - 18.4) < 1e-6, 'Karte bleibt stehen').toBeTruthy();
  expect(await page.inputValue('#panel .inspector-head .title-input'), 'Name im Inspektor').toBe('Neues Projekt');
  expect(await page.textContent('.tb-project'), 'Name in der Topbar').toBe('Neues Projekt');
  const doc = await docOf(app, s.id);
  expect(doc.name === 'Neues Projekt' && Object.keys(doc.net.corridors).length === 0, 'neues Projekt gespeichert').toBeTruthy();
  expect(doc.view, 'gespeicherte Ansicht').toEqual(oldView);
  // Strg+Z holt das alte Projekt nicht zurück
  await app.undo();
  expect((await S(app)).corridors, 'nach Strg+Z leer').toBe(0);
  expect((await S(app)).id).toBe(s.id);
  expect(Object.values((await docOf(app, old.id)).net.corridors).map((c) => c.name), 'alter Stand unverändert').toEqual(['Alte Straße']);
  await app.expectHealthy();
});

test('Projekte: Öffnen speichert zuerst, lädt das andere mit Ansicht und Hintergrund, Auswahl und Rückgängig leer', async ({ page, app, expect }) => {
  // A: Straße, Luftbild, Ansicht
  await addRoad(app, [-50, 0], [50, 0], 'Straße A');
  await page.selectOption('#panel select[data-action=basemap]', 'sat');
  await jump(app, 10, 10, 18);
  const A = (await S(app)).id;
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== A, { message: 'Projekt B' });
  await app.settled();
  const B = (await S(app)).id;
  // B: kein Hintergrund, andere Ansicht, Straße gewählt
  await page.selectOption('#panel select[data-action=basemap]', 'none');
  await jump(app, -40, -30, 17);
  await addRoad(app, [-80, -30], [0, -30], 'Straße B');
  await app.settled();
  await app.click(-40, -30);
  await expect.poll(async () => (await S(app)).sel, { message: 'Straße B gewählt' });
  // ungespeicherte Änderung, dann sofort über die Palette öffnen
  await addRoad(app, [-80, -60], [0, -60], 'Straße B2');
  expect(await app.saveState(), 'B noch ungespeichert').toBe('dirty');
  await paletteCommands(page, 'Projekt öffnen');
  await page.click(`[data-dialog=palette] [data-command="project-open-${A}"]`);
  await expect.poll(async () => (await S(app)).id === A, { message: 'A geöffnet' });
  await app.settled();
  expect(Object.values((await docOf(app, B)).net.corridors).map((c) => c.name).sort(), 'B vor dem Wechsel gespeichert').toEqual(['Straße B', 'Straße B2']);
  let s = await S(app);
  expect(s.names).toEqual(['Straße A']);
  expect(s.sel, 'Auswahl aufgehoben').toBe(null);
  expect(s.canUndo, 'Rückgängig leer').toBe(false);
  expect(s.state).toBe('saved');
  let v = await mapView(app);
  expect(near(v.center, ll(10, 10), 1e-7) && Math.abs(v.zoom - 18) < 1e-6, `Ansicht von A ${JSON.stringify(v)}`).toBeTruthy();
  expect(await rasterOn(app), 'Hintergrund von A').toEqual(['sat']);
  expect(await page.$eval('#panel select[data-action=basemap]', (e) => e.value)).toBe('sat');

  // zurück zu B über die Liste
  await openFold(page);
  await listItem(page, B).locator('[data-action=project-open]').click();
  await expect.poll(async () => (await S(app)).id === B, { message: 'B geöffnet' });
  await app.settled();
  s = await S(app);
  expect(s.names).toEqual(['Straße B', 'Straße B2']);
  v = await mapView(app);
  expect(near(v.center, ll(-40, -30), 1e-7) && Math.abs(v.zoom - 17) < 1e-6, `Ansicht von B ${JSON.stringify(v)}`).toBeTruthy();
  expect(await rasterOn(app), 'kein Hintergrund in B').toEqual([]);
  expect(await page.$eval('#panel select[data-action=basemap]', (e) => e.value)).toBe('none');
  expect(s.canUndo).toBe(false);
  await app.expectHealthy();
});

test('Projekte: Umbenennen — aktuelles mit Rückgängig, anderes in der Liste, leer oder Abbrechen ändert nichts', async ({ page, app, expect }) => {
  const dlg = dialogs(page, app.errors);
  const A = (await S(app)).id;
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== A, { message: 'Projekt B' });
  await app.settled();
  const B = (await S(app)).id;

  // aktuelles Projekt
  await openFold(page);
  dlg.next({ type: 'prompt', accept: true, text: '  Umbenannt  ' });
  await listItem(page, B).locator('[data-action=project-rename]').click();
  await expect.poll(async () => (await S(app)).name === 'Umbenannt', { message: 'Name geändert' });
  await app.settled();
  expect(dlg.seen[0], 'Rückfrage mit bisherigem Namen').toEqual({ type: 'prompt', message: 'Neuer Name', def: 'Neues Projekt' });
  expect(await page.inputValue('#panel .inspector-head .title-input'), 'Inspektor').toBe('Umbenannt');
  expect(await page.textContent('.tb-project'), 'Topbar').toBe('Umbenannt');
  expect((await S(app)).canUndo, 'Rückgängig-Schritt').toBe(true);
  expect((await docOf(app, B)).name, 'gespeichert').toBe('Umbenannt');
  expect((await S(app)).projects.find((p) => p.id === B).name, 'Verzeichnis').toBe('Umbenannt');
  await app.undo();
  expect((await S(app)).name, 'Rückgängig').toBe('Neues Projekt');
  expect(await page.textContent('.tb-project')).toBe('Neues Projekt');
  await app.redo();
  expect((await S(app)).name, 'Wiederholen').toBe('Umbenannt');

  // anderes Projekt
  await openFold(page);
  dlg.next({ type: 'prompt', accept: true, text: 'Anderer Name' });
  await listItem(page, A).locator('[data-action=project-rename]').click();
  await expect.poll(async () => (await S(app)).projects.find((p) => p.id === A).name === 'Anderer Name', { message: 'anderes umbenannt' });
  await app.settled();
  expect((await docOf(app, A)).name, 'Stand des anderen').toBe('Anderer Name');
  expect((await S(app)).name, 'aktuelles unverändert').toBe('Umbenannt');

  // leer, nur Leerzeichen, Abbrechen
  const before = await S(app);
  for (const [i, answer] of [{ accept: true, text: '' }, { accept: true, text: '   ' }, { accept: false }].entries()) {
    await openFold(page);
    dlg.next({ type: 'prompt', ...answer });
    await listItem(page, i === 1 ? A : B).locator('[data-action=project-rename]').click();
    await expect.poll(() => dlg.open() === 0, { message: 'Dialog beantwortet' });
    await app.settled();
    const s = await S(app);
    expect([s.name, s.projects], `unverändert nach ${JSON.stringify(answer)}`).toEqual([before.name, before.projects]);
  }
  expect(dlg.seen).toHaveLength(5);
});

test('Projekte: Löschen — anderes, aktuelles, letztes, Abbrechen', async ({ page, app, expect }) => {
  const dlg = dialogs(page, app.errors);
  await addRoad(app, [-50, 0], [50, 0], 'Straße A');
  await app.settled();
  const A = (await S(app)).id;
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== A, { message: 'B' });
  await app.settled();
  const B = (await S(app)).id;
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== B, { message: 'C' });
  await app.settled();
  const C = (await S(app)).id;
  await openFold(page);

  // Abbrechen
  dlg.next({ type: 'confirm', accept: false });
  await listItem(page, A).locator('[data-action=project-delete]').click();
  await expect.poll(() => dlg.open() === 0, { message: 'Rückfrage' });
  await app.settled();
  expect(dlg.seen[0].message, 'Rückfrage nennt das Projekt').toBe('Projekt „E2E“ endgültig aus dem Browser löschen? Das lässt sich nicht rückgängig machen.');
  expect((await S(app)).projects, 'nichts gelöscht').toHaveLength(3);
  expect(await idbGet(app, `doc:${A}`), 'Stand von A noch da').toBeTruthy();

  // anderes Projekt
  await openFold(page);
  dlg.next({ type: 'confirm', accept: true });
  await listItem(page, B).locator('[data-action=project-delete]').click();
  await expect.poll(async () => (await S(app)).projects.length === 2, { message: 'B gelöscht' });
  await app.settled();
  expect(await idbGet(app, `doc:${B}`), 'Stand von B entfernt').toBe(undefined);
  expect((await S(app)).id, 'aktuelles bleibt').toBe(C);

  // aktuelles Projekt → nächstes wird geöffnet
  await openFold(page);
  dlg.next({ type: 'confirm', accept: true });
  await listItem(page, C).locator('[data-action=project-delete]').click();
  await expect.poll(async () => (await S(app)).id === A, { message: 'A geöffnet' });
  await app.settled();
  let s = await S(app);
  expect(s.names).toEqual(['Straße A']);
  expect(s.projects.map((p) => p.id)).toEqual([A]);
  expect(await idbGet(app, `doc:${C}`)).toBe(undefined);
  expect(await listIds(page)).toEqual([A]);

  // letztes Projekt → neues „Mein Stadtteil“
  await openFold(page);
  dlg.next({ type: 'confirm', accept: true });
  await listItem(page, A).locator('[data-action=project-delete]').click();
  await expect.poll(async () => (await S(app)).id !== A, { message: 'neues Projekt' });
  await app.settled();
  s = await S(app);
  expect([s.name, s.corridors, s.projects.length, s.readonly]).toEqual(['Mein Stadtteil', 0, 1, false]);
  expect(await idbGet(app, `doc:${A}`)).toBe(undefined);
  expect((await docOf(app, s.id)).name).toBe('Mein Stadtteil');
  expect(JSON.parse(JSON.stringify(await idbGet(app, 'lib:index'))).current, 'Verzeichnis zeigt auf das neue').toBe(s.id);
  expect(dlg.seen.map((d) => d.type)).toEqual(['confirm', 'confirm', 'confirm', 'confirm']);
});

test('Projekte: Herunterladen — Dateiname ohne Sonderzeichen, Inhalt im Dateiformat ohne abgeleitete Straßen', async ({ page, app, expect }) => {
  await addRoad(app, [-50, 0], [50, 0], 'Erste');
  await addRoad(app, [-50, 30], [50, 30], 'Zweite');
  await app.settled();
  await page.fill('#panel .inspector-head .title-input', 'Straße: A/B*?<>');
  await app.settled();
  await openFold(page);
  let d = await download(page, () => page.click('#panel [data-action=project-download]'));
  expect(d.name, 'Dateiname').toBe('Straße AB.streetlab.json');
  const doc = JSON.parse(d.text);
  expect([doc.format, doc.schema, doc.name], 'Kopf').toEqual(['streetlab', 3, 'Straße: A/B*?<>']);
  expect(Object.keys(doc.net.corridors).length, 'Straßenzüge').toBe(Object.keys((await app.project()).net.corridors).length);
  expect(Object.keys(doc.net.nodes).length, 'Knoten').toBeGreaterThan(0);
  expect('roads' in doc || 'junctions' in doc || 'stripLinks' in doc, 'keine abgeleiteten Daten').toBe(false);
  expect(doc, 'Inhalt = gespeicherter Stand').toEqual(await app.project());
  expect(Object.keys(doc), 'Felder in fester Reihenfolge').toEqual(['format', 'schema', 'name', 'view', 'basemap', 'net']);

  // über die Palette
  await paletteCommands(page, 'herunterladen');
  d = await download(page, () => page.click('[data-dialog=palette] [data-command=project-download]'));
  expect(d.name, 'Palette: gleicher Name').toBe('Straße AB.streetlab.json');

  // nur Sonderzeichen bzw. leer → „projekt“
  for (const name of ['*?/', '']) {
    await page.fill('#panel .inspector-head .title-input', name);
    await app.settled();
    await openFold(page);
    d = await download(page, () => page.click('#panel [data-action=project-download]'));
    expect(d.name, `Dateiname für „${name}“`).toBe('projekt.streetlab.json');
    expect(JSON.parse(d.text).name).toBe(name);
  }
});

test('Projekte: Hochladen gültiger Dateien — neues Projekt, Name, alte Formate, Reparatur', async ({ page, app, expect }) => {
  const A = (await S(app)).id;
  const before = await app.project();
  const count = async () => (await S(app)).projects.length;
  const imported = async (n) => {
    await expect.poll(async () => (await count()) === n, { timeout: 15000, message: `${n} Projekte` });
    await app.settled();
    return S(app);
  };

  // aktuelles Format mit Namen
  const cur = { format: 'streetlab', schema: 3, name: 'Hochgeladen', view: { center: ll(5, 5), zoom: 18.1 }, basemap: 'none', net: oneRoadNet() };
  await upload(page, 'irgendwas.streetlab.json', cur);
  let s = await imported(2);
  expect(s.name, 'Name aus der Datei').toBe('Hochgeladen');
  expect(s.id !== A && s.canUndo === false, 'neues Projekt ohne Rückgängig').toBeTruthy();
  expect((await app.project()).net, 'Netz übernommen').toEqual(cur.net);
  expect((await docOf(app, s.id)).name, 'gespeichert').toBe('Hochgeladen');
  expect(near((await mapView(app)).center, ll(5, 5), 1e-7), 'Ansicht der Datei').toBeTruthy();
  expect(await docOf(app, A), 'bisheriges Projekt unverändert').toEqual(before);

  // leerer Name → Dateiname ohne .streetlab.json
  await upload(page, 'Mein Plan.streetlab.json', { ...cur, name: '' });
  s = await imported(3);
  expect(s.name, 'Name aus dem Dateinamen').toBe('Mein Plan');

  // Version 1 mit Straßen
  const v1 = fixture('mein-stadtteil.json');
  await upload(page, 'mein-stadtteil.json', v1);
  s = await imported(4);
  expect(s.name).toBe(v1.name);
  expect(s.corridors, 'Straßen in Straßenzüge umgerechnet').toBeGreaterThan(0);
  let doc = await docOf(app, s.id);
  expect([doc.format, doc.schema, 'roads' in doc], 'gespeichert im aktuellen Format').toEqual(['streetlab', 3, false]);
  await app.expectHealthy('v1 mit Straßen: ');
  app.record('v1-straßenzüge', s.corridors);

  // Version 1 mit Netz, Arme noch :f|b
  const legacyNet = {
    nodes: {
      m: { id: 'm', pos: ll(0, 0), junction: { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: false, stopLines: false, rbRadius: 14, rbLane: 5, control: 'priority', roles: { 'o:f': 'main', 'w:b': 'main', 'n:f': 'yield' }, armCrossing: { 'n:f': 'zebra' } } },
      e: { id: 'e', pos: ll(80, 0) },
      nn: { id: 'nn', pos: ll(0, 80) },
      w: { id: 'w', pos: ll(-80, 0) },
    },
    corridors: {
      o: { id: 'o', name: 'Ost', a: 'm', b: 'e', shape: [], cross: [{ at: 0, profile: PROFILE }], smooth: true },
      n: { id: 'n', name: 'Nord', a: 'm', b: 'nn', shape: [], cross: [{ at: 0, profile: PROFILE }], smooth: true },
      w: { id: 'w', name: 'West', a: 'w', b: 'm', shape: [], cross: [{ at: 0, profile: PROFILE }], smooth: true },
    },
  };
  await upload(page, 'alt-netz.json', { version: 1, name: 'Alt mit Netz', basemap: 'none', view: { center: ll(0, 0), zoom: 17.6 }, net: legacyNet });
  s = await imported(5);
  expect(s.name).toBe('Alt mit Netz');
  const j = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes.m.junction)));
  expect(j.roles, 'Rollen auf a|b umgestellt').toEqual({ 'o:a': 'main', 'w:b': 'main', 'n:a': 'yield' });
  expect(j.armCrossing, 'Querung je Arm umgestellt').toEqual({ 'n:a': 'zebra' });
  await app.expectHealthy('v1 mit Netz: ');

  // Schema 2
  await upload(page, 'zwei.streetlab.json', { format: 'streetlab', schema: 2, name: 'Schema zwei', basemap: 'none', net: oneRoadNet('z') });
  s = await imported(6);
  expect([s.name, s.corridors]).toEqual(['Schema zwei', 1]);
  expect((await docOf(app, s.id)).schema, 'als Schema 3 gespeichert').toBe(3);

  // beschädigtes Netz wird repariert
  const broken = oneRoadNet('k');
  broken.corridors.kc2 = { id: 'kc2', name: 'Ohne Knoten', a: 'kn1', b: 'fehlt', shape: [], cross: [{ at: 0, profile: PROFILE }], smooth: true };
  broken.corridors.kc1.cross = [{ at: 0.6, profile: PROFILE }, { at: 0.2, profile: PROFILE }];
  broken.nodes.waise = { id: 'waise', pos: ll(0, -80) };
  await upload(page, 'kaputt.streetlab.json', { format: 'streetlab', schema: 3, name: 'Repariert', basemap: 'none', net: broken });
  s = await imported(7);
  expect([s.name, s.names]).toEqual(['Repariert', ['Dateistraße']]);
  const notes = await app.ev(() => window.__streetlab.store.loadNotes);
  expect(notes.some((n) => /^\d+ beschädigte Stellen im Netz behoben$/.test(n)), `Hinweis ${JSON.stringify(notes)}`).toBeTruthy();
  const net = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
  expect(Object.keys(net.nodes).sort(), 'Waise entfernt').toEqual(['kn1', 'kn2']);
  expect(net.corridors.kc1.cross.map((c) => c.at), 'Ereignisse sortiert, erstes bei 0').toEqual([0, 0.6]);
  expect(await app.checkNet(), 'Netz gültig').toEqual([]);
  await app.expectHealthy('repariert: ');
  expect((await toasts(page)).filter((t) => t.kind === 'error'), 'keine Fehlermeldung').toEqual([]);
});

test('Projekte: Hochladen einer Datei ohne Namen übernimmt den Dateinamen', async ({ page, app, expect }) => {
  await upload(page, 'Ohne Namen.streetlab.json', { format: 'streetlab', schema: 3, basemap: 'none', net: oneRoadNet() });
  await expect.poll(async () => (await S(app)).projects.length === 2, { timeout: 15000, message: 'importiert' });
  await app.settled();
  expect((await S(app)).name, 'Name aus dem Dateinamen').toBe('Ohne Namen');
});

test('Projekte: Hochladen fehlerhafter Dateien meldet den Grund, aktuelles Projekt bleibt', async ({ page, app, expect }) => {
  app.allowConsole(/Keine gültige JSON-Datei|neueren Version|Keine Streetlab-Datei|Version der Datei fehlt/);
  await addRoad(app, [-50, 0], [50, 0], 'Bleibt');
  await app.settled();
  const before = await S(app);
  const doc = await app.project();
  const cases = [
    ['kein.json', 'das ist { kein JSON', 'Öffnen fehlgeschlagen: Keine gültige JSON-Datei'],
    ['zukunft.streetlab.json', JSON.stringify({ format: 'streetlab', schema: 99, name: 'Zukunft', net: { nodes: {}, corridors: {} } }), 'Öffnen fehlgeschlagen: Die Datei stammt aus einer neueren Version von Streetlab (Format 99)'],
    ['leer.json', '{}', 'Öffnen fehlgeschlagen: Keine Streetlab-Datei'],
    ['ohne-version.streetlab.json', JSON.stringify({ format: 'streetlab', name: 'X', net: { nodes: {}, corridors: {} } }), 'Öffnen fehlgeschlagen: Version der Datei fehlt'],
  ];
  for (const [name, content, msg] of cases) {
    await clearToasts(page);
    await upload(page, name, content);
    await expect.poll(async () => (await toasts(page)).length > 0, { message: `Meldung zu ${name}` });
    expect(await toasts(page), name).toEqual([{ kind: 'error', text: msg }]);
    await app.settled();
    const s = await S(app);
    expect([s.id, s.name, s.projects.length, s.readonly], `${name}: Projekt unverändert`).toEqual([before.id, before.name, before.projects.length, false]);
    expect(await app.project(), `${name}: Stand unverändert`).toEqual(doc);
  }
  expect(await docOf(app, before.id), 'gespeicherter Stand unverändert').toEqual(doc);
});

// ---------------------------------------------------------------- verknüpfte Datei

test('Datei: verknüpfen schreibt sofort, Änderungen schreiben mit, Lösen beendet, Datei öffnen verknüpft neu', async ({ page, app, expect }) => {
  await installFs(page);
  await addRoad(app, [-50, 0], [50, 0], 'Vorher');
  await app.settled();
  await openFold(page);
  await page.click('#panel [data-action=project-link]');
  await expect.poll(async () => (await S(app)).file?.state === 'ok', { message: 'verknüpft' });
  await app.settled();
  expect(await page.evaluate(() => window.__e2ePicks), 'vorgeschlagener Dateiname').toEqual(['E2E.streetlab.json']);
  expect(JSON.parse(await fsRead(page, 'x.streetlab.json')), 'sofort geschrieben').toEqual(await app.project());
  expect(await statusbar(page), 'Statusleiste').toEqual({ state: 'saved', text: 'Gespeichert · x.streetlab.json' });
  expect((await S(app)).projects[0].file).toBe('x.streetlab.json');
  expect(await idbGet(app, `fh:${(await S(app)).id}`), 'Handle gemerkt').toEqual({ handle: 'x.streetlab.json' });

  await addRoad(app, [-50, 20], [50, 20], 'Mit');
  await app.settled();
  expect(JSON.parse(await fsRead(page, 'x.streetlab.json')), 'Änderung mitgeschrieben').toEqual(await app.project());
  expect(await statusbar(page)).toEqual({ state: 'saved', text: 'Gespeichert · x.streetlab.json' });

  // Lösen
  await openFold(page);
  await page.click('#panel [data-action=project-unlink]');
  await expect.poll(async () => (await S(app)).file === null, { message: 'gelöst' });
  const frozen = await fsRead(page, 'x.streetlab.json');
  await addRoad(app, [-50, 40], [50, 40], 'Danach');
  await app.settled();
  expect(await fsRead(page, 'x.streetlab.json'), 'nach Lösen nicht mehr geschrieben').toBe(frozen);
  expect((await S(app)).names, 'im Browser gespeichert').toEqual(['Danach', 'Mit', 'Vorher']);
  expect(Object.keys((await docOf(app, (await S(app)).id)).net.corridors)).toHaveLength(3);
  expect(await statusbar(page)).toEqual({ state: 'saved', text: 'Im Browser gespeichert' });
  expect((await S(app)).projects[0].file, 'Verzeichnis ohne Datei').toBe(null);
  expect(await idbGet(app, `fh:${(await S(app)).id}`), 'Handle entfernt').toBe(undefined);

  // Datei öffnen
  await fsWrite(page, 'y.streetlab.json', JSON.stringify({ format: 'streetlab', schema: 3, name: 'Aus Datei', basemap: 'none', net: oneRoadNet() }));
  const prev = (await S(app)).id;
  await openFold(page);
  await page.click('#panel [data-action=project-open-file]');
  await expect.poll(async () => (await S(app)).name === 'Aus Datei', { message: 'Datei geöffnet' });
  await app.settled();
  let s = await S(app);
  expect(s.id !== prev && s.projects.length === 2, 'neues Projekt').toBeTruthy();
  expect(s.file, 'verknüpft').toEqual({ name: 'y.streetlab.json', state: 'ok' });
  expect(s.names).toEqual(['Dateistraße']);
  expect(s.projects.find((p) => p.id === s.id).file).toBe('y.streetlab.json');
  await addRoad(app, [-40, 80], [40, 80], 'In y');
  await app.settled();
  const y = JSON.parse(await fsRead(page, 'y.streetlab.json'));
  expect(Object.values(y.net.corridors).map((c) => c.name).sort(), 'Änderung in y mitgeschrieben').toEqual(['Dateistraße', 'In y']);
  expect(await fsRead(page, 'x.streetlab.json'), 'x unberührt').toBe(frozen);
  await app.expectHealthy();
});

test('Datei: nach Neuladen braucht die Datei wieder Zugriff — verweigert bleibt, erlaubt schreibt sofort', async ({ page, app, expect }) => {
  await installFs(page);
  await openFold(page);
  await page.click('#panel [data-action=project-link]');
  await expect.poll(async () => (await S(app)).file?.state === 'ok', { message: 'verknüpft' });
  await app.settled();
  const linked = await fsRead(page, 'x.streetlab.json');
  await fsCfg(page, { query: 'prompt', request: 'denied' });
  await app.reload();
  expect((await S(app)).file, 'Zustand nach Neuladen').toEqual({ name: 'x.streetlab.json', state: 'permission' });
  let b = await banner(page);
  expect(b, 'Banner').toEqual({ state: 'permission', text: 'Die Projektdatei „x.streetlab.json“ braucht nach dem Neuladen wieder Schreibzugriff.', buttons: ['Zugriff erneuern'] });
  await openFold(page);
  expect((await foldStatus(page)).text, 'Status in der Gruppe').toBe('Gespeichert · Datei „x.streetlab.json“: Zugriff erneuern');
  expect(await page.locator('#panel [data-action=project-permission]').count(), 'Knopf in der Gruppe').toBe(1);

  // Änderung ohne Zugriff: Browser ja, Datei nein
  await addRoad(app, [-50, 0], [50, 0], 'Ohne Zugriff');
  await app.settled();
  expect(await fsRead(page, 'x.streetlab.json'), 'Datei unverändert').toBe(linked);
  expect(Object.keys((await docOf(app, (await S(app)).id)).net.corridors), 'im Browser gespeichert').toHaveLength(1);

  // verweigert
  await bannerButton(page, 'Zugriff erneuern').click();
  await app.settled();
  expect((await S(app)).file?.state, 'verweigert').toBe('permission');
  b = await banner(page);
  expect(b?.state, 'Banner bleibt').toBe('permission');
  expect(await fsRead(page, 'x.streetlab.json'), 'Datei weiter unverändert').toBe(linked);
  expect((await toasts(page)).length, 'keine Fehlermeldung').toBe(0);

  // erlaubt
  await fsCfg(page, { request: 'granted' });
  await bannerButton(page, 'Zugriff erneuern').click();
  await expect.poll(async () => (await S(app)).file?.state === 'ok', { message: 'Zugriff erteilt' });
  await app.settled();
  expect(await banner(page), 'Banner weg').toBe(null);
  expect(JSON.parse(await fsRead(page, 'x.streetlab.json')), 'sofort geschrieben').toEqual(await app.project());
  expect(await statusbar(page)).toEqual({ state: 'saved', text: 'Gespeichert · x.streetlab.json' });
});

test('Datei: Schreibfehler → Banner mit Erneut versuchen; Abbrechen im Dateidialog meldet nichts', async ({ page, app, expect }) => {
  app.allowConsole(/Speichern fehlgeschlagen/);
  await installFs(page);
  await openFold(page);
  await page.click('#panel [data-action=project-link]');
  await expect.poll(async () => (await S(app)).file?.state === 'ok', { message: 'verknüpft' });
  await app.settled();
  await fsCfg(page, { failWrite: true });
  await addRoad(app, [-50, 0], [50, 0], 'Gesperrt');
  await waitState(app, expect, 'error');
  let s = await S(app);
  expect(s.file, 'Datei-Zustand').toEqual({ name: 'x.streetlab.json', state: 'error', error: 'Datei ist gesperrt (Test)' });
  let b = await banner(page);
  expect(b, 'Banner').toEqual({ state: 'error', text: 'Speichern fehlgeschlagen: Datei ist gesperrt (Test)', buttons: ['Herunterladen', 'Erneut versuchen'] });
  expect((await statusbar(page)).state).toBe('error');
  // weiterhin gesperrt: Erneut versuchen scheitert wieder
  await bannerButton(page, 'Erneut versuchen').click();
  await app.settled();
  expect(await app.saveState(), 'weiter Fehler').toBe('error');
  // Sperre weg
  await fsCfg(page, { failWrite: false });
  await bannerButton(page, 'Erneut versuchen').click();
  await waitState(app, expect, 'saved');
  await app.settled();
  expect(await banner(page), 'Banner weg').toBe(null);
  expect((await S(app)).file?.state).toBe('ok');
  expect(JSON.parse(await fsRead(page, 'x.streetlab.json')), 'Datei aktuell').toEqual(await app.project());

  // Abbrechen im Dateidialog
  await openFold(page);
  await page.click('#panel [data-action=project-unlink]');
  await expect.poll(async () => (await S(app)).file === null, { message: 'gelöst' });
  await fsCfg(page, { abort: true });
  await clearToasts(page);
  const n = (await S(app)).projects.length;
  await paletteCommands(page, 'verknüpfen');
  await page.click('[data-dialog=palette] [data-command=project-link]');
  await openFold(page);
  await page.click('#panel [data-action=project-open-file]');
  await app.settled();
  await sleep(300);
  expect(await page.evaluate(() => window.__e2ePicks.length), 'Dialog wurde gefragt').toBe(2);
  expect(await toasts(page), 'keine Meldung beim Abbrechen').toEqual([]);
  s = await S(app);
  expect([s.file, s.projects.length, s.state], 'nichts geändert').toEqual([null, n, 'saved']);
});

test('Datei: ohne File System Access keine Datei-Zeile und kein Verknüpfen in der Palette', async ({ page, app, expect }) => {
  // mit Schnittstelle: vorhanden
  let ids = await paletteCommands(page, 'projekt');
  expect(ids.includes('project-link'), 'Palette mit Verknüpfen').toBe(true);
  await closePalette(page);
  await openFold(page);
  expect(await page.locator('#panel [data-action=project-link]').count()).toBe(1);

  await page.addInitScript(() => {
    for (const k of ['showSaveFilePicker', 'showOpenFilePicker']) Object.defineProperty(window, k, { value: undefined, configurable: true, writable: true });
  });
  await app.reload();
  expect(await app.ev(() => window.__streetlab.store.fileSupported)).toBe(false);
  await openFold(page);
  for (const a of ['project-link', 'project-open-file', 'project-unlink', 'project-permission'])
    expect(await page.locator(`#panel [data-action=${a}]`).count(), `kein ${a}`).toBe(0);
  expect(await page.locator('#panel [data-file]').count()).toBe(0);
  expect(await page.locator('#panel [data-action=project-download]').count(), 'Herunterladen bleibt').toBe(1);
  expect(await page.locator('#panel [data-action=project-import]').count(), 'Hochladen bleibt').toBe(1);
  ids = await paletteCommands(page, 'projekt');
  expect(ids.includes('project-link'), 'Palette ohne Verknüpfen').toBe(false);
  expect(ids.includes('project-download') && ids.includes('project-upload') && ids.includes('project-new'), 'übrige Projektbefehle').toBe(true);
  await closePalette(page);
});

// ---------------------------------------------------------------- Lesefehler

test('Lesefehler: unlesbarer Stand → schreibgeschützt, Sichern, Herunterladen, Neues Projekt, nie überschrieben', async ({ page, app, expect }) => {
  app.allowConsole(/ließ sich nicht lesen/);
  const id = (await S(app)).id;
  const RAW = 'Müll{ kein JSON';
  await idbPut(app, `doc:${id}`, RAW);
  const dump = await idbDump(app);
  await app.reload();
  let s = await S(app);
  const reason = 'Das Projekt „E2E“ ließ sich nicht lesen: Keine gültige JSON-Datei';
  expect([s.readonly, s.state, s.reason], 'schreibgeschützt').toEqual([true, 'readonly', reason]);
  const b = await banner(page);
  expect(b, 'Banner').toEqual({
    state: 'readonly',
    text: `${reason}. Der gespeicherte Stand bleibt unverändert; Änderungen hier werden nicht gespeichert.`,
    buttons: ['Gespeicherten Stand sichern', 'Herunterladen', 'Neues Projekt'],
  });
  await openFold(page);
  expect(await page.textContent('#panel [data-notice=readonly]'), 'Hinweis in der Gruppe').toBe(reason);
  expect((await foldStatus(page)).state).toBe('readonly');
  expect((await statusbar(page)).state).toBe('readonly');
  expect(await page.locator('#panel [data-action=project-link]').isDisabled(), 'Verknüpfen gesperrt').toBe(true);

  const base = await app.ev(() => window.__streetlab.store.fileBase());
  let d = await download(page, () => bannerButton(page, 'Gespeicherten Stand sichern').click());
  expect(d.name, 'Name der Sicherung').toBe(`${base}-unlesbar.json`);
  expect(d.text, 'Rohinhalt unverändert').toBe(RAW);
  d = await download(page, () => bannerButton(page, 'Herunterladen').click());
  expect(d.name).toBe(`${base}.streetlab.json`);
  expect(JSON.parse(d.text).format).toBe('streetlab');

  // Änderungen werden nie geschrieben (leerer Stand hat keine Ansicht)
  await jump(app, 0, 0, 17.6);
  await app.draw([[-50, 0], [50, 0]]);
  await addRoad(app, [-50, 40], [50, 40], 'Nie gespeichert');
  await app.settled();
  await sleep(600);
  s = await S(app);
  expect(s.corridors, 'Änderungen im Speicher').toBeGreaterThanOrEqual(2);
  expect(s.state).toBe('readonly');
  expect(await idbDump(app), 'IndexedDB byte-gleich').toEqual(dump);

  // Ausweg: neues Projekt
  await bannerButton(page, 'Neues Projekt').click();
  await expect.poll(async () => !(await S(app)).readonly, { message: 'Schutz aufgehoben' });
  await app.settled();
  s = await S(app);
  expect([s.name, s.corridors, s.state, s.projects.length]).toEqual(['Neues Projekt', 0, 'saved', 2]);
  expect(await banner(page), 'Banner weg').toBe(null);
  expect(await idbGet(app, `doc:${id}`), 'unlesbarer Stand bleibt erhalten').toBe(RAW);
});

test('Lesefehler: schreibgeschützter Stand trägt den Namen des unlesbaren Projekts', async ({ page, app, expect }) => {
  app.allowConsole(/ließ sich nicht lesen/);
  const id = (await S(app)).id;
  await idbPut(app, `doc:${id}`, 'Müll');
  await app.reload();
  expect((await S(app)).readonly).toBe(true);
  expect(await page.textContent('.tb-project'), 'Topbar zeigt das Projekt aus der Liste').toBe('E2E');
  const d = await download(page, () => bannerButton(page, 'Gespeicherten Stand sichern').click());
  expect(d.name, 'Sicherung nach dem Projektnamen').toBe('E2E-unlesbar.json');
});

test('Lesefehler: unlesbares anderes Projekt öffnet leer und schreibgeschützt, Wechsel hebt den Schutz auf', async ({ page, app, expect }) => {
  await addRoad(app, [-50, 0], [50, 0], 'Gut');
  await app.settled();
  const A = (await S(app)).id;
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== A, { message: 'B' });
  await addRoad(app, [-50, 30], [50, 30], 'In B');
  await app.settled();
  const B = (await S(app)).id;
  await openFold(page);
  await listItem(page, A).locator('[data-action=project-open]').click();
  await expect.poll(async () => (await S(app)).id === A, { message: 'A' });
  await app.settled();
  const RAW = JSON.stringify({ format: 'streetlab', schema: 3, name: 'B', net: { nodes: 5 } });
  await idbPut(app, `doc:${B}`, RAW);

  await openFold(page);
  await listItem(page, B).locator('[data-action=project-open]').click();
  await expect.poll(async () => (await S(app)).id === B, { message: 'B geöffnet' });
  await app.settled();
  let s = await S(app);
  const reason = 'Das Projekt „Neues Projekt“ ließ sich nicht lesen: Netz fehlt oder ist beschädigt';
  expect([s.readonly, s.state, s.reason, s.corridors, s.name], 'leer und schreibgeschützt').toEqual([true, 'readonly', reason, 0, 'Neues Projekt']);
  const b = await banner(page);
  expect(b?.state).toBe('readonly');
  expect(b?.buttons).toEqual(['Gespeicherten Stand sichern', 'Herunterladen', 'Neues Projekt']);
  const d = await download(page, () => bannerButton(page, 'Gespeicherten Stand sichern').click());
  expect([d.name, d.text]).toEqual(['Neues Projekt-unlesbar.json', RAW]);
  await addRoad(app, [-30, 30], [30, 30], 'Nie');
  await app.settled();
  await sleep(600);
  expect(await idbGet(app, `doc:${B}`), 'B nicht überschrieben').toBe(RAW);

  // Wechsel zu A
  await openFold(page);
  await listItem(page, A).locator('[data-action=project-open]').click();
  await expect.poll(async () => (await S(app)).id === A, { message: 'zurück zu A' });
  await app.settled();
  s = await S(app);
  expect([s.readonly, s.state, s.names]).toEqual([false, 'saved', ['Gut']]);
  expect(await banner(page), 'Banner weg').toBe(null);
  await addRoad(app, [-30, 60], [30, 60], 'Wieder gespeichert');
  await app.settled();
  expect(Object.values((await docOf(app, A)).net.corridors).map((c) => c.name).sort(), 'A speichert wieder').toEqual(['Gut', 'Wieder gespeichert']);
  expect(await idbGet(app, `doc:${B}`)).toBe(RAW);
});

test('Lesefehler: IndexedDB-Schreiben scheitert → Banner, Erneut versuchen nach Behebung', async ({ page, app, expect }) => {
  app.allowConsole(/Speichern fehlgeschlagen/);
  await watchSaves(app);
  const id = (await S(app)).id;
  await app.ev(() => (window.__e2e.failPut = 'doc:'));
  await addRoad(app, [-50, 0], [50, 0], 'Scheitert');
  await waitState(app, expect, 'error');
  expect(await banner(page), 'Banner').toEqual({ state: 'error', text: 'Speichern fehlgeschlagen: Speicher voll (Test)', buttons: ['Herunterladen', 'Erneut versuchen'] });
  await openFold(page);
  expect(await foldStatus(page), 'Status').toEqual({ state: 'error', text: 'Speichern fehlgeschlagen: Speicher voll (Test)' });
  expect((await statusbar(page)).state).toBe('error');
  expect(Object.keys((await docOf(app, id)).net.corridors), 'nicht gespeichert').toHaveLength(0);
  // weiter gestört
  await bannerButton(page, 'Erneut versuchen').click();
  await app.settled();
  expect(await app.saveState()).toBe('error');
  // behoben
  await app.ev(() => (window.__e2e.failPut = null));
  await bannerButton(page, 'Erneut versuchen').click();
  await waitState(app, expect, 'saved');
  await app.settled();
  expect(await banner(page), 'Banner weg').toBe(null);
  expect(Object.values((await docOf(app, id)).net.corridors).map((c) => c.name)).toEqual(['Scheitert']);
  expect(await statusbar(page)).toEqual({ state: 'saved', text: 'Im Browser gespeichert' });
});

// ---------------------------------------------------------------- Altbestand

test('Altbestand: localStorage streetlab.project.v1 wird Projekt, Schlüssel entfernt, nicht doppelt', { project: fixture('mein-stadtteil.json') }, async ({ app, expect }) => {
  const v1 = fixture('mein-stadtteil.json');
  let s = await S(app);
  expect([s.name, s.projects.length], 'ein übernommenes Projekt').toEqual([v1.name, 1]);
  expect(s.corridors).toBeGreaterThan(0);
  expect(await app.ev(() => localStorage.getItem('streetlab.project.v1')), 'Schlüssel entfernt').toBe(null);
  const idx = await idbGet(app, 'lib:index');
  expect([idx.current, idx.legacyDone], 'Verzeichnis').toEqual([s.id, true]);
  expect((await docOf(app, s.id)).schema).toBe(3);
  const doc = await app.project();
  await app.reload();
  s = await S(app);
  expect(s.projects.length, 'nach Neuladen nicht doppelt').toBe(1);
  expect(await app.project()).toEqual(doc);
  await app.expectHealthy();
});

test('Altbestand: IndexedDB-Altschlüssel wird einmalig übernommen (legacyDone)', { project: false }, async ({ app, expect }) => {
  let s = await S(app);
  expect([s.name, s.projects.length], 'erster Start ohne Altbestand').toEqual(['Mein Stadtteil', 1]);
  expect((await idbGet(app, 'lib:index')).legacyDone).toBe(true);
  const v1 = fixture('mein-stadtteil-2.json');
  await idbPut(app, 'streetlab.project.v1', v1);
  const idx = await idbGet(app, 'lib:index');
  delete idx.legacyDone;
  await idbPut(app, 'lib:index', idx);
  await app.reload();
  s = await S(app);
  expect(s.projects.length, 'übernommen').toBe(2);
  expect(s.name, 'übernommenes ist aktuell').toBe(v1.name);
  expect(s.corridors).toBeGreaterThan(0);
  expect((await idbGet(app, 'lib:index')).legacyDone, 'nur einmal').toBe(true);
  await app.reload();
  expect((await S(app)).projects.length, 'nach erneutem Laden nicht doppelt').toBe(2);
  await app.expectHealthy();
});

test('Altbestand: unlesbarer localStorage-Stand → schreibgeschützt, Bestand bleibt', { project: false, storage: { 'streetlab.project.v1': '{kaputt' } }, async ({ page, app, expect }) => {
  takeError(app, /^Konsole: Das gespeicherte Projekt ließ sich nicht übernehmen: Keine gültige JSON-Datei$/, expect);
  app.allowConsole(/ließ sich nicht übernehmen/);
  const s = await S(app);
  const reason = 'Das gespeicherte Projekt ließ sich nicht übernehmen: Keine gültige JSON-Datei';
  expect([s.readonly, s.state, s.reason], 'schreibgeschützt').toEqual([true, 'readonly', reason]);
  const b = await banner(page);
  expect(b?.state).toBe('readonly');
  expect(b?.text.startsWith(reason), `Banner „${b?.text}“`).toBeTruthy();
  expect(await app.ev(() => localStorage.getItem('streetlab.project.v1')), 'Altbestand bleibt').toBe('{kaputt');
  await addRoad(app, [-50, 0], [50, 0], 'Nie');
  await app.settled();
  await sleep(600);
  const keys = Object.keys(await idbDump(app));
  expect(keys.filter((k) => k.startsWith('doc:')), 'nichts geschrieben').toEqual([]);
});

// ---------------------------------------------------------------- Einstellungen und Größe

test('Einstellungen: Simulation, Markierung, Verkehr und Hintergrund gespeichert und beim Projektwechsel mitgenommen', async ({ page, app, expect }) => {
  await addRoad(app, [-50, 0], [50, 0], 'Einstellungen');
  await app.settled();
  const A = (await S(app)).id;
  await page.click('#panel [data-fold=look] .segmented button[data-value=us]');
  await app.settled();
  await page.click('#panel [data-action=traffic] .track');
  await app.settled();
  await page.selectOption('#panel select[data-action=basemap]', 'sat');
  await page.click('#panel [data-action=sim-prefill] .track');
  await app.ev(() => window.__streetlab.sim.update({ demand: 1.5, start: 7 * 3600 }));
  await app.settled();
  const want = { markingStyle: 'us', traffic: true, basemap: 'sat', sim: { prefill: false, demand: 1.5, start: 25200 } };
  const pick = (d) => ({ markingStyle: d.markingStyle, traffic: d.traffic, basemap: d.basemap, sim: d.sim });
  expect(pick(await docOf(app, A)), 'gespeichert').toEqual(want);

  const ui = () =>
    page.evaluate(() => ({
      style: document.querySelector('#panel [data-fold=look] .segmented button.on')?.dataset.value,
      traffic: document.querySelector('#panel [data-action=traffic] input')?.checked,
      basemap: document.querySelector('#panel select[data-action=basemap]')?.value,
      prefill: document.querySelector('#panel [data-action=sim-prefill] input')?.checked,
      demand: window.__streetlab.sim.settings().demand,
    }));
  const uiA = { style: 'us', traffic: true, basemap: 'sat', prefill: false, demand: 1.5 };
  expect(await ui(), 'Oberfläche A').toEqual(uiA);

  await app.reload();
  expect(pick(await app.project()), 'nach Neuladen').toEqual(want);
  expect(await ui(), 'Oberfläche nach Neuladen').toEqual(uiA);
  expect(await rasterOn(app)).toEqual(['sat']);

  // neues Projekt: Vorgaben
  await openFold(page);
  await page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await S(app)).id !== A, { message: 'B' });
  await app.settled();
  const B = (await S(app)).id;
  expect(pick(await app.project()), 'B ohne Einstellungen').toEqual({ markingStyle: undefined, traffic: undefined, basemap: undefined, sim: undefined });
  expect(await ui(), 'Oberfläche B').toEqual({ style: 'de', traffic: false, basemap: 'sat', prefill: true, demand: 1 });
  await page.selectOption('#panel select[data-action=basemap]', 'none');
  await app.settled();
  expect(await rasterOn(app)).toEqual([]);

  // zurück zu A
  await openFold(page);
  await listItem(page, A).locator('[data-action=project-open]').click();
  await expect.poll(async () => (await S(app)).id === A, { message: 'A' });
  await app.settled();
  expect(pick(await app.project()), 'A mitgenommen').toEqual(want);
  expect(await ui(), 'Oberfläche A nach Wechsel').toEqual(uiA);
  expect(await rasterOn(app), 'Luftbild in A').toEqual(['sat']);

  // und wieder B
  await openFold(page);
  await listItem(page, B).locator('[data-action=project-open]').click();
  await expect.poll(async () => (await S(app)).id === B, { message: 'B' });
  await app.settled();
  expect(await ui(), 'Oberfläche B nach Wechsel').toEqual({ style: 'de', traffic: false, basemap: 'none', prefill: true, demand: 1 });
  expect(await rasterOn(app)).toEqual([]);
});

/** Raster mit genau n Straßenzügen im aktuellen Format */
function grid(n) {
  const G = 50;
  const D = 110;
  const net = { nodes: {}, corridors: {} };
  const nid = (i, j) => `n${i}_${j}`;
  for (let i = 0; i <= G; i++) for (let j = 0; j < G; j++) net.nodes[nid(i, j)] = { id: nid(i, j), pos: ll(i * D - 2750, j * D - 2750) };
  let cid = 0;
  let sid = 0;
  const prof = () => PROFILE.map((s) => ({ ...s, id: `s${sid++}` }));
  const add = (a, b, name) => {
    const id = `c${cid++}`;
    net.corridors[id] = { id, name, a, b, shape: [], cross: [{ at: 0, profile: prof() }], smooth: true };
  };
  for (let j = 0; j < G && cid < n; j++) for (let i = 0; i < G && cid < n; i++) add(nid(i, j), nid(i + 1, j), `Querstraße ${j}`);
  for (let i = 0; i <= G && cid < n; i++) for (let j = 0; j < G - 1 && cid < n; j++) add(nid(i, j), nid(i, j + 1), `Längsstraße ${i}`);
  while (cid < n) {
    const k = cid;
    net.nodes[`x${k}a`] = { id: `x${k}a`, pos: ll(-3000 - k * 30, -3000) };
    net.nodes[`x${k}b`] = { id: `x${k}b`, pos: ll(-3000 - k * 30, -2900) };
    add(`x${k}a`, `x${k}b`, `Extra ${k}`);
  }
  return { format: 'streetlab', schema: 3, name: 'Raster', basemap: 'none', view: { center: ll(0, 0), zoom: 15 }, net };
}

test('Leistung: großes Netz (5.000 Straßenzüge) speichert in < 2 s und lädt neu in < 5 s', { timeout: 180000 }, async ({ page, app, expect }) => {
  const doc = grid(5000);
  expect(Object.keys(doc.net.corridors).length).toBe(5000);
  // Übernehmen und erstes Bild (Darstellung blockiert den Hauptthread, gehört nicht zum Speichern)
  const replaceMs = await app.ev((doc) => {
    const t0 = performance.now();
    window.__streetlab.store.replace(doc);
    return performance.now() - t0;
  }, doc);
  expect(await app.ev((t) => window.__streetlab.settled(t), 90000), 'Darstellung fertig').toBe(true);
  const r = await app.ev(async () => {
    const s = window.__streetlab.store;
    // ganzer Stand neu
    s.scheduleSave();
    let t = performance.now();
    await s.flush();
    const full = performance.now() - t;
    // eine Änderung im großen Netz
    s.edit((net) => window.__streetlab.net.setCorridorProps(net, 'c1234', { name: 'Geändert' }), { reason: 'props' });
    t = performance.now();
    await s.flush();
    return { full, edit: performance.now() - t, state: s.saveState, bytes: s.savedBytes };
  });
  expect(r.state).toBe('saved');
  expect(r.full, `Speichern ${Math.round(r.full)} ms (Übernehmen ${Math.round(replaceMs)} ms)`).toBeLessThan(2000);
  expect(r.edit, `Speichern nach Änderung ${Math.round(r.edit)} ms`).toBeLessThan(2000);
  expect(await app.ev((t) => window.__streetlab.settled(t), 30000), 'nach Änderung fertig').toBe(true);
  const id = (await S(app)).id;
  expect(Object.keys((await docOf(app, id)).net.corridors).length, 'gespeichert').toBe(5000);
  await openFold(page);
  const meta = await listItem(page, id).locator('span.muted').textContent();
  expect(r.bytes, 'über 1 MB').toBeGreaterThan(1e6);
  const mb = /· (\d+),(\d) MB$/.exec(meta);
  expect(mb, `Größe in MB: „${meta}“`).toBeTruthy();
  expect(+`${mb[1]}.${mb[2]}`, 'MB-Wert').toBeCloseTo(r.bytes / 1e6, 0.051);

  // Neuladen: Projekt geladen, Netz gezeichnet, Karte ruhig
  const t0 = Date.now();
  app.reloading = true;
  await page.reload({ waitUntil: 'commit' });
  const at = async (fn) => (await page.waitForFunction(fn, null, { timeout: 60000, polling: 25 }), Date.now() - t0);
  const tStore = await at(() => window.__streetlab?.store?.project.roads.length === 5000);
  const tDrawn = await at(() => window.__streetlab?.lastBuildMs !== undefined);
  await page.waitForFunction(() => window.__streetlab?.settled, null, { timeout: 60000 });
  expect(await app.ev((t) => window.__streetlab.settled(t), 60000), 'nach Neuladen fertig').toBe(true);
  const tIdle = Date.now() - t0;
  app.reloading = false;
  expect((await app.counts()).corridors).toBe(5000);
  expect(await app.checkNet(), 'Netz gültig').toEqual([]);
  expect((await app.project()).net.corridors.c1234.name, 'Änderung nach Neuladen da').toBe('Geändert');
  const times = `Projekt geladen ${tStore} ms, Netz gezeichnet ${tDrawn} ms, Karte ruhig ${tIdle} ms`;
  expect(tStore, `Neuladen: ${times}`).toBeLessThan(5000);
  expect(tDrawn, `Neuladen bis zur Darstellung: ${times}`).toBeLessThan(5000);
});
