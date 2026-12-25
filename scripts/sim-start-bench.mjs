// Simulationsstart großer Netze ohne Browser: Darstellung (Topologie), Kreuzungsdaten, Spurnetz,
// Simulation, Fahrzeuge verteilen, Schritte. Aufruf: node scripts/sim-start-bench.mjs [s3k,osm10k,…]
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { synthDoc, osmDoc } from './perfnet.mjs';
mkdirSync('scripts/.build/ssb', { recursive: true });
execSync('npx --yes esbuild src/store.ts src/render.ts src/network.ts src/sim.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build/ssb --log-level=error', { stdio: 'inherit' });
const { Store } = await import('./.build/ssb/store.js');
const { RoadRenderer } = await import('./.build/ssb/render.js');
const { buildNetwork } = await import('./.build/ssb/network.js');
const { Simulation } = await import('./.build/ssb/sim.js');

const nets = (process.argv[2] ?? 's3k,osm10k').split(',');
const vehicles = +(process.env.VEHICLES ?? 3000);
for (const name of nets) {
  const m = name.match(/^(s|osm)(\d+)(k?)$/);
  const n = +m[2] * (m[3] ? 1000 : 1);
  const doc = m[1] === 's' ? synthDoc(n) : await osmDoc(n);
  const t = {};
  let t0 = performance.now();
  const store = Store.memory(JSON.stringify(doc));
  t.load = performance.now() - t0;
  const R = new RoadRenderer();
  R.setView?.('none');
  t0 = performance.now();
  const built = R.build(store.project.roads, store.project.junctions, true, { style: 'de', traffic: false, links: store.project.stripLinks });
  t.topology = performance.now() - t0;
  t0 = performance.now();
  const size = built.junctions.size; // alle Kreuzungsdaten
  t.junctions = performance.now() - t0;
  t0 = performance.now();
  const net = buildNetwork(store.project, built.junctions);
  t.network = performance.now() - t0;
  t0 = performance.now();
  const sim = new Simulation(net, { flow: 300, profile: null });
  t.sim = performance.now() - t0;
  t0 = performance.now();
  sim.populate(vehicles);
  t.populate = performance.now() - t0;
  t0 = performance.now();
  for (let i = 0; i < 50; i++) sim.step(0.1);
  t.step = (performance.now() - t0) / 50;
  const f = (x) => x.toFixed(0).padStart(6);
  console.log(`${name.padEnd(7)} ${Object.keys(doc.net.corridors).length} Züge, ${size} Kreuzungsdaten, ${net.edges.length} Kanten, ${net.conns.length} Verb., ${sim.vehicles.length} Fz | Laden ${f(t.load)} Topologie ${f(t.topology)} Kreuzungen ${f(t.junctions)} Spurnetz ${f(t.network)} Sim ${f(t.sim)} Verteilen ${f(t.populate)} ms | Schritt ${t.step.toFixed(1)} ms`);
}
process.exit(0);
