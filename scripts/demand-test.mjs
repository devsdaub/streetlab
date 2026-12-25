// Nachfrage nach Straßenart ohne Browser: Klassenwerte, Quellen (Zählung > eigener Wert > DTV >
// Sackgasse > pauschal > Straßenart), DTV-Umrechnung, Sackgassen, Straßenart beim Teilen und
// Zusammenfügen, Import-Marken (cls, ref, cut), alte Projekte, Verkehrszählung BW, Stau vorher/nachher.
// Aufruf: node scripts/demand-test.mjs   (SCENARIO=1: nur Szenario-Zahlen ausgeben)
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync(
  'npx --yes esbuild src/model.ts src/simdemand.ts src/osm.ts src/render.ts src/network.ts src/sim.ts src/svz.ts src/core/legacy.ts src/core/net.ts src/core/format.ts src/core/tidy.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error',
  { stdio: 'inherit' },
);
const D = await import('./.build/simdemand.js');
const N = await import('./.build/core/net.js');
const F = await import('./.build/core/format.js');
const { legacyView } = await import('./.build/core/legacy.js');
const { tidyImport } = await import('./.build/core/tidy.js');
const { osmToRoads } = await import('./.build/osm.js');
const { RoadRenderer } = await import('./.build/render.js');
const { buildNetwork } = await import('./.build/network.js');
const S = await import('./.build/sim.js');
const Z = await import('./.build/svz.js');
const M = await import('./.build/model.js');

// IDs beim Import (Math.random) reproduzierbar: gleiches Netz bei jedem Lauf
{
  let a = 1;
  Math.random = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const O = [9.1706, 48.7795];
const kx = Math.cos((O[1] * Math.PI) / 180);
const ll = (x, y) => [O[0] + x / (111320 * kx), O[1] + y / 111320];
let sid = 0;
const St = (type, width, dir = 1) => ({ id: 'd' + sid++, type, width, dir, lineRight: 'auto' });
const wohn = () => [St('sidewalk', 2.5), St('parking', 2), St('drive', 3, -1), St('drive', 3, 1), St('parking', 2), St('sidewalk', 2.5)];
const haupt = () => [St('sidewalk', 2.5), St('bike', 2, -1), St('drive', 3.25, -1), St('drive', 3.25, 1), St('bike', 2, 1), St('sidewalk', 2.5)];
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
/** Projekt (altes Format) → Sicht mit Netz → Spurnetz */
const view = (p) => ({ ...p, ...legacyView(p) });
const networkOf = (v) => buildNetwork(v, new RoadRenderer().build(v.roads, v.junctions ?? {}).junctions);

if (!process.env.SCENARIO) {
  // ---- 1. Klassenwerte und Schätzung ----
  const C = D.CLASS_FLOW;
  check(D.ROAD_CLASSES.every((c, i, a) => i === 0 || C[a[i - 1]] > C[c]), 'Werte je Fahrstreifen fallen mit der Straßenart');
  check(C.primary === 700 && C.secondary === 370 && C.tertiary === 180 && C.residential === 50 && C.living_street === 15 && C.service === 8, `Tabelle: ${D.ROAD_CLASSES.map((c) => `${c} ${C[c]}`).join(', ')}`);
  // Querschnitt Region Stuttgart (SVZ 2024): Landesstraße ~670, Kreisstraße ~320 Kfz/h, Richtungsanteil 0,55, ein Streifen je Richtung
  check(near(C.secondary, 670 * 0.55, 20) && near(C.tertiary, 320 * 0.55, 10), 'Landes-/Kreisstraße passen zum Querschnitt der SVZ');
  check(D.ROAD_CLASSES.every((c) => D.DEAD_END_FLOW[c] <= 40) && D.DEAD_END_FLOW.residential === 15, 'Sackgassen: höchstens 40, Wohnstraße 15 Kfz/h');
  check(D.classFromHighway('primary_link') === 'primary' && D.classFromHighway('pedestrian') === 'service' && D.classFromHighway('footway') === undefined, 'OSM highway → Straßenart');
  const est = (name) => D.estimateClass(M.presetProfile(M.PRESETS.findIndex((x) => x.name === name)));
  const want = {
    'Wohnstraße, beidseitig Parken': 'residential',
    'Hauptstraße 2+2': 'primary',
    'Hauptstraße mit Radstreifen': 'secondary',
    'Busstreifen beidseitig': 'secondary',
    Landstraße: 'secondary',
    'Schnellstraße 2+2': 'trunk',
    'Einbahnstraße mit Gegenrichtungsradeln': 'residential',
  };
  const got = Object.fromEntries(Object.keys(want).map((n) => [n, est(n)]));
  check(JSON.stringify(got) === JSON.stringify(want), `Schätzung aus Vorlagen: ${Object.entries(got).map(([n, c]) => `${n} → ${c}`).join('; ')}`);
  check(D.estimateClass([St('drive', 3.25, -1), St('drive', 3.25, 1)]) === 'tertiary' && D.estimateClass([St('drive', 3.0, -1), St('drive', 3.0, 1)], 30) === 'residential' && D.estimateClass([St('drive', 3, -1), St('drive', 3, 1)], 7) === 'living_street', 'Schätzung ohne Vorlage: 3,25 m Sammelstraße, Tempo 30 Wohnstraße, Schritt verkehrsberuhigt');

  // ---- 2. DTV ----
  check(near(D.peakFromDtv(20400), 20400 * 0.08 * 0.55, 0.01), `Bundesstraße DTV 20.400 → ${D.peakFromDtv(20400).toFixed(0)} Kfz/h je Richtung (8 % × 0,55)`);
  check(near(D.dtvShare(2000), 0.1, 1e-9) && near(D.dtvShare(10000), 0.08, 1e-9) && near(D.dtvShare(6000), 0.09, 1e-9), 'Spitzenanteil 10 % schwach … 8 % stark belastet');
  check(near(D.peakFromDtv(10000, true), 10000 * 0.08, 0.01), 'Richtungsfahrbahn mit eigenem DTV: ohne Richtungsaufteilung');

  // ---- 3. Reihenfolge der Quellen ----
  const base = { role: 'entry', cls: 'residential', lanes: 2 };
  const order = [
    [{ ...base, own: 400, dtv: 5000, flat: 250 }, 'own', 400],
    [{ ...base, dtv: 5000, flat: 250, role: 'dead' }, 'dtv', 5000 * D.dtvShare(5000) * 0.55],
    [{ ...base, flat: 250, role: 'dead' }, 'dead', 15],
    [{ ...base, flat: 250 }, 'flat', 500],
    [{ ...base }, 'class', 100],
  ];
  check(order.every(([o, src, v]) => D.peakOf(o).source === src && near(D.peakOf(o).peak, v, 0.01)), 'eigener Wert > DTV > Sackgasse > pauschal > Straßenart');
  check(D.sourceLabel('class', 'residential') === 'geschätzt (Wohnstraße)' && D.sourceLabel('dtv', 'primary', 20400, '73201110') === 'gemessen: SVZ 2024, Zählstelle 73201110', 'Herkunft als Text');

  // in der Simulation: Zählung > eigener Wert > Straßenart
  const line = view({ version: 1, name: 'Linie', roads: [{ id: 'w', name: 'Weg', points: [ll(0, 0), ll(300, 0)], profile: wohn(), smooth: false }] });
  const lnet = networkOf(line);
  const probe = new S.Simulation(lnet, { profile: null });
  const ids = probe.entries().map((e) => e.id).sort();
  const at = (sim, id) => sim.entries().find((e) => e.id === id);
  check(ids.length === 2 && probe.entries().every((e) => e.source === 'class' && e.cls === 'residential' && e.clsEst && near(e.demand, 50, 0.01)), `gezeichnete Wohnstraße: beide Enden Zufahrt, geschätzt 50 Kfz/h (${probe.entries().map((e) => e.demand).join(', ')})`);
  const counts = Array(24).fill(null);
  counts[8] = 333;
  const mix = new S.Simulation(lnet, { profile: null, startClock: 8.5 * 3600, entries: { [ids[0]]: { flow: 400, counts }, [ids[1]]: { flow: 400 } } });
  check(at(mix, ids[0]).source === 'count' && near(at(mix, ids[0]).demand, 333, 0.5) && at(mix, ids[1]).source === 'own' && at(mix, ids[1]).demand === 400, 'Zählung überstimmt eigenen Wert, eigener Wert die Schätzung');
  const flat = new S.Simulation(lnet, { profile: null, flow: 250 });
  check(flat.entries().every((e) => e.source === 'flat' && e.demand === 250), 'pauschal je Fahrstreifen wie früher (250)');
  const half = new S.Simulation(lnet, { profile: null, demand: 0.5 });
  check(half.entries().every((e) => near(e.demand, 25, 0.01)), 'Gesamtmenge skaliert die Schätzung');

  // ---- 4. Sackgasse ohne Netzzufahrt ----
  {
    const p = view({
      version: 1,
      name: 'Sackgasse',
      roads: [
        { id: 'h', name: 'Haupt', points: [ll(0, 0), ll(200, 0), ll(400, 0)], profile: haupt(), smooth: false, cls: 'secondary', osm: { ways: [1] }, ends: { a: { cut: true }, b: { cut: true } } },
        { id: 's', name: 'Stich', points: [ll(200, 0), ll(200, 150)], profile: wohn(), smooth: false, cls: 'residential', osm: { b: 99, ways: [2] }, ends: { b: { cut: false } } },
      ],
      junctions: { [key(ll(200, 0))]: { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: false, stopLines: true, control: 'stoplines', rbRadius: 15, rbLane: 6.5 } },
    });
    const sim = new S.Simulation(networkOf(p), { profile: null });
    const dead = sim.entries().find((e) => e.id.startsWith('s:'));
    const main = sim.entries().filter((e) => e.id.startsWith('h'));
    check(dead?.role === 'dead' && dead.why === 'osm' && dead.source === 'dead' && dead.demand === 15, `OSM-Sackgasse: nur Anliegerverkehr (${dead?.demand} Kfz/h, ${dead?.why})`);
    check(main.length === 2 && main.every((e) => e.role === 'entry' && e.why === 'cut' && e.demand === 370), 'abgeschnittene Hauptstraße: volle Zufahrt 370 Kfz/h');
    // Ziele: Sackgasse zieht kaum Fahrten an
    const ends = new Map();
    const orig = sim.remove.bind(sim);
    sim.remove = (v, arrived) => {
      if (arrived && v.dest >= 0) ends.set(sim.net.edges[v.dest].roadId, (ends.get(sim.net.edges[v.dest].roadId) ?? 0) + 1);
      return orig(v, arrived);
    };
    for (let i = 0; i < 9000; i++) sim.step(0.1);
    const toDead = ends.get('s') ?? 0, toMain = [...ends].filter(([k]) => k !== 's').reduce((a, [, v]) => a + v, 0);
    check(toMain > 20 && toDead / Math.max(1, toMain + toDead) < 0.05, `Ziele nach Straßenart: ${toDead} in die Sackgasse, ${toMain} auf die Hauptstraße`);
    // von Hand umschalten
    const role = view({ ...p, roads: p.roads.map((r) => (r.id === 's' ? { ...r, ends: { b: { cut: false, role: 'entry' } } } : r)) });
    const sim2 = new S.Simulation(networkOf(role), { profile: null });
    const e2 = sim2.entries().find((e) => e.id.startsWith('s:'));
    check(e2.role === 'entry' && e2.why === 'user' && e2.demand === 50, 'von Hand Zufahrt: Wohnstraße 50 Kfz/h je Streifen');
  }

  // ---- 5. Straßenart beim Teilen, Heilen, Zusammenführen ----
  {
    const v = view({ version: 1, name: 'T', roads: [{ id: 'k', name: 'K 1', points: [ll(0, 0), ll(300, 0)], profile: haupt(), smooth: false, cls: 'tertiary', dtv: 4000, ref: 'K 1' }] });
    const net = v.net;
    check(net.corridors.k.cls === 'tertiary' && net.corridors.k.dtv === 4000 && net.corridors.k.ref === 'K 1', 'fromProject übernimmt cls, dtv, ref');
    const mid = N.splitCorridor(net, 'k', 0.5);
    const parts = Object.values(net.corridors);
    check(parts.length === 2 && parts.every((c) => c.cls === 'tertiary' && c.dtv === 4000 && c.ref === 'K 1'), 'Teilen: beide Teile behalten Straßenart, DTV, Nummer');
    check(N.healNode(net, mid) && Object.values(net.corridors).length === 1 && Object.values(net.corridors)[0].cls === 'tertiary', 'Heilen: zusammengefügt mit Straßenart');
    const mid2 = N.splitCorridor(net, 'k', 0.5);
    const other = Object.values(net.corridors).find((c) => c.id !== 'k');
    N.setCorridorProps(net, other.id, { cls: 'residential' });
    check(!N.healNode(net, mid2), 'andere Straßenart: kein Zusammenfügen');
    N.setCorridorProps(net, other.id, { cls: undefined });
    check(N.joinAt(net, mid2, 'k', other.id, true) !== null && net.corridors.k.cls === 'tertiary', 'Zusammenführen ohne Art am zweiten Teil: Art des ersten bleibt');
    const r = N.deriveRoad(net, net.corridors.k).road;
    check(r.cls === 'tertiary' && r.dtv === 4000 && r.ref === 'K 1', 'abgeleitete Straße trägt cls, dtv, ref');
    N.setEndRole(net, net.corridors.k.a, 'dead');
    check(N.deriveRoad(net, net.corridors.k).road.ends?.a?.role === 'dead', 'Rolle am Knoten erscheint an der Straße');
  }

  // ---- 6. Import-Fixture: cls, ref, cut ----
  {
    const node = (id, x, y) => ({ type: 'node', id, lon: ll(x, y)[0], lat: ll(x, y)[1] });
    const data = {
      elements: [
        node(1, -300, 0), node(2, 0, 0), node(3, 100, 0), node(4, 300, 0),
        node(5, 0, 120),
        node(6, 100, 80), node(7, 100, 300),
        { type: 'way', id: 11, nodes: [1, 2, 3, 4], tags: { highway: 'primary', ref: 'B 14', name: 'Hauptstraße' } },
        { type: 'way', id: 12, nodes: [2, 5], tags: { highway: 'residential', name: 'Stichweg' } },
        { type: 'way', id: 13, nodes: [3, 6, 7], tags: { highway: 'tertiary_link', name: 'Rampe' } },
      ],
    };
    const [w, s] = ll(-200, -150), [e, n] = ll(200, 200);
    const res = osmToRoads(data, [w, s, e, n]);
    const byWay = (id) => res.roads.filter((r) => r.osm?.ways?.includes(id));
    const main = byWay(11), stich = byWay(12)[0], ramp = byWay(13)[0];
    const mainEnds = main.flatMap((r) => [r.ends?.a, r.ends?.b]).filter(Boolean);
    check(main.length >= 1 && main.every((r) => r.cls === 'primary' && r.ref === 'B 14'), 'Import: Hauptstraße mit Straßenart und Nummer');
    check(mainEnds.filter((m) => m.cut === true).length === 2, 'Import: beide Randschnitte der Hauptstraße abgeschnitten');
    const stichEnd = stich?.osm?.b === 5 ? stich.ends?.b : stich?.ends?.a;
    check(stich?.cls === 'residential' && stichEnd?.cut === false, 'Import: Stichweg endet in OSM → cut: false');
    check(ramp?.cls === 'tertiary' && [ramp.ends?.a, ramp.ends?.b].some((m) => m?.cut === true), 'Import: Rampe tertiary_link → tertiary, am Rand abgeschnitten');
    const v = view({ version: 1, name: 'Import', roads: res.roads, junctions: res.junctions });
    const net = networkOf(v);
    const roles = [...net.nodes.values()].filter((x) => x.end).map((x) => `${x.end.role}/${x.end.why}`).sort();
    check(JSON.stringify(roles) === JSON.stringify(['dead/osm', 'entry/cut', 'entry/cut', 'entry/cut']), `Spurnetz: Rollen der Enden ${roles.join(', ')}`);
  }

  // ---- 7. Alte Projekte ----
  {
    const old = {
      version: 1,
      name: 'Alt',
      roads: [
        { id: 'a', name: 'Alt-OSM', points: [ll(0, 0), ll(200, 0)], profile: wohn(), smooth: false, osm: { b: 42, ways: [7] } },
        { id: 'b', name: 'Alt-Sammel', points: [ll(200, 0), ll(200, 100)], profile: wohn(), smooth: false, osm: { b: 43, ways: [8] } },
        { id: 'c', name: 'Gezeichnet', points: [ll(200, 0), ll(400, 0)], profile: wohn(), smooth: false },
      ],
    };
    const { doc } = F.migrate(JSON.stringify(old));
    check(Object.values(doc.net.nodes).every((n) => n.cut === undefined && !n.role) && Object.values(doc.net.corridors).every((c) => !c.cls), 'altes Projekt lädt ohne Marken und Straßenart');
    // b liegt mitten im Netz (Rand = 100 m Abstand nicht erreicht) → Heuristik
    const v = { ...doc, ...N.toRoads(doc.net) };
    const net = networkOf(v);
    const roleOf = (rid) => [...net.nodes.values()].find((n) => n.end && net.edges.some((e) => e.roadId === rid && (e.from === n.id || e.to === n.id)))?.end;
    check(roleOf('a')?.role === 'entry' && roleOf('a')?.why === 'heuristic', 'alt, Ende ohne OSM-Knoten am Rand: Zufahrt (Heuristik)');
    check(roleOf('c')?.role === 'entry' && roleOf('c')?.why === 'drawn', 'alt, gezeichnet: Zufahrt');
    check(D.endRoleOf({ osmNode: true, fromOsm: true, cls: 'residential', nearEdge: false }).role === 'dead' && D.endRoleOf({ osmNode: true, fromOsm: true, cls: 'tertiary', nearEdge: false }).role === 'entry' && D.endRoleOf({ osmNode: true, fromOsm: true, cls: 'residential', nearEdge: true }).role === 'entry', 'Heuristik: OSM-Ende Wohnstraße innen Sackgasse, ab Sammelstraße oder am Rand Zufahrt');
    const bad = structuredClone(doc);
    const c0 = Object.values(bad.net.corridors)[0];
    c0.cls = 'feldweg';
    c0.dtv = -3;
    Object.values(bad.net.nodes)[0].role = 'quer';
    const fixed = F.migrate(JSON.stringify(bad));
    const c1 = fixed.doc.net.corridors[c0.id];
    check(!c1.cls && !c1.dtv && !Object.values(fixed.doc.net.nodes)[0].role, 'unbekannte Straßenart, DTV, Rolle werden beim Laden verworfen');
    const round = F.migrate(F.serialize(F.toDoc({ name: 'R', net: legacyView({ roads: [{ id: 'r', name: 'R', points: [ll(0, 0), ll(100, 0)], profile: wohn(), smooth: false, cls: 'service', dtv: 900, ends: { a: { cut: true }, b: { role: 'dead' } } }] }).net })));
    const rc = round.doc.net.corridors.r;
    check(rc.cls === 'service' && rc.dtv === 900 && round.doc.net.nodes[rc.a].cut === true && round.doc.net.nodes[rc.b].role === 'dead', 'Speichern/Laden behält cls, dtv, cut, role');
  }

  // ---- 8. Verkehrszählung BW ----
  {
    const prim = () => [St('sidewalk', 2.5), St('drive', 3.5, -1), St('drive', 3.5, 1), St('sidewalk', 2.5)];
    const one = () => [St('drive', 3.5, 1), St('drive', 3.5, 1)];
    const R = (id, pts, profile, extra) => ({ id, name: id, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: false, ...extra });
    const v = legacyView({
      roads: [
        R('A', [[0, 0], [200, 0]], prim(), { ref: 'B 14', cls: 'primary' }),
        R('B', [[200, 0], [400, 0]], prim(), { ref: 'B 14;B 27', cls: 'primary' }),
        R('C', [[0, 25], [200, 25]], prim(), { ref: 'L 1100', cls: 'secondary' }),
        R('D', [[400, 0], [600, 0]], prim(), { ref: 'B 14', cls: 'primary' }),
        R('E', [[400, -100], [400, 0], [400, 100]], prim(), { ref: 'L 5', cls: 'secondary' }),
        R('F1', [[1000, 0], [1200, 0], [1210, 6]], one(), { ref: 'B 10', cls: 'primary' }),
        R('F2', [[1210, 6], [1200, 12], [1000, 12]], one(), { ref: 'B 10', cls: 'primary' }),
        R('G', [[1210, 6], [1400, 6]], prim(), { ref: 'B 10', cls: 'primary' }),
      ],
    });
    const net = v.net;
    const st = [
      { id: 'S1', klasse: 'B', nummer: '14', lngLat: ll(100, 5), dtv: 10000 },
      { id: 'S2', klasse: 'B', nummer: '10', lngLat: ll(1100, 6), dtv: 40000 },
      { id: 'S3', klasse: 'K', nummer: '999', lngLat: ll(100, 10), dtv: 777 },
    ];
    const res = Z.assignSvz(net, st);
    const c = (id) => net.corridors[id];
    check(c('A').dtv === 10000 && c('A').svz === 'S1' && !c('C').dtv, 'Zählstelle → nächster Straßenzug mit passender Nummer, nicht die L 1100 daneben');
    check(c('B').dtv === 10000 && c('B').svz === 'S1', 'weitergegeben entlang „B 14“ (auch in der Liste „B 14;B 27“)');
    check(!c('D').dtv, 'Stopp am großen Knoten (Landesstraße kreuzt)');
    check(c('F1').dtv === 20000 && c('F2').dtv === 20000 && c('G').dtv === 40000, 'Richtungsfahrbahnen je 50 %, danach beide Richtungen wieder ganz');
    check(res.stations.length === 2 && res.unmatched.includes('S3') && res.corridors === 5, `Ergebnis: ${res.stations.length} Zählstellen, ${res.corridors} Straßenzüge, ohne Treffer ${res.unmatched.join(',')}`);
    // erneut: ersetzt, eigener Wert bleibt
    N.setCorridorProps(net, 'D', { dtv: 1234 });
    Z.assignSvz(net, st.slice(1));
    check(!c('A').dtv && !c('A').svz && c('D').dtv === 1234 && !c('D').svz, 'erneut übernehmen ersetzt SVZ-Werte, eigener DTV bleibt');
    // echte Datei
    const real = Z.parseSvz(readFileSync('public/data/svz-bw-2024.csv', 'utf8'));
    const multi = real.find((s) => s.id === '62221200');
    check(real.length === 5628 && multi?.klasse === 'L' && multi.nummer === '508' && multi.dtv === 6626, `SVZ-Datei: ${real.length} Zählstellen gelesen, 10 mit DTV 0 übergangen (Anführungszeichen mit Zeilenumbruch)`);
  }
}

// ---- 9. Stau-Szenario vorher/nachher ----
/**
 * Hauptstraße (Landesstraße, 1,8 km, je Richtung ein Streifen) mit acht Wohnstraßen-Seitenarmen
 * („Vorfahrt gewähren“); jeder Arm endet an einer Querstraße mit einem am Rand abgeschnittenen
 * Ende und einem Wendehammer (Weg endet in OSM). Wie ein OSM-Import markiert.
 */
function scenario() {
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
  return { version: 1, name: 'Hauptstraße mit Wohnstraßen', roads, junctions };
}

/** Wie früher: alle offenen Enden volle Zufahrten mit 250 Kfz/h je Fahrstreifen */
function asBefore(net) {
  for (const n of net.nodes.values()) if (n.end) n.end = { role: 'entry', why: 'drawn' };
  for (const e of net.edges) delete e.dtv;
  return net;
}

/** 30 min ab 8 Uhr Werktag, mit Verkehr beginnen; Kennzahlen nach 10, 20, 30 min */
function run(net, cfg) {
  const sim = new S.Simulation(net, { startClock: 8 * 3600, profile: D.WERKTAG, ...cfg });
  sim.populate(sim.autoCount());
  const at = {};
  for (let i = 1; i <= 18000; i++) {
    sim.step(0.1);
    if (i % 6000 === 0) at[i / 600] = sim.stats().backlog;
  }
  const s = sim.stats();
  const side = sim.entries().filter((e) => !/^haupt/.test(e.id) && e.cls === 'residential').reduce((a, e) => a + e.backlog, 0);
  return { backlog: at, delay: s.meanDelay, throughput: s.throughput, demand: s.demand, queue: s.maxQueue, side, vehicles: s.vehicles, sim };
}
const fmt = (r) => `Warten an Zufahrten ${r.backlog[10]}/${r.backlog[20]}/${r.backlog[30]} (10/20/30 min), davon Wohnstraßen ${r.side}, ⌀ Verlustzeit ${r.delay.toFixed(0)} s, Durchsatz ${Math.round(r.throughput)} Kfz/h, Nachfrage ${Math.round(r.demand)} Kfz/h, längster Rückstau ${Math.round(r.queue)} m`;

{
  const v = view(scenario());
  const before = run(asBefore(networkOf(v)), { flow: 250 });
  const after = run(networkOf(v), {});
  console.log(`Szenario vorher:  ${fmt(before)}`);
  console.log(`Szenario nachher: ${fmt(after)}`);
  check(before.backlog[30] > before.backlog[10] && before.backlog[30] > 50, 'vorher: Rückstau an den Zufahrten wächst dauerhaft');
  check(after.backlog[30] <= 5 && after.side <= 3, 'nachher: kein wachsender Rückstau, Wohnstraßen kommen auf die Hauptstraße');
  check(after.delay < before.delay, 'nachher weniger Verlustzeit');
  // gleicher Seed → gleiche Zahlen
  const again = run(networkOf(v), {});
  check(again.backlog[30] === after.backlog[30] && again.delay === after.delay && again.throughput === after.throughput, 'deterministisch bei gleichem Seed');
}

// ---- 10. OSM-Fixture Stuttgart-Mitte ----
{
  const data = JSON.parse(readFileSync('scripts/fixtures/osm-stuttgart.json', 'utf8'));
  const bbox = [9.165, 48.776, 9.176, 48.783];
  const res = osmToRoads(data, bbox);
  const legacy = { version: 1, name: 'Stuttgart', roads: res.roads, junctions: res.junctions };
  const net0 = N.fromProject(legacy);
  tidyImport(net0, Object.keys(net0.corridors));
  // Zählstelle (Testwert) auf der B 27: Wert kommt am Straßenzug an
  // am liebsten ein Straßenzug mit offenem Ende, an dem Verkehr einfährt (Zufahrt zeigt den Wert)
  const b27s = Object.values(net0.corridors).filter((c) => Z.refsOf(c.ref).includes('B27'));
  const entersAt = (c, end) =>
    N.corridorsAt(net0, c[end]).length === 1 && c.cross[end === 'a' ? 0 : c.cross.length - 1].profile.some((x) => x.type === 'drive' && x.dir === (end === 'a' ? 1 : -1));
  const open = (c) => entersAt(c, 'a') || entersAt(c, 'b');
  const b27 = b27s.find(open) ?? b27s[0];
  const mid = (q) => {
    const k = Math.floor((q.length - 1) / 2);
    return [(q[k][0] + q[k + 1][0]) / 2, (q[k][1] + q[k + 1][1]) / 2];
  };
  const ptB = b27 ? mid(N.corridorPoints(net0, b27)) : null;
  const svz = ptB ? Z.assignSvz(net0, [{ id: 'TEST-B27', klasse: 'B', nummer: '27', lngLat: ptB, dtv: 30000 }]) : null;
  const realHits = Z.assignSvz(structuredClone(net0), Z.parseSvz(readFileSync('public/data/svz-bw-2024.csv', 'utf8'))).stations.length;
  const p = { ...legacy, net: net0, ...N.toRoads(net0) };
  const net = networkOf(p);
  const ends = [...net.nodes.values()].filter((n) => n.end);
  const tally = (f) => ends.filter(f).length;
  console.log(`Stuttgart: ${ends.length} offene Enden, ${tally((n) => n.end.role === 'entry')} Zufahrten (${tally((n) => n.end.why === 'cut')} abgeschnitten), ${tally((n) => n.end.role === 'dead')} Sackgassen; echte SVZ-Zählstellen im Ausschnitt: ${realHits}`);
  check(tally((n) => n.end.why === 'cut') > 5 && tally((n) => n.end.role === 'dead') > 0, 'Stuttgart: Randschnitte und Sackgassen unterschieden');
  check(!!svz && svz.corridors >= 1 && Object.values(net0.corridors).some((c) => c.svz === 'TEST-B27' && c.dtv), `Stuttgart: Straßenzug der B 27 mit Zählstelle bekommt den gemessenen Wert (${svz?.corridors} Straßenzüge)`);
  const before = run(asBefore(networkOf(p)), { flow: 250 });
  const after = run(net, {});
  const measured = after.sim.entries().filter((e) => e.source === 'dtv');
  console.log(`Stuttgart vorher:  ${fmt(before)}`);
  console.log(`Stuttgart nachher: ${fmt(after)}; Zufahrten mit gemessenem DTV: ${measured.map((e) => `${e.id} ${Math.round(e.demand)} Kfz/h`).join(', ') || 'keine'}`);
  check(before.side > 30 && after.side <= 3, `Stuttgart: Wohnstraßen-Zufahrten vorher ${before.side} wartend, nachher ${after.side}`);
  check(measured.length >= 1 && measured.every((e) => e.svz === 'TEST-B27'), 'Stuttgart: Zufahrt der B 27 nimmt die Menge aus dem gemessenen DTV');
}

process.exit(failed ? 1 : 0);
