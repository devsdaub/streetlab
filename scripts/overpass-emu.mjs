// Overpass nachbilden (für Tests ohne Netz): Wege, die das Rechteck berühren, vollständig samt
// Knoten; getaggte Knoten (Bäume, Ampeln, Querungen, Mini-Kreisel, Vorfahrt/Stopp) im Rechteck.
const HW = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|pedestrian)(_link)?$/;

export function indexData(data) {
  const nodes = new Map();
  for (const e of data.elements) if (e.type === 'node' && (e.tags || !nodes.has(e.id))) nodes.set(e.id, e);
  const ways = data.elements.filter((e) => e.type === 'way' && (HW.test(e.tags?.highway ?? '') || e.tags?.natural === 'tree_row' || e.tags?.['area:highway'] === 'traffic_island'));
  const tagged = [...nodes.values()].filter((n) => n.tags?.natural === 'tree' || n.tags?.traffic_calming === 'island' || /^(traffic_signals|mini_roundabout|crossing|give_way|stop)$/.test(n.tags?.highway ?? ''));
  return { nodes, ways, tagged };
}

const segHitsBox = (a, b, [w, s, e, n]) => {
  if (Math.max(a.lon, b.lon) < w || Math.min(a.lon, b.lon) > e || Math.max(a.lat, b.lat) < s || Math.min(a.lat, b.lat) > n) return false;
  const inB = (p) => p.lon >= w && p.lon <= e && p.lat >= s && p.lat <= n;
  if (inB(a) || inB(b)) return true;
  const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const P = [a.lon, a.lat], Q = [b.lon, b.lat];
  const c = [[w, s], [e, s], [e, n], [w, n]];
  for (let k = 0; k < 4; k++) {
    const [C, D] = [c[k], c[(k + 1) % 4]];
    if (o(P, Q, C) !== o(P, Q, D) && o(C, D, P) !== o(C, D, Q)) return true;
  }
  return false;
};

/** Antwort wie von Overpass für das Rechteck [west, süd, ost, nord] */
export function overpass(idx, box) {
  const ways = idx.ways.filter((w) => w.nodes.some((id, i) => i > 0 && idx.nodes.has(id) && idx.nodes.has(w.nodes[i - 1]) && segHitsBox(idx.nodes.get(w.nodes[i - 1]), idx.nodes.get(id), box)));
  const ids = new Set(ways.flatMap((w) => w.nodes));
  const [w, s, e, n] = box;
  const tagged = idx.tagged.filter((x) => x.lon >= w && x.lon <= e && x.lat >= s && x.lat <= n);
  return { elements: [...ways, ...tagged, ...[...ids].filter((id) => idx.nodes.has(id)).map((id) => ({ type: 'node', id, lat: idx.nodes.get(id).lat, lon: idx.nodes.get(id).lon }))] };
}

/** Rechteck aus einer Overpass-Abfrage (Formular-Text „data=…“) */
export function boxOfQuery(body) {
  const q = decodeURIComponent(String(body).replace(/^data=/, '').replace(/\+/g, ' '));
  const m = /\((-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\)/.exec(q);
  if (!m) return null;
  const [s, w, n, e] = m.slice(1).map(Number);
  return [w, s, e, n];
}
