// Brücken und Tunnel ohne Browser: Bauwerke im Netz (Teilen, Zusammenfügen, Umdrehen, Setzen),
// Kreuzen ohne Knoten (Zeichnen, Fang, Kreuzung auflösen), Dateiformat und Migration, Darstellung
// je Ebene, Spurnetz, Simulation, SUMO und OSM-Import (Wilhelma/B10, Echterdingen, Stuttgart).
// Aufruf: node scripts/levels-test.mjs
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { scenes, ll } from './scenes.mjs';
mkdirSync('scripts/.build', { recursive: true });
execSync(
  'npx --yes esbuild src/core/net.ts src/core/format.ts src/core/legacy.ts src/core/tidy.ts src/store.ts src/render.ts src/network.ts src/sim.ts src/simframe.ts src/sumo.ts src/osm.ts src/model.ts src/export.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error',
  { stdio: 'inherit' },
);
const N = await import('./.build/core/net.js');
const F = await import('./.build/core/format.js');
const { legacyView } = await import('./.build/core/legacy.js');
const { tidyImport } = await import('./.build/core/tidy.js');
const { Store } = await import('./.build/store.js');
const { RoadRenderer } = await import('./.build/render.js');
const { buildNetwork } = await import('./.build/network.js');
const { Simulation } = await import('./.build/sim.js');
const { writeFrame, groupSlice } = await import('./.build/simframe.js');
const { sumoFiles } = await import('./.build/sumo.js');
const { osmToRoads, structureFromTags } = await import('./.build/osm.js');
const { presetProfile } = await import('./.build/model.js');
const { svgOrder } = await import('./.build/export.js');
const { checkRender, checkQuality, checkSim } = await import('./checks.mjs');

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const spans = (c) => (c.structures ?? []).map((x) => `${x.kind}${x.layer}:${x.from.toFixed(3)}-${x.to.toFixed(3)}`).join(' ');
const prof = () => presetProfile(7); // Wohnstraße ohne Parken, 11 m

// ---- 1. Bauwerke im Netz ------------------------------------------------------
{
  const net = N.emptyNet();
  const a = N.addCorridor(net, { pos: ll(-100, 0) }, [], { pos: ll(100, 0) }, prof(), 'A');
  N.setStructure(net, a, 0.25, 0.75, { kind: 'bridge', layer: 1 });
  check(spans(net.corridors[a]) === 'bridge1:0.250-0.750', `Brücke setzen: ${spans(net.corridors[a])}`);
  N.setStructure(net, a, 0.4, 0.5, null);
  check(spans(net.corridors[a]) === 'bridge1:0.250-0.400 bridge1:0.500-0.750', `Stück ebenerdig machen teilt das Bauwerk: ${spans(net.corridors[a])}`);
  N.setStructure(net, a, 0.4, 0.5, { kind: 'bridge', layer: 1 });
  check(spans(net.corridors[a]) === 'bridge1:0.250-0.750', 'gleiche Nachbarn werden wieder eins');
  N.setStructure(net, a, 0.6, 0.9, { kind: 'tunnel' });
  check(spans(net.corridors[a]) === 'bridge1:0.250-0.600 tunnel-1:0.600-0.900', `Tunnel überschreibt den Rest: ${spans(net.corridors[a])}`);
  N.setStructure(net, a, 0, 1, { kind: 'bridge', layer: 7 });
  check(spans(net.corridors[a]) === 'bridge5:0.000-1.000', 'Ebene begrenzt (höchstens 5), ganze Länge');
  N.setStructure(net, a, 0, 1, { kind: 'tunnel', layer: 2 });
  check(net.corridors[a].structures[0].layer === -1, 'Tunnel liegt immer unter dem Gelände (Ebene ≤ −1)');
  N.setStructure(net, a, 0, 1, null);
  check(!('structures' in net.corridors[a]), 'ganz ebenerdig: Feld entfällt');

  // Teilen, Zusammenfügen, Umdrehen
  N.setStructure(net, a, 0.3, 0.7, { kind: 'bridge', layer: 2 });
  const before = spans(net.corridors[a]);
  const k = N.splitCorridor(net, a, 0.5);
  const parts = N.corridorsAt(net, k);
  check(parts.length === 2 && parts.every((c) => c.structures?.length === 1 && c.structures[0].layer === 2), `Teilen: beide Teile tragen ihr Stück (${parts.map(spans).join(' | ')})`);
  check(near(parts[0].structures[0].from, 0.6, 1e-3) && near(parts[0].structures[0].to, 1) && near(parts[1].structures[0].from, 0) && near(parts[1].structures[0].to, 0.4, 1e-3), 'Teilen: Lagen umgerechnet');
  check(N.healNode(net, k) && spans(net.corridors[a]) === before, `Zusammenfügen stellt das Bauwerk wieder her (${spans(net.corridors[a])})`);
  N.reverseCorridor(net, a);
  check(spans(net.corridors[a]) === 'bridge2:0.300-0.700', 'Umdrehen spiegelt (symmetrisch)');
  N.setStructure(net, a, 0.1, 0.2, { kind: 'tunnel' });
  N.reverseCorridor(net, a);
  check(spans(net.corridors[a]) === 'bridge2:0.300-0.700 tunnel-1:0.800-0.900', `Umdrehen spiegelt Lagen: ${spans(net.corridors[a])}`);
  check(!N.checkNet(net).length, 'Netz bleibt gültig');
  // Invariante meldet kaputte Bauwerke
  const bad = structuredClone(net);
  bad.corridors[a].structures = [{ kind: 'bridge', layer: 1, from: 0.5, to: 0.9 }, { kind: 'tunnel', layer: -1, from: 0.6, to: 0.7 }];
  check(N.checkNet(bad).some((e) => e.includes('Bauwerke')), 'Überlappende Bauwerke verletzen die Invariante');
  // Zusammenfügen mit anderem Querschnitt (erzwungen): Ereignis an der Grenze
  const net2 = N.emptyNet();
  const x = N.addCorridor(net2, { pos: ll(0, 50) }, [], { pos: ll(50, 50) }, prof(), 'X');
  const y = N.addCorridor(net2, { node: net2.corridors[x].b }, [], { pos: ll(100, 50) }, presetProfile(1), 'Y');
  N.setStructure(net2, y, 0, 1, { kind: 'bridge', layer: 1 });
  const cut = N.joinAt(net2, net2.corridors[x].b, x, y, true);
  const j = net2.corridors[x];
  check(near(cut, 0.5, 1e-3) && j.cross.length === 2 && near(j.cross[1].at, 0.5, 1e-3) && spans(j) === 'bridge1:0.500-1.000' && !net2.corridors[y], `Verbinden: Querschnittswechsel als Ereignis, Brücke auf der zweiten Hälfte (${spans(j)})`);
}

// ---- 2. Kreuzen ohne Knoten: Zeichnen, Fang, Auflösen ---------------------------
{
  const net = N.emptyNet();
  const a = N.addCorridor(net, { pos: ll(-100, 0) }, [], { pos: ll(100, 0) }, prof(), 'Gelände');
  // Brücke quer darüber
  const b = N.addCorridor(net, { pos: ll(0, -100) }, [], { pos: ll(0, 100) }, prof(), 'Brücke');
  N.setStructure(net, b, 0, 1, { kind: 'bridge', layer: 1 });
  check(N.connectCrossings(net, b) === 0 && Object.keys(net.nodes).length === 4, 'Brücke kreuzt ohne Knoten (connectCrossings)');
  const t = N.addCorridor(net, { pos: ll(-60, -60) }, [], { pos: ll(60, 60) }, prof(), 'Tunnel');
  N.setStructure(net, t, 0, 1, { kind: 'tunnel' });
  check(N.connectCrossings(net, t) === 0 && Object.keys(net.nodes).length === 6, 'Tunnel kreuzt beide ohne Knoten');
  const g = N.addCorridor(net, { pos: ll(50, -100) }, [], { pos: ll(50, 100) }, prof(), 'Quer');
  check(N.connectCrossings(net, g) === 1, 'ebenerdige Querstraße: Knoten mit dem Gelände, keiner mit dem Tunnel');
}
{
  // genauer: ebenerdige Querstraße kreuzt Gelände (Knoten) und Tunnel/Brücke (kein Knoten)
  const net = N.emptyNet();
  N.addCorridor(net, { pos: ll(-100, 0) }, [], { pos: ll(100, 0) }, prof(), 'Gelände');
  const b = N.addCorridor(net, { pos: ll(-100, 30) }, [], { pos: ll(100, 30) }, prof(), 'Brücke');
  N.setStructure(net, b, 0, 1, { kind: 'bridge', layer: 1 });
  const t = N.addCorridor(net, { pos: ll(-100, -30) }, [], { pos: ll(100, -30) }, prof(), 'Tunnel');
  N.setStructure(net, t, 0.2, 0.8, { kind: 'tunnel' });
  const q = N.addCorridor(net, { pos: ll(0, -60) }, [], { pos: ll(0, 60) }, prof(), 'Quer');
  check(N.connectCrossings(net, q) === 1, 'Querstraße: ein Knoten (Gelände), keiner mit Brücke und Tunnel');
  const q2 = N.addCorridor(net, { pos: ll(-90, -60) }, [], { pos: ll(-90, 60) }, prof(), 'Quer am Rand');
  check(N.connectCrossings(net, q2) === 2, 'vor dem Tunnelportal (Rampe, Gelände) wird verbunden, die Brücke nicht');
}
{
  // Fang: Anker auf der Brücke nur mit derselben Ebene
  const net = N.emptyNet();
  const b = N.addCorridor(net, { pos: ll(-100, 0) }, [], { pos: ll(100, 0) }, prof(), 'Brücke');
  N.setStructure(net, b, 0.2, 0.8, { kind: 'bridge', layer: 1 });
  const mid = ll(0, 0), ramp = ll(-90, 0);
  check('pos' in N.anchorAt(net, mid, 0.05), 'Ende auf der Brückenmitte: kein Anschluss (Gelände)');
  check('corridor' in N.anchorAt(net, mid, 0.05, undefined, undefined, 1), 'auf Ebene 1: Anschluss an die Brücke');
  check('corridor' in N.anchorAt(net, ramp, 0.05), 'auf der Rampe (Gelände) weiter Anschluss');
  check('node' in N.anchorAt(net, ll(100, 0), 0.05), 'Knoten am Ende immer');
}
{
  // Kreuzung auflösen: gezeichnet verbunden, dann Brücke → beide Straßen durchgehend, Knoten weg
  const net = N.emptyNet();
  const a = N.addCorridor(net, { pos: ll(-100, 0) }, [], { pos: ll(100, 0) }, prof(), 'Hauptstraße');
  const b = N.addCorridor(net, { pos: ll(0, -100) }, [], { pos: ll(0, 100) }, prof(), 'Querstraße');
  N.connectCrossings(net, b);
  const node = Object.values(net.nodes).find((n) => N.armsAt(net, n.id).length === 4);
  check(!!node && Object.keys(net.corridors).length === 4, 'gezeichnet: Kreuzung mit vier Armen');
  const piece = N.armsAt(net, node.id).find((x) => x.c.name === 'Querstraße' && x.end === 'b').c.id;
  N.setStructure(net, piece, 0.4, 1, { kind: 'bridge', layer: 1 });
  const joined = N.liftCrossings(net, piece);
  const cs = Object.values(net.corridors);
  const qs = cs.find((c) => c.name === 'Querstraße'), hs = cs.find((c) => c.name === 'Hauptstraße');
  check(joined.length && cs.length === 2 && !net.nodes[node.id], `aufgelöst: ${cs.length} Straßenzüge, Knoten entfernt`);
  const L = N.corridorLength(net, qs);
  const sp = qs.structures?.[0];
  check(sp && near(sp.from * L, 40, 0.5) && sp.to * L > 100 + 5.5 + 3.9 && sp.to * L < 100 + 5.5 + 4.1, `Brücke reicht über die Hauptstraße hinaus (${(sp.from * L).toFixed(1)}–${(sp.to * L).toFixed(1)} m)`);
  check(N.levelAt(qs, 100 / L) === 1 && N.levelAt(hs, 0.5) === 0, 'an der alten Kreuzung: Brücke über Gelände');
  check(!N.checkNet(net).length, 'Netz gültig');
  // erneut verbinden ist nicht möglich: neue Querung derselben Lage findet keinen Schnitt
  check(N.connectCrossings(net, qs.id) === 0, 'kein neuer Knoten an der Brücke');
}

// ---- 3. Dateiformat und Migration ---------------------------------------------
{
  const p = legacyView(structuredClone(scenes.bridge));
  const doc = F.toDoc({ name: 'Brücke', net: p.net });
  const text = F.serialize(doc);
  const back = F.migrate(text);
  check(doc.schema === 3 && F.SCHEMA === 3 && back.from === 'schema 3' && !back.warnings.length, 'Schema 3, Rundweg ohne Warnungen');
  check(JSON.stringify(back.doc.net) === JSON.stringify(p.net), 'Bauwerke bleiben beim Speichern und Laden erhalten');
  const old = JSON.parse(text);
  old.schema = 2;
  for (const c of Object.values(old.net.corridors)) delete c.structures;
  const m2 = F.migrate(old);
  check(m2.from === 'schema 2' && m2.doc.schema === 3 && !m2.warnings.length && !Object.values(m2.doc.net.corridors).some((c) => c.structures), 'Schema 2 (ohne Bauwerke) wird gelesen');
  const broken = JSON.parse(text);
  const c0 = Object.values(broken.net.corridors).find((c) => c.structures);
  c0.structures = [{ kind: 'bridge', layer: 1, from: 0.5, to: 0.4 }, { kind: 'quatsch', layer: 1, from: 0, to: 1 }, { kind: 'tunnel', layer: 0, from: 0.1, to: 0.3 }, 'kaputt'];
  const m3 = F.migrate(broken);
  const fixed = m3.doc.net.corridors[c0.id].structures;
  check(m3.warnings.some((w) => w.includes('behoben')) && fixed?.length === 1 && fixed[0].kind === 'tunnel' && fixed[0].layer === -1 && !N.checkNet(m3.doc.net).length, `beschädigte Bauwerke repariert (${JSON.stringify(fixed)})`);
  let newer = false;
  try {
    F.migrate({ format: 'streetlab', schema: 4, name: 'neu', net: { nodes: {}, corridors: {} } });
  } catch (e) {
    newer = e.newer === true;
  }
  check(newer, 'Schema 4 wird als „neuere Version“ abgelehnt');
  // altes Format mit Straßen: Bauwerk je Stützpunkt → Lage
  const v = legacyView(structuredClone(scenes.bridge));
  const br = Object.values(v.net.corridors).filter((c) => c.name === 'bruecke');
  check(br.length === 2 && br.every((c) => c.structures?.[0]?.kind === 'bridge'), `v1 mit Straßen: Brücke übernommen (${br.map(spans).join(' | ')})`);
  check(!Object.values(v.net.nodes).some((n) => N.armsAt(v.net, n.id).some((x) => x.c.name === 'unten') && N.armsAt(v.net, n.id).some((x) => x.c.name === 'bruecke')), 'v1: Brücke und Straße darunter ohne gemeinsamen Knoten');
  // gemeinsamer Punkt im Inneren der Brücke: kein Knoten, außer eine Straße endet dort
  const T = { version: 1, name: 't', roads: [
    { id: 'g', name: 'g', points: [ll(-50, 0), ll(0, 0), ll(50, 0)], profile: prof(), smooth: false },
    { id: 'b', name: 'b', points: [ll(0, -50), ll(0, -20), ll(0, 0), ll(0, 20), ll(0, 50)], profile: prof(), smooth: false, structures: [{ kind: 'bridge', layer: 1, from: 1, to: 3 }] },
  ] };
  const vt = legacyView(T);
  check(Object.keys(vt.net.corridors).length === 2, 'gemeinsamer Punkt auf verschiedenen Ebenen: kein Knoten');
  T.roads.push({ id: 'r', name: 'r', points: [ll(0, 0), ll(20, 30)], profile: prof(), smooth: false, structures: [{ kind: 'bridge', layer: 1, from: 0, to: 1 }] });
  const vr = legacyView(T);
  check(Object.keys(vr.net.corridors).length === 5, 'Rampe endet dort: verbunden (Gelände und Brücke teilen sich den Punkt)');
}

// ---- 4. Darstellung je Ebene ----------------------------------------------------
const lvOf = (f) => f.properties.lv ?? 0;
for (const name of ['bridge', 'tunnel']) {
  const p = legacyView(structuredClone(scenes[name]));
  const R = new RoadRenderer();
  const built = R.build(p.roads, p.junctions);
  const all = [...built.surfaces.features, ...built.markings.features, ...built.decor.features];
  const kinds = (k, lv) => built.surfaces.features.concat(built.decor.features).filter((f) => f.properties.kind === k && (lv === undefined || lvOf(f) === lv)).length;
  if (name === 'bridge') {
    check(kinds('deck', 1) >= 2 && kinds('railing', 1) >= 4 && kinds('shadow', 1) >= 2, `Brücke: Platte ${kinds('deck', 1)}, Brüstung ${kinds('railing', 1)}, Schatten ${kinds('shadow', 1)}`);
    check(kinds('abutment', 1) === 6, `Widerlager an allen drei Brückenenden, je zwei Flügel (${kinds('abutment', 1)})`);
    const strips = built.surfaces.features.filter((f) => f.properties.roadId === p.roads.find((r) => r.name === 'unten').id && f.properties.stripId);
    check(strips.length && strips.every((f) => lvOf(f) === 0), 'Straße darunter: Gelände');
    const onBridge = built.surfaces.features.filter((f) => f.properties.stripId && lvOf(f) === 1);
    check(onBridge.length > 0, `Fahrbahn auf der Brücke trägt Ebene 1 (${onBridge.length} Flächen)`);
    const junctions = [...new Set([...built.junctions.values()].map((i) => i.key))];
    const jFeat = built.surfaces.features.filter((f) => f.properties.node);
    check(junctions.length === 1 && jFeat.length && jFeat.every((f) => lvOf(f) === 1), `eine Kreuzung — auf der Brücke (Ebene 1), keine mit der Straße darunter`);
    const order = svgOrder(built.surfaces, built.markings, built.decor);
    const firstDeck = order.findIndex((f) => f.properties.kind === 'deck'), lastGround = order.map(lvOf).lastIndexOf(0);
    check(firstDeck > lastGround, 'SVG-Reihenfolge: Brücke über allem Darunterliegenden');
  } else {
    const tunnelStrips = all.filter((f) => lvOf(f) === -1 && f.properties.stripId);
    check(tunnelStrips.length > 0, `Tunnel: Fahrbahn auf Ebene −1 (${tunnelStrips.length} Flächen)`);
    check(kinds('portal', 0) === 6 && kinds('mouth', 0) === 2, `Portale ebenerdig: ${kinds('portal', 0)} Teile (Kopf + 2 Flügel je Ende), ${kinds('mouth', 0)} Öffnungen`);
    check(built.markings.features.filter((f) => lvOf(f) === -1).length > 10, 'gestrichelte Tunnelwände');
    const jFeat = built.surfaces.features.filter((f) => f.properties.node);
    check(jFeat.length && jFeat.every((f) => lvOf(f) === 0), 'Kreuzung darüber auf dem Gelände');
    check([...new Set([...built.junctions.values()].map((i) => i.key))].length === 1, 'nur eine Kreuzung (Tunnel ohne Knoten)');
    const order = svgOrder(built.surfaces, built.markings, built.decor);
    const lastTunnel = order.map(lvOf).lastIndexOf(-1), firstGround = order.findIndex((f) => lvOf(f) === 0);
    check(lastTunnel < firstGround, 'SVG-Reihenfolge: Tunnel unter dem Gelände');
    check(!svgOrder(built.surfaces, built.markings, built.decor, false).some((f) => lvOf(f) < 0), 'SVG ohne Tunnel, wenn ausgeblendet');
  }
  const r = checkRender({ ...p });
  const q = checkQuality(p, r.built, false);
  check(!r.errs.length && !q.length, `${name}: Regeln der Darstellung erfüllt${r.errs.length + q.length ? ': ' + [...r.errs, ...q].slice(0, 4).join(' · ') : ''}`);
}

// ---- 5. inkrementell = vollständig, Rückgängig ----------------------------------
{
  const canon = (built, R) => {
    const items = {};
    for (const it of R.allItems()) items[it.key] = JSON.stringify(['surfaces', 'markings', 'decor'].map((k) => it.feats[k].map((f) => [f.properties, f.geometry])));
    return items;
  };
  let rnd = 4242;
  const random = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (a) => a[Math.floor(random() * a.length)];
  let mismatches = 0, steps = 0, invalid = 0;
  for (const name of ['bridge', 'tunnel', 'all']) {
    const store = Store.memory(structuredClone(scenes[name]));
    const R = new RoadRenderer();
    const build = () => R.build(store.project.roads, store.project.junctions, true, { style: 'de', traffic: false, links: store.project.stripLinks });
    build();
    for (let i = 0; i < 30; i++) {
      const net = store.project.net;
      const cids = Object.keys(net.corridors);
      const op = Math.floor(random() * 7);
      const cid = pick(cids);
      const a0 = random() * 0.6;
      if (op === 0) store.edit((x) => N.setStructure(x, cid, a0, a0 + 0.1 + random() * 0.3, { kind: pick(['bridge', 'tunnel', 'covered']), layer: pick([1, 2, -1]) }));
      else if (op === 1) store.edit((x) => (N.setStructure(x, cid, 0, 1, { kind: 'bridge', layer: 1 }), N.liftCrossings(x, cid)));
      else if (op === 2) store.edit((x) => N.setStructure(x, cid, 0, 1, null));
      else if (op === 3) store.edit((x) => N.splitCorridor(x, cid, 0.3 + random() * 0.4));
      else if (op === 4) store.edit((x) => N.reverseCorridor(x, cid));
      else if (op === 5) store.undo();
      else store.redo();
      if (N.checkNet(store.project.net).length) invalid++;
      const inc = canon(build(), R);
      const R2 = new RoadRenderer();
      R2.build(store.project.roads, store.project.junctions, true, { style: 'de', traffic: false, links: store.project.stripLinks });
      const full = canon(null, R2);
      const keys = new Set([...Object.keys(inc), ...Object.keys(full)]);
      steps++;
      if ([...keys].some((k) => inc[k] !== full[k])) mismatches++;
    }
  }
  check(!mismatches, `Darstellung inkrementell = vollständig nach ${steps} zufälligen Bauwerks-Bearbeitungen${mismatches ? ` (${mismatches} Abweichungen)` : ''}`);
  check(!invalid, 'Netz nach jeder Bearbeitung gültig');
  const store = Store.memory(structuredClone(scenes.bridge));
  const net0 = JSON.stringify(store.project.net);
  const cid = Object.values(store.project.net.corridors).find((c) => c.name === 'unten').id;
  store.edit((x) => N.setStructure(x, cid, 0.1, 0.3, { kind: 'tunnel' }));
  check(store.project.roads.find((r) => r.id === cid).structures?.[0]?.kind === 'tunnel', 'Sicht übernimmt das Bauwerk');
  store.undo();
  check(JSON.stringify(store.project.net) === net0 && !store.project.roads.find((r) => r.id === cid).structures, 'Rückgängig entfernt es wieder');
  store.redo();
  check(store.project.roads.find((r) => r.id === cid).structures?.length === 1, 'Wiederholen setzt es erneut');
}

// ---- 6. Spurnetz, Simulation, SUMO ----------------------------------------------
for (const name of ['bridge', 'tunnel']) {
  const p = legacyView(structuredClone(scenes[name]));
  const built = new RoadRenderer().build(p.roads, p.junctions);
  const net = buildNetwork(p, built.junctions);
  const levels = new Set(net.edges.map((e) => e.level));
  const want = name === 'bridge' ? 1 : -1;
  check(levels.has(0) && levels.has(want), `${name}: Kanten auf Ebene 0 und ${want}`);
  const nodeById = new Map([...net.nodes.values()].map((n) => [n.id, n]));
  const cross = net.conns.filter((c) => {
    const a = net.edges.find((e) => e.id === c.from), b = net.edges.find((e) => e.id === c.to);
    return a.level !== b.level && nodeById.get(a.to).kind === 'junction';
  });
  check(!cross.length, `${name}: keine Verbindung zwischen Ebenen in einer Kreuzung`);
  const sim = new Simulation(net);
  sim.flow = 600;
  let seen = { down: 0, ground: 0, up: 0 }, overlaps = 0;
  for (let i = 0; i < 4000; i++) {
    sim.step(0.1);
    if (i % 25) continue;
    for (const v of sim.vehicles) {
      const l = sim.levelOf(v);
      seen[l < 0 ? 'down' : l > 0 ? 'up' : 'ground']++;
    }
    const f = writeFrame(sim, net.toLngLat([0, 0]));
    const g = groupSlice(f, want < 0 ? 0 : 2).counts.reduce((a, b) => a + b, 0);
    const vLevel = sim.vehicles.filter((v) => Math.sign(sim.levelOf(v)) === want).reduce((n, v) => n + (v.kind === 'tram' ? 3 : 1), 0);
    if (g !== vLevel) overlaps++;
  }
  check(seen[want < 0 ? 'down' : 'up'] > 0 && seen.ground > 0, `${name}: Fahrzeuge fahren ${want < 0 ? 'durch den Tunnel' : 'über die Brücke'} (${JSON.stringify(seen)})`);
  check(!overlaps, `${name}: Bild ordnet Fahrzeuge ihrer Ebene zu`);
  const errs = checkSim(p, built, 4000);
  check(!errs.length, `${name}: Simulation ohne Zusammenstoß und Stau-Fehler${errs.length ? ': ' + errs.slice(0, 3).join(' · ') : ''}`);
  const f = sumoFiles(net, name);
  const z = (f.nodes.match(/ z="/g) ?? []).length;
  check(f.edges.includes('<param key="layer"') && /shape="[^"]*,-?\d+\.\d+,-?6\.00/.test(f.edges), `${name}: SUMO-Kanten mit Ebene und Höhe (${z} Knoten mit z)`);
}

// ---- 7. OSM: Tags, Import echter Gebiete ------------------------------------------
{
  const cases = [
    [{ bridge: 'yes', layer: '1' }, 'bridge1'],
    [{ bridge: 'viaduct' }, 'bridge1'],
    [{ bridge: 'yes', layer: '2' }, 'bridge2'],
    [{ tunnel: 'yes', layer: '-2' }, 'tunnel-2'],
    [{ tunnel: 'yes' }, 'tunnel-1'],
    [{ tunnel: 'building_passage' }, 'covered0'],
    [{ covered: 'yes' }, 'covered0'],
    [{ covered: 'yes', layer: '-1' }, 'tunnel-1'],
    [{ layer: '1' }, 'bridge1'],
    [{ layer: '-1' }, 'tunnel-1'],
    [{ bridge: 'no', tunnel: 'no', layer: '0' }, ''],
    [{}, ''],
  ];
  const got = cases.map(([t]) => { const s = structureFromTags({ highway: 'primary', ...t }); return s ? `${s.kind}${s.layer}` : ''; });
  const bad = cases.filter(([, w], i) => got[i] !== w);
  check(!bad.length, `Tags → Bauwerk (${cases.length} Fälle)${bad.length ? ': ' + bad.map(([t, w]) => `${JSON.stringify(t)} erwartet ${w}`).join(', ') : ''}`);
}
for (const [file, bb, expect] of [
  ['osm-wilhelma', '9.1990,48.8000,9.2120,48.8080', { bridge: 1, tunnel: 3 }],
  ['osm-echterdingen', '9.0090,48.6410,9.0230,48.6490', { bridge: 1, tunnel: 0 }],
  ['osm-stuttgart', '9.1650,48.7760,9.1760,48.7830', { bridge: 0, tunnel: 1, covered: 1 }],
]) {
  const res = osmToRoads(JSON.parse(readFileSync(`scripts/fixtures/${file}.json`, 'utf8')), bb.split(',').map(Number));
  const legacy = { roads: res.roads, junctions: res.junctions };
  const net = N.fromProject(legacy);
  tidyImport(net, Object.keys(net.corridors));
  const cs = Object.values(net.corridors);
  const count = (k) => cs.filter((c) => c.structures?.some((x) => x.kind === k)).length;
  const counts = { bridge: count('bridge'), tunnel: count('tunnel'), covered: count('covered') };
  check(Object.entries(expect).every(([k, v]) => counts[k] === v), `${file}: Bauwerke übernommen ${JSON.stringify(counts)}`);
  // kein Knoten verbindet ein Bauwerks-Inneres mit dem Gelände: an jedem Knoten mit ≥ 3 Armen gleiche Ebene oder Rampenende
  let mixed = 0;
  for (const n of Object.values(net.nodes)) {
    const arms = N.armsAt(net, n.id);
    if (arms.length < 3) continue;
    const lv = new Set(arms.map((x) => N.levelAtEnd(x.c, x.end)));
    if (lv.size > 1 && [...lv].filter((l) => l !== 0).length > 1) mixed++;
  }
  check(!mixed && !N.checkNet(net).length, `${file}: keine Kreuzung zwischen zwei Bauwerks-Ebenen, Netz gültig`);
  // Tunnel und Brücken kreuzen andere Straßen ohne Knoten: Schnittpunkte ohne gemeinsamen Knoten
  const project = { net, ...N.toRoads(net) };
  const r = checkRender(project);
  const lv = new Set(r.built.surfaces.features.map(lvOf));
  check(Object.entries(counts).every(([k, v]) => !v || k === 'covered' || lv.has(k === 'bridge' ? 1 : [...lv].find((x) => x < 0))), `${file}: Ebenen in der Darstellung ${JSON.stringify([...lv].sort())}`);
  const errs = [...r.errs, ...checkQuality(project, r.built, true)];
  check(!errs.length, `${file}: Regeln erfüllt${errs.length ? ': ' + errs.slice(0, 4).join(' · ') : ''}`);
  if (file === 'osm-wilhelma') {
    const tun = cs.filter((c) => c.structures?.some((x) => x.kind === 'tunnel'));
    const crossesGround = tun.some((t) => {
      const P = N.corridorPoints(net, t);
      return cs.some((o) => !o.structures && o !== t && N.corridorPoints(net, o).some((q, i, Q) => i > 0 && P.some((p, j) => j > 0 && segX(P[j - 1], p, Q[i - 1], q))));
    });
    check(crossesGround, 'Wilhelma: Rosensteintunnel unterquert Straßen (ohne Knoten)');
    // Simulation: Verkehr durch den Tunnel; Meldungen ohne Ebenenbezug sind älter (Sackgassen im
    // Ausschnitt, Spurwechsel) und werden nur gezählt
    const nw = buildNetwork(project, r.built.junctions);
    const sim = new Simulation(nw);
    sim.flow = 600;
    let down = 0;
    for (let i = 0; i < 3000; i++) {
      sim.step(0.1);
      if (i % 20 === 0) down += sim.vehicles.filter((v) => sim.levelOf(v) < 0).length;
    }
    check(down > 0 && nw.edges.some((e) => e.level < 0), `Wilhelma: Fahrzeuge fahren durch den Rosensteintunnel (${down} Fahrzeug-Bilder unter dem Gelände)`);
    const sims = checkSim(project, r.built, 3000);
    const levelErrs = sims.filter((e) => /Zusammenstoß/.test(e) && nw.edges.some((x) => x.level && e.includes(x.id)));
    check(!levelErrs.length, `Wilhelma: kein Zusammenstoß auf Brücke oder im Tunnel (${sims.length} ältere Meldungen ohne Ebenenbezug)${levelErrs.length ? ': ' + levelErrs.join(' · ') : ''}`);
  }
}
function segX(a, b, c, d) {
  const cr = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  return cr(c, d, a) * cr(c, d, b) < 0 && cr(a, b, c) * cr(a, b, d) < 0;
}

console.log(failed ? `\n${failed} Fehler` : '\nalles ok');
process.exit(failed ? 1 : 0);
