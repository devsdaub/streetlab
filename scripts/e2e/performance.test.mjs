// Leistung: Bearbeiten baut nur Betroffenes neu, große Netze öffnen zügig, nur die Umgebung der
// Ansicht wird gebaut, weit draußen zeigt die Übersicht. Zeitgrenzen großzügig (Rechner verschieden).
import { test } from './lib.mjs';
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
