// Geometrie an Kreuzungen und Tunnelportalen prüfen (ohne Browser): Fixture wie in der App
// importieren, Darstellung, Spurnetz und Fahrwege der Simulation messen.
// (a) Tunnelportal ohne Kreuzung, Spuren laufen durch  (b) Fahrwege beginnen/enden in der Spur
// (c) keine Fahrwege über Insel, Mittelstreifen, Gehweg  (d) Fahrwege einer Zufahrt kreuzen sich nicht
// (e) Kreuzungsfläche innerhalb der Hülle der Armenden mit Eckbögen  (f) keine Verbindung zwischen Ebenen
// (g) keine umschlossenen Lücken (Kartengrund zwischen Flächen) bis 500 m²
// anlagen: Kreuzungsanlagen innen ohne Haltlinie und Schild (Heslach muss eine haben)
// Aufruf: node scripts/geometry-test.mjs [stelle…] [--list]
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync('npx --yes esbuild src/osm.ts src/osmtiles.ts src/render.ts src/network.ts src/sim.ts src/core/net.ts src/model.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build --log-level=error', { stdio: 'inherit' });
const { osmToRoads, gridAt } = await import('./.build/osm.js');
const { mergeTile, tidyTiles, newSession } = await import('./.build/osmtiles.js');
const N = await import('./.build/core/net.js');
const { RoadRenderer, networkGraph } = await import('./.build/render.js');
const { buildNetwork } = await import('./.build/network.js');
const { Simulation } = await import('./.build/sim.js');
const { SITES, siteData } = await import('./geometry-sites.mjs');
const { presetProfile } = await import('./.build/model.js');
const { B14_BOX, b14Data } = await import('./osm-b14.mjs');

const args = process.argv.slice(2);
const list = args.includes('--list');
const picks = args.filter((a) => !a.startsWith('--'));
const AREAS = {
  ...Object.fromEntries(Object.entries(SITES).map(([k, s]) => [k, { data: () => siteData(k), box: s.box }])),
  stuttgart: { data: () => JSON.parse(readFileSync('scripts/fixtures/osm-stuttgart.json', 'utf8')), box: [9.165, 48.776, 9.176, 48.783] },
  b14: { data: b14Data, box: B14_BOX },
};
/** Grenzwerte */
// over: Überstand über die Hülle (m²), höchstens 15 m² bzw. 10 % der Hülle — Raster 1 m und
// Querungen am Rand machen einige m² aus, eine formlose Fläche liegt weit darüber
// hole: umschlossene Lücke von 2 bis 500 m², höchstens 2 m² davon unbedeckt; Fugen bis 1 m und
// Schlitze unter 1,5 m mittlerer Breite zählen nicht
const LIMIT = { offset: 0.3, angle: 5, inside: 0.5, idle: 40, over: 15, overShare: 0.1, holeMin: 2, holeMax: 500, holeOpen: 2, holeWidth: 1.5 };

// ---------------------------------------------------------------- Geometrie (Meter)
const cumOf = (q) => q.reduce((c, p, i) => (c.push(i ? c[i - 1] + Math.hypot(p[0] - q[i - 1][0], p[1] - q[i - 1][1]) : 0), c), []);
/** nächster Punkt einer Polylinie: Abstand, Richtung */
function nearestOn(line, p) {
  let best = { d: Infinity, dir: [1, 0], t: 0, i: 1 };
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    if (l2 < 1e-9) continue;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    const d = Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
    if (d < best.d) best = { d, dir: [dx / Math.sqrt(l2), dy / Math.sqrt(l2)], t, i };
  }
  return best;
}
const angle = (u, v) => (Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / ((Math.hypot(...u) || 1) * (Math.hypot(...v) || 1))))) * 180) / Math.PI;
/** Richtung am Anfang bzw. Ende einer Polylinie über die ersten/letzten `d` m */
function endDir(pts, atStart, d = 0) {
  const q = atStart ? pts : pts.slice().reverse();
  const c = cumOf(q);
  let i = 1;
  while (i < q.length - 1 && c[i] < d) i++;
  const v = [q[i][0] - q[0][0], q[i][1] - q[0][1]];
  return atStart ? v : [-v[0], -v[1]];
}
function segHit(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
  return t > 0 && t < 1 && u > 0 && u < 1 ? t : null;
}
/** echte Kreuzung zweier Polylinien abseits der ersten/letzten `skip` m */
function crosses(P, Q, skip = 1.5) {
  const cp = cumOf(P), cq = cumOf(Q), LP = cp[cp.length - 1], LQ = cq[cq.length - 1];
  for (let i = 1; i < P.length; i++)
    for (let j = 1; j < Q.length; j++) {
      const t = segHit(P[i - 1], P[i], Q[j - 1], Q[j]);
      if (t === null) continue;
      const sp = cp[i - 1] + t * (cp[i] - cp[i - 1]);
      const q = [P[i - 1][0] + t * (P[i][0] - P[i - 1][0]), P[i - 1][1] + t * (P[i][1] - P[i - 1][1])];
      const sq = cq[j - 1] + nearestOn([Q[j - 1], Q[j]], q).t * (cq[j] - cq[j - 1]);
      if (sp > skip && sp < LP - skip && sq > skip && sq < LQ - skip) return true;
    }
  return false;
}
const insideRing = ([x, y], r) => {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};
const ringArea = (r) => Math.abs(r.reduce((a, p, i) => a + (i ? r[i - 1][0] * p[1] - p[0] * r[i - 1][1] : 0), 0) / 2);

// ---------------------------------------------------------------- Import wie in der App
export function importArea(data, [w, s, e, n]) {
  // fester Zufall: gleiche IDs in jedem Lauf
  let a = 12345;
  Math.random = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const net = N.emptyNet();
  const session = newSession();
  mergeTile(net, osmToRoads(data, [[w, s], [e, s], [e, n], [w, n]], { grid: gridAt((s + n) / 2) }), session);
  tidyTiles(net, session);
  return net;
}

/** alle Prüfungen an einem Netz; gibt { a, b, c, d, e, f } mit Befunden zurück */
export function measure(net, data) {
  const view = N.toRoads(net);
  const built = new RoadRenderer().build(view.roads, view.junctions);
  const sn = buildNetwork(view, built.junctions);
  const sim = new Simulation(sn);
  const L = sn.toLocal;
  const out = { a: [], b: [], c: [], d: [], e: [], f: [], g: [] };
  const name = (c) => `${c.name || 'Straße'}`;

  // (a) Tunnelportale: Knoten, an dem Tunnel und Gelände zusammentreffen
  const tunnelWays = new Set(data.elements.filter((x) => x.type === 'way' && x.tags?.tunnel && x.tags.tunnel !== 'building_passage' && x.tags.highway).map((x) => x.id));
  const nodeOfKey = new Map([...sn.nodes.values()].map((n) => [n.key, n]));
  const levelAtNode = (c, end) => N.levelAtEnd(c, end);
  const junctionAsphalt = built.surfaces.features.filter((f) => f.properties.node && (f.properties.kind ?? '') === 'asphalt' && !(f.properties.lv < 0));
  for (const nd of Object.values(net.nodes)) {
    const arms = N.armsAt(net, nd.id);
    const lv = arms.map(({ c, end }) => levelAtNode(c, end));
    if (!lv.some((x) => x < 0) || !lv.some((x) => x === 0)) continue;
    if (!arms.some(({ c }) => (c.osm ?? []).some((w) => tunnelWays.has(w)))) continue;
    const where = `${arms.map(({ c }) => name(c)).join(' / ')} bei ${nd.pos.map((v) => v.toFixed(5))}`;
    if (arms.length !== 2) out.a.push(`Portal mit ${arms.length} Armen: ${where}`);
    const info = built.junctions?.get(nd.id);
    if (info) out.a.push(`Portal als Kreuzung gebaut: ${where}`);
    // keine Kreuzungsfläche über dem Portal (Fläche reicht bis höchstens 0,3 m davor)
    const P = L(nd.pos);
    const near = (f) => f.geometry.coordinates[0].map(L).some((q, i, r) => i && nearestOn([r[i - 1], q], P).d < 0.3);
    if (junctionAsphalt.some((f) => insideRing(P, f.geometry.coordinates[0].map(L)) && !near(f))) out.a.push(`Kreuzungsfläche über dem Portal: ${where}`);
    // Spuren laufen durch: Übergänge am Knoten ohne Versatz, gleiche Spurzahl
    const sn0 = nodeOfKey.get(nd.id);
    if (!sn0) continue;
    const ins = sn.edges.filter((e) => e.to === sn0.id), outs = sn.edges.filter((e) => e.from === sn0.id);
    for (const ei of ins) {
      const eo = outs.find((e) => e.segId !== ei.segId);
      if (!eo) continue;
      const [ci, co] = [ei.lanes.filter((l) => l.cls === 'car'), eo.lanes.filter((l) => l.cls === 'car')];
      if (ci.length !== co.length) out.a.push(`Portal: ${ci.length} → ${co.length} Fahrstreifen: ${where}`);
      for (const c of sn.conns.filter((x) => x.from === ei.id && x.to === eo.id)) {
        const li = ei.lanes.find((l) => l.index === c.fromLane), lo = eo.lanes.find((l) => l.index === c.toLane);
        if (!li || !lo || li.cls !== 'car') continue;
        // Spur → Fahrweg → Spur ohne Sprung und ohne Knick
        const P = c.pts ?? [li.shape.at(-1), lo.shape[0]];
        const gap = Math.max(Math.hypot(li.shape.at(-1)[0] - P[0][0], li.shape.at(-1)[1] - P[0][1]), Math.hypot(lo.shape[0][0] - P.at(-1)[0], lo.shape[0][1] - P.at(-1)[1]));
        const L = cumOf(P).at(-1);
        const jump = L < 0.5 ? L : 0;
        const kink = L < 0.5 ? 0 : Math.max(angle(endDir(li.shape, false), endDir(P, true)), angle(endDir(lo.shape, true), endDir(P, false)));
        if (Math.max(gap, jump) > LIMIT.offset) out.a.push(`Portal: Spur versetzt um ${Math.max(gap, jump).toFixed(2)} m: ${where}`);
        if (kink > LIMIT.angle) out.a.push(`Portal: Spur knickt um ${kink.toFixed(0)}°: ${where}`);
      }
    }
  }

  // (b) Fahrwege der Simulation: Anfang und Ende in der Spur, ohne Knick
  const laneOf = (edgeId, index) => sn.edges.find((e) => e.id === edgeId)?.lanes.find((l) => l.index === index);
  const edgeById = new Map(sn.edges.map((e) => [e.id, e]));
  const conns = [];
  for (const t of sim.tracks) {
    if (!t.conn) continue;
    const from = sim.laneOfConn.get(t)?.[0];
    const to = t.conn.to;
    if (!from || from.lane.lane.cls !== 'car' || t.pts.length < 2) continue;
    conns.push({ t, from, to });
  }
  const roadName = new Map(view.roads.map((r) => [r.id, r.name || 'Straße']));
  const where = (t) => `${roadName.get(t.conn.from.roadId)} → ${roadName.get(t.conn.to.lane.edge.roadId)}, ${t.conn.node.key}`;
  for (const { t, from, to } of conns) {
    // Übergang ohne Kreuzung (Portal, Verziehung): Spurende und Spuranfang liegen aufeinander
    if (t.conn.node.kind === 'pass' && t.length < 0.5) {
      const gap = Math.hypot(t.pts[0][0] - t.pts.at(-1)[0], t.pts[0][1] - t.pts.at(-1)[1]);
      if (gap > LIMIT.offset) out.b.push(`Übergang versetzt um ${gap.toFixed(2)} m (${t.id}: ${where(t)})`);
      continue;
    }
    if (t.length < 0.5) continue;
    const s = nearestOn(from.pts, t.pts[0]), e = nearestOn(to.pts, t.pts.at(-1));
    const a0 = angle(s.dir, endDir(t.pts, true)), a1 = angle(e.dir, endDir(t.pts, false));
    // Schleife: Richtung dreht sich insgesamt um mehr als eine Kehre
    let turn = 0;
    for (let i = 2; i < t.pts.length; i++) {
      const u = [t.pts[i - 1][0] - t.pts[i - 2][0], t.pts[i - 1][1] - t.pts[i - 2][1]], v = [t.pts[i][0] - t.pts[i - 1][0], t.pts[i][1] - t.pts[i - 1][1]];
      if (Math.hypot(...u) > 1e-3 && Math.hypot(...v) > 1e-3) turn += angle(u, v);
    }
    if (turn > 200) out.b.push(`Fahrweg mit Schleife (${turn.toFixed(0)}°, ${t.id}: ${where(t)})`);
    if (a0 > LIMIT.angle) out.b.push(`Fahrweg knickt am Anfang um ${a0.toFixed(0)}° (${t.id}: ${where(t)})`);
    if (a1 > LIMIT.angle) out.b.push(`Fahrweg knickt am Ende um ${a1.toFixed(0)}° (${t.id}: ${where(t)})`);
  }
  // Fahrweg der Darstellung (Spurnetz) beginnt auf der Zufahrtsspur, endet auf der Zielspur
  for (const c of sn.conns) {
    if (!c.explicit || !c.pts || c.pts.length < 2) continue;
    const li = laneOf(c.from, c.fromLane), lo = laneOf(c.to, c.toLane);
    if (!li || !lo || li.cls !== 'car') continue;
    const d0 = nearestOn(li.shape, c.pts[0]).d, d1 = nearestOn(lo.shape, c.pts.at(-1)).d;
    if (d0 > LIMIT.offset) out.b.push(`Fahrweg beginnt ${d0.toFixed(2)} m neben der Spur (${c.from}:${c.fromLane}→${c.to}:${c.toLane})`);
    if (d1 > LIMIT.offset) out.b.push(`Fahrweg endet ${d1.toFixed(2)} m neben der Spur (${c.from}:${c.fromLane}→${c.to}:${c.toLane})`);
  }

  // (c) keine Fahrwege über Insel, Mittelstreifen, Gehweg (gleiche Ebene); zählt die oberste
  // Fläche (Rang wie in der Karte): von Kreuzungsasphalt verdeckter Gehweg ist keiner
  const WALK = new Set(['sidewalk', 'green', 'median', 'island']);
  const walls = built.surfaces.features
    .map((f) => {
      const r = f.geometry.coordinates[0].map(L);
      let bb = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of r) bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
      return { r, bb, lv: f.properties.lv ?? 0, kind: f.properties.kind ?? f.properties.type, rank: f.properties.rank ?? 0 };
    });
  const topAt = (p, lv) => {
    let top = null;
    for (const x of walls) if (x.lv === lv && p[0] >= x.bb[0] && p[0] <= x.bb[2] && p[1] >= x.bb[1] && p[1] <= x.bb[3] && (!top || x.rank > top.rank) && insideRing(p, x.r)) top = x;
    return top && WALK.has(top.kind) ? top : null;
  };
  for (const { t } of conns) {
    const lv = t.conn.from.level ?? 0;
    const c = cumOf(t.pts), Lc = c[c.length - 1];
    let inside = 0, kind = '';
    for (let s = 1; s < Lc - 1; s += 0.25) {
      let i = 1;
      while (i < c.length - 1 && c[i] < s) i++;
      const u = (s - c[i - 1]) / (c[i] - c[i - 1] || 1);
      const p = [t.pts[i - 1][0] + (t.pts[i][0] - t.pts[i - 1][0]) * u, t.pts[i - 1][1] + (t.pts[i][1] - t.pts[i - 1][1]) * u];
      const w = topAt(p, lv);
      if (w) (inside += 0.25), (kind = w.kind);
    }
    if (inside > LIMIT.inside) out.c.push(`Fahrweg ${inside.toFixed(1)} m über ${kind} (${t.id})`);
  }

  // (d) Fahrwege derselben Zufahrt kreuzen sich nicht
  const byApproach = new Map();
  for (const x of conns) {
    const k = x.t.conn.from.id + '@' + x.t.conn.node.id;
    byApproach.set(k, [...(byApproach.get(k) ?? []), x]);
  }
  for (const list of byApproach.values())
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const [A, B] = [list[i], list[j]];
        // Wege derselben Spur verzweigen nur (gemeinsamer Anfang)
        if (A.from === B.from) continue;
        if (crosses(A.t.pts, B.t.pts)) out.d.push(`Fahrwege kreuzen sich (${A.t.id} / ${B.t.id})`);
      }

  // (e) Kreuzungsfläche ohne Blob: Asphalt, der weiter als 3,5 m von jedem Fahrweg entfernt ist
  const areaOf = new Map(), polys = new Map();
  for (const f of built.surfaces.features) {
    if (!f.properties.node || (f.properties.kind ?? '') !== 'asphalt') continue;
    const r = f.geometry.coordinates[0].map(L);
    areaOf.set(f.properties.node, (areaOf.get(f.properties.node) ?? 0) + ringArea(r));
    polys.set(f.properties.node, [...(polys.get(f.properties.node) ?? []), r]);
  }
  const paths = sim.tracks.filter((t) => (t.lane ? t.lane.lane.cls === 'car' : sim.laneOfConn.get(t)?.[0]?.lane.lane.cls === 'car')).map((t) => t.pts);
  const cell = new Map();
  for (const q of paths)
    for (let i = 1; i < q.length; i++)
      for (let k = 0; k <= 4; k++) {
        const p = [q[i - 1][0] + ((q[i][0] - q[i - 1][0]) * k) / 4, q[i - 1][1] + ((q[i][1] - q[i - 1][1]) * k) / 4];
        const key = `${Math.floor(p[0] / 4)},${Math.floor(p[1] / 4)}`;
        cell.set(key, [...(cell.get(key) ?? []), p]);
      }
  const used = (p) => {
    const [cx, cy] = [Math.floor(p[0] / 4), Math.floor(p[1] / 4)];
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const q of cell.get(`${x},${y}`) ?? []) if (Math.hypot(q[0] - p[0], q[1] - p[1]) < 3.5) return true;
    return false;
  };
  const seen = new Set();
  const perArm = [];
  let unusedSum = 0, overSum = 0;
  for (const [k, info] of built.junctions ?? []) {
    if (seen.has(info.key)) continue;
    seen.add(info.key);
    const area = areaOf.get(info.key) ?? 0;
    perArm.push(area / Math.max(1, info.arms.length));
    let idle = 0;
    for (const r of polys.get(info.key) ?? []) {
      let bb = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of r) bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
      for (let x = bb[0] + 0.5; x < bb[2]; x += 1) for (let y = bb[1] + 0.5; y < bb[3]; y += 1) if (insideRing([x, y], r) && !used([x, y])) idle++;
    }
    unusedSum += idle;
    // Überstand: Asphalt außerhalb der Hülle der Fahrbahnenden mit Eckbögen (Bordstein bis zum Scheitel)
    if (!info.hull) continue;
    const hull = info.hull.map(L);
    const hullArea = ringArea(hull);
    let over = 0;
    for (const r of polys.get(info.key) ?? []) {
      let bb = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of r) bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
      for (let x = bb[0] + 0.5; x < bb[2]; x += 1) for (let y = bb[1] + 0.5; y < bb[3]; y += 1) if (insideRing([x, y], r) && !insideRing([x, y], hull)) over++;
    }
    overSum += over;
    if (over > Math.max(LIMIT.over, hullArea * LIMIT.overShare)) out.e.push(`Kreuzungsfläche ragt ${over} m² über die Hülle der Armenden (Hülle ${Math.round(hullArea)} m², Fläche ${Math.round(area)} m², ${info.arms.length} Arme, ${info.center.map((v) => v.toFixed(5))})`);
  }
  // (f) Ebenen: Verbindungsstücke eines Bereichs ohne Ebenenwechsel, keine Kreuzung zwischen Tunnel und Brücke
  const segOf = new Map(networkGraph(view.roads).segments.map((g) => [g.id, g]));
  const levelsAt = (id) => new Set(N.armsAt(net, id).map(({ c, end }) => levelAtNode(c, end)));
  for (const info of new Map([...(built.junctions ?? new Map()).values()].map((i) => [i.key, i])).values()) {
    const at = info.center.map((v) => v.toFixed(5));
    if (info.inner.some((id) => [segOf.get(id)?.start, segOf.get(id)?.end].some((k) => k?.startsWith('st:')))) out.f.push(`Kreuzungsbereich über einen Ebenenwechsel (${at})`);
    const all = new Set(info.nodes.flatMap((m) => [...levelsAt(m)]));
    if ([...all].some((l) => l < 0) && [...all].some((l) => l > 0)) out.f.push(`Kreuzung verbindet Tunnel und Brücke (${at})`);
  }
  // (g) Lücken: Raster 0,5 m ohne die Restflächen-Füllung; umschlossen = berührt den Rand nicht
  {
    const rings = (pick) => built.surfaces.features.filter((f) => !f.properties.pass && pick(f)).map((f) => f.geometry.coordinates[0].map(L));
    const base = rings((f) => !f.properties.gap), fill = rings((f) => f.properties.gap);
    let bb = [Infinity, Infinity, -Infinity, -Infinity];
    for (const r of base) for (const [x, y] of r) bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
    const g = 0.5, x0 = bb[0] - 2, y0 = bb[1] - 2, W = Math.ceil((bb[2] - x0 + 2) / g), H = Math.ceil((bb[3] - y0 + 2) / g);
    const raster = (list) => {
      const m = new Uint8Array(W * H);
      for (const r of list) {
        let ya = Infinity, yb = -Infinity;
        for (const p of r) (ya = Math.min(ya, p[1])), (yb = Math.max(yb, p[1]));
        for (let j = Math.max(0, Math.floor((ya - y0) / g)); j <= Math.min(H - 1, Math.ceil((yb - y0) / g)); j++) {
          const yc = y0 + (j + 0.5) * g, xs = [];
          for (let i = 0, k = r.length - 1; i < r.length; k = i++) if (r[i][1] > yc !== r[k][1] > yc) xs.push(r[i][0] + ((yc - r[i][1]) * (r[k][0] - r[i][0])) / (r[k][1] - r[i][1]));
          xs.sort((p, q) => p - q);
          for (let k = 0; k + 1 < xs.length; k += 2) for (let i = Math.max(0, Math.round((xs[k] - x0) / g)); i < Math.min(W, Math.round((xs[k + 1] - x0) / g)); i++) m[j * W + i] = 1;
        }
      }
      return m;
    };
    const raw = raster(base), filled = raster(fill);
    // Fugen bis 1 m schließen
    const cov = raw.slice();
    for (let c = 0; c < W * H; c++) if (raw[c]) for (const d of [c % W ? c - 1 : -1, (c + 1) % W ? c + 1 : -1, c - W, c + W]) if (d >= 0 && d < W * H) cov[d] = 1;
    const lab = new Int32Array(W * H);
    for (let s = 0, n = 0; s < W * H; s++) {
      if (cov[s] || lab[s]) continue;
      const cells = [], st = [s];
      let edge = false;
      lab[s] = ++n;
      while (st.length) {
        const c = st.pop(), i = c % W, j = (c - i) / W;
        cells.push(c);
        if (i === 0 || j === 0 || i === W - 1 || j === H - 1) edge = true;
        for (const d of [i > 0 ? c - 1 : -1, i < W - 1 ? c + 1 : -1, j > 0 ? c - W : -1, j < H - 1 ? c + W : -1]) if (d >= 0 && !cov[d] && !lab[d]) (lab[d] = n), st.push(d);
      }
      // Fläche samt der beim Schließen weggenommenen Randzellen
      const own = new Set(cells);
      for (const c of cells) for (const d of [c - 1, c + 1, c - W, c + W]) if (d >= 0 && d < W * H && !raw[d]) own.add(d);
      const area = own.size * g * g;
      if (edge || area < LIMIT.holeMin || area > LIMIT.holeMax) continue;
      // Schlitz (mittlere Breite unter 1,5 m, Treppenrand gekürzt): keine Lücke
      let rim = 0;
      for (const c of own) for (const d of [c % W ? c - 1 : -1, (c + 1) % W ? c + 1 : -1, c - W, c + W]) if (!own.has(d)) rim++;
      if ((2 * area) / ((rim * g) / 1.15) < LIMIT.holeWidth) continue;
      const open = [...own].filter((c) => !filled[c]).length * g * g;
      const at = [...own].reduce((a, c) => [a[0] + (c % W), a[1] + Math.floor(c / W)], [0, 0]).map((v, k) => (k ? y0 : x0) + (v / own.size + 0.5) * g);
      if (open > LIMIT.holeOpen) out.g.push(`Lücke ${area.toFixed(0)} m², davon ${open.toFixed(0)} m² ohne Fläche (${sn.toLngLat(at).map((v) => v.toFixed(5))})`);
    }
  }
  perArm.sort((a, b) => a - b);
  return { out, stats: { corridors: Object.keys(net.corridors).length, junctions: seen.size, conns: conns.length, areaMedian: perArm[Math.floor(perArm.length / 2)] ?? 0, areaMax: perArm.at(-1) ?? 0, idle: unusedSum, over: overSum } };
}

/** zwei Kreuzungen 20 m auseinander, das Stück dazwischen mit Brücke: nie ein Bereich */
function rampPair() {
  const M = 111320, K = M * Math.cos((48.78 * Math.PI) / 180);
  const at = (x, y) => ({ pos: [9.17 + x / K, 48.78 + y / M] });
  const net = N.emptyNet();
  const p = () => presetProfile(7);
  const h1 = N.addCorridor(net, at(-100, 0), [], at(0, 0), p(), 'H');
  const j1 = net.corridors[h1].b;
  const h2 = N.addCorridor(net, { node: j1 }, [], at(20, 0), p(), 'H');
  const j2 = net.corridors[h2].b;
  N.addCorridor(net, { node: j2 }, [], at(120, 0), p(), 'H');
  for (const [x, j] of [[0, j1], [20, j2]]) {
    N.addCorridor(net, at(x, -80), [], { node: j }, p(), 'V');
    N.addCorridor(net, { node: j }, [], at(x, 80), p(), 'V');
  }
  N.setStructure(net, h2, 0.3, 0.7, { kind: 'bridge', layer: 1 });
  return net;
}

// ---------------------------------------------------------------- Lauf
if (/geometry-test\.mjs$/.test(process.argv[1] ?? '')) {
  let failed = 0;
  const total = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0 };
  for (const [key, area] of Object.entries(AREAS)) {
    if (picks.length && !picks.includes(key)) continue;
    const data = area.data();
    const net = importArea(data, area.box);
    const { out, stats } = measure(net, data);
    const n = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.length]));
    for (const k in n) total[k] += n[k];
    const bad = Object.values(n).some((v) => v);
    if (bad) failed++;
    console.log(`${bad ? 'FEHLER' : 'ok    '} ${key}: ${stats.corridors} Straßenzüge, ${stats.junctions} Kreuzungen, ${stats.conns} Fahrwege, Fläche/Arm ${stats.areaMedian.toFixed(0)}…${stats.areaMax.toFixed(0)} m², ungenutzt ${stats.idle} m², Überstand ${stats.over} m² · a${n.a} b${n.b} c${n.c} d${n.d} e${n.e} f${n.f} g${n.g}`);
    for (const [k, v] of Object.entries(out)) for (const x of v.slice(0, list ? 400 : 3)) console.log(`   (${k}) ${x}`);
  }
  // erfundener Fall: Rampe zwischen zwei nahen Kreuzungen
  if (!picks.length || picks.includes('rampe')) {
    const net = rampPair();
    const { out } = measure(net, { elements: [] });
    const view = N.toRoads(net);
    const built = new RoadRenderer().build(view.roads, view.junctions);
    const areas = new Set([...built.junctions.values()].map((i) => i.key)).size;
    const bad = out.f.length || areas !== 2;
    if (bad) failed++;
    total.f += out.f.length;
    console.log(`${bad ? 'FEHLER' : 'ok    '} rampe: zwei Kreuzungen mit Brücke dazwischen bleiben getrennt (${areas} Bereiche) · f${out.f.length}`);
  }
  // Fahrverhalten am Knoten (Vaihingen): keine Vollbremsung (Sprung auf 0) wegen fehlendem Platz,
  // beim Einfädeln höchstens 3 (nur noch, wenn die Einmündung im letzten Moment besetzt wird; vorher 4),
  // keine schnellen Pflichtwechsel kurz vor der Haltlinie; Vorrang nur gezählt (offen)
  if (!picks.length || picks.includes('fahren')) {
    const net = importArea(siteData('vaihingen'), SITES.vaihingen.box);
    const view = N.toRoads(net);
    const built = new RoadRenderer().build(view.roads, view.junctions);
    const sim = new Simulation(buildNetwork(view, built.junctions));
    sim.flow = 500;
    const prev = new Map(), lc = new Map();
    const hard = { room: 0, merge: 0, busy: 0 };
    let fast = 0;
    for (let i = 0; i < 6000; i++) {
      sim.step(0.1);
      for (const v of sim.vehicles) {
        const p = prev.get(v.id);
        if (p !== undefined && p > 3 && v.v === 0 && v.why in hard) hard[v.why]++;
        prev.set(v.id, v.v);
        const now = !!v.lcFrom;
        if (now && !lc.get(v.id) && v.track.lane && v.v > 9 && (v.exit ? v.exit.stop : v.track.length) - v.s < 25) fast++;
        lc.set(v.id, now);
      }
    }
    const bad = hard.room > 0 || hard.merge > 3 || fast > 5;
    if (bad) failed++;
    console.log(`${bad ? 'FEHLER' : 'ok    '} fahren: Vaihingen 10 min — Vollbremsungen wegen Platz ${hard.room}, Einfädeln ${hard.merge} (höchstens 3), Vorrang ${hard.busy} (nur gezählt), schnelle Spurwechsel vor der Haltlinie ${fast} (höchstens 5)`);
  }
  // Abbiegestreifen ohne turn:lanes (Stuttgart-Mitte): linker Streifen nur links, wenn geradeaus schmaler
  if (!picks.length || picks.includes('abbieger')) {
    const net = importArea(AREAS.stuttgart.data(), AREAS.stuttgart.box);
    const view = N.toRoads(net);
    const built = new RoadRenderer().build(view.roads, view.junctions);
    // Streifen mit Pfeilen aus turn:lanes
    const tagged = new Set(view.roads.flatMap((r) => [r.profile, ...(r.sections ?? []).map((x) => x.profile)]).flat().filter((x) => x?.turn).map((x) => x.id));
    let only = 0;
    for (const info of new Map([...built.junctions.values()].map((i) => [i.key, i])).values()) {
      const by = new Map();
      for (const l of info.links) if (!l.bike) by.set(l.from, [...(by.get(l.from) ?? []), l.move]);
      const arms = new Map();
      for (const l of info.lanes) if (l.kind === 'in' && !l.bike) arms.set(l.armId, [...(arms.get(l.armId) ?? []), l.id]);
      for (const ids of arms.values()) {
        if (ids.some((id) => tagged.has(id))) continue;
        const mv = ids.map((id) => by.get(id) ?? []);
        if (mv.some((m) => m.length && m.every((x) => x === 'left')) && mv.some((m) => m.includes('straight'))) only++;
      }
    }
    // ohne die Regel 1 (nur ein Ziel nach links), mit ihr mindestens 2
    const bad = only < 2;
    if (bad) failed++;
    console.log(`${bad ? 'FEHLER' : 'ok    '} abbieger: Stuttgart-Mitte ${only} Zufahrten ohne turn:lanes mit eigenem Linksabbieger (mindestens 2)`);
  }
  // Kreuzungsanlagen: innen (freie Arme) keine Haltlinie, kein Schild, Fahrwege ohne Haltlinie und Vorfahrt
  if (!picks.length || picks.includes('anlagen')) {
    const found = [], bad = [];
    for (const [key, area] of Object.entries(AREAS)) {
      const net = importArea(area.data(), area.box);
      const view = N.toRoads(net);
      const built = new RoadRenderer().build(view.roads, view.junctions);
      const sn = buildNetwork(view, built.junctions);
      const kx = 111320 * Math.cos((area.box[1] * Math.PI) / 180);
      const m = (p, q) => Math.hypot((p[0] - q[0]) * kx, (p[1] - q[1]) * 111320);
      const centre = (f) => {
        const r = f.geometry.coordinates[0];
        return [r.reduce((a, q) => a + q[0], 0) / r.length, r.reduce((a, q) => a + q[1], 0) / r.length];
      };
      const infos = new Map([...built.junctions.values()].map((i) => [i.key, i]));
      for (const a of new Map([...infos.values()].filter((i) => i.anlage).map((i) => [i.anlage.key, i.anlage])).values()) {
        found.push(`${key}:${a.parts.length}`);
        for (const part of a.parts) {
          const info = infos.get(part);
          const free = new Set(info.arms.filter((x) => x.free).map((x) => x.armId));
          const ends = info.lanes.filter((l) => l.kind === 'in' && !l.bike && free.has(l.armId)).map((l) => l.pos);
          const lines = built.markings.features.filter((f) => f.properties.node === part && f.properties.kind === 'stopline').map(centre);
          if (lines.some((c) => ends.some((p) => m(c, p) < 2.5))) bad.push(`${key}: Haltlinie an einem freien Arm (${part})`);
          const sids = new Set(built.decor.features.filter((f) => f.properties.node === part && f.properties.kind === 'sign').map((f) => f.properties.sid));
          const held = info.arms.filter((x) => !x.free && info.lanes.some((l) => l.kind === 'in' && !l.bike && l.armId === x.armId)).length;
          if (sids.size > held) bad.push(`${key}: ${sids.size} Schilder an ${held} haltenden Zufahrten (${part})`);
        }
      }
      for (const c of sn.conns) if (c.free && (c.stop || c.role || !c.unsignalled)) bad.push(`${key}: freier Fahrweg mit Haltlinie/Vorfahrt ${c.from}>${c.to}`);
    }
    const fail = !found.some((x) => x.startsWith('heslach:')) || bad.length > 0;
    if (fail) failed++;
    console.log(`${fail ? 'FEHLER' : 'ok    '} anlagen: ${found.join(' ') || 'keine'} · innen ${bad.length} Haltlinien/Schilder/Vorfahrt`);
    for (const x of bad.slice(0, 5)) console.log(`   ${x}`);
  }
  console.log(`Summe: a${total.a} b${total.b} c${total.c} d${total.d} e${total.e} f${total.f} g${total.g}`);
  process.exitCode = failed ? 1 : 0;
}
