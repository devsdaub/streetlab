// Fahrweg-Kreuzung in der Darstellung (docs/KREUZUNGSKONZEPT.md, Abschnitt 6): Heslach mit
// eingeschalteten Fahrwegen — Flächen, innere Züge ausgeblendet, Rückschnitt der Arme,
// Verschieben nur einer Fahrbeziehung, Regel und „ohne Ampel“. Ohne Browser.
// Aufruf: node scripts/fahrweg-test.mjs
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build-fahrweg-app', { recursive: true });
execSync(
  'npx --yes esbuild src/osm.ts src/osmtiles.ts src/render.ts src/core/net.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build-fahrweg-app --log-level=error',
  { stdio: 'inherit' },
);
const { osmToRoads, gridAt } = await import('./.build-fahrweg-app/osm.js');
const { mergeTile, tidyTiles, newSession } = await import('./.build-fahrweg-app/osmtiles.js');
const N = await import('./.build-fahrweg-app/core/net.js');
const { RoadRenderer } = await import('./.build-fahrweg-app/render.js');

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));

let seed = 12345;
Math.random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const data = JSON.parse(readFileSync('scripts/fixtures/osm-heslach.json', 'utf8'));
const [w, s, e, n] = [9.1416, 48.7525, 9.1484, 48.7565];
const net = N.emptyNet();
const session = newSession();
mergeTile(net, osmToRoads(data, [[w, s], [e, s], [e, n], [w, n]], { grid: gridAt((s + n) / 2) }), session);
tidyTiles(net, session);

const renderer = new RoadRenderer();
const build = () => {
  const view = N.toRoads(net);
  return renderer.build(view.roads, view.junctions, true, { style: 'de', traffic: false, links: view.stripLinks, groups: view.groups });
};
let built = build();
// Kreuzung B 14 / Burgstallstraße: Anlage am Knoten nahe der Mitte
const MITTE = [9.144845, 48.754551];
const kx = 111320 * Math.cos((MITTE[1] * Math.PI) / 180);
const near = Object.values(net.nodes)
  .filter((x) => built.junctions.get(x.id)?.anlage)
  .sort((a, b) => Math.hypot((a.pos[0] - MITTE[0]) * kx, (a.pos[1] - MITTE[1]) * 111320) - Math.hypot((b.pos[0] - MITTE[0]) * kx, (b.pos[1] - MITTE[1]) * 111320))[0];
const anl = built.junctions.get(near.id).anlage;
check(anl.nodes.length >= 5, `Anlage gefunden (${anl.nodes.length} Knoten)`);
const innerIds = Object.values(net.corridors).filter((c) => anl.nodes.includes(c.a) && anl.nodes.includes(c.b)).map((c) => c.id);
const drawnInner = (b) => b.surfaces.features.filter((f) => innerIds.includes(f.properties.roadId)).length;
check(drawnInner(built) > 0, `ohne Fahrwege: innere Straßenzüge gezeichnet (${drawnInner(built)} Flächen)`);

/** Fahrweg-Einstellung an allen Knoten der Kreuzung */
const setFw = (fw) => {
  for (const k of anl.nodes) N.setJunction(net, k, { ...(net.nodes[k].junction ?? { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: true, rbRadius: 15, rbLane: 6.5 }), fahrweg: structuredClone(fw) });
};
setFw({ on: true });
built = build();
const info = built.junctions.get(near.id).fahrweg;
check(!!info, 'Fahrweg-Daten an der Kreuzung');
check(info && info.moves.length === 6, `sechs Fahrbeziehungen (${info?.moves.map((m) => m.label).join(' · ')})`);
const fwFeats = (b, kind) => b.surfaces.features.filter((f) => f.properties.node === info.key && f.properties.kind === kind);
check(fwFeats(built, 'asphalt').length >= 1, `Fläche aus den Fahrwegen (${fwFeats(built, 'asphalt').length} Asphaltflächen)`);
const islands = fwFeats(built, 'island').filter((f) => f.properties.rank === 7).length;
check(islands >= 3, `Inseln aus den Lücken (Eckinseln) (${islands}; Raster: ${info.islands.map((x) => `${x.kind} ${x.area.toFixed(0)} m²`).join(', ')})`);
check(drawnInner(built) === 0, `innere Straßenzüge ausgeblendet (${drawnInner(built)} Flächen)`);
const stops = built.markings.features.filter((f) => f.properties.node === info.key && f.properties.kind === 'stopline').length;
check(stops >= 6, `Halt- und Wartelinien (${stops})`);
const lights = built.decor.features.filter((f) => f.properties.node === info.key && f.properties.kind === 'sign').length;
check(lights > 0, `Schilder bzw. Ampeln (${lights} Teile)`);

// Teilstück einer Fahrbeziehung verschieben: nur deren Spuren bewegen sich
const target = info.moves.find((m) => m.lanes === 2) ?? info.moves[0];
const before = new Map(info.paths.map((p) => [`${p.move}|${p.lane}`, p.pts]));
setFw({ on: true, moves: { [target.key]: { bends: [{ at: 0.5, dx: 3, dy: 1, reach: 12 }] } } });
built = build();
const info2 = built.junctions.get(near.id).fahrweg;
const moved = (p) => {
  const old = before.get(`${p.move}|${p.lane}`);
  return Math.max(...p.pts.map((q) => Math.min(...old.map((o) => Math.hypot((q[0] - o[0]) * kx, (q[1] - o[1]) * 111320)))));
};
const own = info2.paths.filter((p) => p.move === target.key).map(moved);
const others = info2.paths.filter((p) => p.move !== target.key).map(moved);
check(own.length && own.every((d) => d > 2.5 && d < 3.6), `verschobene Fahrbeziehung bewegt sich um gut 3 m (${own.map((d) => d.toFixed(1)).join(', ')} m)`);
check(others.every((d) => d < 0.05), `andere Fahrbeziehungen bleiben (größte Abweichung ${Math.max(...others).toFixed(2)} m)`);
check(info2.moves.find((m) => m.key === target.key).edited, 'Fahrbeziehung als bearbeitet markiert');

// Regel je Fahrbeziehung und Kreuzung ohne Ampel
const sig = info2.moves.find((m) => m.rule === 'signal');
check(!!sig, `mindestens eine Fahrbeziehung mit Ampel (${info2.moves.map((m) => m.rule).join(', ')})`);
setFw({ on: true, moves: { [sig.key]: { rule: 'stop' } } });
built = build();
check(built.junctions.get(near.id).fahrweg.moves.find((m) => m.key === sig.key).rule === 'stop', 'Regel einer Fahrbeziehung auf Stopp gesetzt');
setFw({ on: true, noSignals: true });
built = build();
check(!built.junctions.get(near.id).fahrweg.moves.some((m) => m.rule === 'signal'), 'ohne Ampel: keine Fahrbeziehung mit Ampel');

// ausschalten: alte Darstellung zurück
setFw({ on: false });
built = build();
check(!built.junctions.get(near.id).fahrweg, 'ausgeschaltet: keine Fahrweg-Daten');
check(drawnInner(built) > 0, `ausgeschaltet: innere Straßenzüge wieder gezeichnet (${drawnInner(built)})`);
check(!N.checkNet(net).length, 'Netz gültig');

console.log(failed ? `\n${failed} Fehler` : '\nalles ok');
process.exit(failed ? 1 : 0);
