// Bestand übernehmen: Lasso, Kacheln, Abbrechen, Fortsetzen, Wiederholen ohne Dubletten.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, O, hashSeed, test, ll } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';

// ---------------------------------------------------------------- Hilfen

/** Raster wie src/osm.ts gridAt */
const DLAT = 500 / 111320;
const gridAt = (lat) => ({ dLat: DLAT, dLon: DLAT / Math.cos((Math.round(lat) * Math.PI) / 180) });
const GRID = gridAt(O[1]);
const KX = Math.cos((O[1] * Math.PI) / 180);

/** Kachelgrenzen in Metern relativ zum Ursprung */
const tileLinesX = (x) => {
  const lon = ll(x, 0)[0];
  return Math.abs(lon - Math.round(lon / GRID.dLon) * GRID.dLon) * 111320 * KX;
};
const tileLinesY = (y) => {
  const lat = ll(0, y)[1];
  return Math.abs(lat - Math.round(lat / GRID.dLat) * GRID.dLat) * 111320;
};
/** Abstand eines Punkts (m) zur nächsten Kachelgrenze */
const seamDist = ([x, y]) => Math.min(tileLinesX(x), tileLinesY(y));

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

/** Sammelpause der App (COMMIT_EVERY) plus Spielraum */
const PACE_MS = 2700;

/** Importumgebung: fester Zufall, Taktung, Protokoll, Overpass */
async function setup(page, app, name, { pace = true } = {}) {
  let n = 0;
  await page.route(/\/src\/osmworker\.ts/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.text();
      const seed = (hashSeed(name) + 7919 * ++n) >>> 0;
      // fester Zufall auch im Rechner (IDs der Straßen)
      const prelude = `{let a=${seed};Math.random=()=>{a=(a+0x6d2b79f5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}\n`;
      await route.fulfill({ response: res, body: io.workerBody ?? prelude + body });
    } catch {
      /* Seite geschlossen */
    }
  });
  await app.ev(
    ([pace, PACE_MS]) => {
      const w = window;
      w.__pace = pace;
      w.__notes = [];
      w.__heads = [];
      w.__tiles = [];
      w.__posted = 0;
      const rec = (list, t) => t && list.at(-1) !== t && list.push(t);
      new MutationObserver(() => {
        rec(w.__notes, document.querySelector('[data-dialog="osm-progress"] [data-status="loading"]')?.textContent);
        rec(w.__heads, document.querySelector('[data-dialog="osm-progress"] .me-head span:last-child')?.textContent);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
      // Kachelzustände je Änderung des Rasters
      const src = w.__streetlab.map.getSource('import-tiles');
      const set = src.setData.bind(src);
      src.setData = (d) => {
        const s = (d.features ?? []).map((f) => f.properties.state).join(',');
        if (s) rec(w.__tiles, s);
        return set(d);
      };
      // je Kachel einzeln übernehmen, lastunabhängig
      const W = w.Worker;
      w.Worker = class extends W {
        constructor(url, o) {
          super(url, o);
          if (!String(url).includes('osmworker')) return;
          this.__q = Promise.resolve();
          this.__open = 0;
          this.__last = 0;
          this.addEventListener('error', () => (w.__workerError = true));
          this.addEventListener('message', () => {
            this.__open--;
            this.__last = performance.now();
          });
        }
        postMessage(m, t) {
          if (this.__q === undefined || (m?.type !== 'tile' && m?.type !== 'finish')) return super.postMessage(m, t);
          this.__q = this.__q.then(async () => {
            while (w.__pace && m.type === 'tile' && (this.__open > 0 || (this.__last && performance.now() - this.__last < PACE_MS))) await new Promise((r) => setTimeout(r, 25));
            this.__open++;
            w.__posted++;
            super.postMessage(m, t);
          });
        }
      };
    },
    [pace, PACE_MS],
  );
  const io = {
    /** Overpass-Abfragen (Host) */
    hosts: [],
    /** eigene Antwort statt Fixture */
    respond: null,
    /** Rechner-Skript ersetzen (Fehlerfall) */
    workerBody: null,
    _waiting: [],
    /** Antwort anhalten bis release() */
    hold(route) {
      return new Promise((r) => this._waiting.push(r)).then(() => answer(route));
    },
    release() {
      for (const r of this._waiting.splice(0)) r();
    },
  };
  app.net.onOverpass = async (route) => {
    const nr = io.hosts.length;
    io.hosts.push(new URL(route.request().url()).host);
    const own = io.respond?.(route, nr);
    if (own) return own;
    return answer(route);
  };
  return io;
}

/** Karte setzen ohne Rückgabewert */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}

/** Lasso als Kreis umfahren (Meter) */
async function lasso(app, cx, cy, r, { n = 48, release = true, frame = true } = {}) {
  // Kreis mit etwa 250 px Radius
  if (frame) await jump(app, cx, cy, +(17.6 - Math.log2(r / (250 * 0.26))).toFixed(2));
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const a = (k / n) * 2 * Math.PI;
    pts.push(await app.px(cx + r * Math.cos(a), cy + r * Math.sin(a)));
  }
  const { page } = app;
  await page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
  await page.mouse.down();
  for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 2 });
  if (release) await page.mouse.up();
}

/** GeoJSON einer Kartenquelle */
const sourceData = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.map.getSource(id)?._data ?? null)), id);
const features = async (app, id) => (await sourceData(app, id))?.features ?? [];
const tileStates = async (app) => (await features(app, 'import-tiles')).map((f) => f.properties.state);
const text = (app, sel) => app.page.locator(sel).first().textContent({ timeout: 2000 }).catch(() => null);
const visible = (app, sel) => app.page.locator(sel).count();

/** Netz in Metern, Knoten mit Grad */
async function netM(app) {
  const net = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
  const toM = ([lng, lat]) => [(lng - O[0]) * 111320 * KX, (lat - O[1]) * 111320];
  const degree = new Map();
  const lines = Object.values(net.corridors).map((c) => {
    for (const k of [c.a, c.b]) degree.set(k, (degree.get(k) ?? 0) + 1);
    return { id: c.id, name: c.name, osm: c.osm ?? [], a: c.a, b: c.b, lifted: !!c.structures?.some((x) => x.layer !== 0), pts: [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos].map(toM) };
  });
  const nodes = Object.values(net.nodes).map((n) => ({ id: n.id, pos: toM(n.pos), deg: degree.get(n.id) ?? 0, junction: n.junction }));
  return { net, lines, nodes };
}

/** Deckungsgleiche Straßenzüge, ohne Gabelungen und Bauwerke */
function overlaps(lines, tol = 0.3, minLen = 4, fork = 15) {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const CELL = 5;
  const cells = new Map();
  const segs = [];
  for (const l of lines)
    for (let i = 1; i < l.pts.length; i++) {
      const s = { id: l.id, a: l.pts[i - 1], b: l.pts[i] };
      segs.push(s);
      const [x0, x1] = [Math.min(s.a[0], s.b[0]), Math.max(s.a[0], s.b[0])];
      const [y0, y1] = [Math.min(s.a[1], s.b[1]), Math.max(s.a[1], s.b[1])];
      for (let x = Math.floor(x0 / CELL); x <= Math.floor(x1 / CELL); x++)
        for (let y = Math.floor(y0 / CELL); y <= Math.floor(y1 / CELL); y++) {
          const k = `${x},${y}`;
          (cells.get(k) ?? cells.set(k, []).get(k)).push(s);
        }
    }
  const dist = (p, s) => {
    const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((p[0] - s.a[0]) * dx + (p[1] - s.a[1]) * dy) / l2)) : 0;
    return Math.hypot(s.a[0] + t * dx - p[0], s.a[1] + t * dy - p[1]);
  };
  const out = [];
  for (const l of lines) {
    // Punkte im Meterabstand, Enden ausgenommen
    const samples = [];
    for (let i = 1; i < l.pts.length; i++) {
      const [a, b] = [l.pts[i - 1], l.pts[i]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (let s = 0; s < len; s += 1) samples.push([a[0] + ((b[0] - a[0]) * s) / len, a[1] + ((b[1] - a[1]) * s) / len]);
    }
    let run = 0, other = null;
    for (const p of samples.slice(2, -2)) {
      const hit = (cells.get(`${Math.floor(p[0] / CELL)},${Math.floor(p[1] / CELL)}`) ?? []).find((s) => {
        if (s.id === l.id || dist(p, s) >= tol) return false;
        const o = byId.get(s.id);
        if (l.lifted || o.lifted) return false;
        const shared = [[l.a, l.pts[0]], [l.b, l.pts.at(-1)]].filter(([k]) => k === o.a || k === o.b);
        return !shared.some(([, q]) => Math.hypot(p[0] - q[0], p[1] - q[1]) < fork);
      });
      if (hit) {
        run++;
        other = hit.id;
        if (run >= minLen) {
          out.push([l.id, other, l.name]);
          break;
        }
      } else run = 0;
    }
  }
  return out;
}

/** gleiche Verläufe (Dubletten) */
function sameShapes(lines) {
  const key = (l) => {
    const f = l.pts.map((q) => q.map((v) => v.toFixed(2)).join(',')).join(';');
    const b = l.pts.slice().reverse().map((q) => q.map((v) => v.toFixed(2)).join(',')).join(';');
    return f < b ? f : b;
  };
  const keys = lines.map(key);
  return keys.length - new Set(keys).size;
}

/** offene Enden auf Kachelgrenzen */
const seamEnds = (nodes, inside) => nodes.filter((n) => n.deg === 1 && seamDist(n.pos) < 0.3 && inside(n.pos)).map((n) => n.pos.map((v) => +v.toFixed(1)));

const inCircle = (cx, cy, r) => ([x, y]) => Math.hypot(x - cx, y - cy) < r;

/** Netz-Invarianten, Darstellungsregeln, Konsole */
async function healthy(app, expect, note = '') {
  const n = await app.checkNet();
  expect(n.slice(0, 5), `${note}Netz-Invarianten`).toEqual([]);
  const { errs } = await app.checkRender();
  expect(errs.slice(0, 5), `${note}Darstellungsregeln`).toEqual([]);
  expect(app.errors, `${note}Fehler`).toEqual([]);
}

/** „Übernehmen“ und auf die Bilanz warten */
async function runImport(app, { timeout = 60000 } = {}) {
  await app.page.click('[data-action="osm-run"]');
  await app.page.waitForSelector('[data-dialog="osm-done"], [data-dialog="osm-import"] [data-status="empty"]', { timeout });
  await app.settled();
}

/** Kreis übernehmen bis zur Bilanz */
async function importCircle(app, cx, cy, r, opts) {
  await app.tool('import');
  await lasso(app, cx, cy, r);
  await app.page.waitForSelector('[data-dialog="osm-import"]', { timeout: 5000 });
  await runImport(app, opts);
}

const corridorCount = async (app) => (await app.counts()).corridors;

/** Lasso in einer Kachel */
const C1 = [0, 120, 120];
// ---------------------------------------------------------------- Lasso und Dialog

test('Import: B schaltet ein, Lasso zeigt Linie, dann Fläche und Dialog mit Größe', async ({ page, app, expect }) => {
  await setup(page, app, 'lasso');
  await page.keyboard.press('b');
  await expect.poll(async () => (await app.mode()) === 'import', { message: 'Modus import' });
  expect(await page.locator('[data-tool="import"].active, [data-tool="import"][aria-pressed="true"]').count(), 'Werkzeug im Dock aktiv').toBeGreaterThan(0);
  const center0 = await app.ev(() => window.__streetlab.map.getCenter().toArray());
  await lasso(app, 0, 0, 150, { release: false });
  const live = await features(app, 'import-box');
  expect(live.map((f) => f.geometry.type), 'beim Ziehen eine Linie').toEqual(['LineString']);
  expect(live[0].geometry.coordinates.length, 'Linie folgt der Maus').toBeGreaterThan(20);
  expect(await visible(app, '[data-dialog="osm-import"]'), 'noch kein Dialog').toBe(0);
  await page.mouse.up();
  const done = await features(app, 'import-box');
  expect(done.map((f) => f.geometry.type), 'nach Loslassen eine Fläche').toEqual(['Polygon']);
  const ring = done[0].geometry.coordinates[0];
  expect(ring[0], 'Fläche geschlossen').toEqual(ring.at(-1));
  expect(ring.length, 'vereinfachte Lasso-Punkte').toBeGreaterThan(12);
  await page.waitForSelector('[data-dialog="osm-import"]');
  const size = await text(app, '[data-dialog="osm-import"] .me-head span:last-child');
  const m2 = Number(size.replace(/\D/g, ''));
  expect(size, 'Flächenangabe in m²').toMatch(/^\d{1,3}(\.\d{3})* m²$/);
  expect(Math.abs(m2 - Math.PI * 150 * 150) / (Math.PI * 150 * 150), `Fläche ${size} ≈ π·150²`).toBeLessThan(0.03);
  const body = await text(app, '[data-dialog="osm-import"]');
  expect(body, 'Text im Dialog').toContain('Straßen aus OpenStreetMap');
  expect(body, 'Lizenzhinweis').toContain('OpenStreetMap-Mitwirkende');
  expect(await visible(app, '[data-dialog="osm-import"] [data-hint="large"]'), 'kleiner Bereich ohne Hinweis').toBe(0);
  expect(await app.ev(() => window.__streetlab.map.getCenter().toArray()), 'Lasso verschiebt die Karte nicht').toEqual(center0);
  expect(await app.mode()).toBe('import');
  app.record('fläche', size);
  // größerer Kreis: Angabe in km²
  await lasso(app, 0, 0, 200);
  const size2 = await text(app, '[data-dialog="osm-import"] .me-head span:last-child');
  expect(size2, 'Fläche ab 0,1 km² in km²').toMatch(/^0,1[23] km²$/);
  app.record('fläche2', size2);
  await app.screenshot('lasso');
});

test('Import: Lasso unter 400 m² oder ohne Fläche setzt zurück, Modus bleibt', async ({ page, app, expect }) => {
  await setup(page, app, 'klein');
  await jump(app, 0, 0, 16.4);
  await app.tool('import');
  const noLasso = async (what) => {
    expect(await features(app, 'import-box'), `${what}: kein Lasso`).toEqual([]);
    expect(await visible(app, '[data-dialog="osm-import"]'), `${what}: kein Dialog`).toBe(0);
    expect(await app.mode(), `${what}: Modus`).toBe('import');
  };
  // r = 10 m ≈ 314 m²
  await lasso(app, 0, 0, 10, { frame: false });
  await noLasso('314 m²');
  // Klick ohne Ziehen
  const p = await app.px(30, 30);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.up();
  await noLasso('Klick');
  // gerade Linie: nur zwei Punkte
  const q = await app.px(-100, 0);
  await page.mouse.down();
  await page.mouse.move(q.x, q.y, { steps: 20 });
  await page.mouse.up();
  await noLasso('Linie');
  // gültiges, dann zu kleines Lasso
  await lasso(app, 0, 0, 80, { frame: false });
  expect(await visible(app, '[data-dialog="osm-import"]'), 'gültiges Lasso öffnet Dialog').toBe(1);
  await lasso(app, 0, 0, 8, { frame: false });
  await noLasso('nach gültigem Lasso zu klein');
  expect(await app.counts(), 'Netz leer').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(app.net.overpass, 'keine Abfrage').toEqual([]);
});

test('Import: Dialog „Abbrechen“ schließt, Lasso weg, Netz unverändert', async ({ page, app, expect }) => {
  await setup(page, app, 'dialog-abbrechen');
  await app.draw([[-60, 80], [60, 80]]);
  expect((await app.counts()).corridors, 'eigene Straße').toBe(1);
  const before = await app.project();
  await app.tool('import');
  await lasso(app, 0, 0, 150);
  await page.waitForSelector('[data-dialog="osm-import"]');
  await page.locator('[data-dialog="osm-import"] button', { hasText: 'Abbrechen' }).click();
  await app.settled();
  expect(await app.mode(), 'Modus').toBe('select');
  expect(await features(app, 'import-box'), 'Lasso weg').toEqual([]);
  expect((await app.project()).net, 'Netz unverändert').toEqual(before.net);
  expect(app.net.overpass, 'keine Abfrage').toEqual([]);
  expect(await app.ev(() => window.__streetlab.importer.busy), 'kein Import').toBe(false);
  expect(await visible(app, '[data-dialog="osm-import"]'), 'Dialog geschlossen').toBe(0);
  // kein zusätzlicher Rückgängig-Schritt
  await app.undo();
  expect((await app.counts()).corridors, 'Strg+Z entfernt die gezeichnete Straße').toBe(0);
});

/** Lasso über vier Kacheln */
const C4 = [241, -195, 150];

test('Import: Übernehmen lädt Kacheln mit Fortschritt, Bilanz und gesundes Netz', { timeout: 120000 }, async ({ page, app, expect }) => {
  const io = await setup(page, app, 'übernehmen');
  await app.tool('import');
  await lasso(app, ...C4);
  await page.waitForSelector('[data-dialog="osm-import"]');
  await page.click('[data-action="osm-run"]');
  await page.waitForSelector('[data-dialog="osm-progress"]', { timeout: 5000 });
  expect(await visible(app, '[data-dialog="osm-progress"] [role="progressbar"]'), 'Fortschrittsbalken').toBe(1);
  await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 90000 });
  await app.settled();
  const heads = await app.ev(() => window.__heads);
  const n = Number(/von (\d+) Kacheln/.exec(heads[0])?.[1]);
  expect(n, `Kachelzahl aus „${heads[0]}“`).toBe(4);
  expect(heads, 'Kopf zählt Kacheln hoch').toEqual(['0 von 4 Kacheln', '1 von 4 Kacheln', '2 von 4 Kacheln', '3 von 4 Kacheln', '4 von 4 Kacheln']);
  const tiles = await app.ev(() => window.__tiles);
  const seen = new Set(tiles.flatMap((s) => s.split(',')));
  expect([...seen].sort(), 'Kachelzustände im Raster').toEqual(['calc', 'done', 'load', 'wait']);
  expect(tiles[0].split(',').length, 'Raster mit allen Kacheln').toBe(4);
  expect(tiles.at(-1), 'zuletzt alle fertig').toBe('done,done,done,done');
  const notes = await app.ev(() => window.__notes);
  expect(notes.some((s) => /^Kachel \d von 4 wird geladen/.test(s)), `Text „Kachel x von 4 wird geladen“ (${notes.slice(0, 3).join(' | ')})`).toBeTruthy();
  // Bilanz
  const c = await corridorCount(app);
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status'), 'Status').toBe('done');
  expect(await text(app, '[data-dialog="osm-done"] .me-head'), 'Kopf').toBe(`Bestand übernommen${c} Straßen`);
  const sub = await text(app, '[data-dialog="osm-done"] .me-sub');
  const m = /^(\d+) Ampelkreuzungen · (\d+) Kreisverkehre\. Rückgängig mit Strg\+Z\.$/.exec(sub);
  expect(m, `Bilanztext „${sub}“`).toBeTruthy();
  expect(c, 'Straßen übernommen').toBeGreaterThan(20);
  expect(await app.mode(), 'danach Auswählen').toBe('select');
  expect(app.net.overpass.length, 'eine Abfrage je Kachel').toBe(n);
  expect(io.hosts.every((h) => /^overpass/.test(h)), 'nur Overpass-Hosts').toBeTruthy();
  expect(await features(app, 'import-tiles'), 'Raster weg').toEqual([]);
  expect(await features(app, 'import-box'), 'Lasso weg').toEqual([]);
  expect(await app.ev(() => window.__streetlab.importer.busy), 'Import beendet').toBe(false);
  // Dubletten, Nähte, Lage im Lasso
  const { lines, nodes } = await netM(app);
  expect(sameShapes(lines), 'gleiche Verläufe').toBe(0);
  expect(overlaps(lines), 'deckungsgleiche Straßenzüge').toEqual([]);
  expect(seamEnds(nodes, inCircle(C4[0], C4[1], C4[2] - 5)), 'offene Enden an Kachelnähten').toEqual([]);
  const outside = lines.flatMap((l) => l.pts).filter(([x, y]) => Math.hypot(x - C4[0], y - C4[1]) > C4[2] + 2);
  expect(outside.length, 'Punkte außerhalb des Lassos').toBe(0);
  const signals = nodes.filter((x) => x.junction?.control === 'signals').length;
  app.record('bilanz', { c, signals: +m[1], rb: +m[2], netSignals: signals });
  await healthy(app, expect);
  await app.screenshot('ergebnis');
});

// ---------------------------------------------------------------- Kacheln nachgerechnet

const insideRing = (ring, [x, y]) => {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
const segsCross = (a, b, c, d) => {
  const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
};
/** Kacheln, die das Lasso berührt */
function tilesOfRing(ring) {
  const lat = (Math.min(...ring.map((p) => p[1])) + Math.max(...ring.map((p) => p[1]))) / 2;
  const g = gridAt(lat);
  const [w, s, e, n] = [Math.min(...ring.map((p) => p[0])), Math.min(...ring.map((p) => p[1])), Math.max(...ring.map((p) => p[0])), Math.max(...ring.map((p) => p[1]))];
  let count = 0;
  for (let i = Math.floor(w / g.dLon); i * g.dLon <= e; i++)
    for (let j = Math.floor(s / g.dLat); j * g.dLat <= n; j++) {
      const [bw, bs, be, bn] = [i * g.dLon, j * g.dLat, (i + 1) * g.dLon, (j + 1) * g.dLat];
      const corners = [[bw, bs], [be, bs], [be, bn], [bw, bn]];
      const hit =
        ring.some(([x, y]) => x >= bw && x <= be && y >= bs && y <= bn) ||
        corners.some((c) => insideRing(ring, c)) ||
        ring.some((p, k) => corners.some((c, m) => segsCross(ring[(k + ring.length - 1) % ring.length], p, c, corners[(m + 1) % 4])));
      if (hit) count++;
    }
  return count;
}

const waitFor = (app, fn, arg, message, timeout = 30000) => app.page.waitForFunction(fn, arg, { timeout, polling: 50 }).catch((e) => {
  throw new Error(`${message}: ${e.message.split('\n')[0]}`);
});
/** Kachelzustände abwarten, z. B. 'done,done,load,wait' */
const waitTiles = (app, want, timeout = 40000) =>
  waitFor(app, (want) => (window.__streetlab.map.getSource('import-tiles')._data?.features ?? []).map((f) => f.properties.state).join(',') === want, want, `Kacheln ${want}`, timeout);

test('Import: großer Bereich ab 16 Kacheln zeigt Hinweis mit Kachelzahl und Minuten', { timeout: 120000 }, async ({ page, app, expect }) => {
  const io = await setup(page, app, 'gross');
  await app.tool('import');
  await lasso(app, 0, 0, 1000);
  await page.waitForSelector('[data-dialog="osm-import"]');
  const hint = await text(app, '[data-dialog="osm-import"] [data-hint="large"]');
  const m = /^Großer Bereich: (\d+) Kacheln, das Laden dauert etwa (\d+) Minuten\. Fertige Kacheln erscheinen sofort, Abbrechen ist jederzeit möglich\.$/.exec(hint ?? '');
  expect(m, `Hinweis „${hint}“`).toBeTruthy();
  const n = +m[1];
  const ring = (await features(app, 'import-box'))[0].geometry.coordinates[0].slice(0, -1);
  expect(n, 'Kachelzahl wie nachgerechnet').toBe(tilesOfRing(ring));
  expect(n, 'mindestens 16 Kacheln').toBeGreaterThanOrEqual(16);
  expect(+m[2], 'Minuten ≈ 4 s je Kachel').toBe(Math.max(1, Math.round((n * 4) / 60)));
  expect(await text(app, '[data-dialog="osm-import"] .me-head span:last-child'), 'Fläche in km²').toMatch(/^3,1\d km²$/);
  // gleiche Kachelzahl, früh abbrechen
  io.respond = (route) => io.hold(route);
  await page.click('[data-action="osm-run"]');
  await waitFor(app, (n) => document.querySelector('[data-dialog="osm-progress"] .me-head span:last-child')?.textContent === `0 von ${n} Kacheln`, n, 'Fortschritt 0 von n');
  expect((await tileStates(app)).length, 'Raster mit allen Kacheln').toBe(n);
  expect(await visible(app, '[data-dialog="osm-progress"] .progress-fill.waiting'), 'Balken wartet auf den Server').toBe(1);
  await page.click('[data-action="osm-cancel"]');
  await app.settled();
  io.release();
  expect(await visible(app, '[data-dialog^="osm"]'), 'kein Dialog').toBe(0);
  expect(await app.counts(), 'nichts übernommen').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  app.record('kacheln', n);
});

test('Import: Bereich ohne Straßen führt zurück zum Dialog mit Hinweis', async ({ page, app, expect }) => {
  await setup(page, app, 'leer');
  await importCircle(app, 5000, -5000, 150);
  expect(await page.getAttribute('[data-dialog="osm-import"] [data-status="empty"]', 'data-status'), 'Hinweis im Dialog').toBe('empty');
  expect(await text(app, '[data-dialog="osm-import"] [data-status="empty"]')).toBe('In diesem Bereich gibt es keine Straßen.');
  expect(await visible(app, '[data-dialog="osm-done"]'), 'keine Bilanz').toBe(0);
  expect(await app.mode(), 'Modus bleibt import').toBe('import');
  expect((await features(app, 'import-box')).map((f) => f.geometry.type), 'Lasso bleibt sichtbar').toEqual(['Polygon']);
  const ring = (await features(app, 'import-box'))[0].geometry.coordinates[0].slice(0, -1);
  const n = tilesOfRing(ring);
  expect(app.net.overpass.length, 'eine Abfrage je Kachel').toBe(n);
  expect(await app.counts()).toEqual({ corridors: 0, nodes: 0, roads: 0 });
  // erneut übernehmen, kein Rückgängig-Schritt
  await runImport(app);
  expect(await text(app, '[data-dialog="osm-import"] [data-status="empty"]'), 'zweiter Versuch').toBe('In diesem Bereich gibt es keine Straßen.');
  expect(app.net.overpass.length, 'zweiter Versuch aus dem Zwischenspeicher').toBe(n);
  await app.key('Escape');
  await app.undo();
  expect(await app.counts(), 'Strg+Z ohne Wirkung').toEqual({ corridors: 0, nodes: 0, roads: 0 });
});

test('Import: gleiches Lasso zweimal ändert nichts', { timeout: 120000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'zweimal');
  await importCircle(app, ...C1);
  const first = await app.project();
  const c = await corridorCount(app);
  expect(c, 'erster Import').toBeGreaterThan(10);
  await importCircle(app, ...C1);
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status')).toBe('done');
  expect(await text(app, '[data-dialog="osm-done"] .me-head'), 'Kopf').toBe('Bestand übernommen0 Straßen');
  expect(await text(app, '[data-dialog="osm-done"] .me-sub'), 'Hinweis').toBe('Alle Straßen dieses Bereichs waren schon im Projekt.');
  expect((await app.project()).net, 'Netz unverändert').toEqual(first.net);
  expect(app.net.overpass.length, 'zweiter Import ohne Abfrage').toBe(1);
  // ohne Änderung kein eigener Rückgängig-Schritt
  await app.undo();
  expect((await app.counts()).corridors, 'Strg+Z nimmt den ersten Import').toBe(0);
  await app.redo();
  expect((await app.project()).net, 'Strg+Y stellt ihn her').toEqual(first.net);
  await healthy(app, expect);
});

test('Import: überlappende Lassos ohne doppelte Wege und offene Nähte', { timeout: 150000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'überlappend');
  await importCircle(app, 0, 0, 150);
  const a = await netM(app);
  await importCircle(app, 200, 60, 150);
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status')).toBe('done');
  const { lines, nodes } = await netM(app);
  expect(lines.length, 'zweiter Bereich ergänzt').toBeGreaterThan(a.lines.length);
  expect(sameShapes(lines), 'gleiche Verläufe').toBe(0);
  expect(overlaps(lines), 'deckungsgleiche Straßenzüge').toEqual([]);
  const union = (p) => inCircle(0, 0, 145)(p) || inCircle(200, 60, 145)(p);
  expect(seamEnds(nodes, union), 'offene Enden an Kachelnähten').toEqual([]);
  // Rand des ersten Lassos angeschlossen
  const rim = nodes.filter((x) => x.deg === 1 && Math.abs(Math.hypot(...x.pos) - 150) < 3 && inCircle(200, 60, 140)(x.pos));
  expect(rim.map((x) => x.pos.map(Math.round)), 'offene Enden am Rand des ersten Lassos').toEqual([]);
  // Straßen des ersten Imports erhalten
  const near = (p) => lines.some((l) => l.pts.some((q, i) => i > 0 && segDist(p, l.pts[i - 1], q) < 0.5));
  const lost = a.lines.filter((l) => !l.pts.every(near));
  expect(lost.map((l) => l.name), 'Straßen des ersten Imports erhalten').toEqual([]);
  await healthy(app, expect);
  app.record('straßen', lines.length);
});

const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
};
/** Geometrie ohne IDs: sortierte Verläufe auf 1 cm */
const geomKey = (lines) => lines.map((l) => {
  const f = l.pts.map((q) => q.map((v) => v.toFixed(2)).join(',')).join(';');
  const b = l.pts.slice().reverse().map((q) => q.map((v) => v.toFixed(2)).join(',')).join(';');
  return f < b ? f : b;
}).sort();

test('Import: Zwischenspeicher – nach Rückgängig ohne neue Abfrage', async ({ page, app, expect }) => {
  await setup(page, app, 'zwischenspeicher');
  await importCircle(app, ...C1);
  const g1 = geomKey((await netM(app)).lines);
  expect(app.net.overpass.length, 'erste Abfrage').toBe(1);
  const keys = await app.ev(() => new Promise((res) => {
    const r = indexedDB.open('streetlab-osm');
    r.onsuccess = () => {
      const q = r.result.transaction('tiles').objectStore('tiles').getAllKeys();
      q.onsuccess = () => (res(q.result.map(String)), r.result.close());
    };
  }));
  expect(keys.length, `Kachel in IndexedDB streetlab-osm (${keys.join(' ')})`).toBe(1);
  await app.undo();
  expect((await app.counts()).corridors, 'Rückgängig').toBe(0);
  await importCircle(app, ...C1);
  expect(app.net.overpass.length, 'keine neue Abfrage').toBe(1);
  expect(geomKey((await netM(app)).lines), 'gleiche Straßen aus dem Zwischenspeicher').toEqual(g1);
  await healthy(app, expect);
});

test('Import: ein Rückgängig-Schritt je Import, Wiederholen stellt her', { timeout: 120000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'rückgängig');
  await app.draw([[-60, 80], [60, 80]]);
  const own = await app.project();
  await importCircle(app, ...C4);
  const after = await app.project();
  expect(Object.keys(after.net.corridors).length, 'importiert').toBeGreaterThan(Object.keys(own.net.corridors).length + 20);
  await app.undo();
  expect((await app.project()).net, 'Strg+Z: Stand vor dem Import').toEqual(own.net);
  await app.redo();
  expect((await app.project()).net, 'Strg+Y: Import wieder da').toEqual(after.net);
  await app.undo();
  await app.undo();
  expect(await app.counts(), 'zweites Strg+Z: eigene Straße weg').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  await app.redo();
  await app.redo();
  expect((await app.project()).net, 'zweimal Strg+Y').toEqual(after.net);
  await healthy(app, expect);
});

/** zwei Kacheln fertig, dritte hängt */
async function twoOfFour(page, app, io) {
  io.respond = (route, nr) => (nr === 2 ? io.hold(route) : null);
  await app.tool('import');
  await lasso(app, ...C4);
  await page.waitForSelector('[data-dialog="osm-import"]');
  await page.click('[data-action="osm-run"]');
  await waitTiles(app, 'done,done,load,wait');
  await waitFor(app, () => window.__streetlab.importer.job?.committed, null, 'erste Kacheln übernommen');
  await app.settled();
}

test('Import: Abbrechen behält Übernommenes, Fortsetzen ergänzt ohne Dubletten', { timeout: 150000 }, async ({ page, app, expect }) => {
  const io = await setup(page, app, 'abbrechen-fortsetzen');
  await twoOfFour(page, app, io);
  const part = await corridorCount(app);
  expect(part, 'Teile schon während des Imports sichtbar').toBeGreaterThan(0);
  expect(await visible(app, '[data-dialog="osm-progress"]'), 'Fortschritt sichtbar').toBe(1);
  await page.click('[data-action="osm-cancel"]');
  await app.settled();
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status'), 'Status').toBe('cancelled');
  const kept = await corridorCount(app);
  expect(await text(app, '[data-dialog="osm-done"] .me-head'), 'Kopf').toBe(`Import abgebrochen${kept} Straßen`);
  expect(await text(app, '[data-dialog="osm-done"] .me-sub'), 'Text').toBe('2 von 4 Kacheln übernommen. Rückgängig mit Strg+Z.');
  expect(await text(app, '[data-action="osm-retry"]'), 'Knopf').toBe('Fortsetzen');
  expect(kept, 'Übernommenes bleibt').toBe(part);
  expect(await app.mode(), 'Modus').toBe('select');
  expect(await app.ev(() => window.__streetlab.importer.busy), 'angehalten').toBe(false);
  expect(await features(app, 'import-tiles'), 'Raster weg').toEqual([]);
  io.release();
  await app.settled();
  expect(await corridorCount(app), 'nach dem Abbrechen kommt nichts nach').toBe(kept);
  await healthy(app, expect, 'abgebrochen: ');
  // Fortsetzen
  io.respond = null;
  await page.click('[data-action="osm-retry"]');
  await page.waitForSelector('[data-dialog="osm-done"][data-status="done"]', { timeout: 90000 });
  await app.settled();
  expect(app.net.overpass.length, 'Fortsetzen lädt nur fehlende Kacheln').toBe(5);
  const { lines, nodes } = await netM(app);
  expect(lines.length, 'Rest ergänzt').toBeGreaterThan(kept);
  expect(sameShapes(lines), 'gleiche Verläufe').toBe(0);
  expect(overlaps(lines), 'deckungsgleiche Straßenzüge').toEqual([]);
  expect(seamEnds(nodes, inCircle(C4[0], C4[1], C4[2] - 5)), 'offene Enden an Kachelnähten').toEqual([]);
  await healthy(app, expect, 'fortgesetzt: ');
  // gleich wie Import am Stück
  const resumed = geomKey(lines);
  await app.undo();
  await app.undo();
  expect((await app.counts()).corridors, 'zwei Schritte: Fortsetzung und abgebrochener Teil').toBe(0);
  await importCircle(app, ...C4);
  expect(geomKey((await netM(app)).lines), 'fortgesetzt = am Stück').toEqual(resumed);
});

test('Import: Abbrechen vor der ersten Kachel schließt ohne Änderung', async ({ page, app, expect }) => {
  const io = await setup(page, app, 'abbrechen-früh');
  await app.draw([[-60, 80], [60, 80]]);
  const before = await app.project();
  io.respond = (route) => io.hold(route);
  await app.tool('import');
  await lasso(app, ...C4);
  await page.click('[data-action="osm-run"]');
  await waitTiles(app, 'load,wait,wait,wait');
  await page.click('[data-action="osm-cancel"]');
  await app.settled();
  io.release();
  await app.settled();
  expect(await visible(app, '[data-dialog^="osm"]'), 'Dialog zu').toBe(0);
  expect(await app.mode()).toBe('select');
  expect((await app.project()).net, 'Netz unverändert').toEqual(before.net);
  expect(await features(app, 'import-tiles'), 'Raster weg').toEqual([]);
  await app.undo();
  expect((await app.counts()).corridors, 'kein Rückgängig-Schritt für den Import').toBe(0);
});

for (const [key, label] of [['v', 'V'], ['Escape', 'Esc']])
  test(`Import: Werkzeugwechsel mit ${label} hält an, Fertiges bleibt, Bilanz abgebrochen`, { timeout: 120000 }, async ({ page, app, expect }) => {
    const io = await setup(page, app, `wechsel-${key}`);
    await twoOfFour(page, app, io);
    const part = await corridorCount(app);
    await page.keyboard.press(key);
    await app.settled();
    expect(await app.mode(), 'Modus').toBe('select');
    expect(await app.ev(() => window.__streetlab.importer.busy), 'Import angehalten').toBe(false);
    expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status'), 'Bilanz').toBe('cancelled');
    expect(await text(app, '[data-dialog="osm-done"] .me-sub')).toBe('2 von 4 Kacheln übernommen. Rückgängig mit Strg+Z.');
    expect(await corridorCount(app), 'Fertiges übernommen').toBe(part);
    expect(await features(app, 'import-tiles'), 'Raster weg').toEqual([]);
    expect(await features(app, 'import-box'), 'Lasso weg').toEqual([]);
    io.release();
    await app.settled();
    expect(await corridorCount(app), 'nichts kommt nach').toBe(part);
    await healthy(app, expect);
  });

test('Import: Werkzeugwechsel vor der ersten Kachel schließt den Fortschritt', async ({ page, app, expect }) => {
  const io = await setup(page, app, 'wechsel-früh');
  io.respond = (route) => io.hold(route);
  await app.tool('import');
  await lasso(app, ...C4);
  await page.click('[data-action="osm-run"]');
  await waitTiles(app, 'load,wait,wait,wait');
  await page.keyboard.press('v');
  await app.settled();
  io.release();
  expect(await app.mode()).toBe('select');
  expect(await app.ev(() => window.__streetlab.importer.busy), 'Import angehalten').toBe(false);
  expect(await app.counts(), 'nichts übernommen').toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await visible(app, '[data-dialog="osm-progress"]'), 'Fortschritt geschlossen').toBe(0);
});

// ---------------------------------------------------------------- Server-Fehler

const notes = (app) => app.ev(() => window.__notes);

test('Import: Kachel mit HTTP 504 – Spiegel, sechs Versuche, Teilbilanz, Erneut versuchen', { timeout: 150000 }, async ({ page, app, expect }) => {
  const io = await setup(page, app, '504');
  app.allowConsole(/Failed to load resource|^Kachel -?\d+,-?\d+/);
  await app.ev(() => (window.__streetlab.fastOverpass = true));
  let bad = null;
  const badHosts = [];
  io.respond = (route) => {
    const box = JSON.stringify(boxOfQuery(route.request().postData()));
    bad ??= box;
    if (box !== bad) return null;
    badHosts.push(new URL(route.request().url()).host);
    return route.fulfill({ status: 504, contentType: 'text/plain', body: 'Gateway Timeout' });
  };
  await importCircle(app, ...C4, { timeout: 90000 });
  const ns = await notes(app);
  expect(ns.some((s) => s.includes('overpass-api.de antwortet nicht (HTTP 504), versuche overpass.private.coffee')), `Hinweis 504 (${ns.slice(0, 4).join(' | ')})`).toBeTruthy();
  expect(badHosts, 'sechs Versuche reihum über die Spiegel').toEqual(['overpass-api.de', 'overpass.private.coffee', 'overpass.kumi.systems', 'overpass-api.de', 'overpass.private.coffee', 'overpass.kumi.systems']);
  expect(app.net.overpass.length, 'übrige Kacheln je eine Abfrage').toBe(6 + 3);
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status'), 'Status').toBe('partial');
  expect(await text(app, '[data-dialog="osm-done"] [data-status="error"]')).toBe('1 Kachel konnte nicht geladen werden (Server überlastet oder nicht erreichbar).');
  expect(await text(app, '[data-action="osm-retry"]'), 'Knopf').toBe('Erneut versuchen');
  expect(app.errors.length, 'nur erwartete Konsolenfehler').toBe(0);
  const partial = await corridorCount(app);
  expect(partial, 'drei Kacheln übernommen').toBeGreaterThan(0);
  let { lines, nodes } = await netM(app);
  expect(overlaps(lines), 'Teilergebnis ohne Dubletten').toEqual([]);
  await healthy(app, expect, 'Teilbilanz: ');
  // Erneut versuchen: Server wieder da
  io.respond = null;
  await page.click('[data-action="osm-retry"]');
  await page.waitForSelector('[data-dialog="osm-done"][data-status="done"]', { timeout: 90000 });
  await app.settled();
  expect(app.net.overpass.length, 'nur die fehlende Kachel neu geladen').toBe(10);
  ({ lines, nodes } = await netM(app));
  expect(lines.length, 'vollständig').toBeGreaterThan(partial);
  expect(overlaps(lines), 'deckungsgleiche Straßenzüge').toEqual([]);
  expect(seamEnds(nodes, inCircle(C4[0], C4[1], C4[2] - 5)), 'offene Enden an Kachelnähten').toEqual([]);
  await healthy(app, expect, 'nach Erneut versuchen: ');
  const full = geomKey(lines);
  await app.undo();
  await app.undo();
  await importCircle(app, ...C4);
  expect(geomKey((await netM(app)).lines), 'gleich wie Import am Stück').toEqual(full);
});

test('Import: HTTP 429 mit Retry-After zeigt Wartezeit, danach vollständig', async ({ page, app, expect }) => {
  const io = await setup(page, app, '429');
  app.allowConsole(/Failed to load resource/);
  await app.ev(() => (window.__streetlab.fastOverpass = true));
  // Retry-After per CORS lesbar
  io.respond = (route, nr) => (nr === 0 ? route.fulfill({ status: 429, headers: { 'Retry-After': '7', 'Access-Control-Expose-Headers': 'Retry-After' }, body: 'rate limited' }) : null);
  await importCircle(app, ...C1);
  let ns = await notes(app);
  expect(ns.some((s) => s.includes('Server ausgelastet, neuer Versuch in 7 s')), `Hinweis mit Retry-After (${ns.join(' | ')})`).toBeTruthy();
  expect(io.hosts, 'gleicher Server erneut').toEqual(['overpass-api.de', 'overpass-api.de']);
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status')).toBe('done');
  const c = await corridorCount(app);
  expect(c, 'übernommen').toBeGreaterThan(10);
  await healthy(app, expect);
  // ohne lesbares Retry-After: Vorgabe 5 s
  await app.undo();
  await app.ev(() => ((window.__notes = []), indexedDB.deleteDatabase('streetlab-osm')));
  io.respond = (route, nr) => (nr === 2 ? route.fulfill({ status: 429, headers: { 'Retry-After': '7' }, body: 'rate limited' }) : null);
  await importCircle(app, ...C1);
  ns = await notes(app);
  expect(ns.some((s) => s.includes('Server ausgelastet, neuer Versuch in 5 s')), `Hinweis ohne Retry-After (${ns.join(' | ')})`).toBeTruthy();
  expect(await corridorCount(app), 'wieder vollständig').toBe(c);
});

test('Import: 200 mit „runtime error“ und ungültiges JSON gelten als Fehler, Spiegel übernimmt', async ({ page, app, expect }) => {
  const io = await setup(page, app, 'remark');
  app.allowConsole(/Failed to load resource/);
  await app.ev(() => (window.__streetlab.fastOverpass = true));
  io.respond = (route, nr) => {
    if (nr === 0) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"version":0.6,"elements":[],"remark":"runtime error: Query timed out in \\"query\\" at line 1 after 26 seconds."}' });
    if (nr === 1) return route.fulfill({ status: 200, contentType: 'application/json', body: '<html><body>Fehler</body></html>' });
    return null;
  };
  await importCircle(app, ...C1);
  const ns = await notes(app);
  expect(ns.some((s) => s.includes('overpass-api.de nicht erreichbar, versuche overpass.private.coffee')), `Hinweis nach runtime error (${ns.join(' | ')})`).toBeTruthy();
  expect(ns.some((s) => s.includes('overpass.private.coffee nicht erreichbar, versuche overpass.kumi.systems')), 'Hinweis nach ungültigem JSON').toBeTruthy();
  expect(io.hosts, 'reihum').toEqual(['overpass-api.de', 'overpass.private.coffee', 'overpass.kumi.systems']);
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status')).toBe('done');
  const c = await corridorCount(app);
  expect(c, 'übernommen').toBeGreaterThan(10);
  // Fehlerantworten nicht zwischengespeichert
  await app.undo();
  await importCircle(app, ...C1);
  expect(io.hosts.length, 'aus dem Zwischenspeicher').toBe(3);
  expect(await corridorCount(app)).toBe(c);
  await healthy(app, expect);
});

test('Import: Maus während des Imports beginnt kein neues Lasso', { timeout: 120000 }, async ({ page, app, expect }) => {
  const io = await setup(page, app, 'maus-während');
  io.respond = (route, nr) => (nr === 0 ? io.hold(route) : null);
  await app.tool('import');
  await lasso(app, ...C4);
  const ring = await features(app, 'import-box');
  await page.click('[data-action="osm-run"]');
  await waitTiles(app, 'load,wait,wait,wait');
  await lasso(app, C4[0] - 60, C4[1] + 40, 60, { frame: false });
  expect(await features(app, 'import-box'), 'Lasso unverändert').toEqual(ring);
  expect(await visible(app, '[data-dialog="osm-import"]'), 'kein neuer Dialog').toBe(0);
  expect(await visible(app, '[data-dialog="osm-progress"]'), 'Fortschritt bleibt').toBe(1);
  expect(await app.ev(() => window.__streetlab.importer.busy), 'Import läuft').toBe(true);
  io.release();
  await page.waitForSelector('[data-dialog="osm-done"][data-status="done"]', { timeout: 90000 });
  await app.settled();
  expect(app.net.overpass.length, 'eine Abfrage je Kachel').toBe(4);
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Inhalt der Fixtures

/** Inhalt des Netzes zählen */
function content(net) {
  const strips = Object.values(net.corridors).flatMap((c) => c.cross.flatMap((x) => x.profile));
  const lanesSameDir = Object.values(net.corridors).some((c) => c.cross.some((x) => [1, -1].some((d) => x.profile.filter((s) => s.type === 'drive' && s.dir === d).length >= 2)));
  const js = Object.values(net.nodes).map((n) => n.junction).filter(Boolean);
  return {
    fahrstreifen: lanesSameDir,
    abbiegepfeile: strips.some((s) => s.type === 'drive' && s.turn),
    parken: strips.some((s) => s.type === 'parking'),
    radwege: strips.some((s) => s.type === 'bike'),
    gehwege: strips.some((s) => s.type === 'sidewalk'),
    bäume: strips.some((s) => s.planting === 'trees'),
    ampeln: js.some((j) => j.control === 'signals'),
    kreisverkehre: js.some((j) => j.kind === 'roundabout' || j.kind === 'mini'),
    vorfahrt: js.some((j) => j.control === 'priority' && Object.values(j.roles ?? {}).includes('main') && Object.values(j.roles ?? {}).some((r) => r === 'yield' || r === 'stop')),
  };
}

/** Gegenprobe in den Rohdaten */
function rawHas(file, cx, cy, r) {
  const els = JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', file), 'utf8')).elements;
  const nodes = new Map(els.filter((e) => e.type === 'node').map((n) => [n.id, n]));
  const m = (n) => [(n.lon - O[0]) * 111320 * KX, (n.lat - O[1]) * 111320];
  const inside = (n) => n && Math.hypot(m(n)[0] - cx, m(n)[1] - cy) < r - 20;
  const ways = els.filter((e) => e.type === 'way' && e.nodes.some((id) => inside(nodes.get(id))));
  return {
    kreisverkehre: ways.some((w) => /^(roundabout|circular)$/.test(w.tags?.junction ?? '')) || els.some((n) => n.type === 'node' && n.tags?.highway === 'mini_roundabout' && inside(n)),
    ampeln: els.some((n) => n.type === 'node' && n.tags?.highway === 'traffic_signals' && inside(n)),
    radwege: ways.some((w) => Object.entries(w.tags ?? {}).some(([k, v]) => /^cycleway/.test(k) && /^(lane|track|opposite_lane|opposite_track|shared_lane)$/.test(v))),
  };
}

const ALL = { fahrstreifen: true, abbiegepfeile: true, parken: true, radwege: true, gehwege: true, bäume: true, ampeln: true, kreisverkehre: true, vorfahrt: true };
/** Gebiet, Fixture, Kreis, Erwartung */
const AREAS = [
  // kein Kreisverkehr in den Daten
  ['Stuttgart', 'osm-stuttgart.json', 50, -70, 480, { ...ALL, kreisverkehre: false }],
  // keine Ampeln, nur cycleway=no
  ['Echterdingen', 'osm-echterdingen.json', -11500, -14900, 560, { ...ALL, ampeln: false, radwege: false }],
  // Rosensteintunnel, kein Kreisverkehr
  ['Wilhelma', 'osm-wilhelma.json', 2535, 2776, 520, { ...ALL, kreisverkehre: false }],
];

for (const [label, file, cx, cy, r, want] of AREAS)
  test(`Import: Fixture ${label} – Fahrstreifen, Pfeile, Parken, Rad, Gehweg, Bäume, Ampeln, Kreisel, Vorfahrt; Simulation startet`, { timeout: 240000 }, async ({ page, app, expect }) => {
    await setup(page, app, `inhalt-${label}`, { pace: false });
    await app.ev(() => (window.__streetlab.fastOverpass = true));
    await importCircle(app, cx, cy, r, { timeout: 200000 });
    expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status'), 'Status').toBe('done');
    const net = (await app.project()).net;
    const got = content(net);
    const raw = rawHas(file, cx, cy, r);
    expect({ kreisverkehre: want.kreisverkehre, ampeln: want.ampeln, radwege: want.radwege }, `Erwartung passt zu den Rohdaten ${label}`).toEqual(raw);
    expect(got, `Inhalt ${label}`).toEqual(want);
    const sub = await text(app, '[data-dialog="osm-done"] .me-sub');
    const [, sig, rb] = /^(\d+) Ampelkreuzungen · (\d+) Kreisverkehre/.exec(sub) ?? [];
    expect(+sig > 0, `Bilanz Ampeln „${sub}“`).toBe(raw.ampeln);
    expect(+rb > 0, `Bilanz Kreisverkehre „${sub}“`).toBe(raw.kreisverkehre);
    const { lines } = await netM(app);
    expect(sameShapes(lines), 'gleiche Verläufe').toBe(0);
    expect(overlaps(lines), 'deckungsgleiche Straßenzüge').toEqual([]);
    // Simulation auf dem Import
    await page.keyboard.press(' ');
    await waitFor(app, () => (window.__streetlab.sim.stats?.time ?? 0) > 5 && window.__streetlab.sim.net?.edges.length > 0, null, 'Simulation läuft', 60000);
    expect(await app.ev(() => window.__streetlab.sim.error ?? null), 'Simulation ohne Fehler').toBe(null);
    await page.keyboard.press(' ');
    await app.ev(() => window.__streetlab.sim.stop());
    await healthy(app, expect);
    // ohne Taktung: Endstand leeren
    await app.undo();
    expect(await app.counts(), 'Rückgängig leert').toEqual({ corridors: 0, nodes: 0, roads: 0 });
    app.record('inhalt', got);
  });

// ---------------------------------------------------------------- Umfeld

test('Import neben eigenen Straßen lässt deren IDs und Geometrie unverändert', { timeout: 120000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'eigene');
  // außerhalb des Lassos, im Abfragebereich
  await jump(app, 130, 40, 16);
  await app.draw([[-130, 280], [-60, 330], [40, 330]]);
  await app.draw([[420, -20], [420, -170]]);
  const before = await app.project();
  const own = Object.keys(before.net.corridors);
  expect(own.length, 'zwei eigene Straßen').toBe(2);
  await importCircle(app, ...C4);
  const after = await app.project();
  for (const id of own) {
    const [b, a] = [before.net.corridors[id], after.net.corridors[id]];
    expect(a, `Straßenzug ${id} vorhanden`).toBeTruthy();
    expect(a, `Straßenzug ${id} unverändert`).toEqual(b);
    for (const k of [b.a, b.b]) expect(after.net.nodes[k]?.pos, `Knoten ${k} unverändert`).toEqual(before.net.nodes[k].pos);
  }
  const { nodes } = await netM(app);
  const ownNodes = new Set(own.flatMap((id) => [before.net.corridors[id].a, before.net.corridors[id].b]));
  expect(nodes.filter((x) => ownNodes.has(x.id)).map((x) => x.deg), 'nichts an eigene Enden angehängt').toEqual([1, 1, 1, 1]);
  expect(Object.keys(after.net.corridors).length, 'Import dazu').toBeGreaterThan(20);
  await healthy(app, expect);
});

test('Import: keine echten Abrufe; Rechner-Ausfall meldet „Umrechnung fehlgeschlagen“', { timeout: 120000 }, async ({ page, app, expect }) => {
  const io = await setup(page, app, 'rechner-fehler');
  const requests = [];
  page.on('request', (r) => requests.push(new URL(r.url()).host));
  await importCircle(app, ...C1);
  expect(app.net.unexpected, 'keine fremden Abrufe').toEqual([]);
  expect([...new Set(requests.filter((h) => !/^localhost/.test(h)))], 'nur Overpass außer Haus').toEqual(['overpass-api.de']);
  await app.undo();
  // Rechner lädt nicht
  app.allowConsole(/Hintergrund-Rechner|kaputt|Umrechnung/);
  io.workerBody = "throw new Error('kaputt');\n";
  await app.ev(() => indexedDB.deleteDatabase('streetlab-osm'));
  // Antwort erst nach dem Rechnerfehler
  io.respond = (route) => waitFor(app, () => window.__workerError, null, 'Rechnerfehler', 15000).then(() => answer(route));
  await app.tool('import');
  await lasso(app, ...C1);
  await page.click('[data-action="osm-run"]');
  // Import endet, Hinweis bleibt sichtbar
  await waitFor(app, () => !window.__streetlab.importer.busy, null, 'Import beendet', 15000).catch(() => null);
  const shown = await app.ev(() => /Umrechnung fehlgeschlagen/.test(document.querySelector('[data-dialog^="osm"]')?.textContent ?? ''));
  const empty = await text(app, '[data-dialog="osm-import"] [data-status="empty"]');
  const state = { hinweis: shown, beendet: !(await app.ev(() => window.__streetlab.importer.busy)), meldung: empty };
  expect(state, 'Rechner-Ausfall: Import endet mit Hinweis, nicht „keine Straßen“').toEqual({ hinweis: true, beendet: true, meldung: null });
  expect(await app.counts(), 'nichts übernommen').toEqual({ corridors: 0, nodes: 0, roads: 0 });
});

test('Import: Umrechnungsfehler einer Kachel zählt als fehlgeschlagen, Erneut versuchen lädt neu', { timeout: 120000 }, async ({ page, app, expect }) => {
  const io = await setup(page, app, 'umrechnung-kachel');
  app.allowConsole(/Umrechnung fehlgeschlagen/);
  // gültiges JSON ohne Elemente
  io.respond = (route, nr) => (nr === 0 ? route.fulfill({ status: 200, contentType: 'application/json', body: '{"elements":null}' }) : null);
  await importCircle(app, ...C4, { timeout: 90000 });
  expect(await page.getAttribute('[data-dialog="osm-done"]', 'data-status'), 'Status').toBe('partial');
  expect(await text(app, '[data-dialog="osm-done"] [data-status="error"]')).toBe('1 Kachel konnte nicht geladen werden (Server überlastet oder nicht erreichbar).');
  io.respond = null;
  await page.click('[data-action="osm-retry"]');
  await page.waitForSelector('[data-dialog="osm-done"]:not([data-status="partial"]), [data-dialog="osm-done"][data-status="partial"]', { timeout: 90000 });
  await waitFor(app, () => !window.__streetlab.importer.busy, null, 'Import beendet', 90000);
  await app.settled();
  const got = { status: await page.getAttribute('[data-dialog="osm-done"]', 'data-status'), abfragen: app.net.overpass.length };
  expect(got, 'Erneut versuchen lädt die fehlerhafte Kachel neu und wird vollständig').toEqual({ status: 'done', abfragen: 5 });
});

test('Import: Neuladen behält alles', { timeout: 120000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'neuladen');
  await importCircle(app, ...C4);
  const before = await app.project();
  await app.reload();
  expect(await app.project(), 'Stand nach Neuladen').toEqual(before);
  expect(await app.saveState()).toBe('saved');
  await healthy(app, expect, 'nach Neuladen: ');
});

test('Import bei laufender Simulation: Simulation übernimmt das neue Netz', { timeout: 120000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'simulation');
  await jump(app, 130, 40, 16);
  await app.draw([[-130, 280], [-60, 330], [40, 330]]);
  await page.keyboard.press(' ');
  await waitFor(app, () => window.__streetlab.sim.running && window.__streetlab.sim.net?.edges.length > 0, null, 'Simulation läuft', 30000);
  const e0 = await app.ev(() => window.__streetlab.sim.net.edges.length);
  await importCircle(app, ...C1);
  await waitFor(app, (e0) => window.__streetlab.sim.net.edges.length > e0 * 5, e0, 'Simulation mit neuem Netz', 30000);
  expect(await app.ev(() => window.__streetlab.sim.running), 'läuft weiter').toBe(true);
  expect(await app.ev(() => window.__streetlab.sim.error ?? null), 'ohne Fehler').toBe(null);
  await page.keyboard.press(' ');
  await app.ev(() => window.__streetlab.sim.stop());
  await healthy(app, expect);
});
