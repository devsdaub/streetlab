// Leistungsmessung im Browser (headless Edge, eigener Vite): große Netze öffnen, verschieben und
// zoomen, Knoten ziehen, Straße zeichnen, Rückgängig, Speichern, Speicher, Simulation.
// Aufruf: PORT=5332 node scripts/perf.mjs [--nets s2k,s10k,s30k,osm10k,osm30k] [--sim 1000,5000,10000]
//         [--json datei] [--label text]
//         Szenario wie beim Nutzer (Simulation, Zeitraffer, Schrägansicht, 3D-Gebäude, Luftbild):
//         --scenario sim3d [--nets osm3k,osm10k] [--vehicles 3000] [--speeds 1,10,60] [--secs 8]
//         [--views flat,tilt,tilt-b] [--soak 600]  (Kacheln echt, auf Platte zwischengespeichert)
// Netze: sN = synthetisches Stadtraster mit etwa N Straßenzügen, osmN = OSM-Ausschnitt mehrfach.
process.env.PORT ??= '5332';
const { startServer, openApp, closeBrowser, defaultOut } = await import('./e2e/lib.mjs');
const { synthDoc, osmDoc } = await import('./perfnet.mjs');
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i < 0 ? def : args[i + 1];
};
const nets = opt('--nets', 's2k,s10k,s30k,osm10k').split(',').filter(Boolean);
const simCounts = opt('--sim', '1000,5000,10000').split(',').filter(Boolean).map(Number);
const simNet = opt('--sim-net', 's2k');
const jsonOut = opt('--json', null);
const label = opt('--label', '');
const LIMIT = +opt('--limit', 300000);
const scenario = opt('--scenario', '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (arr, p) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const r0 = (x) => (Number.isFinite(x) ? Math.round(x) : x);
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : x);

/** Messhilfen in der Seite: Bildzeiten, lange Tasks, Ende jedes Neuaufbaus */
function installProbes() {
  const w = window;
  w.__perf = { frames: [], long: [], renders: [], events: [], recording: false, last: 0 };
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) w.__perf.long.push({ t: e.startTime, d: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    /* ohne lange Tasks */
  }
  const tick = (now) => {
    const P = w.__perf;
    if (P.recording && P.last) P.frames.push(now - P.last);
    P.last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // Ende eines Neuaufbaus: main.ts setzt lastSyncMs nach jedem Bild mit Änderungen
  const hook = () => {
    const S = w.__streetlab;
    if (!S || S.__hooked) return !!S?.__hooked;
    let v = S.lastSyncMs;
    Object.defineProperty(S, 'lastSyncMs', {
      configurable: true,
      get: () => v,
      set: (x) => {
        v = x;
        w.__perf.renders.push(performance.now());
      },
    });
    S.__hooked = true;
    return true;
  };
  const iv = setInterval(() => hook() && clearInterval(iv), 5);
  for (const type of ['mousemove', 'keydown'])
    window.addEventListener(type, (e) => w.__perf.events.push({ type, t: performance.now(), key: e.key }), true);
}

async function heap(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  const { metrics } = await cdp.send('Performance.getMetrics');
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  await cdp.detach();
  let workers = 0;
  for (const wk of page.workers()) workers += (await wk.evaluate(() => performance.memory?.usedJSHeapSize ?? 0).catch(() => 0)) || 0;
  return { mainMB: r0(m.JSHeapUsedSize / 1048576), workersMB: workers ? r0(workers / 1048576) : null };
}

const within = (p, ms, what) => Promise.race([p, sleep(ms).then(() => Promise.reject(new Error(`${what}: über ${ms / 1000} s`)))]);

/** Bildzeiten während einer Bedienung */
async function frames(page, fn) {
  await page.evaluate(() => {
    __perf.frames = [];
    __perf.t0 = performance.now();
    __perf.recording = true;
  });
  await fn();
  return page.evaluate(() => {
    const P = __perf;
    P.recording = false;
    const t1 = performance.now();
    const long = P.long.filter((l) => l.t >= P.t0 && l.t <= t1);
    return { frames: P.frames.slice(), long: long.length, longMax: long.reduce((m, l) => Math.max(m, l.d), 0) };
  });
}

const summary = (fr) => ({ n: fr.frames.length, median: r1(q(fr.frames, 0.5)), p95: r1(q(fr.frames, 0.95)), max: r1(Math.max(0, ...fr.frames)), long: fr.long, longMax: r0(fr.longMax) });

/** Karte mit der Maus ziehen: ein Ereignis je ~16 ms wie bei einer echten Maus */
async function panDrag(page, dx, dy, steps = 40) {
  const x = 700, y = 450;
  await page.mouse.move(x, y);
  await page.mouse.down({ button: 'middle' });
  for (let k = 1; k <= steps; k++) {
    await page.mouse.move(x + (dx * k) / steps, y + (dy * k) / steps);
    await sleep(16);
  }
  await page.mouse.up({ button: 'middle' });
}

async function wheel(page, dy, n) {
  await page.mouse.move(700, 450);
  for (let k = 0; k < n; k++) {
    await page.mouse.wheel(0, dy);
    await sleep(60);
  }
}

const dbg = (...a) => process.env.PERF_DEBUG && console.log('  ·', ...a);
const settled = async (page, t = LIMIT) => {
  dbg('warte auf Ruhe');
  const ok = await page.evaluate((t) => window.__streetlab.settled(t), t);
  dbg('Ruhe', ok);
  return ok;
};

async function measureNet(name, doc) {
  const res = { net: name, corridors: Object.keys(doc.net.corridors).length, nodes: Object.keys(doc.net.nodes).length, fileMB: r1(JSON.stringify(doc).length / 1e6) };
  console.log(`\n== ${name}: ${res.corridors} Straßenzüge, ${res.nodes} Knoten, ${res.fileMB} MB`);
  const h = await openApp(`perf-${name}`, { project: null, viewport: { width: 1400, height: 900 } });
  const { page } = h;
  page.setDefaultTimeout(LIMIT);
  if (process.env.PERF_DEBUG) {
    const t0 = Date.now();
    page.on('framenavigated', (f) => f === page.mainFrame() && console.log('  [Navigation]', Date.now() - t0, 'ms'));
    page.on('console', (m) => m.type() === 'error' && console.log('  [Konsole]', m.text().slice(0, 300)));
    page.on('pageerror', (e) => console.log('  [Seitenfehler]', e.message.slice(0, 300)));
  }
  await page.addInitScript(installProbes);
  await page.evaluate(installProbes);
  try {
    // ---- übernehmen (Datei öffnen): Umrechnen, Speichern, Darstellung
    const imp = await within(
      page.evaluate(async (doc) => {
        const t0 = performance.now();
        __perf.long = [];
        await window.__streetlab.store.importDoc(doc);
        const tStore = performance.now() - t0;
        await window.__streetlab.settled(600000);
        const t = performance.now() - t0;
        const lm = __perf.long.reduce((m, l) => Math.max(m, l.d), 0);
        return { ms: t, storeMs: tStore, longMax: lm };
      }, doc),
      LIMIT,
      'Übernehmen',
    );
    res.importMs = r0(imp.ms);
    res.importLongMax = r0(imp.longMax);
    console.log(`  Übernehmen: ${res.importMs} ms (längste Sperre ${res.importLongMax} ms)`);

    // ---- Öffnen: Seite neu laden, Projekt aus IndexedDB, bis Ansicht fertig
    // Marke auf der alten Seite: erst die neue Seite zählt
    await page.evaluate(() => (window.__alt = true));
    h.app.reloading = true;
    await page.reload();
    await page.waitForFunction(() => !window.__alt && window.__streetlab?.settled, null, { timeout: LIMIT, polling: 50 });
    h.app.reloading = false;
    const open = await within(
      page.evaluate(async () => {
        await window.__streetlab.settled(600000);
        const t = performance.now();
        const lm = __perf.long.reduce((m, l) => Math.max(m, l.d), 0);
        return { ms: t, longMax: lm };
      }),
      LIMIT,
      'Öffnen',
    );
    res.openMs = r0(open.ms);
    res.openLongMax = r0(open.longMax);
    console.log(`  Öffnen (Neuladen bis Ansicht fertig): ${res.openMs} ms (längste Sperre ${res.openLongMax} ms)`);
    res.heapAfterOpen = await heap(page);
    console.log(`  Speicher nach Öffnen: Hauptthread ${res.heapAfterOpen.mainMB} MB${res.heapAfterOpen.workersMB ? `, Worker ${res.heapAfterOpen.workersMB} MB` : ''}`);

    // ---- Verschieben und Zoomen
    const z = (zoom) => page.evaluate((zoom) => void window.__streetlab.map.jumpTo({ zoom }), zoom);
    await z(17);
    await settled(page);
    const pan17 = await frames(page, async () => {
      await panDrag(page, -500, -200);
      await panDrag(page, 500, 200);
    });
    const zoomOut = await frames(page, async () => {
      await wheel(page, 240, 8);
      await sleep(400);
    });
    const zNow = await page.evaluate(() => window.__streetlab.map.getZoom());
    const panMid = await frames(page, async () => {
      await panDrag(page, -400, 250);
      await panDrag(page, 400, -250);
    });
    await z(13.5);
    await within(settled(page), LIMIT, 'Zoom 13,5');
    const panFar = await frames(page, async () => {
      await panDrag(page, -300, 150);
      await panDrag(page, 300, -150);
    });
    const zoomIn = await frames(page, async () => {
      await page.evaluate(() => void window.__streetlab.map.easeTo({ zoom: 17, duration: 1500 }));
      await sleep(1700);
    });
    await within(settled(page), LIMIT, 'Zoom 17');
    res.view = { pan17: summary(pan17), zoomOut: { ...summary(zoomOut), to: r1(zNow) }, panMid: summary(panMid), panFar: summary(panFar), zoomIn: summary(zoomIn) };
    const all = [...pan17.frames, ...zoomOut.frames, ...panMid.frames, ...panFar.frames, ...zoomIn.frames];
    res.viewAll = { median: r1(q(all, 0.5)), p95: r1(q(all, 0.95)), long: pan17.long + zoomOut.long + panMid.long + panFar.long + zoomIn.long };
    for (const [k, v] of Object.entries(res.view)) console.log(`  ${k.padEnd(8)} Bild median ${v.median} ms, p95 ${v.p95} ms, max ${v.max} ms, lange Tasks ${v.long} (längster ${v.longMax} ms)`);

    // ---- Knoten ziehen: Kreuzung nahe der Mitte
    const node = await page.evaluate(() => {
      const S = window.__streetlab;
      const net = S.store.project.net;
      const c = S.map.getCenter();
      let best = null, bd = Infinity;
      for (const n of Object.values(net.nodes)) {
        const d = (n.pos[0] - c.lng) ** 2 + (n.pos[1] - c.lat) ** 2;
        if (d < bd && S.net.armsAt(net, n.id).length >= 3) (bd = d), (best = n.id);
      }
      S.editor.selectNode(best);
      return { id: best, pos: net.nodes[best].pos.slice() };
    });
    await settled(page);
    const px = (p) => page.evaluate((p) => {
      const s = window.__streetlab.map.project(p);
      const r = document.getElementById('map').getBoundingClientRect();
      return { x: s.x + r.left, y: s.y + r.top };
    }, p);
    dbg('Knoten', node.id);
    const a = await px(node.pos);
    await page.evaluate(() => (__perf.events = [], __perf.renders = []));
    const dragFr = await frames(page, async () => {
      await page.mouse.move(a.x, a.y);
      await sleep(50);
      await page.mouse.down();
      for (let k = 1; k <= 30; k++) {
        await page.mouse.move(a.x + k * 1.5, a.y + k);
        await sleep(16);
      }
      await page.mouse.up();
      await sleep(100);
    });
    dbg('gezogen');
    await settled(page);
    const lat = await page.evaluate(() => {
      // je Neuaufbau: ältestes noch nicht gezeigtes Ereignis bis Ende des Aufbaus
      const ev = __perf.events.filter((e) => e.type === 'mousemove');
      const out = [];
      let i = 0;
      for (const r of __perf.renders) {
        let first = null;
        for (; i < ev.length && ev[i].t <= r; i++) if (first === null) first = ev[i].t;
        if (first !== null) out.push(r - first);
      }
      return out;
    });
    const moved = await page.evaluate((id) => window.__streetlab.store.project.net.nodes[id].pos, node.id);
    res.drag = { moved: moved[0] !== node.pos[0], n: lat.length, median: r1(q(lat, 0.5)), p95: r1(q(lat, 0.95)), max: r1(Math.max(0, ...lat)), frameP95: r1(q(dragFr.frames, 0.95)), long: dragFr.long, longMax: r0(dragFr.longMax) };
    console.log(`  Knoten ziehen: ${res.drag.moved ? '' : '(NICHT bewegt) '}Latenz median ${res.drag.median} ms, p95 ${res.drag.p95} ms, max ${res.drag.max} ms über ${res.drag.n} Bilder; Bild p95 ${res.drag.frameP95} ms, lange Tasks ${res.drag.long}`);

    // Loslassen bis fertig
    // ---- Straße zeichnen (kreuzt eine Straße), dann Rückgängig
    const until = async (fn) => {
      await page.evaluate(() => (__perf.events = [], __perf.renders = []));
      await fn();
      await settled(page);
      return page.evaluate(() => {
        const k = __perf.events.filter((e) => e.type === 'keydown').at(-1);
        const r = k && __perf.renders.find((t) => t >= k.t);
        return k && r ? r - k.t : NaN;
      });
    };
    await page.keyboard.press('Escape');
    await page.keyboard.press('d');
    // waagrecht durch die Kartenmitte (kreuzt bei Zoom 17 mindestens eine Straße), fern der Bedienelemente
    const r = await page.evaluate(() => {
      const b = document.getElementById('map').getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    });
    const p1 = { x: r.x - 130, y: r.y + 70 };
    const p2 = { x: r.x + 130, y: r.y + 70 };
    for (const p of [p1, p2]) {
      await page.mouse.move(p.x, p.y, { steps: 3 });
      await page.mouse.down();
      await page.mouse.up();
      await sleep(50);
    }
    const before = await page.evaluate(() => Object.keys(window.__streetlab.store.project.net.corridors).length);
    res.drawMs = r1(await until(() => page.keyboard.press('Enter')));
    const after = await page.evaluate(() => Object.keys(window.__streetlab.store.project.net.corridors).length);
    res.drawAdded = after - before;
    res.undoMs = r1(await until(() => page.keyboard.press('Control+z')));
    console.log(`  Straße zeichnen: ${res.drawMs} ms bis Darstellung (${res.drawAdded >= 0 ? '+' : ''}${res.drawAdded} Straßenzüge), Rückgängig: ${res.undoMs} ms`);

    // ---- Speichern
    const save = await page.evaluate(async () => {
      const S = window.__streetlab.store;
      __perf.long = [];
      const t0 = performance.now();
      S.scheduleSave();
      await S.flush();
      const t = performance.now() - t0;
      return { ms: t, longMax: __perf.long.reduce((m, l) => Math.max(m, l.d), 0), bytes: S.savedBytes };
    });
    res.saveMs = r0(save.ms);
    res.saveLongMax = r0(save.longMax);
    console.log(`  Speichern: ${res.saveMs} ms (längste Sperre ${res.saveLongMax} ms, ${(save.bytes / 1e6).toFixed(1)} MB)`);
    res.heapEnd = await heap(page);
    // Dev-Zähler der Darstellung, falls vorhanden
    res.stats = await page.evaluate(() => window.__streetlab.renderStats?.() ?? null);
    if (res.stats) console.log(`  Darstellung: ${JSON.stringify(res.stats)}`);
  } catch (e) {
    res.error = (e?.message ?? String(e)).split('\n')[0];
    console.log(`  ABBRUCH: ${res.error}`);
    if (process.env.PERF_DEBUG) console.log(e?.stack);
  } finally {
    await h.close();
  }
  return res;
}

async function measureSim(name, doc, counts) {
  const out = [];
  console.log(`\n== Simulation auf ${name} (${Object.keys(doc.net.corridors).length} Straßenzüge)`);
  const h = await openApp('perf-sim', { project: null });
  const { page } = h;
  page.setDefaultTimeout(LIMIT);
  try {
    await page.evaluate(installProbes);
    await page.evaluate(async (doc) => {
      await window.__streetlab.store.importDoc({ ...doc, sim: { flow: 300, profile: 'konstant', prefill: false } });
      await window.__streetlab.settled(600000);
      window.__streetlab.map.jumpTo({ zoom: 15.5 });
    }, doc);
    await settled(page);
    const t0 = Date.now();
    await page.evaluate(() => window.__streetlab.sim.start());
    await page.waitForFunction(() => window.__streetlab.sim.stats, null, { timeout: LIMIT });
    const startMs = Date.now() - t0;
    console.log(`  Start (Netz aufbauen, Worker): ${startMs} ms`);
    for (const n of counts) {
      await page.evaluate((n) => {
        const v = window.__streetlab.sim;
        v.speed = 1;
        const have = v.stats?.vehicles ?? 0;
        if (have < n) v.populate(n - have);
      }, n);
      await page.waitForFunction((n) => window.__streetlab.sim.stats?.vehicles >= n * 0.9, n, { timeout: 60000 }).catch(() => {});
      await sleep(1500);
      const m = (secs) =>
        page.evaluate(
          (secs) =>
            new Promise((res) => {
              const v = window.__streetlab.sim;
              const fr = [];
              let last = performance.now();
              const t0 = last, s0 = v.stats.time, f0 = v.frames;
              const lt0 = __perf.long.length;
              const f = (now) => {
                fr.push(now - last);
                last = now;
                if (now - t0 < secs * 1000) requestAnimationFrame(f);
                else {
                  fr.sort((a, b) => a - b);
                  res({ p50: fr[Math.floor(fr.length / 2)], p95: fr[Math.floor(fr.length * 0.95)], rate: (v.stats.time - s0) / secs, frames: (v.frames - f0) / secs, vehicles: v.stats.vehicles, long: __perf.long.length - lt0 });
                }
              };
              requestAnimationFrame(f);
            }),
          secs,
        );
      const one = await m(4);
      await page.evaluate(() => (window.__streetlab.sim.speed = 100));
      await sleep(1500);
      const max = await m(4);
      await page.evaluate(() => (window.__streetlab.sim.speed = 1));
      const r = { vehicles: one.vehicles, frameP50: r1(one.p50), frameP95: r1(one.p95), rate1: r1(one.rate), stepsPerSec: r0(max.rate * 10), frameP95Max: r1(max.p95), long: one.long + max.long };
      out.push(r);
      console.log(`  ${n} Fahrzeuge (${r.vehicles} im Netz): 1× Bild p50 ${r.frameP50} / p95 ${r.frameP95} ms, ${r.rate1} s/s; höchstens ${r.stepsPerSec} Schritte/s (Bild p95 ${r.frameP95Max} ms), lange Tasks ${r.long}`);
    }
    out.startMs = startMs;
  } catch (e) {
    out.error = (e?.message ?? String(e)).split('\n')[0];
    console.log(`  ABBRUCH: ${out.error}`);
  } finally {
    await h.close();
  }
  return { startMs: out.startMs, runs: [...out], error: out.error };
}


// ---------------------------------------------------------------- Szenario sim3d

/** WebGL-Zähler und Nachrichten des Simulations-Workers (vor dem App-Code) */
function installGpuProbes() {
  const w = window;
  const G = (w.__gpu = { buffers: new Map(), textures: 0, draws: 0, inst: 0, up: 0, drawn: 0, msgs: 0, bytes: 0, frameMsgs: 0, workMs: 0, steps: 0 });
  let id = 0;
  for (const C of [w.WebGLRenderingContext, w.WebGL2RenderingContext]) {
    if (!C) continue;
    const P = C.prototype;
    const wrap = (name, f) => {
      const o = P[name];
      if (o) P[name] = function (...a) { return f.call(this, o, a); };
    };
    wrap('createBuffer', function (o, a) {
      const b = o.apply(this, a);
      if (b) (b.__id = ++id), G.buffers.set(b.__id, 0);
      return b;
    });
    wrap('deleteBuffer', function (o, a) {
      if (a[0]?.__id) G.buffers.delete(a[0].__id);
      return o.apply(this, a);
    });
    wrap('bindBuffer', function (o, a) {
      (this.__bound ??= {})[a[0]] = a[1];
      return o.apply(this, a);
    });
    wrap('bufferData', function (o, a) {
      const b = this.__bound?.[a[0]];
      const n = typeof a[1] === 'number' ? a[1] : a[1]?.byteLength ?? 0;
      if (b?.__id) G.buffers.set(b.__id, n);
      G.up += n;
      return o.apply(this, a);
    });
    wrap('bufferSubData', function (o, a) {
      G.up += a[2]?.byteLength ?? 0;
      return o.apply(this, a);
    });
    wrap('createTexture', function (o, a) {
      G.textures++;
      return o.apply(this, a);
    });
    wrap('deleteTexture', function (o, a) {
      if (a[0]) G.textures--;
      return o.apply(this, a);
    });
    for (const n of ['drawArrays', 'drawElements']) wrap(n, function (o, a) { G.draws++; return o.apply(this, a); });
    for (const n of ['drawArraysInstanced', 'drawElementsInstanced']) wrap(n, function (o, a) { G.draws++; G.inst++; return o.apply(this, a); });
  }
  // Bilder mit Zeichenaufrufen
  let d0 = 0;
  const tick = () => {
    if (G.draws !== d0) G.drawn++;
    d0 = G.draws;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const W = w.Worker;
  w.Worker = class extends W {
    constructor(u, o) {
      super(u, o);
      if (!String(u).includes('simworker')) return;
      this.addEventListener('message', (e) => {
        const m = e.data;
        G.msgs++;
        let n = 0;
        for (const v of Object.values(m)) n += v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? v.byteLength : v && typeof v === 'object' ? JSON.stringify(v).length : 8;
        G.bytes += n;
        if (m.t === 'frame') (G.frameMsgs++, (G.workMs += m.ms), (G.steps += Math.round(m.done * 10)));
      });
    }
  };
}

/** Kacheln (Luftbild, Gebäude) echt laden und auf Platte zwischenspeichern: gleiche Daten in jedem Lauf */
async function realTiles(page) {
  const dir = join(process.cwd(), 'scripts', '.build', 'tilecache');
  mkdirSync(dir, { recursive: true });
  const stats = { hit: 0, miss: 0, fail: 0 };
  await page.route(/(tiles\.openfreemap\.org|server\.arcgisonline\.com)/, async (route) => {
    const url = route.request().url();
    const f = join(dir, createHash('sha1').update(url).digest('hex'));
    try {
      if (existsSync(f + '.json')) {
        const meta = JSON.parse(readFileSync(f + '.json', 'utf8'));
        stats.hit++;
        return await route.fulfill({ status: meta.status, contentType: meta.type, headers: { 'access-control-allow-origin': '*' }, body: meta.status === 200 ? readFileSync(f) : '' });
      }
      const r = await route.fetch({ timeout: 30000 });
      const body = await r.body();
      const meta = { status: r.status(), type: r.headers()['content-type'] ?? 'application/octet-stream' };
      if (meta.status === 200 || meta.status === 204 || meta.status === 404) {
        writeFileSync(f, body);
        writeFileSync(f + '.json', JSON.stringify(meta));
      }
      stats.miss++;
      return await route.fulfill({ status: meta.status, contentType: meta.type, headers: { 'access-control-allow-origin': '*' }, body });
    } catch {
      stats.fail++;
      return route.abort().catch(() => {});
    }
  });
  return stats;
}

async function workerHeap(page) {
  for (const wk of page.workers()) if (wk.url().includes('simworker')) return r0(((await wk.evaluate(() => performance.memory?.usedJSHeapSize ?? 0).catch(() => 0)) || 0) / 1048576);
  return null;
}

async function gcHeap(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  await cdp.detach();
  return r1(usedSize / 1048576);
}

/** Ansicht: flach, geneigt (60°), geneigt mit 3D-Gebäuden */
async function setView(page, view, center) {
  await page.evaluate(async ([view, center]) => {
    const S = window.__streetlab;
    const b = S.buildings;
    const want = view === 'tilt-b';
    if (b.mode !== undefined) b.setMode?.(want ? 'on' : 'off');
    else if (b.visible !== want) b.setVisible(want, false);
    S.map.jumpTo({ center, zoom: 16.5, pitch: view === 'flat' ? 0 : 60, bearing: view === 'flat' ? 0 : 30 });
  }, [view, center]);
  // Kacheln laden lassen (höchstens 25 s)
  await page.waitForFunction(() => window.__streetlab.map.areTilesLoaded(), null, { timeout: 25000, polling: 250 }).catch(() => {});
  await sleep(1500);
}

/** eine Messung: Bildzeiten, lange Tasks, Rate, Zeichenaufrufe, Puffer, Worker-Nachrichten */
const sample = (page, secs) =>
  page.evaluate(
    (secs) =>
      new Promise((res) => {
        const S = window.__streetlab, v = S.sim, G = window.__gpu;
        const fr = [];
        let last = performance.now();
        const t0 = last, s0 = v.stats?.time ?? 0, lt0 = __perf.long.length;
        const g0 = { msgs: G.msgs, bytes: G.bytes, fm: G.frameMsgs, up: G.up, draws: G.draws, inst: G.inst, drawn: G.drawn, workMs: G.workMs, steps: G.steps };
        const f = (now) => {
          fr.push(now - last);
          last = now;
          if (now - t0 < secs * 1000) return requestAnimationFrame(f);
          const wall = (now - t0) / 1000;
          fr.sort((a, b) => a - b);
          const long = __perf.long.slice(lt0);
          const nd = Math.max(1, G.drawn - g0.drawn);
          let bufBytes = 0;
          for (const n of G.buffers.values()) bufBytes += n;
          const layers = [v.layerDown, v.layer, v.layerUp];
          res({
            p50: fr[Math.floor(fr.length / 2)],
            p95: fr[Math.floor(fr.length * 0.95)],
            max: fr[fr.length - 1],
            fps: fr.length / wall,
            long: long.length,
            longMax: long.reduce((m, l) => Math.max(m, l.d), 0),
            rate: ((v.stats?.time ?? 0) - s0) / wall,
            effective: v.effective,
            vehicles: v.stats?.vehicles ?? 0,
            draws: (G.draws - g0.draws) / nd,
            instDraws: (G.inst - g0.inst) / nd,
            drawnVehicles: layers.reduce((a, l) => a + (l.drawn ?? 0), 0),
            buffers: G.buffers.size,
            bufMB: bufBytes / 1048576,
            textures: G.textures,
            upMBs: (G.up - g0.up) / 1048576 / wall,
            msgHz: (G.msgs - g0.msgs) / wall,
            frameHz: (G.frameMsgs - g0.fm) / wall,
            msgKBs: (G.bytes - g0.bytes) / 1024 / wall,
            // Rechenzeit des Workers je Wandsekunde und je Schritt
            workBusy: (G.workMs - g0.workMs) / 10 / wall,
            stepMs: (G.workMs - g0.workMs) / Math.max(1, G.steps - g0.steps),
            heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null,
            quality: S.quality?.level ?? null,
          });
        };
        requestAnimationFrame(f);
      }),
    secs,
  );

async function measureSim3d(name, doc) {
  const vehicles = +opt('--vehicles', 3000);
  const speeds = opt('--speeds', '1,10,60').split(',').map(Number);
  const views = opt('--views', 'flat,tilt,tilt-b').split(',');
  const secs = +opt('--secs', 8);
  const soak = +opt('--soak', 0);
  const res = { net: name, corridors: Object.keys(doc.net.corridors).length, runs: [] };
  console.log(`\n== Szenario sim3d auf ${name}: ${res.corridors} Straßenzüge, ${vehicles} Fahrzeuge`);
  const h = await openApp(`perf-sim3d-${name}`, { project: null, viewport: { width: 1400, height: 900 } });
  const { page } = h;
  page.setDefaultTimeout(LIMIT);
  const tiles = await realTiles(page);
  page.on('pageerror', (e) => console.log('  [Seitenfehler]', e.message.slice(0, 200)));
  page.on('crash', () => console.log('  [Seite abgestürzt]'));
  page.on('framenavigated', (f) => f === page.mainFrame() && console.log(`  [Navigation${h.app.reloading ? ', erwartet' : ''}]`));
  await page.addInitScript(installProbes);
  await page.addInitScript(installGpuProbes);
  h.app.reloading = true;
  await page.reload();
  await page.waitForFunction(() => window.__streetlab?.settled && window.__gpu, null, { timeout: LIMIT });
  h.app.reloading = false;
  try {
    await page.evaluate(async (doc) => {
      await window.__streetlab.store.importDoc({ ...doc, basemap: 'sat', sim: { flow: 120, profile: 'konstant', prefill: false } });
      await window.__streetlab.settled(600000);
    }, doc);
    const center = doc.view.center;
    // feste Qualität für vergleichbare Zahlen (adaptiv nur im Dauerlauf mit --adaptive)
    const adaptive = args.includes('--adaptive');
    await page.evaluate((on) => {
      const Q = window.__streetlab.quality;
      if (Q) (Q.enabled = on), Q.set(0);
    }, adaptive);
    await page.evaluate((c) => void window.__streetlab.map.jumpTo({ center: c, zoom: 16.5 }), center);
    await settled(page);
    // ---- Start: Netz aufbauen, Worker, erstes Bild
    const st = await page.evaluate(async () => {
      const S = window.__streetlab;
      __perf.long = [];
      const t0 = performance.now();
      S.sim.start();
      const tSync = performance.now() - t0;
      while (!S.sim.stats && performance.now() - t0 < 600000 && !S.sim.error) await new Promise((r) => setTimeout(r, 20));
      return { ms: performance.now() - t0, sync: tSync, longMax: __perf.long.reduce((m, l) => Math.max(m, l.d), 0), error: S.sim.error };
    });
    res.startMs = r0(st.ms);
    res.startSyncMs = r0(st.sync);
    res.startLongMax = r0(st.longMax);
    console.log(`  Start: ${res.startMs} ms bis zum ersten Bild (davon ${res.startSyncMs} ms im Aufruf, längste Sperre ${res.startLongMax} ms)${st.error ? ' FEHLER ' + st.error.slice(0, 200) : ''}`);
    await page.evaluate((n) => window.__streetlab.sim.populate(n), vehicles);
    await page.waitForFunction((n) => window.__streetlab.sim.stats?.vehicles >= n * 0.8, vehicles, { timeout: 120000 }).catch(() => {});
    for (const view of views) {
      await setView(page, view, center);
      for (const speed of speeds) {
        await page.evaluate((s) => (window.__streetlab.sim.speed = s), speed);
        await sleep(2000);
        const m = await sample(page, secs);
        const run = { view, speed, ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === 'number' ? (Math.abs(v) >= 10 ? r0(v) : r1(v)) : v])) };
        res.runs.push(run);
        console.log(`  ${view.padEnd(6)} ${String(speed).padStart(2)}× Bild p50 ${run.p50} / p95 ${run.p95} / max ${run.max} ms, lange Tasks ${run.long} (max ${run.longMax} ms), Rate ${run.rate}× (Anzeige ${run.effective}×), ${run.vehicles} Fz (${run.drawnVehicles} gez.), Aufrufe/Bild ${run.draws} (inst. ${run.instDraws}), Puffer ${run.buffers} (${run.bufMB} MB), Texturen ${run.textures}, Hochladen ${run.upMBs} MB/s, Worker ${run.msgHz} Nachr./s (${run.frameHz} Bilder), ${run.msgKBs} KB/s, ausgelastet ${run.workBusy} %, Schritt ${run.stepMs} ms, Heap ${run.heapMB} MB, Qualität ${run.quality}`);
      }
    }
    res.heapEnd = await gcHeap(page);
    res.workerHeap = await workerHeap(page);
    console.log(`  Heap nach GC: Hauptthread ${res.heapEnd} MB, Simulations-Worker ${res.workerHeap} MB`);
    if (soak) {
      // Dauerlauf: 10× geneigt mit Gebäuden, Heap je Minute
      await setView(page, 'tilt-b', center);
      await page.evaluate(() => (window.__streetlab.sim.speed = 10));
      const pts = [];
      const t0 = Date.now();
      let lastLong = await page.evaluate(() => __perf.long.length);
      while (Date.now() - t0 < soak * 1000) {
        const m = await sample(page, Math.min(20, soak));
        const heap = await gcHeap(page);
        const wh = await workerHeap(page);
        const longs = await page.evaluate((n) => __perf.long.slice(n).map((l) => l.d), lastLong);
        lastLong += longs.length;
        pts.push({ t: r0((Date.now() - t0) / 1000), heap, worker: wh, p95: r1(m.p95), long: longs.length, longMax: r0(Math.max(0, ...longs)), buffers: m.buffers, bufMB: r1(m.bufMB), textures: m.textures, vehicles: m.vehicles, rate: r1(m.rate) });
        const p = pts.at(-1);
        console.log(`  Dauerlauf ${p.t} s: Heap ${p.heap} MB, Worker ${p.worker} MB, Bild p95 ${p.p95} ms, lange Tasks ${p.long} (max ${p.longMax} ms), Puffer ${p.buffers} (${p.bufMB} MB), Texturen ${p.textures}, ${p.vehicles} Fz, Rate ${p.rate}×`);
      }
      res.soak = pts;
    }
  } catch (e) {
    res.error = (e?.message ?? String(e)).split('\n')[0];
    console.log(`  ABBRUCH: ${res.error}`);
    if (process.env.PERF_DEBUG) console.log(e?.stack);
  } finally {
    console.log(`  Kacheln: ${tiles.hit} aus dem Zwischenspeicher, ${tiles.miss} geladen, ${tiles.fail} fehlgeschlagen`);
    await h.close();
  }
  return res;
}

const docOf = async (name) => {
  const m = name.match(/^(s|osm)(\d+)(k?)$/);
  if (!m) throw new Error(`unbekanntes Netz ${name}`);
  const n = +m[2] * (m[3] ? 1000 : 1);
  return m[1] === 's' ? synthDoc(n) : osmDoc(n);
};

const server = await startServer();
console.log(`Server auf Port ${process.env.PORT} (${server.started ? 'gestartet' : 'vorhanden'}), Ausgabe ${defaultOut()}`);
const results = { label, date: new Date().toISOString(), nets: [], sim: null };
try {
  // Vite bündelt Abhängigkeiten beim ersten Aufruf und lädt dann neu — vorher einmal öffnen
  const warm = await openApp('perf-warm', { project: null });
  await sleep(3000);
  if (scenario === 'sim3d') {
    // Worker und Gebäude einmal laden: Vite bündelt dabei nach und lädt die Seite neu
    warm.app.reloading = true;
    await warm.page.evaluate(async (doc) => {
      await window.__streetlab.store.importDoc(doc);
      await window.__streetlab.settled(60000);
      window.__streetlab.sim.start();
    }, synthDoc(60)).catch(() => {});
    await sleep(6000);
  }
  await warm.close();
  if (scenario === 'sim3d') {
    results.sim3d = [];
    for (const name of opt('--nets', 'osm3k,osm10k').split(',')) results.sim3d.push(await measureSim3d(name, await docOf(name)));
  } else {
    for (const name of nets) results.nets.push(await measureNet(name, await docOf(name)));
    if (simCounts.length) results.sim = await measureSim(simNet, await docOf(simNet), simCounts);
  }
} finally {
  if (process.env.PERF_DEBUG) console.log(server.log().slice(-3000));
  await closeBrowser();
  await server.stop();
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 1));

// ---- Tabelle
if (results.sim3d) {
  console.log(`\n| Netz | Ansicht | Zeitraffer | Bild p50 / p95 (ms) | lange Tasks (max ms) | erreicht | Fahrzeuge | Aufrufe/Bild | Puffer (MB) | Worker KB/s |`);
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const n of results.sim3d) for (const r of n.runs) console.log(`| ${n.net} | ${r.view} | ${r.speed}× | ${r.p50} / ${r.p95} | ${r.long} (${r.longMax}) | ${r.rate}× | ${r.vehicles} | ${r.draws} | ${r.buffers} (${r.bufMB}) | ${r.msgKBs} |`);
  for (const n of results.sim3d) console.log(`${n.net}: Start ${n.startMs} ms (Sperre ${n.startLongMax} ms), Heap ${n.heapEnd} MB, Worker ${n.workerHeap} MB${n.error ? ', Abbruch: ' + n.error : ''}`);
}
const cell = (v) => (v === undefined || v === null || Number.isNaN(v) ? '–' : v);
console.log(`\n| Netz | Straßenzüge | Öffnen (ms) | längste Sperre (ms) | Verschieben/Zoomen Bild p50 / p95 (ms) | lange Tasks | Ziehen Latenz p50 / p95 (ms) | Zeichnen (ms) | Rückgängig (ms) | Speichern (ms) | Heap (MB) |`);
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of results.nets)
  console.log(
    r.error && r.openMs === undefined
      ? `| ${r.net} | ${r.corridors} | Abbruch: ${r.error} |||||||||`
      : `| ${r.net} | ${r.corridors} | ${cell(r.openMs)} | ${cell(r.openLongMax)} | ${cell(r.viewAll?.median)} / ${cell(r.viewAll?.p95)} | ${cell(r.viewAll?.long)} | ${cell(r.drag?.median)} / ${cell(r.drag?.p95)} | ${cell(r.drawMs)} | ${cell(r.undoMs)} | ${cell(r.saveMs)} | ${cell(r.heapAfterOpen?.mainMB)} |`,
  );
if (results.sim) {
  console.log(`\n| Fahrzeuge | Bild p50 / p95 bei 1× (ms) | Schritte/s höchstens | Bild p95 dabei (ms) | lange Tasks |`);
  console.log('|---|---|---|---|---|');
  for (const r of results.sim.runs) console.log(`| ${r.vehicles} | ${r.frameP50} / ${r.frameP95} | ${r.stepsPerSec} | ${r.frameP95Max} | ${r.long} |`);
}
// offene Dienste (esbuild) halten den Prozess sonst am Leben
process.exit(0);
