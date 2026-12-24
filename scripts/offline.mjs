// Keine echten Abrufe in Tests: Luftbild-Kacheln als erzeugtes Bild, Schriften leer, Ortssuche aus Fixture,
// Gebäude-Kacheln leer.
import { deflateSync } from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

/** Luftbild-artige Kachel: Grün- und Dachflächen, feste Saat je Kachel */
function tile(seed) {
  const W = 256;
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const blocks = Array.from({ length: 10 }, () => ({ x: rnd() * W, y: rnd() * W, w: 30 + rnd() * 70, h: 30 + rnd() * 70, c: rnd() < 0.5 ? [86, 104, 62] : [150, 120, 104] }));
  const raw = Buffer.alloc((W * 3 + 1) * W);
  for (let y = 0; y < W; y++) {
    raw[y * (W * 3 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      let c = [112, 112, 104];
      for (const b of blocks) if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) c = b.c;
      const n = (((x * 7 + y * 13) ^ (x * y)) & 15) - 8;
      const o = y * (W * 3 + 1) + 1 + x * 3;
      raw[o] = Math.max(0, Math.min(255, c[0] + n));
      raw[o + 1] = Math.max(0, Math.min(255, c[1] + n));
      raw[o + 2] = Math.max(0, Math.min(255, c[2] + n));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(W, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const tiles = Array.from({ length: 4 }, (_, i) => tile(i + 7));
const TILE_HOSTS = /arcgisonline\.com|lgl-bw\.de|wms\.nrw\.de|geoservices\.bayern\.de|tile\.openstreetmap\.org/;

/**
 * Alle Fremdabrufe der Seite abfangen. `places`: Antwort der Ortssuche (Nominatim-Format).
 * Gibt die Liste der abgefangenen Ortssuchen zurück.
 */
export async function offline(page, { places = [] } = {}) {
  const searches = [];
  let n = 0;
  await page.route(TILE_HOSTS, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: tiles[n++ % tiles.length] }));
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  // 3D-Gebäude (OpenFreeMap): leere Kacheln, falls ein Test sie einschaltet
  await page.route(/tiles\.openfreemap\.org/, (route) =>
    /\/\d+\/\d+\/\d+\.pbf$/.test(route.request().url())
      ? route.fulfill({ status: 204, body: '' })
      : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/planet/offline/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 }) }),
  );
  await page.route(/nominatim\.openstreetmap\.org/, (route) => {
    searches.push(new URL(route.request().url()).searchParams.get('q'));
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(places) });
  });
  return searches;
}
