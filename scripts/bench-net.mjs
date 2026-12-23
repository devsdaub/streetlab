// Leistungsmessung des Kerns an einem synthetischen Raster mit 5.000 Straßenzügen:
// Laden (Datei lesen, umrechnen, Index, Ableitung), Eigenschaft ändern, Punkt ziehen, Rückgängig —
// jeweils mit Teil-Neuberechnung der Darstellung.
// Ziele: Laden < 2 s, jede Änderung (Kern + Darstellung) < 50 ms.
// Aufruf: node scripts/bench-net.mjs [rasterbreite=50]
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync('npx --yes esbuild src/core/net.ts src/core/format.ts src/store.ts src/render.ts src/model.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error', { stdio: 'inherit' });
const N = await import('./.build/core/net.js');
const F = await import('./.build/core/format.js');
const { Store } = await import('./.build/store.js');
const { RoadRenderer } = await import('./.build/render.js');

const G = +(process.argv[2] ?? 50);
const O = [9.1706, 48.7795], M = 111320, kx = Math.cos((O[1] * Math.PI) / 180);
const ll = (x, y) => [O[0] + x / (M * kx), O[1] + y / M];
let sid = 0;
const S = (type, width, dir = 1, extra = {}) => ({ id: 's' + sid++, type, width, dir, lineRight: 'auto', ...extra });
const prof = () => [S('sidewalk', 2.5), S('green', 2, 1, { planting: 'trees' }), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('parking', 2), S('sidewalk', 2.5)];

// Raster: G+1 Spalten × G Zeilen Knoten, waagrecht und senkrecht verbunden
const D = 110;
const net = { nodes: {}, corridors: {} };
const nid = (i, j) => `n${i}_${j}`;
for (let i = 0; i <= G; i++) for (let j = 0; j < G; j++) net.nodes[nid(i, j)] = { id: nid(i, j), pos: ll(i * D, j * D) };
let cid = 0;
const add = (a, b, name) => {
  const id = `c${cid++}`;
  const [p, q] = [net.nodes[a].pos, net.nodes[b].pos];
  // ein Stützpunkt in der Mitte, leicht versetzt
  net.corridors[id] = { id, name, a, b, shape: [[(p[0] + q[0]) / 2 + 1e-6, (p[1] + q[1]) / 2 + 1e-6]], cross: [{ at: 0, profile: prof() }], smooth: true };
};
for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) add(nid(i, j), nid(i + 1, j), `Querstraße ${j}`);
for (let i = 0; i <= G; i++) for (let j = 0; j < G - 1; j++) add(nid(i, j), nid(i, j + 1), `Längsstraße ${i}`);
const doc = { format: 'streetlab', schema: F.SCHEMA, name: 'Raster', net };
const text = JSON.stringify(doc);
console.log(`Raster: ${Object.keys(net.corridors).length} Straßenzüge, ${Object.keys(net.nodes).length} Knoten, Datei ${(text.length / 1e6).toFixed(1)} MB`);

const results = [];
const measure = (what, fn, goal) => {
  const t0 = performance.now();
  const r = fn();
  const ms = performance.now() - t0;
  results.push({ what, ms, goal });
  return r;
};
const opts = { style: 'de', traffic: false };
const R = new RoadRenderer();
const render = () => R.build(store.project.roads, store.project.junctions, true, { ...opts, links: store.project.stripLinks });

// ---- Laden
let store;
measure('Laden (lesen, umrechnen, Index, Ableitung)', () => (store = Store.memory(text)), 2000);
const fullBuilt = measure('Darstellung erstmals vollständig aufbauen', () => render(), null);
const count = (b) => b.surfaces.features.length + b.markings.features.length + b.decor.features.length;
console.log(`  ${count(fullBuilt)} Flächen in der Darstellung`);
measure('Darstellung ohne Änderung erneut', () => render(), 50);

// ---- Eigenschaft ändern (Name, dann Querschnitt einer Straße)
const target = 'c1234';
measure('Eigenschaft ändern: Kern', () => store.edit((n) => N.setCorridorProps(n, target, { speed: 30 }), { reason: 'props' }), 50);
measure('Eigenschaft ändern: Darstellung', () => render(), 50);
measure('Querschnitt ändern: Kern', () => store.editCorridor(target, (c) => (c.cross[0].profile[3].width = 3.5)), 50);
measure('Querschnitt ändern: Darstellung', () => render(), 50);

// ---- Punkt ziehen: Knoten mit vier Armen, 20 Bewegungen als ein Schritt
const node = 'n25_25';
const p0 = store.project.net.nodes[node].pos.slice();
const drag = [];
for (let i = 1; i <= 20; i++) {
  const t0 = performance.now();
  store.edit((n) => N.moveNode(n, node, [p0[0] + i * 2e-6, p0[1] + i * 1e-6]), { reason: 'geometry', merge: 'drag:bench' });
  const t1 = performance.now();
  render();
  drag.push([t1 - t0, performance.now() - t1]);
}
const worst = (k) => Math.max(...drag.slice(1).map((d) => d[k]));
results.push({ what: 'Punkt ziehen: Kern je Bewegung (schlechteste)', ms: worst(0), goal: 50 });
results.push({ what: 'Punkt ziehen: Darstellung je Bewegung (schlechteste)', ms: worst(1), goal: 50 });

// ---- Rückgängig
measure('Rückgängig (Ziehen): Kern', () => store.undo(), 50);
measure('Rückgängig: Darstellung', () => render(), 50);
const back = store.project.net.nodes[node].pos;
const okBack = back[0] === p0[0] && back[1] === p0[1];

// ---- Speichern (Datei-Inhalt)
measure('Speichern: Datei-Inhalt erzeugen', () => F.serialize(store.doc()), 500);

let missed = 0;
for (const r of results) {
  const bad = r.goal !== null && r.ms > r.goal;
  if (bad) missed++;
  console.log(`${bad ? 'ZU LANGSAM' : 'ok        '} ${r.what}: ${r.ms.toFixed(1)} ms${r.goal !== null ? ` (Ziel < ${r.goal} ms)` : ''}`);
}
console.log(okBack ? 'ok         Rückgängig stellt die Lage exakt wieder her' : 'FEHLER     Rückgängig: Lage weicht ab');
console.log(missed || !okBack ? `\n${missed} Ziele verfehlt` : '\nalle Ziele erreicht');
process.exit(missed || !okBack ? 1 : 0);
