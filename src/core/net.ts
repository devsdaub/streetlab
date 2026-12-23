/**
 * Straßennetz als Graph mit Identitäten (siehe docs/SPURMODELL.md): Knoten mit fester ID und
 * Straßenzüge zwischen zwei Knoten. Topologie entsteht nur durch Operationen, nie durch
 * zufällig gleiche Koordinaten. Das Netz ist die einzige Wahrheit: Kreuzungseinstellungen hängen
 * am Knoten, Rollen und Querungen je Arm (`Straßenzug:Ende`), Streifen-Zuordnungen am Knoten bzw.
 * am Querschnitts-Ereignis. Operationen schlüsseln diese beim Teilen, Zusammenfügen, Umdrehen und
 * Einrasten um. Aus dem Netz werden nur-lesende `Road`-Objekte für Darstellung und Simulation
 * abgeleitet.
 */
import { localProjection, smoothWithIndex, type Vec } from '../geometry';
import { defaultJunction, uid, type JunctionSettings, type LngLat, type Road, type Section, type Strip } from '../model';

export interface NetNode {
  id: string;
  pos: LngLat;
  /** Kreuzungseinstellungen (Bauform, Regelung, Spurverbindungen …); Arm-Schlüssel `Straßenzug:a|b` */
  junction?: JunctionSettings;
  /** Durchgangsknoten (zwei Straßenzüge): Streifen-Zuordnung an der Verziehung, Streifen → Streifen */
  links?: Record<string, string>;
  /** OSM-Knoten-ID (Import) — Kacheln docken darüber an */
  osm?: number;
}

/** Ab Lage `at` (Anteil 0…1 der Länge) gilt `profile` */
export interface CrossEvent {
  at: number;
  profile: Strip[];
  /** Länge der Verziehung zum vorigen Querschnitt (m), sonst automatisch */
  transition?: number;
  /** Streifen-Zuordnung an dieser Verziehung, Streifen → Streifen ("" = endet/entsteht) */
  links?: Record<string, string>;
}

export interface Corridor {
  id: string;
  name: string;
  /** Anfangs- und Endknoten */
  a: string;
  b: string;
  /** innere Stützpunkte (ohne die Enden — die liegen auf den Knoten) */
  shape: LngLat[];
  /** Querschnitte entlang der Lage, das erste bei 0 */
  cross: CrossEvent[];
  smooth: boolean;
  speed?: number;
  /** OSM-Wege, aus denen der Straßenzug entstand (Import) — erkennt doppelt Übernommenes */
  osm?: number[];
}

export interface Net {
  nodes: Record<string, NetNode>;
  corridors: Record<string, Corridor>;
}

export type End = 'a' | 'b';

export const emptyNet = (): Net => ({ nodes: {}, corridors: {} });

// ---- Arme und Grenzen ---------------------------------------------------------------

/** Arm-ID: Straßenzug und sein Ende am Knoten */
export const armKey = (cid: string, end: End) => `${cid}:${end}`;

export function parseArm(key: string): { cid: string; end: End } | null {
  const i = key.lastIndexOf(':');
  const end = key.slice(i + 1);
  return i > 0 && (end === 'a' || end === 'b') ? { cid: key.slice(0, i), end } : null;
}

/** Schlüssel einer Querschnitts-Grenze im Straßenzug (Ereignis k) */
export const eventKey = (cid: string, k: number) => `ev:${cid}:${k}`;

/** Grenze einer Verziehung: Durchgangsknoten oder Ereignis in einem Straßenzug */
export function parseBoundary(key: string): { node: string } | { cid: string; k: number } {
  if (!key.startsWith('ev:')) return { node: key };
  const rest = key.slice(3);
  const i = rest.lastIndexOf(':');
  return { cid: rest.slice(0, i), k: +rest.slice(i + 1) };
}

// ---- Änderungsverfolgung und Nachschlagen -------------------------------------------

/** Zustand vor der ersten Änderung je Objekt (undefined = gab es noch nicht) */
export interface NetChange {
  corridors: Map<string, Corridor | undefined>;
  nodes: Map<string, NetNode | undefined>;
}

/** Schnelles Nachschlagen (Adjazenz, Raster) — vom Store bereitgestellt, Stand der letzten Übernahme */
export interface NetLookup {
  corridorsAt(nodeId: string): Iterable<string>;
  /** Knoten und Straßenzüge, deren Rahmen näher als `metres` an p liegt */
  near(p: LngLat, metres: number): { nodes: Iterable<string>; corridors: Iterable<string> };
  /** Reihenfolge der Straßenzüge (älter zuerst) */
  order(cid: string): number;
}

interface Ctx {
  change: NetChange | null;
  depth: number;
  lookup?: NetLookup;
}
const contexts = new WeakMap<Net, Ctx>();
const ctxOf = (net: Net) => {
  let c = contexts.get(net);
  if (!c) contexts.set(net, (c = { change: null, depth: 0 }));
  return c;
};

export function attachLookup(net: Net, lookup: NetLookup | undefined) {
  ctxOf(net).lookup = lookup;
}

/** Änderung beginnen (verschachtelt erlaubt) — alle Operationen merken sich den Vorzustand */
export function beginChange(net: Net): NetChange {
  const c = ctxOf(net);
  if (!c.change) c.change = { corridors: new Map(), nodes: new Map() };
  c.depth++;
  return c.change;
}

/** Änderung abschließen; liefert das Protokoll, wenn die äußerste Änderung endet */
export function endChange(net: Net): NetChange | null {
  const c = ctxOf(net);
  if (--c.depth > 0) return null;
  c.depth = 0;
  const done = c.change;
  c.change = null;
  return done;
}

/** Vor jeder Änderung eines Straßenzugs aufrufen (auch beim Anlegen) */
export function touchCorridor(net: Net, id: string) {
  const ch = contexts.get(net)?.change;
  if (ch && !ch.corridors.has(id)) ch.corridors.set(id, net.corridors[id] ? structuredClone(net.corridors[id]) : undefined);
}

/** Vor jeder Änderung eines Knotens aufrufen (auch beim Anlegen) */
export function touchNode(net: Net, id: string) {
  const ch = contexts.get(net)?.change;
  if (ch && !ch.nodes.has(id)) ch.nodes.set(id, net.nodes[id] ? structuredClone(net.nodes[id]) : undefined);
}

/** Straßenzüge an einem Knoten (älteste zuerst) */
export function corridorsAt(net: Net, nodeId: string): Corridor[] {
  const ctx = contexts.get(net);
  if (!ctx?.lookup) return Object.values(net.corridors).filter((c) => c.a === nodeId || c.b === nodeId);
  const ids = new Set(ctx.lookup.corridorsAt(nodeId));
  if (ctx.change) for (const id of ctx.change.corridors.keys()) ids.add(id);
  const out: { c: Corridor; o: number }[] = [];
  let fresh = 0;
  for (const id of ids) {
    const c = net.corridors[id];
    if (!c || (c.a !== nodeId && c.b !== nodeId)) continue;
    const o = ctx.lookup.order(id);
    out.push({ c, o: Number.isFinite(o) ? o : 1e15 + fresh++ });
  }
  return out.sort((x, y) => x.o - y.o).map((x) => x.c);
}

/** Arme an einem Knoten: Straßenzug und Ende (ein Ring liefert zwei Arme) */
export function armsAt(net: Net, nodeId: string): { c: Corridor; end: End }[] {
  const out: { c: Corridor; end: End }[] = [];
  for (const c of corridorsAt(net, nodeId)) {
    if (c.a === nodeId) out.push({ c, end: 'a' });
    if (c.b === nodeId) out.push({ c, end: 'b' });
  }
  return out;
}

/** Kandidaten in der Nähe (ohne Nachschlagen: alle) */
function nearby(net: Net, p: LngLat, metres: number): { nodes: NetNode[]; corridors: Corridor[] } {
  const ctx = contexts.get(net);
  if (!ctx?.lookup) return { nodes: Object.values(net.nodes), corridors: Object.values(net.corridors) };
  const hit = ctx.lookup.near(p, metres);
  const nodes = new Set(hit.nodes), corridors = new Set(hit.corridors);
  if (ctx.change) {
    for (const id of ctx.change.nodes.keys()) nodes.add(id);
    for (const id of ctx.change.corridors.keys()) corridors.add(id);
  }
  const ns: NetNode[] = [], cs: Corridor[] = [];
  for (const id of nodes) if (net.nodes[id]) ns.push(net.nodes[id]);
  const ordered = [...corridors].filter((id) => net.corridors[id]).map((id) => ({ id, o: ctx.lookup!.order(id) }));
  ordered.sort((x, y) => (Number.isFinite(x.o) ? x.o : 1e15) - (Number.isFinite(y.o) ? y.o : 1e15));
  for (const { id } of ordered) cs.push(net.corridors[id]);
  return { nodes: ns, corridors: cs };
}

// ---- Geometrie-Hilfen ---------------------------------------------------------

/** Linienzug eines Straßenzugs inklusive Enden */
export const corridorPoints = (net: Net, c: Corridor): LngLat[] => [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos];

const metres = (pts: LngLat[]) => {
  const proj = localProjection(pts[0]);
  const q = pts.map(proj.fwd);
  const cum = [0];
  for (let i = 1; i < q.length; i++) cum.push(cum[i - 1] + Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]));
  return { proj, q, cum, length: cum[cum.length - 1] };
};

/** Punkt bei Anteil `at` der Länge, mit Index des Stücks davor */
export function pointAtFraction(pts: LngLat[], at: number): { p: LngLat; i: number; t: number } {
  const m = metres(pts);
  const s = Math.max(0, Math.min(1, at)) * m.length;
  let i = 1;
  while (i < m.cum.length - 1 && m.cum[i] < s) i++;
  const l = m.cum[i] - m.cum[i - 1] || 1;
  const t = (s - m.cum[i - 1]) / l;
  const [a, b] = [m.q[i - 1], m.q[i]];
  return { p: m.proj.inv([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] as Vec), i: i - 1, t };
}

/** Anteil der Länge, an dem der Stützpunkt k liegt */
export function fractionOfVertex(pts: LngLat[], k: number): number {
  const m = metres(pts);
  return m.length ? m.cum[k] / m.length : 0;
}

export const corridorLength = (net: Net, c: Corridor) => metres(corridorPoints(net, c)).length;

/** Querschnitt, der an Lage `at` gilt (Index des Ereignisses) */
export function eventAt(c: Corridor, at: number): number {
  let k = 0;
  c.cross.forEach((e, i) => {
    if (e.at <= at) k = i;
  });
  return k;
}

/**
 * Lage (0…1) zu einer Bogenlänge auf der geglätteten Mittellinie — genaue Umkehrung der Ableitung,
 * die Ereignisse auf die geglättete Kurve legt.
 */
export function fractionAtSmoothed(net: Net, cid: string, s: number): number {
  const c = net.corridors[cid];
  const corner = corridorPoints(net, c);
  const base = metres(corner);
  if (!base.length) return 0;
  if (!(c.smooth && corner.length >= 3)) return Math.max(0, Math.min(1, s / base.length));
  const sm = smoothWithIndex(base.q);
  let acc = 0, f = sm.pts.length - 1;
  for (let k = 1; k < sm.pts.length; k++) {
    const l = Math.hypot(sm.pts[k][0] - sm.pts[k - 1][0], sm.pts[k][1] - sm.pts[k - 1][1]);
    if (acc + l >= s) {
      f = k - 1 + (l ? (s - acc) / l : 0);
      break;
    }
    acc += l;
  }
  if (s <= 0) f = 0;
  let i = 0;
  while (i < sm.idx.length - 2 && sm.idx[i + 1] <= f) i++;
  const t = Math.max(0, Math.min(1, (f - sm.idx[i]) / (sm.idx[i + 1] - sm.idx[i] || 1)));
  return Math.max(0, Math.min(1, (base.cum[i] + t * (base.cum[i + 1] - base.cum[i])) / base.length));
}

// ---- Invarianten -------------------------------------------------------------

const posKey = (p: LngLat) => p[0].toFixed(8) + ',' + p[1].toFixed(8);

function checkCorridor(net: Net, c: Corridor, errs: string[]) {
  for (const k of [c.a, c.b]) if (!net.nodes[k]) errs.push(`Straßenzug ${c.id}: Knoten ${k} fehlt`);
  if (c.a === c.b && !c.shape.length) errs.push(`Straßenzug ${c.id}: Anfang = Ende ohne Verlauf`);
  if (!c.cross.length || c.cross[0].at !== 0) errs.push(`Straßenzug ${c.id}: kein Querschnitt ab 0`);
  for (let i = 1; i < c.cross.length; i++) if (!(c.cross[i].at > c.cross[i - 1].at) || c.cross[i].at > 1) errs.push(`Straßenzug ${c.id}: Querschnitte nicht aufsteigend`);
  for (const e of c.cross) if (!e.profile.length) errs.push(`Straßenzug ${c.id}: leerer Querschnitt`);
  if ([...c.shape].some((q) => !Number.isFinite(q[0]) || !Number.isFinite(q[1]))) errs.push(`Straßenzug ${c.id}: ungültiger Stützpunkt`);
}

function checkNode(net: Net, n: NetNode, errs: string[], ends: number) {
  if (!ends) errs.push(`Knoten ${n.id} ohne Straßenzug`);
  if (!Number.isFinite(n.pos[0]) || !Number.isFinite(n.pos[1])) errs.push(`Knoten ${n.id}: ungültige Lage`);
  const st = n.junction;
  for (const rec of [st?.roles, st?.armCrossing]) {
    for (const key of Object.keys(rec ?? {})) {
      const arm = parseArm(key);
      const c = arm && net.corridors[arm.cid];
      if (!c || c[arm.end] !== n.id) errs.push(`Knoten ${n.id}: Arm ${key} hängt nicht am Knoten`);
    }
  }
}

/** Liste der Verstöße (leer = Netz ist in Ordnung) */
export function checkNet(net: Net): string[] {
  const errs: string[] = [];
  const ends = new Map<string, number>();
  for (const c of Object.values(net.corridors)) {
    checkCorridor(net, c, errs);
    for (const k of [c.a, c.b]) ends.set(k, (ends.get(k) ?? 0) + 1);
  }
  const seen = new Map<string, string>();
  for (const n of Object.values(net.nodes)) {
    checkNode(net, n, errs, ends.get(n.id) ?? 0);
    const k = posKey(n.pos);
    if (seen.has(k)) errs.push(`Knoten ${n.id} und ${seen.get(k)} liegen übereinander`);
    seen.set(k, n.id);
  }
  return errs;
}

/** Prüfung nur der geänderten Objekte und ihrer Umgebung (schnell genug nach jeder Operation) */
export function checkChange(net: Net, change: NetChange): string[] {
  const errs: string[] = [];
  const nodes = new Set<string>();
  for (const id of change.corridors.keys()) {
    const c = net.corridors[id];
    if (c) {
      checkCorridor(net, c, errs);
      nodes.add(c.a).add(c.b);
    }
    const before = change.corridors.get(id);
    if (before) nodes.add(before.a).add(before.b);
  }
  for (const id of change.nodes.keys()) nodes.add(id);
  for (const id of nodes) {
    const n = net.nodes[id];
    if (!n) {
      if (corridorsAt(net, id).length) errs.push(`Knoten ${id} fehlt, Straßenzüge hängen daran`);
      continue;
    }
    checkNode(net, n, errs, armsAt(net, id).length);
    for (const o of nearby(net, n.pos, 0.01).nodes) if (o.id !== id && posKey(o.pos) === posKey(n.pos)) errs.push(`Knoten ${id} und ${o.id} liegen übereinander`);
  }
  return errs;
}

// ---- Ableitung: Netz → Straßen (für Darstellung, Spurnetz, Simulation) ---------------

/** Was ein Punkt einer abgeleiteten Straße im Netz ist */
export type PointRef = { kind: 'a' } | { kind: 'b' } | { kind: 'shape'; i: number } | { kind: 'event' };

/** Abgeleitete Straße eines Straßenzugs samt Punkt-Bezügen */
export interface DerivedRoad {
  road: Road;
  refs: PointRef[];
  /** Streifen-Zuordnungen an seinen Querschnitts-Grenzen (Schlüssel „Grenze|Streifen“) */
  links: Record<string, string>;
}

/**
 * Straße im Darstellungsformat für einen Straßenzug. Querschnitts-Ereignisse werden zu Abschnitten;
 * liegt ein Ereignis nicht (±1 m) auf einem Stützpunkt, wird dort ein Hilfspunkt eingefügt — bei
 * geglätteten Straßen auf der Kurve, damit sie sich nicht verbiegt (das Netz bleibt unberührt).
 */
export function deriveRoad(net: Net, c: Corridor): DerivedRoad {
  const corner = corridorPoints(net, c);
  const base = metres(corner);
  const smooth = c.smooth && corner.length >= 3 ? smoothWithIndex(base.q) : null;
  /** Punkt bei Lage `at`, auf der geglätteten Kurve bzw. dem Linienzug */
  const placeAt = (at: number): LngLat => {
    const { p, i, t } = pointAtFraction(corner, at);
    if (!smooth) return p;
    const f = smooth.idx[i] + t * (smooth.idx[i + 1] - smooth.idx[i]);
    const k = Math.min(smooth.pts.length - 2, Math.floor(f));
    const u = f - k;
    const [x, y] = [smooth.pts[k], smooth.pts[k + 1]];
    return base.proj.inv([x[0] + (y[0] - x[0]) * u, x[1] + (y[1] - x[1]) * u]);
  };
  // alle Punkte mit ihrer Bogenlänge: Anfang, Stützpunkte, Hilfspunkte, Ende
  type Item = { s: number; p: LngLat; ref: PointRef; ev?: number };
  const items: Item[] = corner.map((q, k) => ({
    s: base.cum[k],
    p: [q[0], q[1]],
    ref: k === 0 ? { kind: 'a' } : k === corner.length - 1 ? { kind: 'b' } : { kind: 'shape', i: k - 1 },
  }));
  c.cross.forEach((ev, k) => {
    if (k === 0) return;
    const s = ev.at * base.length;
    const vertex = items.find((x) => x.ref.kind === 'shape' && x.ev === undefined && Math.abs(x.s - s) < 1);
    if (vertex) vertex.ev = k;
    else if (s > 0.01 && s < base.length - 0.01) items.push({ s, p: placeAt(ev.at), ref: { kind: 'event' }, ev: k });
  });
  // stabil sortieren: bei gleicher Lage der Stützpunkt vor dem Hilfspunkt
  items.sort((x, y) => x.s - y.s || (x.ref.kind === 'event' ? 1 : 0) - (y.ref.kind === 'event' ? 1 : 0));
  const sections: Section[] = [];
  const links: Record<string, string> = {};
  items.forEach((x, index) => {
    if (x.ev === undefined || index === 0 || index === items.length - 1) return;
    const ev = c.cross[x.ev];
    const key = eventKey(c.id, x.ev);
    sections.push({ index, profile: ev.profile, key, event: x.ev, ...(ev.transition ? { transition: ev.transition } : {}) });
    for (const [from, to] of Object.entries(ev.links ?? {})) links[`${key}|${from}`] = to;
  });
  const road: Road = {
    id: c.id,
    name: c.name,
    points: items.map((x) => x.p),
    profile: c.cross[0].profile,
    smooth: c.smooth,
    nodes: { a: c.a, b: c.b },
    ...(sections.length ? { sections } : {}),
    ...(c.speed ? { speed: c.speed } : {}),
  };
  const [na, nb] = [net.nodes[c.a], net.nodes[c.b]];
  if (c.osm || na.osm || nb.osm) road.osm = { ...(na.osm ? { a: na.osm } : {}), ...(nb.osm ? { b: nb.osm } : {}), ...(c.osm ? { ways: c.osm } : {}) };
  return { road, refs: items.map((x) => x.ref), links };
}

/** Einstellungen und Zuordnungen eines Knotens im Darstellungsformat (Schlüssel = Knoten-ID) */
export function deriveNode(n: NetNode): { junction?: JunctionSettings; links: Record<string, string> } {
  const links: Record<string, string> = {};
  for (const [from, to] of Object.entries(n.links ?? {})) links[`${n.id}|${from}`] = to;
  return { ...(n.junction ? { junction: { ...n.junction } } : {}), links };
}

/** Knoteneinstellungen und Zuordnungen an Durchgangsknoten, nach Knoten-ID */
export function deriveNodes(net: Net): { junctions: Record<string, JunctionSettings>; stripLinks: Record<string, string> } {
  const junctions: Record<string, JunctionSettings> = {};
  const stripLinks: Record<string, string> = {};
  for (const n of Object.values(net.nodes)) {
    const d = deriveNode(n);
    if (d.junction) junctions[n.id] = d.junction;
    Object.assign(stripLinks, d.links);
  }
  return { junctions, stripLinks };
}

/** Alle Straßen, Knoteneinstellungen und Streifen-Zuordnungen im Darstellungsformat */
export function toRoads(net: Net): {
  roads: Road[];
  junctions: Record<string, JunctionSettings>;
  stripLinks: Record<string, string>;
  /** je Straße: was jeder ihrer Punkte im Netz ist */
  refs: Record<string, PointRef[]>;
} {
  const roads: Road[] = [];
  const refs: Record<string, PointRef[]> = {};
  const { junctions, stripLinks } = deriveNodes(net);
  for (const c of Object.values(net.corridors)) {
    const d = deriveRoad(net, c);
    roads.push(d.road);
    refs[c.id] = d.refs;
    Object.assign(stripLinks, d.links);
  }
  return { roads, junctions, stripLinks, refs };
}

// ---- Umrechnung: Straßen im alten Format → Netz ------------------------------------

/** Straßen im alten Format (Kreuzungen über gleiche Koordinaten, Arme `Straße:f|b`) */
export interface LegacyRoads {
  roads: Road[];
  junctions?: Record<string, JunctionSettings>;
  stripLinks?: Record<string, string>;
}

/** Rollen und Querungen eines Knotens auf neue Arm-IDs umschreiben; Unbekanntes entfällt */
function remapArms(st: JunctionSettings, map: (key: string) => string | undefined) {
  for (const field of ['roles', 'armCrossing'] as const) {
    const rec = st[field] as Record<string, string> | undefined;
    if (!rec) continue;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec)) {
      const to = map(k);
      if (to) out[to] = v;
    }
    if (Object.keys(out).length) (st as any)[field] = out;
    else delete st[field];
  }
}

/**
 * Knoten entstehen an allen Straßenenden und an Punkten, die mehrere Straßen teilen; Straßen, die
 * durch einen solchen Punkt laufen, werden dort in Straßenzüge geteilt. Abschnitte werden zu
 * Ereignissen an ihrer Lage, Arm-IDs `Straße:f|b` zu `Straßenzug:a|b`.
 */
export function fromProject(p: LegacyRoads): Net {
  const net = emptyNet();
  const shared = new Map<string, Set<string>>();
  for (const r of p.roads) for (const q of r.points) shared.set(posKey(q), (shared.get(posKey(q)) ?? new Set()).add(r.id));
  const nodeAt = new Map<string, string>();
  /** je Knoten: alte Arm-ID → neue */
  const armMap = new Map<string, Map<string, string>>();
  const mapArm = (node: string, from: string, to: string) => {
    let m = armMap.get(node);
    if (!m) armMap.set(node, (m = new Map()));
    if (!m.has(from)) m.set(from, to);
  };
  const node = (q: LngLat, osm?: number) => {
    const k = posKey(q);
    let id = nodeAt.get(k);
    if (!id) {
      id = uid();
      nodeAt.set(k, id);
      net.nodes[id] = { id, pos: [q[0], q[1]] };
      if (p.junctions?.[k]) net.nodes[id].junction = structuredClone(p.junctions[k]);
    }
    if (osm && !net.nodes[id].osm) net.nodes[id].osm = osm;
    return id;
  };
  for (const r of p.roads) {
    if (r.points.length < 2) continue;
    const cuts = [0];
    for (let i = 1; i < r.points.length - 1; i++) if ((shared.get(posKey(r.points[i]))?.size ?? 0) >= 2) cuts.push(i);
    cuts.push(r.points.length - 1);
    for (let k = 0; k < cuts.length - 1; k++) {
      const [i0, i1] = [cuts[k], cuts[k + 1]];
      const pts = r.points.slice(i0, i1 + 1);
      const id = k === 0 ? r.id : `${r.id}-${k + 1}`;
      // Querschnitt am Anfang des Stücks und Abschnittsgrenzen darin
      const sec = (i: number) => {
        let prof = r.profile;
        for (const s of r.sections ?? []) if (s.index <= i) prof = s.profile;
        return prof;
      };
      const cross: CrossEvent[] = [{ at: 0, profile: structuredClone(sec(i0)) }];
      for (const s of r.sections ?? []) {
        if (s.index <= i0 || s.index >= i1) continue;
        const ev: CrossEvent = { at: fractionOfVertex(pts, s.index - i0), profile: structuredClone(s.profile) };
        if (s.transition) ev.transition = s.transition;
        const prefix = `sec:${r.id}:${s.index}|`;
        for (const [key, to] of Object.entries(p.stripLinks ?? {})) if (key.startsWith(prefix)) (ev.links ??= {})[key.slice(prefix.length)] = to;
        cross.push(ev);
      }
      if (cross.length > 1 && cross[1].at <= 0) cross.splice(1, 1);
      const a = node(pts[0], k === 0 ? r.osm?.a : undefined);
      const b = node(pts[pts.length - 1], k === cuts.length - 2 ? r.osm?.b : undefined);
      mapArm(a, `${r.id}:f`, armKey(id, 'a'));
      mapArm(b, `${r.id}:b`, armKey(id, 'b'));
      net.corridors[id] = { id, name: r.name, a, b, shape: pts.slice(1, -1).map((q) => [q[0], q[1]]), cross, smooth: r.smooth, ...(r.speed ? { speed: r.speed } : {}), ...(r.osm?.ways?.length ? { osm: [...r.osm.ways] } : {}) };
    }
  }
  for (const n of Object.values(net.nodes)) if (n.junction) remapArms(n.junction, (k) => armMap.get(n.id)?.get(k));
  // Streifen-Zuordnungen an Durchgangsknoten
  for (const [key, to] of Object.entries(p.stripLinks ?? {})) {
    if (key.startsWith('sec:')) continue;
    const [k, strip] = key.split('|');
    const id = nodeAt.get(k);
    if (id) (net.nodes[id].links ??= {})[strip] = to;
  }
  return net;
}

/** Netz aus einer früheren Stufe (Arme `Straßenzug:f|b`) auf Arm-IDs `Straßenzug:a|b` bringen */
export function upgradeArms(net: Net) {
  for (const n of Object.values(net.nodes)) {
    if (!n.junction) continue;
    remapArms(n.junction, (k) => {
      const i = k.lastIndexOf(':');
      const side = k.slice(i + 1);
      const end: End = side === 'f' || side === 'a' ? 'a' : 'b';
      const key = armKey(k.slice(0, i), end);
      const c = net.corridors[k.slice(0, i)];
      return c && c[end] === n.id ? key : undefined;
    });
  }
}

// ---- Umschlüsseln -------------------------------------------------------------------

/** Rollen und Querungen eines Arms von einem Schlüssel auf einen anderen übertragen */
function moveArm(net: Net, nodeId: string, from: string, to: string | null) {
  const st = net.nodes[nodeId]?.junction;
  if (!st || from === to) return;
  for (const field of ['roles', 'armCrossing'] as const) {
    const rec = st[field] as Record<string, string> | undefined;
    if (!rec || !(from in rec)) continue;
    touchNode(net, nodeId);
    const v = rec[from];
    delete rec[from];
    if (to) rec[to] = v;
    if (!Object.keys(rec).length) delete st[field];
  }
}

/** zwei Arme an einem Knoten tauschen (Straßenzug umgedreht) */
function swapArms(net: Net, nodeId: string, x: string, y: string) {
  const st = net.nodes[nodeId]?.junction;
  if (!st) return;
  for (const field of ['roles', 'armCrossing'] as const) {
    const rec = st[field] as Record<string, string> | undefined;
    if (!rec || (!(x in rec) && !(y in rec))) continue;
    touchNode(net, nodeId);
    const [vx, vy] = [rec[x], rec[y]];
    delete rec[x];
    delete rec[y];
    if (vy !== undefined) rec[x] = vy;
    if (vx !== undefined) rec[y] = vx;
  }
}

/** Streifen-IDs an einem Knoten umbenennen (Spurverbindungen, Zuordnungen) */
function renameStripsAt(net: Net, nodeId: string, map: Map<string, string>) {
  const n = net.nodes[nodeId];
  if (!n || !map.size) return;
  const ren = (id: string) => map.get(id) ?? id;
  const conns = n.junction?.connections;
  if (conns && Object.entries(conns).some(([k, v]) => map.has(k) || v.some((x) => map.has(x)))) {
    touchNode(net, nodeId);
    n.junction!.connections = Object.fromEntries(Object.entries(conns).map(([k, v]) => [ren(k), v.map(ren)]));
  }
  if (n.links && Object.entries(n.links).some(([k, v]) => map.has(k) || map.has(v))) {
    touchNode(net, nodeId);
    n.links = Object.fromEntries(Object.entries(n.links).map(([k, v]) => [ren(k), v && ren(v)]));
  }
}

const renameLinks = (links: Record<string, string> | undefined, map: Map<string, string>) =>
  links && Object.fromEntries(Object.entries(links).map(([k, v]) => [map.get(k) ?? k, v && (map.get(v) ?? v)]));

// ---- Operationen ---------------------------------------------------------------
// Alle Operationen verändern das übergebene Netz und melden jede Änderung vorher (touch…), so
// dass der Store Rückgängig-Schritte als Differenz je Objekt führen kann.

export function moveNode(net: Net, nodeId: string, pos: LngLat) {
  touchNode(net, nodeId);
  net.nodes[nodeId].pos = [pos[0], pos[1]];
}

/** Neuen Knoten anlegen */
export function addNode(net: Net, pos: LngLat): string {
  const id = uid();
  touchNode(net, id);
  net.nodes[id] = { id, pos: [pos[0], pos[1]] };
  return id;
}

/** Wo ein neuer Straßenzug beginnt oder endet: an einem Knoten, auf einem Straßenzug, oder frei */
export type Anchor = { node: string } | { corridor: string; at: number } | { pos: LngLat };

/**
 * Was liegt bei p im Netz (Abstand bis `tol` Meter)? Ein Knoten, eine Stelle auf einem Straßenzug
 * (als Lage), sonst nichts. `skipNode` / `skipCorridors` werden übergangen (z. B. der gerade
 * gezogene Knoten und seine Straßen).
 */
export function anchorAt(net: Net, p: LngLat, tol = 0.05, skipNode?: string, skipCorridors?: Set<string>): Anchor {
  const proj = localProjection(p);
  const near = nearby(net, p, Math.max(tol, 0.5));
  for (const n of near.nodes) {
    if (n.id === skipNode) continue;
    const q = proj.fwd(n.pos);
    if (Math.hypot(q[0], q[1]) < tol) return { node: n.id };
  }
  for (const c of near.corridors) {
    if (skipCorridors?.has(c.id)) continue;
    const pts = corridorPoints(net, c).map(proj.fwd);
    let acc = 0, total = 0;
    for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
      if (l > 1e-9) {
        const t = Math.max(0, Math.min(1, (-a[0] * dx - a[1] * dy) / (l * l)));
        if (Math.hypot(a[0] + t * dx, a[1] + t * dy) < tol) {
          const at = (acc + t * l) / (total || 1);
          if (at * total < 0.5 && c.a !== skipNode) return { node: c.a };
          if ((1 - at) * total < 0.5 && c.b !== skipNode) return { node: c.b };
          return { corridor: c.id, at };
        }
      }
      acc += l;
    }
  }
  return { pos: [p[0], p[1]] };
}

/** Lage (0…1) des Punkts auf dem Linienzug des Straßenzugs, der p am nächsten liegt */
export function fractionNear(net: Net, cid: string, p: LngLat): number {
  const m = metres(corridorPoints(net, net.corridors[cid]));
  const q = m.proj.fwd(p);
  let best = { d: Infinity, s: 0 };
  for (let i = 1; i < m.q.length; i++) {
    const [a, b] = [m.q[i - 1], m.q[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2)) : 0;
    const d = Math.hypot(a[0] + t * dx - q[0], a[1] + t * dy - q[1]);
    if (d < best.d) best = { d, s: m.cum[i - 1] + t * Math.sqrt(l2) };
  }
  return m.length ? best.s / m.length : 0;
}

/** Anker auflösen: Knoten verwenden, Straßenzug teilen oder neuen Knoten anlegen */
export function resolveAnchor(net: Net, a: Anchor): string {
  if ('node' in a) return a.node;
  if ('corridor' in a) return splitCorridor(net, a.corridor, a.at);
  return addNode(net, a.pos);
}

/** Neuen Straßenzug zeichnen: Enden an Anker hängen, innere Punkte frei */
export function addCorridor(net: Net, start: Anchor, inner: LngLat[], end: Anchor, profile: Strip[], name: string, smooth = true): string {
  const a = resolveAnchor(net, start);
  const b = resolveAnchor(net, end);
  const id = uid();
  touchCorridor(net, id);
  net.corridors[id] = { id, name, a, b, shape: inner.map((q) => [q[0], q[1]]), cross: [{ at: 0, profile: profile.map((s) => ({ ...structuredClone(s), id: uid() })) }], smooth };
  return id;
}

/** Name, Glättung, Höchstgeschwindigkeit */
export function setCorridorProps(net: Net, cid: string, patch: { name?: string; smooth?: boolean; speed?: number | undefined }) {
  const c = net.corridors[cid];
  touchCorridor(net, cid);
  if (patch.name !== undefined) c.name = patch.name;
  if (patch.smooth !== undefined) c.smooth = patch.smooth;
  if ('speed' in patch) {
    if (patch.speed) c.speed = patch.speed;
    else delete c.speed;
  }
}

/** Stützpunkt i verschieben */
export function moveShapePoint(net: Net, cid: string, i: number, p: LngLat) {
  touchCorridor(net, cid);
  net.corridors[cid].shape[i] = [p[0], p[1]];
}

/** Stützpunkt vor Index i einfügen */
export function insertShapePoint(net: Net, cid: string, i: number, p: LngLat) {
  touchCorridor(net, cid);
  net.corridors[cid].shape.splice(i, 0, [p[0], p[1]]);
}

/** Stützpunkt i entfernen */
export function removeShapePoint(net: Net, cid: string, i: number) {
  touchCorridor(net, cid);
  net.corridors[cid].shape.splice(i, 1);
}

/** Freies Ende auf den nächsten Stützpunkt kürzen (nur wenn dort nichts anderes hängt) */
export function shortenFreeEnd(net: Net, cid: string, end: End): boolean {
  const c = net.corridors[cid];
  if (!c.shape.length || armsAt(net, c[end]).length !== 1) return false;
  touchCorridor(net, cid);
  const q = end === 'a' ? c.shape.shift()! : c.shape.pop()!;
  moveNode(net, c[end], q);
  return true;
}

/**
 * Straßenzug an Lage `at` teilen: neuer Knoten dort, zwei Straßenzüge. Querschnitts-Ereignisse
 * werden auf die beiden Teile umgerechnet, der Arm am fernen Ende geht auf den neuen Teil über.
 * Gibt die ID des neuen Knotens zurück.
 */
export function splitCorridor(net: Net, cid: string, at: number): string {
  const c = net.corridors[cid];
  const pts = corridorPoints(net, c);
  // nahe an einem Ende: den vorhandenen Knoten nehmen
  const L = corridorLength(net, c);
  if (at * L < 0.5) return c.a;
  if ((1 - at) * L < 0.5) return c.b;
  const { p, i } = pointAtFraction(pts, at);
  const nodeId = addNode(net, p);
  const first = [...pts.slice(0, i + 1), p];
  const second = [p, ...pts.slice(i + 1)];
  const lenFirst = metres(first).length, lenSecond = metres(second).length;
  const total = lenFirst + lenSecond || 1;
  const cut = lenFirst / total;
  const profileAtCut = c.cross[eventAt(c, cut)].profile;
  const secondId = uid();
  touchCorridor(net, cid);
  touchCorridor(net, secondId);
  const crossA = c.cross.filter((e) => e.at < cut).map((e) => ({ ...e, at: e.at / cut }));
  // gleiche Streifen-IDs auf beiden Seiten: nahtlos ohne Verziehung
  const crossB: CrossEvent[] = [
    { at: 0, profile: structuredClone(profileAtCut) },
    ...c.cross.filter((e) => e.at > cut).map((e) => ({ ...e, at: (e.at - cut) / (1 - cut) })),
  ];
  const far = c.b;
  net.corridors[secondId] = { ...structuredClone(c), id: secondId, a: nodeId, b: far, shape: second.slice(1, -1), cross: structuredClone(crossB) };
  c.b = nodeId;
  c.shape = first.slice(1, -1);
  c.cross = crossA;
  moveArm(net, far, armKey(cid, 'b'), armKey(secondId, 'b'));
  return nodeId;
}

/**
 * Straßenzug entfernen. Knoten ohne Straßenzug entfallen; ein Knoten, an dem danach nur noch
 * zwei Teile derselben Straße mit gleichem Querschnitt hängen, wird wieder zusammengefügt.
 * Gibt die Straßenzüge zurück, die beim Zusammenfügen ihre Geometrie geändert haben.
 */
export function removeCorridor(net: Net, cid: string): string[] {
  const c = net.corridors[cid];
  if (!c) return [];
  touchCorridor(net, cid);
  delete net.corridors[cid];
  moveArm(net, c.a, armKey(cid, 'a'), null);
  moveArm(net, c.b, armKey(cid, 'b'), null);
  const healed: string[] = [];
  for (const k of new Set([c.a, c.b])) {
    if (!net.nodes[k]) continue;
    const rest = corridorsAt(net, k);
    if (!rest.length) {
      touchNode(net, k);
      delete net.nodes[k];
    } else if (rest.length === 2) {
      const ids = rest.map((x) => x.id);
      if (healNode(net, k)) healed.push(...ids.filter((id) => net.corridors[id]));
    }
  }
  return healed;
}

/** Gleicher Querschnitt, unabhängig von den Streifen-IDs */
const sameCross = (p: Strip[], q: Strip[]) =>
  p.length === q.length && p.every((s, i) => s.type === q[i].type && Math.abs(s.width - q[i].width) < 0.01 && s.dir === q[i].dir && s.planting === q[i].planting && s.parkAngle === q[i].parkAngle);

/** Umgekehrte Zeichenrichtung (Querschnitt spiegeln, Arme an beiden Enden tauschen) */
export function reverseCorridor(net: Net, cid: string) {
  const c = net.corridors[cid];
  touchCorridor(net, cid);
  const L = c.cross;
  const flip = (prof: Strip[]) => prof.slice().reverse().map((s) => ({ ...s, dir: -s.dir as 1 | -1 }));
  const events: CrossEvent[] = [{ at: 0, profile: flip(L[L.length - 1].profile) }];
  for (let i = L.length - 1; i > 0; i--) events.push({ ...L[i], at: 1 - L[i].at, profile: flip(L[i - 1].profile) });
  const [a, b] = [c.a, c.b];
  [c.a, c.b] = [b, a];
  c.shape = c.shape.slice().reverse();
  c.cross = events;
  // Arm „a“ lag am alten Anfang und heißt jetzt „b“ (und umgekehrt)
  if (a === b) swapArms(net, a, armKey(cid, 'a'), armKey(cid, 'b'));
  else {
    moveArm(net, a, armKey(cid, 'a'), armKey(cid, 'b'));
    moveArm(net, b, armKey(cid, 'b'), armKey(cid, 'a'));
  }
}

/**
 * Durchgangsknoten (genau zwei Straßenzüge, keine Kreuzungseinstellung) auflösen, wenn beide Teile
 * dieselbe Straße mit gleichem Querschnitt am Knoten sind. Gibt true zurück, wenn zusammengefügt.
 */
export function healNode(net: Net, nodeId: string): boolean {
  const list = corridorsAt(net, nodeId);
  if (list.length !== 2 || net.nodes[nodeId].junction) return false;
  let [x, y] = list;
  if (x === y || x.name !== y.name || x.smooth !== y.smooth || x.speed !== y.speed) return false;
  if ((x.a === nodeId) === (x.b === nodeId) || (y.a === nodeId) === (y.b === nodeId)) return false;
  const xEnd = x.b === nodeId ? x.a : x.b, yEnd = y.a === nodeId ? y.b : y.a;
  if (xEnd === yEnd) return false; // würde einen Ring ohne Knoten ergeben
  const xLast = x.b === nodeId ? x.cross[x.cross.length - 1].profile : x.cross[0].profile;
  const yFirst = y.a === nodeId ? y.cross[0].profile : y.cross[y.cross.length - 1].profile;
  const flip = (prof: Strip[]) => prof.slice().reverse().map((s) => ({ ...s, dir: -s.dir as 1 | -1 }));
  const xs = x.b === nodeId ? xLast : flip(xLast), ys = y.a === nodeId ? yFirst : flip(yFirst);
  if (!sameCross(xs, ys)) return false;
  // x endet am Knoten, y beginnt dort
  if (x.b !== nodeId) reverseCorridor(net, x.id);
  if (y.a !== nodeId) reverseCorridor(net, y.id);
  [x, y] = [net.corridors[x.id], net.corridors[y.id]];
  touchCorridor(net, x.id);
  touchCorridor(net, y.id);
  touchNode(net, nodeId);
  // y verliert seinen ersten Querschnitt: dessen Streifen heißen nun wie die von x
  const lastX = x.cross[x.cross.length - 1].profile;
  const ren = new Map<string, string>();
  y.cross[0].profile.forEach((s, i) => lastX[i] && s.id !== lastX[i].id && ren.set(s.id, lastX[i].id));
  const lx = corridorLength(net, x), ly = corridorLength(net, y), L = lx + ly || 1;
  const cut = lx / L;
  const tail = y.cross.slice(1).map((e, i) => ({ ...e, at: cut + e.at * (1 - cut), ...(i === 0 && e.links ? { links: renameLinks(e.links, ren) } : {}) }));
  x.cross = [...x.cross.map((e) => ({ ...e, at: e.at * cut })), ...tail];
  x.shape = [...x.shape, net.nodes[nodeId].pos, ...y.shape];
  const far = y.b;
  x.b = far;
  delete net.corridors[y.id];
  delete net.nodes[nodeId];
  moveArm(net, far, armKey(y.id, 'b'), armKey(x.id, 'b'));
  // keine Verziehung dazwischen: am fernen Ende gelten jetzt die Streifen-IDs von x
  if (y.cross.length === 1) renameStripsAt(net, far, ren);
  return true;
}

/** Kreuzungseinstellungen zweier Knoten zusammenführen (die von `into` haben Vorrang) */
function mergeSettings(into: NetNode, from: NetNode) {
  if (from.junction) {
    if (!into.junction) into.junction = from.junction;
    else {
      const st = into.junction;
      if (from.junction.roles) st.roles = { ...from.junction.roles, ...st.roles };
      if (from.junction.armCrossing) st.armCrossing = { ...from.junction.armCrossing, ...st.armCrossing };
      if (from.junction.connections) st.connections = { ...from.junction.connections, ...st.connections };
    }
  }
  if (from.links) into.links = { ...from.links, ...into.links };
  if (from.osm && !into.osm) into.osm = from.osm;
}

/** Knoten `drop` auf Knoten `keep` legen (Einrasten eines Endes auf einem anderen Knoten) */
export function mergeNodes(net: Net, keep: string, drop: string) {
  if (keep === drop) return;
  touchNode(net, keep);
  touchNode(net, drop);
  for (const c of corridorsAt(net, drop)) {
    touchCorridor(net, c.id);
    if (c.a === drop) c.a = keep;
    if (c.b === drop) c.b = keep;
  }
  mergeSettings(net.nodes[keep], net.nodes[drop]);
  delete net.nodes[drop];
  // Straßenzug ohne Länge (beide Enden jetzt am selben Knoten, kein Verlauf) entfällt
  for (const c of corridorsAt(net, keep)) {
    if (c.a !== c.b || c.shape.length) continue;
    touchCorridor(net, c.id);
    delete net.corridors[c.id];
    moveArm(net, keep, armKey(c.id, 'a'), null);
    moveArm(net, keep, armKey(c.id, 'b'), null);
  }
  const st = net.nodes[keep].junction;
  if (st) for (const field of ['roles', 'armCrossing'] as const) {
    const rec = st[field] as Record<string, string> | undefined;
    for (const k of Object.keys(rec ?? {})) {
      const arm = parseArm(k);
      if (!arm || net.corridors[arm.cid]?.[arm.end] !== keep) delete rec![k];
    }
  }
}

/** Ende eines Straßenzugs vom Knoten lösen: eigener Knoten etwas entlang der Straße versetzt */
export function detachEnd(net: Net, cid: string, end: End, offset = 1.5): string {
  const c = net.corridors[cid];
  const pts = corridorPoints(net, c);
  const L = metres(pts).length;
  const { p } = pointAtFraction(pts, end === 'a' ? Math.min(0.5, offset / L) : Math.max(0.5, 1 - offset / L));
  const old = c[end];
  const id = addNode(net, p);
  touchCorridor(net, cid);
  c[end] = id;
  moveArm(net, old, armKey(cid, end), null);
  return id;
}

/** Querschnitt zwischen den Lagen at0 < at1 setzen; davor und danach bleibt alles */
export function setCross(net: Net, cid: string, at0: number, at1: number, profile: Strip[]) {
  const c = net.corridors[cid];
  touchCorridor(net, cid);
  const after = c.cross[eventAt(c, at1)];
  const fresh = profile.map((s) => ({ ...structuredClone(s), id: uid() }));
  const kept = c.cross.filter((e) => e.at < at0 || e.at > at1);
  const events: CrossEvent[] = [...kept];
  if (at0 <= 0.0001) events.unshift({ at: 0, profile: fresh });
  else events.push({ at: at0, profile: fresh });
  // danach unverändert (gleiche Streifen-IDs, eigenes Objekt)
  if (at1 < 0.9999 && !kept.some((e) => Math.abs(e.at - at1) < 1e-6)) events.push({ at: at1, profile: structuredClone(after.profile) });
  events.sort((x, y) => x.at - y.at);
  // erstes Ereignis bei 0; doppelte Lagen und Wechsel ohne Unterschied entfallen
  const out: CrossEvent[] = [];
  for (const e of events) {
    if (out.length && Math.abs(out[out.length - 1].at - e.at) < 1e-6) out[out.length - 1] = e;
    else if (!out.length || !sameCross(out[out.length - 1].profile, e.profile) || out[out.length - 1].profile.some((s, i) => s.turn !== e.profile[i]?.turn)) out.push(e);
  }
  out[0] = { ...out[0], at: 0 };
  c.cross = out;
}

/** Abschnittsgrenze an Lage `at` (gleicher Querschnitt, neue Streifen-IDs) — zum Weiterbearbeiten */
export function addBoundary(net: Net, cid: string, at: number): number {
  const c = net.corridors[cid];
  const prev = c.cross[eventAt(c, at)];
  if (Math.abs(prev.at - at) < 1e-4) return c.cross.indexOf(prev);
  touchCorridor(net, cid);
  const ev: CrossEvent = { at, profile: prev.profile.map((s) => ({ ...structuredClone(s), id: uid() })) };
  c.cross.push(ev);
  c.cross.sort((x, y) => x.at - y.at);
  return c.cross.indexOf(ev);
}

/** Querschnitt des Ereignisses k ersetzen */
export function setEventProfile(net: Net, cid: string, k: number, profile: Strip[]) {
  touchCorridor(net, cid);
  net.corridors[cid].cross[k].profile = profile;
}

/** Abschnittsgrenze k entfernen (der Querschnitt davor gilt weiter) */
export function removeEvent(net: Net, cid: string, k: number) {
  if (k <= 0) return;
  touchCorridor(net, cid);
  net.corridors[cid].cross.splice(k, 1);
}

/** Kreuzungseinstellungen setzen (undefined = Standard) */
export function setJunction(net: Net, nodeId: string, st: JunctionSettings | undefined) {
  touchNode(net, nodeId);
  const n = net.nodes[nodeId];
  if (st) n.junction = st;
  else delete n.junction;
}

/** Zuordnungen einer Verziehung (Durchgangsknoten oder Ereignis) */
function linksOf(net: Net, boundary: string, create: boolean): Record<string, string> | undefined {
  const b = parseBoundary(boundary);
  if ('node' in b) {
    const n = net.nodes[b.node];
    if (!n) return undefined;
    touchNode(net, b.node);
    return create ? (n.links ??= {}) : n.links;
  }
  const ev = net.corridors[b.cid]?.cross[b.k];
  if (!ev) return undefined;
  touchCorridor(net, b.cid);
  return create ? (ev.links ??= {}) : ev.links;
}

/**
 * Streifen `b` (nach der Verziehung) zuordnen: undefined = automatisch, "" = entsteht neu,
 * sonst ID des Streifens davor (wird in beide Richtungen eingetragen).
 */
export function setStripLink(net: Net, boundary: string, b: string, a: string | undefined) {
  const links = linksOf(net, boundary, a !== undefined);
  if (!links) return;
  const unlink = (id: string) => {
    const other = links[id];
    delete links[id];
    if (other) delete links[other];
  };
  unlink(b);
  if (a === '') links[b] = '';
  else if (a) {
    unlink(a);
    links[b] = a;
    links[a] = b;
  }
  const bd = parseBoundary(boundary);
  if (!Object.keys(links).length) {
    if ('node' in bd) delete net.nodes[bd.node].links;
    else delete net.corridors[bd.cid].cross[bd.k].links;
  }
}

/** Länge einer Verziehung (undefined = automatisch) */
export function setTransition(net: Net, boundary: string, length: number | undefined) {
  const b = parseBoundary(boundary);
  if ('node' in b) {
    const n = net.nodes[b.node];
    if (!n) return;
    touchNode(net, b.node);
    if (length) n.junction = { ...(n.junction ?? defaultJunction()), transition: length };
    else if (n.junction) delete n.junction.transition;
    return;
  }
  const ev = net.corridors[b.cid]?.cross[b.k];
  if (!ev) return;
  touchCorridor(net, b.cid);
  if (length) ev.transition = length;
  else delete ev.transition;
}

/**
 * Kreuzungen eines (neu gezeichneten) Straßenzugs mit anderen: an jedem Schnittpunkt werden beide
 * geteilt und über einen gemeinsamen Knoten verbunden. Schnitte nahe einem Ende zählen nicht —
 * dort hat das Einrasten schon entschieden.
 */
export function connectCrossings(net: Net, cid: string): number {
  let made = 0;
  /** alle Teile der neuen Straße (sie wird an jeder Kreuzung geteilt) */
  const mine = new Set([cid]);
  for (let guard = 0; guard < 50; guard++) {
    let hit: { mineId: string; other: string; atMine: number; atOther: number } | null = null;
    for (const id of mine) {
      const c = net.corridors[id];
      if (!c) continue;
      const P = corridorPoints(net, c);
      const proj = localProjection(P[0]);
      const q = P.map(proj.fwd);
      // Kandidaten im Umkreis des Straßenzugs
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of q) (x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y));
      const centre = proj.inv([(x0 + x1) / 2, (y0 + y1) / 2]);
      const radius = Math.hypot(x1 - x0, y1 - y0) / 2 + 1;
      const cumP = [0];
      for (let i = 1; i < q.length; i++) cumP.push(cumP[i - 1] + Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]));
      const LP = cumP[cumP.length - 1];
      for (const o of nearby(net, centre, radius).corridors) {
        if (mine.has(o.id)) continue;
        const Q = corridorPoints(net, o).map(proj.fwd);
        const cumQ = [0];
        for (let i = 1; i < Q.length; i++) cumQ.push(cumQ[i - 1] + Math.hypot(Q[i][0] - Q[i - 1][0], Q[i][1] - Q[i - 1][1]));
        const LQ = cumQ[cumQ.length - 1];
        for (let i = 1; i < q.length && !hit; i++)
          for (let j = 1; j < Q.length && !hit; j++) {
            const [a, b, c2, d] = [q[i - 1], q[i], Q[j - 1], Q[j]];
            const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c2[0], d[1] - c2[1]];
            const den = r[0] * s[1] - r[1] * s[0];
            if (Math.abs(den) < 1e-9) continue;
            const w = [c2[0] - a[0], c2[1] - a[1]];
            const t = (w[0] * s[1] - w[1] * s[0]) / den, u = (w[0] * r[1] - w[1] * r[0]) / den;
            if (t < 0 || t > 1 || u < 0 || u > 1) continue;
            const sP = cumP[i - 1] + t * Math.hypot(r[0], r[1]), sQ = cumQ[j - 1] + u * Math.hypot(s[0], s[1]);
            // an den Enden (Einrasten) oder an einem gemeinsamen Knoten: keine neue Kreuzung
            if (sP < 1 || sP > LP - 1 || sQ < 1 || sQ > LQ - 1) continue;
            hit = { mineId: id, other: o.id, atMine: sP / LP, atOther: sQ / LQ };
          }
        if (hit) break;
      }
      if (hit) break;
    }
    if (!hit) break;
    const k1 = splitCorridor(net, hit.other, hit.atOther);
    const before = new Set(Object.keys(net.corridors));
    const k2 = splitCorridor(net, hit.mineId, hit.atMine);
    for (const id of Object.keys(net.corridors)) if (!before.has(id)) mine.add(id);
    // beide Teilpunkte auf denselben Knoten (Position des ersten, er liegt auf der bestehenden Straße)
    mergeNodes(net, k1, k2);
    made++;
  }
  return made;
}

/**
 * Straßen im alten Format ins Netz übernehmen (z. B. aus dem OSM-Import). Endpunkte und
 * gemeinsame Punkte werden zu Knoten; liegt ein Knoten des Netzes exakt dort (oder trägt er
 * dieselbe OSM-Knoten-ID), wird er verwendet. Doppelt übernommene OSM-Wege entfallen.
 */
export function absorbRoads(net: Net, p: LegacyRoads): string[] {
  const add = fromProject(p);
  const byOsm = new Map<number, string>();
  const known = new Set<number>();
  const ctx = contexts.get(net);
  // gleiche OSM-Knoten liegen höchstens wenige Meter auseinander (Nachbarkachel)
  if (ctx?.lookup) {
    for (const n of Object.values(add.nodes)) if (n.osm) for (const o of nearby(net, n.pos, 5).nodes) if (o.osm) byOsm.set(o.osm, o.id);
  } else for (const n of Object.values(net.nodes)) if (n.osm) byOsm.set(n.osm, n.id);
  const byKey = new Map<string, string>();
  for (const n of Object.values(add.nodes)) for (const o of nearby(net, n.pos, 0.01).nodes) byKey.set(posKey(o.pos), o.id);
  /** schon übernommene OSM-Wege (an den Knoten, an die angedockt wird) */
  const rename = new Map<string, string>();
  for (const n of Object.values(add.nodes)) {
    const existing = (n.osm ? byOsm.get(n.osm) : undefined) ?? byKey.get(posKey(n.pos));
    if (existing) {
      rename.set(n.id, existing);
      for (const c of corridorsAt(net, existing)) for (const w of c.osm ?? []) known.add(w);
    }
  }
  const ids: string[] = [];
  const used = new Set<string>();
  for (const c of Object.values(add.corridors)) {
    const [oa, ob] = [c.a, c.b];
    c.a = rename.get(c.a) ?? c.a;
    c.b = rename.get(c.b) ?? c.b;
    // doppelt: alle Wege schon im Netz und beide Enden an vorhandenen Knoten
    if (c.osm?.length && c.osm.every((w) => known.has(w)) && net.nodes[c.a] && net.nodes[c.b]) continue;
    const oldId = c.id;
    if (net.corridors[c.id]) c.id = uid();
    // Arm-IDs der übernommenen Knoten folgen der neuen Straßenzug-ID
    if (oldId !== c.id) {
      for (const [n, end] of [[oa, 'a'], [ob, 'b']] as const) {
        const st = add.nodes[n]?.junction;
        for (const rec of [st?.roles, st?.armCrossing] as (Record<string, string> | undefined)[])
          if (rec && armKey(oldId, end) in rec) {
            rec[armKey(c.id, end)] = rec[armKey(oldId, end)];
            delete rec[armKey(oldId, end)];
          }
      }
    }
    touchCorridor(net, c.id);
    net.corridors[c.id] = c;
    used.add(c.a).add(c.b);
    ids.push(c.id);
  }
  for (const n of Object.values(add.nodes)) {
    const existing = rename.get(n.id);
    if (!existing) continue;
    const e = net.nodes[existing];
    if ((n.junction && !e.junction) || (n.osm && !e.osm) || n.junction?.roles || n.junction?.armCrossing) {
      touchNode(net, existing);
      if (n.junction && !e.junction) e.junction = n.junction;
      else if (n.junction && e.junction) mergeSettings(e, { ...n, links: undefined });
      if (n.osm && !e.osm) e.osm = n.osm;
    }
  }
  for (const id of used)
    if (!net.nodes[id] && add.nodes[id]) {
      touchNode(net, id);
      net.nodes[id] = add.nodes[id];
    }
  // Arme, die nicht übernommen wurden, entfallen
  for (const id of used) {
    const st = net.nodes[id]?.junction;
    if (!st) continue;
    for (const field of ['roles', 'armCrossing'] as const) {
      const rec = st[field] as Record<string, string> | undefined;
      for (const k of Object.keys(rec ?? {})) {
        const arm = parseArm(k);
        if (!arm || net.corridors[arm.cid]?.[arm.end] !== id) {
          touchNode(net, id);
          delete rec![k];
        }
      }
    }
  }
  return ids;
}

/** Ganzen Straßenzug verschieben (samt seiner Knoten — angehängte Straßen ziehen mit) */
export function translateCorridor(net: Net, cid: string, d: [number, number]) {
  const c = net.corridors[cid];
  touchCorridor(net, cid);
  const mv = (q: LngLat): LngLat => [q[0] + d[0], q[1] + d[1]];
  c.shape = c.shape.map(mv);
  for (const k of new Set([c.a, c.b])) moveNode(net, k, mv(net.nodes[k].pos));
}
