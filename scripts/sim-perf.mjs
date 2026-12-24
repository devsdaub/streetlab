// Leistung der Simulation ohne Browser: Raster 16×16 (256 Kreuzungen) mit 5.000 Fahrzeugen —
// Zeit je Schritt (0,1 s) und je Bild; dazu Zeitraffer-Reserve. Grenzen großzügig (Rechner
// unterschiedlich schnell): 1× braucht 10 Schritte je Sekunde. Aufruf: node scripts/sim-perf.mjs
import { scenes } from './scenes.mjs';
import { grid, networkOf, S, Frame } from './simlib.mjs';

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const target = +(process.env.VEHICLES ?? 5000);

let t = performance.now();
const net = networkOf(grid(16, 100));
const tNet = performance.now() - t;
t = performance.now();
const sim = new S.Simulation(net, { flow: 900, profile: null });
const tSim = performance.now() - t;
console.log(`Netz: ${net.edges.length} Kanten, ${net.conns.length} Verbindungen in ${tNet.toFixed(0)} ms, Simulation aufgebaut in ${tSim.toFixed(0)} ms`);
t = performance.now();
let placed = sim.populate(target);
for (let k = 0; k < 5 && sim.vehicles.length < target; k++) placed += sim.populate(target - sim.vehicles.length);
console.log(`${sim.vehicles.length} Fahrzeuge verteilt in ${(performance.now() - t).toFixed(0)} ms`);
check(sim.vehicles.length >= target * 0.95, `mindestens ${Math.round(target * 0.95)} Fahrzeuge im Netz (${sim.vehicles.length})`);

// warmlaufen, dann messen
for (let i = 0; i < 50; i++) sim.step(0.1);
const times = [];
let frameMs = 0, frames = 0, buf;
for (let i = 0; i < 300; i++) {
  const t0 = performance.now();
  sim.step(0.1);
  times.push(performance.now() - t0);
  if (i % 10 === 0) {
    const f0 = performance.now();
    buf = Frame.writeFrame(sim, net.toLngLat([0, 0]), buf).buf;
    frameMs += performance.now() - f0;
    frames++;
  }
}
times.sort((a, b) => a - b);
const mean = times.reduce((a, b) => a + b, 0) / times.length;
const p95 = times[Math.floor(times.length * 0.95)];
const st = sim.stats();
console.log(`${st.vehicles} Fahrzeuge, ⌀ ${(st.meanSpeed * 3.6).toFixed(0)} km/h: ⌀ ${mean.toFixed(1)} ms je Schritt (95 % unter ${p95.toFixed(1)} ms), Bild ${(frameMs / frames).toFixed(1)} ms`);
check(mean < 40, `1× braucht ${(mean * 10).toFixed(0)} ms Rechenzeit je Sekunde (Grenze 400 ms)`);
check(frameMs / frames < 15, `Bild für ${st.vehicles} Fahrzeuge in ${(frameMs / frames).toFixed(1)} ms`);
console.log(`Zeitraffer-Reserve bei ${st.vehicles} Fahrzeugen: etwa ${(1000 / (mean * 10)).toFixed(1)}×`);

// kleine Kreuzung: 60× muss gehen
{
  const s2 = new S.Simulation(networkOf(structuredClone(scenes.stress)), {});
  for (let i = 0; i < 600; i++) s2.step(0.1);
  const t0 = performance.now();
  for (let i = 0; i < 1200; i++) s2.step(0.1);
  const ms = (performance.now() - t0) / 1200;
  check(ms * 600 < 1000, `Kreuzung (${s2.vehicles.length} Fahrzeuge): 60× braucht ${(ms * 600).toFixed(0)} ms je Sekunde`);
}
process.exit(failed ? 1 : 0);
