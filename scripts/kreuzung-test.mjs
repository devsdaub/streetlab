// Kreuzungskonzept (docs/KREUZUNGSKONZEPT.md): Soll an der Referenz B 14 / Burgstallstraße
// (Heslach) und Verbindungs-Prüfungen an echten OSM-Ausschnitten. Ohne Browser.
// „ist“ muss halten (Exit-Code), „soll“ ist das Ziel des Umbaus und darf noch offen sein.
// Aufruf: node scripts/kreuzung-test.mjs
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build-kreuzung', { recursive: true });
execSync(
  'npx --yes esbuild src/osm.ts src/osmtiles.ts src/render.ts src/network.ts src/sim.ts src/core/net.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build-kreuzung --log-level=error',
  { stdio: 'inherit' },
);
const { osmToRoads, gridAt } = await import('./.build-kreuzung/osm.js');
const { mergeTile, tidyTiles, newSession } = await import('./.build-kreuzung/osmtiles.js');
const N = await import('./.build-kreuzung/core/net.js');
const { RoadRenderer } = await import('./.build-kreuzung/render.js');
const { buildNetwork } = await import('./.build-kreuzung/network.js');
const S = await import('./.build-kreuzung/sim.js');

let failed = 0, open = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const soll = (ok, what) => (ok ? console.log(`ok   ${what}`) : (open++, console.log(`OFFEN ${what}`)));
const load = (f) => JSON.parse(readFileSync(`scripts/fixtures/${f}`, 'utf8'));

/** Zufall fest, Import wie in der App (Raster, Nähte, Aufräumen) */
function importBox(file, [w, s, e, n]) {
  let seed = 12345;
  const rnd = Math.random;
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const data = load(file);
  const net = N.emptyNet();
  const session = newSession();
  mergeTile(net, osmToRoads(data, [[w, s], [e, s], [e, n], [w, n]], { grid: gridAt((s + n) / 2) }), session);
  tidyTiles(net, session);
  Math.random = rnd;
  return { data, net };
}

function build(net) {
  const view = N.toRoads(net);
  const built = new RoadRenderer().build(view.roads, view.junctions);
  return { view, built, sn: buildNetwork(view, built.junctions) };
}

const turnDeg = (c) => {
  const p = c.pts;
  if (!p || p.length < 2) return 0;
  const a = Math.atan2(p[1][1] - p[0][1], p[1][0] - p[0][0]);
  const b = Math.atan2(p.at(-1)[1] - p.at(-2)[1], p.at(-1)[0] - p.at(-2)[0]);
  let d = Math.abs(a - b);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return (d * 180) / Math.PI;
};

/** Abstand eines Punkts von einem Linienzug (m) */
function offLine(q, line) {
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(a[0] + t * dx - q[0], a[1] + t * dy - q[1]));
  }
  return best;
}

// ---- Verbindungen an echten Ausschnitten: lückenlos, jede Spur angeschlossen, keine Kehre ----

/** Prüfung der Spurverbindungen eines Spurnetzes; Zahlen je Fehlerart */
function connectionFaults(sn) {
  const edgeById = new Map(sn.edges.map((e) => [e.id, e]));
  const nodeById = new Map([...sn.nodes.values()].map((n) => [n.id, n]));
  const out = new Map(), inc = new Map();
  const k = (e, i) => `${e}|${i}`;
  for (const c of sn.conns) {
    out.set(k(c.from, c.fromLane), (out.get(k(c.from, c.fromLane)) ?? 0) + 1);
    inc.set(k(c.to, c.toLane), (inc.get(k(c.to, c.toLane)) ?? 0) + 1);
  }
  const f = { gap: [], noOut: [], noIn: [], uturn: [] };
  for (const c of sn.conns) {
    const a = edgeById.get(c.from)?.lanes[c.fromLane], b = edgeById.get(c.to)?.lanes[c.toLane];
    if (!a || !b || a.cls !== 'car' || !c.pts) continue;
    // Fahrweg beginnt auf der Zufahrtsspur und endet auf der Ausfahrtsspur
    const g0 = offLine(c.pts[0], a.shape), g1 = offLine(c.pts.at(-1), b.shape);
    if (Math.max(g0, g1) > 1) f.gap.push(`${c.from}>${c.to} ${Math.max(g0, g1).toFixed(1)} m`);
    const n = nodeById.get(edgeById.get(c.from).to);
    // Kehre nur an Wendestellen erlaubt
    if (n?.kind === 'junction' && turnDeg(c) > 160 && edgeById.get(c.to).roadId === edgeById.get(c.from).roadId) f.uturn.push(`${c.from}>${c.to}`);
  }
  for (const e of sn.edges) {
    const to = nodeById.get(e.to), from = nodeById.get(e.from);
    e.lanes.forEach((l, i) => {
      if (l.cls !== 'car' || e.noCar) return;
      if (to?.kind === 'junction' && !out.get(k(e.id, i))) f.noOut.push(`${e.id}|${i}`);
      if (from?.kind === 'junction' && !inc.get(k(e.id, i))) f.noIn.push(`${e.id}|${i}`);
    });
  }
  return f;
}

const AREAS = [
  ['osm-heslach.json', [9.1416, 48.7525, 9.1484, 48.7565]],
  ['osm-vaihingen.json', [9.108, 48.744, 9.118, 48.749]],
  ['osm-kaltental.json', null],
  ['osm-stuttgart.json', [9.165, 48.776, 9.176, 48.783]],
];
for (const [file, box0] of AREAS) {
  let box = box0;
  if (!box) {
    // Ausschnitt um die Mitte der Datei
    const ns = load(file).elements.filter((e) => e.type === 'node');
    const lat = ns.reduce((s, x) => s + x.lat, 0) / ns.length, lon = ns.reduce((s, x) => s + x.lon, 0) / ns.length;
    box = [lon - 0.004, lat - 0.002, lon + 0.004, lat + 0.002];
  }
  const { net } = importBox(file, box);
  const { sn } = build(net);
  const f = connectionFaults(sn);
  const show = (l) => (l.length ? ` z. B. ${l.slice(0, 3).join(', ')}` : '');
  soll(!f.gap.length, `${file}: Fahrwege schließen an Zu- und Ausfahrtsspur an (${f.gap.length} Lücken über 1 m${show(f.gap)})`);
  soll(!f.noOut.length, `${file}: jede Zufahrtsspur hat eine Verbindung (${f.noOut.length} ohne${show(f.noOut)})`);
  soll(!f.noIn.length, `${file}: jede Ausfahrtsspur wird erreicht (${f.noIn.length} ohne${show(f.noIn)})`);
  soll(!f.uturn.length, `${file}: keine Kehre über die Kreuzung (${f.uturn.length}${show(f.uturn)})`);
}

// ---- Referenz Heslach ----
{
  const { data, net } = importBox('osm-heslach.json', [9.1416, 48.7525, 9.1484, 48.7565]);
  const { built, sn } = build(net);
  const L = sn.toLocal;
  const osmNode = new Map(data.elements.filter((e) => e.type === 'node').map((e) => [e.id, e]));
  const osmAt = (id) => L([osmNode.get(id).lon, osmNode.get(id).lat]);
  const wayById = new Map(data.elements.filter((e) => e.type === 'way').map((e) => [e.id, e]));
  // Kern: Rampen und Verbindungsstücke zwischen den Richtungsfahrbahnen
  const CORE_WAYS = [155593651, 155593652, 184211498, 184211500, 184211503, 9253518, 595168540, 288218999, 288218998, 52874109, 52874108, 595168539, 387749996];
  const endIds = new Set(CORE_WAYS.flatMap((w) => [wayById.get(w).nodes[0], wayById.get(w).nodes.at(-1)]));
  const coreNet = Object.values(net.nodes).filter((n) => n.osm && endIds.has(n.osm) && N.armsAt(net, n.id).length >= 3).map((n) => n.id);
  check(coreNet.length >= 4, `Heslach: Kernknoten im Netz gefunden (${coreNet.length})`);

  // Kreuzung(en), zu denen die Kernknoten gehören — heute Bereich bzw. Anlage
  const infoOf = (id) => built.junctions.get(id);
  const unitOf = (id) => infoOf(id)?.anlage?.key ?? infoOf(id)?.key ?? id;
  const units = new Set(coreNet.map(unitOf));
  check(units.size === 1, `Heslach: alle Kernknoten regeln gemeinsam (${units.size} Einheiten)`);
  const areas = new Set(coreNet.map((id) => infoOf(id)?.key ?? id));
  soll(areas.size === 1, `Heslach: eine Kreuzung, eine Fläche (heute ${areas.size} Teilflächen)`);

  // Knoten des Spurnetzes in der Kreuzung (samt Übergängen zwischen ihnen)
  const unit = [...units][0];
  const keys = new Set([...built.junctions.values()].filter((i) => (i.anlage?.key ?? i.key) === unit).flatMap((i) => [i.key, ...i.nodes]));
  const inK = new Set([...sn.nodes.values()].filter((n) => keys.has(n.key)).map((n) => n.id));
  const nodeById = new Map([...sn.nodes.values()].map((n) => [n.id, n]));
  const edgeById = new Map(sn.edges.map((e) => [e.id, e]));
  const byFrom = new Map();
  for (const c of sn.conns) (byFrom.get(`${c.from}|${c.fromLane}`) ?? byFrom.set(`${c.from}|${c.fromLane}`, []).get(`${c.from}|${c.fromLane}`)).push(c);
  const intoK = (e) => inK.has(e.to);
  const fromK = (e) => inK.has(e.from);
  const innerEdge = (e) => fromK(e) && intoK(e);
  /** Himmelsrichtung eines Arms aus seiner Richtung von der Kreuzung weg */
  const side = (from, to) => {
    const a = (Math.atan2(to[1] - from[1], to[0] - from[0]) * 180) / Math.PI;
    return a > 45 && a < 135 ? 'N' : a >= 135 || a < -135 ? 'W' : a > -45 && a <= 45 ? 'E' : 'S';
  };
  const carLanes = (e) => e.lanes.filter((l) => l.cls === 'car');
  // Zufahrten: Kanten von außen in die Kreuzung
  const approaches = sn.edges.filter((e) => intoK(e) && !fromK(e) && carLanes(e).length);
  const exits = sn.edges.filter((e) => fromK(e) && !intoK(e) && carLanes(e).length);
  const apSide = new Map(approaches.map((e) => [e.id, side(carLanes(e)[0].shape.at(-1), carLanes(e)[0].shape[0])]));
  const exSide = new Map(exits.map((e) => [e.id, side(carLanes(e)[0].shape[0], carLanes(e)[0].shape.at(-1))]));
  check([...new Set(apSide.values())].sort().join('') === 'ENW', `Heslach: Zufahrten aus Nord, Ost, West (${[...apSide].map(([id, s]) => `${s}:${id}`).join(' ')})`);
  check([...new Set(exSide.values())].sort().join('') === 'ENW', `Heslach: Ausfahrten nach Nord, Ost, West (${[...exSide].map(([id, s]) => `${s}:${id}`).join(' ')})`);
  check(approaches.length === 3 && exits.length === 3, `Heslach: genau drei Zufahrten und drei Ausfahrten (${approaches.length} / ${exits.length})`);

  /** Ausfahrten, die eine Zufahrtsspur über die Kreuzung erreicht, mit den Fahrwegen */
  const reach = (eid, li) => {
    const found = new Map();
    const stack = [[eid, li, []]];
    const seen = new Set();
    while (stack.length) {
      const [e, i, path] = stack.pop();
      for (const c of byFrom.get(`${e}|${i}`) ?? []) {
        const to = edgeById.get(c.to);
        const k = `${c.to}|${c.toLane}`;
        if (seen.has(k) || to.lanes[c.toLane]?.cls !== 'car') continue;
        seen.add(k);
        if (innerEdge(to)) stack.push([c.to, c.toLane, [...path, c]]);
        else if (exSide.has(c.to)) found.set(exSide.get(c.to), [...path, c]);
      }
    }
    return found;
  };
  // Soll je Zufahrtsstreifen (Index 0 = rechts) nach turn:lanes und Luftbild
  const WANT = { N: ['W', 'E', 'E'], E: ['N', 'W', 'W'], W: ['E', 'E', 'N'] };
  const moves = new Set();
  const paths = [];
  for (const e of approaches) {
    const s = apSide.get(e.id);
    const lanes = carLanes(e);
    const got = lanes.map((l) => [...reach(e.id, l.index).keys()].sort().join('+') || '–');
    for (const l of lanes) for (const [x, p] of reach(e.id, l.index)) moves.add(`${s}${x}`), paths.push({ s, x, p });
    const want = WANT[s] ?? [];
    soll(lanes.length === want.length && got.every((g, i) => g === want[i]), `Heslach: Zufahrt ${s} Streifen von rechts → ${got.join(' | ')} (Soll ${want.join(' | ')})`);
  }
  for (const m of ['NW', 'NE', 'EN', 'EW', 'WE', 'WN']) soll(moves.has(m), `Heslach: Fahrbeziehung ${m[0]} → ${m[1]} vorhanden`);
  soll(![...moves].some((m) => m[0] === m[1]), `Heslach: keine Kehre (${[...moves].filter((m) => m[0] === m[1]).join(', ') || 'keine'})`);
  // Fahrweg zusammenhängend: jedes Teilstück beginnt, wo das vorige endet (über innere Spuren)
  let jumps = 0;
  for (const { p } of paths)
    for (let i = 1; i < p.length; i++) {
      const lane = edgeById.get(p[i].from).lanes[p[i].fromLane];
      if (offLine(p[i - 1].pts.at(-1), lane.shape) > 1 || offLine(p[i].pts[0], lane.shape) > 1) jumps++;
    }
  soll(!jumps, `Heslach: Fahrwege durch die Kreuzung ohne Sprung (${jumps} Sprünge über 1 m)`);

  // Haltlinien an den OSM-Ampeln (±5 m), innen keine
  const entryConns = sn.conns.filter((c) => approaches.some((e) => e.id === c.from) || (innerEdge(edgeById.get(c.from)) && c.stop && !c.free));
  const stops = entryConns.filter((c) => c.stop && !c.free).map((c) => c.stop);
  const nearStop = (q) => Math.min(...stops.map((p) => Math.hypot(p[0] - q[0], p[1] - q[1])));
  for (const [id, what] of [[1126219027, 'Nord'], [1680013172, 'Ost (aus dem Heslacher Tunnel)'], [1680013167, 'West geradeaus (aus dem Viereichenhautunnel)'], [69330399, 'West links']]) {
    const d = nearStop(osmAt(id));
    soll(d <= 5, `Heslach: Haltlinie ${what} an der Ampel ${id} (${d.toFixed(1)} m, ±5 m)`);
  }
  // freie Rechtsabbieger: Vorfahrt gewähren an der Einmündung
  for (const [id, what, from, to] of [[1665392465, 'Nord → West', 'N', 'W'], [2917731703, 'Ost → Nord', 'E', 'N']]) {
    const q = osmAt(id);
    const p = paths.find((x) => x.s === from && x.x === to);
    const yieldAt = p?.p.find((c) => c.role === 'yield' && c.stop);
    const d = yieldAt ? Math.hypot(yieldAt.stop[0] - q[0], yieldAt.stop[1] - q[1]) : Infinity;
    soll(d <= 8, `Heslach: freier Rechtsabbieger ${what} wartet am Schild ${id} (${Number.isFinite(d) ? d.toFixed(1) + ' m' : 'keine Wartelinie'}, ±8 m)`);
  }

  // Inseln an den Ecken (Dreiecke zwischen Rampe und Hauptfahrbahn)
  const inside = ([x, y], ring) => {
    let a = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) a = !a;
    }
    return a;
  };
  const islandRings = built.surfaces.features.filter((f) => ['island', 'green', 'median'].includes(f.properties.kind)).map((f) => f.geometry.coordinates[0].map(L));
  const tri = (ids) => {
    const ps = ids.map((w) => osmAt(w));
    return [ps.reduce((s, p) => s + p[0], 0) / 3, ps.reduce((s, p) => s + p[1], 0) / 3];
  };
  const first = (w) => wayById.get(w).nodes[0], last = (w) => wayById.get(w).nodes.at(-1);
  for (const [what, ids] of [
    ['Nordwest (Rampe Nord → West)', [first(155593651), last(155593651), last(155593652)]],
    ['Nordost (Rampe Ost → Nord)', [first(288218999), last(288218999), last(288218998)]],
    ['Süd (Rampe West → Nord)', [first(595168540), last(595168540), last(595168539)]],
  ]) {
    const p = tri(ids);
    soll(islandRings.some((r) => inside(p, r)), `Heslach: Insel ${what}`);
  }

  // Simulation 10 min: alle Fahrbeziehungen befahren
  const sim = new S.Simulation(sn, { profile: null, seed: 1 });
  const done = new Map();
  const lastIn = new Map();
  for (let i = 0; i < 6000; i++) {
    sim.step(0.1);
    for (const v of sim.vehicles) {
      const t = v.track;
      if (t.lane && apSide.has(t.lane.edge.id)) lastIn.set(v, apSide.get(t.lane.edge.id));
      if (t.lane && exSide.has(t.lane.edge.id) && lastIn.has(v)) {
        const m = `${lastIn.get(v)}${exSide.get(t.lane.edge.id)}`;
        done.set(m, (done.get(m) ?? 0) + 1);
        lastIn.delete(v);
      }
    }
  }
  const counts = ['NW', 'NE', 'EN', 'EW', 'WE', 'WN'].map((m) => `${m}:${done.get(m) ?? 0}`).join(' ');
  check(['NW', 'EW'].every((m) => (done.get(m) ?? 0) > 0), `Heslach 10 min: Verkehr fließt (Nord → West, Ost → West) (${counts})`);
  soll(['NW', 'NE', 'EN', 'EW', 'WE', 'WN'].every((m) => (done.get(m) ?? 0) > 0), `Heslach 10 min: alle sechs Fahrbeziehungen befahren (${counts})`);
}

console.log(`\n${failed ? `${failed} Fehler` : 'ist: alles ok'} · soll: ${open} offen`);
process.exit(failed ? 1 : 0);
