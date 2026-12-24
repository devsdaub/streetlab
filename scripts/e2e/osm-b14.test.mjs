// B 14 am Schattenring bis zum Gäubahntunnel über die Oberfläche übernehmen (Fixtures osm-b14-*):
// keine Gehwege auf Schnellstraße und Kraftfahrstraße, Rampen angeschlossen, Tunnelportale ohne
// Gabel, Darstellung fehlerfrei, gleiche Topologie bei versetztem Lasso.
import { hashSeed, test, xy } from './lib.mjs';
import { indexData, overpass, boxOfQuery } from '../overpass-emu.mjs';
import { B14_BOX, b14Data, looseEnds, noWalkWays, portalFaults, sidewalksWhereNone, topology, topologyDiff } from '../osm-b14.mjs';

const data = b14Data();
const idx = indexData(data);
const NONE = noWalkWays(data);

/** Overpass aus den B14-Fixtures, fester Zufall im Rechner */
async function setup(page, app, name) {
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
  app.net.onOverpass = (route) => {
    const box = boxOfQuery(route.request().postData());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(box ? overpass(idx, box) : { elements: [] }) });
  };
  await app.ev(() => (window.__streetlab.fastOverpass = true));
}

/** Rechteck (Länge/Breite) um (dx, dy) m versetzt als Lasso umfahren und übernehmen */
async function importBox(app, [w, s, e, n], dx = 0, dy = 0) {
  const [x0, y0] = xy([w, s]), [x1, y1] = xy([e, n]);
  const [a0, b0, a1, b1] = [x0 + dx, y0 + dy, x1 + dx, y1 + dy];
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [[(w + e) / 2 + dx / 73500, (s + n) / 2 + dy / 111320], 15.2]);
  await app.settled();
  await app.tool('import');
  // Umlauf mit Zwischenpunkten (das Lasso vereinfacht auf die Ecken)
  const ring = [];
  const edge = (p, q) => {
    for (let k = 0; k < 12; k++) ring.push([p[0] + ((q[0] - p[0]) * k) / 12, p[1] + ((q[1] - p[1]) * k) / 12]);
  };
  edge([a0, b0], [a1, b0]);
  edge([a1, b0], [a1, b1]);
  edge([a1, b1], [a0, b1]);
  edge([a0, b1], [a0, b0]);
  ring.push([a0, b0]);
  const { page } = app;
  const pts = [];
  for (const [x, y] of ring) pts.push(await app.px(x, y));
  await page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
  await page.mouse.down();
  for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 2 });
  await page.mouse.up();
  await page.waitForSelector('[data-dialog="osm-import"]', { timeout: 5000 });
  await page.click('[data-action="osm-run"]');
  await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 120000 });
  await app.page.waitForFunction(() => !window.__streetlab.importer.busy, null, { timeout: 60000, polling: 50 });
  await app.settled();
  return (await app.project()).net;
}

test('Import B 14 Schattenring: keine Gehwege auf B 14 und Schattenring, Rampen angeschlossen, Portal ohne Gabel', { timeout: 240000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'b14');
  const net = await importBox(app, B14_BOX);
  expect(Object.keys(net.corridors).length, 'Straßenzüge übernommen').toBeGreaterThan(40);
  expect(sidewalksWhereNone(net, NONE), 'Gehwege auf Schnellstraße, Rampen, Kraftfahrstraße').toEqual([]);
  expect(looseEnds(net, B14_BOX), 'lose Enden neben einer Fahrbahn').toEqual([]);
  expect(portalFaults(net, B14_BOX), 'Tunnelportale').toEqual([]);
  // B 14 bleibt in zwei Richtungsfahrbahnen (Rampen dazwischen)
  const b14 = Object.values(net.corridors).filter((c) => c.name === 'B 14');
  expect(b14.filter((c) => c.cross.some((x) => x.profile.some((s) => s.type === 'median'))).length, 'B 14 ohne Mittelstreifen').toBe(0);
  expect((await app.checkNet()).slice(0, 5), 'Netz-Invarianten').toEqual([]);
  const { errs } = await app.checkRender();
  expect(errs.slice(0, 5), 'Darstellungsregeln').toEqual([]);
  app.record('b14', { straßenzüge: Object.keys(net.corridors).length });
});

test('Import B 14 Schattenring: versetztes Lasso ergibt dieselbe Topologie', { timeout: 300000 }, async ({ page, app, expect }) => {
  await setup(page, app, 'b14-versatz');
  const inner = [B14_BOX[0] + 0.0015, B14_BOX[1] + 0.0009, B14_BOX[2] - 0.0015, B14_BOX[3] - 0.0009];
  const ref = topology(await importBox(app, B14_BOX), data, inner);
  expect(ref.length, 'Straßenzüge im Innenbereich').toBeGreaterThan(20);
  await app.undo();
  expect((await app.counts()).corridors, 'Rückgängig leert').toBe(0);
  const moved = await importBox(app, B14_BOX, 40, -30);
  expect(topologyDiff(ref, topology(moved, data, inner)), 'Topologie bei 40/−30 m Versatz').toEqual([]);
  expect((await app.checkNet()).slice(0, 5), 'Netz-Invarianten').toEqual([]);
});
