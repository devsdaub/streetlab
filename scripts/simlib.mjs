// Gemeinsame Helfer der Simulationstests: Kern bündeln, Szenen und Raster bauen.
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { ll } from './scenes.mjs';
mkdirSync('scripts/.build', { recursive: true });
execSync('npx --yes esbuild src/render.ts src/network.ts src/sim.ts src/simsignal.ts src/simdemand.ts src/simframe.ts src/core/legacy.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error', { stdio: 'inherit' });
export const { RoadRenderer } = await import('./.build/render.js');
export const { buildNetwork } = await import('./.build/network.js');
export const S = await import('./.build/sim.js');
export const Sig = await import('./.build/simsignal.js');
export const Dem = await import('./.build/simdemand.js');
export const Frame = await import('./.build/simframe.js');
export const { legacyView } = await import('./.build/core/legacy.js');

/** Projekt (altes Format) → Spurnetz wie im Browser: erst Straßennetz mit Knoten-IDs */
export function viewOf(p) {
  return p.net ? p : { ...p, ...legacyView(p) };
}
export function networkOf(p) {
  const v = viewOf(p);
  const built = new RoadRenderer().build(v.roads, v.junctions ?? {});
  return buildNetwork(v, built.junctions);
}

let n = 0;
const St = (type, width, dir = 1) => ({ id: 'g' + n++, type, width, dir, lineRight: 'auto' });
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
/**
 * Raster aus N×N Straßen im Abstand D: jede vierte Straße vierstreifig mit Ampeln an den
 * Kreuzungen untereinander, sonst zweistreifig mit rechts vor links.
 */
export function grid(N = 16, D = 100) {
  const roads = [], junctions = {};
  const big = (i) => i % 4 === 1;
  const prof = (i) => (big(i)
    ? [St('sidewalk', 2.5), St('drive', 3.25, -1), St('drive', 3.25, -1), St('drive', 3.25, 1), St('drive', 3.25, 1), St('sidewalk', 2.5)]
    : [St('sidewalk', 2.5), St('drive', 3.25, -1), St('drive', 3.25, 1), St('sidewalk', 2.5)]);
  for (let i = 0; i < N; i++) {
    roads.push({ id: 'h' + i, name: 'Ost-West ' + i, profile: prof(i), points: Array.from({ length: N + 2 }, (_, j) => ll((j - 1) * D, i * D)) });
    roads.push({ id: 'v' + i, name: 'Nord-Süd ' + i, profile: prof(i), points: Array.from({ length: N + 2 }, (_, j) => ll(i * D, (j - 1) * D)) });
  }
  for (let i = 0; i < N; i++)
    for (let j = 0; j < N; j++) {
      const ctl = big(i) && big(j) ? 'signals' : big(i) || big(j) ? 'priority' : 'stoplines';
      junctions[key(ll(i * D, j * D))] = { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: false, stopLines: true, control: ctl, rbRadius: 15, rbLane: 6.5 };
    }
  return { version: 1, name: `Raster ${N}×${N}`, roads, junctions };
}
