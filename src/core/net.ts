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
import { defaultJunction, normStructure, uid, type EndCap, type NodeGroup, type EndMark, type EndRole, type JunctionSettings, type LngLat, type Road, type RoadClass, type RoadStructure, type Section, type Strip, type Structure } from '../model';

export interface NetNode {
  id: string;
  pos: LngLat;
  /** Kreuzungseinstellungen (Bauform, Regelung, Spurverbindungen …); Arm-Schlüssel `Straßenzug:a|b` */
  junction?: JunctionSettings;
  /** Durchgangsknoten (zwei Straßenzüge): Streifen-Zuordnung an der Verziehung, Streifen → Streifen */
  links?: Record<string, string>;
  /** OSM-Knoten-ID (Import) — Kacheln docken darüber an */
  osm?: number;
  /** Form des Endes, solange nur ein Straßenzug hier endet */
  cap?: EndCap;
  /** offenes Ende: true = beim Import abgeschnitten, false = Weg endet auch in OSM */
  cut?: boolean;
  /** offenes Ende: von Hand Zufahrt oder Sackgasse */
  role?: EndRole;
  /** Kreuzung, zu der der Knoten fest gehört (Import oder Nutzer); fehlt = wird erkannt */
  kreuzung?: string;
  /** Fläche innerhalb der Kreuzung (Knoten mit gleicher Fläche bilden eine Fläche) */
  flaeche?: string;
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
  /** Bauwerke (Brücke, Tunnel) entlang der Lage, aufsteigend, ohne Überlappung */
  structures?: Span[];
  /** Kfz-Sperren (Poller), Lagen 0…1 */
  filters?: number[];
  /** Inseln in der Fahrbahnmitte, Lagen 0…1 */
  islands?: number[];
  /** Straßenart (OSM-Klasse); fehlt = aus dem Querschnitt geschätzt */
  cls?: RoadClass;
  /** DTV (Kfz/24 h, beide Richtungen; Richtungsfahrbahn: ihre), z. B. aus der Verkehrszählung */
  dtv?: number;
  /** Zählstelle, aus der der DTV stammt (SVZ BW) */
  svz?: string;
  /** Straßennummer aus OSM (ref) */
  ref?: string;
}

/** Bauwerk im Straßenzug zwischen den Lagen from < to (Anteil 0…1 der Länge) */
export interface Span extends Structure {
  from: number;
  to: number;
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

// ---- Bauwerke (Brücke, Tunnel) -----------------------------------------------------

/** kürzestes Bauwerk (Anteil der Länge) */
const SPAN_MIN = 1e-4;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/**
 * Bauwerke ordnen und zuschneiden: gleiche Nachbarn (Art, Ebene) werden eins, bei Überlappung
 * gilt das frühere. Leere Liste → undefined.
 */
export function cleanSpans(list: Span[] | undefined): Span[] | undefined {
  if (!list?.length) return undefined;
  const sorted = list
    .map((x) => ({ ...normStructure(x), from: clamp01(x.from), to: clamp01(x.to) }))
    .filter((x) => x.to - x.from > SPAN_MIN)
    .sort((a, b) => a.from - b.from || b.to - a.to);
  const out: Span[] = [];
  for (const x of sorted) {
    const last = out[out.length - 1];
    if (last && last.kind === x.kind && last.layer === x.layer && x.from <= last.to + SPAN_MIN) {
      last.to = Math.max(last.to, x.to);
      continue;
    }
    if (last && x.from < last.to) {
      x.from = last.to;
      if (x.to - x.from <= SPAN_MIN) continue;
    }
    out.push(x);
  }
  return out.length ? out : undefined;
}

/** Bauwerke auf den Ausschnitt lo…hi beschränken und auf 0…1 umrechnen */
function sliceSpans(list: Span[] | undefined, lo: number, hi: number): Span[] | undefined {
  const w = hi - lo || 1;
  return cleanSpans((list ?? []).filter((x) => x.to > lo && x.from < hi).map((x) => ({ ...x, from: (Math.max(x.from, lo) - lo) / w, to: (Math.min(x.to, hi) - lo) / w })));
}

/** Bauwerke mit einer Abbildung der Lage verschieben (z. B. Ende zurückgenommen) */
export function mapSpans(net: Net, cid: string, f: (at: number) => number) {
  const c = net.corridors[cid];
  if (!c.structures) return;
  touchCorridor(net, cid);
  const next = cleanSpans(c.structures.map((x) => ({ ...x, from: f(x.from), to: f(x.to) })));
  if (next) c.structures = next;
  else delete c.structures;
}

/** Bauwerk an Lage `at` (innen, nicht genau auf der Grenze) */
export function structureAt(c: Corridor, at: number): Span | undefined {
  return c.structures?.find((x) => at > x.from + 1e-6 && at < x.to - 1e-6);
}

/** Ebene an Lage `at`: 0 = Gelände, Brücke > 0, Tunnel < 0 */
export const levelAt = (c: Corridor, at: number) => structureAt(c, at)?.layer ?? 0;

/** Ebene am Ende eines Straßenzugs (Bauwerk reicht bis ans Ende) */
export function levelAtEnd(c: Corridor, end: End): number {
  const x = end === 'a' ? c.structures?.[0] : c.structures?.[c.structures.length - 1];
  if (!x) return 0;
  return (end === 'a' ? x.from <= 1e-6 : x.to >= 1 - 1e-6) ? x.layer : 0;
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
  (c.structures ?? []).forEach((x, i, l) => {
    if (!(x.from >= 0 && x.to <= 1 && x.to - x.from > 0) || (i > 0 && x.from < l[i - 1].to - 1e-9)) errs.push(`Straßenzug ${c.id}: Bauwerke ungeordnet`);
    if (!['bridge', 'tunnel', 'covered'].includes(x.kind) || !Number.isInteger(x.layer)) errs.push(`Straßenzug ${c.id}: Bauwerk ungültig`);
  });
}

function checkNode(net: Net, n: NetNode, errs: string[], ends: number) {
  if (!ends) errs.push(`Knoten ${n.id} ohne Straßenzug`);
  if (!Number.isFinite(n.pos[0]) || !Number.isFinite(n.pos[1])) errs.push(`Knoten ${n.id}: ungültige Lage`);
  if (n.flaeche && !n.kreuzung) errs.push(`Knoten ${n.id}: Fläche ohne Kreuzung`);
  const st = n.junction;
  for (const rec of [st?.roles, st?.armCrossing, st?.stopAt]) {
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
  const flaecheOf = new Map<string, string>();
  for (const n of Object.values(net.nodes)) {
    checkNode(net, n, errs, ends.get(n.id) ?? 0);
    if (n.flaeche && n.kreuzung) {
      const k = flaecheOf.get(n.flaeche);
      if (k && k !== n.kreuzung) errs.push(`Knoten ${n.id}: Fläche ${n.flaeche} in zwei Kreuzungen`);
      flaecheOf.set(n.flaeche, n.kreuzung);
    }
    const k = posKey(n.pos);
    if (seen.has(k)) errs.push(`Knoten ${n.id} und ${seen.get(k)} liegen übereinander`);
    seen.set(k, n.id);
  }
  return errs;
}

/**
 * Prüfung nur der geänderten Objekte und ihrer Umgebung (schnell genug nach jeder Operation).
 * `onTop`: Knoten darf vorläufig auf einem anderen liegen.
 */
export function checkChange(net: Net, change: NetChange, onTop?: string): string[] {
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
    for (const o of nearby(net, n.pos, 0.01).nodes)
      if (o.id !== id && id !== onTop && o.id !== onTop && posKey(o.pos) === posKey(n.pos)) errs.push(`Knoten ${id} und ${o.id} liegen übereinander`);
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
 * liegt ein Ereignis nicht (±0,5 m) auf einem Stützpunkt, wird dort ein Hilfspunkt eingefügt — bei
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
    const p = placeAt(ev.at);
    // Abstand zum Stützpunkt, geglättet auf der Kurve
    const near = (x: Item) => {
      if (!smooth) return Math.abs(x.s - s) < 0.5;
      const [u, v] = [base.proj.fwd(p), base.proj.fwd(x.p)];
      return Math.hypot(u[0] - v[0], u[1] - v[1]) < 0.5;
    };
    const vertex = items.find((x) => x.ref.kind === 'shape' && x.ev === undefined && near(x));
    if (vertex) vertex.ev = k;
    else if (s > 0.01 && s < base.length - 0.01) items.push({ s, p, ref: { kind: 'event' }, ev: k });
  });
  // Bauwerksgrenzen: vorhandener Punkt (±0,5 m) oder Hilfspunkt
  const spanItems = (c.structures ?? []).map((x) =>
    [x.from, x.to].map((at) => {
      const s = at * base.length;
      if (s <= 0.01) return items[0];
      if (s >= base.length - 0.01) return items[corner.length - 1];
      let best: Item | undefined;
      for (const it of items) if (Math.abs(it.s - s) < 0.5 && (!best || Math.abs(it.s - s) < Math.abs(best.s - s))) best = it;
      if (best) return best;
      const it: Item = { s, p: placeAt(at), ref: { kind: 'event' } };
      items.push(it);
      return it;
    }),
  );
  // stabil sortieren: bei gleicher Lage der Stützpunkt vor dem Hilfspunkt
  items.sort((x, y) => x.s - y.s || (x.ref.kind === 'event' ? 1 : 0) - (y.ref.kind === 'event' ? 1 : 0));
  const sections: Section[] = [];
  const secStart: number[] = [];
  const links: Record<string, string> = {};
  items.forEach((x, index) => {
    if (x.ev === undefined || index === 0 || index === items.length - 1) return;
    const ev = c.cross[x.ev];
    const key = eventKey(c.id, x.ev);
    secStart.push(x.s);
    sections.push({ index, profile: ev.profile, key, event: x.ev, ...(ev.transition ? { transition: ev.transition } : {}) });
    for (const [from, to] of Object.entries(ev.links ?? {})) links[`${key}|${from}`] = to;
  });
  const structures: RoadStructure[] = [];
  (c.structures ?? []).forEach((x, k) => {
    const [from, to] = spanItems[k].map((it) => items.indexOf(it));
    if (to > from) structures.push({ kind: x.kind, layer: x.layer, from, to });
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
    ...(structures.length ? { structures } : {}),
    ...(c.cls ? { cls: c.cls } : {}),
    ...(c.dtv ? { dtv: c.dtv } : {}),
    ...(c.svz ? { svz: c.svz } : {}),
    ...(c.ref ? { ref: c.ref } : {}),
  };
  if (c.filters?.length)
    road.filters = c.filters.map((at) => {
      const s = at * base.length;
      return { p: placeAt(at), section: secStart.filter((x) => x <= s + 1e-6).length };
    });
  if (c.islands?.length)
    road.islands = c.islands.map((at) => {
      const s = at * base.length;
      return { p: placeAt(at), section: secStart.filter((x) => x <= s + 1e-6).length };
    });
  const [na, nb] = [net.nodes[c.a], net.nodes[c.b]];
  const caps = { ...(capOf(c, na) !== 'round' ? { a: capOf(c, na) } : {}), ...(capOf(c, nb) !== 'round' ? { b: capOf(c, nb) } : {}) };
  if (caps.a || caps.b) road.caps = caps;
  if (c.osm || na.osm || nb.osm) road.osm = { ...(na.osm ? { a: na.osm } : {}), ...(nb.osm ? { b: nb.osm } : {}), ...(c.osm ? { ways: c.osm } : {}) };
  const [ea, eb] = [endMark(na), endMark(nb)];
  if (ea || eb) road.ends = { ...(ea ? { a: ea } : {}), ...(eb ? { b: eb } : {}) };
  return { road, refs: items.map((x) => x.ref), links };
}

/**
 * Form eines freien Endes: eingestellt, sonst rund — außer an der Import-Grenze (importierter
 * Straßenzug, Knoten ohne OSM-ID = Schnitt am Rand des Ausschnitts bzw. Kachelnaht): gerade.
 */
function capOf(c: Corridor, n: NetNode): EndCap {
  if (n.cap === 'round' || n.cap === 'flat' || n.cap === 'turn') return n.cap;
  return c.osm?.length && !n.osm ? 'flat' : 'round';
}

/** Form am Ende `end` des Straßenzugs (für den Inspektor) */
export const endCapOf = (net: Net, cid: string, end: End): EndCap => capOf(net.corridors[cid], net.nodes[net.corridors[cid][end]]);

/** Form eines freien Endes setzen (undefined = automatisch) */
export function setNodeCap(net: Net, nodeId: string, cap: EndCap | undefined) {
  touchNode(net, nodeId);
  const n = net.nodes[nodeId];
  if (cap) n.cap = cap;
  else delete n.cap;
}

/** Merkmale eines Knotens als Straßenende */
function endMark(n: NetNode): EndMark | undefined {
  if (n.cut === undefined && !n.role) return undefined;
  return { ...(n.cut !== undefined ? { cut: n.cut } : {}), ...(n.role ? { role: n.role } : {}) };
}

/** Einstellungen und Zuordnungen eines Knotens im Darstellungsformat (Schlüssel = Knoten-ID) */
export function deriveNode(n: NetNode): { junction?: JunctionSettings; links: Record<string, string>; group?: NodeGroup } {
  const links: Record<string, string> = {};
  for (const [from, to] of Object.entries(n.links ?? {})) links[`${n.id}|${from}`] = to;
  return { ...(n.junction ? { junction: { ...n.junction } } : {}), links, ...(n.kreuzung ? { group: { k: n.kreuzung, ...(n.flaeche ? { f: n.flaeche } : {}) } } : {}) };
}

/** Knoteneinstellungen und Zuordnungen an Durchgangsknoten, nach Knoten-ID */
export function deriveNodes(net: Net): { junctions: Record<string, JunctionSettings>; stripLinks: Record<string, string>; groups: Record<string, NodeGroup> } {
  const junctions: Record<string, JunctionSettings> = {};
  const stripLinks: Record<string, string> = {};
  const groups: Record<string, NodeGroup> = {};
  for (const n of Object.values(net.nodes)) {
    const d = deriveNode(n);
    if (d.junction) junctions[n.id] = d.junction;
    if (d.group) groups[n.id] = d.group;
    Object.assign(stripLinks, d.links);
  }
  return { junctions, stripLinks, groups };
}

/** Alle Straßen, Knoteneinstellungen und Streifen-Zuordnungen im Darstellungsformat */
export function toRoads(net: Net): {
  roads: Road[];
  junctions: Record<string, JunctionSettings>;
  stripLinks: Record<string, string>;
  /** feste Kreuzungszugehörigkeit je Knoten */
  groups: Record<string, NodeGroup>;
  /** je Straße: was jeder ihrer Punkte im Netz ist */
  refs: Record<string, PointRef[]>;
} {
  const roads: Road[] = [];
  const refs: Record<string, PointRef[]> = {};
  const { junctions, stripLinks, groups } = deriveNodes(net);
  for (const c of Object.values(net.corridors)) {
    const d = deriveRoad(net, c);
    roads.push(d.road);
    refs[c.id] = d.refs;
    Object.assign(stripLinks, d.links);
  }
  return { roads, junctions, stripLinks, groups, refs };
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
  for (const field of ['roles', 'armCrossing', 'stopAt'] as const) {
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
  // Punkte im Inneren eines Bauwerks verbinden sich nur mit derselben Ebene — oder mit dem Ende
  // einer anderen Straße (Rampe auf die Brücke)
  const ends = new Set<string>();
  for (const r of p.roads) if (r.points.length) ends.add(posKey(r.points[0])).add(posKey(r.points[r.points.length - 1]));
  const keyOf = (r: Road, i: number) => {
    const k = posKey(r.points[i]);
    const x = ends.has(k) ? undefined : r.structures?.find((s) => s.layer !== 0 && s.from < i && i < s.to);
    return x ? `${k}@${x.layer}` : k;
  };
  const shared = new Map<string, Set<string>>();
  for (const r of p.roads) r.points.forEach((_, i) => shared.set(keyOf(r, i), (shared.get(keyOf(r, i)) ?? new Set()).add(r.id)));
  const nodeAt = new Map<string, string>();
  /** je Knoten: alte Arm-ID → neue */
  const armMap = new Map<string, Map<string, string>>();
  const mapArm = (node: string, from: string, to: string) => {
    let m = armMap.get(node);
    if (!m) armMap.set(node, (m = new Map()));
    if (!m.has(from)) m.set(from, to);
  };
  const node = (q: LngLat, k: string, osm?: number, mark?: EndMark) => {
    let id = nodeAt.get(k);
    if (!id) {
      id = uid();
      nodeAt.set(k, id);
      net.nodes[id] = { id, pos: [q[0], q[1]] };
      if (p.junctions?.[posKey(q)]) net.nodes[id].junction = structuredClone(p.junctions[posKey(q)]);
    }
    const n = net.nodes[id];
    if (osm && !n.osm) n.osm = osm;
    // abgeschnitten gewinnt (gemeinsamer Punkt zweier Teile)
    if (mark?.cut !== undefined) n.cut = n.cut || mark.cut;
    if (mark?.role && !n.role) n.role = mark.role;
    return id;
  };
  for (const r of p.roads) {
    if (r.points.length < 2) continue;
    const cuts = [0];
    for (let i = 1; i < r.points.length - 1; i++) if ((shared.get(keyOf(r, i))?.size ?? 0) >= 2) cuts.push(i);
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
      const structures = cleanSpans(
        (r.structures ?? [])
          .filter((x) => x.to > i0 && x.from < i1)
          .map((x) => ({ kind: x.kind, layer: x.layer, from: fractionOfVertex(pts, Math.max(x.from, i0) - i0), to: fractionOfVertex(pts, Math.min(x.to, i1) - i0) })),
      );
      const a = node(pts[0], keyOf(r, i0), k === 0 ? r.osm?.a : undefined, k === 0 ? r.ends?.a : undefined);
      const b = node(pts[pts.length - 1], keyOf(r, i1), k === cuts.length - 2 ? r.osm?.b : undefined, k === cuts.length - 2 ? r.ends?.b : undefined);
      mapArm(a, `${r.id}:f`, armKey(id, 'a'));
      mapArm(b, `${r.id}:b`, armKey(id, 'b'));
      const islands = islandsOn(pts, r.islands);
      net.corridors[id] = { id, name: r.name, a, b, shape: pts.slice(1, -1).map((q) => [q[0], q[1]]), cross, smooth: r.smooth, ...(r.speed ? { speed: r.speed } : {}), ...(r.osm?.ways?.length ? { osm: [...r.osm.ways] } : {}), ...(structures ? { structures } : {}), ...(r.cls ? { cls: r.cls } : {}), ...(r.dtv ? { dtv: r.dtv } : {}), ...(r.svz ? { svz: r.svz } : {}), ...(r.ref ? { ref: r.ref } : {}), ...(islands.length ? { islands } : {}) };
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
  for (const field of ['roles', 'armCrossing', 'stopAt'] as const) {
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
  for (const field of ['roles', 'armCrossing', 'stopAt'] as const) {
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
 * gezogene Knoten und seine Straßen); Stellen auf einer anderen Ebene als `level` zählen nicht.
 */
export function anchorAt(net: Net, p: LngLat, tol = 0.05, skipNode?: string, skipCorridors?: Set<string>, level = 0): Anchor {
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
          // andere Ebene (Brücke, Tunnel): kein Anschluss
          if (levelAt(c, at) !== level) break;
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

/** Name, Glättung, Höchstgeschwindigkeit, Straßenart, DTV */
export function setCorridorProps(net: Net, cid: string, patch: { name?: string; smooth?: boolean; speed?: number | undefined; cls?: RoadClass | undefined; dtv?: number | undefined }) {
  const c = net.corridors[cid];
  touchCorridor(net, cid);
  if (patch.name !== undefined) c.name = patch.name;
  if (patch.smooth !== undefined) c.smooth = patch.smooth;
  if ('speed' in patch) {
    if (patch.speed) c.speed = patch.speed;
    else delete c.speed;
  }
  if ('cls' in patch) {
    if (patch.cls) c.cls = patch.cls;
    else delete c.cls;
  }
  if ('dtv' in patch) {
    if (patch.dtv && patch.dtv > 0) c.dtv = patch.dtv;
    else delete c.dtv;
    delete c.svz;
  }
}

/** Offenes Ende als Zufahrt oder Sackgasse festlegen (undefined = automatisch) */
export function setEndRole(net: Net, nodeId: string, role: EndRole | undefined) {
  const n = net.nodes[nodeId];
  if (!n || n.role === role) return;
  touchNode(net, nodeId);
  if (role) n.role = role;
  else delete n.role;
}

/** Sperrliste sortiert setzen (leer = Feld entfällt) */
function setFilterList(c: Corridor, list: number[], field: 'filters' | 'islands' = 'filters') {
  const clean = [...new Set(list.filter((f) => Number.isFinite(f)).map((f) => Math.min(1, Math.max(0, f))))].sort((a, b) => a - b);
  if (clean.length) c[field] = clean;
  else delete c[field];
}

/** Lagen (0…1) der Inseln, die auf dieser Linie liegen (≤ 3 m daneben) */
function islandsOn(pts: LngLat[], list?: { p: LngLat }[]): number[] {
  if (!list?.length || pts.length < 2) return [];
  const kx = 111320 * Math.cos((pts[0][1] * Math.PI) / 180), ky = 111320;
  const q = pts.map((p) => [p[0] * kx, p[1] * ky]);
  let total = 0;
  const cum = [0];
  for (let i = 1; i < q.length; i++) cum.push((total += Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1])));
  const out: number[] = [];
  for (const { p } of list) {
    const c = [p[0] * kx, p[1] * ky];
    let best = { d: Infinity, s: 0 };
    for (let i = 1; i < q.length; i++) {
      const [a, b] = [q[i - 1], q[i]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1e-9;
      const u = Math.max(0, Math.min(1, ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy) / (l * l)));
      const d = Math.hypot(a[0] + dx * u - c[0], a[1] + dy * u - c[1]);
      if (d < best.d) best = { d, s: cum[i - 1] + u * l };
    }
    // nicht am Ende (Kreuzungsfläche)
    if (best.d <= 3 && total > 0 && best.s > 4 && best.s < total - 4) out.push(best.s / total);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** Abschnitt (Ereignis k) des Straßenzugs: Lage von–bis */
export function eventRange(c: Corridor, k: number): [number, number] {
  return [c.cross[k]?.at ?? 0, c.cross[k + 1]?.at ?? 1];
}

/** Durchfahrtsperren im Abschnitt k (Lagen) */
export function filtersIn(c: Corridor, k: number): number[] {
  const [a0, a1] = eventRange(c, k);
  const last = k >= c.cross.length - 1;
  return (c.filters ?? []).filter((f) => f >= a0 && (f < a1 || (last && f <= a1)));
}

/** Abschnitt k für Kfz sperren/freigeben */
export function setSectionFilter(net: Net, cid: string, k: number, on: boolean) {
  const c = net.corridors[cid];
  if (!c) return;
  const inside = filtersIn(c, k);
  if (on === inside.length > 0) return;
  touchCorridor(net, cid);
  const [a0, a1] = eventRange(c, k);
  setFilterList(c, on ? [...(c.filters ?? []), (a0 + a1) / 2] : (c.filters ?? []).filter((f) => !inside.includes(f)));
}

/** Ganzen Straßenzug sperren/freigeben */
export function setCorridorFilter(net: Net, cid: string, on: boolean) {
  const c = net.corridors[cid];
  if (!c) return;
  const open = c.cross.map((_, k) => k).filter((k) => !filtersIn(c, k).length);
  if (on ? !open.length : !c.filters?.length) return;
  touchCorridor(net, cid);
  if (!on) delete c.filters;
  else setFilterList(c, [...(c.filters ?? []), ...open.map((k) => { const [a0, a1] = eventRange(c, k); return (a0 + a1) / 2; })]);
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
  const spansA = sliceSpans(c.structures, 0, cut), spansB = sliceSpans(c.structures, cut, 1);
  net.corridors[secondId] = { ...structuredClone(c), id: secondId, a: nodeId, b: far, shape: second.slice(1, -1), cross: structuredClone(crossB) };
  c.b = nodeId;
  c.shape = first.slice(1, -1);
  c.cross = crossA;
  if (spansA) c.structures = spansA;
  else delete c.structures;
  if (spansB) net.corridors[secondId].structures = spansB;
  else delete net.corridors[secondId].structures;
  setFilterList(c, (c.filters ?? []).filter((f) => f < cut).map((f) => f / cut));
  setFilterList(net.corridors[secondId], (net.corridors[secondId].filters ?? []).filter((f) => f >= cut).map((f) => (f - cut) / (1 - cut)));
  setFilterList(c, (c.islands ?? []).filter((f) => f < cut).map((f) => f / cut), 'islands');
  setFilterList(net.corridors[secondId], (net.corridors[secondId].islands ?? []).filter((f) => f >= cut).map((f) => (f - cut) / (1 - cut)), 'islands');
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
  if (c.structures) c.structures = cleanSpans(c.structures.map((x) => ({ ...x, from: 1 - x.to, to: 1 - x.from })))!;
  if (c.filters) setFilterList(c, c.filters.map((f) => 1 - f));
  if (c.islands) setFilterList(c, c.islands.map((f) => 1 - f), 'islands');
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
  const [x, y] = list;
  if (x === y || x.name !== y.name || x.smooth !== y.smooth || x.speed !== y.speed) return false;
  if (x.filters?.length || y.filters?.length) return false;
  // andere Straßenart: eigener Straßenzug
  if ((x.cls && y.cls && x.cls !== y.cls) || (x.ref ?? '') !== (y.ref ?? '')) return false;
  if ((x.a === nodeId) === (x.b === nodeId) || (y.a === nodeId) === (y.b === nodeId)) return false;
  const xLast = x.b === nodeId ? x.cross[x.cross.length - 1].profile : x.cross[0].profile;
  const yFirst = y.a === nodeId ? y.cross[0].profile : y.cross[y.cross.length - 1].profile;
  const xs = x.b === nodeId ? xLast : flipProfile(xLast), ys = y.a === nodeId ? yFirst : flipProfile(yFirst);
  if (!sameCross(xs, ys)) return false;
  return joinAt(net, nodeId, x.id, y.id, true) !== null;
}

const flipProfile = (prof: Strip[]) => prof.slice().reverse().map((s) => ({ ...s, dir: -s.dir as 1 | -1 }));

/**
 * Zwei Straßenzüge am Knoten zu einem verbinden (der erste behält ID, Name und Tempo). Wechselt der
 * Querschnitt dort, entsteht ein Ereignis. `drop`: Knoten danach entfernen (es hängt sonst nichts
 * mehr daran). Gibt die Lage der alten Grenze im verbundenen Straßenzug zurück, null = nicht möglich.
 */
export function joinAt(net: Net, nodeId: string, xId: string, yId: string, drop: boolean): number | null {
  let x = net.corridors[xId], y = net.corridors[yId];
  if (!x || !y || x === y) return null;
  if ((x.a === nodeId) === (x.b === nodeId) || (y.a === nodeId) === (y.b === nodeId)) return null;
  const xEnd = x.b === nodeId ? x.a : x.b, yEnd = y.a === nodeId ? y.b : y.a;
  if (xEnd === yEnd) return null; // würde einen Ring ohne Knoten ergeben
  // x endet am Knoten, y beginnt dort
  if (x.b !== nodeId) reverseCorridor(net, x.id);
  if (y.a !== nodeId) reverseCorridor(net, y.id);
  [x, y] = [net.corridors[x.id], net.corridors[y.id]];
  touchCorridor(net, x.id);
  touchCorridor(net, y.id);
  touchNode(net, nodeId);
  const lastX = x.cross[x.cross.length - 1].profile;
  const same = sameCross(lastX, y.cross[0].profile);
  // gleicher Querschnitt: y verliert seinen ersten, dessen Streifen heißen nun wie die von x
  const ren = new Map<string, string>();
  if (same) y.cross[0].profile.forEach((s, i) => lastX[i] && s.id !== lastX[i].id && ren.set(s.id, lastX[i].id));
  const lx = corridorLength(net, x), ly = corridorLength(net, y), L = lx + ly || 1;
  const cut = lx / L;
  const tail = (same ? y.cross.slice(1) : y.cross).map((e, i) => ({ ...e, at: cut + e.at * (1 - cut), ...(same && i === 0 && e.links ? { links: renameLinks(e.links, ren) } : {}) }));
  x.cross = [...x.cross.map((e) => ({ ...e, at: e.at * cut })), ...tail];
  const spans = cleanSpans([...(x.structures ?? []).map((e) => ({ ...e, from: e.from * cut, to: e.to * cut })), ...(y.structures ?? []).map((e) => ({ ...e, from: cut + e.from * (1 - cut), to: cut + e.to * (1 - cut) }))]);
  if (spans) x.structures = spans;
  else delete x.structures;
  setFilterList(x, [...(x.filters ?? []).map((f) => f * cut), ...(y.filters ?? []).map((f) => cut + f * (1 - cut))]);
  setFilterList(x, [...(x.islands ?? []).map((f) => f * cut), ...(y.islands ?? []).map((f) => cut + f * (1 - cut))], 'islands');
  x.smooth = x.smooth && y.smooth;
  if (!x.cls && y.cls) x.cls = y.cls;
  if (!x.dtv && y.dtv) {
    x.dtv = y.dtv;
    if (y.svz) x.svz = y.svz;
  }
  if (!x.ref && y.ref) x.ref = y.ref;
  x.shape = [...x.shape, net.nodes[nodeId].pos, ...y.shape];
  const far = y.b;
  x.b = far;
  delete net.corridors[y.id];
  moveArm(net, nodeId, armKey(x.id, 'b'), null);
  moveArm(net, nodeId, armKey(y.id, 'a'), null);
  if (drop) delete net.nodes[nodeId];
  moveArm(net, far, armKey(y.id, 'b'), armKey(x.id, 'b'));
  // keine Verziehung dazwischen: am fernen Ende gelten jetzt die Streifen-IDs von x
  if (same && y.cross.length === 1) renameStripsAt(net, far, ren);
  return cut;
}

/** Kreuzungseinstellungen zweier Knoten zusammenführen (die von `into` haben Vorrang) */
function mergeSettings(into: NetNode, from: NetNode) {
  if (from.junction) {
    if (!into.junction) into.junction = from.junction;
    else {
      const st = into.junction;
      if (from.junction.roles) st.roles = { ...from.junction.roles, ...st.roles };
      if (from.junction.armCrossing) st.armCrossing = { ...from.junction.armCrossing, ...st.armCrossing };
      if (from.junction.stopAt) st.stopAt = { ...from.junction.stopAt, ...st.stopAt };
      if (from.junction.connections) st.connections = { ...from.junction.connections, ...st.connections };
    }
  }
  if (from.links) into.links = { ...from.links, ...into.links };
  if (from.osm && !into.osm) into.osm = from.osm;
  if (from.cut !== undefined && into.cut === undefined) into.cut = from.cut;
  if (from.role && !into.role) into.role = from.role;
  if (from.kreuzung && !into.kreuzung) {
    into.kreuzung = from.kreuzung;
    if (from.flaeche) into.flaeche = from.flaeche;
  }
}

/**
 * Kreuzungen festhalten: je Gruppe (Flächen aus Knoten) eine Kreuzung; die bisherige Zugehörigkeit
 * dieser Knoten entfällt. Ein einzelner Knoten bleibt ohne Angabe (wird erkannt), außer `single`.
 */
export function setKreuzungen(net: Net, groups: string[][][], single = false) {
  for (const parts of groups) {
    const live = parts.map((p) => p.filter((id) => net.nodes[id])).filter((p) => p.length);
    if (!live.length) continue;
    const k = single || live.length > 1 || live[0].length > 1 ? uid() : undefined;
    for (const part of live) {
      const f = part.length > 1 ? uid() : undefined;
      for (const id of part) {
        const n = net.nodes[id];
        if (n.kreuzung === k && n.flaeche === f) continue;
        touchNode(net, id);
        if (k) n.kreuzung = k;
        else delete n.kreuzung;
        if (f) n.flaeche = f;
        else delete n.flaeche;
      }
    }
  }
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
  if (st) for (const field of ['roles', 'armCrossing', 'stopAt'] as const) {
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

/** Bauwerk zwischen den Lagen at0 < at1 setzen (null = ebenerdig); davor und danach bleibt alles */
export function setStructure(net: Net, cid: string, at0: number, at1: number, st: Structure | null) {
  const c = net.corridors[cid];
  touchCorridor(net, cid);
  if (at0 < 1e-4) at0 = 0;
  if (at1 > 1 - 1e-4) at1 = 1;
  const rest: Span[] = [];
  for (const x of c.structures ?? []) {
    if (x.to <= at0 + 1e-9 || x.from >= at1 - 1e-9) rest.push({ ...x });
    else {
      if (x.from < at0) rest.push({ ...x, to: at0 });
      if (x.to > at1) rest.push({ ...x, from: at1 });
    }
  }
  if (st) rest.push({ ...normStructure(st), from: at0, to: at1 });
  const next = cleanSpans(rest);
  if (next) c.structures = next;
  else delete c.structures;
}

/** Richtung eines Arms vom Knoten weg (Sehne über die ersten 10 m, lokale Meter) */
function armDir(net: Net, c: Corridor, end: End): Vec {
  const pts = corridorPoints(net, c);
  const line = end === 'a' ? pts : pts.slice().reverse();
  const proj = localProjection(line[0]);
  const q = line.map(proj.fwd);
  let acc = 0, p = q[q.length - 1];
  for (let i = 1; i < q.length; i++) {
    const l = Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]);
    if (acc + l >= 10) {
      const t = (10 - acc) / (l || 1);
      p = [q[i - 1][0] + (q[i][0] - q[i - 1][0]) * t, q[i - 1][1] + (q[i][1] - q[i - 1][1]) * t];
      break;
    }
    acc += l;
  }
  const l = Math.hypot(p[0], p[1]) || 1;
  return [p[0] / l, p[1] / l];
}

/**
 * Kreuzungen an den Enden der Bauwerke eines Straßenzugs auflösen: Endet eine Brücke oder ein Tunnel
 * an einem Kreuzungsknoten mit vier Armen (je zwei gegenüber), laufen beide Straßen dort durch,
 * der Knoten entfällt und das Bauwerk reicht über die gekreuzte Straße hinaus. Gibt die
 * Straßenzüge zurück, die dabei verbunden wurden.
 */
export function liftCrossings(net: Net, cid: string): string[] {
  const out: string[] = [];
  for (let guard = 0; guard < 8; guard++) {
    const c = net.corridors[cid];
    if (!c) break;
    let done = true;
    for (const end of ['a', 'b'] as End[]) {
      const level = levelAtEnd(c, end);
      const nodeId = c[end];
      if (!level || !net.nodes[nodeId]) continue;
      const arms = armsAt(net, nodeId);
      if (arms.length !== 4 || new Set(arms.map((x) => x.c.id)).size !== 4) continue;
      const dirs = arms.map((x) => armDir(net, x.c, x.end));
      const mine = arms.findIndex((x) => x.c.id === cid);
      const cos = (i: number, j: number) => dirs[i][0] * dirs[j][0] + dirs[i][1] * dirs[j][1];
      const others = [0, 1, 2, 3].filter((i) => i !== mine);
      const along = others.reduce((m, i) => (cos(mine, i) < cos(mine, m) ? i : m), others[0]);
      const [o1, o2] = others.filter((i) => i !== along);
      if (cos(mine, along) > -0.85 || cos(o1, o2) > -0.85) continue;
      if (levelAtEnd(arms[o1].c, arms[o1].end) === level || levelAtEnd(arms[o2].c, arms[o2].end) === level) continue;
      // Platz über der gekreuzten Straße: halbe Breite plus Rand
      const half = Math.max(...[o1, o2].map((i) => {
        const x = arms[i];
        const prof = x.end === 'a' ? x.c.cross[0].profile : x.c.cross[x.c.cross.length - 1].profile;
        return prof.reduce((w, s) => w + s.width, 0) / 2;
      }));
      const nextId = arms[along].c.id, oa = arms[o1].c.id, ob = arms[o2].c.id;
      const cut = joinAt(net, nodeId, cid, nextId, false);
      if (cut === null) continue;
      if (joinAt(net, nodeId, oa, ob, true) === null) {
        // gekreuzte Straße bleibt am Knoten (Ring) — Knoten behalten
      }
      const j = net.corridors[cid];
      const L = corridorLength(net, j) || 1;
      const ext = (half + 4) / L;
      const span = j.structures?.find((x) => Math.abs(x.to - cut) < 1e-6 || Math.abs(x.from - cut) < 1e-6);
      if (span) {
        if (Math.abs(span.to - cut) < 1e-6) setStructure(net, cid, span.from, Math.min(1, cut + ext), span);
        else setStructure(net, cid, Math.max(0, cut - ext), span.to, span);
      }
      out.push(cid, oa);
      done = false;
      break;
    }
    if (done) break;
  }
  return out;
}

/**
 * Kreuzungen eines (neu gezeichneten) Straßenzugs mit anderen: an jedem Schnittpunkt werden beide
 * geteilt und über einen gemeinsamen Knoten verbunden. Schnitte nahe einem Ende zählen nicht —
 * dort hat das Einrasten schon entschieden — und ebenso wenig Schnitte verschiedener Ebenen.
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
            // verschiedene Ebenen (Brücke, Tunnel) kreuzen ohne Knoten
            if (levelAt(c, sP / LP) !== levelAt(o, sQ / LQ)) continue;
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
        for (const rec of [st?.roles, st?.armCrossing, st?.stopAt] as (Record<string, unknown> | undefined)[])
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
    if ((n.junction && !e.junction) || (n.osm && !e.osm) || n.junction?.roles || n.junction?.armCrossing || n.junction?.stopAt || (n.cut !== undefined && e.cut === undefined)) {
      touchNode(net, existing);
      if (n.junction && !e.junction) e.junction = n.junction;
      else if (n.junction && e.junction) mergeSettings(e, { ...n, links: undefined });
      if (n.osm && !e.osm) e.osm = n.osm;
      if (n.cut !== undefined && e.cut === undefined) e.cut = n.cut;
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
    for (const field of ['roles', 'armCrossing', 'stopAt'] as const) {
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
