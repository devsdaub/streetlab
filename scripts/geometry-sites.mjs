// Vier Problemstellen in Stuttgart (Tunnelportale, niveaufreie Knoten, Richtungsfahrbahnen):
// Fixtures, Bereiche, Blickpunkte und der Import über die Oberfläche. Genutzt von
// geometry-test.mjs, e2e/geometry.test.mjs und geometry-shots.mjs.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** box = Lasso (west, süd, ost, nord); look = Blickpunkte [lon, lat, zoom, bearing] */
export const SITES = {
  heslach: { file: 'osm-heslach.json', label: 'Burgstallstraße/B 14, Viereichenhau- und Heslacher Tunnel', box: [9.1416, 48.7525, 9.1484, 48.7565], look: [9.14475, 48.75448, 18.3, 70] },
  vaihingen: { file: 'osm-vaihingen.json', label: 'Universitätsstraße/B 14 (Betteleichen)', box: [9.1098, 48.7444, 9.1162, 48.7488], look: [9.1130, 48.7466, 18, 0] },
  kaltental: { file: 'osm-kaltental.json', label: 'Böblinger Straße Kaltental', box: [9.1284, 48.7390, 9.1322, 48.7414], look: [9.1303, 48.7402, 18.4, 30] },
  schattenring: { file: 'osm-schattenring.json', label: 'Schattenring/B 14', box: [9.1130, 48.7560, 9.1210, 48.7605], look: [9.1168, 48.7583, 17.4, 0] },
};

export const siteData = (name) => JSON.parse(readFileSync(join(DIR, SITES[name].file), 'utf8'));

/** Overpass aus dem Fixture, fester Zufall im Rechner (wie e2e/osm-b14.test.mjs) */
export async function setupOverpass(page, app, idx, name, { hashSeed, overpass, boxOfQuery }) {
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

/** Rechteck als Lasso umfahren und übernehmen; gibt das Netz zurück */
export async function importBox(app, [w, s, e, n], xy) {
  const [a0, b0] = xy([w, s]), [a1, b1] = xy([e, n]);
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z, pitch: 0, bearing: 0 }), [[(w + e) / 2, (s + n) / 2], 15.2]);
  await app.settled();
  await app.tool('import');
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
  await app.tool('select');
  await app.settled();
  return (await app.project()).net;
}
