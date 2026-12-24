// Wegewahl ohne Browser: Fahrzeuge erreichen ihre Ziele, wählen den schnellsten Weg, ordnen sich
// rechtzeitig ein, planen im Stau neu und es entsteht kein dauerhafter Stillstand.
// Aufruf: node scripts/sim-routing.mjs
import { scenes } from './scenes.mjs';
import { grid, networkOf, S, Dem } from './simlib.mjs';

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));

// ---- 1. Ziele erreichen: Raster 6×6, 20 min ----
{
  const sim = new S.Simulation(networkOf(grid(6, 100)), { flow: 150 });
  for (let i = 0; i < 12000; i++) sim.step(0.1);
  const c = sim.counters, st = sim.stats();
  const share = c.atDest / Math.max(1, c.atDest + c.offDest);
  check(st.arrived > 800, `Raster 6×6: ${st.arrived} Fahrten beendet`);
  check(share > 0.97, `am gewählten Ziel angekommen: ${(share * 100).toFixed(1)} % (${c.offDest} anderswo)`);
  check(c.laneChanges > 50, `Spurwechsel: ${c.laneChanges}`);
  const wrong = c.wrongLane / Math.max(1, st.arrived);
  check(wrong < 0.05, `falsche Spur an der Haltlinie: ${(wrong * 100).toFixed(1)} % der Fahrten`);
  // Ziele über alle Zufahrten verteilt, keine Fahrt endet an ihrer eigenen Zufahrt
  const entries = sim.entries();
  check(entries.length === 24 && entries.every((e) => e.entered > 5), `alle ${entries.length} Zufahrten speisen ein (min. ${Math.min(...entries.map((e) => e.entered))})`);
}

// ---- 2. Schnellster Weg: zwei Wege von West nach Ost, der kürzere ist langsam ----
{
  const ll = (x, y) => [9.1706 + x / (111320 * Math.cos((48.7795 * Math.PI) / 180)), 48.7795 + y / 111320];
  let n = 0;
  const St = (type, width, dir = 1) => ({ id: 'r' + n++, type, width, dir, lineRight: 'auto' });
  const prof = () => [St('sidewalk', 2), St('drive', 3.25, -1), St('drive', 3.25, 1), St('sidewalk', 2)];
  const road = (id, pts, speed) => ({ id, name: id, profile: prof(), points: pts.map(([x, y]) => ll(x, y)), speed });
  const build = (slowDirect) => ({
    version: 1, name: 'Zwei Wege',
    roads: [
      road('west', [[-150, 0], [0, 0]], 50),
      road('direkt', [[0, 0], [300, 0]], slowDirect ? 10 : 50),
      road('bogen', [[0, 0], [0, 120], [300, 120], [300, 0]], 50),
      road('ost', [[300, 0], [450, 0]], 50),
    ],
  });
  for (const slow of [false, true]) {
    const sim = new S.Simulation(networkOf(build(slow)), { flow: 200 });
    let direct = 0, detour = 0;
    const net = sim.net;
    const roadOf = (i) => net.edges[i].roadId;
    for (let i = 0; i < 6000; i++) {
      sim.step(0.1);
      if (i % 20) continue;
      for (const v of sim.vehicles)
        if (v.route && v.ri === 0 && roadOf(v.route[0]) === 'west' && roadOf(v.route[v.route.length - 1]) === 'ost' && !v.counted) {
          v.counted = true;
          if ([...v.route].some((e) => roadOf(e) === 'bogen')) detour++;
          else direct++;
        }
    }
    const share = detour / Math.max(1, detour + direct);
    if (slow) check(share > 0.9, `direkte Straße mit 10 km/h: ${(share * 100).toFixed(0)} % nehmen den Bogen (${direct + detour} Fahrten West→Ost)`);
    else check(share < 0.1, `beide 50 km/h: ${(share * 100).toFixed(0)} % nehmen den längeren Bogen`);
  }
}

// ---- 3. Überlast: Neuplanung im Stau, Verkehr fließt weiter ----
{
  const sim = new S.Simulation(networkOf(grid(8, 100)), { flow: 320 });
  let last = 0, minFlow = Infinity;
  for (let m = 1; m <= 20; m++) {
    for (let i = 0; i < 600; i++) sim.step(0.1);
    const a = sim.stats().arrived;
    if (m > 5) minFlow = Math.min(minFlow, a - last);
    last = a;
  }
  check(sim.counters.replans > 20, `Neuplanung im Stau: ${sim.counters.replans} Fahrzeuge auf anderem Weg`);
  check(minFlow > 30, `bei Überlast kein Stillstand: mindestens ${minFlow} Ankünfte je Minute`);
}

// ---- 4. kein Hänger: normale Last, niemand steht länger als 3 min ----
{
  const sim = new S.Simulation(networkOf(grid(8, 100)), { flow: 150 });
  const still = new Map();
  let worst = 0;
  for (let i = 0; i < 12000; i++) {
    sim.step(0.1);
    if (i % 10) continue;
    for (const v of sim.vehicles) {
      if (v.v > 0.1) { still.delete(v); continue; }
      if (!still.has(v)) still.set(v, sim.time);
      worst = Math.max(worst, sim.time - still.get(v));
    }
  }
  check(worst < 180, `Raster 8×8, 20 min: längster Stillstand ${worst.toFixed(0)} s`);
}

// ---- 5. Szenen mit Kreisverkehr, Straßenbahn, versetzten Einmündungen: Ziele erreichbar ----
for (const name of ['style', 'stress', 'assets']) {
  const p = structuredClone(scenes[name]);
  const sim = new S.Simulation(networkOf(p));
  for (let i = 0; i < 6000; i++) sim.step(0.1);
  const c = sim.counters;
  const share = c.atDest / Math.max(1, c.atDest + c.offDest);
  check(share > 0.95 && sim.stats().arrived > 50, `${name}: ${sim.stats().arrived} angekommen, ${(share * 100).toFixed(0)} % am Ziel`);
}
void Dem;
process.exit(failed ? 1 : 0);
