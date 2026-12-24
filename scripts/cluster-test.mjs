// Kreuzungsbereiche aus mehreren Knoten (Stufe 4) ohne Browser prüfen: Bildung der Bereiche,
// eine gemeinsame Fläche, Spurverbindungen und Haltlinien nur an den äußeren Armen, ein Knoten im
// Spurnetz, Einstellungen für den ganzen Bereich, die Bearbeiten überleben, Regeln aus checks.mjs.
// Aufruf: node scripts/cluster-test.mjs
import { execSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync(
  'npx --yes esbuild src/core/net.ts src/core/cluster.ts src/core/tidy.ts src/core/legacy.ts src/store.ts src/render.ts src/network.ts src/sim.ts src/model.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error',
  { stdio: 'inherit' },
);
const N = await import('./.build/core/net.js');
const C = await import('./.build/core/cluster.js');
const { tidyImport } = await import('./.build/core/tidy.js');
const { legacyView } = await import('./.build/core/legacy.js');
const { Store } = await import('./.build/store.js');
const { RoadRenderer } = await import('./.build/render.js');
const { buildNetwork } = await import('./.build/network.js');
const { checkRender, checkQuality, checkSim } = await import('./checks.mjs');
const { scenes, ll } = await import('./scenes.mjs');

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const O = [9.1706, 48.7795], M = 111320, kx = Math.cos((O[1] * Math.PI) / 180);
const xy = ([lng, lat]) => [(lng - O[0]) * M * kx, (lat - O[1]) * M];
const near = (p, x, y, tol = 0.5) => Math.hypot(xy(p)[0] - x, xy(p)[1] - y) < tol;

const scene = structuredClone(scenes.cluster);
const view = { ...scene, ...legacyView(scene) };
const { errs, built } = checkRender(view);
check(!errs.length, `Testszene: keine Regelverstöße der Darstellung${errs.length ? ' — ' + errs.slice(0, 4).join(' · ') : ''}`);
const q = checkQuality(view, built);
check(!q.length, `Testszene: Bildqualität ohne Befund${q.length ? ' — ' + q.slice(0, 4).join(' · ') : ''}`);

// Bereiche nach Lage finden
const infos = [...new Set(built.junctions.values())];
const at = (x, y, r = 25) => infos.find((i) => near(i.center, x, y, r));
const dd = at(0, 0), vt = at(249, 0), five = at(508, 0), rb = at(750, 0, 3), kr = at(782, 0, 3);

// 1. Richtungsfahrbahn × Richtungsfahrbahn: vier Knoten, acht äußere Arme, vier Verbindungsstücke
check(dd && dd.nodes.length === 4, `Richtungsfahrbahnen: ein Bereich aus 4 Knoten (${dd?.nodes.length})`);
check(dd && dd.arms.length === 8 && dd.inner.length === 4, `Richtungsfahrbahnen: 8 äußere Arme, 4 Verbindungsstücke (${dd?.arms.length}, ${dd?.inner.length})`);
const surf = (info, kind) => built.surfaces.features.filter((f) => f.properties.node === info.key && f.properties.kind === kind);
check(dd && surf(dd, 'asphalt').length === 1, `Richtungsfahrbahnen: eine gemeinsame Kreuzungsfläche (${dd && surf(dd, 'asphalt').length})`);
const inside = ([x, y], ring) => {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
check(dd && inside(ll(0, 0), surf(dd, 'asphalt')[0].geometry.coordinates[0]), 'Richtungsfahrbahnen: Fläche deckt die Mitte zwischen den Fahrbahnen');
// je Zufahrt mit Kfz-Spuren eine Haltlinie, im Inneren keine
const lines = (info) => built.markings.features.filter((f) => f.properties.node === info.key && f.properties.kind === 'stopline');
check(dd && lines(dd).length === 4, `Richtungsfahrbahnen: Haltlinien nur an den 4 Zufahrten (${dd && lines(dd).length})`);
// Spurverbindungen nur zwischen äußeren Armen, jede Zufahrt hat Ziele, Linksabbieger über den Bereich
const outer = new Set(dd?.arms.map((a) => a.armId));
const ins = dd?.lanes.filter((l) => l.kind === 'in' && !l.bike) ?? [];
check(ins.length === 8 && ins.every((l) => outer.has(l.armId)), `Richtungsfahrbahnen: 8 Zufahrtsspuren an äußeren Armen (${ins.length})`);
check(ins.every((l) => dd.links.some((k) => k.from === l.id)), 'Richtungsfahrbahnen: jede Zufahrtsspur hat eine Verbindung');
const armOf = (id, kind) => dd.lanes.find((l) => l.id === id && l.kind === kind)?.armId ?? '';
const southIn = dd.links.filter((k) => armOf(k.from, 'in').startsWith('dd-sued') && k.move === 'left');
check(southIn.length > 0 && southIn.every((k) => armOf(k.to, 'out').startsWith('dd-ost')), `Richtungsfahrbahnen: Linksabbieger aus Norden fahren nach Osten (${southIn.map((k) => armOf(k.to, 'out')).join(', ')})`);
check(!dd.links.some((k) => { const [a, b] = [armOf(k.from, 'in'), armOf(k.to, 'out')]; return ({ 'dd-nord': 'dd-sued', 'dd-sued': 'dd-nord', 'dd-ost': 'dd-west', 'dd-west': 'dd-ost' })[a.split(/-\d|:/)[0]] === b.split(/-\d|:/)[0]; }), 'Richtungsfahrbahnen: kein Wenden in die Gegenfahrbahn');
// Signale: je Zufahrt eine Ampel
const lights = built.decor.features.filter((f) => f.properties.node === dd.key && f.properties.kind === 'sign');
check(new Set(lights.map((f) => f.properties.sid)).size === 4, `Richtungsfahrbahnen: 4 Ampeln (${new Set(lights.map((f) => f.properties.sid)).size})`);

// 2. versetzte Einmündung und fünf Arme
check(vt && vt.nodes.length === 2 && vt.arms.length === 4, `versetzte Einmündung: 2 Knoten, 4 Arme (${vt?.nodes.length}, ${vt?.arms.length})`);
check(vt && vt.links.some((k) => k.move === 'straight' && vt.lanes.find((l) => l.id === k.from && l.kind === 'in')?.armId.startsWith('vt-nord') && vt.lanes.find((l) => l.id === k.to && l.kind === 'out')?.armId.startsWith('vt-sued')), 'versetzte Einmündung: geradeaus von Nord nach Süd über den Versatz');
check(five && five.nodes.length === 2 && five.arms.length === 5, `fünf Arme: 2 Knoten, 5 äußere Arme (${five?.nodes.length}, ${five?.arms.length})`);
check(five && surf(five, 'asphalt').length === 1, 'fünf Arme: eine Kreuzungsfläche');
const unreached = five?.arms.filter((a) => !five.links.some((k) => five.lanes.find((l) => l.id === k.to && l.kind === 'out')?.armId === a.armId)).map((a) => a.armId);
check(five && !unreached.length, `fünf Arme: jeder Arm ist erreichbar${unreached?.length ? ' — nicht: ' + unreached.join(', ') : ''}`);

// 3. Kreisverkehr bleibt eigener Knoten, die Kreuzung daneben auch; Anteil am Zug nach Bedarf
check(rb && kr && rb !== kr && rb.nodes.length === 1 && kr.nodes.length === 1, 'Kreisverkehr nahe Kreuzung: zwei getrennte Knoten');
{
  const R = new RoadRenderer();
  R.build(view.roads, view.junctions);
  const link = [...R.chains.values()].find((c) => c.parts.some((p) => p.seg.road.id === 'rk-ost') && c.start && c.end);
  const trims = R.trimOf.get(link.id);
  const rbEnd = near(R.nodePos.get(link.start), 750, 0) ? trims[0] : trims[1];
  check(rbEnd >= 15.5 && trims[0] + trims[1] <= link.length, `Kreisverkehr nahe Kreuzung: Kreis bekommt genug vom Verbindungsstück (${rbEnd.toFixed(1)} von ${link.length.toFixed(1)} m)`);
}

// 4. Spurnetz: ein Knoten je Bereich, Verbindungsstücke entfallen, Verbindungen aus dem Editor
{
  const net = buildNetwork(view, built.junctions);
  const node = [...net.nodes.values()].find((n) => n.key === dd.key);
  check(node && node.kind === 'junction' && node.control === 'signals', `Spurnetz: Bereich ist ein Ampelknoten (${node?.kind}, ${node?.control})`);
  check(!dd.nodes.some((m) => m !== dd.key && net.nodes.has(m)), 'Spurnetz: keine Teilknoten des Bereichs');
  const ddConns = net.conns.filter((c) => net.edges.find((e) => e.id === c.from)?.to === node.id);
  check(ddConns.length > 0 && ddConns.every((c) => c.explicit), `Spurnetz: ${ddConns.length} Fahrwege durch den Bereich, alle aus den Spurverbindungen`);
  check(!net.edges.some((e) => dd.inner.includes(e.segId)), 'Spurnetz: Verbindungsstücke sind keine Kanten');
}

// 5. Verkehr fließt ohne Zusammenstoß und ohne Dauerwarten
{
  const s = checkSim(view, built, 4000);
  check(!s.length, `Simulation im Testgebiet ohne Verstoß${s.length ? ' — ' + s.slice(0, 3).join(' · ') : ''}`);
}

// 6. Einstellungen gelten für den Bereich und überleben Bearbeitung
{
  const store = Store.memory(structuredClone(scenes.cluster));
  const R = new RoadRenderer();
  const build = () => R.build(store.project.roads, store.project.junctions);
  let b = build();
  const find = (x, y) => [...new Set(b.junctions.values())].find((i) => near(i.center, x, y, 25));
  let area = find(249, 0);
  const members = area.nodes;
  const armN = area.arms.find((a) => a.armId.startsWith('vt-nord')).armId;
  const laneN = area.lanes.find((l) => l.kind === 'in' && l.armId === armN && !l.bike).id;
  const outS = area.lanes.find((l) => l.kind === 'out' && l.armId.startsWith('vt-sued') && !l.bike).id;
  store.edit((net) => {
    const st = { ...C.areaOf(net, members[0], area).settings ?? {}, kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: true, stopLines: true, rbRadius: 15, rbLane: 6.5, control: 'priority', roles: { [armN]: 'stop' }, connections: { [laneN]: [outS] } };
    C.setClusterJunction(net, members, st);
  });
  const net = store.project.net;
  check(members.every((m) => net.nodes[m].junction?.control === 'priority' && net.nodes[m].junction?.crossing === 'zebra'), 'Einstellungen: Regelung und Querung an allen Knoten des Bereichs');
  const nodeN = members.find((m) => N.armsAt(net, m).some(({ c, end }) => `${c.id}:${end}` === armN));
  check(net.nodes[nodeN].junction.roles?.[armN] === 'stop' && members.filter((m) => m !== nodeN).every((m) => !net.nodes[m].junction.roles), 'Einstellungen: Rolle je Arm am Knoten des Arms');
  check(net.nodes[nodeN].junction.connections?.[laneN]?.[0] === outS, 'Einstellungen: Spurverbindung am Knoten der Zufahrt');
  check(!N.checkNet(net).length, 'Einstellungen: Netz gültig');
  b = build();
  area = find(249, 0);
  check(area.links.filter((k) => k.from === laneN).map((k) => k.to).join() === outS, 'Spurverbindung gilt im Bereich (nur noch nach Süden)');
  const stops = b.decor.features.filter((f) => f.properties.node === area.key && f.properties.kind === 'sign');
  check(stops.length > 0, 'Vorfahrtschilder im Bereich');
  // Knoten etwas verschieben: Bereich und Einstellungen bleiben
  const m0 = members[1];
  const p0 = net.nodes[m0].pos;
  store.edit((x) => N.moveNode(x, m0, [p0[0] + 1.5 / (M * kx), p0[1]]));
  b = build();
  area = find(249, 0);
  check(area && area.nodes.join() === members.join() && area.links.filter((k) => k.from === laneN).map((k) => k.to).join() === outS, 'nach Verschieben: gleicher Bereich, Spurverbindung bleibt');
  // Verbindungsstück teilen: Durchgangsknoten ändert nichts
  const link = Object.values(store.project.net.corridors).find((c) => members.includes(c.a) && members.includes(c.b));
  store.edit((x) => N.splitCorridor(x, link.id, 0.5));
  b = build();
  area = find(249, 0);
  check(area && area.nodes.length === 2 && area.arms.length === 4, `nach Teilen des Verbindungsstücks: weiter ein Bereich (${area?.nodes.length} Knoten, ${area?.arms.length} Arme)`);
  store.undo();
  store.undo();
  // Knoten weit wegziehen: Bereich zerfällt, beide behalten die Einstellungen
  const p1 = store.project.net.nodes[m0].pos;
  store.edit((x) => N.moveNode(x, m0, [p1[0], p1[1] + 45 / M]));
  b = build();
  check(members.every((m) => b.junctions.get(m)?.nodes.length === 1), 'weit auseinander: zwei einzelne Kreuzungen');
  check(members.every((m) => store.project.net.nodes[m].junction?.control === 'priority'), 'weit auseinander: beide behalten die Regelung');
  store.undo();
  b = build();
  area = find(249, 0);
  check(area && area.nodes.length === 2 && area.links.filter((k) => k.from === laneN).map((k) => k.to).join() === outS, 'Rückgängig: Bereich wieder da, Spurverbindung bleibt');
  // Bereich zum Kreisverkehr: ein Ring für beide Knoten
  store.edit((x) => C.setClusterJunction(x, members, { ...C.areaOf(x, members[0], area).settings, kind: 'roundabout', control: 'none', rbRadius: 18, rbLane: 6.5 }));
  b = build();
  area = find(249, 0);
  check(area && area.nodes.length === 2 && b.surfaces.features.filter((f) => f.properties.node === area.key && f.properties.kind === 'island').length >= 1, 'Bereich als Kreisverkehr: eine Mittelinsel für beide Knoten');
  const r = checkRender({ ...store.project, roads: store.project.roads, junctions: store.project.junctions });
  check(!r.errs.length, `Bereich als Kreisverkehr: keine Regelverstöße${r.errs.length ? ' — ' + r.errs.slice(0, 3).join(' · ') : ''}`);
}

// 7. Nacharbeit nach dem Import: offene Enden, dichte Knoten, kurze Querschnitte
{
  const S2 = (type, width, dir = 1) => ({ id: `t${Math.random().toString(36).slice(2, 8)}`, type, width, dir, lineRight: 'auto' });
  const prof = () => [S2('sidewalk', 2.5), S2('drive', 3, -1), S2('drive', 3, 1), S2('sidewalk', 2.5)];
  const road = (id, pts, profile = prof(), extra = {}) => ({ id, name: id, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: false, ...extra });
  const run = (roads) => {
    const net = N.fromProject({ roads });
    tidyImport(net, Object.keys(net.corridors));
    return net;
  };
  const deg = (net, x, y) => Object.values(net.nodes).filter((n) => near(n.pos, x, y, 0.6)).map((n) => N.armsAt(net, n.id).length)[0] ?? 0;
  // Ende zeigt auf eine Straße 6 m davor: wird angeschlossen
  let net = run([road('a', [[-50, 0], [50, 0]]), road('b', [[0, 60], [0, 6]])]);
  check(deg(net, 0, 0) === 3 && !N.checkNet(net).length, `Nacharbeit: Ende 6 m vor einer Straße wird angeschlossen (Knotengrad ${deg(net, 0, 0)})`);
  // kurzer Stummel an einer Kreuzung, sein Ende dicht an der Querstraße: entfällt
  net = run([road('a', [[-50, 0], [0, 0], [50, 0]]), road('b', [[0, 60], [0, 0]]), road('c', [[0, 0], [5, -5]])]);
  check(!Object.values(net.corridors).some((c) => c.name === 'c') && deg(net, 0, 0) === 3, 'Nacharbeit: 7-m-Stummel neben der Kreuzung entfällt');
  // zwei Kreuzungsknoten 5 m auseinander: ein Knoten
  net = run([road('a', [[-50, 0], [0, 0], [5, 0], [50, 0]]), road('n', [[0, 0], [0, 50]]), road('s', [[5, 0], [5, -50]])]);
  check(Object.values(net.nodes).filter((n) => N.armsAt(net, n.id).length === 4).length === 1 && !N.checkNet(net).length, 'Nacharbeit: Kreuzungsknoten 5 m auseinander werden einer');
  // Querschnitt nur 10 m zwischen zwei anderen: übernimmt den ähnlicheren Nachbarn
  const p1 = prof(), p2 = [S2('sidewalk', 2.5), S2('drive', 3, -1), S2('drive', 3, 1), S2('bike', 2, 1), S2('sidewalk', 2.5)], p3 = [S2('drive', 3.5, -1), S2('drive', 3.5, 1)];
  net = run([road('q', [[-60, 0], [0, 0], [10, 0], [70, 0]], p1, { sections: [{ index: 1, profile: p2 }, { index: 2, profile: p3 }] })]);
  const q = Object.values(net.corridors)[0];
  check(q.cross.length === 2 && q.cross[0].profile.length === 4 && q.cross[1].at > 0.2, `Nacharbeit: kurzer Querschnitt geht im ähnlicheren Nachbarn auf (${q.cross.map((e) => e.profile.length).join('/')})`);
}

console.log(failed ? `\n${failed} Fehler` : '\nalles ok');
process.exit(failed ? 1 : 0);
