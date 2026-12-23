// Kern des Spurmodells ohne Browser prüfen: Umrechnung alter Projekte, Operationen mit
// Invarianten, Umschlüsseln von Kreuzungseinstellungen, Rückgängig als Differenz, Migration und
// Dateiformat-Rundweg. Aufruf: node scripts/core-test.mjs
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync(
  'npx --yes esbuild src/core/net.ts src/core/format.ts src/core/legacy.ts src/store.ts src/render.ts src/network.ts src/sim.ts src/model.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error',
  { stdio: 'inherit' },
);
const N = await import('./.build/core/net.js');
const F = await import('./.build/core/format.js');
const { legacyView } = await import('./.build/core/legacy.js');
const { Store } = await import('./.build/store.js');
const { checkRender } = await import('./checks.mjs');
const { presetProfile } = await import('./.build/model.js');

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const json = (x) => JSON.stringify(x);

// Gesamtfläche je Flächenart (m²)
const areas = (built) => {
  const out = {};
  for (const f of built.surfaces.features) {
    const r = f.geometry.coordinates[0];
    const [O] = r, kx = Math.cos((O[1] * Math.PI) / 180);
    let a = 0;
    for (let i = 1; i < r.length; i++) a += (r[i - 1][0] - O[0]) * kx * (r[i][1] - O[1]) - (r[i][0] - O[0]) * kx * (r[i - 1][1] - O[1]);
    const k = f.properties.kind ?? f.properties.type;
    out[k] = (out[k] ?? 0) + Math.abs(a / 2) * 111320 * 111320;
  }
  return out;
};
const sameAreas = (A, B) => Object.keys({ ...A, ...B }).every((k) => Math.abs((A[k] ?? 0) - (B[k] ?? 0)) <= 0.001 * Math.max(1, A[k] ?? 0));

// ---- 1. echte Projekte: Umrechnung, Darstellung, Dateiformat-Rundweg ----
// Regelverstöße der Darstellung wie vor dem Umbau (Stand der Koordinaten-Topologie)
const projects = [
  ['Beispiel-Stadtteil', 'scripts/fixtures/mein-stadtteil.json', 0],
  ['Stadtteil 2', 'scripts/fixtures/mein-stadtteil-2.json', 2],
];
for (const extra of ['scripts/.build/user-project.json', 'scripts/.build/osm-project.json']) {
  try {
    readFileSync(extra);
    projects.push([extra.includes('user') ? 'Nutzerprojekt' : 'OSM-Import', extra, Infinity]);
  } catch {
    /* nicht vorhanden */
  }
}
for (const [label, file, maxErrs] of projects) {
  const p = JSON.parse(readFileSync(file, 'utf8'));
  const { doc, from } = F.migrate(p);
  const net = doc.net;
  const errs = N.checkNet(net);
  check(!errs.length, `${label}: Netz gültig nach Umrechnung (${from}; ${Object.keys(net.nodes).length} Knoten, ${Object.keys(net.corridors).length} Straßenzüge)${errs.length ? ' — ' + errs.slice(0, 3).join(' · ') : ''}`);
  const view = { ...doc, ...N.toRoads(net) };
  const r1 = checkRender(view);
  check(r1.errs.length <= maxErrs, `${label}: Regelverstöße höchstens wie bisher (${r1.errs.length}, bisher ${maxErrs === Infinity ? '–' : maxErrs})`);
  // Rundweg: speichern, laden, gleiche Netz-Daten und gleiche Darstellung
  const text = F.serialize(doc);
  const back = F.migrate(text).doc;
  check(json(back) === json(doc), `${label}: Dateiformat-Rundweg verlustfrei (${(text.length / 1024).toFixed(0)} KB)`);
  check(!text.includes('"roads"') && JSON.parse(text).format === 'streetlab' && JSON.parse(text).schema === F.SCHEMA, `${label}: Datei ohne abgeleitete Straßen, mit Format und Schema`);
  const r2 = checkRender({ ...back, ...N.toRoads(back.net) });
  check(sameAreas(areas(r1.built), areas(r2.built)), `${label}: gleiche Darstellung nach dem Rundweg`);
}

// ---- 2. Operationen ----
const O = [9.1706, 48.7795], M = 111320, kx = Math.cos((O[1] * Math.PI) / 180);
const ll = (x, y) => [O[0] + x / (M * kx), O[1] + y / M];
const xy = ([lng, lat]) => [(lng - O[0]) * M * kx, (lat - O[1]) * M];
const prof = presetProfile(0);
const ok = (net, what) => {
  const e = N.checkNet(net);
  check(!e.length, `${what}: Invarianten${e.length ? ' — ' + e.join(' · ') : ''}`);
};

let net = N.emptyNet();
const main = N.addCorridor(net, { pos: ll(-100, 0) }, [ll(0, 0)], { pos: ll(100, 0) }, prof, 'Hauptstraße');
ok(net, 'Straße anlegen');
check(Object.keys(net.nodes).length === 2, 'zwei Knoten an den Enden');

// Seitenstraße endet auf der Hauptstraße → diese wird ausdrücklich geteilt
const side = N.addCorridor(net, { pos: ll(30, 80) }, [], { corridor: main, at: 0.65 }, presetProfile(7), 'Seitenstraße');
ok(net, 'Einmündung');
const j = net.corridors[side].b;
check(N.corridorsAt(net, j).length === 3, 'Einmündung: drei Straßenzüge am neuen Knoten');
check(Math.abs(xy(net.nodes[j].pos)[0] - 30) < 0.01 && Math.abs(xy(net.nodes[j].pos)[1]) < 0.01, `Knoten genau auf der Hauptstraße (${xy(net.nodes[j].pos).map((v) => v.toFixed(2))})`);

// Knoten verschieben: alle angehängten Enden folgen, nichts sonst
const shapeBefore = json(net.corridors[main].shape);
N.moveNode(net, j, ll(32, 4));
const ends = N.corridorsAt(net, j).map((c) => N.corridorPoints(net, c)).flatMap((pts) => [pts[0], pts[pts.length - 1]]).filter((q) => Math.abs(xy(q)[0] - 32) < 0.01);
check(ends.length === 3, 'Knoten verschieben: alle drei Enden folgen');
check(json(net.corridors[main].shape) === shapeBefore, 'Knoten verschieben: Verlauf der Straße unverändert');
ok(net, 'Knoten verschieben');

// Seitenstraße löschen: Hauptstraße wird wieder ein Straßenzug, Knoten weg
const healedIds = N.removeCorridor(net, side);
ok(net, 'Seitenstraße löschen');
check(Object.keys(net.corridors).length === 1 && Object.keys(net.nodes).length === 2 && healedIds.length === 1 && net.corridors[main], `nach Löschen wieder eine Straße mit alter ID (${Object.keys(net.corridors).length} Straßenzüge, ${Object.keys(net.nodes).length} Knoten)`);

// Querschnitt in einem Bereich setzen: drei Ereignisse, Stützpunkte unverändert
const c = Object.values(net.corridors)[0];
const shapeN = c.shape.length;
N.setCross(net, c.id, 0.3, 0.6, presetProfile(9));
check(c.cross.length === 3 && c.cross[1].at === 0.3 && c.cross[2].at === 0.6 && c.shape.length === shapeN, `Abschnitt setzen: Ereignisse ${c.cross.map((e) => e.at).join(', ')}, Stützpunkte unverändert`);
check(c.cross[2].profile !== c.cross[0].profile && json(c.cross[2].profile) === json(c.cross[0].profile), 'danach gleiche Streifen-IDs, aber eigenes Objekt');
N.setCross(net, c.id, 0.3, 0.6, c.cross[0].profile);
check(c.cross.length === 1, `gleichen Querschnitt zurücksetzen: Ereignisse verschwinden (${c.cross.length})`);
ok(net, 'Querschnitt setzen');

// Teilen und wieder zusammenfügen: gleiche Geometrie
N.setCross(net, c.id, 0.7, 1, presetProfile(3));
const pts0 = json(N.corridorPoints(net, c).map(xy).map((q) => q.map((v) => v.toFixed(3))));
const k = N.splitCorridor(net, c.id, 0.4);
ok(net, 'Teilen');
check(Object.keys(net.corridors).length === 2, 'Teilen: zwei Straßenzüge');
const healed = N.healNode(net, k);
const c2 = Object.values(net.corridors)[0];
const pts1 = json(N.corridorPoints(net, c2).map(xy).map((q) => q.map((v) => v.toFixed(3))).filter((q, i, a) => !(i > 0 && q.join() === a[i - 1].join())));
check(healed && Object.keys(net.corridors).length === 1, 'Zusammenfügen nach Teilen');
check(c2.cross.length === 2 && Math.abs(c2.cross[1].at - 0.7) < 0.001, `Querschnitt bleibt an seiner Lage (${c2.cross.map((e) => e.at.toFixed(3)).join(', ')})`);
check(pts1.includes(pts0.slice(1, 20)), 'Verlauf nach Teilen und Zusammenfügen gleich');
ok(net, 'Zusammenfügen');

// verschiedener Querschnitt am Knoten: nicht zusammenfügen und nichts umdrehen
net = N.emptyNet();
const q1 = N.addCorridor(net, { pos: ll(0, 0) }, [], { pos: ll(50, 0) }, prof, 'Q');
const q2 = N.addCorridor(net, { pos: ll(100, 0) }, [], { node: net.corridors[q1].b }, presetProfile(1), 'Q');
const q2Before = json(net.corridors[q2]);
check(!N.healNode(net, net.corridors[q1].b) && json(net.corridors[q2]) === q2Before, 'anderer Querschnitt: kein Zusammenfügen, Zeichenrichtung bleibt');

// Ende an einen anderen Knoten hängen (Einrasten) und wieder lösen
net = N.emptyNet();
const r1 = N.addCorridor(net, { pos: ll(0, 0) }, [], { pos: ll(50, 0) }, prof, 'A');
const r2 = N.addCorridor(net, { pos: ll(52, 1) }, [], { pos: ll(100, 0) }, prof, 'B');
N.mergeNodes(net, net.corridors[r1].b, net.corridors[r2].a);
ok(net, 'Einrasten');
check(net.corridors[r1].b === net.corridors[r2].a && Object.keys(net.nodes).length === 3, 'Einrasten: gemeinsamer Knoten');
const freed = N.detachEnd(net, r2, 'a');
ok(net, 'Lösen');
check(freed !== net.corridors[r1].b && Object.keys(net.nodes).length === 4, 'Lösen: eigener Knoten');

// Straße verschieben zieht angehängte Enden mit, fremde Verläufe bleiben
net = N.emptyNet();
const s1 = N.addCorridor(net, { pos: ll(0, 0) }, [ll(20, 10)], { pos: ll(40, 0) }, prof, 'S1');
const s2 = N.addCorridor(net, { node: net.corridors[s1].b }, [ll(60, -10)], { pos: ll(80, 0) }, prof, 'S2');
const s2shape = json(net.corridors[s2].shape);
N.translateCorridor(net, s1, [5 / (M * kx), 0]);
check(Math.abs(xy(N.corridorPoints(net, net.corridors[s2])[0])[0] - 45) < 0.01 && json(net.corridors[s2].shape) === s2shape, 'Verschieben: Nachbar-Ende folgt, sein Verlauf bleibt');
ok(net, 'Verschieben');

// Ableitung: Straßen teilen am Knoten exakt dieselbe Koordinate und tragen Knoten-IDs
const { roads } = N.toRoads(net);
const R1 = roads.find((r) => r.id === s1), R2 = roads.find((r) => r.id === s2);
check(R1.points.at(-1)[0] === R2.points[0][0] && R1.points.at(-1)[1] === R2.points[0][1], 'abgeleitete Straßen: gemeinsamer Punkt am Knoten');
check(R1.nodes.b === R2.nodes.a && R1.nodes.b === net.corridors[s1].b, 'abgeleitete Straßen tragen Knoten-IDs');

// Neue Straße kreuzt zwei bestehende: beide werden geteilt, je ein gemeinsamer Knoten
net = N.emptyNet();
N.addCorridor(net, { pos: ll(-50, 0) }, [], { pos: ll(50, 0) }, prof, 'H1');
N.addCorridor(net, { pos: ll(-50, 40) }, [], { pos: ll(50, 40) }, prof, 'H2');
const v = N.addCorridor(net, { pos: ll(0, -30) }, [ll(0, 20)], { pos: ll(0, 70) }, prof, 'V');
const made = N.connectCrossings(net, v);
ok(net, 'Kreuzungen beim Zeichnen');
const degree = (id) => N.corridorsAt(net, id).length;
const crossings = Object.values(net.nodes).filter((n) => degree(n.id) === 4);
check(made === 2 && crossings.length === 2, `zwei Kreuzungen mit je vier Armen (${made} angelegt, ${crossings.length} gefunden)`);
check(crossings.every((n) => Math.abs(xy(n.pos)[0]) < 0.01) && crossings.map((n) => Math.round(xy(n.pos)[1])).sort((a, b) => a - b).join() === '0,40', `Kreuzungen an (0,0) und (0,40): ${crossings.map((n) => xy(n.pos).map((x) => x.toFixed(1))).join(' / ')}`);
check(Object.keys(net.corridors).length === 7, `sieben Straßenzüge (${Object.keys(net.corridors).length})`);

// Straßen aus dem alten Format übernehmen: gemeinsamer Endpunkt → vorhandener Knoten
net = N.emptyNet();
const base = N.addCorridor(net, { pos: ll(0, 0) }, [], { pos: ll(50, 0) }, prof, 'Bestand');
const endPos = net.nodes[net.corridors[base].b].pos;
const ids = N.absorbRoads(net, { roads: [{ id: 'x', name: 'Import', points: [endPos, ll(90, 20)], profile: prof, smooth: true }] });
ok(net, 'Übernahme');
check(ids.length === 1 && net.corridors[ids[0]].a === net.corridors[base].b, 'übernommene Straße hängt am vorhandenen Knoten');

// Übernahme mit OSM-IDs: gleicher Weg zweimal → nur einmal, Anschluss über die OSM-Knoten-ID
net = N.emptyNet();
const w1 = { id: 'w1', name: 'A', points: [ll(0, 0), ll(60, 0)], profile: prof, smooth: true, osm: { a: 1, b: 2, ways: [11] } };
N.absorbRoads(net, { roads: [w1] });
N.absorbRoads(net, { roads: [{ ...w1, id: 'w1b' }] });
check(Object.keys(net.corridors).length === 1, `doppelter OSM-Weg nur einmal (${Object.keys(net.corridors).length})`);
N.absorbRoads(net, { roads: [{ id: 'w2', name: 'B', points: [ll(60.3, 0.1), ll(120, 0)], profile: prof, smooth: true, osm: { a: 2, b: 3, ways: [12] } }] });
ok(net, 'Übernahme mit OSM-IDs');
const n2 = Object.values(net.nodes).filter((n) => n.osm === 2);
check(n2.length === 1 && N.corridorsAt(net, n2[0].id).length === 2, 'Nachbarkachel dockt über die OSM-Knoten-ID an');

// ---- 3. Umschlüsseln: Kreuzungseinstellungen überleben Teilen, Zusammenfügen, Umdrehen, Einrasten ----
const cross = () => {
  const net = N.emptyNet();
  const w = N.addCorridor(net, { pos: ll(-80, 0) }, [ll(-40, 0)], { pos: ll(0, 0) }, prof, 'West');
  const J = net.corridors[w].b;
  const e = N.addCorridor(net, { node: J }, [ll(40, 0)], { pos: ll(80, 0) }, prof, 'Ost');
  const n = N.addCorridor(net, { node: J }, [], { pos: ll(0, 70) }, presetProfile(7), 'Nord');
  const s = N.addCorridor(net, { pos: ll(0, -70) }, [], { node: J }, presetProfile(7), 'Süd');
  const lane = net.corridors[w].cross[0].profile.find((x) => x.type === 'drive' && x.dir === 1).id;
  net.nodes[J].junction = {
    kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: true, control: 'priority', rbRadius: 15, rbLane: 6.5,
    roles: { [`${w}:b`]: 'main', [`${e}:a`]: 'main', [`${n}:a`]: 'yield', [`${s}:b`]: 'stop' },
    armCrossing: { [`${w}:b`]: 'zebra' },
    connections: { [lane]: [] },
  };
  return { net, w, e, n, s, J, lane };
};
{
  const X = cross();
  const { net, w, J } = X;
  ok(net, 'Kreuzung mit Rollen je Arm');
  // Teilen des Westarms: der Teil am Knoten bekommt eine neue ID, Rolle und Querung gehen mit
  const mid = N.splitCorridor(net, w, 0.5);
  const westAtJ = N.corridorsAt(net, J).find((c) => c.name === 'West');
  const st = net.nodes[J].junction;
  check(westAtJ.id !== w && st.roles[`${westAtJ.id}:b`] === 'main' && st.armCrossing[`${westAtJ.id}:b`] === 'zebra' && !st.roles[`${w}:b`], `Teilen: Rolle und Querung folgen dem Arm (${westAtJ.id}:b)`);
  ok(net, 'Teilen mit Rollen');
  // Zusammenfügen: Arm heißt wieder wie vorher
  check(N.healNode(net, mid) && st.roles[`${w}:b`] === 'main' && st.armCrossing[`${w}:b`] === 'zebra' && Object.keys(st.roles).length === 4, 'Zusammenfügen: Rolle wieder am ursprünglichen Arm');
  ok(net, 'Zusammenfügen mit Rollen');
  // Umdrehen: Arm „b“ wird zu „a“
  N.reverseCorridor(net, w);
  check(st.roles[`${w}:a`] === 'main' && st.armCrossing[`${w}:a`] === 'zebra' && !(`${w}:b` in st.roles), 'Umdrehen: Arm-ID wechselt das Ende');
  ok(net, 'Umdrehen mit Rollen');
  // Verschieben ändert nichts an den Einstellungen
  const before = json(st);
  N.moveNode(net, J, ll(3, 2));
  check(json(net.nodes[J].junction) === before, 'Verschieben: Einstellungen unverändert');
}
{
  // Nordarm lösen und wieder einrasten: Rolle fällt beim Lösen weg, nichts hängt ins Leere
  const { net, n, J } = cross();
  const freed = N.detachEnd(net, n, 'a');
  check(!(`${n}:a` in net.nodes[J].junction.roles), 'Lösen: Rolle des gelösten Arms entfällt');
  ok(net, 'Lösen mit Rollen');
  net.nodes[freed].junction = { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: true, rbRadius: 15, rbLane: 6.5, roles: { [`${n}:a`]: 'stop' } };
  N.mergeNodes(net, J, freed);
  check(net.nodes[J].junction.roles[`${n}:a`] === 'stop' && net.nodes[J].junction.control === 'priority', 'Einrasten: Einstellungen beider Knoten zusammengeführt');
  ok(net, 'Einrasten mit Rollen');
  // Straßenzug löschen: sein Arm verschwindet aus den Einstellungen
  N.removeCorridor(net, n);
  check(!(`${n}:a` in net.nodes[J].junction.roles), 'Löschen: Arm entfällt');
  ok(net, 'Löschen mit Rollen');
}
{
  // Zusammenfügen benennt Streifen-IDs am fernen Knoten um (Spurverbindungen bleiben gültig)
  const net = N.emptyNet();
  const x = N.addCorridor(net, { pos: ll(0, 0) }, [], { pos: ll(50, 0) }, prof, 'Z');
  const y = N.addCorridor(net, { node: net.corridors[x].b }, [], { pos: ll(100, 0) }, prof, 'Z');
  const far = net.corridors[y].b;
  N.addCorridor(net, { node: far }, [], { pos: ll(100, 50) }, prof, 'Quer');
  N.addCorridor(net, { node: far }, [], { pos: ll(150, 0) }, prof, 'Weiter');
  const yLane = net.corridors[y].cross[0].profile[3].id, xLane = net.corridors[x].cross[0].profile[3].id;
  net.nodes[far].junction = { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: true, rbRadius: 15, rbLane: 6.5, connections: { [yLane]: ['zz'] }, roles: { [`${y}:b`]: 'main' } };
  check(N.healNode(net, net.corridors[x].b), 'Zusammenfügen zweier Teile mit eigenen Streifen-IDs');
  const st = net.nodes[far].junction;
  check(st.connections[xLane]?.[0] === 'zz' && !st.connections[yLane] && st.roles[`${x}:b`] === 'main', 'Spurverbindung und Rolle auf die verbleibenden IDs umgeschlüsselt');
  ok(net, 'Umschlüsseln der Streifen');
}
{
  // altes Format: Arme `Straße:f|b` an einer durchgehenden Straße werden zu `Straßenzug:a|b`
  const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
  const p = {
    version: 1, name: 'alt',
    roads: [
      { id: 'ow', name: 'OW', points: [ll(-60, 0), ll(0, 0), ll(60, 0)], profile: prof, smooth: true },
      { id: 'ns', name: 'NS', points: [ll(0, -60), ll(0, 0), ll(0, 60)], profile: prof, smooth: true },
    ],
    junctions: { [key(ll(0, 0))]: { kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: true, rbRadius: 15, rbLane: 6.5, control: 'priority', roles: { 'ow:b': 'main', 'ow:f': 'main', 'ns:f': 'yield', 'ns:b': 'stop' }, armCrossing: { 'ns:f': 'zebra' } } },
  };
  const { doc } = F.migrate(p);
  const J = Object.values(doc.net.nodes).find((n) => n.junction);
  check(json(J.junction.roles) === json({ 'ow:b': 'main', 'ow-2:a': 'main', 'ns:b': 'stop', 'ns-2:a': 'yield' }) || json(Object.entries(J.junction.roles).sort()) === json(Object.entries({ 'ow:b': 'main', 'ow-2:a': 'main', 'ns-2:a': 'yield', 'ns:b': 'stop' }).sort()), `Migration: Arme umbenannt (${json(J.junction.roles)})`);
  check(J.junction.armCrossing['ns-2:a'] === 'zebra', 'Migration: Querung je Arm umbenannt');
  ok(doc.net, 'Migration mit Armen');
  // Netz aus Stufe 2–4 (Arme schon am Straßenzug, aber f/b)
  const old = { version: 1, name: 'netz', roads: [], net: structuredClone(doc.net) };
  const oj = Object.values(old.net.nodes).find((n) => n.junction);
  oj.junction.roles = { 'ow:b': 'main', 'ow-2:f': 'main' };
  const up = F.migrate(old);
  const uj = Object.values(up.doc.net.nodes).find((n) => n.junction);
  check(up.from === 'v1 mit Netz' && json(uj.junction.roles) === json({ 'ow:b': 'main', 'ow-2:a': 'main' }), `Migration v1 mit Netz: f → a (${json(uj.junction.roles)})`);
}
{
  // Abschnittsgrenze mit Streifen-Zuordnung und eigener Verziehungslänge im alten Format
  const A = [{ id: 'a1', type: 'drive', width: 3, dir: 1, lineRight: 'auto' }, { id: 'a2', type: 'sidewalk', width: 2, dir: 1, lineRight: 'auto' }];
  const B = [{ id: 'b1', type: 'drive', width: 3, dir: 1, lineRight: 'auto' }, { id: 'b2', type: 'bike', width: 2, dir: 1, lineRight: 'auto' }, { id: 'b3', type: 'sidewalk', width: 2, dir: 1, lineRight: 'auto' }];
  const p = { version: 1, name: 'sec', roads: [{ id: 'r', name: 'R', points: [ll(0, 0), ll(40, 0), ll(100, 0)], profile: A, sections: [{ index: 1, profile: B, transition: 12 }], smooth: false }], stripLinks: { 'sec:r:1|b1': 'a1', 'sec:r:1|a1': 'b1', 'sec:r:1|b2': '' } };
  const { doc } = F.migrate(p);
  const c = doc.net.corridors.r;
  check(c.cross.length === 2 && Math.abs(c.cross[1].at - 0.4) < 1e-9 && c.cross[1].transition === 12 && c.cross[1].links.b1 === 'a1' && c.cross[1].links.b2 === '', 'Migration: Abschnitt mit Länge und Zuordnungen am Ereignis');
  const view = N.toRoads(doc.net);
  check(view.stripLinks['ev:r:1|b1'] === 'a1' && view.roads[0].sections[0].key === 'ev:r:1', 'Ableitung: Zuordnungen unter dem Ereignis-Schlüssel');
  // Zuordnung ändern und Länge zurücksetzen
  N.setStripLink(doc.net, 'ev:r:1', 'b1', undefined);
  N.setTransition(doc.net, 'ev:r:1', undefined);
  check(!c.cross[1].links.b1 && !c.cross[1].links.a1 && c.cross[1].transition === undefined, 'Zuordnung lösen, Länge automatisch');
}
{
  // Datei aus einer neueren Version, kaputte Datei, beschädigtes Netz
  let err = null;
  try {
    F.migrate({ format: 'streetlab', schema: F.SCHEMA + 1, name: 'neu', net: { nodes: {}, corridors: {} } });
  } catch (e) {
    err = e;
  }
  check(err instanceof F.FormatError && err.newer, 'neueres Format wird erkannt und nicht gelesen');
  err = null;
  try {
    F.migrate('{"hallo": 1}');
  } catch (e) {
    err = e;
  }
  check(err instanceof F.FormatError, 'fremde Datei wird abgelehnt');
  const broken = F.emptyDoc('kaputt');
  const bn = N.emptyNet();
  N.addCorridor(bn, { pos: ll(0, 0) }, [], { pos: ll(10, 0) }, prof, 'X');
  broken.net = structuredClone(bn);
  broken.net.nodes.lost = { id: 'lost', pos: ll(5, 5) };
  broken.net.corridors.ghost = { id: 'ghost', name: 'G', a: 'nix', b: 'auch-nix', shape: [], cross: [{ at: 0, profile: prof }], smooth: true };
  const rep = F.migrate(broken);
  check(rep.warnings.length > 0 && !N.checkNet(rep.doc.net).length && Object.keys(rep.doc.net.corridors).length === 1, `beschädigtes Netz repariert (${rep.warnings[0]})`);
}

// ---- 4. Rückgängig als Differenz je Objekt ----
{
  const p = JSON.parse(readFileSync('scripts/fixtures/mein-stadtteil.json', 'utf8'));
  const store = Store.memory(p);
  const before = json(store.doc());
  const cid = Object.keys(store.project.net.corridors)[0];
  const roadsBefore = store.project.roads.slice();
  store.edit((net) => N.setCorridorProps(net, cid, { name: 'Neu' }), { reason: 'props' });
  check(store.road(cid).name === 'Neu', 'Bearbeiten: Name in der Sicht');
  check(store.project.roads.filter((r, i) => r !== roadsBefore[i]).length === 1, 'nur der geänderte Straßenzug wurde neu abgeleitet');
  const top = store.undoStack.at(-1);
  check(top.corridors.size === 1 && top.nodes.size === 0, `Rückgängig-Schritt enthält nur das geänderte Objekt (${top.corridors.size} Straßenzug, ${top.nodes.size} Knoten)`);
  store.undo();
  check(json(store.doc()) === before && store.road(cid).name !== 'Neu', 'Rückgängig stellt den Stand exakt wieder her');
  store.redo();
  check(store.road(cid).name === 'Neu', 'Wiederholen');
  store.undo();
  // Ziehen: viele Schritte, ein Rückgängig-Schritt
  const node = store.project.net.corridors[cid].a;
  const p0 = store.project.net.nodes[node].pos.slice();
  const depth = store.undoStack.length;
  for (let i = 1; i <= 20; i++) store.edit((net) => N.moveNode(net, node, [p0[0] + i * 1e-6, p0[1]]), { reason: 'geometry', merge: 'drag:1' });
  check(store.undoStack.length === depth + 1, `Ziehen mit 20 Bewegungen = ein Rückgängig-Schritt (${store.undoStack.length - depth})`);
  check(store.road(cid).points[0][0] === p0[0] + 20e-6, 'Sicht folgt dem gezogenen Knoten');
  store.undo();
  check(json(store.doc()) === before, 'Rückgängig nach dem Ziehen: Ausgangslage');
  // Fehler mitten in einer Bearbeitung: nichts bleibt halb geändert
  try {
    store.edit((net) => {
      N.moveNode(net, node, [0, 0]);
      throw new Error('absichtlich');
    });
  } catch {
    /* erwartet */
  }
  check(json(store.doc()) === before && store.undoStack.length === depth, 'abgebrochene Bearbeitung wird zurückgenommen');
  // Straße zeichnen, die zwei Straßen kreuzt, rückgängig: Netz wie vorher
  const n0 = Object.keys(store.project.net.corridors).length;
  const bb = Object.values(store.project.net.nodes).map((n) => n.pos);
  const lo = [Math.min(...bb.map((q) => q[0])), Math.min(...bb.map((q) => q[1]))], hi = [Math.max(...bb.map((q) => q[0])), Math.max(...bb.map((q) => q[1]))];
  const mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
  store.edit((net) => {
    const id = N.addCorridor(net, { pos: [lo[0], mid[1]] }, [], { pos: [hi[0], mid[1] + 1e-5] }, prof, 'Quer');
    N.connectCrossings(net, id);
  });
  const n1 = Object.keys(store.project.net.corridors).length;
  check(!N.checkNet(store.project.net).length, `Zeichnen über das Netz: Invarianten (${n0} → ${n1} Straßenzüge)`);
  store.undo();
  check(json(store.doc()) === before && store.project.roads.length === n0, 'Rückgängig nach dem Zeichnen: exakt wie vorher');
  // Sicht nach Rückgängig = frische Ableitung
  check(json(store.project.roads) === json(Store.memory(store.doc()).project.roads), 'Sicht nach Rückgängig = frisch abgeleitete Sicht');
  // Projektfelder
  const style0 = store.project.markingStyle;
  store.setField('markingStyle', 'us');
  check(store.project.markingStyle === 'us', 'Projektfeld setzen');
  store.undo();
  check(store.project.markingStyle === style0 && json(store.doc()) === before, 'Projektfeld rückgängig');
  // Import ins Netz ist ein Schritt
  const imp = store.addImported([{ id: 'imp', name: 'Import', points: [ll(500, 500), ll(560, 500)], profile: prof, smooth: true }]);
  check(imp.length === 1 && store.road(imp[0])?.nodes, 'Import als ein Schritt mit Knoten-IDs');
  store.undo();
  check(json(store.doc()) === before, 'Import rückgängig');
}

// ---- 5. Darstellung inkrementell = vollständig neu gebaut ----
{
  const { RoadRenderer } = await import('./.build/render.js');
  const { scenes } = await import('./scenes.mjs');
  const canon = (built, R) => {
    const items = {};
    for (const it of R.allItems()) items[it.key] = JSON.stringify(['surfaces', 'markings', 'decor'].map((k) => it.feats[k].map((f) => [f.properties, f.geometry])));
    return { items, j: JSON.stringify([...built.junctions].sort()), t: JSON.stringify([...built.transitions.keys()].sort()) };
  };
  let rnd = 12345;
  const random = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (a) => a[Math.floor(random() * a.length)];
  let mismatches = 0, steps = 0;
  for (const [name, p] of [...Object.entries(scenes).map(([k, v]) => [k, structuredClone(v)]), ['Stadtteil 2', JSON.parse(readFileSync('scripts/fixtures/mein-stadtteil-2.json', 'utf8'))]]) {
    const store = Store.memory(p);
    const R = new RoadRenderer();
    const opts = () => ({ style: store.project.markingStyle ?? 'de', traffic: false, links: store.project.stripLinks });
    const build = () => R.build(store.project.roads, store.project.junctions, true, opts());
    build();
    for (let i = 0; i < 25; i++) {
      const net = store.project.net;
      const cids = Object.keys(net.corridors), nids = Object.keys(net.nodes);
      const op = Math.floor(random() * 10);
      try {
        if (op === 0) { const n = pick(nids); const q = net.nodes[n].pos; store.edit((x) => N.moveNode(x, n, [q[0] + (random() - 0.5) * 1e-4, q[1] + (random() - 0.5) * 1e-4]), { merge: 'm' + i }); }
        else if (op === 1) store.edit((x) => N.setCorridorProps(x, pick(cids), { speed: pick([30, 50, undefined]) }));
        else if (op === 2) store.editCorridor(pick(cids), (c) => (c.cross[0].profile[0].width += 0.5));
        else if (op === 3) store.edit((x) => N.splitCorridor(x, pick(cids), 0.3 + random() * 0.4));
        else if (op === 4 && cids.length > 3) store.edit((x) => N.removeCorridor(x, pick(cids)));
        else if (op === 5) { const n = pick(nids); store.edit((x) => N.setJunction(x, n, { ...structuredClone(x.nodes[n].junction ?? {}), kind: pick(['cross', 'roundabout', 'mini']), radius: 6, crossing: pick(['none', 'zebra']), bikeCrossing: true, stopLines: true, rbRadius: 15, rbLane: 6.5 })); }
        else if (op === 6) store.edit((x) => N.setCross(x, pick(cids), 0.2, 0.6, presetProfile(Math.floor(random() * 10))));
        else if (op === 7) store.undo();
        else if (op === 8) store.redo();
        else {
          const ev = Object.values(net.corridors).find((c) => c.cross.length > 1);
          if (ev) store.edit((x) => N.setStripLink(x, `ev:${ev.id}:1`, ev.cross[1].profile[0].id, ''));
        }
      } catch (e) {
        check(false, `${name}: Bearbeitung ${op} wirft ${e.message}`);
      }
      const inc = build();
      const R2 = new RoadRenderer();
      const full = R2.build(store.project.roads, store.project.junctions, true, opts());
      const A = canon(inc, R), B = canon(full, R2);
      const keys = new Set([...Object.keys(A.items), ...Object.keys(B.items)]);
      const diff = [...keys].filter((k) => A.items[k] !== B.items[k]);
      steps++;
      if (diff.length || A.j !== B.j || A.t !== B.t) {
        mismatches++;
        if (mismatches <= 3) console.log(`  ${name}, Schritt ${i} (Bearbeitung ${op}): ${diff.slice(0, 4).join(', ')}${A.j !== B.j ? ' Kreuzungsdaten' : ''}${A.t !== B.t ? ' Verziehungen' : ''}`);
      }
    }
  }
  check(!mismatches, `inkrementelle Darstellung = vollständig neu gebaut (${steps} zufällige Bearbeitungen, ${mismatches} Abweichungen)`);
}

console.log(failed ? `\n${failed} Fehler` : '\nalles ok');
process.exit(failed ? 1 : 0);
