// Varianten in Node: Durchfahrtsperre (Netz, Routing, Rad frei), Messlauf deterministisch,
// Zusammenfassung je Straßenzug, Vergleich, Dateiformat. Aufruf: node scripts/variant-test.mjs
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { ll } from './scenes.mjs';
mkdirSync('scripts/.build/variant', { recursive: true });
execSync(
  'npx --yes esbuild src/core/net.ts src/core/format.ts src/core/legacy.ts src/render.ts src/network.ts src/sim.ts src/variants.ts src/sumo.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build/variant --log-level=error',
  { stdio: 'inherit' },
);
const N = await import('./.build/variant/core/net.js');
const F = await import('./.build/variant/core/format.js');
const { legacyView } = await import('./.build/variant/core/legacy.js');
const { RoadRenderer } = await import('./.build/variant/render.js');
const { buildNetwork } = await import('./.build/variant/network.js');
const { Simulation } = await import('./.build/variant/sim.js');
const V = await import('./.build/variant/variants.js');
const { sumoFiles } = await import('./.build/variant/sumo.js');

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const json = (x) => JSON.stringify(x);

// ---- Szene: direkte Wohnstraße und längere Ausweichroute -----------------------------
//  W ── A ══ Lindenstraße ══ B ── O
//       │                    │
//       C ── Ausweichstraße ─ D
let n = 0;
const S = (type, width, dir = 1) => ({ id: `s${n++}`, type, width, dir, lineRight: 'auto' });
const withBike = () => [S('sidewalk', 2), S('bike', 1.8, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 1.8, 1), S('sidewalk', 2)];
const plain = () => [S('sidewalk', 2), S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2)];
const legacy = {
  version: 1,
  name: 'Superblock',
  roads: [
    { id: 'west', name: 'Weststraße', profile: withBike(), points: [ll(-250, 0), ll(0, 0)] },
    { id: 'linden', name: 'Lindenstraße', profile: withBike(), points: [ll(0, 0), ll(220, 0)] },
    { id: 'ost', name: 'Oststraße', profile: withBike(), points: [ll(220, 0), ll(470, 0)] },
    { id: 'ac', name: 'Ahornweg', profile: plain(), points: [ll(0, 0), ll(0, -230)] },
    { id: 'aus', name: 'Ausweichstraße', profile: plain(), points: [ll(0, -230), ll(220, -230)] },
    { id: 'db', name: 'Birkenweg', profile: plain(), points: [ll(220, -230), ll(220, 0)] },
  ],
};

const base = legacyView(structuredClone(legacy));
const net0 = base.net;

/** Projekt-Sicht aus einem Netz */
const viewOf = (net) => ({ name: 'x', net, ...N.toRoads(net) });
const networkOf = (net) => {
  const v = viewOf(net);
  const built = new RoadRenderer().build(v.roads, v.junctions);
  return { v, built, network: buildNetwork(v, built.junctions) };
};

// ---- 1. Netz: Sperre setzen, umrechnen, ableiten --------------------------------------
{
  const net = structuredClone(net0);
  N.setCorridorFilter(net, 'linden', true);
  check(json(net.corridors.linden.filters) === json([0.5]), 'Straßenzug sperren: ein Poller in der Mitte');
  N.setCorridorFilter(net, 'linden', false);
  check(net.corridors.linden.filters === undefined, 'Sperre aufheben: Feld entfällt');
  // Abschnitte: zweiter Abschnitt ab 60 %
  const k = N.addBoundary(net, 'linden', 0.6);
  N.setSectionFilter(net, 'linden', k, true);
  const f = net.corridors.linden.filters;
  check(f?.length === 1 && f[0] > 0.6 && f[0] < 1, `Abschnitt sperren: Poller im Abschnitt (${f})`);
  check(N.filtersIn(net.corridors.linden, 0).length === 0 && N.filtersIn(net.corridors.linden, k).length === 1, 'Poller dem Abschnitt zugeordnet');
  const road = N.deriveRoad(net, net.corridors.linden).road;
  check(road.filters?.length === 1 && road.filters[0].section === road.sections.length, 'abgeleitete Straße: Poller im letzten Abschnitt');
  const { network } = networkOf(net);
  const le = network.edges.filter((e) => e.roadId === 'linden');
  check(le.some((e) => e.noCar) && le.some((e) => !e.noCar), 'nur der gesperrte Abschnitt ist für Kfz gesperrt');
  // Umdrehen, Teilen, Zusammenfügen
  const at = f[0];
  N.reverseCorridor(net, 'linden');
  check(Math.abs(net.corridors.linden.filters[0] - (1 - at)) < 1e-9, 'Umdrehen spiegelt die Lage');
  N.reverseCorridor(net, 'linden');
  const node = N.splitCorridor(net, 'linden', 0.3);
  const second = Object.values(net.corridors).find((c) => c.a === node && c.id !== 'linden');
  check(!net.corridors.linden.filters && second?.filters?.length === 1, 'Teilen: Poller wandert in den zweiten Teil');
  const cut = N.joinAt(net, node, 'linden', second.id, true);
  check(cut !== null && Math.abs(net.corridors.linden.filters[0] - at) < 1e-6, 'Zusammenfügen: Lage wie vorher');
  check(N.checkNet(net).length === 0, 'Netz gültig nach den Operationen');
  // Heilen: gesperrter Teil verschmilzt nicht mit freiem
  const net2 = structuredClone(net0);
  const m = N.splitCorridor(net2, 'linden', 0.5);
  const other = Object.values(net2.corridors).find((c) => c.a === m && c.id !== 'linden');
  N.setCorridorFilter(net2, other.id, true);
  check(!N.healNode(net2, m) && net2.corridors[other.id], 'Heilen: Teil mit Sperre bleibt eigener Straßenzug');
}

// ---- 2. SUMO-Export ------------------------------------------------------------------
{
  const net = structuredClone(net0);
  N.setCorridorFilter(net, 'linden', true);
  const { network } = networkOf(net);
  const xml = sumoFiles(network, 'x').edges;
  const closed = network.edges.filter((e) => e.noCar).map((e) => e.id);
  const ok = closed.length === 2 && closed.every((id) => new RegExp(`<edge id="${id}"[^]*?allow="emergency"`).test(xml));
  check(ok, 'SUMO: Kfz-Spuren der gesperrten Kanten nur für Notdienste');
  check(/allow="bicycle"/.test(xml), 'SUMO: Radspuren bleiben');
}

// ---- 3. Messlauf ---------------------------------------------------------------------
const CFG = { seed: V.RUN_SEED, startClock: 7 * 3600 - 600, profile: null, demand: 1, flow: 300 };
function measure(net, { warm = 600, secs = 1800 } = {}) {
  const { v, network } = networkOf(net);
  const sim = new Simulation(network, CFG);
  sim.populate(sim.autoCount());
  for (let i = 0; i < warm * 10; i++) sim.step(0.1);
  sim.startMeasure();
  for (let i = 0; i < secs * 10; i++) sim.step(0.1);
  const raw = sim.measureResult();
  const run = V.aggregateRun(network, raw, v.roads, { id: 'r', name: 'x', created: 0, from: 7 * 3600, to: 7 * 3600 + secs, warm, profile: 'konstant', seed: V.RUN_SEED, netHash: V.netHash(net), demandHash: V.demandHash(undefined) });
  return { run, raw, sim };
}

const t0 = performance.now();
const ist = measure(structuredClone(net0));
const ist2 = measure(structuredClone(net0));
console.log(`     Messlauf 2 × 40 min simuliert in ${(performance.now() - t0).toFixed(0)} ms`);
check(json(ist.run) === json(ist2.run), 'gleiche Eingabe → gleicher Messlauf (Seed)');
const R = ist.run.roads;
check(R.linden.veh > 100, `Ist: Lindenstraße trägt den Durchgangsverkehr (${R.linden.veh} Kfz/h)`);
check(R.linden.veh > R.aus.veh * 2, `Ist: Ausweichstraße deutlich weniger (${R.aus.veh} Kfz/h)`);
check(R.linden.bike > 0, `Ist: Radverkehr auf der Lindenstraße (${R.linden.bike} Rad/h)`);
check(R.linden.kmh > 10 && R.linden.kmh < 60, `Ist: mittlere Geschwindigkeit plausibel (${R.linden.kmh} km/h)`);
const T = ist.run.totals;
check(T.trips > 100 && T.meanTravel > 20 && T.vkm > 10 && T.throughput > 0, `Summen: ${T.trips} Fahrten, ⌀ ${T.meanTravel} s, ${T.vkm} Fz-km, ${T.throughput} Kfz/h`);
check(ist.raw.seconds === 1800, 'Messzeit genau 30 min');

// Sperre
const netS = structuredClone(net0);
N.setCorridorFilter(netS, 'linden', true);
const sb = measure(netS);
check(sb.run.roads.linden.veh === 0, `Superblock: kein Kfz auf der Lindenstraße (${sb.run.roads.linden.veh})`);
check(sb.run.roads.linden.closed === true && sb.run.closed === 1, 'Superblock: Straßenzug als gesperrt vermerkt');
check(sb.run.roads.linden.bike > 0, `Superblock: Rad fährt weiter (${sb.run.roads.linden.bike} Rad/h)`);
check(sb.run.roads.aus.veh > R.aus.veh + 50, `Superblock: Ausweichstraße mehr Verkehr (${R.aus.veh} → ${sb.run.roads.aus.veh})`);
const lindenEdges = new Set(networkOf(netS).network.edges.flatMap((e, i) => (e.roadId === 'linden' ? [i] : [])));
check(sb.sim.vehicles.every((v) => v.kind === 'bike' || !v.track.lane || !lindenEdges.has(v.track.lane.ei)), 'Superblock: kein Kfz steht auf der gesperrten Straße');

// ---- 4. Vergleich --------------------------------------------------------------------
const cmp = V.compareRuns(ist.run, sb.run);
check(cmp.down[0]?.id === 'linden', `Vergleich: größte Abnahme Lindenstraße (${cmp.down[0]?.d})`);
check(cmp.up.some((r) => r.id === 'aus') && cmp.up.every((r) => r.d > 0), 'Vergleich: Ausweichstraße unter den Zunahmen');
check(cmp.only === 0 && cmp.sameDemand && cmp.samePeriod, 'Vergleich: gleiche Straßenzüge, gleiche Nachfrage und Zeit');
const vkm = cmp.totals.find((t) => t.key === 'vkm');
check(vkm.b > vkm.a && vkm.pct > 0, `Vergleich: Umweg erhöht die Fahrleistung (${V.fmtPct(vkm.pct)})`);
check(cmp.scale >= 10 && [1, 2, 5].includes(cmp.scale / 10 ** Math.floor(Math.log10(cmp.scale))), `Skala gerundet (${cmp.scale})`);
// Straßenzug nur in einer Variante
const fake = structuredClone(sb.run);
fake.roads.neu = { ...fake.roads.aus, name: 'Neubaustraße' };
fake.geom.neu = fake.geom.aus;
delete fake.roads.ost;
const c2 = V.compareRuns(ist.run, fake);
check(c2.only === 2 && c2.roads.find((r) => r.id === 'neu').status === 'onlyB' && c2.roads.find((r) => r.id === 'ost').status === 'onlyA', 'Vergleich: Straßenzüge nur in A bzw. B erkannt');
check(!c2.up.concat(c2.down).some((r) => r.status !== 'both'), 'Vergleich: Listen nur mit Straßenzügen in beiden Läufen');
check(V.fmtPct(12.4) === '+12 %' && V.fmtPct(-50) === '−50 %' && V.fmtPct(null) === '–', 'Prozent deutsch mit Vorzeichen');
check(V.netHash(net0) === V.netHash(structuredClone(net0)) && V.netHash(net0) !== V.netHash(netS), 'Netz-Fingerabdruck erkennt die Sperre');
const line = V.simplifyLine([ll(0, 0), ll(50, 0.2), ll(100, 0), ll(100, 50)]);
check(line.length === 3, 'Linie vereinfacht');

// ---- 5. Dateiformat --------------------------------------------------------------------
{
  const doc = F.toDoc({ name: 'x', net: structuredClone(netS), runs: [ist.run, sb.run] });
  const back = F.migrate(F.serialize(doc));
  check(json(back.doc.runs) === json([ist.run, sb.run]) && json(back.doc.net.corridors.linden.filters) === '[0.5]', 'Rundweg: Messläufe und Sperre bleiben');
  const old = F.migrate(F.serialize(F.toDoc({ name: 'alt', net: structuredClone(net0) })));
  check(old.doc.runs === undefined && !old.warnings.length && !Object.values(old.doc.net.corridors).some((c) => c.filters), 'altes Projekt ohne neue Felder lädt unverändert');
  const broken = structuredClone(doc);
  broken.net.corridors.linden.filters = [2, 'x', 0.4];
  broken.runs.push({ nope: 1 });
  const fixed = F.migrate(F.serialize(broken));
  check(json(fixed.doc.net.corridors.linden.filters) === '[0.4]' && fixed.doc.runs.length === 2 && fixed.warnings.length >= 2, 'beschädigte Sperren und Messläufe werden bereinigt');
}

process.exit(failed ? 1 : 0);
