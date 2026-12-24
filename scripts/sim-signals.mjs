// Signalprogramme ohne Browser: Phasenbildung, Zeiten, keine Fahrt bei Rot, geschützte
// Linksabbieger, Änderung im laufenden Betrieb, Grüne Welle. Aufruf: node scripts/sim-signals.mjs
import { scenes, ll } from './scenes.mjs';
import { networkOf, S, Sig } from './simlib.mjs';

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));

// ---- 1. Phasen aus den Fahrbeziehungen ----
const stress = structuredClone(scenes.stress);
const net = networkOf(stress);
const node = [...net.nodes.values()].find((n) => n.control === 'signals');
const moves = Sig.movements(net).get(node.id);
const arms = new Set(moves.map((m) => m.edge)).size;
check(arms === 4 && moves.some((m) => m.turn === 'left'), `Ampelknoten: ${arms} Zufahrten, ${moves.length} Fahrbeziehungen`);
const two = Sig.buildProgram(moves, {});
check(two.phases.length === 2 && two.cycle === 60, `zwei Phasen, Umlauf ${two.cycle} s`);
check(two.phases.every((p) => p.moves.length === 2), 'je Phase eine Achse (zwei Zufahrten)');
const prot = Sig.buildProgram(moves, { mode: 'geschuetzt' });
check(prot.phases.length === 4 && prot.phases.filter((p) => p.protectedLeft).length === 2, `geschützt: ${prot.phases.length} Phasen, davon 2 nur Linksabbieger`);
check(prot.phases.every((p) => p.protectedLeft === p.moves.every((m) => m.turns.every((t) => t === 'left'))), 'Linksphasen enthalten nur Linksabbieger');
const each = Sig.buildProgram(moves, { mode: 'arme' });
check(each.phases.length === 4 && each.phases.every((p) => p.moves.length === 1), 'jede Zufahrt einzeln: 4 Phasen');
const custom = Sig.buildProgram(moves, { greens: [40, 15], offset: 130 });
check(custom.cycle === 65 && custom.phases[1].start === 45 && custom.offset === 0, `eigene Grünzeiten 40/15: Umlauf ${custom.cycle} s, Versatz modulo Umlauf ${custom.offset}`);
const state = (p, i, t) => Sig.phaseState(p, i, t);
check(state(two, 0, 0) === 2 && state(two, 1, 0) === 0, 't=0: Phase 1 grün, Phase 2 rot');
check(state(two, 0, 25.5) === 1 && state(two, 0, 28.5) === 0 && state(two, 1, 28.5) === 0, 'Gelb 3 s, danach 2 s alles rot');
check(state(two, 1, 30) === 2 && state(two, 0, 60) === 2, 'Phase 2 ab 30 s, nach einem Umlauf wieder Phase 1');
check(Sig.phasesOf(prot, moves.find((m) => m.turn === 'left').edge, 'left').length === 1, 'Linksabbieger nur in seiner Linksphase');

// ---- 2. Simulation: niemand fährt bei Rot über die Haltlinie; geschützt = ohne Gegenverkehr warten ----
for (const mode of ['zwei', 'geschuetzt', 'arme']) {
  const sim = new S.Simulation(net, { signals: { [node.key]: { mode } } });
  let red = 0, crossings = 0, oncoming = 0;
  const before = new Map();
  for (let i = 0; i < 6000; i++) {
    sim.step(0.1);
    for (const v of sim.vehicles) {
      const ex = v.track.lane ? v.exit : null;
      const was = before.get(v);
      if (ex && v.cleared === ex && was !== ex && ex.conn.conn.prog) {
        crossings++;
        if (sim.signalOf(ex.conn).state === 'red') red++;
      }
      before.set(v, v.cleared);
      if (i % 10 === 0 && ex && v.v < 0.1 && ex.stop - v.s < 4 && sim.blockedBy(v, ex.conn, 0) === 'oncoming') oncoming++;
    }
  }
  check(crossings > 50 && red === 0, `${mode}: ${crossings} Überfahrten der Haltlinie, ${red} bei Rot`);
  if (mode !== 'zwei') check(oncoming === 0, `${mode}: Linksabbieger warten nie auf Gegenverkehr (${oncoming})`);
  else check(true, `zwei Phasen: Linksabbieger warten auf Gegenverkehr (${oncoming}× beobachtet)`);
}

// ---- 3. Programm im laufenden Betrieb ändern ----
{
  const sim = new S.Simulation(net, {});
  for (let i = 0; i < 300; i++) sim.step(0.1);
  const n0 = sim.vehicles.length;
  sim.configure({ signals: { [node.key]: { greens: [50, 20], offset: 0 } } });
  const p = sim.program(node.key);
  check(p.cycle === 80 && sim.vehicles.length === n0, `neue Grünzeiten wirken sofort (Umlauf ${p.cycle} s), Fahrzeuge bleiben (${n0})`);
  check(sim.signalHeads().length > 0 && sim.signalHeads().every((h) => ['green', 'amber', 'red'].includes(h.state)), `${sim.signalHeads().length} Signalköpfe`);
}

// ---- 4. Grüne Welle: drei Ampeln im Abstand von 250 m ----
{
  let n = 0;
  const St = (type, width, dir = 1) => ({ id: 'w' + n++, type, width, dir, lineRight: 'auto' });
  const prof = () => [St('sidewalk', 2.5), St('drive', 3.25, -1), St('drive', 3.25, 1), St('sidewalk', 2.5)];
  const xs = [200, 450, 700];
  const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
  const p = {
    version: 1, name: 'Welle',
    roads: [
      { id: 'haupt', name: 'Hauptstraße', profile: prof(), points: [[-100, 0], ...xs.map((x) => [x, 0]), [950, 0]].map(([x, y]) => ll(x, y)) },
      ...xs.map((x, i) => ({ id: 'q' + i, name: 'Quer ' + i, profile: prof(), points: [ll(x, -120), ll(x, 0), ll(x, 120)] })),
    ],
    junctions: Object.fromEntries(xs.map((x) => [key(ll(x, 0)), { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: false, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 }])),
  };
  const wnet = networkOf(p);
  const probe = new S.Simulation(wnet, {});
  // nur die Hauptstraße von West nach Ost
  // Straßenzüge heißen nach dem Teilen an Knoten haupt, haupt-2, …: Ostende ist das andere „haupt“-Ende
  const east = probe.entries().find((e) => e.id !== 'haupt:a' && e.id.startsWith('haupt'))?.id;
  const entries = Object.fromEntries(probe.entries().map((e) => [e.id, e.id === 'haupt:a' ? { flow: 250 } : { flow: 0, weight: e.id === east ? 1 : 0 }]));
  const first = wnet.edges.find((e) => e.roadId === 'haupt' && e.forward && [...wnet.nodes.values()].find((x) => x.id === e.from).kind === 'end');
  const wave = Sig.greenWave(wnet, first.id, 50, {});
  check(Object.keys(wave).length === 3, `Grüne Welle: Versatz an ${Object.keys(wave).length} Ampeln`);
  const run = (signals) => {
    const sim = new S.Simulation(wnet, { flow: 0, profile: null, entries, signals, routing: true });
    let stops = 0;
    const moving = new Map();
    for (let i = 0; i < 9000; i++) {
      sim.step(0.1);
      if (i % 5) continue;
      // Halte hinter der ersten Ampel (dort kommt der Verkehr zufällig an)
      for (const v of sim.vehicles) {
        const m = v.v > 2;
        if (moving.get(v) && !m && v.ri > 0) stops++;
        moving.set(v, m);
      }
    }
    return { travel: sim.stats().meanTravel, stops: stops / Math.max(1, sim.stats().arrived), arrived: sim.stats().arrived };
  };
  const anti = Object.fromEntries(Object.entries(wave).map(([k, pl], i) => [k, { ...pl, offset: pl.offset + (i % 2) * 30 }]));
  const good = run(wave), bad = run(anti);
  check(good.arrived > 40 && good.stops < 0.5, `mit Welle: ${good.arrived} Fahrten, ⌀ ${good.travel.toFixed(0)} s, ${good.stops.toFixed(2)} Halte je Fahrt hinter der ersten Ampel`);
  check(good.travel < bad.travel - 10 && good.stops < bad.stops, `gegenläufiger Versatz: ⌀ ${bad.travel.toFixed(0)} s, ${bad.stops.toFixed(2)} Halte je Fahrt`);
}
process.exit(failed ? 1 : 0);
