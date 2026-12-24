// B14 am Schattenring bis zum Gäubahntunnel (Stuttgart-Süd): Fixtures und Prüfungen, genutzt von
// osm-test.mjs (ohne Browser) und e2e/osm-b14.test.mjs (über die Oberfläche). Reine Hilfen ohne Bündel.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const B14_FILES = ['osm-b14-schattenring.json', 'osm-b14-rampe.json', 'osm-b14-portal.json'];
/** untersuchter Bereich (west, süd, ost, nord) */
export const B14_BOX = [9.1142, 48.7556, 9.1288, 48.7602];
/** Röhren des Gäubahntunnels (B 14) */
export const TUNNEL_WAYS = [5082806, 23492889];

/** alle Ausschnitte als ein Datenbestand, ohne Dubletten */
export function b14Data() {
  const byKey = new Map();
  for (const f of B14_FILES)
    for (const e of JSON.parse(readFileSync(join(DIR, f), 'utf8')).elements) {
      const k = `${e.type}${e.id}`;
      if (!byKey.has(k) || e.tags) byKey.set(k, e);
    }
  return { elements: [...byKey.values()] };
}

const M = 111320;
const kxOf = (lat) => Math.cos((lat * Math.PI) / 180);
const pointsOf = (net, c) => [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos];
function distToLine(p, q) {
  let b = Infinity;
  for (let i = 1; i < q.length; i++) {
    const [a, c] = [q[i - 1], q[i]];
    const dx = c[0] - a[0], dy = c[1] - a[1], l2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    b = Math.min(b, Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]));
  }
  return b;
}

/** Wege, auf denen laut OSM kein Gehweg ist: Schnellstraßen, Rampen, Kraftfahrstraßen ohne sidewalk-Angabe */
export function noWalkWays(data) {
  const out = new Set();
  for (const w of data.elements) {
    const t = w.type === 'way' ? w.tags ?? {} : null;
    if (!t?.highway) continue;
    const told = Object.entries(t).some(([k, v]) => /^sidewalk(:(left|right|both))?$/.test(k) && v !== 'no' && v !== 'none');
    if (told) continue;
    if (/^(motorway|trunk)/.test(t.highway) || t.highway.endsWith('_link') || t.motorroad === 'yes') out.add(w.id);
  }
  return out;
}

/** Straßenzüge mit Gehweg, die nur aus solchen Wegen bestehen */
export function sidewalksWhereNone(net, none) {
  return Object.values(net.corridors)
    .filter((c) => (c.osm ?? []).length && c.osm.every((w) => none.has(w)) && c.cross.some((e) => e.profile.some((s) => s.type === 'sidewalk')))
    .map((c) => `${c.name} (${c.osm.join('+')})`);
}

/** offene Enden näher als `tol` m an einem anderen Straßenzug, mindestens `margin` m im Bereich */
export function looseEnds(net, [w, s, e, n], { tol = 15, margin = 40 } = {}) {
  const kx = kxOf((s + n) / 2);
  const loc = (p) => [p[0] * M * kx, p[1] * M];
  const deg = new Map();
  for (const c of Object.values(net.corridors)) for (const k of [c.a, c.b]) deg.set(k, (deg.get(k) ?? 0) + 1);
  const lines = Object.values(net.corridors).map((c) => ({ c, q: pointsOf(net, c).map(loc) }));
  const [x0, y0, x1, y1] = [w * M * kx + margin, s * M + margin, e * M * kx - margin, n * M - margin];
  const out = [];
  for (const nd of Object.values(net.nodes)) {
    if (deg.get(nd.id) !== 1) continue;
    const p = loc(nd.pos);
    if (p[0] < x0 || p[0] > x1 || p[1] < y0 || p[1] > y1) continue;
    const near = lines.filter((L) => L.c.a !== nd.id && L.c.b !== nd.id && distToLine(p, L.q) < tol);
    if (near.length) out.push(`${lines.find((L) => L.c.a === nd.id || L.c.b === nd.id)?.c.name} bei ${nd.pos.map((v) => v.toFixed(6))} → ${near.map((L) => L.c.name).join(', ')}`);
  }
  return out;
}

/** Tunnelportale: je Röhre ein eigener Straßenzug, an jedem Portal genau eine Fortsetzung */
export function portalFaults(net, box, tunnels = TUNNEL_WAYS) {
  const [w, s, e, n] = box;
  const inBox = (p) => p[0] > w && p[0] < e && p[1] > s && p[1] < n;
  const deg = new Map();
  for (const c of Object.values(net.corridors)) for (const k of [c.a, c.b]) deg.set(k, (deg.get(k) ?? 0) + 1);
  const out = [];
  const tube = Object.values(net.corridors).filter((c) => (c.osm ?? []).some((x) => tunnels.includes(x)));
  if (tube.some((c) => tunnels.every((x) => c.osm.includes(x)))) out.push('Röhren zu einem Straßenzug zusammengelegt');
  for (const c of tube) {
    if (c.cross.some((x) => x.profile.some((st) => st.type === 'median'))) out.push(`Röhre ${c.osm.join('+')} mit Mittelstreifen`);
    for (const k of [c.a, c.b]) if (inBox(net.nodes[k].pos) && deg.get(k) !== 2) out.push(`Portal ${c.osm.join('+')}: ${deg.get(k)} Straßenzüge am Knoten`);
  }
  return out;
}

/** Topologie im Innenbereich: Straßenzüge je Weg (nur Wege mit Knoten darin), Querschnitt, Bauwerk */
export function topology(net, data, [w, s, e, n]) {
  const nodes = new Map(data.elements.filter((x) => x.type === 'node').map((x) => [x.id, x]));
  const inside = new Set(
    data.elements
      .filter((x) => x.type === 'way' && x.nodes.some((id) => nodes.has(id) && nodes.get(id).lon > w && nodes.get(id).lon < e && nodes.get(id).lat > s && nodes.get(id).lat < n))
      .map((x) => x.id),
  );
  const sig = (prof) => {
    const f = prof.map((x) => x.type[0] + (x.type === 'drive' ? x.dir : '')).join('');
    const b = prof.slice().reverse().map((x) => x.type[0] + (x.type === 'drive' ? -x.dir : '')).join('');
    return f < b ? f : b;
  };
  const inBox = (p) => p[0] > w && p[0] < e && p[1] > s && p[1] < n;
  /** Punkt bei Anteil f der Länge */
  const along = (pts, f) => {
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const L = f * cum[cum.length - 1];
    let i = 1;
    while (i < pts.length - 1 && cum[i] < L) i++;
    const t = (L - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
  };
  const out = [];
  for (const c of Object.values(net.corridors)) {
    const ways = (c.osm ?? []).filter((x) => inside.has(x)).sort((a, b) => a - b);
    if (!ways.length) continue;
    // Bauwerke nur, soweit sie im Innenbereich liegen
    const pts = pointsOf(net, c);
    const kinds = [...new Set((c.structures ?? []).filter((x) => [0, 0.25, 0.5, 0.75, 1].some((k) => inBox(along(pts, x.from + (x.to - x.from) * k)))).map((x) => x.kind))].sort().join(',');
    out.push(`${ways.join('+')}|${[...new Set(c.cross.map((x) => sig(x.profile)))].sort().join('/')}|${kinds}`);
  }
  return out.sort();
}

/** Unterschied zweier Topologien */
export function topologyDiff(a, b) {
  const A = new Set(a), B = new Set(b);
  return [...a.filter((x) => !B.has(x)).map((x) => `- ${x}`), ...b.filter((x) => !A.has(x)).map((x) => `+ ${x}`)];
}

// ---------------------------------------------------------------- erfundene Fälle

const O = [9.0, 48.0];
const ll = (x, y) => ({ lon: O[0] + x / (M * kxOf(O[1])), lat: O[1] + y / M });

/**
 * Richtungsfahrbahnen im Abstand `sep` zwischen zwei Querstraßen; an der südlichen hängt bei x=100
 * ein Anschluss (`attach`: highway). `tunnel`: die Fahrbahnen sind ab x=60 eine Tunnelröhre mit
 * eigenem Namen, davor unbenannt (wie am Gäubahntunnel).
 */
export function synthDual({ sep, attach = null, tunnel = false }) {
  const els = [];
  let nid = 1, wid = 1;
  const node = (x, y) => {
    const id = nid++;
    els.push({ type: 'node', id, ...ll(x, y) });
    return id;
  };
  const way = (nodes, tags) => els.push({ type: 'way', id: wid++, nodes, tags });
  const main = { highway: 'secondary', lanes: '2', oneway: 'yes', name: 'Hauptstraße' };
  const xs = [0, 60, 100, 150, 200];
  const south = xs.map((x) => node(x, 0)), north = xs.map((x) => node(x, sep));
  if (tunnel) {
    const open = { highway: 'trunk', lanes: '2', oneway: 'yes', motorroad: 'yes' };
    const tube = { ...open, name: 'Testtunnel', tunnel: 'yes', layer: '-1' };
    way(south.slice(0, 2), open);
    way(south.slice(1), tube);
    way(north.slice(1).reverse(), tube);
    way(north.slice(0, 2).reverse(), open);
    // Zufahrt von Westen, Querstraße im Osten
    const ws = node(-100, 0), wn = node(-100, sep);
    way([ws, south[0]], open);
    way([north[0], wn], open);
  } else {
    way(south, main);
    way(north.slice().reverse(), main);
    way([node(0, -40), south[0], north[0], node(0, sep + 40)], { highway: 'residential', name: 'Querweg West' });
  }
  way([node(200, -40), south[4], north[4], node(200, sep + 40)], { highway: 'residential', name: 'Querweg Ost' });
  if (attach) way([south[2], node(130, -30)], { highway: attach, ...(attach.endsWith('_link') ? { oneway: 'yes' } : {}), name: 'Anschluss' });
  const bbox = [ll(-150, -80).lon, ll(-150, -80).lat, ll(250, sep + 80).lon, ll(250, sep + 80).lat];
  return { data: { elements: els }, bbox, attachAt: [ll(100, 0).lon, ll(100, 0).lat] };
}

/** Ergebnis eines erfundenen Falls: zusammengelegt? Anschluss verbunden? */
export function synthResult(net, attachName = 'Anschluss') {
  const cs = Object.values(net.corridors);
  const merged = cs.some((c) => c.cross.some((x) => x.profile.some((s) => s.type === 'median')));
  const deg = new Map();
  for (const c of cs) for (const k of [c.a, c.b]) deg.set(k, (deg.get(k) ?? 0) + 1);
  const att = cs.find((c) => c.name === attachName);
  const connected = !att || [att.a, att.b].some((k) => deg.get(k) >= 2);
  return { merged, connected };
}
