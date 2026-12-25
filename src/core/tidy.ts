/**
 * Nacharbeit nach dem Import (Stufe 3/4, siehe docs/SPURMODELL.md): Was im Luftbild sofort kaputt
 * aussieht, wird im Netz behoben — offene Enden dicht neben einer Straße, Kreuzungsknoten wenige
 * Meter auseinander, Querschnitte, die nur ein kurzes Stück gelten. Arbeitet nur an den
 * übergebenen (neu importierten) Straßenzügen und ihren Knoten.
 */
import { localProjection, type Vec } from '../geometry';
import { controlOf, type LngLat, type Strip } from '../model';
import {
  armsAt,
  corridorLength,
  corridorPoints,
  healNode,
  levelAt,
  levelAtEnd,
  mapSpans,
  mergeNodes,
  moveNode,
  removeCorridor,
  removeEvent,
  setEventProfile,
  splitCorridor,
  touchCorridor,
  type Corridor,
  type End,
  type Net,
} from './net';

/** offenes Ende näher als dies an einer anderen Straße: verbinden oder zurücknehmen (m) */
const GAP = 8;
/** Kreuzungsknoten näher als dies: ein Knoten (m) */
const CLOSE = 8;
/** offenes Stück an einer Kreuzung, kürzer als dies und dicht an den Straßen dort: entfällt (m) */
const STUB = 12;
/** Straße, deren offenes Ende auf einer anderen liegt und neben ihr herläuft: entfällt bis zu dieser Länge (m) */
const OVERLAP_MAX = 120;
/** Querschnitt kürzer als dies zwischen zwei anderen: übernimmt den längeren Nachbarn (m) */
const SHORT = 30;

/** Querschnitt in Gegenrichtung */
const flip = (p: Strip[]) => p.slice().reverse().map((s) => ({ ...s, dir: -s.dir as 1 | -1 }));
const sig = (p: Strip[]) => p.map((s) => `${s.type}${s.width.toFixed(2)}${s.dir}${s.planting ?? ''}${s.parkAngle ?? ''}`).join('|');
const sameAny = (p: Strip[], q: Strip[]) => sig(p) === sig(q) || sig(p) === sig(flip(q));

/** Zahl gleicher Streifen (Art, Richtung) in gleicher Reihenfolge */
function common(p: Strip[], q: Strip[]): number {
  const key = (s: Strip) => `${s.type}${s.dir}`;
  const dp = Array.from({ length: p.length + 1 }, () => new Array<number>(q.length + 1).fill(0));
  for (let i = p.length - 1; i >= 0; i--)
    for (let j = q.length - 1; j >= 0; j--) dp[i][j] = key(p[i]) === key(q[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  return dp[0][0];
}

/** nächster Punkt einer Linie (Meter) zu q: Abstand und Lage (0…1) */
function nearestOn(pts: Vec[], q: Vec) {
  let best = { d: Infinity, s: 0, p: pts[0] as Vec }, acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy, l = Math.sqrt(l2);
    const t = l2 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2)) : 0;
    const p: Vec = [a[0] + t * dx, a[1] + t * dy];
    const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best.d) best = { d, s: acc + t * l, p };
    acc += l;
  }
  return { ...best, at: acc ? best.s / acc : 0 };
}

/** Schleife schmaler als die eigene Straße (läuft auf sich zurück) */
function foldsOnItself(net: Net, c: Corridor): boolean {
  const pts = corridorPoints(net, c);
  const proj = localProjection(pts[0]);
  const q = pts.map(proj.fwd);
  let a = 0;
  for (let i = 1; i < q.length; i++) a += q[i - 1][0] * q[i][1] - q[i][0] * q[i - 1][1];
  const width = c.cross.reduce((m, e) => Math.max(m, e.profile.reduce((w, x) => w + x.width, 0)), 0);
  return (2 * Math.abs(a / 2)) / Math.max(1, corridorLength(net, c)) < width;
}

/** OSM-Wege eines entfallenden Straßenzugs weitergeben (erneuter Import erkennt sie) */
function giveWays(net: Net, from: Corridor, toId: string | undefined) {
  const to = toId ? net.corridors[toId] : undefined;
  if (!from.osm?.length || !to || to === from) return;
  const ways = [...new Set([...(to.osm ?? []), ...from.osm])];
  if (ways.length === to.osm?.length) return;
  touchCorridor(net, to.id);
  to.osm = ways;
}

/** freies Ende um d Meter zurücknehmen (Ereignisse bleiben an ihrer Stelle im Gelände) */
function pullBack(net: Net, cid: string, end: End, d: number): boolean {
  const c = net.corridors[cid];
  const pts = corridorPoints(net, c);
  const proj = localProjection(pts[0]);
  const q = pts.map(proj.fwd);
  const L = corridorLength(net, c);
  if (L - d < 3) return false;
  const line = end === 'a' ? q : q.slice().reverse();
  let acc = 0, i = 1;
  for (; i < line.length; i++) {
    const l = Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]);
    if (acc + l >= d) break;
    acc += l;
  }
  const [a, b] = [line[i - 1], line[i]];
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const p: Vec = [a[0] + ((b[0] - a[0]) * (d - acc)) / l, a[1] + ((b[1] - a[1]) * (d - acc)) / l];
  const rest = line.slice(i, -1).map(proj.inv) as LngLat[];
  touchCorridor(net, cid);
  c.shape = end === 'a' ? rest : rest.reverse();
  // Ereignisse: Lage neu auf die kürzere Länge, was abgeschnitten ist, entfällt
  const off = end === 'a' ? d : 0;
  const cross = c.cross.map((e) => ({ ...e, at: (e.at * L - off) / (L - d) }));
  let first = 0;
  while (first + 1 < cross.length && cross[first + 1].at <= 0) first++;
  c.cross = cross.slice(first).filter((e) => e.at < 1);
  c.cross[0] = { ...c.cross[0], at: 0 };
  mapSpans(net, cid, (at) => (at * L - off) / (L - d));
  moveNode(net, c[end], proj.inv(p) as LngLat);
  return true;
}

/** `keep`: offene Enden, die bleiben (z. B. Naht zu einer noch fehlenden Kachel) */
export function tidyImport(net: Net, ids: Iterable<string>, keep?: (nodeId: string) => boolean): string[] {
  const mine = new Set([...ids].filter((id) => net.corridors[id]));
  const imported = new Set(mine);
  const touched = new Set<string>(mine);
  const nodesOf = () => new Set([...mine].filter((id) => net.corridors[id]).flatMap((id) => [net.corridors[id].a, net.corridors[id].b]));

  // 1. offene Enden dicht neben einer anderen Straße: zeigt das Ende auf sie, anschließen,
  //    sonst so weit zurücknehmen, dass Platz bleibt (z. B. am Rand des Ausschnitts)
  for (const nodeId of nodesOf()) {
    const n = net.nodes[nodeId];
    const arms = n ? armsAt(net, nodeId) : [];
    if (arms.length !== 1 || keep?.(nodeId)) continue;
    const { c, end } = arms[0];
    const proj = localProjection(n.pos);
    // Ende im Tunnel bzw. auf der Brücke: nur Straßen derselben Ebene zählen
    const level = levelAtEnd(c, end);
    const near = () => {
      const here = proj.fwd(net.nodes[c[end]].pos);
      let best: { o: Corridor; d: number; at: number; p: Vec } | null = null;
      const [lng, lat] = net.nodes[c[end]].pos;
      const dLat = (GAP + 1) / 111320, dLng = dLat / Math.cos((lat * Math.PI) / 180);
      for (const o of Object.values(net.corridors)) {
        if (o.id === c.id) continue;
        // grob vorsortieren: Rahmen des Straßenzugs
        const all = corridorPoints(net, o);
        if (all.every((x) => x[0] < lng - dLng) || all.every((x) => x[0] > lng + dLng) || all.every((x) => x[1] < lat - dLat) || all.every((x) => x[1] > lat + dLat)) continue;
        const pts = all.map(proj.fwd);
        const h = nearestOn(pts, here);
        if (h.d < GAP && levelAt(o, h.at) === level && (!best || h.d < best.d)) best = { o, d: h.d, at: h.at, p: h.p };
      }
      return best;
    };
    const hit = near();
    if (!hit) continue;
    const pts = corridorPoints(net, c).map(proj.fwd);
    const line = end === 'a' ? pts : pts.slice().reverse();
    // Richtung, in die das Ende zeigt (vom Straßenzug nach außen)
    const k = Math.min(line.length - 1, 1);
    const out: Vec = [line[0][0] - line[k][0], line[0][1] - line[k][1]];
    const toward: Vec = [hit.p[0] - line[0][0], hit.p[1] - line[0][1]];
    const cos = (out[0] * toward[0] + out[1] * toward[1]) / ((Math.hypot(...out) || 1) * (Math.hypot(...toward) || 1));
    if (cos > 0.5 || hit.d < 1) {
      const oLen = corridorLength(net, hit.o);
      const target = hit.at * oLen < 2 ? hit.o.a : (1 - hit.at) * oLen < 2 ? hit.o.b : splitCorridor(net, hit.o.id, hit.at);
      for (const x of armsAt(net, target)) {
        touched.add(x.c.id);
        if (imported.has(hit.o.id)) mine.add(x.c.id);
      }
      mergeNodes(net, target, c[end]);
      touched.add(c.id);
      continue;
    }
    // kurzer Stummel an einer Kreuzung (Ende liegt neben den Straßen dort): entfällt
    if (corridorLength(net, c) < STUB) {
      const other = c[end === 'a' ? 'b' : 'a'];
      giveWays(net, c, armsAt(net, other).find((x) => x.c.id !== c.id)?.c.id ?? hit.o.id);
      removeCorridor(net, c.id);
      mine.delete(c.id);
      touched.delete(c.id);
      for (const x of net.nodes[other] ? armsAt(net, other) : []) touched.add(x.c.id);
      continue;
    }
    // sonst zurücknehmen, solange es Abstand bringt; hilft es nicht, bleibt alles wie es war
    const before = { c: structuredClone(c), pos: net.nodes[c[end]].pos };
    let ok = false;
    for (let d = 1; d <= 15; d++) {
      if (!pullBack(net, c.id, end, 1)) break;
      if (!near()) {
        ok = true;
        break;
      }
    }
    if (ok) touched.add(c.id);
    else {
      touchCorridor(net, c.id);
      net.corridors[c.id] = before.c;
      moveNode(net, before.c[end], before.pos);
      // liegt das Ende auf der anderen Straße und läuft daneben her (Rampe im Mittelstreifen,
      // abgeschnittene Richtungsfahrbahn): gehört nicht in den Lageplan
      const half = hit.o.cross.reduce((m, e) => Math.max(m, e.profile.reduce((w, x) => w + x.width, 0) / 2), 0);
      if (hit.d < half && corridorLength(net, c) < OVERLAP_MAX) {
        const other = c[end === 'a' ? 'b' : 'a'];
        giveWays(net, c, hit.o.id);
        removeCorridor(net, c.id);
        mine.delete(c.id);
        touched.delete(c.id);
        for (const x of net.nodes[other] ? armsAt(net, other) : []) touched.add(x.c.id);
      }
    }
  }

  // 2. Kreuzungsknoten wenige Meter auseinander: ein Knoten in der Mitte
  for (let guard = 0; guard < 200; guard++) {
    let pair: { c: Corridor; keep: string; drop: string } | null = null;
    for (const id of mine) {
      const c = net.corridors[id];
      if (!c || c.a === c.b || armsAt(net, c.a).length < 3 || armsAt(net, c.b).length < 3) continue;
      if (corridorLength(net, c) >= CLOSE) continue;
      const rank = (k: string) => (net.nodes[k].junction ? 1 + (controlOf(net.nodes[k].junction!) === 'signals' ? 1 : 0) : 0);
      const [keep, drop] = rank(c.b) > rank(c.a) ? [c.b, c.a] : [c.a, c.b];
      pair = { c, keep, drop };
      break;
    }
    if (!pair) break;
    const { c, keep, drop } = pair;
    const [p, q] = [net.nodes[keep].pos, net.nodes[drop].pos];
    for (const x of [...armsAt(net, keep), ...armsAt(net, drop)]) touched.add(x.c.id);
    giveWays(net, c, armsAt(net, keep).find((x) => x.c.id !== c.id)?.c.id);
    touchCorridor(net, c.id);
    c.shape = [];
    moveNode(net, keep, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
    mergeNodes(net, keep, drop);
    mine.delete(c.id);
    touched.delete(c.id);
    // zweiter Weg zwischen beiden: Schleife, die sich selbst überdeckt, entfällt
    for (const x of armsAt(net, keep)) {
      const o = x.c;
      if (!net.corridors[o.id] || o.a !== o.b || !mine.has(o.id) || !foldsOnItself(net, o)) continue;
      const rest = armsAt(net, keep).filter((y) => y.c.id !== o.id);
      giveWays(net, o, (rest.find((y) => y.c.name === o.name) ?? rest[0])?.c.id);
      for (const id of removeCorridor(net, o.id)) touched.add(id);
      mine.delete(o.id);
      touched.delete(o.id);
    }
  }

  // 3. Querschnitt, der nur kurz gilt (davor und danach ein anderer): übernimmt den längeren Nachbarn
  for (let guard = 0; guard < 500; guard++) {
    let done = true;
    for (const id of [...mine]) {
      const c = net.corridors[id];
      if (!c) continue;
      const L = corridorLength(net, c);
      const bounds = [...c.cross.map((e) => e.at * L), L];
      for (let k = 0; k < c.cross.length && done; k++) {
        const len = bounds[k + 1] - bounds[k];
        if (len >= SHORT) continue;
        const prof = c.cross[k].profile;
        /** Nachbar vor (side −1) bzw. nach (side +1) dem Abschnitt, in Zugrichtung von c */
        const neighbour = (side: -1 | 1): { profile: Strip[]; len: number; other?: { cid: string } } | null => {
          const j = k + side;
          if (j >= 0 && j < c.cross.length) return { profile: c.cross[j].profile, len: bounds[j + 1] - bounds[j] };
          const nodeId = side < 0 ? c.a : c.b;
          const arms = armsAt(net, nodeId);
          if (arms.length !== 2) return null;
          const o = arms.find((x) => x.c.id !== c.id || x.end !== (side < 0 ? 'a' : 'b'));
          if (!o || o.c.id === c.id) return null;
          const oc = o.c, oL = corridorLength(net, oc);
          const ob = [...oc.cross.map((e) => e.at * oL), oL];
          // am Knoten anliegender Abschnitt des Nachbarn, in Richtung von c gedreht
          if (o.end === 'a') return { profile: side < 0 ? flip(oc.cross[0].profile) : oc.cross[0].profile, len: ob[1] - ob[0], other: { cid: oc.id } };
          const last = oc.cross.length - 1;
          return { profile: side < 0 ? oc.cross[last].profile : flip(oc.cross[last].profile), len: ob[last + 1] - ob[last], other: { cid: oc.id } };
        };
        const [before, after] = [neighbour(-1), neighbour(1)];
        if (!before || !after || sameAny(before.profile, prof) || sameAny(after.profile, prof)) continue;
        // der ähnlichere Nachbar (gleiche Streifen), bei Gleichstand der längere
        const score = (n: { profile: Strip[]; len: number }) => common(n.profile, prof) * 1000 + Math.min(n.len, 999);
        const take = score(before) >= score(after) ? before : after;
        touched.add(c.id);
        if (!take.other && take === before) removeEvent(net, c.id, k);
        else if (!take.other) {
          setEventProfile(net, c.id, k, structuredClone(c.cross[k + 1].profile));
          removeEvent(net, c.id, k + 1);
        } else setEventProfile(net, c.id, k, take.profile.map((s) => ({ ...structuredClone(s) })));
        done = false;
      }
      if (!done) break;
    }
    if (done) break;
  }
  // gleiche Straße mit gleichem Querschnitt an Durchgangsknoten wieder zusammenfügen
  for (const nodeId of nodesOf()) {
    if (!net.nodes[nodeId] || armsAt(net, nodeId).length !== 2) continue;
    const ids0 = armsAt(net, nodeId).map((x) => x.c.id);
    if (healNode(net, nodeId)) for (const id of ids0) if (!net.corridors[id]) mine.delete(id), touched.delete(id);
  }
  return [...touched].filter((id) => net.corridors[id]);
}
