// OSM-Import an echten Daten prüfen: Ausschnitt umrechnen, dieselben Regeln wie im Prüfstand
// (invariants.mjs) auf Darstellung und Simulation anwenden, Projekt zum Ansehen ablegen.
// Aufruf: node scripts/osm-test.mjs [fixture=scripts/fixtures/osm-stuttgart.json] [west,süd,ost,nord]
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync('npx --yes esbuild src/osm.ts src/osmtiles.ts src/render.ts src/network.ts src/sim.ts src/core/legacy.ts src/core/net.ts src/core/tidy.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error', { stdio: 'inherit' });
const N = await import('./.build/core/net.js');
const { tidyImport } = await import('./.build/core/tidy.js');
const { osmToRoads, profileFromTags } = await import('./.build/osm.js');
const { checkRender, checkSim, checkQuality } = await import('./checks.mjs');

// ---- Querschnitt aus Tags: feste Erwartungen ----
const types = (t) => profileFromTags(t).map((s) => s.type + (s.dir === -1 && s.type !== 'sidewalk' && s.type !== 'parking' ? '-' : '')).join(' ');
const cases = [
  [{ highway: 'residential' }, 'sidewalk drive- drive sidewalk'],
  [{ highway: 'residential', 'parking:both': 'lane', sidewalk: 'both' }, 'sidewalk parking drive- drive parking sidewalk'],
  [{ highway: 'secondary', lanes: '4', 'cycleway:both': 'lane' }, 'sidewalk bike- drive- drive- drive drive bike sidewalk'],
  [{ highway: 'primary', oneway: 'yes', lanes: '3', 'turn:lanes': 'left|through|through;right' }, 'drive drive drive sidewalk'],
  [{ highway: 'residential', oneway: '-1', 'parking:right': 'lane', 'parking:right:orientation': 'perpendicular' }, 'sidewalk drive- parking sidewalk'],
  [{ highway: 'tertiary', 'cycleway:right': 'track', sidewalk: 'right' }, 'drive- drive bike sidewalk'],
  [{ highway: 'pedestrian', width: '9' }, 'sidewalk'],
];
let bad = 0;
for (const [tags, want] of cases) {
  const got = types(tags);
  if (got !== want) (bad++, console.log(`Querschnitt ${JSON.stringify(tags)}:\n  erwartet ${want}\n  erhalten ${got}`));
}
const turns = profileFromTags({ highway: 'primary', oneway: 'yes', lanes: '3', 'turn:lanes': 'left|through|through;right' }).filter((s) => s.type === 'drive').map((s) => s.turn).join(',');
if (turns !== 'left,straight,right-straight') (bad++, console.log('Abbiegepfeile:', turns));
const park = profileFromTags({ highway: 'residential', oneway: '-1', 'parking:right': 'lane', 'parking:right:orientation': 'perpendicular' }).find((s) => s.type === 'parking');
if (park?.parkAngle !== 90 || park.width !== 5) (bad++, console.log('Senkrechtparken:', park));
console.log(`Querschnitte: ${cases.length + 2 - bad}/${cases.length + 2} ok`);

// ---- echter Ausschnitt ----
const file = process.argv[2] ?? 'scripts/fixtures/osm-stuttgart.json';
const bbox = (process.argv[3] ?? '9.1650,48.7760,9.1760,48.7830').split(',').map(Number);
const t0 = performance.now();
const res = osmToRoads(JSON.parse(readFileSync(file, 'utf8')), bbox);
console.log(`Import: ${res.roads.length} Straßen, ${Object.keys(res.junctions).length} Knoten, ${res.stats.signals} Ampelknoten, ${res.stats.roundabouts} Kreisverkehre, ${res.stats.trees} Bäume in ${(performance.now() - t0).toFixed(0)} ms`);
const withTrees = res.roads.filter((r) => r.profile.some((s) => s.planting === 'trees')).length;
const withPark = res.roads.filter((r) => r.profile.some((s) => s.type === 'parking')).length;
console.log(`  davon mit Baumreihe ${withTrees}, mit Parken ${withPark}`);

const legacy = { version: 1, name: 'OSM-Import', view: { center: [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2], zoom: 17 }, roads: res.roads, junctions: res.junctions };
writeFileSync('scripts/.build/osm-project.json', JSON.stringify(legacy));
// wie in der App (Store.addImported): Import → Netz → Nacharbeit → Sicht mit Knoten-IDs
const net = N.fromProject(legacy);
tidyImport(net, Object.keys(net.corridors));
const netErrs = N.checkNet(net);
if (netErrs.length) (bad++, console.log('Netz nach Nacharbeit ungültig:', netErrs.slice(0, 3).join(' · ')));
const project = { ...legacy, net, ...N.toRoads(net) };
const r = checkRender(project);
const errs = [...r.errs, ...checkQuality(project, r.built, true), ...(process.env.NOSIM ? [] : checkSim(project, r.built, 3000))];
const tally = new Map();
for (const e of errs) {
  const k = e.replace(/\(.*\)|t=\d+ s|\d+(\.\d+)? m/g, '').trim();
  tally.set(k, (tally.get(k) ?? 0) + 1);
}
console.log(`Regelverstöße: ${errs.length}`);
for (const [k, v] of [...tally].sort((a, b) => b[1] - a[1])) console.log(`  ${v}× ${k}`);

// ---- Richtungsfahrbahnen: erfundene Fälle ----
{
  const B = await import('./osm-b14.mjs');
  const run = (c) => {
    const res = osmToRoads(c.data, c.bbox);
    const net = N.fromProject({ roads: res.roads, junctions: res.junctions });
    tidyImport(net, Object.keys(net.corridors));
    return B.synthResult(net);
  };
  const cases = [
    ['Rampe zwischen weit getrennten Fahrbahnen: getrennt, Rampe angeschlossen', { sep: 25, attach: 'secondary_link' }, { merged: false, connected: true }],
    ['Seitenstraße bei schmalem Mittelstreifen: zusammengelegt, Seitenstraße angeschlossen', { sep: 10, attach: 'residential' }, { merged: true, connected: true }],
    ['ohne Anschluss: zusammengelegt', { sep: 12 }, { merged: true, connected: true }],
    ['Tunnelröhren mit getrennter Zufahrt: getrennt', { sep: 12, tunnel: true }, { merged: false, connected: true }],
  ];
  for (const [label, opt, want] of cases) {
    const got = run(B.synthDual(opt));
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) bad++;
    console.log(`${ok ? 'ok    ' : 'FEHLER'} ${label}${ok ? '' : ` (erhalten ${JSON.stringify(got)})`}`);
  }
}

// ---- B 14 Schattenring bis Gäubahntunnel: Gehwege, Rampen, Portal, Zuschnitt ----
{
  const B = await import('./osm-b14.mjs');
  const { gridAt, tileBox, TILE_MARGIN } = await import('./.build/osm.js');
  const { tilesFor, mergeTile, tidyTiles, newSession, TileAssembler } = await import('./.build/osmtiles.js');
  const { indexData, overpass } = await import('./overpass-emu.mjs');
  const data = B.b14Data();
  const idx = indexData(data);
  const fail = (what, list) => {
    if (!list.length) return console.log(`ok     B 14: ${what}`);
    bad++;
    console.log(`FEHLER B 14: ${what}: ${list.slice(0, 4).join(' · ')}`);
  };
  /** wie in der App: Kacheln, Schlussdurchgang, Nacharbeit; Lasso um (dx, dy) m versetzt */
  const viaTiles = ([w, s, e, n], dx = 0, dy = 0) => {
    const ox = dx / (111320 * Math.cos((s * Math.PI) / 180)), oy = dy / 111320;
    const ring = [[w + ox, s + oy], [e + ox, s + oy], [e + ox, n + oy], [w + ox, n + oy]];
    const grid = gridAt((s + n) / 2);
    const tiles = tilesFor(ring, grid);
    const asm = new TileAssembler(ring, grid, tiles), session = newSession(), net = N.emptyNet();
    for (const t of tiles) mergeTile(net, asm.add(t, overpass(idx, tileBox(grid, t, TILE_MARGIN))), session);
    mergeTile(net, asm.finish(), session);
    tidyTiles(net, session);
    return net;
  };
  const box = B.B14_BOX;
  const net = viaTiles(box);
  fail('Netz in Ordnung', N.checkNet(net));
  fail('keine Gehwege auf Schnellstraßen, Rampen und Kraftfahrstraßen', B.sidewalksWhereNone(net, B.noWalkWays(data)));
  fail('keine losen Enden neben einer Fahrbahn', B.looseEnds(net, box));
  fail('Tunnelportale ohne Gabel', B.portalFaults(net, box));
  const proj = { ...N.toRoads(net) };
  const rr = checkRender(proj);
  fail('Darstellung ohne Knoten- und Flächenfehler', [...rr.errs, ...checkQuality(proj, rr.built, true)]);
  // gleiche Stelle mit versetztem Lasso (anderes Kachelgitter im Verhältnis): gleiche Topologie
  const inner = [box[0] + 0.0015, box[1] + 0.0009, box[2] - 0.0015, box[3] - 0.0009];
  const ref = B.topology(net, data, inner);
  for (const [dx, dy] of [[40, 25], [-35, -30], [23, -17]]) fail(`Topologie bei Lasso-Versatz ${dx}/${dy} m gleich`, B.topologyDiff(ref, B.topology(viaTiles(box, dx, dy), data, inner)));
}
process.exit(bad ? 1 : 0);
