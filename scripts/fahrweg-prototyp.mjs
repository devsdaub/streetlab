// Prototyp B2 (docs/KREUZUNGSKONZEPT.md, Abschnitt 6): B 14 / Burgstallstraße (Heslach), Fläche aus
// Fahrwegen. Bild aus drei Teilen: heute | Prototyp | Prototyp mit Fahrwegen und Konfliktpunkten.
// Ohne Browser, ohne Luftbild. Aufruf: node scripts/fahrweg-prototyp.mjs <ausgabe.png>
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import zlib from 'node:zlib';
mkdirSync('scripts/.build-fahrweg', { recursive: true });
execSync(
  'npx --yes esbuild src/osm.ts src/osmtiles.ts src/render.ts src/network.ts src/fahrweg.ts src/geometry.ts src/glyphs.ts src/core/net.ts --bundle --splitting --format=esm --platform=node --outdir=scripts/.build-fahrweg --log-level=error',
  { stdio: 'inherit' },
);
const { osmToRoads, gridAt } = await import('./.build-fahrweg/osm.js');
const { mergeTile, tidyTiles, newSession } = await import('./.build-fahrweg/osmtiles.js');
const N = await import('./.build-fahrweg/core/net.js');
const { RoadRenderer } = await import('./.build-fahrweg/render.js');
const { turnArrow, fitToLane } = await import('./.build-fahrweg/glyphs.js');
const { buildNetwork } = await import('./.build-fahrweg/network.js');
const F = await import('./.build-fahrweg/fahrweg.js');
const G = await import('./.build-fahrweg/geometry.js');

const OUT = process.argv[2] ?? 'fahrweg-prototyp.png';

// ---- Import wie in der App, fester Zufall ----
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
const view = N.toRoads(net);
const built = new RoadRenderer().build(view.roads, view.junctions);
const sn0 = buildNetwork(view, new Map());
const L = sn0.toLocal;

// ---- Kreuzung von heute (Anlage) als Ausschnitt ----
const osmNode = new Map(data.elements.filter((x) => x.type === 'node').map((x) => [x.id, x]));
const wayById = new Map(data.elements.filter((x) => x.type === 'way').map((x) => [x.id, x]));
const osmAt = (id) => L([osmNode.get(id).lon, osmNode.get(id).lat]);
const CORE_WAYS = [155593651, 155593652, 184211498, 184211500, 184211503, 9253518, 595168540, 288218999, 288218998, 52874109, 52874108, 595168539, 387749996];
const endIds = new Set(CORE_WAYS.flatMap((id) => [wayById.get(id).nodes[0], wayById.get(id).nodes.at(-1)]));
const core = Object.values(net.nodes).filter((x) => x.osm && endIds.has(x.osm) && N.armsAt(net, x.id).length >= 3).map((x) => x.id);
const unitOf = (id) => built.junctions.get(id)?.anlage?.key ?? built.junctions.get(id)?.key ?? id;
const unit = unitOf(core[0]);
const infos = [...new Set(built.junctions.values())].filter((i) => (i.anlage?.key ?? i.key) === unit);
const kNet = new Set(infos.flatMap((i) => i.nodes));
const jKeys = new Set(infos.map((i) => i.key));
// Knoten mit zwei Straßenzügen zwischen Kreuzungsknoten gehören dazu
const deg2 = (id) => N.armsAt(net, id).length === 2;
const ends = (id, from) => {
  // vom Knoten id über den Straßenzug from bis zum nächsten Knoten, der kein Durchgang ist
  let cur = id, via = from;
  for (let k = 0; k < 20; k++) {
    const c = net.corridors[via];
    const nx = c.a === cur ? c.b : c.a;
    if (!deg2(nx)) return nx;
    const next = N.armsAt(net, nx).find((a) => a.c.id !== via);
    cur = nx;
    via = next.c.id;
  }
  return null;
};
for (const x of Object.values(net.nodes))
  if (deg2(x.id) && N.armsAt(net, x.id).every((a) => kNet.has(ends(x.id, a.c.id)))) kNet.add(x.id);
const innerRoads = new Set(Object.values(net.corridors).filter((c) => kNet.has(c.a) && kNet.has(c.b)).map((c) => c.id));

// Spurnetz ohne Bereiche: jede innere Kante einzeln
const inside = new Set([...sn0.nodes.values()].filter((x) => kNet.has(x.key)).map((x) => x.id));
for (const x of sn0.nodes.values()) {
  if (x.kind !== 'pass' || inside.has(x.id)) continue;
  const adj = sn0.edges.filter((ed) => ed.from === x.id || ed.to === x.id).map((ed) => (ed.from === x.id ? ed.to : ed.from));
  if (adj.length && adj.every((id) => inside.has(id))) inside.add(x.id);
}
const stripById = new Map();
for (const r of view.roads) for (const p of [r.profile, ...(r.sections ?? []).map((x) => x.profile)]) for (const st of p) stripById.set(st.id, st);
const { fahrwege, approaches, exits } = F.fahrwegeDurch(sn0, inside, (id) => stripById.get(id), 45);

// Himmelsrichtung eines Arms
const car = (ed) => ed.lanes.filter((l) => l.cls === 'car');
const side = (from, to) => {
  const a = (Math.atan2(to[1] - from[1], to[0] - from[0]) * 180) / Math.PI;
  return a > 45 && a < 135 ? 'N' : a >= 135 || a < -135 ? 'W' : a > -45 && a <= 45 ? 'O' : 'S';
};
const edgeById = new Map(sn0.edges.map((x) => [x.id, x]));
const apSide = new Map(approaches.map((x) => [x.id, side(car(x)[0].shape.at(-1), car(x)[0].shape[0])]));
const exSide = new Map(exits.map((x) => [x.id, side(car(x)[0].shape[0], car(x)[0].shape.at(-1))]));
const byMove = new Map();
for (const f of fahrwege) {
  const k = `${apSide.get(f.from)}→${exSide.get(f.to)}`;
  (byMove.get(k) ?? byMove.set(k, []).get(k)).push(f.fromLane);
}
console.log('Fahrwege je Fahrbeziehung (Zufahrtsspuren von rechts):');
for (const [k, l] of [...byMove].sort()) console.log(`  ${k}: Spur ${l.sort().join(', ')}`);

// ---- Prüfung: Fahrwege derselben Zufahrt kreuzen sich nicht, keine Knicke ----
const segHit = (P, Q) => {
  for (let i = 1; i < P.length; i++)
    for (let j = 1; j < Q.length; j++) {
      const [a, b, c, d] = [P[i - 1], P[i], Q[j - 1], Q[j]];
      const den = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
      if (Math.abs(den) < 1e-12) continue;
      const u = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / den;
      const v = ((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / den;
      if (u > 0 && u < 1 && v > 0 && v < 1) return [a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])];
    }
  return null;
};
const name = (f) => `${apSide.get(f.from)}${f.fromLane}→${exSide.get(f.to)}`;
const sameCross = [];
for (let i = 0; i < fahrwege.length; i++)
  for (let j = i + 1; j < fahrwege.length; j++) {
    const [fa, fb] = [fahrwege[i], fahrwege[j]];
    if (fa.from !== fb.from || fa.fromLane === fb.fromLane) continue;
    if (segHit(fa.pts, fb.pts)) sameCross.push(`${name(fa)} × ${name(fb)}`);
  }
/** größte Richtungsänderung über 4 m (Grad) */
const kinkOf = (pts) => {
  const len = pts.reduce((acc, q, i) => (i ? acc + Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1]) : 0), 0);
  const ps = [];
  for (let at = 0; at <= len; at += 1) ps.push(G.pointAt(pts, at).p);
  let worst = 0;
  for (let i = 2; i + 2 < ps.length; i++) {
    const a = Math.atan2(ps[i][1] - ps[i - 2][1], ps[i][0] - ps[i - 2][0]), b = Math.atan2(ps[i + 2][1] - ps[i][1], ps[i + 2][0] - ps[i][0]);
    let d = Math.abs(a - b);
    if (d > Math.PI) d = 2 * Math.PI - d;
    worst = Math.max(worst, (d * 180) / Math.PI);
  }
  return worst;
};
const kinks = fahrwege.map((f) => ({ f, k: kinkOf(f.pts) })).filter((x) => x.k > 40);
// Fahrwege derselben Zufahrt kommen sich nicht näher als 80 % einer Spurbreite (außer sie führen zusammen)
const tooClose = [];
for (let i = 0; i < fahrwege.length; i++)
  for (let j = 0; j < fahrwege.length; j++) {
    const [fa, fb] = [fahrwege[i], fahrwege[j]];
    if (i === j || fa.from !== fb.from || fa.fromLane === fb.fromLane || (fa.to === fb.to && fa.toLane === fb.toLane)) continue;
    const len = fa.pts.reduce((acc, q, k) => (k ? acc + Math.hypot(q[0] - fa.pts[k - 1][0], q[1] - fa.pts[k - 1][1]) : 0), 0);
    let min = Infinity, minAt = null;
    const sEntry = F.nearestOn(fa.pts, edgeById.get(fa.from).lanes.find((l) => l.index === fa.fromLane).shape.at(-1)).s;
    for (let at = sEntry; at <= len; at += 1) {
      const p = G.pointAt(fa.pts, at).p;
      const h = F.nearestOn(fb.pts, p);
      // nur, solange beide noch nebeneinander fahren (fb nicht am Ende)
      if (h.s > 0.5 && h.s < fb.pts.reduce((acc, q, k) => (k ? acc + Math.hypot(q[0] - fb.pts[k - 1][0], q[1] - fb.pts[k - 1][1]) : 0), 0) - 0.5 && h.d < min) (min = h.d), (minAt = p);
    }
    if (min < 0.8 * fa.width && i < j) tooClose.push(`${name(fa)} / ${name(fb)} ${min.toFixed(1)} m bei ${minAt.map((v) => v.toFixed(0)).join('/')}`);
  }
/** Richtungswechsel hin und her (Grad über dem, was der Weg insgesamt dreht) */
const wiggleOf = (pts) => {
  const len = pts.reduce((acc, q, i) => (i ? acc + Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1]) : 0), 0);
  const hs = [];
  for (let at = 0; at + 2 <= len; at += 2) {
    const a = G.pointAt(pts, at).p, b = G.pointAt(pts, at + 2).p;
    hs.push(Math.atan2(b[1] - a[1], b[0] - a[0]));
  }
  let tv = 0, net = 0;
  for (let i = 1; i < hs.length; i++) {
    let d = hs[i] - hs[i - 1];
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    tv += Math.abs(d);
    net += d;
  }
  return ((tv - Math.abs(net)) * 180) / Math.PI;
};
const wiggles = fahrwege.map((f) => ({ f, w: wiggleOf(f.pts) })).filter((x) => x.w > 25);
// Fahrweg auf einer Spur der Gegenrichtung (mehr als 0,5 m Überdeckung)
const opposite = [];
for (const f of fahrwege) {
  const len = f.pts.reduce((acc, q, i) => (i ? acc + Math.hypot(q[0] - f.pts[i - 1][0], q[1] - f.pts[i - 1][1]) : 0), 0);
  let worst = null;
  for (let at = 2; at <= len - 2; at += 1) {
    const { p, t } = G.pointAt(f.pts, at);
    for (const g of fahrwege) {
      if (g === f) continue;
      const h = F.nearestOn(g.pts, p);
      const over = g.width / 2 + f.width / 2 - h.d;
      if (over < 0.5) continue;
      const tl = G.pointAt(g.pts, h.s).t;
      if (tl[0] * t[0] + tl[1] * t[1] > -0.9) continue;
      if (!worst || over > worst.over) worst = { over, at, p, edge: name(g) };
    }
  }
  if (worst) opposite.push(`${name(f)} ${worst.over.toFixed(1)} m bei ${worst.at.toFixed(0)} m (gegen ${worst.edge}, ${worst.p.map((v) => v.toFixed(0)).join('/')})`);
}
console.log(`Prüfung: ${opposite.length} Fahrwege auf der Gegenfahrbahn${opposite.length ? ' (' + opposite.join('; ') + ')' : ''}`);
console.log(`Prüfung: ${tooClose.length} zu nahe Fahrwege einer Zufahrt${tooClose.length ? ' (' + tooClose.join(', ') + ')' : ''}; ${wiggles.length} Schlangenlinien über 25°${wiggles.length ? ' (' + wiggles.map((x) => `${name(x.f)} ${x.w.toFixed(0)}°`).join(', ') + ')' : ''}`);
console.log(`Prüfung: ${sameCross.length} Kreuzungen innerhalb einer Zufahrt${sameCross.length ? ' (' + sameCross.join(', ') + ')' : ''}; ${kinks.length} Knicke über 40° auf 4 m${kinks.length ? ' (' + kinks.map((x) => `${name(x.f)} ${x.k.toFixed(0)}°`).join(', ') + ')' : ''}`);

// ---- Ausschnitt und Raster ----
const ctr = (() => {
  const ps = [...inside].map((id) => [...sn0.nodes.values()].find((x) => x.id === id).pos);
  return [ps.reduce((a, p) => a + p[0], 0) / ps.length, ps.reduce((a, p) => a + p[1], 0) / ps.length];
})();
const HW = 68, HH = 52;
const box = [ctr[0] - HW, ctr[1] - HH, ctr[0] + HW, ctr[1] + HH];
const PX = 16; // Pixel je Meter (intern, Ausgabe halb)
const cell = 1 / PX;
// Bänder: Fahrwege, Zu- und Ausfahrten auf 30 m
const bands = fahrwege.map((f) => ({ pts: f.pts, width: f.width + 0.1, flat: true }));
for (const ed of approaches) for (const l of ed.lanes) if (l.cls !== 'ped') bands.push({ pts: G.slicePolyline(l.shape, Math.max(0, l.length - 30), l.length), width: l.width + 0.1, flat: true });
for (const ed of exits) for (const l of ed.lanes) if (l.cls !== 'ped') bands.push({ pts: G.slicePolyline(l.shape, 0, Math.min(l.length, 30)), width: l.width + 0.1, flat: true });
const R = F.bandRaster(bands, box, cell, process.env.CLOSE ? { close: +process.env.CLOSE } : {});
console.log(`Inseln: ${R.islands.length} (${R.islands.map((x) => `${x.kind === 'green' ? 'grün' : 'Pflaster'} ${x.area.toFixed(0)} m²`).join(', ')})`);
// Innenteil der Fahrwege (für das Ausblenden alter Markierungen)
const interior = F.bandRaster(
  fahrwege.map((f) => {
    const a = edgeById.get(f.from), x = edgeById.get(f.to);
    const s0 = F.nearestOn(f.pts, a.lanes.find((l) => l.index === f.fromLane).shape.at(-1)).s;
    const s1 = F.nearestOn(f.pts, x.lanes.find((l) => l.index === f.toLane).shape[0]).s;
    return { pts: G.slicePolyline(f.pts, s0, Math.max(s0 + 0.5, s1)), width: f.width + 0.6 };
  }),
  box,
  cell,
  { close: 0, minHole: 1e9, minHalf: 1e9 },
);

// Bereich der Fahrwege (2 m breiter): dort zeichnet die alte Darstellung ebenerdig nichts
const maskR = F.bandRaster(fahrwege.map((f) => ({ pts: f.pts, width: f.width + 4, flat: true })), box, cell, { close: 0, minHole: 1e9, minHalf: 1e9 });

// ---- Halt- und Wartelinien an den OSM-Ampeln und -Schildern ----
const bars = [];
for (const x of osmNode.values()) {
  const hw = x.tags?.highway;
  if (hw !== 'traffic_signals' && hw !== 'give_way' && hw !== 'stop') continue;
  const q = L([x.lon, x.lat]);
  if (q[0] < box[0] || q[0] > box[2] || q[1] < box[1] || q[1] > box[3]) continue;
  const seen = new Set();
  for (const f of fahrwege) {
    const { s: at, d } = F.nearestOn(f.pts, q);
    if (d > 3.6) continue;
    const { p, t } = G.pointAt(f.pts, at);
    const k = `${Math.round(p[0] * 2)},${Math.round(p[1] * 2)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    bars.push({ p, t, w: f.width, kind: hw === 'give_way' ? 'yield' : 'stop', osm: x.id });
  }
}
// Ampel vor Schild am selben Mast (bis 5 m)
for (let i = bars.length - 1; i >= 0; i--)
  if (bars[i].kind === 'yield' && bars.some((b) => b.kind === 'stop' && Math.hypot(b.p[0] - bars[i].p[0], b.p[1] - bars[i].p[1]) < 5 + b.w)) bars.splice(i, 1);
console.log(`Haltlinien ${bars.filter((b) => b.kind === 'stop').length}, Wartelinien ${bars.filter((b) => b.kind === 'yield').length}`);

// ---- Konfliktpunkte: Fahrwege verschiedener Zufahrten kreuzen bzw. laufen zusammen ----
const cross = (P, Q) => {
  const hits = [];
  for (let i = 1; i < P.length; i++)
    for (let j = 1; j < Q.length; j++) {
      const [a, b, c, d] = [P[i - 1], P[i], Q[j - 1], Q[j]];
      const den = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
      if (Math.abs(den) < 1e-9) continue;
      const u = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / den;
      const v = ((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / den;
      if (u >= 0 && u <= 1 && v >= 0 && v <= 1) hits.push([a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1])]);
    }
  return hits;
};
const conflicts = [];
for (let i = 0; i < fahrwege.length; i++)
  for (let j = i + 1; j < fahrwege.length; j++) {
    const [fa, fb] = [fahrwege[i], fahrwege[j]];
    if (fa.from === fb.from) continue;
    const add = (p, merge) => !conflicts.some((c) => Math.hypot(c.p[0] - p[0], c.p[1] - p[1]) < 2) && conflicts.push({ p, merge, what: `${apSide.get(fa.from)}→${exSide.get(fa.to)} / ${apSide.get(fb.from)}→${exSide.get(fb.to)}` });
    if (fa.to === fb.to && fa.toLane === fb.toLane) {
      // Zusammenführen: erste Stelle, an der beide Wege aufeinander liegen
      const q = fa.pts.find((p) => F.nearestOn(fb.pts, p).d < 0.5);
      if (q) add(q, true);
      continue;
    }
    for (const p of cross(fa.pts, fb.pts)) add(p, fa.to === fb.to);
  }
console.log(`Konfliktpunkte: ${conflicts.filter((c) => !c.merge).length} Kreuzen, ${conflicts.filter((c) => c.merge).length} Zusammenführen`);
for (const c of conflicts) console.log(`  ${c.merge ? 'zusammen' : 'kreuzen '} ${c.what}`);

// ---- Zeichnen ----
const W = R.W, H = R.H;
const hex = (c) => {
  const m = /^#([0-9a-f]{6})$/i.exec(c ?? '');
  return m ? [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)] : null;
};
const BG = hex('#c9cfbc');
const newCanvas = () => {
  const px = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) px.set(BG, i * 3);
  return px;
};
const toPx = (q) => [(q[0] - box[0]) * PX, (box[3] - q[1]) * PX];
const blendAt = (px, i, c, a) => {
  if (a >= 1) return px.set(c, i * 3);
  for (let k = 0; k < 3; k++) px[i * 3 + k] = Math.round(px[i * 3 + k] * (1 - a) + c[k] * a);
};
/** Fläche füllen (gerade/ungerade, Ringe in Metern) */
const fillRings = (px, rings, c, a = 1, masked = null) => {
  const pr = rings.map((r) => r.map(toPx));
  let ymin = Infinity, ymax = -Infinity;
  for (const r of pr) for (const p of r) (ymin = Math.min(ymin, p[1])), (ymax = Math.max(ymax, p[1]));
  for (let y = Math.max(0, Math.floor(ymin)); y <= Math.min(H - 1, Math.ceil(ymax)); y++) {
    const yc = y + 0.5, xs = [];
    for (const r of pr)
      for (let i = 0; i < r.length; i++) {
        const [p, q] = [r[i], r[(i + 1) % r.length]];
        if (p[1] > yc !== q[1] > yc) xs.push(p[0] + ((yc - p[1]) * (q[0] - p[0])) / (q[1] - p[1]));
      }
    xs.sort((u, v) => u - v);
    for (let k = 0; k + 1 < xs.length; k += 2)
      for (let x = Math.max(0, Math.ceil(xs[k] - 0.5)); x <= Math.min(W - 1, Math.floor(xs[k + 1] - 0.5)); x++) if (!masked || !masked(x, y)) blendAt(px, y * W + x, c, a);
  }
};
const lngLatRings = (f) => f.geometry.coordinates.map((r) => r.map(L));
const drawFeatures = (px, list, skip = () => false, masked = null) => {
  const sorted = list.filter((f) => !skip(f)).map((f, i) => ({ f, i })).sort((a, b) => (a.f.properties.rank ?? 0) - (b.f.properties.rank ?? 0) || a.i - b.i);
  for (const { f } of sorted) {
    const c = hex(f.properties.color);
    if (!c || f.geometry.type !== 'Polygon') continue;
    const under = (f.properties.lv ?? 0) < 0;
    fillRings(px, lngLatRings(f), c, under ? 0.35 : 1, under ? null : masked);
  }
};
/** Linie als Kette von Kapseln (Breite in m), wahlweise gestrichelt */
const stroke = (px, pts, width, c, dash = null) => {
  const r = (width / 2) * PX;
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [toPx(pts[i - 1]), toPx(pts[i])];
    const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]) / PX;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - r)), x1 = Math.min(W - 1, Math.ceil(Math.max(a[0], b[0]) + r));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - r)), y1 = Math.min(H - 1, Math.ceil(Math.max(a[1], b[1]) + r));
    const dx = b[0] - a[0], dy = b[1] - a[1], ll = dx * dx + dy * dy || 1;
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const t = Math.max(0, Math.min(1, ((x + 0.5 - a[0]) * dx + (y + 0.5 - a[1]) * dy) / ll));
        if (Math.hypot(a[0] + t * dx - x - 0.5, a[1] + t * dy - y - 0.5) > r) continue;
        if (dash) {
          const sAt = acc + t * segLen;
          if (sAt % (dash[0] + dash[1]) > dash[0]) continue;
        }
        blendAt(px, y * W + x, c, 1);
      }
    acc += segLen;
  }
};
const RASTER_COLORS = { 1: hex('#3f4145'), 2: hex('#5f7046'), 3: hex('#b9b3a8'), 4: hex('#ece4d8'), 5: hex('#ece4d8') };
const drawRaster = (px) => {
  for (let gy = 0; gy < H; gy++)
    for (let gx = 0; gx < W; gx++) {
      const k = R.cls[gy * W + gx];
      const c = RASTER_COLORS[k];
      if (!c) continue;
      const i = ((H - 1 - gy) * W + gx) * 3;
      // Bordstein außen nur, wo sonst nichts liegt
      if (k === 5 && (px[i] !== BG[0] || px[i + 1] !== BG[1] || px[i + 2] !== BG[2])) continue;
      px.set(c, i);
    }
};
// Pixel (x, y) im Bereich der Fahrwege
const inMask = (x, y) => maskR.cls[(H - 1 - y) * W + x] === 1;
const inInterior = (q) => {
  const gx = Math.floor((q[0] - box[0]) / cell), gy = Math.floor((q[1] - box[1]) / cell);
  return gx >= 0 && gy >= 0 && gx < W && gy < H && interior.cls[gy * W + gx] === 1;
};
const inArea = (q) => {
  const gx = Math.floor((q[0] - box[0]) / cell), gy = Math.floor((q[1] - box[1]) / cell);
  return gx >= 0 && gy >= 0 && gx < W && gy < H && R.cls[gy * W + gx] !== 0;
};
const centroid = (f) => {
  const r = lngLatRings(f)[0];
  return [r.reduce((a, p) => a + p[0], 0) / r.length, r.reduce((a, p) => a + p[1], 0) / r.length];
};
// heutige Kreuzung ausblenden: Flächen der Teilknoten, innere Straßenzüge, Restflächen, Markierungen innen
const hidden = (f) => jKeys.has(f.properties.node) || innerRoads.has(f.properties.roadId) || (f.properties.gap && inArea(centroid(f)));
const hiddenMark = (f) => hidden(f) || inInterior(centroid(f));

const WHITE = hex('#f4f4f0');
const drawBars = (px) => {
  for (const b of bars) {
    const nrm = [-b.t[1], b.t[0]];
    if (b.kind === 'stop') {
      const h = b.w / 2, d = 0.25;
      fillRings(px, [[0, 1, 2, 3].map((k) => [b.p[0] + nrm[0] * (k < 2 ? h : -h) + b.t[0] * (k === 0 || k === 3 ? -d : d), b.p[1] + nrm[1] * (k < 2 ? h : -h) + b.t[1] * (k === 0 || k === 3 ? -d : d)])], WHITE);
    } else
      for (let o = -b.w / 2 + 0.25; o <= b.w / 2 - 0.25; o += 0.75) {
        const c = [b.p[0] + nrm[0] * o, b.p[1] + nrm[1] * o];
        fillRings(px, [[[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => [c[0] + nrm[0] * u * 0.25 + b.t[0] * v * 0.25, c[1] + nrm[1] * u * 0.25 + b.t[1] * v * 0.25])], WHITE);
      }
  }
};
// Leitlinien zwischen nebeneinander laufenden Fahrwegen derselben Fahrbeziehung
const drawGuides = (px) => {
  const groups = new Map();
  for (const f of fahrwege) (groups.get(`${f.from}>${f.to}`) ?? groups.set(`${f.from}>${f.to}`, []).get(`${f.from}>${f.to}`)).push(f);
  for (const list of groups.values()) {
    list.sort((a, b) => a.fromLane - b.fromLane);
    for (let i = 0; i + 1 < list.length; i++) {
      const f = list[i];
      const a = edgeById.get(f.from), x = edgeById.get(f.to);
      const s0 = F.nearestOn(f.pts, a.lanes.find((l) => l.index === f.fromLane).shape.at(-1)).s;
      const s1 = F.nearestOn(f.pts, x.lanes.find((l) => l.index === f.toLane).shape[0]).s;
      if (s1 - s0 < 4) continue;
      stroke(px, G.offsetPolyline(G.slicePolyline(f.pts, s0, s1), f.width / 2), 0.12, WHITE, [1.5, 1.5]);
    }
  }
};
// Abbiegepfeile je Zufahrtsspur aus ihren Fahrwegen, 6 m und 26 m vor der Haltlinie
const drawArrows = (px) => {
  const lanes = new Map();
  for (const f of fahrwege) (lanes.get(`${f.from}|${f.fromLane}`) ?? lanes.set(`${f.from}|${f.fromLane}`, []).get(`${f.from}|${f.fromLane}`)).push(f);
  for (const list of lanes.values()) {
    const m = new Set(list.map((f) => f.move));
    const turn = m.has('left') && m.has('right') ? (m.has('straight') ? 'all' : 'left-right') : m.has('left') ? (m.has('straight') ? 'left-straight' : 'left') : m.has('right') ? (m.has('straight') ? 'right-straight' : 'right') : 'straight';
    const f = list[0];
    const a = edgeById.get(f.from);
    let s0 = F.nearestOn(f.pts, a.lanes.find((l) => l.index === f.fromLane).shape.at(-1)).s;
    // Haltlinie auf dem Weg, sonst Ende der Zufahrt
    for (const b of bars) {
      const h = F.nearestOn(f.pts, b.p);
      if (b.kind === 'stop' && h.d < 0.5 && h.s < s0 + 40) s0 = Math.min(s0, h.s);
    }
    for (const back of [6, 26]) {
      if (s0 - back < 2) continue;
      const { p, t } = G.pointAt(f.pts, s0 - back);
      const nrm = [-t[1], t[0]];
      for (const sh of fitToLane(turnArrow(turn), f.width)) fillRings(px, [sh.pts.map(([u, v]) => [p[0] + t[0] * u + nrm[0] * v, p[1] + t[1] * u + nrm[1] * v])], hex(sh.color) ?? WHITE);
    }
  }
};
// Spurlinien zwischen nebeneinander laufenden Fahrwegen (gestrichelt, vor der Haltlinie durchgezogen)
const drawLaneLines = (px) => {
  for (const f of fahrwege) {
    const len = f.pts.reduce((acc, q, i) => (i ? acc + Math.hypot(q[0] - f.pts[i - 1][0], q[1] - f.pts[i - 1][1]) : 0), 0);
    const stops = bars.filter((b) => b.kind === 'stop').map((b) => F.nearestOn(f.pts, b.p)).filter((h) => h.d < 0.6).map((h) => h.s);
    let run = [], solid = false;
    const flush = () => {
      if (run.length > 6) stroke(px, run, 0.13, WHITE, solid ? null : [3, 3]);
      run = [];
    };
    for (let at = 0; at <= len; at += 0.5) {
      const { p, t } = G.pointAt(f.pts, at);
      if (inInterior(p)) {
        flush();
        continue;
      }
      const nrm = [-t[1], t[0]];
      const q = [p[0] + nrm[0] * f.width, p[1] + nrm[1] * f.width];
      // links daneben ein Fahrweg gleicher Richtung
      const near = fahrwege.some((g) => {
        if (g === f) return false;
        const h = F.nearestOn(g.pts, q);
        if (h.d > 0.35 * f.width) return false;
        const tg = G.pointAt(g.pts, h.s).t;
        return tg[0] * t[0] + tg[1] * t[1] > 0.97;
      });
      const isSolid = stops.some((s0) => at > s0 - 20 && at <= s0);
      if (!near || isSolid !== solid) flush();
      solid = isSolid;
      if (near) run.push([p[0] + (nrm[0] * f.width) / 2, p[1] + (nrm[1] * f.width) / 2]);
    }
    flush();
  }
};
const COLORS = { N: hex('#1D9E75'), O: hex('#7F77DD'), W: hex('#D85A30') };
const drawPaths = (px) => {
  for (const f of fahrwege) {
    const c = COLORS[apSide.get(f.from)] ?? hex('#378ADD');
    stroke(px, f.pts, 0.35, c);
    // Pfeilspitze am Ende
    const len = f.pts.reduce((acc, q, i) => (i ? acc + Math.hypot(q[0] - f.pts[i - 1][0], q[1] - f.pts[i - 1][1]) : 0), 0);
    const { p, t } = G.pointAt(f.pts, Math.max(0, len - 0.5));
    const nrm = [-t[1], t[0]];
    fillRings(px, [[[p[0] + t[0] * 1.6, p[1] + t[1] * 1.6], [p[0] + nrm[0] * 0.9, p[1] + nrm[1] * 0.9], [p[0] - nrm[0] * 0.9, p[1] - nrm[1] * 0.9]]], c);
  }
  for (const k of conflicts) {
    const c = k.merge ? hex('#EF9F27') : hex('#E24B4A');
    stroke(px, [k.p, [k.p[0] + 0.01, k.p[1]]], k.merge ? 1.4 : 1.6, hex('#ffffff'));
    stroke(px, [k.p, [k.p[0] + 0.01, k.p[1]]], k.merge ? 1.0 : 1.2, c);
  }
};

const heute = newCanvas();
drawFeatures(heute, built.surfaces.features);
drawFeatures(heute, built.markings.features);
drawFeatures(heute, built.decor.features);

const proto = newCanvas();
drawFeatures(proto, built.surfaces.features, hidden, inMask);
drawRaster(proto);
drawFeatures(proto, built.markings.features, hiddenMark, inMask);
drawGuides(proto);
drawLaneLines(proto);
drawBars(proto);
drawArrows(proto);
drawFeatures(proto, built.decor.features, hidden);

const wege = proto.slice();
drawPaths(wege);

// ---- Ausgabe: halbe Größe, drei Teile nebeneinander ----
const half = (px) => {
  const w2 = W >> 1, h2 = H >> 1, out = new Uint8Array(w2 * h2 * 3);
  for (let y = 0; y < h2; y++)
    for (let x = 0; x < w2; x++)
      for (let k = 0; k < 3; k++)
        out[(y * w2 + x) * 3 + k] = (px[((2 * y) * W + 2 * x) * 3 + k] + px[((2 * y) * W + 2 * x + 1) * 3 + k] + px[((2 * y + 1) * W + 2 * x) * 3 + k] + px[((2 * y + 1) * W + 2 * x + 1) * 3 + k]) >> 2;
  return out;
};
const parts = [half(heute), half(proto), half(wege)];
const pw = W >> 1, ph = H >> 1, GAP = 14;
const TW = pw * 3 + GAP * 2;
const img = new Uint8Array(TW * ph * 3).fill(255);
parts.forEach((p, k) => {
  for (let y = 0; y < ph; y++) img.set(p.subarray(y * pw * 3, (y + 1) * pw * 3), (y * TW + k * (pw + GAP)) * 3);
});
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, d) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(d.length);
  const td = Buffer.concat([Buffer.from(type), d]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
const writePng = (file, px, w0, h0) => {
  const raw = Buffer.alloc((w0 * 3 + 1) * h0);
  for (let y = 0; y < h0; y++) Buffer.from(px.buffer, px.byteOffset + y * w0 * 3, w0 * 3).copy(raw, y * (w0 * 3 + 1) + 1);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w0, 0);
  ihdr.writeUInt32BE(h0, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
};
writePng(OUT, img, TW, ph);
// je Teil eine eigene Datei
['heute', 'prototyp', 'fahrwege'].forEach((name, k) => writePng(OUT.replace(/\.png$/, `-${name}.png`), parts[k], pw, ph));
console.log(`Bild: ${OUT} (${TW} × ${ph}) und je Teil eine Datei`);
