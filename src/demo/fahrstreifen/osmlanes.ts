/** Startbeispiel aus OSM: je Fahrstreifen ein Objekt. */
import { gridAt, osmToRoads, type OsmData } from '../../osm';
import { mergeTile, newSession, tidyTiles } from '../../osmtiles';
import { emptyNet, toRoads } from '../../core/net';
import { leftEdge } from '../../model';
import { offsetPolyline } from '../../geometry';
import { cleanPts, dist, dot, nrm, sub, toM, type P } from './geo';
import { S, setDoc, type Doc, type Kind, type Lane } from './model';

interface Raw {
  id: string;
  name: string;
  road: string;
  idx: number;
  n: number;
  w: number;
  kind: Kind;
  pts: P[];
  from: string;
  to: string;
  turn?: string;
  a?: string;
  b?: string;
  conn?: boolean;
}

const plen = (pts: P[]) => {
  let l = 0;
  for (let i = 1; i < pts.length; i++) l += dist(pts[i], pts[i - 1]);
  return l;
};
function trimStart(pts: P[], d: number): P[] {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = dist(pts[i], pts[i - 1]);
    if (acc + l >= d) {
      const t = (d - acc) / l;
      return [[pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t], ...pts.slice(i)];
    }
    acc += l;
  }
  return pts.slice(-2);
}
const trimEnd = (pts: P[], d: number) => trimStart(pts.slice().reverse(), d).reverse();
function rawProject(pts: P[], q: P) {
  let best = { d: Infinity, s: 0 }, acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], ab = sub(pts[i], a), l2 = dot(ab, ab);
    const t = l2 ? Math.max(0, Math.min(1, dot(sub(q, a), ab) / l2)) : 0;
    const d = dist([a[0] + ab[0] * t, a[1] + ab[1] * t], q);
    if (d < best.d) best = { d, s: acc + t * Math.sqrt(l2) };
    acc += Math.sqrt(l2);
  }
  return best;
}
function rawAt(pts: P[], s: number): P {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = dist(pts[i], pts[i - 1]);
    if (acc + l >= s) {
      const t = (s - acc) / (l || 1);
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
    }
    acc += l;
  }
  return pts[pts.length - 1];
}

/** Ausschnitt um `center` mit Radius `radius` */
export function importOsm(data: OsmData, bbox: [number, number, number, number], center: P, radius: number) {
  const [w, s, e, n] = bbox;
  const net = emptyNet();
  const session = newSession();
  mergeTile(net, osmToRoads(data, [[w, s], [e, s], [e, n], [w, n]], { grid: gridAt((s + n) / 2) }), session);
  tidyTiles(net, session);
  const { roads } = toRoads(net);

  const deg: Record<string, number> = {};
  const nodePos: Record<string, P> = {};
  for (const r of roads) {
    const a = r.nodes!.a, b = r.nodes!.b;
    deg[a] = (deg[a] ?? 0) + 1;
    deg[b] = (deg[b] ?? 0) + 1;
    nodePos[a] = toM(r.points[0]);
    nodePos[b] = toM(r.points[r.points.length - 1]);
  }

  // Streifen je Straße aus dem Querschnitt
  const halfW: Record<string, number> = {};
  const roadLen: Record<string, number> = {};
  let lanes: Raw[] = [];
  for (const r of roads) {
    const pts = r.points.map(toM);
    roadLen[r.id] = plen(pts);
    const le = leftEdge(r.profile);
    let acc = 0, hw = 0;
    const strips: { st: (typeof r.profile)[number]; off: number }[] = [];
    for (const st of r.profile) {
      const off = le - acc - st.width / 2;
      acc += st.width;
      if (st.type === 'drive' || st.type === 'bus' || st.type === 'bike') {
        strips.push({ st, off });
        hw = Math.max(hw, Math.abs(off) + st.width / 2);
      }
    }
    halfW[r.id] = hw;
    strips.forEach(({ st, off }, j) => {
      let line = offsetPolyline(pts, off) as P[];
      let a = r.nodes!.a, b = r.nodes!.b;
      if (st.dir === -1) {
        line = line.slice().reverse();
        [a, b] = [b, a];
      }
      lanes.push({
        id: `${r.id}/${j + 1}`,
        name: r.name || 'Straße',
        road: r.id,
        idx: j + 1,
        n: strips.length,
        w: Math.round(st.width * 100) / 100,
        kind: st.type === 'bike' ? 'rad' : st.type === 'bus' ? 'bus' : 'kfz',
        pts: line,
        from: a,
        to: b,
        turn: st.turn,
      });
    });
  }

  // Rückschnitt an Kreuzungen
  for (const node of Object.keys(deg).filter((k) => deg[k] >= 3)) {
    const at = roads.filter((r) => r.nodes!.a === node || r.nodes!.b === node);
    for (const r of at) {
      const others = Math.max(...at.filter((x) => x !== r).map((x) => halfW[x.id] ?? 0));
      const d = Math.max(3, Math.min(others + 0.5 * (halfW[r.id] ?? 0) + 1, 0.45 * roadLen[r.id]));
      for (const l of lanes.filter((x) => x.road === r.id)) {
        if (l.from === node) l.pts = trimStart(l.pts, d);
        if (l.to === node) l.pts = trimEnd(l.pts, d);
      }
    }
  }
  // kurze Endstücke weg
  for (const l of lanes) {
    while (l.pts.length > 2 && dist(l.pts[l.pts.length - 1], l.pts[l.pts.length - 2]) < 3) l.pts.splice(l.pts.length - 2, 1);
    while (l.pts.length > 2 && dist(l.pts[1], l.pts[0]) < 3) l.pts.splice(1, 1);
  }

  // Durchgangsknoten: Streifen verbinden, übrige fädeln ein
  const knots: Doc['knots'] = {};
  let kn = 0;
  const newK = (p: P, on?: { lane: string; s: number }) => {
    const id = 'k' + ++kn;
    knots[id] = { id, p: [p[0], p[1]], ...(on ? { on } : {}) };
    return id;
  };
  const central = (l: Raw) => Math.min(...l.pts.map((p) => dist(p, center)));
  const drops: Raw[] = [];
  for (const node of Object.keys(deg).filter((k) => deg[k] === 2)) {
    const ending = lanes.filter((l) => l.to === node), starting = lanes.filter((l) => l.from === node);
    const used = new Set<Raw>();
    for (const E of ending) {
      let best: Raw | null = null, bd = 4;
      const dE = nrm(sub(E.pts[E.pts.length - 1], E.pts[E.pts.length - 2]));
      for (const X of starting) {
        if (used.has(X) || X === E || X.kind !== E.kind) continue;
        // nicht umkehren (Gegenrichtung an der Ecke)
        if (dot(dE, nrm(sub(X.pts[1], X.pts[0]))) < -0.2) continue;
        const d = dist(E.pts[E.pts.length - 1], X.pts[0]);
        if (d < bd) {
          bd = d;
          best = X;
        }
      }
      if (!best) {
        drops.push(E);
        continue;
      }
      used.add(best);
      const m: P = [(E.pts[E.pts.length - 1][0] + best.pts[0][0]) / 2, (E.pts[E.pts.length - 1][1] + best.pts[0][1]) / 2];
      if (central(best) < central(E)) Object.assign(E, { name: best.name, road: best.road, idx: best.idx, n: best.n, w: best.w, kind: best.kind });
      E.turn = best.turn;
      E.pts = [...E.pts.slice(0, -1), m, ...best.pts.slice(1)];
      E.to = best.to;
      lanes = lanes.filter((x) => x !== best);
    }
  }
  const hostOf = new Map<Raw, Raw>();
  for (const l of drops) {
    const q = l.pts[l.pts.length - 1];
    const dl = nrm(sub(q, l.pts[l.pts.length - 2]));
    let host: Raw | null = null, hd = 4.5, hs = 0;
    for (const h of lanes) {
      if (h === l || h.kind !== l.kind || hostOf.get(h) === l) continue;
      const pr = rawProject(h.pts, q);
      const ah = rawAt(h.pts, Math.min(pr.s + 1, plen(h.pts))), bh = rawAt(h.pts, Math.max(pr.s - 1, 0));
      if (dot(dl, nrm(sub(ah, bh))) < 0.5) continue;
      if (pr.d < hd) {
        hd = pr.d;
        hs = pr.s;
        host = h;
      }
    }
    if (!host) continue;
    hostOf.set(l, host);
    const s2 = Math.min(hs + 14, plen(host.pts) - 1);
    const p = rawAt(host.pts, s2);
    l.pts = [...l.pts, p];
    l.b = newK(p, { lane: host.id, s: s2 });
  }

  // Verbindungen in Kreuzungen (einmalig)
  const knotAtEnd = (l: Raw, end: 'a' | 'b') => (l[end] ??= newK(end === 'a' ? l.pts[0] : l.pts[l.pts.length - 1]));
  const conns: Raw[] = [];
  const has = (turn: string | undefined, m: string) => !!turn && (turn === 'all' || turn.split('-').includes(m));
  const lat = (p: P, d: P, o: P) => dot(sub(p, o), [-d[1], d[0]]);
  for (const node of Object.keys(deg).filter((k) => deg[k] >= 3)) {
    if (dist(nodePos[node], center) > radius - 18) continue;
    const ins = lanes.filter((l) => l.to === node && l.kind !== 'rad'), outs = lanes.filter((l) => l.from === node && l.kind !== 'rad');
    for (const A of new Set(ins.map((l) => l.road)))
      for (const B of new Set(outs.map((l) => l.road))) {
        if (A === B) continue;
        const ia = ins.filter((l) => l.road === A), ob = outs.filter((l) => l.road === B);
        const dIn = nrm(sub(ia[0].pts[ia[0].pts.length - 1], ia[0].pts[ia[0].pts.length - 2]));
        const dOut = nrm(sub(ob[0].pts[1], ob[0].pts[0]));
        const th = (Math.atan2(dIn[0] * dOut[1] - dIn[1] * dOut[0], dot(dIn, dOut)) * 180) / Math.PI;
        if (Math.abs(th) > 150) continue;
        const mv = Math.abs(th) <= 40 ? 'straight' : th > 0 ? 'left' : 'right';
        const o = nodePos[node];
        const inS = ia.slice().sort((x, y) => lat(y.pts[y.pts.length - 1], dIn, o) - lat(x.pts[x.pts.length - 1], dIn, o));
        const outS = ob.slice().sort((x, y) => lat(y.pts[0], dOut, o) - lat(x.pts[0], dOut, o));
        const tagged = inS.some((l) => l.turn);
        const ok = tagged ? inS.filter((l) => has(l.turn, mv)) : mv === 'straight' ? inS : mv === 'left' ? [inS[0]] : [inS[inS.length - 1]];
        const k = Math.min(ok.length, outS.length);
        for (let j = 0; j < k; j++) {
          const [x, y] = mv === 'right' ? [ok[ok.length - 1 - j], outS[outS.length - 1 - j]] : [ok[j], outS[j]];
          const a = knotAtEnd(x, 'b'), b = knotAtEnd(y, 'a');
          conns.push({
            id: 'v' + (conns.length + 1),
            name: x.name === y.name ? `${x.name} (Verbindung)` : `${x.name} → ${y.name}`,
            road: 'conn',
            idx: 1,
            n: 1,
            w: x.w,
            kind: x.kind,
            pts: [knots[a].p, knots[b].p],
            from: node,
            to: node,
            a,
            b,
            conn: true,
          });
        }
      }
  }

  // auf den Kreis zuschneiden
  const inside = (p: P) => dist(p, center) <= radius;
  const cutAt = (p: P, q: P): P => {
    const [a, b] = inside(p) ? [p, q] : [q, p];
    let lo = 0, hi = 1;
    for (let i = 0; i < 40; i++) {
      const m = (lo + hi) / 2;
      if (inside([a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m])) lo = m;
      else hi = m;
    }
    return [a[0] + (b[0] - a[0]) * lo, a[1] + (b[1] - a[1]) * lo];
  };
  function clip(l: Raw): P[] | null {
    const runs: P[][] = [];
    let cur: P[] = [];
    l.pts.forEach((p, i) => {
      if (inside(p)) {
        if (!cur.length && i > 0) cur.push(cutAt(l.pts[i - 1], p));
        cur.push(p);
      } else if (cur.length) {
        cur.push(cutAt(l.pts[i - 1], p));
        runs.push(cur);
        cur = [];
      }
    });
    if (cur.length) runs.push(cur);
    if (!runs.length) return null;
    const docked = runs.find((r) => (l.a && r[0] === l.pts[0]) || (l.b && r[r.length - 1] === l.pts[l.pts.length - 1]));
    const best = docked ?? runs.sort((x, y) => plen(y) - plen(x))[0];
    return plen(best) > 2 ? best : null;
  }

  const doc: Doc = { lanes: {}, knots: {} };
  const idMap: Record<string, string> = {};
  let ln = 0;
  for (const l of [...lanes, ...conns]) {
    const pts = l.conn ? l.pts : clip(l);
    if (!pts) continue;
    const id = l.conn ? l.id : 's' + ++ln;
    idMap[l.id] = id;
    const out: Lane = { id, name: l.name, road: l.road, idx: l.idx, n: l.n, w: l.w, kind: l.kind, pts: l.conn ? pts.map((p): P => [p[0], p[1]]) : cleanPts(pts) };
    if (l.conn) out.conn = true;
    if (l.a && pts[0] === l.pts[0]) out.a = l.a;
    if (l.b && pts[pts.length - 1] === l.pts[l.pts.length - 1]) out.b = l.b;
    doc.lanes[id] = out;
  }
  for (const k of Object.values(knots)) {
    if (k.on) {
      const host = idMap[k.on.lane];
      if (!host || !doc.lanes[host]) continue;
      // Lage neu messen, Anfang kann abgeschnitten sein
      k.on = { lane: host, s: rawProject(doc.lanes[host].pts, k.p).s };
    }
    doc.knots[k.id] = k;
  }
  S.seq = 1000;
  setDoc(doc);

  return { lanes: Object.keys(S.lanes).length };
}
