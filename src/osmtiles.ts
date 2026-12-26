/** Kachel-Import: Kacheln sammeln, umrechnen, nahtlos ins Netz übernehmen (ohne DOM) */
import { localProjection, type Vec } from './geometry';
import { uid, type ArmRole, type JunctionSettings, type LngLat, type Road } from './model';
import { absorbRoads, armKey, corridorPoints, corridorsAt, fractionNear, fractionOfVertex, healNode, splitCorridor, touchNode, type Corridor, type Net } from './core/net';
import { tidyImport } from './core/tidy';
import { bboxOf, osmToRoads, tileBox, TILE_MARGIN, type BBox, type Grid, type OsmData, type OsmImport, type TileId } from './osm';

const keyOf = (p: LngLat) => `${p[0].toFixed(8)},${p[1].toFixed(8)}`;

// ---- Kacheln eines Bereichs ---------------------------------------------------

const insideRing = (ring: LngLat[], [x, y]: LngLat) => {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};

const segsCross = (a: LngLat, b: LngLat, c: LngLat, d: LngLat) => {
  const o = (p: LngLat, q: LngLat, r: LngLat) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
};

/** Berührt das Lasso das Rechteck? */
function touches(ring: LngLat[], [w, s, e, n]: BBox): boolean {
  if (ring.some(([x, y]) => x >= w && x <= e && y >= s && y <= n)) return true;
  const corners: LngLat[] = [[w, s], [e, s], [e, n], [w, n]];
  if (corners.some((c) => insideRing(ring, c))) return true;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) for (let k = 0; k < 4; k++) if (segsCross(ring[j], ring[i], corners[k], corners[(k + 1) % 4])) return true;
  return false;
}

/** Kacheln am Lasso, von der Mitte nach außen */
export function tilesFor(ring: LngLat[], grid: Grid, clip?: LngLat[] | null): TileId[] {
  const [w, s, e, n] = bboxOf(ring);
  const out: TileId[] = [];
  // außerhalb der Grenze: nicht laden
  for (let i = Math.floor(w / grid.dLon); i * grid.dLon <= e; i++)
    for (let j = Math.floor(s / grid.dLat); j * grid.dLat <= n; j++) if (touches(ring, tileBox(grid, [i, j])) && (!clip || touches(clip, tileBox(grid, [i, j])))) out.push([i, j]);
  const c: Vec = [(w + e) / 2 / grid.dLon - 0.5, (s + n) / 2 / grid.dLat - 0.5];
  return out.sort((x, y) => Math.hypot(x[0] - c[0], x[1] - c[1]) - Math.hypot(y[0] - c[0], y[1] - c[1]) || x[0] - y[0] || x[1] - y[1]);
}

// ---- Kacheln sammeln und umrechnen ------------------------------------------------

const tk = (t: TileId) => `${t[0]},${t[1]}`;
type El = { type: string; id: number; tags?: Record<string, string>; nodes?: number[] };

/** Rohdaten sammeln, je Kachel das Umfeld rechnen, nur Endgültiges ausgeben */
export class TileAssembler {
  private nodes = new Map<number, El>();
  private ways = new Map<number, El>();
  private tileWays = new Map<string, number[]>();
  private tileTagged = new Map<string, number[]>();
  private loaded = new Set<string>();
  private done = new Set<string>();
  private area: Set<string>;

  constructor(
    private ring: LngLat[],
    private grid: Grid,
    tiles: TileId[],
    private reach = 2,
    private clip: LngLat[] | null = null,
  ) {
    this.area = new Set(tiles.map(tk));
  }

  /** Rohdaten einer Kachel aufnehmen und umrechnen */
  add(t: TileId, data: OsmData): OsmImport {
    const ways: number[] = [], tagged: number[] = [];
    for (const e of data.elements as El[]) {
      if (e.type === 'node') {
        const old = this.nodes.get(e.id);
        if (!old || (e.tags && !old.tags)) this.nodes.set(e.id, e);
        if (e.tags) tagged.push(e.id);
      } else if (e.type === 'way') {
        if (!this.ways.has(e.id) || e.tags) this.ways.set(e.id, e);
        ways.push(e.id);
      }
    }
    this.tileWays.set(tk(t), ways);
    this.tileTagged.set(tk(t), tagged);
    this.loaded.add(tk(t));
    const win: TileId[] = [];
    for (const k of this.loaded) {
      const [i, j] = k.split(',').map(Number);
      if (Math.abs(i - t[0]) <= this.reach && Math.abs(j - t[1]) <= this.reach) win.push([i, j]);
    }
    return this.run(win, this.covered(win));
  }

  /** Zum Schluss: alles am Stück, der Rest (nicht an fehlenden Kacheln) */
  finish(): OsmImport {
    const all = [...this.loaded].map((k) => k.split(',').map(Number) as TileId);
    return this.run(all, this.covered(all));
  }

  get loadedCount() {
    return this.loaded.size;
  }

  /** Bereich ganz in geladenen Kacheln des Umfelds? */
  private covered(win: TileId[]) {
    const g = this.grid;
    const inWin = new Set(win.map(tk));
    return ([w, s, e, n]: BBox) => {
      for (let i = Math.floor(w / g.dLon); i <= Math.floor(e / g.dLon); i++)
        for (let j = Math.floor(s / g.dLat); j <= Math.floor(n / g.dLat); j++) {
          if (!this.area.has(tk([i, j])) || inWin.has(tk([i, j]))) continue;
          const r = tileBox(g, [i, j]);
          const part: BBox = [Math.max(w, r[0]), Math.max(s, r[1]), Math.min(e, r[2]), Math.min(n, r[3])];
          let ok = false;
          for (let di = -1; di <= 1 && !ok; di++)
            for (let dj = -1; dj <= 1 && !ok; dj++) {
              if (!inWin.has(tk([i + di, j + dj]))) continue;
              const m = tileBox(g, [i + di, j + dj], TILE_MARGIN);
              ok = part[0] >= m[0] && part[1] >= m[1] && part[2] <= m[2] && part[3] <= m[3];
            }
          if (!ok) return false;
        }
      return true;
    };
  }

  private run(win: TileId[], final: (dep: BBox) => boolean): OsmImport {
    const wayIds = new Set<number>(), tagged = new Set<number>();
    for (const t of win) {
      for (const id of this.tileWays.get(tk(t)) ?? []) wayIds.add(id);
      for (const id of this.tileTagged.get(tk(t)) ?? []) tagged.add(id);
    }
    const nodeIds = new Set(tagged);
    const elements: El[] = [];
    for (const id of wayIds) {
      const w = this.ways.get(id)!;
      elements.push(w);
      for (const n of w.nodes ?? []) nodeIds.add(n);
    }
    for (const id of nodeIds) {
      const n = this.nodes.get(id);
      if (n) elements.push(n);
    }
    const res = osmToRoads({ elements }, this.ring, { grid: this.grid, final, skip: this.done, ...(this.clip ? { clip: this.clip } : {}) });
    for (const k of res.keys ?? []) this.done.add(k);
    return res;
  }
}

// ---- Übernahme ins Netz ---------------------------------------------------------

/** Wissen über alle Kacheln eines Imports */
export interface ImportSession {
  /** Vorfahrt je Knotenschlüssel nach Armrichtung */
  arms: Map<string, { deg: number; role?: ArmRole; inb?: boolean; stop?: number }[]>;
  /** Nahtstellen an Kachelgrenzen (Knotenschlüssel) */
  seams: Set<string>;
  /** übernommene Straßenzüge */
  ids: Set<string>;
}

export const newSession = (): ImportSession => ({ arms: new Map(), seams: new Set(), ids: new Set() });

/** Gitter über die Straßenzüge für Nähe-Suche */
function corridorIndex(net: Net, origin: LngLat) {
  const proj = localProjection(origin);
  const CELL = 50;
  const cells = new Map<string, Set<string>>();
  const lines = new Map<string, Vec[]>();
  for (const c of Object.values(net.corridors)) {
    const q = corridorPoints(net, c).map(proj.fwd);
    lines.set(c.id, q);
    for (let i = 1; i < q.length; i++) {
      const [a, b] = [q[i - 1], q[i]];
      for (let x = Math.floor(Math.min(a[0], b[0]) / CELL); x <= Math.floor(Math.max(a[0], b[0]) / CELL); x++)
        for (let y = Math.floor(Math.min(a[1], b[1]) / CELL); y <= Math.floor(Math.max(a[1], b[1]) / CELL); y++) {
          const k = `${x},${y}`;
          const s = cells.get(k);
          if (s) s.add(c.id);
          else cells.set(k, new Set([c.id]));
        }
    }
  }
  /** Abstand des Punkts zum Straßenzug (m) */
  const distTo = (cid: string, p: Vec) => {
    const q = lines.get(cid)!;
    let best = Infinity;
    for (let i = 1; i < q.length; i++) {
      const [a, b] = [q[i - 1], q[i]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]));
    }
    return best;
  };
  /** Straßenzüge, die p näher als `tol` Meter kommen */
  const near = (ll: LngLat, tol: number): string[] => {
    const p = proj.fwd(ll);
    const out = new Set<string>();
    for (let x = Math.floor((p[0] - tol) / CELL); x <= Math.floor((p[0] + tol) / CELL); x++)
      for (let y = Math.floor((p[1] - tol) / CELL); y <= Math.floor((p[1] + tol) / CELL); y++) for (const id of cells.get(`${x},${y}`) ?? []) if (net.corridors[id] && distTo(id, p) < tol) out.add(id);
    return [...out];
  };
  /** Abstand eines Punkts zu einem Straßenzug (m) */
  const distToId = (cid: string, ll: LngLat) => distTo(cid, proj.fwd(ll));
  return { near, proj, distToId };
}

/** Straßenzug an einem Stützpunkt teilen */
function splitAtShape(net: Net, cid: string, k: string): { node: string; parts: string[] } {
  const c = net.corridors[cid];
  const pts = corridorPoints(net, c);
  const v = c.shape.findIndex((q) => keyOf(q) === k) + 1;
  const pos = pts[v];
  const [a, b] = [c.a, c.b];
  const node = splitCorridor(net, cid, fractionOfVertex(pts, v));
  // zu nah am Ende: der vorhandene Endknoten gilt
  if (node === a || node === b) return { node, parts: [cid] };
  net.nodes[node].pos = [pos[0], pos[1]];
  const same = (q: LngLat) => Math.abs(q[0] - pos[0]) < 1e-9 && Math.abs(q[1] - pos[1]) < 1e-9;
  if (c.shape.length && same(c.shape[c.shape.length - 1])) c.shape.pop();
  const second = corridorsAt(net, node).find((x) => x.id !== cid)!;
  if (second.shape.length && same(second.shape[0])) second.shape.shift();
  return { node, parts: [cid, second.id] };
}

/** Straßen an vorhandenen Knoten teilen */
function splitAtNodes(roads: Road[], nodeAt: Map<string, string>): Road[] {
  const out: Road[] = [];
  for (const r of roads) {
    let s = 0;
    // Inneres einer Brücke bzw. eines Tunnels bleibt ohne Knoten
    const lifted = (i: number) => !!r.structures?.some((x) => x.layer !== 0 && x.from < i && i < x.to);
    for (let i = 1; i < r.points.length; i++) {
      if (i < r.points.length - 1 && (!nodeAt.has(keyOf(r.points[i])) || lifted(i))) continue;
      const first = s === 0, last = i === r.points.length - 1;
      const osm = r.osm ? { ...(first && r.osm.a ? { a: r.osm.a } : {}), ...(last && r.osm.b ? { b: r.osm.b } : {}), ...(r.osm.ways ? { ways: r.osm.ways } : {}) } : undefined;
      const ends = r.ends && ((first && r.ends.a) || (last && r.ends.b)) ? { ...(first && r.ends.a ? { a: r.ends.a } : {}), ...(last && r.ends.b ? { b: r.ends.b } : {}) } : undefined;
      const structures = r.structures?.filter((x) => x.to > s && x.from < i).map((x) => ({ ...x, from: Math.max(x.from, s) - s, to: Math.min(x.to, i) - s }));
      const { structures: _drop, ends: _e, ...rest } = r;
      out.push({ ...rest, id: first && last ? r.id : uid(), points: r.points.slice(s, i + 1), profile: first ? r.profile : r.profile.map((x) => ({ ...x, id: uid() })), ...(osm ? { osm } : {}), ...(ends ? { ends } : {}), ...(structures?.length ? { structures } : {}) });
      s = i;
    }
  }
  return out;
}

/** Vor dem Übernehmen: Dubletten weg, an gemeinsamen Punkten teilen */
/** Nacharbeit verschiebt oder entfernt Stücke höchstens so weit neben dem Bestand (m) */
const TIDY_REACH = 25;

/** `own`: Straßenzüge dieses Imports (nur dort gilt die genaue Kachel-Logik) */
export function prepareTile(net: Net, res: OsmImport, own?: Set<string>): { roads: Road[]; changed: Set<string>; touched: Set<string>; seams: string[] } {
  const changed = new Set<string>(), touched = new Set<string>();
  if (!res.roads.length || !Object.keys(net.corridors).length) return { roads: res.roads, changed, touched, seams: [] };
  const idx = corridorIndex(net, res.roads[0].points[0]);
  const nodeAt = new Map(Object.values(net.nodes).map((n) => [keyOf(n.pos), n.id]));
  const onSame = (p: LngLat, name: string) => idx.near(p, 1.0).some((id) => net.corridors[id].name === name);
  /** früher übernommen und nachgearbeitet: OSM-Wege liegen an einem Straßenzug in der Nähe */
  const byWay = (p: LngLat, ways: number[]) => idx.near(p, TIDY_REACH).some((id) => !own?.has(id) && net.corridors[id].osm?.some((w) => ways.includes(w)));
  const degree = new Map<string, number>();
  for (const c of Object.values(net.corridors)) for (const k of [c.a, c.b]) degree.set(k, (degree.get(k) ?? 0) + 1);
  /** setzt an einer offenen Naht fort (Kachelgrenze zu früher geladenen Teilen) */
  const seamKeys = new Set(res.seams ?? []);
  const continues = (r: Road) => [r.points[0], r.points[r.points.length - 1]].some((p) => seamKeys.has(keyOf(p)) && degree.get(nodeAt.get(keyOf(p)) ?? '') === 1);
  const covered = (r: Road) => {
    const probes: LngLat[] = [...r.points];
    for (let i = 1; i < r.points.length; i++) probes.push([(r.points[i - 1][0] + r.points[i][0]) / 2, (r.points[i - 1][1] + r.points[i][1]) / 2]);
    const ways = continues(r) ? [] : (r.osm?.ways ?? []);
    return probes.every((p) => onSame(p, r.name) || (ways.length > 0 && byWay(p, ways)));
  };
  // halb vorhanden (früherer Import mit anderem Rand): am freien Ende des vorhandenen kürzen
  const docked: string[] = [];
  const trim = (r: Road): Road | null => {
    const q = r.points.map(idx.proj.fwd);
    const cum = [0];
    for (let i = 1; i < q.length; i++) cum.push(cum[i - 1] + Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]));
    const L = cum[cum.length - 1];
    const at = (s: number): LngLat => {
      let i = 1;
      while (i < q.length - 1 && cum[i] < s) i++;
      const t = Math.max(0, Math.min(1, (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
      return idx.proj.inv([q[i - 1][0] + (q[i][0] - q[i - 1][0]) * t, q[i - 1][1] + (q[i][1] - q[i - 1][1]) * t]);
    };
    let from = 0, to = L;
    let first: string | null = null, last: string | null = null;
    for (const cid of new Set(r.points.flatMap((p) => idx.near(p, 1.5)))) {
      const c = net.corridors[cid];
      if (c.name !== r.name) continue;
      for (const nid of [c.a, c.b]) {
        if (degree.get(nid) !== 1) continue;
        // Lage des freien Endes auf der neuen Straße
        const e = idx.proj.fwd(net.nodes[nid].pos);
        let best = { d: Infinity, s: 0 };
        for (let i = 1; i < q.length; i++) {
          const [a, b] = [q[i - 1], q[i]];
          const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1e-9;
          const t = Math.max(0, Math.min(1, ((e[0] - a[0]) * dx + (e[1] - a[1]) * dy) / (l * l)));
          const d = Math.hypot(a[0] + t * dx - e[0], a[1] + t * dy - e[1]);
          if (d < best.d) best = { d, s: cum[i - 1] + t * l };
        }
        if (best.d > 1.5) continue;
        // freies Ende am Anfang bzw. Ende der neuen Straße (Rand fast auf der Kachelnaht): andocken
        if (best.s < 1 || best.s > L - 1) {
          const start = best.s < 1;
          // nur an früheren Importen; genau gleiche Punkte verbindet schon der Knoten
          if (own?.has(cid) || best.d < 0.01 || L < 4 || idx.distToId(cid, at(start ? 2 : L - 2)) < 1) continue;
          // nur als Fortsetzung: Ende vor der Straße, Bestand läuft in gleicher Richtung darauf zu
          const [u, v] = start ? [q[0], q[1]] : [q[q.length - 1], q[q.length - 2]];
          const lu = Math.hypot(v[0] - u[0], v[1] - u[1]) || 1e-9;
          const along = ((e[0] - u[0]) * (v[0] - u[0]) + (e[1] - u[1]) * (v[1] - u[1])) / lu;
          const cp = corridorPoints(net, c).map(idx.proj.fwd);
          const [p0, p1] = c.a === nid ? [cp[0], cp[1]] : [cp[cp.length - 1], cp[cp.length - 2]];
          const lp = Math.hypot(p0[0] - p1[0], p0[1] - p1[1]) || 1e-9;
          const cos = ((p0[0] - p1[0]) * (v[0] - u[0]) + (p0[1] - p1[1]) * (v[1] - u[1])) / (lp * lu);
          if (along > 0.05 || cos < 0.9) continue;
          if (start && !first) first = nid;
          else if (!start && !last) last = nid;
          continue;
        }
        // auf welcher Seite läuft der vorhandene Straßenzug mit?
        const [b, a] = [idx.distToId(cid, at(best.s - 2)) < 1, idx.distToId(cid, at(best.s + 2)) < 1];
        if (b && !a && best.s > from) (from = best.s), (first = nid);
        else if (a && !b && best.s < to) (to = best.s), (last = nid);
      }
    }
    if (!first && !last) return r;
    // ganz vorhanden: entfällt
    if (to - from < 1) return null;
    const pts: LngLat[] = [first ? net.nodes[first].pos : r.points[0]];
    r.points.forEach((p, i) => i > 0 && i < r.points.length - 1 && cum[i] > from + 0.5 && cum[i] < to - 0.5 && pts.push(p));
    pts.push(last ? net.nodes[last].pos : r.points[r.points.length - 1]);
    for (const n of [first, last]) if (n) docked.push(keyOf(net.nodes[n].pos));
    const osm = r.osm ? { ...(!first && r.osm.a ? { a: r.osm.a } : {}), ...(!last && r.osm.b ? { b: r.osm.b } : {}), ...(r.osm.ways ? { ways: r.osm.ways } : {}) } : undefined;
    const ends = r.ends ? { ...(!first && r.ends.a ? { a: r.ends.a } : {}), ...(!last && r.ends.b ? { b: r.ends.b } : {}) } : undefined;
    const { ends: _e, ...rest } = r;
    return { ...rest, points: pts.map((p) => [p[0], p[1]] as LngLat), ...(osm ? { osm } : {}), ...(ends && (ends.a || ends.b) ? { ends } : {}) };
  };
  // freies Ende des Bestands auf der Straße: kürzen statt als vorhanden verwerfen
  const fresh = splitAtNodes(res.roads, nodeAt)
    .map((r) => {
      const t = trim(r);
      return t !== r || !covered(r) ? t : null;
    })
    .filter((r): r is Road => !!r);
  const split = (cid: string, k: string) => {
    const { node, parts } = splitAtShape(net, cid, k);
    nodeAt.set(k, node);
    for (const id of parts) {
      changed.add(id);
      touched.add(net.corridors[id].a).add(net.corridors[id].b);
    }
    return parts;
  };

  // gemeinsame Punkte, die im Netz Stützpunkte sind: dort teilen
  const want = new Set(fresh.flatMap((r) => r.points.map(keyOf)));
  const shapeAt = new Map<string, string>();
  for (const c of Object.values(net.corridors)) for (const q of c.shape) if (want.has(keyOf(q))) shapeAt.set(keyOf(q), c.id);
  for (const [k, cid] of shapeAt) {
    if (nodeAt.has(k) || !net.corridors[cid]) continue;
    const parts = split(cid, k);
    // übrige Stützpunkte gehören jetzt Teil zwei
    if (parts[1]) for (const q of net.corridors[parts[1]].shape) if (shapeAt.has(keyOf(q))) shapeAt.set(keyOf(q), parts[1]);
  }
  // Naht knapp neben dem Straßenzug: dort teilen
  const seams = new Set(res.seams ?? []);
  for (const r of fresh)
    for (const end of [r.points[0], r.points[r.points.length - 1]]) {
      const k = keyOf(end);
      if (!seams.has(k) || nodeAt.has(k)) continue;
      const hit = idx.near(end, 0.05).find((id) => net.corridors[id]);
      if (!hit) continue;
      const node = splitCorridor(net, hit, fractionNear(net, hit, end));
      net.nodes[node].pos = [end[0], end[1]];
      nodeAt.set(k, node);
      for (const c of corridorsAt(net, node)) changed.add(c.id), touched.add(c.a).add(c.b);
    }

  // neue Straßen, die durch einen vorhandenen Knoten laufen, dort teilen
  return { roads: splitAtNodes(fresh, nodeAt), changed, touched, seams: docked };
}

/** Nach dem Übernehmen: Nähte schließen, Vorfahrt setzen */
export function finishTile(net: Net, res: OsmImport, session: ImportSession, touched = new Set<string>(), docked: string[] = []): Set<string> {
  const changed = new Set<string>();
  for (const [k, list] of Object.entries(res.arms ?? {})) session.arms.set(k, list);
  for (const k of res.seams ?? []) session.seams.add(k);
  const nodeAt = new Map(Object.values(net.nodes).map((n) => [keyOf(n.pos), n.id]));
  const strict = new Set(docked);
  for (const k of [...(res.seams ?? []), ...docked]) {
    const id = nodeAt.get(k);
    if (!id || !net.nodes[id]) continue;
    const pair = corridorsAt(net, id);
    if (pair.length !== 2) continue;
    // angedockt: nur bei ganz gleichem Querschnitt samt Pfeilen
    if (strict.has(k) && !sameAtNode(pair[0], pair[1], id)) continue;
    const ways = [...new Set(pair.flatMap((c) => c.osm ?? []))];
    const ends = pair.flatMap((c) => [c.a, c.b]).filter((n) => n !== id);
    const pos = net.nodes[id].pos;
    if (!healNode(net, id)) continue;
    // übriger Straßenzug trägt beide Wege
    const keep = net.corridors[pair.find((c) => net.corridors[c.id])!.id];
    if (ways.length) keep.osm = ways;
    if (pair.some((c) => session.ids.has(c.id))) session.ids.add(keep.id);
    // Naht liegt auf der Geraden: entfällt
    const pts = corridorPoints(net, keep);
    const i = pts.findIndex((q) => q[0] === pos[0] && q[1] === pos[1]);
    if (i > 0 && i < pts.length - 1) {
      const proj = localProjection(pos);
      const [a, b] = [proj.fwd(pts[i - 1]), proj.fwd(pts[i + 1])];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (l > 0 && Math.abs(a[0] * b[1] - a[1] * b[0]) / l < 0.05) keep.shape.splice(i - 1, 1);
    }
    for (const c of pair) changed.add(c.id);
    for (const n of ends) touched.add(n);
  }
  for (const k of Object.keys(res.arms ?? {})) {
    const id = nodeAt.get(k);
    if (id) touched.add(id);
  }
  for (const id of touched) if (net.nodes[id]) applyRoles(net, id, session);
  return changed;
}

/** Querschnitte zweier Straßenzüge am gemeinsamen Knoten gleich (samt Pfeilen und Linien)? */
function sameAtNode(x: Corridor, y: Corridor, id: string): boolean {
  const at = (c: Corridor) => {
    const p = c.b === id ? c.cross[c.cross.length - 1].profile : c.cross[0].profile;
    // in Richtung vom Knoten weg
    const q = c.b === id ? p.slice().reverse().map((s) => ({ ...s, dir: -s.dir })) : p;
    return JSON.stringify(q.map((s) => [s.type, s.width.toFixed(2), s.dir, s.turn, s.planting, s.parkAngle, s.lineRight]));
  };
  // gegenläufig: der eine kommt an, der andere geht weg
  const [a, b] = [at(x), at(y)];
  const flip = (sig: string) => JSON.stringify((JSON.parse(sig) as unknown[][]).reverse().map((s) => [s[0], s[1], -(s[2] as number), ...s.slice(3)]));
  return a === flip(b);
}

/** Vorfahrt je Arm nach gleicher Richtung */
function applyRoles(net: Net, nodeId: string, session: ImportSession) {
  const n = net.nodes[nodeId];
  const st: JunctionSettings | undefined = n?.junction;
  if (!st || st.kind !== 'cross') return;
  const list = session.arms.get(keyOf(n.pos));
  if (!list) return;
  const proj = localProjection(n.pos);
  const roles: Record<string, ArmRole> = {};
  const stops: Record<string, number> = {};
  for (const c of corridorsAt(net, nodeId)) {
    const pts = corridorPoints(net, c);
    for (const end of ['a', 'b'] as const) {
      if (c[end] !== nodeId) continue;
      const next = end === 'a' ? pts[1] : pts[pts.length - 2];
      const q = proj.fwd(next);
      const deg = (Math.atan2(q[1], q[0]) * 180) / Math.PI;
      // Zufahrt (Streifen zum Knoten hin) zuerst passend zuordnen
      const prof = end === 'a' ? c.cross[0].profile : c.cross[c.cross.length - 1].profile;
      const inb = prof.some((s) => (s.type === 'drive' || s.type === 'bus') && s.dir === (end === 'a' ? -1 : 1));
      let best: { d: number; role?: ArmRole; stop?: number } | null = null;
      for (const x of list) {
        const d = Math.abs(((x.deg - deg + 540) % 360) - 180) + (x.inb === undefined || x.inb === inb ? 0 : 30);
        if (d < 35 && (!best || d < best.d)) best = { d, role: x.role, stop: x.stop };
      }
      if (best?.role) roles[armKey(c.id, end)] = best.role;
      if (best?.stop !== undefined) stops[armKey(c.id, end)] = best.stop;
    }
  }
  const hasRoles = Object.keys(roles).length > 0, hasStops = Object.keys(stops).length > 0;
  if (JSON.stringify(st.roles ?? {}) === JSON.stringify(roles) && JSON.stringify(st.stopAt ?? {}) === JSON.stringify(stops)) return;
  touchNode(net, nodeId);
  if (hasRoles || st.roles) st.roles = roles;
  if (hasStops) st.stopAt = stops;
  else delete st.stopAt;
}

/** ohne OSM-Wege: absorbRoads würde Teile verwerfen */
export function withoutWays(roads: Road[]): Road[] {
  return roads.map((r) => {
    if (!r.osm?.ways) return r;
    const { ways: _w, ...ends } = r.osm;
    return { ...r, osm: ends };
  });
}

export function restoreWays(net: Net, roads: Road[], ids: string[]) {
  const byId = new Map(roads.map((r) => [r.id, r.osm?.ways]));
  for (const id of ids) {
    const ways = byId.get(id.replace(/-\d+$/, ''));
    if (ways?.length && net.corridors[id]) net.corridors[id].osm = ways.slice();
  }
}

/** Kachel ganz übernehmen; liefert neue Straßenzüge und Zahl der geänderten */
export function mergeTile(net: Net, res: OsmImport, session: ImportSession): { ids: string[]; changed: number } {
  const { roads, changed, touched, seams } = prepareTile(net, res, session.ids);
  const ids = roads.length ? absorbRoads(net, { roads: withoutWays(roads), junctions: res.junctions as Record<string, JunctionSettings> }) : [];
  restoreWays(net, roads, ids);
  const healed = finishTile(net, res, session, touched, seams);
  for (const id of ids) session.ids.add(id);
  return { ids, changed: changed.size + healed.size };
}

/** Nacharbeit nach dem Import; offene Nähte bleiben für Nachbarkacheln */
export function tidyTiles(net: Net, session: ImportSession): string[] {
  const ids = [...session.ids].filter((id) => net.corridors[id]);
  if (!ids.length) return [];
  return tidyImport(net, ids, (nodeId) => session.seams.has(keyOf(net.nodes[nodeId].pos)));
}
