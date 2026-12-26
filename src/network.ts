/**
 * Spurnetz für Simulation und SUMO-Export: Kanten je Fahrtrichtung mit Spuren, Knoten mit
 * Regelung und Verbindungen zwischen Spuren (aus dem Kreuzungseditor bzw. automatisch).
 * Alle Koordinaten in Metern in einer gemeinsamen lokalen Projektion.
 */
import { localProjection, offsetPolyline, type Vec } from './geometry';
import type { JunctionInfo } from './junction';
import { controlOf, defaultJunction, leftEdge, nodeControlOf, type SignRole, type Control, type EndRole, type JunctionKind, type LngLat, type Project, type RoadClass, type StripType } from './model';
import { networkGraph } from './render';
import { endRoleOf, estimateRoadClass, nearBoxEdge, type EndWhy } from './simdemand';

export type LaneClass = 'car' | 'bike' | 'tram' | 'ped';

export interface LaneDef {
  /** SUMO-Index: 0 = rechte Spur */
  index: number;
  stripId: string;
  type: StripType;
  cls: LaneClass;
  width: number;
  /** Mittellinie der Spur in Fahrtrichtung (m) */
  shape: Vec[];
  length: number;
}

export interface EdgeDef {
  id: string;
  segId: string;
  roadId: string;
  from: string;
  to: string;
  forward: boolean;
  /** Bezugslinie für SUMO (linker Rand der linken Spur, Spuren liegen rechts davon) */
  shape: Vec[];
  lanes: LaneDef[];
  /** zulässige Geschwindigkeit (m/s) */
  speed: number;
  /** Ebene: 0 = Gelände, Brücke > 0, Tunnel < 0 */
  level: number;
  /** für Kfz gesperrt (Durchfahrtsperre), Rad frei */
  noCar?: boolean;
  /** Straßenart; clsEst = aus dem Querschnitt geschätzt */
  cls?: RoadClass;
  clsEst?: boolean;
  /** DTV der Straße (Kfz/24 h) und Zählstelle */
  dtv?: number;
  svz?: string;
}

export interface NodeDef {
  id: string;
  key: string;
  pos: Vec;
  kind: 'junction' | 'pass' | 'end';
  control: Control;
  junctionKind: JunctionKind;
  /** Kreisverkehr: Radius der Mittellinie der Kreisfahrbahn (m) */
  ring?: number;
  /** Ebene, wenn alle Kanten dort auf derselben liegen (sonst 0) */
  level: number;
  /** offenes Ende: Zufahrt am Netzrand oder Sackgasse, mit Grund */
  end?: { role: EndRole; why: EndWhy };
  /** Teil einer Kreuzungsanlage: Schlüssel des Knotens, der ihr Signalprogramm trägt */
  anlage?: string;
  /** Anlage (am tragenden Knoten): Zufahrten, deren Wege sich kreuzen */
  clash?: [string, string][];
  /** Anlage: Äste derselben Zufahrt hinter einer Aufteilung (gleiche Phasen) */
  bundle?: string[][];
}

export interface ConnDef {
  from: string;
  fromLane: number;
  to: string;
  toLane: number;
  /** Fahrweg durch den Knoten (m); fehlt bei automatisch erzeugten Übergängen */
  pts?: Vec[];
  /** aus dem Kreuzungseditor (true) oder automatisch ergänzt */
  explicit: boolean;
  /** Haltlinie auf der Zufahrtsspur (vor der Querung); fehlt = Beginn des Fahrwegs */
  stop?: Vec;
  /** Vorfahrt der Zufahrt (Vorfahrt per Schild, Allweg-Stopp) */
  role?: SignRole;
  /** Zufahrt ohne Ampel an einem Ampelknoten */
  unsignalled?: boolean;
  /** innerhalb einer Kreuzungsanlage: ohne Haltlinie, Signal und Schild */
  free?: boolean;
  /** übersprungene kurze Spur vor bzw. hinter dem Knoten (Fahrweg folgt ihr; nur beim Aufbau) */
  viaIn?: LaneDef;
  viaOut?: LaneDef;
  /** Mittelteil auf den Verbindungsstücken eines Bereichs (nur beim Aufbau) */
  mid?: Vec[];
}

export interface Network {
  nodes: Map<string, NodeDef>;
  edges: EdgeDef[];
  conns: ConnDef[];
  toLocal: (p: LngLat) => Vec;
  toLngLat: (p: Vec) => LngLat;
}

const CLASS: Partial<Record<StripType, LaneClass>> = { drive: 'car', bus: 'car', bike: 'bike', tram: 'tram', sidewalk: 'ped' };
const length = (pts: Vec[]) => pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);

export function buildNetwork(project: Project, junctionInfo: Map<string, JunctionInfo> = new Map()): Network {
  const { segments } = networkGraph(project.roads);
  const origin = project.roads[0]?.points[0] ?? [0, 0];
  const proj = localProjection(origin);
  const nodes = new Map<string, NodeDef>();
  const edges: EdgeDef[] = [];
  const conns: ConnDef[] = [];

  // Kreuzungsbereich aus mehreren Knoten: ein Knoten in der Mitte, Verbindungsstücke entfallen
  const areaOf = new Map<string, JunctionInfo>();
  const inner = new Set<string>();
  for (const info of junctionInfo.values()) {
    if (info.nodes.length < 2) continue;
    for (const m of info.nodes) areaOf.set(m, info);
    for (const id of info.inner) inner.add(id);
  }
  const node = (key0: string, at0: LngLat) => {
    const area = areaOf.get(key0);
    const [key, at] = area ? [area.key, area.center] : [key0, at0];
    let n = nodes.get(key);
    if (!n) {
      const st = { ...defaultJunction(), ...project.junctions?.[key] };
      const kind = key.startsWith('end:') ? 'end' : key.startsWith('sec:') || key.startsWith('ev:') || key.startsWith('st:') ? 'pass' : 'junction';
      n = { id: `n${nodes.size}`, key, pos: proj.fwd(at), kind, control: controlOf(st), junctionKind: st.kind, level: 0 };
      if (kind === 'junction' && st.kind !== 'cross') n.ring = st.rbRadius - st.rbLane / 2;
      nodes.set(key, n);
    }
    return n;
  };

  /** Kante je Segment und Richtung */
  const edgeOf = new Map<string, EdgeDef>();
  // Straßenart je Straße (geschätzt über alle Abschnitte)
  const clsOf = new Map<string, { cls: RoadClass; est: boolean }>();
  for (const r of project.roads)
    clsOf.set(r.id, r.cls ? { cls: r.cls, est: false } : { cls: estimateRoadClass([r.profile, ...(r.sections ?? []).map((x) => x.profile)], r.speed), est: true });
  segments.forEach((seg, si) => {
    if (inner.has(seg.id)) return;
    const center = seg.center.map(proj.fwd);
    const a = node(seg.start, seg.center[0]);
    const b = node(seg.end, seg.center[seg.center.length - 1]);
    let left = leftEdge(seg.profile);
    const placed = seg.profile.map((s) => {
      const p = { s, l: left, r: left - s.width };
      left -= s.width;
      return p;
    });
    const speedKmh = seg.road.speed ?? 50;
    for (const forward of [true, false]) {
      const dir = forward ? 1 : -1;
      // Spuren dieser Richtung; Gehweg am rechten Rand dieser Richtung
      const lanesLR = placed.filter((p) => CLASS[p.s.type] && CLASS[p.s.type] !== 'ped' && p.s.dir === dir);
      if (!lanesLR.some((p) => CLASS[p.s.type] === 'car' || CLASS[p.s.type] === 'bike' || CLASS[p.s.type] === 'tram')) continue;
      const sidewalk = forward ? placed[placed.length - 1] : placed[0];
      const withWalk = sidewalk?.s.type === 'sidewalk' ? [...(forward ? lanesLR : []), sidewalk, ...(forward ? [] : lanesLR)] : lanesLR;
      // in Fahrtrichtung von links nach rechts; SUMO zählt von rechts
      const ordered = forward ? withWalk : withWalk.slice().reverse();
      const lanes: LaneDef[] = ordered
        .slice()
        .reverse()
        .map((p, index) => {
          let shape = offsetPolyline(center, (p.l + p.r) / 2);
          if (!forward) shape = shape.slice().reverse();
          return { index, stripId: p.s.id, type: p.s.type, cls: CLASS[p.s.type]!, width: p.s.width, shape, length: length(shape) };
        });
      const leftEdge = forward ? ordered[0].l : -ordered[0].r;
      let ref = offsetPolyline(center, forward ? leftEdge : -leftEdge);
      if (!forward) ref = ref.slice().reverse();
      const e: EdgeDef = {
        id: `e${si}${forward ? 'f' : 'b'}`,
        segId: seg.id,
        roadId: seg.road.id,
        from: (forward ? a : b).id,
        to: (forward ? b : a).id,
        forward,
        shape: ref,
        lanes,
        speed: speedKmh / 3.6,
        level: seg.level,
        ...(seg.noCar ? { noCar: true } : {}),
      };
      const rc = clsOf.get(seg.road.id);
      if (rc) e.cls = rc.cls;
      if (rc?.est) e.clsEst = true;
      if (seg.road.dtv) e.dtv = seg.road.dtv;
      if (seg.road.svz) e.svz = seg.road.svz;
      edges.push(e);
      edgeOf.set(`${seg.id}|${forward ? 'f' : 'b'}`, e);
    }
  });

  // Knoten, an denen nur zwei Straßenstücke zusammentreffen, sind Übergänge — keine Kreuzung
  const degree = new Map<string, number>();
  for (const s of segments) if (!inner.has(s.id)) for (const k of [s.start, s.end]) if (k) degree.set(areaOf.get(k)?.key ?? k, (degree.get(areaOf.get(k)?.key ?? k) ?? 0) + 1);
  for (const n of nodes.values()) if (n.kind === 'junction' && (degree.get(n.key) ?? 0) <= 2) n.kind = 'pass';
  // Ebene der Knoten: alle anliegenden Kanten gleich (Kreuzung auf der Brücke), sonst Gelände
  const levels = new Map<string, Set<number>>();
  for (const e of edges) for (const k of [e.from, e.to]) (levels.get(k) ?? levels.set(k, new Set()).get(k)!).add(e.level);
  for (const n of nodes.values()) {
    const l = levels.get(n.id);
    n.level = l && l.size === 1 ? [...l][0] : 0;
  }

  // ---- offene Enden: Zufahrt oder Sackgasse ----
  {
    let box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const n of nodes.values()) box = [Math.min(box[0], n.pos[0]), Math.min(box[1], n.pos[1]), Math.max(box[2], n.pos[0]), Math.max(box[3], n.pos[1])];
    const segById = new Map(segments.map((s) => [s.id, s]));
    for (const n of nodes.values()) {
      if (n.kind !== 'end') continue;
      const m = n.key.match(/^end:(.*):([ab])$/);
      const seg = m && segById.get(m[1]);
      if (!seg) continue;
      const side = m[2] as 'a' | 'b';
      const r = seg.road;
      const mark = r.ends?.[side];
      n.end = endRoleOf({
        user: mark?.role,
        cut: mark?.cut,
        osmNode: !!r.osm?.[side],
        fromOsm: !!r.osm?.ways?.length,
        cls: clsOf.get(r.id)?.cls ?? 'residential',
        nearEdge: nearBoxEdge(n.pos, box),
      });
    }
  }

  // ---- Verbindungen aus dem Kreuzungseditor ----
  /** Arm-ID `Straßenzug:a|b`: a = Straßenzug beginnt am Knoten */
  const segIndex = new Map<string, (typeof segments)[number]>();
  for (const s of [...segments].reverse()) segIndex.set(`${s.road.id}|a|${s.start}`, s).set(`${s.road.id}|b|${s.end}`, s);
  const segAt = (key: string, armId: string) => {
    const i = armId.lastIndexOf(':');
    const [roadId, side] = [armId.slice(0, i), armId.slice(i + 1)];
    return segIndex.get(`${roadId}|${side === 'a' ? 'a' : 'b'}|${key}`);
  };
  const handled = new Set<string>();
  for (const [key, info] of junctionInfo) {
    // Knoten eines Bereichs teilen dieselben Daten: einmal je Bereich
    if (!info.links.length || key !== info.key) continue;
    handled.add(key);
    const nodeOf = new Map(info.arms.map((a) => [a.armId, a.node]));
    // Regelung des Knotens aus den Armen (teilweise signalisiert)
    const nd = nodes.get(key);
    if (nd && nd.junctionKind === 'cross') nd.control = nodeControlOf({ ...defaultJunction(), ...project.junctions?.[key] }, info.arms.map((a) => a.rule ?? 'rbl'));
    if (nd && info.anlage) nd.anlage = info.anlage.key;
    for (const link of info.links) {
      const inL = info.lanes.find((l) => l.id === link.from && l.kind === 'in');
      const outL = info.lanes.find((l) => l.id === link.to && l.kind === 'out');
      if (!inL || !outL) continue;
      const sIn = segAt(nodeOf.get(inL.armId) ?? key, inL.armId), sOut = segAt(nodeOf.get(outL.armId) ?? key, outL.armId);
      if (!sIn || !sOut) continue;
      // Zufahrt am Arm „a“ fährt gegen die Zeichenrichtung zum Knoten, Ausfahrt am Arm „a“ mit ihr
      const eIn = edgeOf.get(`${sIn.id}|${inL.armId.endsWith(':a') ? 'b' : 'f'}`);
      const eOut = edgeOf.get(`${sOut.id}|${outL.armId.endsWith(':a') ? 'f' : 'b'}`);
      const li = eIn?.lanes.find((l) => l.stripId === link.from);
      const lo = eOut?.lanes.find((l) => l.stripId === link.to);
      if (!eIn || !eOut || !li || !lo) continue;
      const arm = info.arms.find((a) => a.armId === inL.armId);
      const role = arm?.role;
      const free = !!arm?.free;
      const unsig = free || (nd?.control === 'signals' && arm?.rule !== undefined && arm.rule !== 'signal');
      conns.push({ from: eIn.id, fromLane: li.index, to: eOut.id, toLane: lo.index, pts: link.pts.map(proj.fwd), explicit: true, ...(free ? { free: true } : { stop: inL.stop && proj.fwd(inL.stop) }), ...(role && !free ? { role } : {}), ...(unsig ? { unsignalled: true } : {}), ...(link.mid ? { mid: link.mid.map(proj.fwd) } : {}) });
    }
  }

  // ---- übrige Knoten: alle Weiterfahrten ohne Wenden, Spuren gleicher Art nach Lage zuordnen ----
  const insOf = new Map<string, EdgeDef[]>(), outsOf = new Map<string, EdgeDef[]>();
  for (const e of edges) {
    (insOf.get(e.to) ?? insOf.set(e.to, []).get(e.to)!).push(e);
    (outsOf.get(e.from) ?? outsOf.set(e.from, []).get(e.from)!).push(e);
  }
  const keyOfId = new Map([...nodes.values()].map((n) => [n.id, n.key]));
  for (const n of nodes.values()) {
    if (n.kind === 'end' || handled.has(n.key)) continue;
    const ins = insOf.get(n.id) ?? [], outs = outsOf.get(n.id) ?? [];
    for (const ei of ins) {
      for (const eo of outs) {
        if (eo.segId === ei.segId) continue; // kein Wenden
        for (const cls of ['car', 'bike', 'tram'] as LaneClass[]) {
          const li = ei.lanes.filter((l) => l.cls === cls), lo = eo.lanes.filter((l) => l.cls === cls);
          if (!li.length || !lo.length) continue;
          const gap = (a: LaneDef, q: LaneDef) => Math.hypot(q.shape[0][0] - a.shape[a.shape.length - 1][0], q.shape[0][1] - a.shape[a.shape.length - 1][1]);
          const near = li.map((l) => lo.reduce((b, q, k) => (gap(l, q) < gap(l, lo[b]) ? k : b), 0));
          // Aufweitung: nie zwei Spuren auf eine, Versatz mit dem kürzesten Weg
          let shift = -1;
          if (n.kind === 'pass' && lo.length >= li.length && new Set(near).size < near.length) {
            let best = Infinity;
            for (let k = 0; k + li.length <= lo.length; k++) {
              const cost = li.reduce((s, l, i) => s + gap(l, lo[i + k]), 0);
              if (cost < best) (best = cost), (shift = k);
            }
          }
          li.forEach((l, i) => {
            const p0 = l.shape[l.shape.length - 1];
            // Übergang: Spur zur nächstliegenden Spur (Spur für Spur), sonst nach Lage verteilt
            let j = Math.min(lo.length - 1, Math.round((i * (lo.length - 1)) / Math.max(1, li.length - 1)));
            if (n.kind === 'pass') j = shift >= 0 ? i + shift : near[i];
            const p1 = lo[j].shape[0];
            // Kreisverkehr: Straßenbahn quert die Insel, alle anderen fahren auf der Kreisfahrbahn
            const ring =
              n.junctionKind !== 'cross' && n.kind === 'junction' && cls !== 'tram'
                ? ringPath(n, l.shape, lo[j].shape, project.junctions?.[n.key])
                : null;
            conns.push({ from: ei.id, fromLane: l.index, to: eo.id, toLane: lo[j].index, pts: ring ?? [p0, p1], explicit: !!ring });
          });
          // Aufweitung vor einer Kreuzung: neue Spur von der Nachbarspur aus befahrbar (Gabel)
          if (n.kind === 'pass' && cls === 'car' && nodes.get(keyOfId.get(eo.to) ?? '')?.kind === 'junction') {
            const fed = new Set(conns.filter((c) => c.from === ei.id && c.to === eo.id).map((c) => c.toLane));
            for (const q of lo) {
              if (fed.has(q.index) || q.type === 'bus') continue;
              const p1 = q.shape[0];
              const d = (l: LaneDef) => Math.hypot(l.shape[l.shape.length - 1][0] - p1[0], l.shape[l.shape.length - 1][1] - p1[1]);
              const l = li.reduce((b, x) => (d(x) < d(b) ? x : b), li[0]);
              if (d(l) <= 1.3 * q.width) conns.push({ from: ei.id, fromLane: l.index, to: eo.id, toLane: q.index, pts: [l.shape[l.shape.length - 1], p1], explicit: false });
            }
          }
        }
      }
    }
  }
  trimKinks(edges, nodes, conns);
  rerootShortExits(edges, nodes, conns);
  rerootShortArms(edges, nodes, conns);
  blendPasses(edges, nodes, conns);
  // nicht befahrbare Flächen je Knoten (Fahrwege weichen ihnen aus)
  const walls = new Map<string, Wall[]>();
  for (const info of junctionInfo.values()) {
    const n = nodes.get(info.key);
    if (n && info.walls?.length && !walls.has(n.id)) walls.set(n.id, info.walls.map((r) => wallOf(r.map(proj.fwd))));
  }
  fitToLanes(edges, nodes, conns, walls);
  anlagen(edges, nodes, conns);
  return { nodes, edges, conns, toLocal: proj.fwd, toLngLat: proj.inv };
}

/**
 * Kreuzungsanlagen: der tragende Knoten bekommt die Ampel, sobald eine Zufahrt der Anlage eine
 * hat, und die Paare von Zufahrten, deren Wege durch die Anlage sich kreuzen oder zusammenlaufen
 * (für die Phasen des gemeinsamen Signalprogramms).
 */
function anlagen(edges: EdgeDef[], nodes: Map<string, NodeDef>, conns: ConnDef[]) {
  const nodeById = new Map([...nodes.values()].map((n) => [n.id, n]));
  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const lead = (n: NodeDef | undefined) => (n?.anlage ? nodes.get(n.anlage) : undefined);
  const nodeOf = (c: ConnDef) => connNodeOf(nodeById, edgeById.get(c.from)!, edgeById.get(c.to)!);
  const byFrom = new Map<string, ConnDef[]>();
  for (const c of conns) (byFrom.get(c.from) ?? byFrom.set(c.from, []).get(c.from)!).push(c);
  /** Zufahrten je Anlage (signalisiert) */
  const entries = new Map<NodeDef, Set<string>>();
  for (const c of conns) {
    if (c.unsignalled || !edgeById.has(c.from) || !edgeById.has(c.to)) continue;
    const L = lead(nodeOf(c));
    if (!L) continue;
    (entries.get(L) ?? entries.set(L, new Set()).get(L)!).add(c.from);
  }
  const carLen = (e: EdgeDef) => e.lanes.find((l) => l.cls === 'car')?.length ?? 0;
  const dirAt = (pts: Vec[], atEnd: boolean) => {
    const [a, b] = atEnd ? [pts[pts.length - 2], pts[pts.length - 1]] : [pts[0], pts[1]];
    return Math.atan2(b[1] - a[1], b[0] - a[0]);
  };
  for (const [L, ins] of entries) {
    if (L.junctionKind === 'cross') L.control = 'signals';
    // Weg je Zufahrt und Ausfahrt der Anlage: kürzester ohne Kehre; Fahrwege und innere Spuren
    const paths = new Map<string, Vec[][]>();
    for (const e0 of ins) {
      const dist = new Map<string, number>([[e0, 0]]);
      const via = new Map<string, ConnDef[]>();
      const prev = new Map<string, string>();
      const open = [e0];
      while (open.length) {
        open.sort((a, b) => dist.get(b)! - dist.get(a)!);
        const id = open.pop()!;
        const e = edgeById.get(id)!;
        // Ausfahrt der Anlage: Ende des Wegs
        if (id !== e0 && lead(nodeById.get(e.to)) !== L) continue;
        const byTo = new Map<string, ConnDef[]>();
        for (const c of byFrom.get(id) ?? []) {
          if (!edgeById.has(c.to) || lead(nodeOf(c)) !== L || !c.pts || c.pts.length < 2) continue;
          let turn = Math.abs(dirAt(c.pts, true) - dirAt(c.pts, false));
          if (turn > Math.PI) turn = 2 * Math.PI - turn;
          if (turn > (150 * Math.PI) / 180) continue;
          (byTo.get(c.to) ?? byTo.set(c.to, []).get(c.to)!).push(c);
        }
        for (const [to, cs] of byTo) {
          const d = dist.get(id)! + carLen(e) + length(cs[0].pts!);
          if (d >= (dist.get(to) ?? Infinity)) continue;
          if (!dist.has(to)) open.push(to);
          dist.set(to, d);
          via.set(to, cs);
          prev.set(to, id);
        }
      }
      const lines: Vec[][] = [];
      const used = new Set<string>();
      const h0 = edgeById.get(e0)!.lanes.find((l) => l.cls === 'car' && l.shape.length >= 2);
      for (const id of dist.keys()) {
        if (id === e0 || lead(nodeById.get(edgeById.get(id)!.to)) === L) continue;
        // keine Kehre durch die Anlage
        const h1 = edgeById.get(id)!.lanes.find((l) => l.cls === 'car' && l.shape.length >= 2);
        if (h0 && h1) {
          let turn = Math.abs(dirAt(h0.shape, true) - dirAt(h1.shape, false));
          if (turn > Math.PI) turn = 2 * Math.PI - turn;
          if (turn > (150 * Math.PI) / 180) continue;
        }
        for (let t: string | undefined = id; t && t !== e0 && !used.has(t); t = prev.get(t)) {
          used.add(t);
          for (const c of via.get(t)!) lines.push(c.pts!);
          const f = edgeById.get(prev.get(t)!)!;
          const mid = f.lanes.find((l) => l.cls === 'car' && l.shape.length >= 2);
          if (f.id !== e0 && mid) lines.push(mid.shape);
        }
      }
      paths.set(e0, lines);
    }
    const ids = [...ins].sort();
    // Äste hinter einer Aufteilung in der Anlage: gehören zur Zufahrt davor
    const group = new Map<string, string[]>();
    for (const id of ids) {
      const e = edgeById.get(id)!;
      const ups = lead(nodeById.get(e.from)) === L ? edges.filter((x) => x.to === e.from && x.lanes.some((l) => l.cls === 'car')) : [];
      const k = ups.length === 1 ? ups[0].id : id;
      (group.get(k) ?? group.set(k, []).get(k)!).push(id);
    }
    L.bundle = [...group.values()].filter((g) => g.length > 1);
    const same = new Map([...group.values()].flatMap((g) => g.map((id) => [id, g[0]] as const)));
    const clash: [string, string][] = [];
    for (let i = 0; i < ids.length; i++)
      for (let j = i + 1; j < ids.length; j++) {
        if (same.get(ids[i]) === same.get(ids[j])) continue;
        const a = paths.get(ids[i])!, b = paths.get(ids[j])!;
        if (a.some((p) => b.some((q) => crossing(p, q)))) clash.push([ids[i], ids[j]]);
      }
    L.clash = clash;
  }
}

/** Knoten einer Verbindung (wie connNode in simsignal.ts) */
function connNodeOf(nodes: Map<string, NodeDef>, from: EdgeDef, to: EdgeDef): NodeDef {
  const a = nodes.get(from.to)!;
  if (a.kind === 'junction') return a;
  const b = nodes.get(to.from);
  return b?.kind === 'junction' ? b : a;
}

/** Punkt einer Polylinie bei Bogenlänge s, mit Richtung */
function poseAt(pts: Vec[], s: number): { p: Vec; t: Vec } {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < 1e-9) continue;
    if (acc + l >= s || i === pts.length - 1) {
      const u = Math.max(0, Math.min(1, (s - acc) / l));
      return { p: [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u], t: [(b[0] - a[0]) / l, (b[1] - a[1]) / l] };
    }
    acc += l;
  }
  const p = pts[pts.length - 1] ?? [0, 0];
  return { p, t: [1, 0] };
}

/** Bogenlänge des nächsten Punkts auf der Polylinie */
function sOn(pts: Vec[], q: Vec): number {
  let best = 0, bd = Infinity, acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const l = Math.sqrt(l2);
    if (l2 > 1e-12) {
      const u = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2));
      const d = Math.hypot(a[0] + dx * u - q[0], a[1] + dy * u - q[1]);
      if (d < bd) [bd, best] = [d, acc + u * l];
    }
    acc += l;
  }
  return best;
}

/** Polylinie zwischen den Bogenlängen s0 und s1 */
function cutLine(pts: Vec[], s0: number, s1: number): Vec[] {
  const out: Vec[] = [poseAt(pts, s0).p];
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    acc += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (acc > s0 + 1e-6 && acc < s1 - 1e-6) out.push(pts[i]);
  }
  out.push(poseAt(pts, s1).p);
  return out;
}

/** kubische Bézier von A nach B mit Griffen h1 (in Richtung ta) und h2 (gegen tb) */
function cubic(A: Vec, ta: Vec, h1: number, B: Vec, tb: Vec, h2: number, n: number): Vec[] {
  const p1: Vec = [A[0] + ta[0] * h1, A[1] + ta[1] * h1], p2: Vec = [B[0] - tb[0] * h2, B[1] - tb[1] * h2];
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = i / n, v = 1 - t;
    return [v * v * v * A[0] + 3 * v * v * t * p1[0] + 3 * v * t * t * p2[0] + t * t * t * B[0], v * v * v * A[1] + 3 * v * v * t * p1[1] + 3 * v * t * t * p2[1] + t * t * t * B[1]] as Vec;
  });
}

/** Zielradius beim Abbiegen (m): rechts eng am Bord, links weiter */
const TURN_R = { right: 8, left: 12 };

/**
 * Glatte Kurve von A (Richtung ta) nach B (Richtung tb). Abbiegen: Gerade, Bogen, Gerade — der
 * Bogen so eng wie üblich, damit der Weg nicht über die Ecke schneidet. Sonst kubische Bézier
 * mit Griffen von einem Drittel des Abstands (Spurversatz, geradeaus).
 */
export function laneCurve(A: Vec, ta: Vec, B: Vec, tb: Vec, rs = 1, hs = 1 / 3): Vec[] {
  const dist = Math.hypot(B[0] - A[0], B[1] - A[1]);
  if (dist < 0.05) return [A, B];
  const cos = Math.max(-1, Math.min(1, ta[0] * tb[0] + ta[1] * tb[1]));
  const theta = Math.acos(cos);
  const den = ta[0] * tb[1] - ta[1] * tb[0];
  if (theta > 15 * (Math.PI / 180) && theta < 170 * (Math.PI / 180) && Math.abs(den) > 1e-6) {
    // Schnitt der Fahrlinien: A + u·ta = B − w·tb
    const dx = B[0] - A[0], dy = B[1] - A[1];
    const u = (dx * tb[1] - dy * tb[0]) / den, w = (ta[0] * dy - ta[1] * dx) / den;
    if (u > 0.5 && w > 0.5) {
      const half = Math.tan(theta / 2);
      const T = Math.min(u, w, (den < 0 ? TURN_R.right : TURN_R.left) * rs * half);
      const A1: Vec = [A[0] + ta[0] * (u - T), A[1] + ta[1] * (u - T)], B1: Vec = [B[0] - tb[0] * (w - T), B[1] - tb[1] * (w - T)];
      const k = ((4 / 3) * Math.tan(theta / 4)) / half;
      const line = (p: Vec, q: Vec) => {
        const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
        const m = Math.ceil(l);
        return Array.from({ length: m }, (_, i) => [p[0] + ((q[0] - p[0]) * i) / m, p[1] + ((q[1] - p[1]) * i) / m] as Vec);
      };
      const arc = cubic(A1, ta, T * k, B1, tb, T * k, Math.max(8, Math.min(32, Math.ceil(T * theta * 2))));
      // ohne doppelte Punkte (Gerade der Länge 0)
      const out: Vec[] = [];
      for (const p of [...line(A, A1), ...arc, ...line(B1, B).slice(1), B]) {
        const q = out[out.length - 1];
        if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.05) out.push(p);
      }
      out[out.length - 1] = B;
      return out;
    }
  }
  const h = dist * hs;
  return cubic(A, ta, h, B, tb, h, Math.max(12, Math.min(40, Math.ceil(dist * 2))));
}

/** Ausweichbögen: Radius- und Grifffaktor */
const CURVE_TRIES: [number, number][] = [[0.6, 0.25], [0.4, 0.2], [1.5, 0.45], [2.2, 0.55], [0.25, 0.15]];

interface Wall {
  r: Vec[];
  bb: [number, number, number, number];
}
function wallOf(r: Vec[]): Wall {
  const bb: Wall['bb'] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of r) (bb[0] = Math.min(bb[0], x)), (bb[1] = Math.min(bb[1], y)), (bb[2] = Math.max(bb[2], x)), (bb[3] = Math.max(bb[3], y));
  return { r, bb };
}
function inRing([x, y]: Vec, r: Vec[]): boolean {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
/** Länge (m) eines Wegs über nicht befahrbaren Flächen */
function wallHit(pts: Vec[], ws: Wall[]): number {
  const L = length(pts);
  let hit = 0;
  for (let s = 1; s < L - 1; s += 0.25) {
    const p = poseAt(pts, s).p;
    if (ws.some((w) => p[0] >= w.bb[0] && p[0] <= w.bb[2] && p[1] >= w.bb[1] && p[1] <= w.bb[3] && inRing(p, w.r))) hit += 0.25;
  }
  return hit;
}

/** Summe der Richtungsänderungen entlang der Linie (Grad) */
function turning(pts: Vec[]): number {
  let sum = 0;
  for (let i = 2; i < pts.length; i++) {
    const u = [pts[i - 1][0] - pts[i - 2][0], pts[i - 1][1] - pts[i - 2][1]], v = [pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]];
    const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
    if (lu > 1e-3 && lv > 1e-3) sum += Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv))));
  }
  return (sum * 180) / Math.PI;
}

/**
 * Fahrwege durch Kreuzungen beginnen auf der Zufahrtsspur und enden auf der Zielspur, jeweils in
 * Spurrichtung (Spur und Fahrweg sind eine Linie).
 */
function fitToLanes(edges: EdgeDef[], nodes: Map<string, NodeDef>, conns: ConnDef[], walls = new Map<string, Wall[]>()) {
  // Kreisverkehr: Weg auf der Kreisfahrbahn bleibt (ringPath)
  const ring = new Set([...nodes.values()].filter((n) => n.ring && n.kind === 'junction').map((n) => n.id));
  const toOf = new Map(edges.map((e) => [e.id, e.to]));
  const laneOf = new Map<string, LaneDef>();
  for (const e of edges) for (const l of e.lanes) laneOf.set(`${e.id}|${l.index}`, l);
  const fit: { c: ConnDef; li: LaneDef; lo: LaneDef; s0: number; s1: number }[] = [];
  for (const c of conns) {
    const li = laneOf.get(`${c.from}|${c.fromLane}`), lo = laneOf.get(`${c.to}|${c.toLane}`);
    if (!li || !lo || li.shape.length < 2 || lo.shape.length < 2 || !c.explicit || !c.pts || c.pts.length < 2 || ring.has(toOf.get(c.from) ?? '')) continue;
    fit.push({ c, li, lo, s0: sOn(li.shape, c.pts[0]), s1: sOn(lo.shape, c.pts[c.pts.length - 1]) });
  }
  // Spuren bleiben ganz (Spurwechsel und Folgefahrt rechnen mit parallelen Spuren); die Anzeige
  // zeichnet sie nur bis zum Abzweig
  const kehre = new Set<ConnDef>();
  /** Bögen je Fahrweg zum Entflechten */
  const shaped: { f: (typeof fit)[number]; make: (rs: number, hs: number) => Vec[]; ws?: Wall[] }[] = [];
  const left = new Map<LaneDef, number>();
  for (const f of fit) left.set(f.li, (left.get(f.li) ?? 0) + 1);
  for (const f of fit) {
    const { s0, s1 } = f;
    const A = poseAt(f.li.shape, Math.max(0, Math.min(f.li.length, s0))), B = poseAt(f.lo.shape, Math.max(0, Math.min(f.lo.length, s1)));
    // übersprungene kurze Spur: erst ihr entlang bis zum Kreuzungsrand, dann der Bogen
    let head: Vec[] = [], tail: Vec[] = [];
    let [P, Q] = [A, B];
    if (f.c.viaIn && f.c.viaIn.shape.length >= 2) {
      const v = f.c.viaIn.shape, sv = sOn(v, f.c.pts![0]);
      // Versatz zur Zufahrtsspur über die kurze Spur auslaufen lassen
      const raw = cutLine(v, 0, sv), g: Vec = [A.p[0] - raw[0][0], A.p[1] - raw[0][1]];
      let acc = 0;
      head = raw.map((p, i) => {
        if (i) acc += Math.hypot(p[0] - raw[i - 1][0], p[1] - raw[i - 1][1]);
        const w = 1 - Math.min(1, acc / Math.max(sv, 0.1));
        return [p[0] + g[0] * w * w * (3 - 2 * w), p[1] + g[1] * w * w * (3 - 2 * w)] as Vec;
      });
      P = poseAt(v, sv);
    }
    if (f.c.viaOut && f.c.viaOut.shape.length >= 2) {
      const v = f.c.viaOut.shape, sv = sOn(v, f.c.pts![f.c.pts!.length - 1]);
      const raw = cutLine(v, sv, length(v)), g: Vec = [B.p[0] - raw[raw.length - 1][0], B.p[1] - raw[raw.length - 1][1]];
      const L = Math.max(length(raw), 0.1);
      let acc = 0;
      tail = raw.map((p, i) => {
        if (i) acc += Math.hypot(p[0] - raw[i - 1][0], p[1] - raw[i - 1][1]);
        // letzter Punkt auf der Zielspur
        const w = i === raw.length - 1 ? 1 : Math.min(1, acc / L);
        return [p[0] + g[0] * w * w * (3 - 2 * w), p[1] + g[1] * w * w * (3 - 2 * w)] as Vec;
      });
      Q = poseAt(v, sv);
      // Stück leer: Bogen bis zur Zielspur
      if (length(raw) < 0.5 && Math.hypot(B.p[0] - Q.p[0], B.p[1] - Q.p[1]) > 0.5) tail = laneCurve(Q.p, Q.t, B.p, B.t);
    }
    const M = f.c.mid && f.c.mid.length >= 2 ? f.c.mid : null;
    const dirOf = (p: Vec, q: Vec): Vec => {
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      return [(q[0] - p[0]) / l, (q[1] - p[1]) / l];
    };
    const make = (rs: number, hs: number) =>
      M
        ? [...head.slice(0, -1), ...laneCurve(P.p, P.t, M[0], dirOf(M[0], M[1]), rs, hs).slice(0, -1), ...M.slice(0, -1), ...laneCurve(M[M.length - 1], dirOf(M[M.length - 2], M[M.length - 1]), Q.p, Q.t, rs, hs), ...tail.slice(1)]
        : [...head.slice(0, -1), ...laneCurve(P.p, P.t, Q.p, Q.t, rs, hs), ...tail.slice(1)];
    let pts = make(1, 1 / 3);
    // über Gehweg oder Insel: anderer Bogen, der frei bleibt
    const ws = walls.get(toOf.get(f.c.from) ?? '');
    if (ws) {
      let best = wallHit(pts, ws);
      for (const [rs, hs] of CURVE_TRIES) {
        if (best < 0.25) break;
        const q = make(rs, hs), h = wallHit(q, ws);
        if (h < best - 0.25) [pts, best] = [q, h];
      }
    }
    // Kehre oder Schleife: entfällt, wenn die Spur noch anders weiterführt
    if ((A.t[0] * B.t[0] + A.t[1] * B.t[1] < Math.cos((165 * Math.PI) / 180) || turning(pts) > 200) && left.get(f.li)! > 1) {
      kehre.add(f.c);
      left.set(f.li, left.get(f.li)! - 1);
      continue;
    }
    f.c.pts = pts;
    shaped.push({ f, make, ws });
    if (f.c.stop && sOn(f.li.shape, f.c.stop) > s0) f.c.stop = A.p;
  }
  untangle(shaped);
  for (let i = conns.length - 1; i >= 0; i--) if (kehre.has(conns[i])) conns.splice(i, 1);
  for (const c of conns) delete c.viaIn, delete c.viaOut, delete c.mid;
}

/** Wege kreuzen sich (ohne Enden) */
function crossing(P: Vec[], Q: Vec[]): boolean {
  const cp = [0], cq = [0];
  for (let i = 1; i < P.length; i++) cp.push(cp[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
  for (let i = 1; i < Q.length; i++) cq.push(cq[i - 1] + Math.hypot(Q[i][0] - Q[i - 1][0], Q[i][1] - Q[i - 1][1]));
  const [LP, LQ] = [cp[cp.length - 1], cq[cq.length - 1]];
  for (let i = 1; i < P.length; i++)
    for (let j = 1; j < Q.length; j++) {
      const [a, b, c, d] = [P[i - 1], P[i], Q[j - 1], Q[j]];
      const r = [b[0] - a[0], b[1] - a[1]], q = [d[0] - c[0], d[1] - c[1]];
      const den = r[0] * q[1] - r[1] * q[0];
      if (Math.abs(den) < 1e-12) continue;
      const t = ((c[0] - a[0]) * q[1] - (c[1] - a[1]) * q[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
      if (t <= 0 || t >= 1 || u <= 0 || u >= 1) continue;
      const sp = cp[i - 1] + t * (cp[i] - cp[i - 1]), sq = cq[j - 1] + u * (cq[j] - cq[j - 1]);
      if (sp > 1.5 && sp < LP - 1.5 && sq > 1.5 && sq < LQ - 1.5) return true;
    }
  return false;
}

/** kreuzende Wege einer Zufahrt entflechten */
function untangle(list: { f: { c: ConnDef; li: LaneDef }; make: (rs: number, hs: number) => Vec[]; ws?: Wall[] }[]) {
  const byFrom = new Map<string, typeof list>();
  for (const x of list) byFrom.set(x.f.c.from, [...(byFrom.get(x.f.c.from) ?? []), x]);
  const tries: [number, number][] = [[1, 1 / 3], ...CURVE_TRIES];
  for (const group of byFrom.values())
    for (let i = 0; i < group.length; i++)
      for (let j = i + 1; j < group.length; j++) {
        const [X, Y] = [group[i], group[j]];
        if (X.f.li === Y.f.li || !crossing(X.f.c.pts!, Y.f.c.pts!)) continue;
        // nicht mehr über Gehweg als vorher
        let done = false;
        for (const [mov, fix] of [[Y, X], [X, Y]] as const) {
          const before = mov.ws ? wallHit(mov.f.c.pts!, mov.ws) : 0;
          for (const [rs, hs] of tries) {
            const q = mov.make(rs, hs);
            if (crossing(q, fix.f.c.pts!) || (mov.ws && wallHit(q, mov.ws) > before + 0.25) || group.some((o) => o !== mov && o !== fix && o.f.li !== mov.f.li && crossing(q, o.f.c.pts!) && !crossing(mov.f.c.pts!, o.f.c.pts!))) continue;
            mov.f.c.pts = q;
            done = true;
            break;
          }
          if (done) break;
        }
      }
}

/**
 * Übergänge ohne Kreuzung (Querschnittswechsel, Bauwerksgrenze): Sind die Spuren seitlich
 * versetzt, enden sie vor dem Knoten und beginnen dahinter; dazwischen führt ein Fahrweg als
 * S-Kurve (wie die gezeichnete Verziehung). Zusammenführungen regelt die Simulation wie überall.
 */
/** Mindestlänge einer Spur für die Verziehung am Übergang (m) */
const MIN_BLEND = 6;

function blendPasses(edges: EdgeDef[], nodes: Map<string, NodeDef>, conns: ConnDef[]) {
  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const passIds = new Set([...nodes.values()].filter((n) => n.kind === 'pass').map((n) => n.id));
  const laneOf = (e: string, i: number) => edgeById.get(e)?.lanes.find((l) => l.index === i);
  const list: { c: ConnDef; ei: EdgeDef; eo: EdgeDef; li: LaneDef; lo: LaneDef }[] = [];
  const cutEnd = new Set<EdgeDef>(), cutStart = new Set<EdgeDef>();
  const driven = (e: EdgeDef) => e.lanes.filter((l) => l.cls !== 'ped' && l.shape.length >= 2);
  const shortest = (e: EdgeDef) => Math.min(...driven(e).map((l) => l.length));
  for (const c of conns) {
    if (c.explicit) continue;
    const ei = edgeById.get(c.from), eo = edgeById.get(c.to);
    if (!ei || !eo || !passIds.has(ei.to)) continue;
    const li = laneOf(c.from, c.fromLane), lo = laneOf(c.to, c.toLane);
    if (!li || !lo || li.shape.length < 2 || lo.shape.length < 2) continue;
    list.push({ c, ei, eo, li, lo });
    const p = li.shape[li.shape.length - 1], q = lo.shape[0];
    // kurze Kanten nicht: dort reicht der Platz nicht (und die Folgefahrt sieht nicht weit genug)
    if (Math.hypot(q[0] - p[0], q[1] - p[1]) < 0.05) continue;
    if (shortest(ei) >= MIN_BLEND) cutEnd.add(ei);
    if (shortest(eo) >= MIN_BLEND) cutStart.add(eo);
  }
  if (!cutEnd.size && !cutStart.size) return;
  // alle Spuren einer Kante gleich weit kürzen: Nachbarspuren bleiben parallel (Spurwechsel)
  const Z = 8;
  for (const e of cutEnd) {
    const z = Math.min(Z, shortest(e) * 0.25);
    for (const l of driven(e)) (l.shape = cutLine(l.shape, 0, l.length - z)), (l.length = length(l.shape));
  }
  for (const e of cutStart) {
    const z = Math.min(Z, shortest(e) * 0.25);
    for (const l of driven(e)) (l.shape = cutLine(l.shape, z, l.length)), (l.length = length(l.shape));
  }
  for (const { c, ei, eo, li, lo } of list) {
    if (!cutEnd.has(ei) && !cutStart.has(eo)) continue;
    const A = poseAt(li.shape, li.length), B = poseAt(lo.shape, 0);
    c.pts = laneCurve(A.p, A.t, B.p, B.t);
    // Simulation folgt dem Fahrweg (sonst gerade Sehne)
    c.explicit = true;
  }
}

/** Knick am Übergang: überlappende Spuren am Schnitt kürzen */
function trimKinks(edges: EdgeDef[], nodes: Map<string, NodeDef>, conns: ConnDef[]) {
  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const nodeById = new Map([...nodes.values()].map((n) => [n.id, n]));
  const outN = new Map<string, number>(), inN = new Map<string, number>();
  for (const c of conns) {
    outN.set(`${c.from}|${c.fromLane}`, (outN.get(`${c.from}|${c.fromLane}`) ?? 0) + 1);
    inN.set(`${c.to}|${c.toLane}`, (inN.get(`${c.to}|${c.toLane}`) ?? 0) + 1);
  }
  for (const c of conns) {
    if (c.explicit || !c.pts) continue;
    const ei = edgeById.get(c.from), eo = edgeById.get(c.to);
    if (!ei || !eo || nodeById.get(ei.to)?.kind !== 'pass') continue;
    if (outN.get(`${c.from}|${c.fromLane}`) !== 1 || inN.get(`${c.to}|${c.toLane}`) !== 1) continue;
    const li = ei.lanes.find((l) => l.index === c.fromLane), lo = eo.lanes.find((l) => l.index === c.toLane);
    if (!li || !lo || li.shape.length < 2 || lo.shape.length < 2) continue;
    const n = li.shape.length;
    const [a, b] = [li.shape[n - 2], li.shape[n - 1]], [p, q] = [lo.shape[0], lo.shape[1]];
    const la = Math.hypot(b[0] - a[0], b[1] - a[1]), lp = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (la < 0.01 || lp < 0.01) continue;
    const u: Vec = [(b[0] - a[0]) / la, (b[1] - a[1]) / la], w: Vec = [(q[0] - p[0]) / lp, (q[1] - p[1]) / lp];
    // Spuranfang liegt hinter dem Spurende: Überlappung
    if ((p[0] - b[0]) * u[0] + (p[1] - b[1]) * u[1] > -0.05) continue;
    const den = u[0] * w[1] - u[1] * w[0];
    if (Math.abs(den) < 1e-3) continue;
    // Schnitt b + t·u = p + s·w
    const dx = p[0] - b[0], dy = p[1] - b[1];
    const t = (dx * w[1] - dy * w[0]) / den, sw = (dx * u[1] - dy * u[0]) / den;
    if (t > 0 || sw < 0 || -t > la - 0.1 || sw > lp - 0.1) continue;
    const x: Vec = [b[0] + t * u[0], b[1] + t * u[1]];
    li.shape = [...li.shape.slice(0, -1), x];
    li.length = length(li.shape);
    lo.shape = [x, ...lo.shape.slice(1)];
    lo.length = length(lo.shape);
    c.pts = [x, x];
  }
}

/**
 * Kurze Ausfahrtsarme: Endet der Fahrweg durch die Kreuzung erst hinter dem Ende der Ausfahrtsspur
 * (Arm kürzer als der Kreuzungsbereich, dahinter ein Übergang auf eine andere Straße), führt er
 * direkt auf die Spur danach — sonst würde sein Ende auf das Spurende zurückgezogen und der
 * Fahrweg liefe ein Stück rückwärts.
 */
function rerootShortExits(edges: EdgeDef[], nodes: Map<string, NodeDef>, conns: ConnDef[]) {
  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const nodeById = new Map([...nodes.values()].map((n) => [n.id, n]));
  /** Abstand eines Punkts hinter dem Spurende (> 0 = liegt dahinter) */
  const beyond = (shape: Vec[], q: Vec) => {
    const [a, b] = [shape[shape.length - 2], shape[shape.length - 1]];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return ((q[0] - b[0]) * (b[0] - a[0]) + (q[1] - b[1]) * (b[1] - a[1])) / l;
  };
  for (let round = 0; round < 3; round++) {
    let changed = false;
    // automatische Übergänge je Spur (werden hier nicht verändert)
    const autoFrom = new Map<string, ConnDef>();
    for (const f of conns) if (!f.explicit && !autoFrom.has(`${f.from}|${f.fromLane}`)) autoFrom.set(`${f.from}|${f.fromLane}`, f);
    for (const c of conns) {
      if (!c.explicit || !c.pts) continue;
      const e = edgeById.get(c.to);
      const lane = e?.lanes.find((l) => l.index === c.toLane);
      if (!e || !lane || lane.shape.length < 2 || nodeById.get(e.to)?.kind !== 'pass') continue;
      if (beyond(lane.shape, c.pts[c.pts.length - 1]) < 0.5) continue;
      const next = autoFrom.get(`${c.to}|${c.toLane}`);
      if (!next) continue;
      if (!c.viaOut) c.viaOut = lane;
      c.to = next.to;
      c.toLane = next.toLane;
      changed = true;
    }
    if (!changed) break;
  }
}

/**
 * Kurze Kreuzungsarme: Liegen Haltlinie oder Kreuzungsrand schon vor dem Anfang der Zufahrtsspur
 * (Arm kürzer als der Kreuzungsbereich, davor ein Übergang auf eine andere Straße), beginnen die
 * Fahrwege durch die Kreuzung direkt auf der Spur davor. Das Zwischenstück wird übersprungen.
 */
function rerootShortArms(edges: EdgeDef[], nodes: Map<string, NodeDef>, conns: ConnDef[]) {
  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const nodeById = new Map([...nodes.values()].map((n) => [n.id, n]));
  const laneOf = (edge: string, index: number) => edgeById.get(edge)?.lanes.find((l) => l.index === index);
  /** Abstand eines Punkts vor dem Spuranfang (> 0 = liegt davor) */
  const before = (shape: Vec[], q: Vec) => {
    const [a, b] = shape;
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return -((q[0] - a[0]) * (b[0] - a[0]) + (q[1] - a[1]) * (b[1] - a[1])) / l;
  };
  for (let round = 0; round < 3; round++) {
    let changed = false;
    const autoTo = new Map<string, ConnDef[]>();
    for (const f of conns) if (!f.explicit) (autoTo.get(`${f.to}|${f.toLane}`) ?? autoTo.set(`${f.to}|${f.toLane}`, []).get(`${f.to}|${f.toLane}`)!).push(f);
    for (const c of conns.slice()) {
      if (!c.explicit || !c.pts) continue;
      const lane = laneOf(c.from, c.fromLane);
      const e = edgeById.get(c.from);
      if (!lane || !e || nodeById.get(e.from)?.kind !== 'pass') continue;
      const earliest = c.stop ?? c.pts[0];
      if (before(lane.shape, earliest) < 0.5) continue;
      // Zubringer über den Übergang auf diese Spur
      const feeders = autoTo.get(`${c.from}|${c.fromLane}`) ?? [];
      if (!feeders.length) continue;
      conns.splice(conns.indexOf(c), 1);
      for (const f of feeders) conns.push({ ...c, from: f.from, fromLane: f.fromLane, viaIn: c.viaIn ?? lane });
      changed = true;
    }
    // Spuren, die keine Weiterfahrt mehr haben (alles umgeleitet), bekommen keinen Zufluss mehr
    const outCount = new Map<string, number>();
    for (const c of conns) outCount.set(`${c.from}|${c.fromLane}`, (outCount.get(`${c.from}|${c.fromLane}`) ?? 0) + 1);
    for (const f of conns.slice()) {
      if (f.explicit) continue;
      const hasOut = (outCount.get(`${f.to}|${f.toLane}`) ?? 0) > 0;
      const endsAtJunction = nodeById.get(edgeById.get(f.to)?.to ?? '')?.kind === 'junction';
      if (!hasOut && endsAtJunction) {
        conns.splice(conns.indexOf(f), 1);
        outCount.set(`${f.from}|${f.fromLane}`, (outCount.get(`${f.from}|${f.fromLane}`) ?? 1) - 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
}

/**
 * Fahrweg im Kreisverkehr: von der Zufahrt auf die Kreisfahrbahn, gegen den Uhrzeigersinn
 * (Rechtsverkehr) bis zur Ausfahrt. Liegt auf der Mitte der Kreisfahrbahn.
 */
function ringPath(n: NodeDef, inShape: Vec[], outShape: Vec[], st?: { rbRadius?: number; rbLane?: number }): Vec[] {
  const def = defaultJunction();
  const outer = st?.rbRadius ?? def.rbRadius;
  const R = outer - (st?.rbLane ?? def.rbLane) / 2;
  const [cx, cy] = n.pos;
  // Spuren laufen bis zur Knotenmitte: Ein- und Ausfahrpunkt am äußeren Rand der Kreisfahrbahn
  const p0 = edgePoint(inShape.slice().reverse(), n.pos, outer + 1.5);
  const p1 = edgePoint(outShape, n.pos, outer + 1.5);
  const a0 = Math.atan2(p0[1] - cy, p0[0] - cx);
  let a1 = Math.atan2(p1[1] - cy, p1[0] - cx);
  while (a1 <= a0 + 0.2) a1 += 2 * Math.PI; // gegen den Uhrzeigersinn, mindestens ein Stück
  const steps = Math.max(4, Math.ceil(((a1 - a0) * R) / 2));
  const arc: Vec[] = [];
  for (let k = 0; k <= steps; k++) {
    const a = a0 + ((a1 - a0) * k) / steps;
    arc.push([cx + R * Math.cos(a), cy + R * Math.sin(a)]);
  }
  return [p0, ...arc, p1];
}

/** Erster Punkt entlang der Linie (vom Knoten weg), der mindestens r von c entfernt ist */
function edgePoint(fromNode: Vec[], c: Vec, r: number): Vec {
  const d = (p: Vec) => Math.hypot(p[0] - c[0], p[1] - c[1]);
  for (let i = 1; i < fromNode.length; i++) {
    const a = fromNode[i - 1], b = fromNode[i];
    if (d(b) < r) continue;
    // auf der Strecke a–b den Übergang suchen
    let lo = 0, hi = 1;
    for (let k = 0; k < 20; k++) {
      const m = (lo + hi) / 2;
      if (d([a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m]) < r) lo = m;
      else hi = m;
    }
    return [a[0] + (b[0] - a[0]) * hi, a[1] + (b[1] - a[1]) * hi];
  }
  return fromNode[fromNode.length - 1];
}
