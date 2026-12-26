// Leistung: Bearbeiten baut nur Betroffenes neu, große Netze öffnen zügig, nur die Umgebung der
// Ansicht wird gebaut, weit draußen zeigt die Übersicht. Zeitgrenzen großzügig (Rechner verschieden).
import { expect as expectFn, test } from './lib.mjs';
import { synthDoc } from '../perfnet.mjs';

const stats = (app) => app.ev(() => window.__streetlab.renderStats());

/** Knoten mit vier Armen nahe der Kartenmitte */
const centerNode = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const net = S.store.project.net;
    const c = S.map.getCenter();
    let best = null, bd = Infinity;
    for (const n of Object.values(net.nodes)) {
      const d = (n.pos[0] - c.lng) ** 2 + (n.pos[1] - c.lat) ** 2;
      if (d < bd && S.net.armsAt(net, n.id).length === 4) (bd = d), (best = n);
    }
    return { id: best.id, pos: best.pos };
  });

test('Knoten ziehen baut je Bild nur die Einträge am Knoten neu', { timeout: 120000 }, async ({ page, app, expect }) => {
  await app.setProject(synthDoc(400));
  const node = await centerNode(app);
  await app.ev((id) => window.__streetlab.editor.selectNode(id), node.id);
  await app.settled();
  const before = await stats(app);
  expect(before.items, 'Einträge nach dem Aufbau').toBeGreaterThan(300);
  const a = await app.ev((p) => {
    const s = window.__streetlab.map.project(p);
    const r = document.getElementById('map').getBoundingClientRect();
    return { x: Math.round(s.x + r.left), y: Math.round(s.y + r.top) };
  }, node.pos);
  await app.ev(() => window.__streetlab.renderStats(true));
  await page.mouse.move(a.x, a.y, { steps: 2 });
  await page.mouse.down();
  for (let k = 1; k <= 8; k++) await page.mouse.move(a.x + k * 2, a.y + k, { steps: 1 });
  await page.mouse.up();
  await app.settled();
  const after = await stats(app);
  const moved = await app.ev((id) => window.__streetlab.store.project.net.nodes[id].pos, node.id);
  expect(moved[0] !== node.pos[0], 'Knoten bewegt').toBeTruthy();
  expect(after.renders, 'Neuaufbauten beim Ziehen').toBeGreaterThan(0);
  // vier Züge, die Kreuzung, die Nachbarkreuzungen (Rückschnitt) und Schilder — nie das ganze Netz
  expect(after.maxPerRender, 'größter Neuaufbau je Bild').toBeLessThanOrEqual(30);
  expect(after.built, 'neu gebaute Einträge insgesamt').toBeLessThan(before.items / 3);
  await app.expectHealthy();
});

test('großes Netz öffnet zügig und baut nur die Umgebung der Ansicht', { timeout: 240000 }, async ({ page, app, expect }) => {
  const doc = synthDoc(10000);
  const corridors = Object.keys(doc.net.corridors).length;
  const r = await page.evaluate(async (doc) => {
    window.__streetlab.map.jumpTo(doc.view);
    const t0 = performance.now();
    window.__streetlab.store.replace(doc);
    const ok = await window.__streetlab.settled(120000);
    return { ok, ms: performance.now() - t0 };
  }, { ...doc, basemap: 'none' });
  expect(r.ok, 'kommt zur Ruhe').toBeTruthy();
  // gemessen etwa 2–3 s; die Grenze fängt nur grobe Rückschritte (vorher über 60 s)
  expect(r.ms, 'Öffnen bis Ansicht fertig (ms)').toBeLessThan(20000);
  const s = await stats(app);
  expect(s.streaming, 'nur Umgebung der Ansicht').toBeTruthy();
  expect(s.items, 'gebaute Einträge').toBeGreaterThan(50);
  expect(s.items, 'gebaute Einträge').toBeLessThan(corridors / 4);
  expect(s.backlog, 'nichts mehr offen in der Ansicht').toBe(0);

  // Karte weit verschieben: dort wird gebaut, Gesamtzahl bleibt begrenzt
  const far = await app.ev(() => {
    const S = window.__streetlab;
    const ids = Object.keys(S.store.project.net.nodes);
    return S.store.project.net.nodes[ids[Math.floor(ids.length * 0.1)]].pos;
  });
  await app.ev((p) => void window.__streetlab.map.jumpTo({ center: p }), far);
  await app.settled(60000);
  const s2 = await stats(app);
  expect(s2.backlog, 'neue Ansicht fertig').toBe(0);
  expect(s2.items, 'Einträge nach dem Verschieben begrenzt').toBeLessThan(corridors / 2);

  // weit draußen: Übersicht statt Einzelheiten
  await app.ev(() => void window.__streetlab.map.jumpTo({ zoom: 13.5 }));
  await app.settled(60000);
  const s3 = await stats(app);
  expect(s3.lod, 'Übersicht weit draußen').toBeTruthy();
  expect(s3.overview, 'Übersicht enthält alle Straßenzüge').toBe(corridors);
});

// ---------------------------------------------------------------- Simulation und Darstellung

/** Bildabstände (ms) über `secs` Sekunden und lange Tasks in der Zeit */
const frameTimes = (app, secs) =>
  app.ev(
    (secs) =>
      new Promise((res) => {
        const fr = [], long = [];
        let obs = null;
        try {
          obs = new PerformanceObserver((l) => l.getEntries().forEach((e) => long.push(e.duration)));
          obs.observe({ type: 'longtask' });
        } catch {
          /* ohne lange Tasks */
        }
        let last = performance.now();
        const t0 = last;
        const f = (now) => {
          fr.push(now - last);
          last = now;
          if (now - t0 < secs * 1000) return requestAnimationFrame(f);
          obs?.disconnect();
          fr.sort((a, b) => a - b);
          res({ p50: fr[Math.floor(fr.length / 2)], p95: fr[Math.floor(fr.length * 0.95)], n: fr.length, longMax: Math.max(0, ...long) });
        };
        requestAnimationFrame(f);
      }),
    secs,
  );

/** Simulation auf einem Raster starten, Fahrzeuge verteilen */
async function simOn(app, doc, n) {
  await app.setProject({ ...doc, sim: { flow: 300, profile: 'konstant', prefill: false } });
  await app.ev((n) => {
    const s = window.__streetlab.sim;
    window.__streetlab.daylight.setMode('day');
    s.start();
    s.populate(n);
  }, n);
  await expectFn.poll(() => app.ev((n) => (window.__streetlab.sim.stats?.vehicles ?? 0) >= n * 0.7, n), { timeout: 60000, message: 'Fahrzeuge verteilt' });
}

test('Zeitraffer drosselt sich selbst: teurer Schritt, Bildzeit bleibt begrenzt', { timeout: 120000 }, async ({ app, expect }) => {
  await simOn(app, synthDoc(150), 300);
  // jeder Schritt kostet 30 ms: 60× bräuchte 18 s Rechenzeit je Sekunde
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.debugStepCost(30);
    s.speed = 60;
    s.onChange();
  });
  await new Promise((r) => setTimeout(r, 2500));
  const f = await frameTimes(app, 4);
  const st = await app.ev(() => ({ effective: window.__streetlab.sim.effective, text: document.querySelector('#sim-clock .sim-throttle')?.textContent ?? '' }));
  app.record('Bild p50 / p95 (ms)', `${f.p50.toFixed(1)} / ${f.p95.toFixed(1)}`);
  app.record('erreicht', st.effective.toFixed(1));
  expect(f.p95, 'Bildzeit p95 (ms)').toBeLessThan(50);
  expect(f.longMax, 'längster Task (ms)').toBeLessThan(200);
  // Rechnung im Worker: höchstens ~33 Schritte je Sekunde → etwa 3×
  expect(st.effective, 'erreichter Zeitraffer').toBeLessThan(10);
  expect(st.effective, 'rechnet weiter').toBeGreaterThan(0.5);
  expect(st.text, 'Anzeige der tatsächlichen Rate').toMatch(/erreicht \d+×/);
  await app.ev(() => window.__streetlab.sim.debugStepCost(0));
});

test('Fahrzeuge: wenige Zeichenaufrufe, Körper nur nah, außerhalb der Ansicht nichts', { timeout: 120000 }, async ({ app, expect }) => {
  const doc = synthDoc(400);
  await simOn(app, doc, 2500);
  const look = (cam) =>
    app.ev(async (cam) => {
      const S = window.__streetlab;
      S.map.jumpTo(cam);
      await new Promise((r) => setTimeout(r, 700));
      const ls = [S.sim.layerDown, S.sim.layer, S.sim.layerUp];
      return { draws: ls.reduce((a, l) => a + l.stats.draws, 0), ...S.sim.layer.stats, mode: S.sim.layer.mode, vehicles: S.sim.stats.vehicles };
    }, cam);
  const near = await look({ center: doc.view.center, zoom: 18.5, pitch: 60, bearing: 20 });
  const far = await look({ center: doc.view.center, zoom: 15, pitch: 60, bearing: 20 });
  const top = await look({ center: doc.view.center, zoom: 14, pitch: 0, bearing: 0 });
  app.record('nah geneigt', near);
  app.record('weit geneigt', far);
  app.record('Draufsicht weit', top);
  for (const [name, r] of [['nah', near], ['weit', far], ['Draufsicht', top]]) expect(r.draws, `${name}: Zeichenaufrufe je Bild`).toBeLessThanOrEqual(30);
  expect(near.mode, 'gekippt').toBe('solid');
  expect(near.solid, 'nah: Körper').toBeGreaterThan(0);
  expect(near.culled, 'nah: außerhalb der Ansicht ausgelassen').toBeGreaterThan(near.solid + near.flat + near.box);
  expect(far.box + far.flat, 'weit: Symbole und Kästen').toBeGreaterThan(far.solid);
  expect(top.solid, 'Draufsicht: keine Körper').toBe(0);
  expect(top.box, 'weit draußen: Kästen').toBeGreaterThan(0);
});

test('Heap bleibt über 2 min Simulation stabil', { timeout: 300000 }, async ({ page, app, expect }) => {
  const doc = synthDoc(600);
  await simOn(app, doc, 1500);
  await app.ev((c) => {
    const S = window.__streetlab;
    S.map.jumpTo({ center: c, zoom: 16.5, pitch: 60, bearing: 30 });
    S.sim.speed = 10;
  }, doc.view.center);
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    return (await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576;
  };
  await new Promise((r) => setTimeout(r, 15000));
  const h0 = await heap();
  const pts = [];
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 30000));
    pts.push(await heap());
  }
  await cdp.detach();
  app.record('Heap (MB) nach 15 s und je 30 s', [h0, ...pts].map((x) => x.toFixed(1)).join(' → '));
  const vehicles = await app.ev(() => window.__streetlab.sim.stats.vehicles);
  app.record('Fahrzeuge am Ende', vehicles);
  // ± 10 %, mindestens 8 MB Spielraum (Speicherbereinigung, Kacheln)
  expect(pts[3], 'Heap am Ende (MB)').toBeLessThan(h0 * 1.1 + 8);
});

test('3D-Gebäude: an, automatisch, aus; erst ab Zoom 15; Qualität blendet nur „automatisch“ aus', { timeout: 120000 }, async ({ page, app, expect }) => {
  await app.setProject(synthDoc(100));
  await page.click('#panel [data-action=buildings]');
  await expect.poll(() => app.ev(() => window.__streetlab.map.getLayer('buildings-3d')?.type === 'fill-extrusion'), { message: '3D an' });
  const layer = await app.ev(() => {
    const m = window.__streetlab.map;
    return { minzoom: m.getLayer('buildings-3d').minzoom, filter: JSON.stringify(m.getFilter('buildings-3d')), mode: window.__streetlab.buildings.mode };
  });
  expect(layer.minzoom, 'erst ab Zoom 15').toBe(15);
  expect(layer.filter, 'nur Kacheln ab Stufe 15').toContain('["zoom"],15');
  expect(layer.mode, 'Standard: automatisch').toBe('auto');
  const vis = () => app.ev(() => window.__streetlab.map.getLayoutProperty('buildings-3d', 'visibility') ?? 'visible');
  // schwache Bildrate (Stufe 4): automatisch ausgeblendet, danach wieder da
  await app.ev(() => window.__streetlab.quality.set(4));
  expect(await vis(), 'automatisch: bei schwacher Bildrate aus').toBe('none');
  expect(await page.locator('#panel [data-notice=quality]').count(), 'Hinweis vereinfachte Darstellung').toBe(1);
  await app.ev(() => window.__streetlab.quality.set(0));
  expect(await vis(), 'wieder an').toBe('visible');
  // „Immer“: Qualität lässt die Gebäude stehen
  await page.click('#panel [data-action=buildings-mode] [data-value=on]');
  expect(await app.ev(() => [window.__streetlab.buildings.mode, localStorage.getItem('streetlab.buildings.auto')]), 'Immer gespeichert').toEqual(['on', '0']);
  await app.ev(() => window.__streetlab.quality.set(4));
  expect(await vis(), 'Immer: bleibt sichtbar').toBe('visible');
  await app.ev(() => window.__streetlab.quality.set(0));
  await page.click('#panel [data-action=buildings-mode] [data-value=auto]');
  expect(await app.ev(() => window.__streetlab.buildings.mode), 'zurück auf automatisch').toBe('auto');
  await page.click('#panel [data-action=buildings]');
  await expect.poll(() => app.ev(() => !window.__streetlab.map.getLayer('buildings-3d')), { message: 'aus' });
  expect(await page.locator('#panel [data-action=buildings-mode]').count(), 'Modus nur wenn an').toBe(0);
});

test('Kachelmasken bei Bedarf: gleiches Bild wie sofort gezeichnet', { timeout: 120000 }, async ({ page, app, expect }) => {
  const doc = synthDoc(300);
  await app.setProject(doc);
  for (const cam of [{ zoom: 17.5, pitch: 0, bearing: 0 }, { zoom: 17, pitch: 60, bearing: 30 }]) {
    await app.ev((cam) => void window.__streetlab.map.jumpTo(cam), cam);
    await app.settled();
    const shot = async (on) => {
      await app.ev((on) => {
        const m = window.__streetlab.map;
        m.painter.lazyMasks(on);
        m.triggerRepaint();
      }, on);
      await new Promise((r) => setTimeout(r, 400));
      return (await page.screenshot({ clip: { x: 0, y: 0, width: 800, height: 700 } })).toString('base64');
    };
    const lazy = await shot(true), eager = await shot(false);
    await app.ev(() => window.__streetlab.map.painter.lazyMasks(true));
    expect(lazy === eager, `Pitch ${cam.pitch}: Bilder gleich`).toBe(true);
  }
});
