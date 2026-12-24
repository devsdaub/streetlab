// Leistungsfähigkeit der Knoten ohne Browser: Messstände mit Übersättigung, verglichen mit
// HBS-Größenordnungen. a) Sättigungsverkehrsstärke an der Ampel (1/2/3 Streifen), b) Abfluss bei
// Umlauf 60/90 s, c) Linksabbieger ohne/mit Gegenverkehr, d) Vorfahrt: Nebenrichtung über dem
// Hauptstrom, e) Kreisverkehr einstreifig, f) Netz: Stuttgart-Mitte und Stau-Szenario.
// Aufruf: node scripts/capacity-test.mjs [a|b|c|d|e|f …]   (NOCHECK=1: nur Zahlen, ohne Grenzwerte)
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync(
  'npx --yes esbuild src/simdemand.ts src/osm.ts src/render.ts src/network.ts src/sim.ts src/simsignal.ts src/svz.ts src/core/legacy.ts src/core/net.ts src/core/tidy.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error',
  { stdio: 'inherit' },
);
const D = await import('./.build/simdemand.js');
const N = await import('./.build/core/net.js');
const Sig = await import('./.build/simsignal.js');
const Z = await import('./.build/svz.js');
const { legacyView } = await import('./.build/core/legacy.js');
const { tidyImport } = await import('./.build/core/tidy.js');
const { osmToRoads } = await import('./.build/osm.js');
const { RoadRenderer } = await import('./.build/render.js');
const { buildNetwork } = await import('./.build/network.js');
const S = await import('./.build/sim.js');

// IDs beim Import (Math.random) reproduzierbar: gleiches Netz bei jedem Lauf
function seedIds(seed) {
  let a = seed;
  Math.random = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
seedIds(12345);
const picks = process.argv.slice(2);
const want = (k) => !picks.length || picks.includes(k);
let failed = 0;
const rows = [];
/** Ergebnis gegen Richtwert mit Toleranz (Anteil) prüfen und für die Tabelle merken; info = nur anzeigen */
const rate = (what, got, ref, tol, unit = 'Kfz/h', info = false) => {
  const ok = Math.abs(got - ref) <= ref * tol;
  rows.push({ what, got, ref, tol, unit, info });
  const line = `${what}: ${fmtN(got)} ${unit} (Richtwert ${fmtN(ref)} ±${Math.round(tol * 100)} %${info ? ', Info' : ''})`;
  if (process.env.NOCHECK || ok || info) console.log(`${ok ? 'ok  ' : info ? 'info' : '--  '} ${line}`);
  else (failed++, console.log(`FEHLER ${line}`));
};
const check = (ok, what) => (process.env.NOCHECK || ok ? console.log(`${ok ? 'ok  ' : '--  '} ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const fmtN = (x) => (Math.abs(x) >= 100 ? Math.round(x).toLocaleString('de-DE') : x.toFixed(2).replace('.', ','));

// ---- Netz: Arme als eigene Straßen ab dem Knoten ----
const O = [9.1706, 48.7795];
const kx = Math.cos((O[1] * Math.PI) / 180);
const ll = (x, y) => [O[0] + x / (111320 * kx), O[1] + y / 111320];
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
let sid = 0;
const St = (type, width, dir = 1) => ({ id: 'c' + sid++, type, width, dir, lineRight: 'auto' });
const ANG = { O: 0, N: 90, W: 180, S: 270 };

/**
 * Knoten mit Armen (Richtung → Streifen hinein/hinaus), gezeichnet vom Knoten weg.
 * moves: Arm → erlaubte Zielarme (Spurverbindungen); fehlt = automatisch.
 */
function junction({ arms, control = 'signals', kind = 'cross', len = 400, moves, roles, cls = 'secondary' }) {
  const roads = [], strips = {};
  for (const [a, { inL, outL, l }] of Object.entries(arms)) {
    const ins = Array.from({ length: inL }, () => St('drive', 3.25, -1));
    const outs = Array.from({ length: outL }, () => St('drive', 3.25, 1));
    strips[a] = { ins, outs };
    const r = l ?? len, ang = (ANG[a] * Math.PI) / 180;
    roads.push({ id: a, name: a, cls, points: [ll(0, 0), ll(r * Math.cos(ang), r * Math.sin(ang))], profile: [St('sidewalk', 2.5), ...ins, ...outs, St('sidewalk', 2.5)], smooth: false });
  }
  const st = { kind, radius: 8, crossing: 'none', bikeCrossing: false, stopLines: true, control, rbRadius: 15, rbLane: 6.5 };
  if (moves) {
    // Spur i (von links) → Zielspur nach Lage; Streifen hinein von links = im Profil von rechts
    st.connections = {};
    for (const [a, targets] of Object.entries(moves)) {
      const ins = strips[a].ins.slice().reverse();
      ins.forEach((s, i) => {
        st.connections[s.id] = targets.flatMap((b) => {
          const outs = strips[b].outs;
          return [outs[Math.min(outs.length - 1, Math.round((i * (outs.length - 1)) / Math.max(1, ins.length - 1)))].id];
        });
      });
    }
  }
  if (roles) st.roles = Object.fromEntries(Object.entries(roles).map(([a, r]) => [`${a}:f`, r]));
  return { version: 1, name: 'Messstand', roads, junctions: { [key(ll(0, 0))]: st } };
}

function networkOf(p) {
  const v = { ...p, ...legacyView(p) };
  return buildNetwork(v, new RoadRenderer().build(v.roads, v.junctions ?? {}).junctions);
}

/** Zufahrt eines Arms (Richtung am Rand) */
const entryOf = (sim, arm) => {
  const ang = (ANG[arm] * Math.PI) / 180;
  let best = null, bd = -Infinity;
  for (const e of sim.entries()) {
    const d = e.pos[0] * Math.cos(ang) + e.pos[1] * Math.sin(ang);
    if (d > bd) [best, bd] = [e, d];
  }
  return best.id;
};

/** Herkunftsarm einer Zufahrtskante: Fahrtrichtung am Ende */
const armOf = (edge) => {
  const sh = edge.lanes.find((l) => l.cls === 'car').shape;
  const [a, b] = [sh[sh.length - 2], sh[sh.length - 1]];
  const h = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
  return h > -45 && h <= 45 ? 'W' : h > 45 && h <= 135 ? 'S' : h > -135 && h <= -45 ? 'N' : 'O';
};

/**
 * Simulieren und Überfahrten der Haltlinie (bzw. Einfahrt in den Kreis) mitschreiben.
 * flows: Arm → Kfz/h; dests: Arme, die als Ziel zählen (sonst Gewicht 0).
 */
function simulate(p, { flows, dests, signals, T, seed = 7 }) {
  const net = networkOf(p);
  const probe = new S.Simulation(net, { profile: null });
  const entries = {};
  for (const r of p.roads) entries[entryOf(probe, r.id)] = { flow: flows[r.id] ?? 0, weight: !dests || dests.includes(r.id) ? 1 : 0 };
  const node = [...net.nodes.values()].find((n) => n.kind === 'junction');
  // Ampel: Hauptachse (West/Ost) mit Grün main, Querachse other; Hauptgrün beginnt bei at
  let plan = null, im = 0;
  if (signals) {
    const edgeById = new Map(net.edges.map((e) => [e.id, e]));
    const moves = Sig.movements(net).get(node.id);
    const p0 = Sig.buildProgram(moves, {});
    im = p0.phases.findIndex((ph) => ph.moves.some((m) => armOf(edgeById.get(m.edge)) === 'W'));
    const g = p0.phases.map((_, i) => (i === im ? signals.main : signals.other));
    const prog = Sig.buildProgram(moves, { greens: g });
    plan = { greens: g, offset: (((prog.phases[im].start - signals.at) % prog.cycle) + prog.cycle) % prog.cycle };
  }
  const sim = new S.Simulation(net, { profile: null, seed, entries, signals: plan ? { [node.key]: plan } : {} });
  const pass = [], ringPass = [];
  // Kreisverkehr: Kreisstrom an der Westzufahrt vorbei (Front auf dem Ring, nicht aus West)
  const ringIn = node.ring ? sim['tracks'].find((t) => t.conn?.node === node && t.conn.ringIn !== undefined && armOf(t.conn.from) === 'W')?.conn.ringIn : undefined;
  const ccw = (a, b) => (((b - a) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  const angle = new Map(), crossed = new Map();
  for (let i = 0; i < T * 10; i++) {
    sim.step(0.1);
    if (ringIn !== undefined)
      for (const o of sim['onRing'].get(node.id) ?? []) {
        if (!o.len || armOf((o.v.track.conn ?? o.v.prev?.conn).from) === 'W') continue;
        const a0 = angle.get(o.v);
        if (a0 !== undefined && ccw(a0, ringIn) <= ccw(a0, o.a) && ccw(a0, o.a) < 1) ringPass.push(sim.time);
        angle.set(o.v, o.a);
      }
    for (const v of sim.vehicles) {
      const t = v.track;
      let ex = null, lane = null;
      if (t.lane && v.exit && v.s >= v.exit.stop) (ex = v.exit), (lane = t);
      else if (t.conn && v.prev?.lane) (ex = v.prev.lane.outs.find((o) => o.conn === t)), (lane = v.prev);
      if (!ex || crossed.get(v) === ex || ex.conn.conn.node.kind !== 'junction') continue;
      crossed.set(v, ex);
      pass.push({ t: sim.time, arm: armOf(ex.conn.conn.from), turn: ex.conn.conn.turn, lane: lane.id });
    }
  }
  return { sim, pass, node, im, ringPass };
}

/** Sättigung aus den Zeitlücken in Grünfenstern: ab dem 5. Fahrzeug je Streifen; Anfahrverlust am 10. */
function saturation(pass, windows, filter) {
  const heads = [], lost = [];
  for (const [g0, g1] of windows) {
    const byLane = new Map();
    for (const x of pass) if (x.t >= g0 && x.t <= g1 && filter(x)) (byLane.get(x.lane) ?? byLane.set(x.lane, []).get(x.lane)).push(x.t);
    for (const ts of byLane.values()) {
      const h = [];
      for (let i = 5; i < ts.length; i++) h.push(ts[i] - ts[i - 1]);
      if (h.length < 5) continue;
      const hm = h.reduce((a, b) => a + b, 0) / h.length;
      heads.push(...h);
      if (ts.length > 10) lost.push(ts[9] - g0 - 10 * hm);
    }
  }
  const h = heads.reduce((a, b) => a + b, 0) / Math.max(1, heads.length);
  return { h, s: 3600 / h, lost: lost.reduce((a, b) => a + b, 0) / Math.max(1, lost.length) };
}

/** Grünfenster der Hauptachse zwischen t0 und t1 */
function greens({ sim, node, im }, t0, t1) {
  const prog = sim.program(node.key);
  const out = [];
  let on = null;
  for (let t = t0; t <= t1; t = Math.round((t + 0.1) * 10) / 10) {
    const g = Sig.phaseState(prog, im, t) === 2;
    if (g && on === null) on = t;
    if (!g && on !== null) (out.push([on, t]), (on = null));
  }
  if (on !== null) out.push([on, t1]);
  return out;
}

/**
 * Lückenmodell auf den gemessenen Lücken des bevorrechtigten Stroms: je Lücke g fahren
 * ⌊(g − tg) / tf⌋ + 1 Wartepflichtige (g ≥ tg), je Fenster dazu Nachzügler; Kfz/h über period.
 */
function gapModel(mainT, windows, tg, tf, extra = 0, period = 900) {
  let n = 0;
  for (const [w0, w1] of windows) {
    const ts = [w0, ...mainT.filter((t) => t > w0 && t < w1).sort((a, b) => a - b), w1];
    for (let i = 1; i < ts.length; i++) {
      const g = ts[i] - ts[i - 1];
      if (g >= tg) n += Math.floor((g - tg) / tf) + 1;
    }
    n += extra;
  }
  return (n / period) * 3600;
}
// Grenzwerte für das Netz (Stuttgart-Mitte, Mittel aus drei Importen)
const STG_BACKLOG = 250, STG_THROUGHPUT = 2600;
const SAT = 1900; // Kfz/h je Streifen (HBS 1.800–2.000 bei Mischverkehr)
/** Siegloch: Kapazität eines wartepflichtigen Stroms (Kfz/h) */
const siegloch = (qp, tg, tf) => (3600 / tf) * Math.exp((-qp / 3600) * (tg - tf / 2));
const perH = (n, sec) => (n / sec) * 3600;

// ---- a) Ampel, geradeaus, 120 s Grün je Umlauf, vorher Rot zum Aufstauen ----
if (want('a'))
  for (const n of [1, 2, 3]) {
    const p = junction({ arms: { W: { inL: n, outL: 1 }, O: { inL: 1, outL: n }, N: { inL: 1, outL: 1, l: 150 }, S: { inL: 1, outL: 1, l: 150 } }, moves: { W: ['O'], O: ['W'], N: ['S'], S: ['N'] } });
    // Hauptgrün 120 s, Querachse 60 s: Umlauf 190 s, Hauptgrün ab t = 70 s
    const res = simulate(p, { flows: { W: 3000 * n }, dests: ['O'], signals: { main: 120, other: 60, at: 70 }, T: 640 });
    const r = saturation(res.pass, greens(res, 60, 640), (x) => x.arm === 'W' && x.turn === 'straight');
    rate(`a) ${n} Streifen: Sättigungsverkehrsstärke je Streifen`, r.s, SAT, 0.15);
    rate(`a) ${n} Streifen: Zeitlücke beim Abfluss`, r.h, 1.9, 0.15, 's');
    if (n === 1) rate('a) Anfahrverlust je Grünbeginn', r.lost, 2, 0.5, 's');
  }

// ---- b) Ampel mit Umlauf 60/90 s und Grünanteil 50 % ----
if (want('b'))
  for (const [C, g] of [[60, 30], [90, 45]]) {
    const p = junction({ arms: { W: { inL: 1, outL: 1 }, O: { inL: 1, outL: 1 }, N: { inL: 1, outL: 1, l: 150 }, S: { inL: 1, outL: 1, l: 150 } }, moves: { W: ['O'], O: ['W'], N: ['S'], S: ['N'] } });
    const { pass } = simulate(p, { flows: { W: 2500 }, dests: ['O'], signals: { main: g, other: C - g - 10, at: 0 }, T: 1380 });
    rate(`b) Umlauf ${C} s, Grün ${g} s: Abfluss`, perH(pass.filter((x) => x.arm === 'W' && x.t >= 180).length, 1200), (SAT * g) / C, 0.15);
  }

// ---- c) Linksabbieger ohne und mit Gegenverkehr (bedingt verträglich) ----
if (want('c')) {
  const p = junction({ arms: { W: { inL: 1, outL: 1 }, O: { inL: 1, outL: 1 }, N: { inL: 1, outL: 1, l: 200 }, S: { inL: 1, outL: 1, l: 150 } }, moves: { W: ['N'], O: ['W'], N: [], S: [] } });
  {
    const res = simulate(p, { flows: { W: 2500 }, dests: ['N'], signals: { main: 120, other: 60, at: 70 }, T: 640 });
    const r = saturation(res.pass, greens(res, 60, 640), (x) => x.arm === 'W' && x.turn === 'left');
    // HBS: Abminderung für Linksabbieger mit kleinem Radius (≈ 10 m) etwa 0,85
    rate('c) Linksabbieger ohne Gegenverkehr: Sättigung', r.s, SAT * 0.85, 0.15);
  }
  for (const q of [300, 600]) {
    // Hauptachse 180 s Grün je Umlauf 193 s
    const res = simulate(p, { flows: { W: 2500, O: q }, dests: ['N', 'W'], signals: { main: 180, other: 3, at: 0 }, T: 1020 });
    const { pass } = res;
    const n = pass.filter((x) => x.arm === 'W' && x.turn === 'left' && x.t >= 120).length;
    const opp = pass.filter((x) => x.arm === 'O' && x.t >= 120).length;
    check(Math.abs(perH(opp, 900) - q) < q * 0.2, `c) Gegenverkehr fließt: ${Math.round(perH(opp, 900))} von ${q} Kfz/h`);
    // Lückenmodell: tg 4,5 s, tf 2,5 s, 2 Nachzügler je Umlauf, auf den gemessenen Lücken des Gegenstroms
    rate(`c) Linksabbieger gegen ${q} Kfz/h (Lückenmodell)`, perH(n, 900), gapModel(pass.filter((x) => x.arm === 'O').map((x) => x.t), greens(res, 120, 1020), 4.5, 2.5, 2), 0.15);
    // HBS-Formel (Siegloch, Gegenstrom zufällig): Rückstau aus 13 s Rot geräumt, 2 Nachzügler
    const C = 193, G = 180, tq = ((q * (C - G)) / 3600 / (SAT - q)) * 3600;
    rate(`c) Linksabbieger gegen ${q} Kfz/h (HBS-Formel)`, perH(n, 900), ((G - tq) / C) * siegloch(q, 4.5, 2.5) + (2 * 3600) / C, 0.25, 'Kfz/h', true);
  }
  console.log('     c) Rechtsabbieger mit Fußgängern: nicht simuliert (keine Fußgänger)');
}

// ---- d) Vorfahrt: Nebenrichtung kreuzt, Hauptstrom beide Richtungen je zur Hälfte ----
if (want('d'))
  for (const qp of [0, 300, 600, 900]) {
    const p = junction({
      control: 'priority',
      arms: { W: { inL: 1, outL: 1 }, O: { inL: 1, outL: 1 }, S: { inL: 1, outL: 1 }, N: { inL: 1, outL: 1 } },
      moves: { W: ['O'], O: ['W'], S: ['N'], N: [] },
      roles: { W: 'main', O: 'main', S: 'yield', N: 'yield' },
    });
    const { pass } = simulate(p, { flows: { W: qp / 2, O: qp / 2, S: 1500 }, dests: ['O', 'W', 'N'], T: 1020 });
    const n = perH(pass.filter((x) => x.arm === 'S' && x.t >= 120).length, 900);
    const main = perH(pass.filter((x) => x.arm !== 'S' && x.t >= 120).length, 900);
    // HBS: Grenzzeitlücke 6 s, Folgezeitlücke 3 s; über 600 Kfz/h nur zur Information
    rate(`d) Nebenrichtung bei Hauptstrom ${qp} Kfz/h (HBS-Formel)`, n, siegloch(qp, 6, 3), 0.2, 'Kfz/h', qp > 600);
    if (qp) {
      rate(`d) Nebenrichtung bei Hauptstrom ${qp} Kfz/h (Lückenmodell)`, n, gapModel(pass.filter((x) => x.arm !== 'S').map((x) => x.t), [[120, 1020]], 6, 3), 0.15, 'Kfz/h', qp > 600);
      check(Math.abs(main - qp) < qp * 0.15, `d) Hauptstrom fließt ungehindert: ${Math.round(main)} von ${qp} Kfz/h`);
    }
  }

// ---- e) Kreisverkehr einstreifig: Zufahrt West über dem Kreisstrom (aus Ost nach Süd) ----
if (want('e'))
  for (const qc of [0, 400, 800, 1200]) {
    const p = junction({ kind: 'roundabout', control: 'none', arms: { W: { inL: 1, outL: 1 }, O: { inL: 1, outL: 1, l: 100 }, S: { inL: 1, outL: 1 }, N: { inL: 1, outL: 1 } } });
    const { pass, ringPass } = simulate(p, { flows: { W: 2000, O: qc }, dests: ['S'], T: 1020 });
    const n = perH(pass.filter((x) => x.arm === 'W' && x.t >= 120).length, 900);
    const circ = perH(ringPass.filter((t) => t >= 120).length, 900);
    // HBS 2015 einstreifig: C = 1.218 − 0,74 · qK (Pkw-E/h); über 500 Kfz/h zur Information
    rate(`e) Kreisel: Zufahrt bei Kreisstrom ${Math.round(circ)} Kfz/h (HBS-Formel)`, n, 1218 - 0.74 * circ, 0.2, 'Kfz/h', circ > 500);
    // Lückenmodell (tg 4,1 s, tf 2,9 s) auf den gemessenen Lücken im Kreis
    if (qc) rate(`e) Kreisel: Zufahrt bei Kreisstrom ${Math.round(circ)} Kfz/h (Lückenmodell)`, n, gapModel(ringPass, [[120, 1020]], 4.1, 2.9), 0.15, 'Kfz/h', circ > 900);
  }

// ---- f) Netz: Stau-Szenario und Stuttgart-Mitte, 30 min ab 8 Uhr, 100 % Nachfrage ----
/** 30 min ab 8 Uhr Werktag, mit Verkehr beginnen (wie demand-test) */
function runNet(net) {
  const sim = new S.Simulation(net, { startClock: 8 * 3600, profile: D.WERKTAG });
  sim.populate(sim.autoCount());
  for (let i = 1; i <= 18000; i++) sim.step(0.1);
  return sim.stats();
}
const fmtNet = (s) => `Warten an Zufahrten ${s.backlog}, ⌀ Verlustzeit ${s.meanDelay.toFixed(0)} s, Durchsatz ${Math.round(s.throughput)} Kfz/h, Nachfrage ${Math.round(s.demand)} Kfz/h, längster Rückstau ${Math.round(s.maxQueue)} m`;
if (want('f')) {
  {
    // Hauptstraße mit Wohnstraßen (demand-test, Szenario 9)
    const wohn = () => [St('sidewalk', 2.5), St('parking', 2), St('drive', 3, -1), St('drive', 3, 1), St('parking', 2), St('sidewalk', 2.5)];
    const haupt = () => [St('sidewalk', 2.5), St('bike', 2, -1), St('drive', 3.25, -1), St('drive', 3.25, 1), St('bike', 2, 1), St('sidewalk', 2.5)];
    const roads = [], junctions = {};
    const J = (control, roles) => ({ kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: false, stopLines: true, control, rbRadius: 15, rbLane: 6.5, ...(roles ? { roles } : {}) });
    const xs = [200, 400, 600, 800, 1000, 1200, 1400, 1600];
    roads.push({ id: 'haupt', name: 'Hauptstraße', points: [0, ...xs, 1800].map((x) => ll(x, 0)), profile: haupt(), smooth: false, cls: 'secondary', ref: 'L 1', osm: { ways: [1] }, ends: { a: { cut: true }, b: { cut: true } } });
    xs.forEach((x, i) => {
      const y = i % 2 ? -150 : 150;
      roads.push({ id: `arm${i}`, name: `Wohnstraße ${i + 1}`, points: [ll(x, 0), ll(x, y)], profile: wohn(), smooth: false, cls: 'residential', osm: { ways: [10 + i] } });
      roads.push({ id: `quer${i}`, name: `Querweg ${i + 1}`, points: [ll(x - 90, y), ll(x, y), ll(x + 90, y)], profile: wohn(), smooth: false, cls: 'residential', osm: { b: 100 + i, ways: [30 + i] }, ends: { a: { cut: true }, b: { cut: false } } });
      junctions[key(ll(x, 0))] = J('priority', { 'haupt:f': 'main', 'haupt:b': 'main', [`arm${i}:f`]: 'yield' });
      junctions[key(ll(x, y))] = J('none');
    });
    const s = runNet(networkOf({ version: 1, name: 'Szenario', roads, junctions }));
    console.log(`   f) Stau-Szenario: ${fmtNet(s)}`);
    check(s.backlog <= 5, `f) Stau-Szenario: kein Rückstau an den Zufahrten (${s.backlog})`);
  }
  // Stuttgart-Mitte wie demand-test (mit Test-Zählstelle auf der B 27); die IDs beim Import
  // beeinflussen die Reihenfolge im Netz — daher drei Importe, Mittelwert
  const runs = [];
  for (const seed of [1, 7, 99]) {
    seedIds(seed);
    const data = JSON.parse(readFileSync('scripts/fixtures/osm-stuttgart.json', 'utf8'));
    const res = osmToRoads(data, [9.165, 48.776, 9.176, 48.783]);
    const legacy = { version: 1, name: 'Stuttgart', roads: res.roads, junctions: res.junctions };
    const net0 = N.fromProject(legacy);
    tidyImport(net0, Object.keys(net0.corridors));
    const b27s = Object.values(net0.corridors).filter((c) => Z.refsOf(c.ref).includes('B27'));
    const open = (c) => N.corridorsAt(net0, c.a).length === 1 || N.corridorsAt(net0, c.b).length === 1;
    const b27 = b27s.find(open) ?? b27s[0];
    const q = b27 && N.corridorPoints(net0, b27), k = q && Math.floor((q.length - 1) / 2);
    if (q) Z.assignSvz(net0, [{ id: 'TEST-B27', klasse: 'B', nummer: '27', lngLat: [(q[k][0] + q[k + 1][0]) / 2, (q[k][1] + q[k + 1][1]) / 2], dtv: 30000 }]);
    const p = { ...legacy, net: net0, ...N.toRoads(net0) };
    const net = buildNetwork(p, new RoadRenderer().build(p.roads, p.junctions ?? {}).junctions);
    const s = runNet(net);
    runs.push(s);
    console.log(`   f) Stuttgart-Mitte (Import ${seed}): ${fmtNet(s)}`);
  }
  const mean = (f) => runs.reduce((a, s) => a + f(s), 0) / runs.length;
  const m = { backlog: Math.round(mean((s) => s.backlog)), meanDelay: mean((s) => s.meanDelay), throughput: mean((s) => s.throughput), demand: mean((s) => s.demand), maxQueue: mean((s) => s.maxQueue) };
  console.log(`   f) Stuttgart-Mitte (Mittel): ${fmtNet(m)}`);
  check(m.backlog <= STG_BACKLOG && m.throughput >= STG_THROUGHPUT, `f) Stuttgart-Mitte: Warten ≤ ${STG_BACKLOG}, Durchsatz ≥ ${STG_THROUGHPUT} Kfz/h`);
  seedIds(12345);
}

console.log(failed ? `${failed} Abweichungen` : 'alle Messstände im Rahmen');
process.exit(failed ? 1 : 0);
