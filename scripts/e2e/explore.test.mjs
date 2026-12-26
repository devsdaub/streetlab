// Erkundung wie ein Nutzer: gefundene Fehler als Regressionstests (jeder Test zeigt einen Fehler).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, O, hashSeed, test, xy } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';

// ---------------------------------------------------------------- Hilfen

const KX = Math.cos((O[1] * Math.PI) / 180);
/** Länge/Breite → Meter um den Ursprung */
const m = ([lng, lat]) => [(lng - O[0]) * 111320 * KX, (lat - O[1]) * 111320];

/** Punkt im Ring (Meter) */
const inside = ([x, y], ring) => {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
const bboxOf = (r) => [Math.min(...r.map((q) => q[0])), Math.min(...r.map((q) => q[1])), Math.max(...r.map((q) => q[0])), Math.max(...r.map((q) => q[1]))];

/** Karte setzen; app.jump liefert die Karte zurück und scheitert nach einem Import */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => {
    window.__streetlab.map.jumpTo({ center: c, zoom: z });
  }, [app.ll(x, y), zoom]);
  await app.settled();
}

let fixIdx = null;
const fixtures = () => {
  if (fixIdx) return fixIdx;
  const elements = [];
  for (const f of ['osm-stuttgart.json', 'osm-echterdingen.json', 'osm-wilhelma.json'])
    elements.push(...JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8')).elements);
  return (fixIdx = indexData({ elements }));
};

/** fester Zufall auch im Umrechner (IDs der übernommenen Straßen) */
async function seedWorker(page, name) {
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
  // Overpass aus den Fixtures (wie lib, hier ausdrücklich)
  await page.route(/overpass/, (route) => {
    const box = boxOfQuery(route.request().postData());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(box ? overpass(fixtures(), box) : { elements: [] }) });
  });
}

/** Stuttgart-Mitte übernehmen: Kreis um (0, 0) mit 250 m, wie ein Nutzer mit dem Lasso */
async function importStuttgart(app, name) {
  await seedWorker(app.page, name);
  await app.tool('import');
  await jump(app, 0, 0, +(17.6 - Math.log2(250 / (250 * 0.26))).toFixed(2));
  const pts = [];
  for (let k = 0; k <= 48; k++) {
    const a = (k / 48) * 2 * Math.PI;
    pts.push(await app.px(250 * Math.cos(a), 250 * Math.sin(a)));
  }
  const { page } = app;
  await page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
  await page.mouse.down();
  for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 2 });
  await page.mouse.up();
  await page.waitForSelector('[data-dialog="osm-import"]', { timeout: 5000 });
  await page.click('[data-action="osm-run"]');
  await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 90000 });
  await app.settled();
  await page.keyboard.press('Escape');
  await app.settled();
}

/** Knoten mit Armzahl, Meter */
async function junctionNodes(app) {
  const net = await app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
  const arms = {};
  for (const c of Object.values(net.corridors)) for (const k of [c.a, c.b]) arms[k] = (arms[k] ?? 0) + 1;
  return Object.values(net.nodes).map((n) => ({ id: n.id, p: xy(n.pos), arms: arms[n.id] ?? 0, junction: n.junction }));
}

/** Kreisverkehre: Abtastpunkte der Kreisfahrbahn ohne Fläche darunter */
async function ringGaps(app) {
  const { built } = await app.checkRender();
  const view = await app.view();
  const surf = built.surfaces.features.filter((f) => (f.properties.lv ?? 0) === 0).map((f) => f.geometry.coordinates[0].map(m));
  const out = [];
  const seen = new Set();
  for (const [key, info] of built.junctions ?? []) {
    const st = view.junctions?.[key];
    if (st?.kind !== 'roundabout' || seen.has(info.key)) continue;
    seen.add(info.key);
    const c = m(info.center);
    const R = st.rbRadius, w = st.rbLane;
    const miss = [];
    for (const r of [R - w + 0.8, R - w / 2, R - 0.8])
      for (let k = 0; k < 90; k++) {
        const a = (k / 90) * 2 * Math.PI;
        const p = [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];
        if (!surf.some((s) => inside(p, s))) miss.push(p.map((v) => +v.toFixed(1)));
      }
    out.push({ key: info.key, center: c.map((v) => +v.toFixed(1)), R, miss });
  }
  return out;
}

/** Straßenstreifen, die vollständig unter der Asphaltfläche einer Kreuzung liegen */
async function coveredStrips(app, types) {
  const { built } = await app.checkRender();
  const polys = built.surfaces.features.map((f) => ({ p: f.properties, ring: f.geometry.coordinates[0].map(m) }));
  const asphalt = polys.filter((x) => x.p.node && x.p.kind === 'asphalt').map((x) => ({ ...x, bb: bboxOf(x.ring) }));
  const out = [];
  for (const s of polys) {
    if (!s.p.roadId || s.p.transition || !types.includes(s.p.type)) continue;
    const b = bboxOf(s.ring);
    const cand = asphalt.filter((n) => (n.p.lv ?? 0) === (s.p.lv ?? 0) && n.bb[0] <= b[2] && n.bb[2] >= b[0] && n.bb[1] <= b[3] && n.bb[3] >= b[1]);
    if (!cand.length) continue;
    let tot = 0, cov = 0;
    const st = Math.max(0.15, Math.max(b[2] - b[0], b[3] - b[1]) / 40);
    for (let x = b[0]; x <= b[2]; x += st)
      for (let y = b[1]; y <= b[3]; y += st) {
        if (!inside([x, y], s.ring)) continue;
        tot++;
        if (cand.some((n) => inside([x, y], n.ring))) cov++;
      }
    if (tot >= 10 && cov === tot) out.push({ type: s.p.type, roadId: s.p.roadId, color: s.p.color, ring: s.ring });
  }
  return out;
}

/** Bildpunkte (Seitenpixel) aus einem Screenshot lesen */
async function pixels(page, pts) {
  const buf = await page.screenshot();
  return page.evaluate(
    async ([b64, pts]) => {
      const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
      const c = new OffscreenCanvas(img.width, img.height);
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, img.width, img.height).data;
      return pts.map((q) => {
        const x = Math.round(q.x), y = Math.round(q.y);
        if (x < 0 || y < 0 || x >= img.width || y >= img.height) return null;
        const i = (y * img.width + x) * 4;
        return [d[i], d[i + 1], d[i + 2]];
      });
    },
    [buf.toString('base64'), pts],
  );
}

// ---------------------------------------------------------------- Kreisverkehr auf Bestand

test('Erkundung: Kreisverkehr auf übernommener Doppelkreuzung (Büchsen-/Breitscheidstraße) ohne Lücken in der Kreisfahrbahn', { timeout: 150000 }, async ({ app, expect }) => {
  await importStuttgart(app, 'kreisel-bestand');
  const js = await junctionNodes(app);
  const node = js.find((n) => n.arms >= 3 && Math.hypot(n.p[0] + 25, n.p[1] - 51) < 2);
  expect(!!node, 'Kreuzung bei (−25, 51) übernommen').toBe(true);
  // Kreisverkehr wie ein Nutzer aufziehen (Zoom 17: Mitte des Bereichs liegt im Fangradius)
  await jump(app, 0, 0, 17);
  await app.tool('roundabout');
  await app.drag(node.p, [node.p[0] + 15, node.p[1]]);
  await app.key('Escape');
  const rings = await ringGaps(app);
  expect(rings.length, 'ein Kreisverkehr entstanden').toBe(1);
  app.record('kreisel', { center: rings[0].center, R: rings[0].R });
  expect(rings[0].miss.slice(0, 6), `Kreisfahrbahn (R ${rings[0].R} m um ${rings[0].center}) vollständig befestigt – Lücken an`).toEqual([]);
});

// ---------------------------------------------------------------- Verdeckte Streifen schimmern durch

/** Vorlage in der Galerie wählen (Reiter „Alle“) */
async function choosePreset(app, i) {
  await app.page.click('[data-action="draw-preset"]');
  await app.page.click('.picker-tabs button:first-child');
  await app.page.click(`[data-preset="${i}"]`);
  await app.settled();
}

/** Umrisse ganz verdeckter Busstreifen in Kreuzungsflächen: Meldungen je Streifen */
async function ghostOutlines(app, page) {
  const covered = await coveredStrips(app, ['bus']);
  const report = [];
  for (const s of covered) {
    const c = [s.ring.reduce((a, q) => a + q[0], 0) / s.ring.length, s.ring.reduce((a, q) => a + q[1], 0) / s.ring.length];
    await jump(app, c[0], c[1], 20);
    const probe = [];
    for (let i = 1; i < s.ring.length; i++)
      for (let t = 0.1; t < 0.95; t += 0.1) probe.push([s.ring[i - 1][0] + t * (s.ring[i][0] - s.ring[i - 1][0]), s.ring[i - 1][1] + t * (s.ring[i][1] - s.ring[i - 1][1])]);
    const px = [];
    for (const p of probe) px.push(await app.px(...p));
    const cols = (await pixels(page, px)).filter(Boolean);
    // Farbe des verdeckten Streifens auf der Kreuzungsfläche: sein Umriss scheint durch
    const own = [1, 3, 5].map((k) => parseInt(s.color.slice(k, k + 2), 16));
    const ghost = cols.filter(([r, g, b]) => Math.hypot(r - own[0], g - own[1], b - own[2]) < 40);
    if (ghost.length) report.push(`${s.type}: ${ghost.length}/${cols.length} Randpunkte farbig, z. B. rgb(${ghost[0].join(',')})`);
  }
  return { covered: covered.length, report };
}

test('Erkundung: Richtungsfahrbahnen mit Umweltspur-Querstraße – Kreuzungsfläche ohne rote Umrisse des Verbindungsstücks', async ({ app, page, expect }) => {
  await jump(app, 0, 0, 17.6);
  // zwei Einbahnstraßen (Richtungsfahrbahnen) 18 m auseinander, Querstraße mit Busstreifen
  await app.tool('draw');
  await choosePreset(app, 10);
  await app.draw([[-90, 9], [90, 9]]);
  await app.tool('draw');
  await choosePreset(app, 10);
  await app.draw([[90, -9], [-90, -9]]);
  await app.tool('draw');
  await choosePreset(app, 4);
  await app.draw([[0, -50], [0, 60]]);
  await app.key('Escape');
  expect((await app.counts()).corridors, 'Kreuzungsbereich mit Verbindungsstück').toBe(7);
  const { covered, report } = await ghostOutlines(app, page);
  expect(covered, 'Busstreifen des Verbindungsstücks liegen unter der Kreuzungsfläche (Voraussetzung)').toBeGreaterThan(0);
  await jump(app, 0, 0, 19.3);
  await app.screenshot('richtungsfahrbahnen');
  expect(report, 'Kreuzungsfläche einfarbig über verdeckten Streifen').toEqual([]);
});

test('Erkundung: übernommene Kreuzung Büchsen-/Holzgartenstraße zeigt keine roten Umrisse verdeckter Busstreifen', { timeout: 150000 }, async ({ app, page, expect }) => {
  await importStuttgart(app, 'verdeckte-streifen');
  const { covered, report } = await ghostOutlines(app, page);
  // seit den engeren Kreuzungsbereichen liegt hier kein Busstreifen mehr ganz unter einer Fläche
  app.record('verdeckt', { covered });
  await app.screenshot('verdeckte-streifen');
  expect(report, 'Kreuzungsfläche einfarbig über verdeckten Streifen').toEqual([]);
});

// ---------------------------------------------------------------- Kreisverkehr-Werkzeug trifft Bereich nicht

test('Erkundung: Kreisverkehr-Werkzeug greift auf einem Knoten eines Kreuzungsbereichs auch bei Zoom 18,5', { timeout: 150000 }, async ({ app, expect }) => {
  await importStuttgart(app, 'kreisel-knoten');
  const js = await junctionNodes(app);
  const node = js.find((n) => n.arms >= 3 && Math.hypot(n.p[0] + 25, n.p[1] - 51) < 2);
  expect(!!node, 'Kreuzung bei (−25, 51) übernommen').toBe(true);
  // näher herangezoomt drückt der Nutzer auf die sichtbare Kreuzung (den Knoten)
  await jump(app, node.p[0], node.p[1] + 10, 18.5);
  await app.tool('roundabout');
  await app.drag(node.p, [node.p[0] + 15, node.p[1]]);
  await app.key('Escape');
  const kinds = Object.values((await app.view()).junctions ?? {}).filter((j) => j.kind === 'roundabout').length;
  expect(kinds, 'Knoten des Bereichs zum Kreisverkehr geworden').toBeGreaterThan(0);
});

// ---------------------------------------------------------------- Palette und Seitenleiste uneins

test('Erkundung: Zeitraffer-Befehle der Palette passen zu den Stufen der Seitenleiste', async ({ app, page, expect }) => {
  const panel = await page.$$eval('#panel [data-action=sim-speed] button', (bs) => bs.map((b) => +b.dataset.value));
  await page.keyboard.press('Control+k');
  await page.fill('#pal-input, .pal-head input', 'Zeitraffer');
  await app.settled();
  const pal = await page.$$eval('#pal-list [data-command^="sim-speed-"]', (els) => els.map((e) => +e.dataset.command.slice(10)));
  await page.keyboard.press('Escape');
  expect(panel.length, 'Stufen in der Seitenleiste').toBeGreaterThan(0);
  // nach „Zeitraffer 4×“ zeigt die Seitenleiste keine gewählte Stufe
  expect(pal.filter((v) => !panel.includes(v)), `Palette ${pal.join('/')}× ohne Gegenstück in der Seitenleiste ${panel.join('/')}×`).toEqual([]);
  expect(panel.filter((v) => !pal.includes(v)), 'Stufen der Seitenleiste fehlen in der Palette').toEqual([]);
});

// ---------------------------------------------------------------- Simulation verklemmt im Bestand

test('Erkundung: Simulation im übernommenen Stuttgart-Netz kommt nach einer Stunde nicht zum Stillstand', { timeout: 180000 }, async ({ app, page, expect }) => {
  await importStuttgart(app, 'sim-stillstand');
  await page.click('[data-action="sim-toggle"]');
  await expect.poll(() => app.ev(() => !!window.__streetlab.sim.stats), { message: 'Simulation läuft', timeout: 15000 });
  await page.click('[data-action="sim-ff60"]');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null && (window.__streetlab.sim.stats?.time ?? 0) >= 3600), { message: '+1 h vorgespult', timeout: 120000, interval: 250 });
  await app.ev(() => window.__streetlab.sim.pause());
  const s = await app.ev(() => window.__streetlab.sim.stats);
  const kmh = +(s.meanSpeed * 3.6).toFixed(1);
  app.record('sim', { vehicles: s.vehicles, kmh, backlog: s.backlog, throughput: Math.round(s.throughput) });
  await jump(app, 0, 0, 17.2);
  await app.screenshot('sim-1h');
  // Stillstand war: ~250 Fahrzeuge bei 0–1 km/h, 700+ warten an den Zufahrten, Durchsatz ~500 Kfz/h.
  // Büchsenstraße (ein Fahrstreifen, 25 s Grün je 60 s) ist zur Frühspitze überlastet: dort Stau, aber Fluss
  expect(Math.round(s.throughput), `Durchsatz um 07:00 (${s.vehicles} Fahrzeuge im Netz, ${kmh} km/h)`).toBeGreaterThan(1200);
  expect(kmh, `⌀ Geschwindigkeit um 07:00 (${s.vehicles} Fahrzeuge im Netz, ${s.backlog} warten an Zufahrten)`).toBeGreaterThan(3);
  expect(s.backlog, 'Warten an Zufahrt').toBeLessThan(100);
});

// ---------------------------------------------------------------- Verziehung mit neuen Mittelstreifen

/** Außenkanten einer waagerechten Straße (y = 0) zwischen x0 und x1: Verlauf oben/unten in Metern */
async function outerEdges(app, x0, x1, step = 0.25) {
  const { built } = await app.checkRender();
  const rings = built.surfaces.features.filter((f) => f.properties.roadId && (f.properties.lv ?? 0) === 0).map((f) => f.geometry.coordinates[0].map(m));
  const prof = [];
  for (let x = x0; x <= x1 + 1e-9; x += step) {
    let top = -Infinity, bot = Infinity;
    for (const r of rings)
      for (let i = 1; i < r.length; i++) {
        const [a, b] = [r[i - 1], r[i]];
        if ((a[0] - x) * (b[0] - x) > 0 || a[0] === b[0]) continue;
        const y = a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]);
        top = Math.max(top, y);
        bot = Math.min(bot, y);
      }
    prof.push({ x: +x.toFixed(2), top, bot });
  }
  return prof;
}

test('Erkundung: Abschnitt „Allee mit Mittelinsel“ in „Hauptstraße 2+2“ – Verziehung ohne Stufen und Überstand am Gehweg', async ({ app, page, expect }) => {
  await jump(app, 0, 0, 17.6);
  await app.tool('draw');
  await choosePreset(app, 1);
  await app.draw([[-80, 0], [80, 0]]);
  await app.key('Escape');
  await app.tool('section');
  await page.selectOption('select[data-action=brush-target]', 'profile');
  await choosePreset(app, 3);
  const q = [await app.px(-20, 0), await app.px(0, 0), await app.px(20, 0)];
  await page.mouse.move(q[0].x, q[0].y, { steps: 2 });
  await page.mouse.down();
  for (const z of q.slice(1)) await page.mouse.move(z.x, z.y, { steps: 8 });
  await page.mouse.up();
  await app.settled();
  await app.key('Escape');
  const [c] = Object.values((await app.project()).net.corridors);
  expect((c.cross ?? []).length, 'drei Abschnitte (Hauptstraße, Allee, Hauptstraße)').toBe(3);
  const prof = await outerEdges(app, -40, 40);
  let jump0 = { d: 0 };
  for (let i = 1; i < prof.length; i++)
    for (const k of ['top', 'bot']) {
      const d = Math.abs(prof[i][k] - prof[i - 1][k]);
      if (d > jump0.d) jump0 = { d: +d.toFixed(2), x: prof[i].x, side: k === 'top' ? 'links' : 'rechts' };
    }
  // Hauptstraße 19 m, Allee 20,5 m breit: Außenkante höchstens 10,25 m von der Achse
  const widest = Math.max(...prof.map((p) => Math.max(p.top, -p.bot)));
  await jump(app, 0, 0, 18.6);
  await app.screenshot('verziehung-allee');
  app.record('verziehung', { jump: jump0, widest: +widest.toFixed(2) });
  expect(jump0.d, `größte Stufe der Außenkante je 0,25 m (bei x = ${jump0.x} m, ${jump0.side})`).toBeLessThan(0.5);
  expect(+widest.toFixed(2), 'größter Abstand der Außenkante von der Achse (m)').toBeLessThanOrEqual(10.35);
});
