// Regelung je Zufahrt, Abbiegepfeile, Inseln, Stadtgrenze und Bahn beim OSM-Import, dazu die
// Simulation eines teilweise signalisierten Knotens. Ohne Browser, feste Erwartungen.
// Aufruf: node scripts/control-test.mjs
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build-control', { recursive: true });
execSync(
  'npx --yes esbuild src/osm.ts src/osmtiles.ts src/render.ts src/network.ts src/sim.ts src/simsignal.ts src/core/legacy.ts src/core/net.ts src/core/tidy.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build-control --log-level=error',
  { stdio: 'inherit' },
);
const { osmToRoads, profileFromTags, controlHits, insidePolygon } = await import('./.build-control/osm.js');
const { tilesFor } = await import('./.build-control/osmtiles.js');
const N = await import('./.build-control/core/net.js');
const { legacyView } = await import('./.build-control/core/legacy.js');
const { RoadRenderer } = await import('./.build-control/render.js');
const { buildNetwork } = await import('./.build-control/network.js');
const S = await import('./.build-control/sim.js');
const Sig = await import('./.build-control/simsignal.js');

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const load = (f) => JSON.parse(readFileSync(`scripts/fixtures/${f}`, 'utf8'));
const key = (p) => `${p[0].toFixed(8)},${p[1].toFixed(8)}`;

// ---- Regelung je Arm an echten Knoten ----

/** Ausschnitt um die vier Stellen (west, süd, ost, nord) */
const SPOTS = {
  vaihingen: { file: 'osm-vaihingen-universitaetsstrasse.json', box: [9.1080, 48.7440, 9.1180, 48.7490] },
  heslach: { file: 'osm-heslach-burgstallstrasse.json', box: [9.1410, 48.7525, 9.1490, 48.7565] },
  boeblinger: { file: 'osm-boeblinger-strasse.json', box: [9.1280, 48.7388, 9.1325, 48.7415] },
  schattenring: { file: 'osm-schattenring-gaeubahntunnel.json', box: [9.1150, 48.7555, 9.1250, 48.7605] },
};

/** Regelung des Arms, auf den ein Ampel-/Schildknoten wirkt (null = keinem Arm zugeordnet) */
function ruleOfControl(spot, osmId) {
  const data = load(spot.file);
  const res = osmToRoads(data, spot.box);
  const CL = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian)(_link)?$/;
  const nodes = new Map();
  for (const e of data.elements) if (e.type === 'node' && (e.tags || !nodes.has(e.id))) nodes.set(e.id, e);
  const ways = data.elements.filter((e) => e.type === 'way' && CL.test(e.tags?.highway ?? '') && e.nodes.every((id) => nodes.has(id)));
  const o = [(spot.box[0] + spot.box[2]) / 2, (spot.box[1] + spot.box[3]) / 2];
  const kx = 111320 * Math.cos((o[1] * Math.PI) / 180);
  const fwd = ([x, y]) => [(x - o[0]) * kx, (y - o[1]) * 111320];
  const me = nodes.get(osmId);
  const hit = controlHits(nodes, ways, fwd).find((h) => h.at[0] === me.lon && h.at[1] === me.lat);
  if (!hit) return null;
  const j = nodes.get(hit.junction), jp = fwd([j.lon, j.lat]);
  // nächster Kreuzungsknoten des Ergebnisses, dort der Arm in Richtung des Funds
  let best = null, bd = 20;
  for (const [k, st] of Object.entries(res.junctions)) {
    const p = fwd(k.split(',').map(Number));
    const d = Math.hypot(p[0] - jp[0], p[1] - jp[1]);
    if (d < bd && st.kind === 'cross') (bd = d), (best = { k, st, p });
  }
  if (!best) return null;
  let arm = null, ad = 45;
  for (const r of res.roads)
    r.points.forEach((pt, i) => {
      if (key(pt) !== best.k) return;
      for (const [d, end] of [[1, 'f'], [-1, 'b']]) {
        const q = r.points[i + d];
        if (!q) continue;
        const a = fwd(q);
        const deg = (Math.atan2(a[1] - best.p[1], a[0] - best.p[0]) * 180) / Math.PI;
        const diff = Math.abs(((deg - hit.deg + 540) % 360) - 180);
        // Zufahrt: Fahrstreifen zum Knoten hin
        const inb = r.profile.some((s) => s.type === 'drive' && s.dir === (end === 'f' ? -1 : 1));
        if (inb && diff < ad) (ad = diff), (arm = `${r.id}:${end}`);
      }
    });
  if (!arm) return null;
  return best.st.roles?.[arm] ?? (best.st.control === 'signals' ? 'signal' : best.st.control === 'priority' ? 'main?' : 'rbl');
}

// Erwartung aus den Tags (Stand der Fixtures, 25.12.2026):
const EXPECT = [
  // Universitätsstraße (tertiary, Einbahn), traffic_signals:direction=forward mitten auf der Zufahrt
  ['vaihingen', 3653214049, 'signal', 'Universitätsstraße: Ampel auf der Zufahrt (forward)'],
  // trunk_link-Rampen der B 14 (Einbahn), give_way mit Gradzahl (Schild blickt dem Verkehr entgegen)
  ['vaihingen', 1687700629, 'yield', 'B-14-Rampe: Vorfahrt gewähren (Gradzahl, Einbahn)'],
  ['vaihingen', 1687700602, 'yield', 'B-14-Rampe Süd: Vorfahrt gewähren'],
  // give_way 4,8 m hinter der Ampel 3444326018 (Schild für ausgeschaltete Ampel): Ampel gilt
  ['vaihingen', 1687700631, 'signal', 'B-14-Rampe mit Ampel und Schild am selben Mast: Ampel'],
  // Pfaffenwaldring (unclassified, zweistreifig), give_way direction=332: Fahrtrichtung 152° → Kreuzung
  ['vaihingen', 3445558627, 'yield', 'Pfaffenwaldring: Vorfahrt gewähren (Gradzahl gegen Wegazimut)'],
  // Burgstallstraße (primary, Einbahn), traffic_signals:direction=forward
  ['heslach', 1680013167, 'signal', 'Burgstallstraße (primary): Ampel'],
  // B 14 aus dem Viereichenhautunnel: give_way 5,4 m hinter der Ampel 69330399 (ein Mast): Ampel
  ['heslach', 69326890, 'signal', 'B 14 aus dem Viereichenhautunnel: Ampel, Schild nur bei Ausfall'],
  // Burgstallstraße secondary_link (Einbahn), give_way direction=126 ohne Ampel davor
  ['heslach', 2917731703, 'yield', 'Burgstallstraße-Rampe: Vorfahrt gewähren'],
  // Böblinger Straße (secondary, Einbahn), traffic_signals:direction=forward
  ['boeblinger', 3511744211, 'signal', 'Böblinger Straße nordwärts: Ampel'],
  // Burgstraße: Ampel (backward) 1,4 m vor dem Stoppschild = ein Mast: Ampel gilt
  ['boeblinger', 1683825906, 'signal', 'Burgstraße: Ampel vor Stoppschild am selben Mast'],
  // Leonberger Straße (unclassified, Einbahn), give_way direction=258 vor der B 14
  ['schattenring', 3439993126, 'yield', 'Leonberger Straße: Vorfahrt gewähren'],
];
for (const [spot, id, want, what] of EXPECT) {
  const got = ruleOfControl(SPOTS[spot], id);
  check(got === want, `${what} (Knoten ${id}: ${got})`);
}
{
  // Schwarzwaldstraße: Stopp gegen die Einbahnrichtung (nur Radverkehr) wirkt auf keinen Kfz-Arm
  const got = ruleOfControl(SPOTS.boeblinger, 3511744215);
  check(got === null, `Schwarzwaldstraße: Stopp gegen die Einbahn ohne Wirkung (${got})`);
}
{
  // ohne Schild: höhere Klasse = Vorfahrt, Wohnstraßen untereinander = rechts vor links
  const kx = 111320 * Math.cos((48.78 * Math.PI) / 180);
  const ll = (x, y) => [9.17 + x / kx, 48.78 + y / 111320];
  let id = 1;
  const els = [];
  const node = (x, y, tags) => (els.push({ type: 'node', id, ...((p) => ({ lon: p[0], lat: p[1] }))(ll(x, y)), ...(tags ? { tags } : {}) }), id++);
  const c = node(0, 0), w = node(-100, 0), e = node(100, 0), s = node(0, -100), n = node(0, 100);
  els.push({ type: 'way', id: 1, nodes: [w, c, e], tags: { highway: 'secondary', name: 'Haupt' } }, { type: 'way', id: 2, nodes: [s, c, n], tags: { highway: 'residential', name: 'Neben' } });
  const res = osmToRoads({ elements: els }, [...ll(-150, -150), ...ll(150, 150)]);
  const st = res.junctions[key(ll(0, 0))] ?? Object.values(res.junctions)[0];
  const byName = (name) => Object.entries(st.roles ?? {}).filter(([a]) => res.roads.find((r) => r.id === a.slice(0, -2))?.name === name).map(([, v]) => v);
  check(st.control === 'priority' && byName('Haupt').every((r) => r === 'main') && byName('Neben').every((r) => r === 'yield'), `Heuristik: Klasse höher = Vorfahrt (${st.control} ${JSON.stringify(st.roles)})`);
  els[els.length - 2].tags.highway = 'residential';
  const res2 = osmToRoads({ elements: els }, [...ll(-150, -150), ...ll(150, 150)]);
  check(Object.values(res2.junctions)[0].control === 'none', 'Heuristik: Wohnstraßen untereinander = rechts vor links');
  // Ampel ohne Richtung 20 m vor dem Knoten: ganze Kreuzung signalisiert
  const sig = node(-20, 0, { highway: 'traffic_signals' });
  const els3 = structuredClone(els);
  els3.find((x) => x.type === 'way' && x.id === 1).nodes = [w, sig, c, e];
  const res3 = osmToRoads({ elements: els3 }, [...ll(-150, -150), ...ll(150, 150)]);
  const st3 = Object.values(res3.junctions).find((x) => x.kind === 'cross');
  check(st3?.control === 'signals' && !st3.roles, `Ampel ohne Richtung: ganze Kreuzung (${st3?.control})`);
}

// ---- Abbiegepfeile ----
{
  const t = profileFromTags({ highway: 'primary', oneway: 'yes', 'turn:lanes': 'left|through|through;right' }).filter((s) => s.type === 'drive');
  check(t.length === 3 && t.map((s) => s.turn).join(',') === 'left,straight,right-straight', `turn:lanes ohne lanes: drei Streifen mit Pfeilen (${t.map((s) => s.turn).join(',')})`);
  const b = profileFromTags({ highway: 'secondary', 'turn:lanes:forward': 'left|through', 'turn:lanes:backward': 'through' }).filter((s) => s.type === 'drive');
  check(b.length === 3 && b.filter((s) => s.dir === 1).map((s) => s.turn).join(',') === 'left,straight', `turn:lanes:forward ohne lanes: zwei Streifen (${b.length})`);
  // echte Daten: Pfeile aus turn:lanes kommen an (Universitätsstraße / B 14)
  const res = osmToRoads(load(SPOTS.vaihingen.file), SPOTS.vaihingen.box);
  const arrows = res.roads.flatMap((r) => r.profile.filter((s) => s.turn)).length;
  check(arrows >= 10, `Vaihingen: Streifen mit Abbiegepfeil ${arrows} (≥ 10)`);
}

// ---- Inseln ----
{
  const res = osmToRoads(load(SPOTS.vaihingen.file), SPOTS.vaihingen.box);
  const isl = res.roads.reduce((n, r) => n + (r.islands?.length ?? 0), 0);
  check(isl >= 2, `Vaihingen: Querungsinseln übernommen (${isl})`);
  const net = N.fromProject({ roads: res.roads, junctions: res.junctions });
  const inNet = Object.values(net.corridors).reduce((n, c) => n + (c.islands?.length ?? 0), 0);
  check(inNet >= 1 && inNet <= isl, `Inseln im Netz an den Straßenzügen (${inNet})`);
  const back = N.toRoads(net).roads.reduce((n, r) => n + (r.islands?.length ?? 0), 0);
  check(back === inNet, `Inseln in der Sicht (${back})`);
  // Spuren unverändert: Querschnitt mit und ohne Insel gleich
  const withI = res.roads.find((r) => r.islands?.length);
  check(!!withI && withI.profile.filter((s) => s.type === 'median').length === 0, 'Insel ändert die Spuren nicht');
}

// ---- Stadtgrenze ----
{
  const city = JSON.parse(readFileSync('public/data/stuttgart-grenze.geojson', 'utf8')).features[0].geometry.coordinates[0];
  check(city.length > 400 && insidePolygon(city, [9.1770, 48.7760]) && !insidePolygon(city, [9.1900, 48.6900]), `Grenze: ${city.length} Punkte, Schlossplatz innen, Echterdingen außen`);
  // Weg quer über eine Grenze: endet dort als abgeschnittenes Ende
  const kx = 111320 * Math.cos((48.78 * Math.PI) / 180);
  const ll = (x, y) => [9.17 + x / kx, 48.78 + y / 111320];
  const els = [
    { type: 'node', id: 1, lon: ll(-100, 0)[0], lat: ll(-100, 0)[1] },
    { type: 'node', id: 2, lon: ll(100, 0)[0], lat: ll(100, 0)[1] },
    { type: 'way', id: 1, nodes: [1, 2], tags: { highway: 'residential', name: 'Grenzweg' } },
  ];
  const clip = [ll(-200, -200), ll(20, -200), ll(20, 200), ll(-200, 200)];
  const res = osmToRoads({ elements: els }, [...ll(-150, -150), ...ll(150, 150)], { clip });
  const r = res.roads[0];
  const endX = (r.points[r.points.length - 1][0] - 9.17) * kx;
  check(res.roads.length === 1 && Math.abs(endX - 20) < 0.5 && r.ends?.b?.cut === true, `Weg an der Grenze abgeschnitten (Ende bei ${endX.toFixed(1)} m, cut ${r.ends?.b?.cut})`);
  // Kacheln außerhalb der Grenze werden nicht geladen
  const { gridAt } = await import('./.build-control/osm.js');
  const ring = [ll(-1500, -500), ll(1500, -500), ll(1500, 500), ll(-1500, 500)];
  const all = tilesFor(ring, gridAt(48.78)).length, part = tilesFor(ring, gridAt(48.78), [ll(-1600, -600), ll(0, -600), ll(0, 600), ll(-1600, 600)]).length;
  check(part < all && part > 0, `Kacheln mit Grenze ${part} von ${all}`);
}

// ---- Bahn ist keine Straße ----
{
  for (const spot of Object.values(SPOTS)) {
    const data = load(spot.file);
    const rail = new Set(data.elements.filter((e) => e.type === 'way' && e.tags?.railway && !e.tags.highway).map((e) => e.id));
    const res = osmToRoads(data, spot.box);
    const bad = res.roads.filter((r) => r.osm?.ways?.some((w) => rail.has(w)));
    check(rail.size > 0 && !bad.length, `${spot.file}: ${rail.size} Bahnwege, keiner als Straße übernommen`);
  }
  // „Gäubahntunnel“ ist in OSM der Straßentunnel der B 14 (highway=trunk, tunnel:ref 7220 939)
  const B = await import('./osm-b14.mjs');
  const data = B.b14Data();
  const t = data.elements.find((e) => e.type === 'way' && e.id === B.TUNNEL_WAYS[0]);
  const res = osmToRoads(data, B.B14_BOX);
  const tun = res.roads.filter((r) => r.osm?.ways?.some((w) => B.TUNNEL_WAYS.includes(w)));
  check(t.tags.highway === 'trunk' && t.tags.ref === 'B 14' && tun.length > 0 && tun.every((r) => r.structures?.[0]?.kind === 'tunnel'), `Gäubahntunnel = B-14-Straßentunnel (${tun.length} Straßen, Tunnel)`);
}

// ---- Simulation: drei Ampelarme, Süden „Vorfahrt gewähren“ ----
{
  const O = [9.1706, 48.7795];
  const kx = Math.cos((O[1] * Math.PI) / 180);
  const ll = (x, y) => [O[0] + x / (111320 * kx), O[1] + y / 111320];
  let sid = 0;
  const St = (type, width, dir = 1) => ({ id: 'c' + sid++, type, width, dir, lineRight: 'auto' });
  const ANG = { O: 0, N: 90, W: 180, S: 270 };
  const roads = Object.keys(ANG).map((a) => {
    const ang = (ANG[a] * Math.PI) / 180;
    return { id: a, name: a, cls: 'secondary', points: [ll(0, 0), ll(300 * Math.cos(ang), 300 * Math.sin(ang))], profile: [St('sidewalk', 2.5), St('drive', 3.25, -1), St('drive', 3.25, 1), St('sidewalk', 2.5)], smooth: false };
  });
  const st = { kind: 'cross', radius: 8, crossing: 'none', bikeCrossing: false, stopLines: true, control: 'signals', roles: { 'S:f': 'yield' }, rbRadius: 15, rbLane: 6.5 };
  const p = { version: 1, name: 'Teilsignal', roads, junctions: { [key(ll(0, 0))]: st } };
  const v = { ...p, ...legacyView(p) };
  const built = new RoadRenderer().build(v.roads, v.junctions ?? {});
  const net = buildNetwork(v, built.junctions);
  const node = [...net.nodes.values()].find((n) => n.kind === 'junction');
  const armOf = (edge) => {
    const sh = edge.lanes.find((l) => l.cls === 'car').shape;
    const [a, b] = [sh[sh.length - 2], sh[sh.length - 1]];
    const h = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
    return h > -45 && h <= 45 ? 'W' : h > 45 && h <= 135 ? 'S' : h > -135 && h <= -45 ? 'N' : 'O';
  };
  const edgeById = new Map(net.edges.map((e) => [e.id, e]));
  const fromS = net.conns.filter((c) => armOf(edgeById.get(c.from)) === 'S');
  check(node.control === 'signals' && fromS.length > 0 && fromS.every((c) => c.unsignalled && c.role === 'yield'), `Netz: Knoten mit Ampel, Süden ohne Ampel mit Vorfahrt gewähren (${node.control})`);
  const moves = Sig.movements(net).get(node.id);
  check(!moves.some((m) => armOf(edgeById.get(m.edge)) === 'S'), 'Signalplan nur über die Ampelarme');
  const probe = new S.Simulation(net, { profile: null });
  const entries = {};
  for (const e of probe.entries()) entries[e.id] = { flow: 300, weight: 1 };
  const sim = new S.Simulation(net, { profile: null, seed: 3, entries });
  const pass = { O: [], N: [], W: [], S: [] };
  const crossed = new Map();
  const whyS = new Set();
  // Phasenzustand je Schritt (automatische Pläne ändern sich alle 5 min)
  const hist = [];
  for (let i = 0; i < 9000; i++) {
    sim.step(0.1);
    const pr = sim.program(node.key);
    hist.push(pr.phases.map((_, k) => Sig.phaseState(pr, k, sim.time)));
    for (const v of sim.vehicles) {
      const t = v.track;
      if (t.lane && v.exit && armOf(t.lane.edge) === 'S' && v.why) whyS.add(v.why);
      let ex = null;
      if (t.lane && v.exit && v.s >= v.exit.stop) ex = v.exit;
      else if (t.conn && v.prev?.lane) ex = v.prev.lane.outs.find((o) => o.conn === t);
      if (!ex || crossed.get(v) === ex || ex.conn.conn.node.kind !== 'junction') continue;
      crossed.set(v, ex);
      pass[armOf(ex.conn.conn.from)].push({ i: hist.length - 1 });
    }
  }
  const cnt = Object.fromEntries(Object.entries(pass).map(([k, l]) => [k, l.length]));
  check(Object.values(cnt).every((n) => n > 20), `Durchfahrten je Arm in 15 min ${JSON.stringify(cnt)}`);
  check(whyS.has('yield'), `Süden wartet auf Lücken (Gründe: ${[...whyS].join(', ')})`);
  check(!whyS.has('red'), 'Süden hat kein Rot');
  // Ampelarme fahren nur bei Grün/Gelb ihrer Phase; Süden in beiden Phasen
  const prog = sim.program(node.key);
  const phaseOf = (arm) => prog.phases.findIndex((ph) => ph.moves.some((m) => armOf(edgeById.get(m.edge)) === arm));
  for (const arm of ['O', 'N', 'W']) {
    const i = phaseOf(arm);
    // Nachzügler bis 5 s nach Grünende zählen nicht
    const red = pass[arm].filter((x) => hist[x.i][i] === 0 && (hist[x.i - 50]?.[i] ?? 0) === 0).length;
    check(red <= Math.ceil(pass[arm].length * 0.05), `${arm}: Durchfahrten bei Rot ${red} von ${pass[arm].length}`);
  }
  const both = new Set(pass.S.map((x) => hist[x.i][phaseOf('N')] === 2));
  check(both.size === 2, 'Süden fährt in beiden Phasen (folgt keinem Signal)');
}

console.log(failed ? `\n${failed} Fehler` : '\nalles ok');
process.exit(failed ? 1 : 0);
