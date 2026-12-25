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
      const unsig = nd?.control === 'signals' && arm?.rule !== undefined && arm.rule !== 'signal';
      conns.push({ from: eIn.id, fromLane: li.index, to: eOut.id, toLane: lo.index, pts: link.pts.map(proj.fwd), explicit: true, stop: inL.stop && proj.fwd(inL.stop), ...(role ? { role } : {}), ...(unsig ? { unsignalled: true } : {}) });
    }
  }

  // ---- übrige Knoten: alle Weiterfahrten ohne Wenden, Spuren gleicher Art nach Lage zuordnen ----
  const insOf = new Map<string, EdgeDef[]>(), outsOf = new Map<string, EdgeDef[]>();
  for (const e of edges) {
    (insOf.get(e.to) ?? insOf.set(e.to, []).get(e.to)!).push(e);
    (outsOf.get(e.from) ?? outsOf.set(e.from, []).get(e.from)!).push(e);
  }
  for (const n of nodes.values()) {
    if (n.kind === 'end' || handled.has(n.key)) continue;
    const ins = insOf.get(n.id) ?? [], outs = outsOf.get(n.id) ?? [];
    for (const ei of ins) {
      for (const eo of outs) {
        if (eo.segId === ei.segId) continue; // kein Wenden
        for (const cls of ['car', 'bike', 'tram'] as LaneClass[]) {
          const li = ei.lanes.filter((l) => l.cls === cls), lo = eo.lanes.filter((l) => l.cls === cls);
          if (!li.length || !lo.length) continue;
          li.forEach((l, i) => {
            const j = Math.min(lo.length - 1, Math.round((i * (lo.length - 1)) / Math.max(1, li.length - 1)));
            const p0 = l.shape[l.shape.length - 1], p1 = lo[j].shape[0];
            // Kreisverkehr: Straßenbahn quert die Insel, alle anderen fahren auf der Kreisfahrbahn
            const ring =
              n.junctionKind !== 'cross' && n.kind === 'junction' && cls !== 'tram'
                ? ringPath(n, l.shape, lo[j].shape, project.junctions?.[n.key])
                : null;
            conns.push({ from: ei.id, fromLane: l.index, to: eo.id, toLane: lo[j].index, pts: ring ?? [p0, p1], explicit: !!ring });
          });
        }
      }
    }
  }
  trimKinks(edges, nodes, conns);
  rerootShortExits(edges, nodes, conns);
  rerootShortArms(edges, nodes, conns);
  return { nodes, edges, conns, toLocal: proj.fwd, toLngLat: proj.inv };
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
      for (const f of feeders) conns.push({ ...c, from: f.from, fromLane: f.fromLane });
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
