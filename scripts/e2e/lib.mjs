// Gerüst für deterministische Bedientests: Server, Browser, feste Umgebung, Hilfen, Prüfungen.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const PORT = +(process.env.PORT ?? 5180);
export const BASE = `http://localhost:${PORT}/`;
export const VIEWPORT = { width: 1400, height: 900 };
/** Ursprung der Testkoordinaten (Stuttgart, wie scripts/scenes.mjs) */
export const O = [9.1706, 48.7795];
const KX = Math.cos((O[1] * Math.PI) / 180);
/** Meter relativ zum Ursprung → Länge/Breite */
export const ll = (x, y) => [O[0] + x / (111320 * KX), O[1] + y / 111320];
/** Länge/Breite → Meter relativ zum Ursprung */
export const xy = ([lng, lat]) => [(lng - O[0]) * 111320 * KX, (lat - O[1]) * 111320];
/** feste Uhrzeit beim Seitenstart (Mittwoch, 15.07.2026, 10:00 MESZ) */
export const BASE_TIME = Date.UTC(2026, 6, 15, 8, 0, 0);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- Testfälle

const registry = [];
let currentFile = null;

/** Testfall anmelden: test(name, [optionen], async (t) => …) */
export function test(name, opts, fn) {
  if (typeof opts === 'function') [fn, opts] = [opts, {}];
  if (registry.some((r) => r.name === name)) throw new Error(`Testname doppelt: ${name}`);
  registry.push({ name, opts: opts ?? {}, fn, file: currentFile });
}
test.skip = (name) => registry.push({ name, skip: true, file: currentFile });

export const _registry = () => registry;
export const _setFile = (f) => (currentFile = f);

// ---------------------------------------------------------------- Erwartungen

export class ExpectError extends Error {}

const show = (v) => {
  try {
    const s = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? String(v);
    return s.length > 300 ? s.slice(0, 300) + '…' : s;
  } catch {
    return String(v);
  }
};
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** expect(wert, [hinweis]).toBe(…) usw., mit .not */
export function expect(actual, note) {
  const make = (neg) => {
    const ok = (cond, what) => {
      if (!!cond === neg) throw new ExpectError(`${note ? note + ': ' : ''}erwartet ${neg ? 'nicht ' : ''}${what}, erhalten ${show(actual)}`);
    };
    return {
      toBe: (v) => ok(Object.is(actual, v), show(v)),
      toEqual: (v) => ok(deepEqual(actual, v), show(v)),
      toBeTruthy: () => ok(!!actual, 'wahr'),
      toBeFalsy: () => ok(!actual, 'falsch'),
      toBeGreaterThan: (v) => ok(actual > v, `> ${v}`),
      toBeGreaterThanOrEqual: (v) => ok(actual >= v, `≥ ${v}`),
      toBeLessThan: (v) => ok(actual < v, `< ${v}`),
      toBeLessThanOrEqual: (v) => ok(actual <= v, `≤ ${v}`),
      toBeCloseTo: (v, tol = 1e-6) => ok(Math.abs(actual - v) <= tol, `${v} ± ${tol}`),
      toContain: (v) => ok(actual?.includes?.(v), `enthält ${show(v)}`),
      toHaveLength: (n) => ok(actual?.length === n, `Länge ${n}`),
      toMatch: (re) => ok(re.test(String(actual)), `passend zu ${re}`),
    };
  };
  return Object.assign(make(false), { not: make(true) });
}

/** wartet, bis fn() wahr ist (bzw. nicht wirft); kein fester Schlaf */
expect.poll = async (fn, { timeout = 5000, interval = 50, message = 'Bedingung' } = {}) => {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v !== false && v !== undefined && v !== null) return v;
      last = v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new ExpectError(`${message} nicht erreicht in ${timeout} ms (zuletzt: ${last instanceof Error ? last.message : show(last)})`);
    await sleep(interval);
  }
};

// ---------------------------------------------------------------- Server

const BUILD_DIR = join(ROOT, 'scripts', '.build', `e2e-${PORT}`);
let token = null;

/** 'app' = Streetlab aus diesem Verzeichnis, 'other' = Port belegt, null = frei */
async function probe() {
  try {
    const r = await fetch(BASE, { signal: AbortSignal.timeout(2000) });
    const t = await r.text();
    if (!r.ok || !t.includes('/src/main.ts')) return 'other';
    // Marke prüfen: liefert der Server wirklich dieses Verzeichnis aus?
    if (!token) {
      token = createHash('sha1').update(`${process.pid}-${Date.now()}`).digest('hex');
      mkdirSync(BUILD_DIR, { recursive: true });
      writeFileSync(join(BUILD_DIR, 'marke.txt'), token);
    }
    const m = await fetch(`${BASE}scripts/.build/e2e-${PORT}/marke.txt`, { signal: AbortSignal.timeout(2000) });
    return m.ok && (await m.text()).trim() === token ? 'app' : 'fremd';
  } catch {
    return null;
  }
}

/** Vite auf PORT starten oder laufenden Server nutzen */
export async function startServer() {
  const s = await probe();
  if (s === 'app') return { started: false, log: () => '', stop: async () => {} };
  if (s === 'other') throw new Error(`Port ${PORT} ist belegt, aber keine Streetlab-Seite`);
  if (s === 'fremd') throw new Error(`Port ${PORT}: Streetlab aus einem anderen Verzeichnis — anderen PORT wählen`);
  const child = spawn(process.execPath, [join(ROOT, 'node_modules/vite/bin/vite.js'), '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    env: { ...process.env, VITE_CACHE_DIR: `.vite-${PORT}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const exited = new Promise((r) => child.once('exit', r));
  const end = Date.now() + 60000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Vite beendet:\n${log}`);
    if ((await probe()) === 'app') break;
    if (Date.now() > end) {
      child.kill();
      throw new Error(`Vite antwortet nicht auf Port ${PORT}:\n${log}`);
    }
    await sleep(200);
  }
  return {
    started: true,
    log: () => log,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill();
      await Promise.race([exited, sleep(5000)]);
    },
  };
}

// ---------------------------------------------------------------- Prüfungen (Netz, Darstellung)

let checksMod = null;

/** scripts/checks.mjs samt Quellen je Port bündeln (parallele Läufe stören sich nicht) */
export async function loadChecks() {
  if (checksMod) return checksMod;
  const esbuild = await import('esbuild');
  mkdirSync(BUILD_DIR, { recursive: true });
  const file = join(BUILD_DIR, 'checks.mjs');
  await esbuild.build({
    stdin: {
      contents: "export * from './scripts/checks.mjs'; export { checkNet } from './src/core/net.ts';",
      resolveDir: ROOT,
      sourcefile: 'e2e-checks.mjs',
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    outfile: file,
    logLevel: 'error',
    plugins: [
      {
        name: 'build-alias',
        // checks.mjs lädt ./.build/*.js — hier direkt aus src
        setup: (b) => b.onResolve({ filter: /^\.\/\.build\// }, (a) => ({ path: join(ROOT, 'src', a.path.slice(8).replace(/\.js$/, '.ts')) })),
      },
    ],
  });
  checksMod = await import(pathToFileURL(file).href + `?v=${Date.now()}`);
  return checksMod;
}

// ---------------------------------------------------------------- Netzanfragen

const TRANSPARENT_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const TILE_HOSTS = /arcgisonline\.com|lgl-bw\.de|wms\.nrw\.de|geoservices\.bayern\.de|tile\.openstreetmap\.org/;
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

let osmIndex = null;
/** alle OSM-Fixtures als ein Datenbestand */
function osmFixtures() {
  if (osmIndex) return osmIndex;
  const elements = [];
  for (const f of ['osm-stuttgart.json', 'osm-echterdingen.json', 'osm-wilhelma.json'])
    elements.push(...JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8')).elements);
  return (osmIndex = indexData({ elements }));
}

/** feste Antwort der Ortssuche */
export const PLACES = [
  { place_id: 1, lat: '48.7784', lon: '9.1800', display_name: 'Schlossplatz, Stuttgart-Mitte, Stuttgart, Baden-Württemberg, Deutschland', type: 'square', class: 'place', boundingbox: ['48.7774', '48.7794', '9.1785', '9.1815'] },
  { place_id: 2, lat: '48.6450', lon: '9.0160', display_name: 'Echterdingen, Leinfelden-Echterdingen, Baden-Württemberg, Deutschland', type: 'town', class: 'place', boundingbox: ['48.6350', '48.6550', '9.0000', '9.0300'] },
];

/**
 * Alle Anfragen außer localhost abfangen. Overpass → Fixtures, Ortssuche → PLACES,
 * Kacheln → leer, Unbekanntes → abgebrochen und als Fehler gemerkt.
 */
async function routeNetwork(context, net) {
  await context.route(
    (url) => !LOCAL.has(url.hostname) && /^https?:$/.test(url.protocol),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const h = url.hostname;
      try {
        if (/overpass/.test(h)) {
          net.overpass.push(boxOfQuery(req.postData()));
          if (net.onOverpass) return await net.onOverpass(route);
          const box = boxOfQuery(req.postData());
          return await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(box ? overpass(osmFixtures(), box) : { elements: [] }) });
        }
        if (/nominatim\.openstreetmap\.org$/.test(h)) {
          net.searches.push(url.searchParams.get('q'));
          return await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(net.places) });
        }
        if (TILE_HOSTS.test(h)) return await route.fulfill({ status: 200, contentType: 'image/png', body: TRANSPARENT_PNG });
        if (/tiles\.openfreemap\.org$/.test(h))
          return await (/\.pbf$/.test(url.pathname)
            ? route.fulfill({ status: 204, body: '' })
            : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/planet/e2e/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 }) }));
        if (/fonts\.(googleapis|gstatic)\.com$/.test(h)) return await route.fulfill({ status: 200, contentType: 'text/css', body: '' });
        net.unexpected.push(`${req.method()} ${req.url()}`);
        return await route.abort('blockedbyclient');
      } catch {
        /* Seite schon geschlossen */
      }
    },
  );
}

// ---------------------------------------------------------------- feste Umgebung in der Seite

/** läuft vor jedem Skript der Seite: Zufall, Zeit, Speicher, Projekt */
function initPage([seed, base, project, storage]) {
  const stream = (s) => {
    let a = s >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  // Ladezähler im Seed: neue IDs nach Neuladen
  let loads = 0;
  try {
    loads = +(sessionStorage.getItem('e2e.loads') ?? 0);
    sessionStorage.setItem('e2e.loads', String(loads + 1));
  } catch {
    /* Rahmen ohne Speicher */
  }
  seed = (seed + Math.imul(loads, 0x9e3779b9)) >>> 0;
  // eigene Folge für App-Code, Bibliotheken ziehen zeitabhängig oft
  const appRnd = stream(seed);
  const libRnd = stream(seed ^ 0x9e3779b9);
  /** Folge nach Aufrufer: Rahmen `depth` über dieser Funktion */
  const pick = (depth) => {
    const lim = Error.stackTraceLimit;
    Error.stackTraceLimit = depth + 1;
    const st = new Error().stack ?? '';
    Error.stackTraceLimit = lim;
    return /\/src\//.test(st.split('\n')[depth + 1] ?? '') ? appRnd : libRnd;
  };
  Math.random = () => pick(2)();
  const fillWith = (arr, r) => {
    const b = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    for (let i = 0; i < b.length; i++) b[i] = Math.floor(r() * 256);
    return arr;
  };
  const fill = (arr) => fillWith(arr, pick(2));
  const uuid = () => {
    const b = fillWith(new Uint8Array(16), pick(2));
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    const x = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  };
  Object.defineProperty(Crypto.prototype, 'getRandomValues', { value: fill, configurable: true, writable: true });
  Object.defineProperty(Crypto.prototype, 'randomUUID', { value: uuid, configurable: true, writable: true });
  // feste Uhrzeit, läuft ab Seitenstart weiter
  const RealDate = Date;
  const t0 = performance.now();
  const now = () => base + Math.floor(performance.now() - t0);
  globalThis.Date = new Proxy(RealDate, {
    construct: (T, args, nt) => Reflect.construct(T, args.length ? args : [now()], nt),
    apply: () => new RealDate(now()).toString(),
    get: (T, k, r) => (k === 'now' ? now : Reflect.get(T, k, r)),
  });
  // Speicher nur beim ersten Laden des Tabs leeren (Neuladen prüft Speichern)
  if (sessionStorage.getItem('e2e.init')) return;
  sessionStorage.setItem('e2e.init', '1');
  localStorage.clear();
  indexedDB.deleteDatabase('streetlab');
  indexedDB.deleteDatabase('streetlab-osm');
  localStorage.setItem('streetlab.intro', 'off');
  for (const [k, v] of Object.entries(storage)) localStorage.setItem(k, v);
  if (project) localStorage.setItem('streetlab.project.v1', JSON.stringify(project));
}

export const hashSeed = (s) => createHash('sha1').update(s).digest().readUInt32LE(0);

/** leeres Projekt ohne Hintergrund */
export const emptyProject = (extra = {}) => ({ version: 1, name: 'E2E', roads: [], basemap: 'none', view: { center: ll(0, 0), zoom: 17.6 }, ...extra });

// ---------------------------------------------------------------- Browser und Testlauf

let browser = null;
export async function launch() {
  browser ??= await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: !process.env.HEADED });
  return browser;
}
export async function closeBrowser() {
  await browser?.close();
  browser = null;
}

/**
 * Seite für einen Test öffnen. opts: project (null = leer, false = keins), storage, places,
 * viewport, seed. Gibt { page, app, errors, net, close } zurück.
 */
export async function openApp(name, opts = {}, out = defaultOut()) {
  const b = await launch();
  const context = await b.newContext({
    viewport: opts.viewport ?? VIEWPORT,
    deviceScaleFactor: 1,
    locale: 'de-DE',
    timezoneId: 'Europe/Berlin',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    acceptDownloads: true,
  });
  const errors = [];
  const allowed = [];
  const net = { overpass: [], searches: [], unexpected: [], places: opts.places ?? PLACES, onOverpass: null };
  await routeNetwork(context, net);
  const project = opts.project === false ? null : opts.project ? { basemap: 'none', ...opts.project } : emptyProject();
  await context.addInitScript(initPage, [opts.seed ?? hashSeed(name), BASE_TIME, project, opts.storage ?? {}]);
  const page = await context.newPage();
  const isAllowed = (s) => allowed.some((re) => re.test(s));
  page.on('pageerror', (e) => !isAllowed(e.message) && errors.push(`Seitenfehler: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const s = m.text();
    if (!isAllowed(s)) errors.push(`Konsole: ${s}`);
  });
  page.on('dialog', (d) => {
    errors.push(`Dialog: ${d.message()}`);
    d.dismiss().catch(() => {});
  });
  page.on('crash', () => errors.push('Seite abgestürzt'));
  const app = helpers(page, { name, out, errors, allowed, net });
  // Neuladen ohne app.reload (z. B. Vite-Abhängigkeiten) verfälscht den Test
  page.on('framenavigated', (f) => f === page.mainFrame() && app.loaded && !app.reloading && errors.push('Seite unerwartet neu geladen'));
  await page.goto(BASE);
  await app.ready();
  app.loaded = true;
  return {
    page,
    app,
    errors,
    net,
    close: async () => {
      await context.close().catch(() => {});
    },
  };
}

export const defaultOut = () => process.env.E2E_OUT ?? join(tmpdir(), `streetlab-e2e-${PORT}`);

/** Hilfen für einen Test (t.app) */
function helpers(page, { name, out, errors, allowed, net }) {
  const ev = (fn, arg) => page.evaluate(fn, arg);
  /** Meter [x, y] → Seitenpixel */
  const px = async (x, y) => {
    const q = ll(x, y);
    return ev((q) => {
      const s = window.__streetlab.map.project(q);
      const r = document.getElementById('map').getBoundingClientRect();
      return { x: s.x + r.left, y: s.y + r.top };
    }, q);
  };
  const keyOf = { select: 'v', draw: 'd', curve: 'k', section: 'a', roundabout: 'r', import: 'b', measure: 'm', split: 's' };
  const records = [];

  const app = {
    page,
    net,
    errors,
    records,
    ll,
    xy,
    px,
    ev,
    /** App geladen und ruhig */
    async ready() {
      await page.waitForFunction(() => window.__streetlab?.settled, null, { timeout: 30000 });
      await app.settled();
    },
    /** nächstes Bild gerechnet, Speichern fertig, Karte ruht */
    async settled(timeout = 10000) {
      const ok = await ev((t) => window.__streetlab.settled(t), timeout);
      if (!ok) throw new ExpectError(`App kommt nicht zur Ruhe (${timeout} ms)`);
    },
    /** Konsolenfehler, die dieser Test erwartet */
    allowConsole(re) {
      allowed.push(re);
    },
    /** Wert in den Ergebnis-Fingerabdruck aufnehmen (Prüfung bei --repeat) */
    record(key, value) {
      records.push([key, value]);
    },

    // ---- Projekt
    /** Projekt ersetzen (altes Format mit roads oder Projektdatei) */
    async setProject(p) {
      await ev((p) => window.__streetlab.store.replace(p), { basemap: 'none', ...p });
      await app.settled();
    },
    /** gespeicherter Stand (Projektdatei-Inhalt) */
    project: () => ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.doc()))),
    /** abgeleitete Sicht: Straßen und Kreuzungseinstellungen */
    view: () => ev(() => JSON.parse(JSON.stringify({ roads: window.__streetlab.store.project.roads, junctions: window.__streetlab.store.project.junctions }))),
    counts: () =>
      ev(() => {
        const { net, roads } = window.__streetlab.store.project;
        return { corridors: Object.keys(net.corridors).length, nodes: Object.keys(net.nodes).length, roads: roads.length };
      }),
    /** Knoten mit Armanzahl */
    nodes: () =>
      ev(() => {
        const S = window.__streetlab;
        const net = S.store.project.net;
        return Object.values(net.nodes).map((n) => ({ id: n.id, pos: n.pos, arms: S.net.armsAt(net, n.id).length }));
      }),
    /** Straßenzüge mit Punkten in Metern */
    corridors: () =>
      ev(() => {
        const { roads } = window.__streetlab.store.project;
        return roads.map((r) => ({ id: r.id, name: r.name, points: r.points }));
      }).then((rs) => rs.map((r) => ({ ...r, points: r.points.map(xy) }))),
    mode: () => ev(() => window.__streetlab.editor.mode),
    saveState: () => ev(() => window.__streetlab.store.saveState),

    // ---- Bedienung
    /** Werkzeug per Taste (Standard) oder Klick im Dock */
    async tool(mode, { via = 'key' } = {}) {
      if ((await app.mode()) !== mode) {
        if (via === 'click') await page.click(`[data-tool="${mode}"]`);
        else {
          if (!keyOf[mode]) throw new Error(`keine Taste für ${mode}`);
          await page.keyboard.press(keyOf[mode]);
        }
      }
      await expect.poll(async () => (await app.mode()) === mode, { message: `Werkzeug ${mode}` });
    },
    async key(k) {
      await page.keyboard.press(k);
      await app.settled();
    },
    /** Mausbewegung zu Meter-Koordinaten */
    async move(x, y, steps = 4) {
      const p = await px(x, y);
      await page.mouse.move(p.x, p.y, { steps });
    },
    /** Klick auf Meter-Koordinaten (mit Anfahrt, damit Fang und Hover greifen) */
    async click(x, y, { button = 'left', modifiers = [] } = {}) {
      const p = await px(x, y);
      await page.mouse.move(p.x, p.y, { steps: 4 });
      for (const m of modifiers) await page.keyboard.down(m);
      await page.mouse.down({ button });
      await page.mouse.up({ button });
      for (const m of modifiers) await page.keyboard.up(m);
    },
    /** Straße zeichnen: Punkte in Metern, Enter schließt ab */
    async draw(points, { via = 'key', finish = true } = {}) {
      await app.tool('draw', { via });
      for (const [x, y] of points) await app.click(x, y);
      if (finish) {
        await page.keyboard.press('Enter');
        await app.settled();
      }
    },
    /** von a nach b ziehen (Meter) */
    async drag(a, b, { steps = 12, button = 'left' } = {}) {
      const p = await px(...a);
      const q = await px(...b);
      await page.mouse.move(p.x, p.y, { steps: 4 });
      await page.mouse.down({ button });
      await page.mouse.move(q.x, q.y, { steps });
      await page.mouse.up({ button });
      await app.settled();
    },
    /** Karte auf Meter-Punkt und Zoom setzen */
    async jump(x, y, zoom) {
      // jumpTo liefert die Karte: nicht zurückgeben
      await ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z ?? window.__streetlab.map.getZoom() }), [ll(x, y), zoom]);
      await app.settled();
    },
    async undo() {
      await page.keyboard.press('Control+z');
      await app.settled();
    },
    async redo() {
      await page.keyboard.press('Control+y');
      await app.settled();
    },
    /** Seite neu laden (Speicher bleibt), wartet auf Ruhe */
    async reload() {
      await app.settled();
      app.reloading = true;
      await page.reload();
      app.reloading = false;
      await app.ready();
    },

    // ---- Prüfungen
    /** Netz-Invarianten (src/core/net.ts checkNet) */
    async checkNet() {
      const { checkNet } = await loadChecks();
      const net = await ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
      return checkNet(net);
    },
    /** Darstellungsregeln (scripts/checks.mjs checkRender) */
    async checkRender() {
      const { checkRender } = await loadChecks();
      return checkRender(await app.view());
    },
    /** Netz und Darstellung fehlerfrei, keine Fehler bisher */
    async expectHealthy(note = '') {
      const n = await app.checkNet();
      if (n.length) throw new ExpectError(`${note}Netz ungültig: ${n.slice(0, 5).join(' · ')}`);
      const { errs } = await app.checkRender();
      if (errs.length) throw new ExpectError(`${note}Darstellung: ${errs.slice(0, 5).join(' · ')}`);
      if (errors.length) throw new ExpectError(`${note}${errors.join(' · ')}`);
    },
    /** Screenshot in den Ausgabeordner */
    async screenshot(label) {
      mkdirSync(out, { recursive: true });
      const file = join(out, `${slug(name)}-${slug(label)}.png`);
      await page.screenshot({ path: file });
      return file;
    },
  };
  return app;
}

export const slug = (s) => s.replace(/[^\wäöüÄÖÜß-]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);

/** Fingerabdruck des Endstands: Projekt + aufgezeichnete Werte */
export async function fingerprint(app) {
  const doc = await app.project().catch(() => null);
  const state = JSON.stringify({ doc, rec: app.records }, null, 1);
  return { hash: createHash('sha1').update(state).digest('hex').slice(0, 12), state };
}
