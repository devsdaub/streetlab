// Darstellung, Export (PNG, SVG, SUMO, Video) und Ansichts-Extras: Hintergrund, Kachelfehler,
// Markierung, Vorher/Nachher, Luftbild-Optik, Verkehr, Tageszeit, Straßennamen, 3D-Gebäude, Folds.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { ROOT, test, ll } from './lib.mjs';
import { scenes } from '../scenes.mjs';

// Edge öffnet für Downloads kurz eigene Ziele; deren Schließen ist kein Testfehler
process.on('unhandledRejection', (e) => {
  if (e?.name === 'TargetClosedError') return;
  throw e;
});

// ---------------------------------------------------------------- Szenen

const S = (type, width, dir = 1) => ({ id: '', type, width, dir, lineRight: 'auto' });
/** Streifen-IDs je Projekt fortlaufend (gleich in jedem Lauf) */
const ids = (p) => {
  let i = 0;
  for (const r of p.roads) for (const st of r.profile) st.id = `ve${i++}`;
  return p;
};
/** 15,5 m: Gehweg, Rad, zwei Fahrstreifen, Rad, Gehweg */
const HAUPT = () => [S('sidewalk', 2.5), S('bike', 2, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 2, 1), S('sidewalk', 2.5)];
const WOHN = () => [S('sidewalk', 2.5), S('drive', 3, -1), S('drive', 3, 1), S('sidewalk', 2.5)];
const road = (id, name, pts, profile) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: true });
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
const view = (x = 0, y = 0, zoom = 17.6) => ({ center: ll(x, y), zoom });
const scene = (name, extra = {}) => ({ ...structuredClone(scenes[name]), basemap: 'none', ...extra });

/** eine gerade Hauptstraße, 120 m lang, 15,5 m breit */
const ONE = (extra = {}) => ids({ version: 1, name: 'Gerade', view: view(), roads: [road('h', 'Hauptstraße', [[-60, 0], [60, 0]], HAUPT())], ...extra });
/** Kreuzung zweier benannter Straßen (beide werden am Knoten geteilt) */
const CROSS = (extra = {}) => ids({
  version: 1,
  name: 'Namen',
  view: view(),
  roads: [road('k', 'Königstraße', [[-100, 0], [0, 0], [100, 0]], HAUPT()), road('s', 'Schulweg', [[0, -80], [0, 0], [0, 80]], WOHN())],
  ...extra,
});
/** vier Kreuzungen mit Ampel, Vorfahrt, Rechts vor links, Allwege-Stopp */
const J = { kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: false, stopLines: true, rbRadius: 15, rbLane: 6.5 };
const GRID = () => ids({
  version: 1,
  name: 'SUMO Raster',
  view: view(0, 0, 16.4),
  junctions: {
    [key(ll(-150, 0))]: { ...J, control: 'signals' },
    [key(ll(-50, 0))]: { ...J, control: 'priority' },
    [key(ll(50, 0))]: { ...J, control: 'none', stopLines: false },
    [key(ll(150, 0))]: { ...J, control: 'allstop' },
  },
  roads: [
    road('achse', 'Achse', [[-220, 0], [-150, 0], [-50, 0], [50, 0], [150, 0], [220, 0]], WOHN()),
    ...[-150, -50, 50, 150].map((x, i) => road(`q${i}`, `Quer ${i + 1}`, [[x, -60], [x, 0], [x, 60]], WOHN())),
  ],
});

// ---------------------------------------------------------------- Hilfen

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const BASEMAP_IDS = ['sat', 'dop-bw', 'dop-nw', 'dop-by', 'osm'];
const BASEMAP_HOST = { sat: 'server.arcgisonline.com', 'dop-bw': 'owsproxy.lgl-bw.de', 'dop-nw': 'www.wms.nrw.de', 'dop-by': 'geoservices.bayern.de', osm: 'tile.openstreetmap.org' };

/** alle Fremdanfragen ab jetzt (auch aus Workern) */
function watchRequests(page) {
  const list = [];
  page.context().on('request', (r) => {
    try {
      const u = new URL(r.url());
      if (/^https?:$/.test(u.protocol) && !LOCAL.has(u.hostname)) list.push(u);
    } catch {
      /* data:, blob: */
    }
  });
  return list;
}
const hostsOf = (list) => [...new Set(list.map((u) => u.hostname))].sort();

/** Toasts ab jetzt mitschreiben (sie verschwinden nach einigen Sekunden) */
const watchToasts = (app) =>
  app.ev(() => {
    window.__toasts = [];
    const seen = new WeakSet();
    const grab = () => {
      for (const el of document.querySelectorAll('#toasts .toast')) {
        if (seen.has(el)) continue;
        seen.add(el);
        window.__toasts.push({ kind: el.dataset.toast, text: el.querySelector('.toast-text')?.textContent ?? '' });
      }
    };
    grab();
    new MutationObserver(grab).observe(document.body, { subtree: true, childList: true });
  });
const toasts = (app) => app.ev(() => window.__toasts.slice());

/** n Downloads abwarten, die `trigger` auslöst; Inhalt je Dateiname */
async function downloads(app, n, trigger, { timeout = 30000, binary = false } = {}) {
  const files = {};
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      app.page.off('download', on);
      reject(new Error(`nur ${Object.keys(files).length} von ${n} Downloads`));
    }, timeout);
    const on = async (d) => {
      try {
        const buf = readFileSync(await d.path());
        files[d.suggestedFilename()] = binary ? buf : buf.toString('utf8');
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

/** Fold öffnen bzw. schließen (Klick auf die Überschrift) */
async function fold(app, id, open = true) {
  const isOpen = await app.ev((id) => document.querySelector(`#panel details[data-fold="${id}"]`)?.open, id);
  if (isOpen !== open) await app.page.click(`#panel details[data-fold="${id}"] > summary`);
  await app.settled();
}
const foldStates = (app) => app.ev(() => Object.fromEntries([...document.querySelectorAll('#panel details[data-fold]')].map((d) => [d.dataset.fold, d.open])));

/** Befehl über die Palette ausführen */
async function palette(app, text, id) {
  await app.page.keyboard.press('Control+k');
  await app.page.keyboard.type(text);
  await app.page.click(`.pal-item[data-command="${id}"]`);
  await app.settled();
}
/** angebotene Befehle zu einem Suchtext (Palette danach zu) */
async function offered(app, text) {
  await app.page.keyboard.press('Control+k');
  await app.page.keyboard.type(text);
  const ids = await app.ev(() => [...document.querySelectorAll('.pal-item')].map((e) => e.dataset.command));
  await app.page.keyboard.press('Escape');
  await app.settled();
  return ids;
}

/** Bedienelement in einer beschrifteten Zeile des Inspektors */
const fieldOf = (page, label) => page.locator('#panel .field', { has: page.locator(':scope > label', { hasText: new RegExp(`^${label}$`) }) });
/** Schieberegler setzen (input + change wie beim Loslassen) */
const setRange = (loc, v) =>
  loc.evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);
const segOn = (app, action) => app.ev((a) => document.querySelector(`#panel [data-action="${a}"] button.on`)?.dataset.value ?? null, action);

const undoDepth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const layout = (app, ids, prop = 'visibility') => app.ev(([ids, prop]) => Object.fromEntries(ids.map((id) => [id, window.__streetlab.map.getLayoutProperty(id, prop) ?? 'visible'])), [ids, prop]);
const paint = (app, id, prop) => app.ev(([id, prop]) => window.__streetlab.map.getPaintProperty(id, prop), [id, prop]);

/** Features der Entwurfsquellen (alle Pakete und Ebenen) einer Art */
const designFeatures = (app, kind) =>
  app.ev(async (kind) => {
    const M = await import('/src/map.ts');
    const ids = [...Array.from({ length: M.CHUNKS }, (_, i) => String(i)), 't', 'b1', 'b2'];
    return ids.flatMap((c) => (M.sourceData(`${kind}-${c}`)?.features ?? []).map((f) => ({ color: f.properties?.color ?? null, lv: f.properties?.lv ?? 0 })));
  }, kind);

/** Stil, mit dem die unsichtbare Exportkarte entsteht (Map.setStyle mitschreiben) */
const spyExportStyle = (app) =>
  app.ev(() => {
    window.__styles = [];
    const proto = window.__streetlab.map.constructor.prototype;
    if (proto.__spied) return;
    proto.__spied = true;
    const orig = proto.setStyle;
    proto.setStyle = function (style, opts) {
      if (style && typeof style === 'object' && this !== window.__streetlab.map)
        window.__styles.push({
          layers: style.layers.map((l) => ({ id: l.id, type: l.type, visibility: l.layout?.visibility ?? 'visible' })),
          sources: Object.fromEntries(Object.entries(style.sources).map(([k, s]) => [k, s.type])),
        });
      return orig.call(this, style, opts);
    };
  });

/** Exportknopf mitschreiben: Beschriftung und gesperrt je Änderung */
const watchPngButton = (app) =>
  app.ev(() => {
    const btn = document.querySelector('#panel [data-action=export-png]');
    window.__pngStates = [];
    const note = () => window.__pngStates.push({ text: btn.textContent, disabled: btn.disabled });
    new MutationObserver(note).observe(btn, { subtree: true, childList: true, characterData: true, attributes: true });
  });

/** PNG (8 bit, RGB oder RGBA) entpacken */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('keine PNG-Datei');
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), depth = buf[24], type = buf[25];
  if (depth !== 8 || (type !== 2 && type !== 6)) throw new Error(`PNG-Format ${depth}/${type} nicht unterstützt`);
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

/** Exportinfo zerlegen: Breite, Höhe, cm pro Pixel */
const parseInfo = (s) => {
  const m = /^(\d+) × (\d+) px · (\d+,\d) cm pro Pixel$/.exec(s ?? '');
  return m ? { w: +m[1], h: +m[2], cm: +m[3].replace(',', '.') } : null;
};
const exportInfo = (app) => app.ev(() => document.querySelector('#panel details[data-fold=export] .fold-body > p.muted.small')?.textContent ?? null);
/** erwartete Exportinfo aus Kartengröße, Zoom und Breite */
const expectedInfo = (app, scale) =>
  app.ev((scale) => {
    const m = window.__streetlab.map;
    const c = m.getContainer();
    const shrink = Math.min(1, Math.sqrt(100e6 / (c.clientWidth * c.clientHeight * scale * scale)));
    const eff = scale * shrink;
    const mpp = (40075016.686 * Math.cos((m.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** m.getZoom()) / eff;
    return { w: Math.floor(c.clientWidth * eff), h: Math.floor(c.clientHeight * eff), cm: +(mpp * 100).toFixed(1), eff, cw: c.clientWidth, ch: c.clientHeight };
  }, scale);

/** SVG: viewBox, Pfade */
const parseSvg = (s) => {
  const vb = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(s);
  const wh = /width="(\d+)" height="(\d+)"/.exec(s);
  const paths = [...s.matchAll(/<path fill="([^"]+)"(?: fill-opacity="([\d.]+)")? d="([^"]+)"\/>/g)].map((m) => ({ fill: m[1], opacity: m[2] ? +m[2] : 1, d: m[3] }));
  return { w: vb ? +vb[1] : NaN, h: vb ? +vb[2] : NaN, pxW: wh ? +wh[1] : NaN, pxH: wh ? +wh[2] : NaN, paths };
};

/** SUMO-Dateien zerlegen */
const attrs = (tag) => Object.fromEntries([...tag.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
const sumoNodes = (xml) => [...xml.matchAll(/<node [^>]*\/>/g)].map((m) => attrs(m[0]));
const sumoEdges = (xml) =>
  [...xml.matchAll(/<edge ([^>]*)>([\s\S]*?)<\/edge>/g)].map((m) => ({ ...attrs(m[1]), lanes: [...m[2].matchAll(/<lane [^>]*\/>/g)].map((l) => attrs(l[0])) }));
const sumoConns = (xml) => [...xml.matchAll(/<connection [^>]*\/>/g)].map((m) => attrs(m[0]));
const countBy = (list, f) => list.reduce((o, x) => ((o[f(x)] = (o[f(x)] ?? 0) + 1), o), {});
const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Netz, Darstellungsregeln, keine Fehler bisher */
async function healthy(app, expect, note = '') {
  expect((await app.checkNet()).slice(0, 5), `${note}Netz-Invarianten`).toEqual([]);
  const r = await app.checkRender();
  expect((r.errs ?? r).slice(0, 5), `${note}Darstellungsregeln`).toEqual([]);
  expect(app.errors.slice(0, 5), `${note}Fehler im Browser`).toEqual([]);
}

/** Karte springen (app.jump gibt die Karte zurück; deren Serialisierung zerstört hier den Kontext) */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}

/** Straße im Auswahlmodus anklicken */
async function pickRoad(app, x, y) {
  if ((await app.mode()) !== 'select') await app.key('Escape');
  await app.click(x, y);
  await app.settled();
  return app.ev(() => window.__streetlab.editor.selectedId);
}

// ================================================================ Hintergrund

test('Darstellung · Hintergrund: fünf Hintergründe und „Kein Hintergrund“, gespeichert, kein Undo, nur eigene Kachelserver', async ({ page, app, expect }) => {
  const reqs = watchRequests(page);
  const sel = page.locator('#panel select[data-action=basemap]');
  const options = await sel.locator('option').evaluateAll((os) => os.map((o) => [o.value, o.textContent]));
  expect(options, 'Auswahl').toEqual([
    ['sat', 'Luftbild weltweit'],
    ['dop-bw', 'Orthofoto BW · 20 cm'],
    ['dop-nw', 'Orthofoto NRW · 10 cm'],
    ['dop-by', 'Orthofoto Bayern · 40 cm'],
    ['osm', 'Stadtplan (OSM)'],
    ['none', 'Kein Hintergrund'],
  ]);
  expect(await sel.inputValue(), 'Start ohne Hintergrund').toBe('none');
  await app.settled();
  expect(hostsOf(reqs), 'ohne Hintergrund keine Kachelanfragen').toEqual([]);

  for (const id of [...BASEMAP_IDS, 'none']) {
    reqs.length = 0;
    await sel.selectOption(id);
    await app.settled();
    const visible = id === 'none' ? [] : id.startsWith('dop-') ? ['sat', id] : [id];
    const vis = await layout(app, BASEMAP_IDS);
    expect(vis, `${id}: sichtbare Ebenen`).toEqual(Object.fromEntries(BASEMAP_IDS.map((b) => [b, visible.includes(b) ? 'visible' : 'none'])));
    expect((await app.project()).basemap, `${id}: im Projekt`).toBe(id);
    expect(await undoDepth(app), `${id}: kein Rückgängig-Schritt`).toBe(0);
    const hosts = hostsOf(reqs);
    const allowed = visible.map((b) => BASEMAP_HOST[b]);
    expect(hosts.filter((h) => !allowed.includes(h)), `${id}: Anfragen an fremde Kachelserver`).toEqual([]);
    if (id !== 'none') expect(hosts.includes(BASEMAP_HOST[id]), `${id}: Kacheln von ${BASEMAP_HOST[id]} geladen (${hosts.join(', ')})`).toBe(true);
    else expect(hosts, 'Kein Hintergrund: keine Anfragen').toEqual([]);
    app.record(`hintergrund-${id}`, { vis, main: hosts.filter((h) => h === BASEMAP_HOST[id]) });
  }

  // gespeichert, Neuladen stellt Wahl und Ebenen her; Strg+Z ändert den Hintergrund nicht
  await sel.selectOption('dop-by');
  await app.settled();
  await app.reload();
  expect(await page.locator('#panel select[data-action=basemap]').inputValue(), 'Wahl nach Neuladen').toBe('dop-by');
  expect(await layout(app, BASEMAP_IDS), 'Ebenen nach Neuladen').toEqual({ sat: 'visible', 'dop-bw': 'none', 'dop-nw': 'none', 'dop-by': 'visible', osm: 'none' });
  expect((await app.project()).basemap).toBe('dop-by');
  await app.undo();
  expect((await app.project()).basemap, 'Strg+Z lässt den Hintergrund').toBe('dop-by');
  expect(app.net.unexpected).toEqual([]);
});

test('Darstellung · Kachelfehler: Orthofoto BW liefert 500 → Hinweis, PNG-Export lässt den Hintergrund weg statt zu hängen', { project: ONE(), timeout: 150000 }, async ({ page, app, expect }) => {
  app.allowConsole(/status of 500|Failed to load resource/);
  let mode = 'fail';
  const lgl = [];
  const hung = [];
  const fail = (route) => route.fulfill({ status: 500, contentType: 'text/plain', body: 'kaputt' }).catch(() => {});
  await page.route(/lgl-bw\.de/, (route) => {
    lgl.push(route.request().url());
    if (mode === 'fail') return fail(route);
    // hängt: keine Antwort (wird am Ende freigegeben)
    hung.push(route);
  });
  await page.locator('#panel select[data-action=basemap]').selectOption('dop-bw');
  const notice = page.locator('#panel [data-notice=basemap]');
  await expect.poll(async () => (await notice.count()) === 1, { timeout: 15000, message: 'Hinweis zum Kachelfehler' });
  expect(await notice.textContent(), 'Hinweistext').toBe('Orthofoto BW · 20 cm: Der Server liefert gerade keine Bilder. Darunter wird das weltweite Luftbild gezeigt.');
  expect(await layout(app, ['sat', 'dop-bw']), 'weltweites Luftbild bleibt darunter').toEqual({ sat: 'visible', 'dop-bw': 'visible' });
  expect(lgl.length, 'Kacheln angefragt').toBeGreaterThanOrEqual(4);

  // Export: Server hängt jetzt ganz — der Export lässt ihn weg
  mode = 'hang';
  await spyExportStyle(app);
  await fold(app, 'export');
  await page.click('#panel [data-action=export-scale] button[data-value="1"]');
  await app.settled();
  const t0 = Date.now();
  const files = await downloads(app, 1, () => page.click('#panel [data-action=export-png]'), { timeout: 60000, binary: true });
  const ms = Date.now() - t0;
  expect(Object.keys(files), 'PNG heruntergeladen').toEqual(['Gerade.png']);
  expect(ms, 'ohne Warten auf den hängenden Server (ms)').toBeLessThan(25000);
  const styles = await app.ev(() => window.__styles);
  expect(styles.length, 'eine Exportkarte').toBe(1);
  const ids = styles[0].layers.map((l) => l.id);
  expect(ids.includes('dop-bw'), 'ausgefallener Hintergrund nicht im Export').toBe(false);
  expect(ids.includes('sat'), 'weltweites Luftbild im Export').toBe(true);
  mode = 'fail';
  for (const r of hung.splice(0)) await fail(r);
  const png = decodePng(files['Gerade.png']);
  const info = parseInfo(await exportInfo(app));
  expect([png.w, png.h], 'Bildmaße wie angezeigt').toEqual([info.w, info.h]);
  app.record('kachelfehler', { size: [png.w, png.h], layers: ids.filter((i) => BASEMAP_IDS.includes(i)) });

  // anderer Hintergrund: Hinweis weg; zurück: wieder da
  await page.locator('#panel select[data-action=basemap]').selectOption('sat');
  await app.settled();
  expect(await notice.count(), 'Hinweis nur beim ausgefallenen Hintergrund (Luftbild gewählt)').toBe(0);
  await page.locator('#panel select[data-action=basemap]').selectOption('dop-bw');
  await app.settled();
  expect(await notice.count(), 'Hinweis wieder da').toBe(1);
});

// ================================================================ Markierung, Vorher/Nachher, Optik, Verkehr

test('Darstellung · Markierung Deutschland/USA: Linienfarben ändern sich, ein Rückgängig-Schritt', { project: ONE() }, async ({ page, app, expect }) => {
  const seg = fieldOf(page, 'Markierung').locator('.segmented');
  expect(await seg.locator('button').allTextContents(), 'Optionen').toEqual(['Deutschland', 'USA']);
  expect(await seg.locator('button.on').getAttribute('data-value'), 'Standard').toBe('de');
  const colors = async () => countBy(await designFeatures(app, 'markings'), (f) => f.color);
  const de = await colors();
  expect(de['#f2c230'] ?? 0, 'Deutschland: keine gelbe Mittellinie').toBe(0);
  expect(de['#f4f4f0'] ?? 0, 'Deutschland: weiße Linien').toBeGreaterThan(0);
  const depth = await undoDepth(app);

  await seg.locator('button[data-value=us]').click();
  await app.settled();
  const us = await colors();
  expect(us['#f2c230'] ?? 0, 'USA: gelbe doppelte Mittellinie').toBeGreaterThan(0);
  expect((us['#f4f4f0'] ?? 0) < (de['#f4f4f0'] ?? 0), `USA: weniger weiße Linien (${us['#f4f4f0']} < ${de['#f4f4f0']})`).toBe(true);
  expect((await app.project()).markingStyle, 'im Projekt').toBe('us');
  expect(await undoDepth(app), 'ein Rückgängig-Schritt').toBe(depth + 1);
  expect(await fieldOf(page, 'Markierung').locator('.segmented button.on').getAttribute('data-value'), 'Umschalter zeigt USA').toBe('us');

  await app.undo();
  expect(await colors(), 'Rückgängig: Farben wie vorher').toEqual(de);
  expect((await app.project()).markingStyle ?? 'de', 'Rückgängig: Deutschland').toBe('de');
  expect(await fieldOf(page, 'Markierung').locator('.segmented button.on').getAttribute('data-value'), 'Umschalter zurück').toBe('de');
  await app.redo();
  expect(await colors(), 'Wiederholen: USA-Farben').toEqual(us);
  await app.reload();
  expect((await app.project()).markingStyle, 'gespeichert').toBe('us');
  expect(await colors(), 'nach Neuladen gleiche Farben').toEqual(us);
  await healthy(app, expect);
  app.record('markierung', { de: sorted(de), us: sorted(us) });
});

test('Darstellung · Vorher/Nachher 0–100 %: Deckkraft der Entwurfsebenen, Tunnel und Schatten anteilig, nicht gespeichert', { project: scene('tunnel') }, async ({ page, app, expect }) => {
  const slider = fieldOf(page, 'Vorher / Nachher').locator('input[type=range]');
  const out = fieldOf(page, 'Vorher / Nachher').locator('.slider-value');
  expect(await slider.evaluate((e) => [e.min, e.max, e.step, e.value]), 'Regler 0…1').toEqual(['0', '1', '0.05', '1']);
  expect(await out.textContent()).toBe('100 %');
  const docBefore = await app.project();
  const storeBefore = await app.ev(() => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, k.startsWith('streetlab.project') ? '' : localStorage.getItem(k)])));
  const layers = await app.ev(() => window.__streetlab.map.getStyle().layers.map((l) => l.id));
  const ground = layers.filter((id) => /^(surfaces|markings|decor)-(\d+|active|b1|b2)$/.test(id));
  expect(ground.length, 'Entwurfsebenen').toBeGreaterThan(10);
  const read = () =>
    app.ev((ground) => {
      const m = window.__streetlab.map;
      const g = [...new Set(ground.map((id) => m.getPaintProperty(id, 'fill-opacity') ?? 1))];
      return {
        ground: g,
        bshadow: m.getPaintProperty('bshadow-b1', 'fill-opacity') ?? 1,
        tunnel: ['surfaces-t', 'markings-t', 'decor-t'].map((id) => +(m.getPaintProperty(id, 'fill-opacity') ?? 1).toFixed(4)),
        shadow: [...new Set(m.getStyle().layers.filter((l) => /^shadow-/.test(l.id)).map((l) => m.getPaintProperty(l.id, 'line-opacity') ?? 1))],
      };
    }, ground);
  expect(await read(), 'Start: volle Deckkraft, Tunnel gedämpft').toEqual({ ground: [1], bshadow: 1, tunnel: [0.45, 0.45, 0.45], shadow: [1] });
  for (const v of [0, 0.25, 0.5, 1]) {
    await setRange(slider, v);
    await app.settled();
    const r = await read();
    expect(r, `Vorher/Nachher ${v * 100} %`).toEqual({ ground: [v], bshadow: v, tunnel: Array(3).fill(+(v * 0.45).toFixed(4)), shadow: [v] });
    expect(await out.textContent(), 'Anzeige').toBe(`${Math.round(v * 100)} %`);
    if (v === 0) {
      // Entwurf unsichtbar, nur der Hintergrund bleibt
      const s = await app.screenshot('vorher');
      app.record('vorher-bild', !!s);
    }
  }
  await setRange(slider, 0.3);
  await app.settled();
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  expect(await app.project(), 'Projekt unverändert').toEqual(docBefore);
  const storeAfter = await app.ev(() => JSON.stringify(Object.keys(localStorage).sort().map((k) => [k, k.startsWith('streetlab.project') ? '' : localStorage.getItem(k)])));
  expect(storeAfter, 'nichts im Browser gespeichert').toBe(storeBefore);
  // Neuaufbau der Seitenleiste behält den Regler, Neuladen setzt zurück
  await fold(app, 'export');
  await page.click('#panel [data-action=export-scale] button[data-value="4"]');
  await app.settled();
  expect(await fieldOf(page, 'Vorher / Nachher').locator('input[type=range]').inputValue(), 'Regler nach Neuaufbau').toBe('0.3');
  await app.reload();
  expect(await fieldOf(page, 'Vorher / Nachher').locator('input[type=range]').inputValue(), 'nach Neuladen wieder 100 %').toBe('1');
  expect((await read()).ground, 'Deckkraft nach Neuladen').toEqual([1]);
});

test('Darstellung · Abdunkeln und Entsättigen wirken live, gespeichert, bei „Kein Hintergrund“ ausgeblendet', { project: ONE({ basemap: 'sat' }) }, async ({ page, app, expect }) => {
  const look = page.locator('#panel [data-action=basemap-look]');
  expect(await look.count(), 'Regler beim Luftbild sichtbar').toBe(1);
  const dim = fieldOf(page, 'Abdunkeln').locator('input[type=range]');
  const desat = fieldOf(page, 'Entsättigen').locator('input[type=range]');
  expect(await dim.evaluate((e) => [e.min, e.max, e.value]), 'Abdunkeln 0…90 %').toEqual(['0', '0.9', '0']);
  expect(await desat.evaluate((e) => [e.min, e.max, e.value]), 'Entsättigen 0…100 %').toEqual(['0', '1', '0']);
  const raster = () =>
    app.ev((ids) => ids.map((id) => {
      const m = window.__streetlab.map;
      return [+(m.getPaintProperty(id, 'raster-brightness-max') ?? 1).toFixed(3), +(m.getPaintProperty(id, 'raster-saturation') ?? 0).toFixed(3), +(m.getPaintProperty(id, 'raster-contrast') ?? 0).toFixed(3)];
    }), BASEMAP_IDS);
  expect(await raster(), 'Start unverändert').toEqual(Array(5).fill([1, 0, 0]));

  // nur input (beim Ziehen), ohne change: wirkt sofort
  await dim.evaluate((el) => {
    el.value = '0.5';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(await raster(), 'Abdunkeln 50 % live: Helligkeit 0,6, Kontrast −0,06').toEqual(Array(5).fill([0.6, 0, -0.06]));
  expect(await fieldOf(page, 'Abdunkeln').locator('.slider-value').textContent()).toBe('50 %');
  await desat.evaluate((el) => {
    el.value = '0.7';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(await raster(), 'Entsättigen 70 % live').toEqual(Array(5).fill([0.6, -0.7, -0.06]));
  expect(JSON.parse(await app.ev(() => localStorage.getItem('streetlab.basemapLook'))), 'gespeichert').toEqual({ dim: 0.5, desat: 0.7 });
  // Obergrenze 90 %
  await setRange(dim, 1);
  expect(await dim.inputValue(), 'Abdunkeln höchstens 90 %').toBe('0.9');
  expect((await raster())[0], 'Abdunkeln 90 %').toEqual([0.28, -0.7, -0.108]);
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);

  await app.reload();
  expect(await fieldOf(page, 'Abdunkeln').locator('input[type=range]').inputValue(), 'Abdunkeln nach Neuladen').toBe('0.9');
  expect(await fieldOf(page, 'Entsättigen').locator('input[type=range]').inputValue(), 'Entsättigen nach Neuladen').toBe('0.7');
  expect(await raster(), 'Optik nach Neuladen angewandt').toEqual(Array(5).fill([0.28, -0.7, -0.108]));

  // Kein Hintergrund: Regler verschwinden, zurück zum Luftbild: wieder da
  await page.locator('#panel select[data-action=basemap]').selectOption('none');
  await app.settled();
  expect(await page.locator('#panel [data-action=basemap-look]').count(), 'bei „Kein Hintergrund“ ausgeblendet').toBe(0);
  await page.locator('#panel select[data-action=basemap]').selectOption('osm');
  await app.settled();
  expect(await page.locator('#panel [data-action=basemap-look]').count(), 'beim Stadtplan wieder da').toBe(1);
});

test('Darstellung · Verkehr zeigen: Fahrzeuge im Dekor, ein Rückgängig-Schritt, gespeichert', { project: ONE() }, async ({ page, app, expect }) => {
  const toggle = page.locator('#panel [data-action=traffic] input');
  expect(await toggle.isChecked(), 'Standard aus').toBe(false);
  const decor = async () => (await designFeatures(app, 'decor')).length;
  const off = await decor();
  const depth = await undoDepth(app);
  await page.click('#panel [data-action=traffic]');
  await app.settled();
  const on = await decor();
  expect(on, `Dekor mit Fahrzeugen (${off} → ${on})`).toBeGreaterThan(off + 10);
  expect((await app.project()).traffic, 'im Projekt').toBe(true);
  expect(await undoDepth(app), 'ein Rückgängig-Schritt').toBe(depth + 1);
  expect(await page.locator('#panel [data-action=traffic] input').isChecked(), 'Schalter an').toBe(true);
  await app.undo();
  expect(await decor(), 'Rückgängig: ohne Fahrzeuge').toBe(off);
  expect((await app.project()).traffic, 'Rückgängig: aus').toBe(undefined);
  expect(await page.locator('#panel [data-action=traffic] input').isChecked(), 'Schalter aus').toBe(false);
  await app.redo();
  expect(await decor(), 'Wiederholen: gleiche Fahrzeuge').toBe(on);
  // gespeichert, gleiche Fahrzeuge bei gleichem Netz
  await app.reload();
  expect((await app.project()).traffic, 'nach Neuladen an').toBe(true);
  expect(await decor(), 'nach Neuladen gleiches Dekor').toBe(on);
  await healthy(app, expect);
  app.record('verkehr', { off, on });
});

// ================================================================ Tageszeit, Straßennamen, Gebäude

test('Darstellung · Tageszeit Auto/Tag/Abend/Nacht: Abdunklung und Laternen, gespeichert, Palette', { project: CROSS() }, async ({ page, app, expect }) => {
  const seg = page.locator('#panel [data-action=daylight]');
  expect(await seg.locator('button').allTextContents(), 'Optionen').toEqual(['Auto', 'Tag', 'Abend', 'Nacht']);
  expect(await segOn(app, 'daylight'), 'Standard').toBe('auto');
  const state = () =>
    app.ev(() => {
      const S = window.__streetlab, m = S.map;
      return {
        mode: S.daylight.mode,
        dark: S.daylight.darkness,
        shade: m.getLayoutProperty('ambience-shade', 'visibility'),
        shadeOpacity: +m.getPaintProperty('ambience-shade', 'fill-opacity').toFixed(3),
        lampsVis: m.getLayoutProperty('ambience-lamps', 'visibility'),
        lampOpacity: +m.getPaintProperty('ambience-lamps', 'circle-opacity').toFixed(3),
        lamps: S.daylight.lamps,
        stored: localStorage.getItem('streetlab.daylight'),
      };
    });
  let s = await state();
  expect([s.dark, s.shade, s.lampsVis], 'Auto ohne Simulation = Tag').toEqual([0, 'none', 'none']);
  const seen = {};
  for (const [mode, dark] of [['night', 1], ['dusk', 0.55], ['day', 0], ['auto', 0]]) {
    await page.click(`#panel [data-action=daylight] button[data-value=${mode}]`);
    await app.settled();
    s = await state();
    expect([s.mode, s.dark, s.stored], `${mode}: Modus, Dunkelheit, gespeichert`).toEqual([mode, dark, mode]);
    expect(s.shade, `${mode}: Abdunklung`).toBe(dark > 0 ? 'visible' : 'none');
    expect(s.shadeOpacity, `${mode}: Deckkraft der Abdunklung`).toBeCloseTo(0.7 * dark, 1e-3);
    expect(s.lampsVis, `${mode}: Laternen`).toBe(dark > 0 ? 'visible' : 'none');
    if (dark > 0) {
      expect(s.lamps, `${mode}: Laternen entlang der Straßen`).toBeGreaterThan(8);
      expect(s.lampOpacity, `${mode}: Laternen leuchten`).toBeGreaterThan(0.5);
      const rendered = await app.ev(() => window.__streetlab.map.queryRenderedFeatures({ layers: ['ambience-lamps'] }).length);
      expect(rendered, `${mode}: Laternen gezeichnet`).toBeGreaterThan(0);
    }
    expect(await segOn(app, 'daylight'), `${mode}: Umschalter`).toBe(mode);
    seen[mode] = { dark: s.dark, lamps: s.lamps, shade: s.shadeOpacity };
  }
  expect(seen.night.shade > seen.dusk.shade, 'Nacht dunkler als Abend').toBe(true);
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);

  // Palette: daylight-*, aktueller Modus wird nicht angeboten
  expect((await offered(app, 'Tageszeit')).filter((c) => c.startsWith('daylight-')).sort(), 'Palette bei Auto').toEqual(['daylight-day', 'daylight-dusk', 'daylight-night']);
  await palette(app, 'Tageszeit', 'daylight-night');
  s = await state();
  expect([s.mode, s.dark, s.stored, await segOn(app, 'daylight')], 'Palette: Nacht').toEqual(['night', 1, 'night', 'night']);
  expect((await offered(app, 'Tageszeit')).filter((c) => c.startsWith('daylight-')).sort(), 'Palette bei Nacht').toEqual(['daylight-auto', 'daylight-day', 'daylight-dusk']);
  await app.screenshot('nacht');
  await app.reload();
  s = await state();
  expect([s.mode, s.dark, s.shade, await segOn(app, 'daylight')], 'nach Neuladen Nacht').toEqual(['night', 1, 'visible', 'night']);
  app.record('tageszeit', seen);
});

test('Darstellung · Straßennamen: an/aus gespeichert, gleiche Namen zusammengefasst, Umbenennen folgt, kein Schriftserver', { project: CROSS() }, async ({ page, app, expect }) => {
  const reqs = watchRequests(page);
  await app.reload();
  const lines = () => app.ev(() => window.__streetlab.labels.lines.map((f) => [f.properties.name, f.geometry.coordinates.length]).sort());
  const roadsByName = await app.ev(() => window.__streetlab.store.project.roads.reduce((o, r) => ((o[r.name] = (o[r.name] ?? 0) + 1), o), {}));
  expect(roadsByName, 'jede Straße am Knoten geteilt').toEqual({ Königstraße: 2, Schulweg: 2 });
  expect((await lines()).map((l) => l[0]), 'je Name eine Linie').toEqual(['Königstraße', 'Schulweg']);
  expect(await page.locator('#panel [data-action=labels] input').isChecked(), 'Standard an').toBe(true);
  const rendered = () => app.ev(() => window.__streetlab.map.queryRenderedFeatures({ layers: ['street-labels'] }).map((f) => f.properties.name));
  await expect.poll(async () => (await rendered()).length > 0, { timeout: 10000, message: 'Namen gezeichnet' });
  expect([...new Set(await rendered())].sort(), 'gezeichnete Namen').toEqual(['Königstraße', 'Schulweg']);
  expect(await app.ev(() => window.__streetlab.labels.glyphRanges), 'Glyphen im Browser erzeugt').toBeGreaterThan(0);
  expect(await app.ev(() => window.__streetlab.map.getStyle().glyphs), 'eigenes Glyphen-Protokoll').toBe('slfont://{fontstack}/{range}');

  // aus: Ebene unsichtbar, gespeichert
  await page.click('#panel [data-action=labels]');
  await app.settled();
  expect(await layout(app, ['street-labels']), 'aus').toEqual({ 'street-labels': 'none' });
  expect(await app.ev(() => localStorage.getItem('streetlab.labels'))).toBe('0');
  expect(await rendered(), 'nichts gezeichnet').toEqual([]);
  await app.reload();
  expect(await page.locator('#panel [data-action=labels] input').isChecked(), 'nach Neuladen aus').toBe(false);
  expect(await layout(app, ['street-labels'])).toEqual({ 'street-labels': 'none' });
  await page.click('#panel [data-action=labels]');
  await app.settled();
  expect(await app.ev(() => localStorage.getItem('streetlab.labels')), 'wieder an').toBe('1');
  await expect.poll(async () => (await rendered()).length > 0, { timeout: 10000, message: 'Namen wieder gezeichnet' });

  // westliche Hälfte umbenennen: zwei Linien für zwei Namen, die Königstraße bleibt eine
  expect(await pickRoad(app, -50, 0), 'Straße gewählt').toBeTruthy();
  const title = page.locator('#panel .inspector-head .title-input');
  await title.fill('Neue Weinsteige');
  await app.settled();
  await expect.poll(async () => JSON.stringify((await lines()).map((l) => l[0])) === JSON.stringify(['Königstraße', 'Neue Weinsteige', 'Schulweg']), {
    timeout: 5000,
    message: 'Beschriftung folgt dem Namen',
  });
  await app.key('Escape');
  await expect.poll(async () => (await rendered()).includes('Neue Weinsteige'), { timeout: 10000, message: 'neuer Name gezeichnet' });
  // Zusammenfassen: Name wieder gleich → wieder eine Linie über den Knoten
  expect(await pickRoad(app, -50, 0)).toBeTruthy();
  await page.locator('#panel .inspector-head .title-input').fill('Königstraße');
  await app.settled();
  await expect.poll(async () => JSON.stringify((await lines()).map((l) => l[0])) === JSON.stringify(['Königstraße', 'Schulweg']), { timeout: 5000, message: 'wieder zusammengefasst' });
  const k = (await lines()).find((l) => l[0] === 'Königstraße');
  expect(k[1], 'Linie über beide Hälften (Punkte)').toBeGreaterThanOrEqual(3);

  // Beschriftung: keine Glyphen von außen; einzig die Oberflächenschrift (index.html) kommt von Google Fonts
  const glyphReq = reqs.filter((u) => /glyph|fontstack|\.pbf$|\/\d+-\d+(\.pbf)?$/i.test(u.href) || /openmaptiles|maptiler|demotiles/.test(u.hostname));
  expect(glyphReq.map((u) => u.href), 'keine Glyphen-Anfrage an einen Schriftserver').toEqual([]);
  expect(reqs.filter((u) => !(u.hostname === 'fonts.googleapis.com' && u.pathname === '/css2')).map((u) => u.href), 'sonst keine Fremdanfragen').toEqual([]);
  await healthy(app, expect);
  app.record('namen', await lines());
});

test('Darstellung · 3D-Gebäude: Standard aus ohne Abruf, an → Hinweis und Abruf bei OpenFreeMap, aus → Draufsicht', async ({ page, app, expect }) => {
  const reqs = watchRequests(page);
  await app.reload();
  const toggle = () => page.locator('#panel [data-action=buildings] input');
  const st = () =>
    app.ev(() => {
      const m = window.__streetlab.map;
      return { source: !!m.getSource('buildings'), layer: m.getLayer('buildings-3d')?.type ?? null, pitch: Math.round(m.getPitch()), stored: localStorage.getItem('streetlab.buildings') };
    });
  expect(await toggle().isChecked(), 'Standard aus').toBe(false);
  expect(await st(), 'aus: keine Quelle, keine Ebene, Draufsicht').toEqual({ source: false, layer: null, pitch: 0, stored: null });
  expect(await page.locator('#panel [data-notice=buildings]').count(), 'kein Hinweis').toBe(0);
  expect(reqs.filter((u) => /openfreemap/.test(u.hostname)).length, 'ohne Schalter kein Abruf').toBe(0);

  reqs.length = 0;
  await page.click('#panel [data-action=buildings]');
  await expect.poll(async () => (await st()).pitch === 55, { message: 'Schrägansicht' });
  await app.settled();
  expect(await st(), 'an').toEqual({ source: true, layer: 'fill-extrusion', pitch: 55, stored: '1' });
  expect(await page.locator('#panel [data-notice=buildings]').textContent(), 'Hinweis').toBe('Gebäude von OpenFreeMap. Rechte Maustaste oder Strg + Ziehen dreht und kippt die Ansicht.');
  expect(await toggle().isChecked()).toBe(true);
  expect(hostsOf(reqs), 'Abruf nur bei OpenFreeMap').toEqual(['tiles.openfreemap.org']);
  expect(await app.ev(() => window.__streetlab.map.dragRotate.isEnabled()), 'Drehen erlaubt').toBe(true);

  // gespeichert: nach Neuladen wieder an
  await app.reload();
  await expect.poll(async () => (await st()).layer === 'fill-extrusion', { message: 'nach Neuladen an' });
  expect(await page.locator('#panel [data-notice=buildings]').count(), 'Hinweis nach Neuladen').toBe(1);

  await page.click('#panel [data-action=buildings]');
  await expect.poll(async () => (await st()).pitch === 0, { message: 'zurück zur Draufsicht' });
  await app.settled();
  expect(await st(), 'aus').toEqual({ source: false, layer: null, pitch: 0, stored: '0' });
  expect(await page.locator('#panel [data-notice=buildings]').count(), 'Hinweis weg').toBe(0);
  expect(await app.ev(() => window.__streetlab.map.dragRotate.isEnabled()), 'Drehen wieder gesperrt').toBe(false);
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
});

test('Darstellung · 3D-Gebäude: Kartenserver antwortet 500 → Warnung', async ({ page, app, expect }) => {
  app.allowConsole(/status of 500|Failed to load resource/);
  await page.route(/tiles\.openfreemap\.org/, (r) => r.fulfill({ status: 500, contentType: 'text/plain', body: 'kaputt' }));
  await watchToasts(app);
  // Hinweis: mit ausgefallener Quelle wird die Karte nie „idle“ — darum hier ohne settled
  await page.click('#panel [data-action=buildings]');
  await expect.poll(async () => (await toasts(app)).some((t) => t.kind === 'warn'), { timeout: 10000, message: 'Warnung' });
  expect((await toasts(app)).filter((t) => t.kind === 'warn').map((t) => t.text), 'Text').toEqual(['3D-Gebäude: Der Kartenserver (OpenFreeMap) antwortet nicht.']);
  // nur einmal je Sitzung
  await page.click('#panel [data-action=buildings]');
  await app.settled();
  await page.click('#panel [data-action=buildings]');
  await app.ev(() => new Promise((r) => setTimeout(r, 1500)));
  expect((await toasts(app)).filter((t) => t.kind === 'warn').length, 'einmal gemeldet').toBe(1);
  await page.click('#panel [data-action=buildings]');
  await app.settled();
  expect(await app.ev(() => !!window.__streetlab.map.getSource('buildings')), 'aus: Quelle entfernt').toBe(false);
});

test('Export · PNG mit 3D-Gebäuden: Draufsicht ohne Extrusion und Vektorkacheln', { project: ONE(), timeout: 120000 }, async ({ page, app, expect }) => {
  await page.click('#panel [data-action=buildings]');
  await expect.poll(() => app.ev(() => window.__streetlab.map.getLayer('buildings-3d')?.type === 'fill-extrusion'), { message: '3D an' });
  await app.settled();
  await spyExportStyle(app);
  await fold(app, 'export');
  await page.click('#panel [data-action=export-scale] button[data-value="1"]');
  await app.settled();
  const files = await downloads(app, 1, () => page.click('#panel [data-action=export-png]'), { timeout: 60000, binary: true });
  expect(Object.keys(files)).toEqual(['Gerade.png']);
  const [style] = await app.ev(() => window.__styles);
  expect(style.layers.filter((l) => l.type === 'fill-extrusion').map((l) => l.id), 'keine 3D-Ebene').toEqual([]);
  expect(Object.entries(style.sources).filter(([, t]) => t === 'vector').map(([k]) => k), 'keine Vektorkacheln').toEqual([]);
  expect(await app.ev(() => Math.round(window.__streetlab.map.getPitch())), 'Karte bleibt schräg').toBe(55);
  const png = decodePng(files['Gerade.png']);
  const info = parseInfo(await exportInfo(app));
  expect([png.w, png.h], 'Bildmaße').toEqual([info.w, info.h]);
});

// ================================================================ Seitenleiste

test('Darstellung · Folds Darstellung/Simulation/Export/Projekte/Tastenkürzel: Zustand bleibt nach Neuladen, 16 Tastenkürzel', async ({ page, app, expect }) => {
  const ids = ['look', 'sim', 'export', 'file', 'keys'];
  const titles = await app.ev(() => [...document.querySelectorAll('#panel details[data-fold] > summary h3')].map((e) => e.textContent));
  expect(titles, 'Folds in Reihenfolge').toEqual(['Darstellung', 'Simulation', 'Varianten vergleichen', 'Export', 'Projekte', 'Tastenkürzel']);
  expect(await foldStates(app), 'Standard').toEqual({ look: true, sim: true, variants: true, export: false, file: false, keys: false });
  // gespeichert ist höchstens der Standard (details meldet „toggle“ schon beim Öffnen)
  const stored0 = await app.ev(() => Object.fromEntries(Object.keys(localStorage).filter((k) => k.startsWith('streetlab.fold.')).map((k) => [k.slice(15), localStorage.getItem(k)])));
  expect(Object.entries(stored0).every(([k, v]) => v === ({ look: '1', sim: '1', variants: '1' }[k] ?? '0')), `gespeichert = Standard (${JSON.stringify(stored0)})`).toBe(true);
  for (const id of ids) await page.click(`#panel details[data-fold="${id}"] > summary`);
  await app.settled();
  const flipped = { look: false, sim: false, variants: true, export: true, file: true, keys: true };
  expect(await foldStates(app), 'umgeschaltet').toEqual(flipped);
  expect(await app.ev((ids) => ids.map((id) => localStorage.getItem(`streetlab.fold.${id}`)), ids), 'gespeichert').toEqual(['0', '0', '1', '1', '1']);

  // Tastenkürzel: 16 Einträge
  const keys = await app.ev(() => [...document.querySelectorAll('#panel details[data-fold=keys] dl.keys dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]));
  expect(keys.length, 'Tastenkürzel').toBe(16);
  expect(keys[0], 'erster Eintrag').toEqual(['Strg+K', 'Befehle und Ortssuche']);
  expect(keys[15], 'letzter Eintrag').toEqual(['Strg+Z / Strg+Y', 'Rückgängig / Wiederholen']);
  expect(keys.map((k) => k[0]), 'Tasten').toEqual(['Strg+K', 'P', 'V', 'D', 'S', 'K', 'R', 'A', 'B', 'M', 'Mittlere Maustaste', 'G', 'Alt', 'Rechtsklick', 'Entf', 'Strg+Z / Strg+Y']);
  expect(await page.locator('#panel details[data-fold=keys] dl.keys').isVisible(), 'Liste sichtbar').toBe(true);

  // Neuaufbau der Seitenleiste (Zeichnen, Auswahl, Abwahl) behält den Zustand
  await app.draw([[-40, 0], [40, 0]]);
  await app.key('Escape');
  expect(await foldStates(app), 'nach Neuaufbau').toEqual(flipped);
  await app.reload();
  expect(await foldStates(app), 'nach Neuladen').toEqual(flipped);
  // zurück
  for (const id of ['look', 'keys']) await page.click(`#panel details[data-fold="${id}"] > summary`);
  await app.settled();
  await app.reload();
  expect(await foldStates(app), 'zweites Neuladen').toEqual({ look: true, sim: false, variants: true, export: true, file: true, keys: false });
});

test('Darstellung · Erweiterungen: kein Plugin-System, Ansichts-Extras bleiben nach jedem Neuaufbau der Seitenleiste', { project: ONE() }, async ({ page, app, expect }) => {
  // Quelltext: keine Plugin-Schnittstelle
  const files = readdirSync(join(ROOT, 'src'), { recursive: true }).filter((f) => /\.(ts|js|mjs)$/.test(String(f)));
  const hits = files.filter((f) => /plugin/i.test(String(f)) || /\bplugins?\b|registerPlugin|addPlugin/i.test(readFileSync(join(ROOT, 'src', String(f)), 'utf8')));
  expect(hits, 'kein Plugin-System in src').toEqual([]);

  const extras = () =>
    app.ev(() => {
      const q = (s) => document.querySelectorAll(`#panel ${s}`).length;
      return {
        look: document.querySelector('#panel details[data-fold=look]') ? [q('[data-action=daylight]'), q('[data-action=labels]'), q('[data-action=buildings]')] : null,
        exp: document.querySelector('#panel details[data-fold=export]') ? q('[data-action=record]') : null,
        lookLast: document.querySelector('#panel details[data-fold=look] .fold-body')?.lastElementChild?.dataset.action ?? null,
      };
    });
  const full = { look: [1, 1, 1], exp: 1, lookLast: 'buildings' };
  expect(await extras(), 'Start').toEqual(full);
  const steps = [
    ['Auflösung ändern', async () => (await fold(app, 'export'), page.click('#panel [data-action=export-scale] button[data-value="4"]'))],
    ['Markierung USA', () => fieldOf(page, 'Markierung').locator('button[data-value=us]').click()],
    ['Rückgängig', () => app.undo()],
    ['Straße wählen und abwählen', async () => (await pickRoad(app, -30, 0), app.key('Escape'))],
    ['Projekt ersetzen', () => app.setProject(CROSS())],
    ['Tageszeit Nacht', () => page.click('#panel [data-action=daylight] button[data-value=night]')],
    ['Straßennamen aus', () => page.click('#panel [data-action=labels]')],
    ['Simulation starten und beenden', async () => (await app.ev(() => void window.__streetlab.sim.start()), await app.ev(() => void window.__streetlab.sim.stop()))],
    ['Neuladen', () => app.reload()],
  ];
  for (const [what, run] of steps) {
    await run();
    await app.settled();
    expect(await extras(), `nach „${what}“`).toEqual(full);
  }
  // Straße gewählt: Straßenansicht ohne Projekt-Folds, danach wieder alles da
  await pickRoad(app, -50, 0);
  expect(await extras(), 'Straßenansicht').toEqual({ look: null, exp: null, lookLast: null });
  await app.key('Escape');
  expect(await extras(), 'zurück in der Projektansicht').toEqual(full);
});

// ================================================================ Export: Auflösung, PNG, SVG, SUMO

test('Export · Auflösung 1×/2×/4×/8×: Info „B × H px · x,x cm pro Pixel“, folgt dem Zoom', async ({ page, app, expect }) => {
  await fold(app, 'export');
  const seg = page.locator('#panel [data-action=export-scale]');
  expect(await seg.locator('button').allTextContents(), 'Stufen').toEqual(['1×', '2×', '4×', '8×']);
  expect(await segOn(app, 'export-scale'), 'Standard 2×').toBe('2');
  const rows = [];
  for (const s of [1, 2, 4, 8]) {
    await page.click(`#panel [data-action=export-scale] button[data-value="${s}"]`);
    await app.settled();
    const text = await exportInfo(app);
    const got = parseInfo(text);
    expect(got, `${s}×: Format (${text})`).toBeTruthy();
    const exp = await expectedInfo(app, s);
    expect([got.w, got.h, got.cm], `${s}×`).toEqual([exp.w, exp.h, exp.cm]);
    expect(exp.eff, `${s}×: ohne Deckel bei ${exp.cw}×${exp.ch}`).toBe(s);
    expect(await segOn(app, 'export-scale')).toBe(String(s));
    rows.push([s, got.w, got.h, got.cm]);
  }
  expect(rows[3][1], '8× = achtfache Breite').toBe(rows[0][1] * 8);
  expect(rows[0][3] / rows[3][3], 'cm pro Pixel bei 8× ein Achtel').toBeCloseTo(8, 0.2);
  // Zoom +1: halbe Kantenlänge je Pixel
  const cm8 = rows[3][3];
  await app.ev(() => void window.__streetlab.map.setZoom(window.__streetlab.map.getZoom() + 1));
  await app.settled();
  const z = parseInfo(await exportInfo(app));
  expect([z.w, z.h], 'Bildgröße unabhängig vom Zoom').toEqual([rows[3][1], rows[3][2]]);
  expect(z.cm, 'Zoom +1: halbe cm pro Pixel').toBeCloseTo(cm8 / 2, 0.051);
  expect([z.w, z.h, z.cm], 'Zoom wie berechnet').toEqual(Object.values(await expectedInfo(app, 8)).slice(0, 3));
  // Auflösung ist kein Projektzustand
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(0);
  expect(Object.keys(await app.project()).includes('exportScale'), 'nicht im Projekt').toBe(false);
  app.record('aufloesung', rows);
});

test('Export · Auflösung 8× auf großem Fenster: auf 100 MP gedeckelt', { viewport: { width: 1920, height: 1200 } }, async ({ page, app, expect }) => {
  await fold(app, 'export');
  await page.click('#panel [data-action=export-scale] button[data-value="8"]');
  await app.settled();
  const got = parseInfo(await exportInfo(app));
  const exp = await expectedInfo(app, 8);
  expect(exp.cw * exp.ch * 64 > 100e6, `Fenster groß genug (${exp.cw}×${exp.ch})`).toBe(true);
  expect([got.w, got.h, got.cm], 'Info gedeckelt').toEqual([exp.w, exp.h, exp.cm]);
  expect(got.w * got.h, 'höchstens 100 MP').toBeLessThanOrEqual(100e6);
  expect(got.w * got.h, 'knapp 100 MP').toBeGreaterThan(99.5e6);
  expect(exp.eff < 8, `wirksamer Faktor ${exp.eff.toFixed(3)} < 8`).toBe(true);
  expect(Math.abs(got.w / got.h - exp.cw / exp.ch), 'Seitenverhältnis bleibt').toBeLessThan(0.002);
  // 4× liegt darunter: kein Deckel
  await page.click('#panel [data-action=export-scale] button[data-value="4"]');
  await app.settled();
  const four = parseInfo(await exportInfo(app));
  expect([four.w, four.h], '4× ungedeckelt').toEqual([exp.cw * 4, exp.ch * 4]);
  app.record('deckel', { w: got.w, h: got.h });
});

test('Export · PNG: Download „<Name>.png“, Fortschritt im Knopf, Bildmaße = Info, ohne Bearbeitungsebenen, Fehler → Toast', { project: ONE({ name: 'Kreuzung Süd/Ost' }), timeout: 150000 }, async ({ page, app, expect }) => {
  // Zeichnen begonnen: Entwurf in der Karte (draft*) — das Bild darf ihn nicht zeigen
  await app.draw([[-20, 30], [20, 30]], { finish: false });
  const draft = await app.ev(() => window.__streetlab.map.getSource('draft').serialize().data.features.length);
  expect(draft, 'Entwurf sichtbar').toBeGreaterThan(0);
  await fold(app, 'export');
  const btn = page.locator('#panel [data-action=export-png]');
  expect(await btn.textContent(), 'Beschriftung').toBe('Ausschnitt als PNG');
  expect(await btn.isDisabled()).toBe(false);
  const info = parseInfo(await exportInfo(app));
  await spyExportStyle(app);
  await watchPngButton(app);
  await watchToasts(app);
  const files = await downloads(app, 1, () => btn.click(), { timeout: 90000, binary: true });
  expect(Object.keys(files), 'Dateiname ohne Sonderzeichen').toEqual(['Kreuzung SüdOst.png']);
  const states = await app.ev(() => window.__pngStates);
  const rendering = states.filter((s) => s.text.startsWith('Wird gerendert'));
  expect(rendering.length, 'Fortschritt gezeigt').toBeGreaterThan(0);
  expect(rendering.every((s) => s.disabled), 'während des Renderns gesperrt').toBe(true);
  const pcts = rendering.map((s) => /(\d+) %$/.exec(s.text)?.[1]).filter(Boolean).map(Number);
  expect(pcts.length, `Prozente (${rendering.map((s) => s.text).join(' | ')})`).toBeGreaterThan(0);
  expect(pcts.every((p, i) => p >= 0 && p <= 100 && (i === 0 || p >= pcts[i - 1])), `Prozente steigen: ${pcts.join(', ')}`).toBe(true);
  expect(pcts.at(-1), 'zuletzt 100 %').toBe(100);
  expect(rendering.every((s) => /^Wird gerendert …( \d+ %)?$/.test(s.text)), 'Format').toBe(true);
  await expect.poll(async () => (await btn.textContent()) === 'Ausschnitt als PNG' && !(await btn.isDisabled()), { message: 'Knopf wieder bereit' });
  // Bild
  const png = decodePng(files['Kreuzung SüdOst.png']);
  expect([png.w, png.h], 'Bildmaße = Info').toEqual([info.w, info.h]);
  const bg = png.px(5, 5);
  expect(bg, 'Rand: Hintergrundfarbe der Karte').toEqual([38, 40, 43]);
  const mid = png.px(Math.floor(png.w / 2), Math.floor(png.h / 2));
  expect(JSON.stringify(mid) !== JSON.stringify(bg), `Mitte zeigt die Straße (${mid})`).toBe(true);
  // Straße: waagrechtes Band, darüber und darunter Hintergrund
  const col = Math.floor(png.w / 2);
  let band = 0;
  for (let y = 0; y < png.h; y++) if (JSON.stringify(png.px(col, y)) !== JSON.stringify(bg)) band++;
  const mpp = info.cm / 100;
  expect(Math.abs(band * mpp - 15.5), `Straßenbreite im Bild ${(band * mpp).toFixed(2)} m ≈ 15,5 m`).toBeLessThan(2);
  // Exportstil
  const [style] = await app.ev(() => window.__styles);
  const ids = style.layers.map((l) => l.id);
  expect(ids.filter((id) => id.startsWith('edit-') || id.startsWith('draft')), 'ohne Bearbeitungs- und Entwurfsebenen').toEqual([]);
  expect(ids.includes('surfaces-0') && ids.includes('markings-0'), 'mit Entwurf').toBe(true);
  expect(style.layers.some((l) => l.type === 'fill-extrusion'), 'ohne 3D').toBe(false);
  expect((await toasts(app)).filter((t) => t.kind === 'error'), 'kein Fehler').toEqual([]);

  // Fehler: Bild lässt sich nicht erzeugen → Toast, Knopf wieder bereit
  await page.click('#panel [data-action=export-scale] button[data-value="1"]');
  await app.settled();
  await app.ev(() => {
    HTMLCanvasElement.prototype.toBlob = function (cb) {
      setTimeout(() => cb(null), 0);
    };
  });
  await page.click('#panel [data-action=export-png]');
  await expect.poll(async () => (await toasts(app)).some((t) => t.kind === 'error'), { timeout: 60000, message: 'Fehler-Toast' });
  expect((await toasts(app)).filter((t) => t.kind === 'error').map((t) => t.text), 'Fehlertext').toEqual(['Export fehlgeschlagen: Error: Bild konnte nicht erzeugt werden']);
  await expect.poll(async () => (await page.locator('#panel [data-action=export-png]').textContent()) === 'Ausschnitt als PNG' && !(await page.locator('#panel [data-action=export-png]').isDisabled()), {
    message: 'Knopf nach Fehler bereit',
  });
  expect(await app.ev(() => document.querySelectorAll('body > div[style*="position:fixed"][style*="left:-"]').length), 'Hilfskarte entfernt').toBe(0);
  await app.key('Escape');
  app.record('png', { size: [png.w, png.h], band, pcts });
});

test('Export · SVG: „<Name>.svg“, viewBox in Metern = Netzausdehnung, leeres Projekt → Warnung', { project: ONE() }, async ({ page, app, expect }) => {
  await fold(app, 'export');
  const files = await downloads(app, 1, () => page.click('#panel [data-action=export-svg]'));
  expect(Object.keys(files), 'Dateiname').toEqual(['Gerade.svg']);
  const svg = files['Gerade.svg'];
  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), 'SVG-Kopf').toBe(true);
  const p = parseSvg(svg);
  expect(Math.abs(p.w - 120), `Breite ${p.w} m ≈ 120 m`).toBeLessThanOrEqual(1);
  expect(Math.abs(p.h - 15.5), `Höhe ${p.h} m ≈ 15,5 m`).toBeLessThanOrEqual(1);
  const px = 96 / 0.0254 / 250;
  expect([p.pxW, p.pxH], 'Bildgröße 1:250 bei 96 dpi').toEqual([Math.round(p.w * px), Math.round(p.h * px)]);
  expect(p.paths.length, 'Pfade').toBeGreaterThan(3);
  expect(p.paths.every((x) => /^(#[0-9a-f]{3,8}|rgb\([\d, ]+\))$/i.test(x.fill)), `gültige Farben (${[...new Set(p.paths.map((x) => x.fill))].join(' ')})`).toBe(true);
  // alle Koordinaten im viewBox
  const nums = p.paths.flatMap((x) => x.d.replace(/[MLZ]/g, ' ').trim().split(/\s+/).map(Number));
  const xs = nums.filter((_, i) => i % 2 === 0), ys = nums.filter((_, i) => i % 2 === 1);
  expect([Math.min(...xs), Math.min(...ys)], 'Ursprung oben links').toEqual([0, 0]);
  expect(Math.max(...xs) <= p.w + 0.01 && Math.max(...ys) <= p.h + 0.01, 'Koordinaten im viewBox').toBe(true);
  // Mittellinie weiß gestrichelt, Fahrbahnen vorhanden
  expect(p.paths.some((x) => x.fill.toLowerCase() === '#f4f4f0'), 'Markierungen').toBe(true);
  app.record('svg', { w: p.w, h: p.h, paths: p.paths.length });

  // Projekt verlängern: viewBox wächst mit
  await app.setProject(ONE({ roads: [road('h', 'Hauptstraße', [[-60, 0], [100, 0]], HAUPT())] }));
  await fold(app, 'export');
  const longer = parseSvg(Object.values(await downloads(app, 1, () => page.click('#panel [data-action=export-svg]')))[0]);
  expect(Math.abs(longer.w - 160), `verlängert: ${longer.w} m ≈ 160 m`).toBeLessThanOrEqual(1);

  // leeres Projekt: Warnung, kein Download
  await watchToasts(app);
  await app.setProject({ version: 1, name: 'Leer', roads: [], view: view() });
  await fold(app, 'export');
  let got = 0;
  page.on('download', () => got++);
  await page.click('#panel [data-action=export-svg]');
  await expect.poll(async () => (await toasts(app)).length > 0, { message: 'Warnung' });
  expect(await toasts(app), 'Warnung').toEqual([{ kind: 'warn', text: 'Noch keine Straßen vorhanden.' }]);
  await app.ev(() => new Promise((r) => setTimeout(r, 300)));
  expect(got, 'kein Download').toBe(0);
});

test('Export · SVG mit Tunnel: gedämpft (fill-opacity), bei „Tunnel zeigen“ aus weggelassen', { project: scene('tunnel') }, async ({ page, app, expect }) => {
  await fold(app, 'export');
  const svgNow = async () => parseSvg(Object.values(await downloads(app, 1, () => page.click('#panel [data-action=export-svg]')))[0]);
  const on = await svgNow();
  expect(on.paths.some((x) => x.opacity === 0.45), 'Tunnelflächen mit Deckkraft 0,45').toBe(true);

  await page.click('#panel [data-action=tunnels]');
  await app.settled();
  expect(await page.locator('#panel [data-action=tunnels] input').isChecked(), 'Tunnel aus').toBe(false);
  const off = await svgNow();
  expect(off.paths.length, 'weniger Pfade').toBeLessThan(on.paths.length);
  // Tunnel liegen zuerst (unter dem Gelände): ohne sie bleibt genau der Rest
  const k = on.paths.length - off.paths.length;
  const tunnel = on.paths.slice(0, k);
  expect([off.w, off.h], 'Ausdehnung gleich').toEqual([on.w, on.h]);
  expect(JSON.stringify(off.paths) === JSON.stringify(on.paths.slice(k)), 'Gelände und Brücken unverändert').toBe(true);
  expect(tunnel.every((x) => x.opacity <= 0.45), `weggelassene Pfade sind gedämpft (${[...new Set(tunnel.map((x) => x.opacity))]})`).toBe(true);
  expect(tunnel.some((x) => x.opacity === 0.45), 'darunter Deckkraft 0,45').toBe(true);
  expect(off.paths.some((x) => x.opacity === 0.45), 'keine Tunnelfläche mehr').toBe(false);
  app.record('svg-tunnel', { on: on.paths.length, tunnel: k, off: off.paths.length });
});

/** Kreuzung anklicken, Spurverbindungen bearbeiten: Rechtsabbieger einer Zufahrt abwählen */
async function dropRightTurn(app, page, x, y, expect) {
  await app.click(x, y);
  await app.settled();
  const sel = () =>
    app.ev(() => {
      const e = window.__streetlab.editor;
      const i = e.selectedNode ? e.getInfo(e.selectedNode) : null;
      return { node: e.selectedNode, lane: e.selectedLane, info: i ? JSON.parse(JSON.stringify(i)) : null };
    });
  const s = await sel();
  expect(s.node, `Knoten bei ${x}/${y} gewählt`).toBeTruthy();
  await jump(app, x, y, 19.6);
  await page.locator('#panel [data-action=lane-edit]').click();
  await app.settled();
  const { info } = await sel();
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike && info.links.some((k) => k.from === l.id && k.move === 'right'));
  const right = info.links.find((k) => k.from === inL.id && k.move === 'right');
  const outL = info.lanes.find((l) => l.kind === 'out' && l.id === right.to && !l.bike);
  const clickLane = async (lane) => {
    const p = await app.px(...app.xy(lane.pos));
    await page.mouse.move(p.x, p.y, { steps: 3 });
    await page.mouse.down();
    await page.mouse.up();
    await app.settled();
  };
  await clickLane(inL);
  expect((await sel()).lane, 'Zufahrt gewählt').toBe(inL.id);
  await clickLane(outL);
  await page.locator('#panel [data-action=lane-edit]').click();
  await app.settled();
  return { node: s.node, inL: inL.id, dropped: right.to };
}

test('Export · SUMO: vier Dateien, Knotentypen, explizite Verbindungen nach Spurbearbeitung, Hinweis netconvert', { project: GRID(), timeout: 120000 }, async ({ page, app, expect }) => {
  await fold(app, 'export');
  expect(await page.locator('#panel details[data-fold=export] .fold-body').textContent().then((t) => t.includes('Netz erzeugen mit: netconvert -c SUMO Raster.netccfg')), 'Hinweis netconvert').toBe(true);
  expect(await page.locator('#panel details[data-fold=export] code').textContent(), 'Konfigurationsdatei').toBe('SUMO Raster.netccfg');
  const exportSumo = () => downloads(app, 4, () => page.click('#panel [data-action=export-sumo]'));
  let files = await exportSumo();
  const N = 'SUMO Raster';
  expect(Object.keys(files).sort(), 'vier Dateien').toEqual([`${N}.con.xml`, `${N}.edg.xml`, `${N}.netccfg`, `${N}.nod.xml`]);
  for (const [f, tag] of [['nod.xml', 'nodes'], ['edg.xml', 'edges'], ['con.xml', 'connections']]) {
    const x = files[`${N}.${f}`];
    expect(x.startsWith('<?xml version="1.0" encoding="UTF-8"?>') && x.includes(`<${tag}>`) && x.trim().endsWith(`</${tag}>`), `${f}: XML mit <${tag}>`).toBe(true);
  }
  const cfg = files[`${N}.netccfg`];
  for (const s of [`<node-files value="${N}.nod.xml"/>`, `<edge-files value="${N}.edg.xml"/>`, `<connection-files value="${N}.con.xml"/>`, `<output-file value="${N}.net.xml"/>`])
    expect(cfg.includes(s), `Konfiguration enthält ${s}`).toBe(true);

  const nodes = sumoNodes(files[`${N}.nod.xml`]);
  const types = sorted(countBy(nodes, (n) => n.type));
  expect(types, 'Knotentypen').toEqual({ allway_stop: 1, dead_end: 10, priority: 1, right_before_left: 1, traffic_light: 1 });
  // Lage: Ampel links, Allwege-Stopp rechts (x in Metern, gleicher Abstand)
  const at = (t) => nodes.filter((n) => n.type === t).map((n) => +n.x);
  const [tl] = at('traffic_light'), [prio] = at('priority'), [rbl] = at('right_before_left'), [aw] = at('allway_stop');
  expect(tl < prio && prio < rbl && rbl < aw, `Reihenfolge der Knoten in x (${tl}, ${prio}, ${rbl}, ${aw})`).toBe(true);
  expect([prio - tl, rbl - prio, aw - rbl].map((d) => Math.round(d)), 'Abstände 100 m').toEqual([100, 100, 100]);
  const edges = sumoEdges(files[`${N}.edg.xml`]);
  const nodeIds = new Set(nodes.map((n) => n.id));
  expect(edges.length, 'Kanten: je Abschnitt beide Richtungen').toBe(26);
  expect(edges.every((e) => nodeIds.has(e.from) && nodeIds.has(e.to)), 'Kanten verweisen auf Knoten').toBe(true);
  expect(edges.every((e) => +e.numLanes === e.lanes.length && e.lanes.length >= 1), 'Spurzahl stimmt').toBe(true);
  expect(edges.every((e) => e.lanes.some((l) => l.allow.includes('passenger'))), 'jede Kante befahrbar').toBe(true);
  expect(edges.every((e) => Math.abs(+e.speed - 50 / 3.6) < 0.01), 'Tempo 50').toBe(true);
  const edgeById0 = new Map(edges.map((e) => [e.id, e]));
  const conns0 = sumoConns(files[`${N}.con.xml`]);
  const okConn = (c, byId) => byId.has(c.from) && byId.has(c.to) && byId.get(c.from).to === byId.get(c.to).from && +c.fromLane < +byId.get(c.from).numLanes && +c.toLane < +byId.get(c.to).numLanes;
  expect(conns0.length, 'Spurverbindungen der Kreuzungen').toBeGreaterThan(0);
  expect(conns0.every((c) => okConn(c, edgeById0)), 'Verbindungen gültig (Kanten, Knoten, Spurindizes)').toBe(true);
  const junctionIds = new Set(nodes.filter((n) => n.type !== 'dead_end').map((n) => n.id));
  expect([...new Set(conns0.map((c) => edgeById0.get(c.from).to))].sort(), 'an allen vier Kreuzungen').toEqual([...junctionIds].sort());

  // Spurverbindung an der Ampel bearbeiten → explizite Verbindungen
  const d = await dropRightTurn(app, page, -150, 0, expect);
  await app.key('Escape');
  await fold(app, 'export');
  files = await exportSumo();
  const conns = sumoConns(files[`${N}.con.xml`]);
  const edgeById = new Map(sumoEdges(files[`${N}.edg.xml`]).map((e) => [e.id, e]));
  expect([...edgeById.keys()], 'gleiche Kanten').toEqual([...edgeById0.keys()]);
  expect(conns.every((c) => okConn(c, edgeById)), 'Verbindungen nach Bearbeitung gültig').toBe(true);
  const sig = (c) => `${c.from}>${c.to}:${c.fromLane}>${c.toLane}`;
  const after = new Set(conns.map(sig));
  const removed = conns0.filter((c) => !after.has(sig(c)));
  const added = conns.filter((c) => !new Set(conns0.map(sig)).has(sig(c)));
  const tlNode = nodes.find((n) => n.type === 'traffic_light').id;
  expect(added, 'nichts hinzugekommen').toEqual([]);
  expect(removed.length, 'Rechtsabbieger fehlt').toBeGreaterThan(0);
  expect(removed.every((c) => edgeById.get(c.from).to === tlNode), 'nur an der bearbeiteten Ampel').toBe(true);
  expect(new Set(removed.map((c) => c.from)).size, 'aus einer Zufahrt').toBe(1);
  expect(conns.length, 'eine Verbindung weniger je Spur').toBe(conns0.length - removed.length);
  await healthy(app, expect);
  app.record('sumo', { types, edges: edges.length, conns0: conns0.length, conns: conns.length, removed: removed.map(sig), dropped: !!d.dropped });
});

test('Export · SUMO nur mit Fußwegen: Warnung „Noch keine befahrbaren Straßen vorhanden.“', { project: ids({ version: 1, name: 'Fußwege', view: view(), roads: [road('f', 'Fußweg', [[-50, 0], [50, 0]], [S('sidewalk', 4)])] }) }, async ({ page, app, expect }) => {
  await watchToasts(app);
  await fold(app, 'export');
  let got = 0;
  page.on('download', () => got++);
  await page.click('#panel [data-action=export-sumo]');
  await expect.poll(async () => (await toasts(app)).length > 0, { message: 'Warnung' });
  expect(await toasts(app)).toEqual([{ kind: 'warn', text: 'Noch keine befahrbaren Straßen vorhanden.' }]);
  await app.ev(() => new Promise((r) => setTimeout(r, 1200)));
  expect(got, 'kein Download').toBe(0);
  // leeres Projekt ebenso
  await app.setProject({ version: 1, name: 'Leer', roads: [], view: view() });
  await fold(app, 'export');
  await page.click('#panel [data-action=export-sumo]');
  await expect.poll(async () => (await toasts(app)).length > 1, { message: 'zweite Warnung' });
  expect((await toasts(app))[1].text).toBe('Noch keine befahrbaren Straßen vorhanden.');
});

// ================================================================ Video

/** Karte bewegen, bis die Aufnahme Daten hat */
async function feedRecorder(app, expect) {
  await expect.poll(
    async () => {
      await app.ev(() => void window.__streetlab.map.panBy([6, 0], { duration: 0 }));
      return app.ev(() => window.__streetlab.recorder.chunks.length > 0);
    },
    { timeout: 20000, interval: 120, message: 'Aufnahme hat Daten' },
  );
}

test('Export · Video: Start, Laufzeit, Beenden über Knopf, Statusleiste und Palette, feste Uhr im Dateinamen', { timeout: 150000 }, async ({ page, app, expect }) => {
  await watchToasts(app);
  await fold(app, 'export');
  const btn = () => page.locator('#panel [data-action=record]');
  const rec = page.locator('#statusbar [data-status=rec]');
  expect(await btn().textContent(), 'Knopf').toBe('Video aufnehmen');
  expect(await rec.isVisible(), 'Statusleiste ohne Aufnahme').toBe(false);
  const results = [];
  for (const how of ['Knopf', 'Statusleiste', 'Palette']) {
    // feste Uhr gilt ab Seitenstart: je Aufnahme neu laden (10:00 Uhr)
    if (how !== 'Knopf') {
      await app.reload();
      await watchToasts(app);
      expect(await app.ev(() => document.querySelector('#panel details[data-fold=export]').open), 'Export bleibt offen').toBe(true);
    }
    const t0 = Date.now();
    // Start: Knopf bzw. Palette
    if (how === 'Palette') {
      expect(await offered(app, 'Video aufnehmen'), 'Palette vor dem Start').toContain('record');
      await palette(app, 'Video aufnehmen', 'record');
    } else await btn().click();
    await app.settled();
    expect(await app.ev(() => window.__streetlab.recorder.recording), `${how}: Aufnahme läuft`).toBe(true);
    expect((await toasts(app)).at(-1), `${how}: Toast`).toEqual({ kind: 'success', text: 'Aufnahme läuft. Beenden über die Statusleiste.' });
    expect(await btn().textContent(), `${how}: Knopf wechselt`).toBe('Aufnahme beenden');
    expect(await rec.isVisible(), `${how}: Statusleiste zeigt die Aufnahme`).toBe(true);
    expect((await rec.textContent()).replace(/\s/g, ''), `${how}: Anzeige`).toMatch(/^Aufnahme0:0\dKlickbeendet$/);
    const ids = await offered(app, 'Aufnahme');
    expect(ids.includes('record-stop') && !ids.includes('record'), `${how}: Palette bietet nur Beenden an (${ids})`).toBe(true);
    await feedRecorder(app, expect);
    const secs = async () => {
      const m = /Aufnahme(\d+):(\d\d)/.exec((await rec.textContent()).replace(/\s/g, ''));
      return m ? +m[1] * 60 + +m[2] : NaN;
    };
    const t1 = await secs();
    await expect.poll(async () => (await secs()) > t1 && (await secs()) >= 1, { timeout: 5000, message: `${how}: Laufzeit zählt hoch (ab ${t1} s)` });
    // Beenden
    const stop = how === 'Knopf' ? () => btn().click() : how === 'Statusleiste' ? () => rec.click() : () => palette(app, 'Aufnahme beenden', 'record-stop');
    const files = await downloads(app, 1, stop, { timeout: 20000, binary: true });
    const [name] = Object.keys(files);
    expect(name, `${how}: Dateiname mit fester Uhr`).toBe('E2E-2026-07-15-1000.webm');
    expect(files[name].readUInt32BE(0), `${how}: WebM (EBML-Kopf)`).toBe(0x1a45dfa3);
    await expect.poll(async () => (await toasts(app)).at(-1)?.text?.startsWith('Video gespeichert'), { message: `${how}: Bestätigung` });
    const last = (await toasts(app)).at(-1);
    expect(last.kind, `${how}: Erfolg`).toBe('success');
    expect(last.text, `${how}: Größe in MB`).toMatch(/^Video gespeichert \(\d+,\d MB\)\.$/);
    expect(await app.ev(() => window.__streetlab.recorder.recording), `${how}: beendet`).toBe(false);
    expect(await rec.isVisible(), `${how}: Anzeige weg`).toBe(false);
    expect(await btn().textContent(), `${how}: Knopf zurück`).toBe('Video aufnehmen');
    expect(Date.now() - t0, `${how}: Aufnahme in unter 50 s`).toBeLessThan(50000);
    results.push([how, name]);
  }
  // Ansicht zurück (Schwenken hängt von der Kodierzeit ab)
  await jump(app, 0, 0, 17.6);
  app.record('video', results);
});

test('Export · Video ohne MediaRecorder: Warnung; leere Aufnahme: „Die Aufnahme war leer.“', async ({ page, app, expect }) => {
  await watchToasts(app);
  await fold(app, 'export');
  const real = await app.ev(() => {
    window.__realMR = window.MediaRecorder;
    window.MediaRecorder = undefined;
    return typeof window.__realMR;
  });
  expect(real, 'Browser kann eigentlich aufnehmen').toBe('function');
  await page.click('#panel [data-action=record]');
  await app.settled();
  expect(await toasts(app), 'Warnung').toEqual([{ kind: 'warn', text: 'Dieser Browser kann die Karte nicht als Video aufnehmen.' }]);
  expect(await app.ev(() => window.__streetlab.recorder.recording), 'keine Aufnahme').toBe(false);
  expect(await page.locator('#panel [data-action=record]').textContent()).toBe('Video aufnehmen');
  expect(await page.locator('#statusbar [data-status=rec]').isVisible()).toBe(false);

  // Aufnahmegerät ohne Daten
  await app.ev(() => {
    window.MediaRecorder = class {
      static isTypeSupported() {
        return true;
      }
      start() {}
      stop() {
        setTimeout(() => this.onstop?.(), 0);
      }
    };
  });
  let got = 0;
  page.on('download', () => got++);
  await page.click('#panel [data-action=record]');
  await app.settled();
  expect(await app.ev(() => window.__streetlab.recorder.recording), 'Aufnahme läuft').toBe(true);
  await page.click('#statusbar [data-status=rec]');
  await expect.poll(async () => (await toasts(app)).length >= 3, { message: 'Meldung leer' });
  expect((await toasts(app)).slice(1), 'Start und leer').toEqual([
    { kind: 'success', text: 'Aufnahme läuft. Beenden über die Statusleiste.' },
    { kind: 'warn', text: 'Die Aufnahme war leer.' },
  ]);
  await app.ev(() => new Promise((r) => setTimeout(r, 300)));
  expect(got, 'kein Download').toBe(0);
  expect(await page.locator('#panel [data-action=record]').textContent(), 'Knopf zurück').toBe('Video aufnehmen');
  await app.ev(() => (window.MediaRecorder = window.__realMR));
});
