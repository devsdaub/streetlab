// Große Netze für Leistungsmessungen: synthetisches Stadtraster und OSM-Ausschnitte, mehrfach
// versetzt aneinandergesetzt. Alles deterministisch (gleiche Größe → gleiche Datei).
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA = 3;
/** Ursprung (Stuttgart-Mitte) */
export const O = [9.1706, 48.7795];
const KX = Math.cos((O[1] * Math.PI) / 180);
export const ll = (x, y) => [O[0] + x / (111320 * KX), O[1] + y / 111320];

/** einfache Zufallsfolge mit festem Startwert */
const rng = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * Stadtraster mit etwa `target` Straßenzügen: Hauptstraßen (4 Fahrstreifen, Radweg, Baumreihe),
 * Sammelstraßen mit Parken, Wohnstraßen (Tempo 30, teils Einbahn), gekrümmte Züge, fehlende
 * Abschnitte (T-Kreuzungen, Sackgassen) und Querschnittswechsel.
 */
export function synthDoc(target, seed = 7) {
  const r = rng(seed);
  const G = Math.max(2, Math.round(Math.sqrt(target / 2)));
  let sid = 0;
  const S = (type, width, dir = 1, extra = {}) => ({ id: 's' + sid++, type, width, dir, lineRight: 'auto', ...extra });
  const arterial = () => [S('sidewalk', 3), S('bike', 1.8, -1), S('drive', 3.25, -1), S('drive', 3.25, -1), S('green', 3, 1, { planting: 'trees' }), S('drive', 3.25, 1), S('drive', 3.25, 1), S('bike', 1.8, 1), S('sidewalk', 3)];
  const collector = () => [S('sidewalk', 2.5), S('parking', 2), S('drive', 3.25, -1), S('drive', 3.25, 1), S('parking', 2), S('sidewalk', 2.5)];
  const collectorTrees = () => [S('sidewalk', 2.5), S('green', 2, 1, { planting: 'trees' }), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('parking', 2), S('sidewalk', 2.5)];
  const residential = () => [S('sidewalk', 2), S('drive', 3, -1), S('drive', 3, 1), S('sidewalk', 2)];
  const oneway = () => [S('sidewalk', 2), S('parking', 2), S('drive', 3.5, 1), S('sidewalk', 2)];
  const classOf = (line) => (line % 8 === 0 ? 'A' : line % 4 === 0 ? 'C' : line % 3 === 0 ? 'T' : 'R');
  const profileOf = (cls, k) => (cls === 'A' ? arterial() : cls === 'C' ? collector() : cls === 'T' ? collectorTrees() : k % 5 === 0 ? oneway() : residential());

  // Rasterlinien mit unregelmäßigem Abstand, Knoten leicht verschoben
  const D = 115;
  const xs = [0], ys = [0];
  for (let i = 1; i <= G; i++) xs.push(xs[i - 1] + D + (r() - 0.5) * 40);
  for (let j = 1; j <= G; j++) ys.push(ys[j - 1] + D + (r() - 0.5) * 40);
  const nodes = {}, corridors = {};
  const nid = (i, j) => `n${i}_${j}`;
  const P = {};
  for (let i = 0; i <= G; i++)
    for (let j = 0; j <= G; j++) {
      const p = [xs[i] + (r() - 0.5) * 12, ys[j] + (r() - 0.5) * 12];
      P[nid(i, j)] = p;
      nodes[nid(i, j)] = { id: nid(i, j), pos: ll(p[0], p[1]) };
    }
  let cid = 0;
  const add = (a, b, cls, line, k, name) => {
    const [p, q] = [P[a], P[b]];
    const id = `c${cid++}`;
    // Krümmung: jede dritte Linie geschwungen, sonst ein leicht versetzter Stützpunkt
    const bend = line % 3 === 1 ? (r() - 0.5) * 30 : (r() - 0.5) * 3;
    const n = line % 3 === 1 ? 3 : 1;
    const dx = q[0] - p[0], dy = q[1] - p[1], len = Math.hypot(dx, dy);
    const shape = [];
    for (let s = 1; s <= n; s++) {
      const t = s / (n + 1);
      const o = bend * Math.sin(Math.PI * t);
      shape.push(ll(p[0] + dx * t - (dy / len) * o, p[1] + dy * t + (dx / len) * o));
    }
    const cross = [{ at: 0, profile: profileOf(cls, k) }];
    // Querschnittswechsel: Wohnstraße bekommt auf halber Länge Parkstreifen
    if (cls === 'R' && k % 7 === 3) cross.push({ at: 0.5, profile: [S('sidewalk', 2), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('parking', 2), S('sidewalk', 2)] });
    const c = { id, name, a, b, shape, cross, smooth: true };
    if (cls === 'R') c.speed = 30;
    else if (cls === 'A') c.speed = 50;
    corridors[id] = c;
  };
  for (let j = 0; j <= G; j++)
    for (let i = 0; i < G; i++) {
      const cls = classOf(j);
      // in Wohnvierteln fehlt gelegentlich ein Abschnitt
      if (cls === 'R' && r() < 0.06) continue;
      add(nid(i, j), nid(i + 1, j), cls, j, i, `${cls === 'A' ? 'Hauptstraße' : 'Querstraße'} ${j}`);
    }
  for (let i = 0; i <= G; i++)
    for (let j = 0; j < G; j++) {
      const cls = classOf(i);
      if (cls === 'R' && r() < 0.06) continue;
      add(nid(i, j), nid(i, j + 1), cls, i, j, `${cls === 'A' ? 'Allee' : 'Längsstraße'} ${i}`);
    }
  // Zufahrten: Haupt- und Sammelstraßen laufen am Rand 80 m weiter (offene Enden für die Simulation)
  const stub = (from, dx, dy, line) => {
    const id = `z${from}${dx < 0 ? 'w' : dx > 0 ? 'o' : dy < 0 ? 's' : 'n'}`;
    const p = P[from];
    P[id] = [p[0] + dx, p[1] + dy];
    nodes[id] = { id, pos: ll(p[0] + dx, p[1] + dy) };
    add(from, id, classOf(line), line, 0, `Zufahrt ${line}`);
  };
  for (let k = 0; k <= G; k += 4) {
    stub(nid(0, k), -80, 0, k);
    stub(nid(G, k), 80, 0, k);
    stub(nid(k, 0), 0, -80, k);
    stub(nid(k, G), 0, 80, k);
  }
  // Knoten ohne Straßenzug entfernen
  const used = new Set();
  for (const c of Object.values(corridors)) used.add(c.a).add(c.b);
  for (const k of Object.keys(nodes)) if (!used.has(k)) delete nodes[k];
  const center = ll(xs[G] / 2, ys[G] / 2);
  return { format: 'streetlab', schema: SCHEMA, name: `Raster ${Object.keys(corridors).length}`, basemap: 'none', view: { center, zoom: 17 }, net: { nodes, corridors } };
}

/** Netz aus einem OSM-Ausschnitt wie beim Import in der App (Umrechnung, Netz, Nacharbeit) */
async function osmNet(fixture, bbox) {
  const out = join(ROOT, 'scripts', '.build', 'perfnet');
  mkdirSync(out, { recursive: true });
  const esbuild = await import('esbuild');
  await esbuild.build({
    entryPoints: [join(ROOT, 'src/osm.ts'), join(ROOT, 'src/core/net.ts'), join(ROOT, 'src/core/tidy.ts')],
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    outdir: out,
    logLevel: 'error',
  });
  const { osmToRoads } = await import(pathToFileURL(join(out, 'osm.js')).href);
  const N = await import(pathToFileURL(join(out, 'core', 'net.js')).href);
  const { tidyImport } = await import(pathToFileURL(join(out, 'core', 'tidy.js')).href);
  const res = osmToRoads(JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', fixture), 'utf8')), bbox);
  const net = N.fromProject({ version: 1, name: 'OSM', roads: res.roads, junctions: res.junctions });
  tidyImport(net, Object.keys(net.corridors));
  return net;
}

/**
 * OSM-Ausschnitt (Stuttgart-Mitte) so oft versetzt nebeneinander, bis etwa `target` Straßenzüge
 * erreicht sind. Die Kopien berühren sich nicht.
 */
export async function osmDoc(target, fixture = 'osm-stuttgart.json', bbox = [9.165, 48.776, 9.176, 48.783]) {
  const base = await osmNet(fixture, bbox);
  const per = Object.keys(base.corridors).length;
  const copies = Math.max(1, Math.round(target / per));
  const cols = Math.ceil(Math.sqrt(copies));
  const w = (bbox[2] - bbox[0]) * 1.05, h = (bbox[3] - bbox[1]) * 1.05;
  const nodes = {}, corridors = {};
  const mv = (p, dx, dy) => [p[0] + dx, p[1] + dy];
  for (let k = 0; k < copies; k++) {
    const dx = (k % cols) * w, dy = Math.floor(k / cols) * h;
    const pre = k ? `k${k}-` : '';
    for (const n of Object.values(base.nodes)) {
      const { osm: _o, ...rest } = n;
      nodes[pre + n.id] = { ...structuredClone(rest), id: pre + n.id, pos: mv(n.pos, dx, dy) };
    }
    for (const c of Object.values(base.corridors)) {
      const { osm: _o, ...rest } = structuredClone(c);
      corridors[pre + c.id] = { ...rest, id: pre + c.id, a: pre + c.a, b: pre + c.b, shape: c.shape.map((p) => mv(p, dx, dy)) };
    }
  }
  // Kreuzungseinstellungen verweisen auf Arme `Straßenzug:a|b` — Präfix nachziehen
  for (const n of Object.values(nodes)) {
    const pre = n.id.match(/^k\d+-/)?.[0];
    if (!pre || !n.junction) continue;
    n.junction = JSON.parse(JSON.stringify(n.junction).replace(/"([^"]+:[ab])"/g, (m, arm) => (corridors[pre + arm.slice(0, -2)] ? `"${pre}${arm}"` : m)));
  }
  const cx = bbox[0] + (bbox[2] - bbox[0]) / 2 + Math.floor((cols - 1) / 2) * w, cy = bbox[1] + (bbox[3] - bbox[1]) / 2 + Math.floor((Math.ceil(copies / cols) - 1) / 2) * h;
  return { format: 'streetlab', schema: SCHEMA, name: `OSM ×${copies}`, basemap: 'none', view: { center: [cx, cy], zoom: 17 }, net: { nodes, corridors } };
}
