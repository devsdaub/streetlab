/**
 * Bestand aus OpenStreetMap übernehmen: die Straßen eines Kartenausschnitts mit Fahrstreifen,
 * Abbiegepfeilen, Bus- und Radstreifen, Parken, Gehwegen und Straßenbäumen nachbauen.
 * Reine Umrechnung ohne DOM — der Prüfstand (scripts/osm-test.mjs) nutzt sie direkt.
 */
import { localProjection, type Vec } from './geometry';
import { defaultJunction, makeStrip, normStructure, reverseProfile, uid, type ArmRole, type Crossing, type EndMark, type JunctionSettings, type LngLat, type Road, type Strip, type Structure, type Turn } from './model';
import { mergeDualCarriageways, planDualCarriageways, type DualPiece } from './osmdual';
import { classFromHighway } from './simdemand';

/** west, süd, ost, nord */
export type BBox = [number, number, number, number];
type Tags = Record<string, string>;
interface OsmNode { type: 'node'; id: number; lat: number; lon: number; tags?: Tags }
interface OsmWay { type: 'way'; id: number; nodes: number[]; tags?: Tags }
export interface OsmData { elements: { type: string }[] }

export interface OsmImport {
  roads: Road[];
  junctions: Record<string, JunctionSettings>;
  /** Vorfahrt je Knoten nach Armrichtung (Grad) */
  arms?: Record<string, { deg: number; role?: ArmRole; inb?: boolean; stop?: number }[]>;
  /** Nahtstellen an Kachelgrenzen (Knotenschlüssel) */
  seams?: string[];
  /** Teilschlüssel je Straße */
  keys?: string[];
  /** Teile, die noch auf Daten warten */
  pending?: number;
  stats: { roads: number; trees: number; signals: number; roundabouts: number };
}

/** Straßenklassen, die übernommen werden; Rang für Vorfahrt und Kreuzungsradius */
const RANK: Record<string, number> = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2, unclassified: 1, residential: 1, living_street: 0, pedestrian: 0 };
const CLASSES = [...Object.keys(RANK), 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link'];
const LANE_WIDTH: Record<string, number> = { motorway: 3.75, trunk: 3.5, primary: 3.25, secondary: 3.25, tertiary: 3.0, unclassified: 3.0, residential: 2.75, living_street: 2.75 };
const baseClass = (hw: string) => hw.replace(/_link$/, '');

export function overpassQuery([w, s, e, n]: BBox): string {
  const b = `(${s},${w},${n},${e})`;
  return (
    `[out:json][timeout:60];(way["highway"~"^(${CLASSES.join('|')})$"]${b};` +
    `node["natural"="tree"]${b};way["natural"="tree_row"]${b};` +
    `node["highway"~"^(traffic_signals|mini_roundabout|crossing|give_way|stop)$"]${b};node["traffic_calming"="island"]${b};way["area:highway"="traffic_island"]${b};);out body;>;out skel qt;`
  );
}

// ---- Querschnitt aus den Tags ------------------------------------------------

const num = (v?: string) => {
  const x = parseFloat((v ?? '').replace(',', '.'));
  return Number.isFinite(x) ? x : undefined;
};
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
type Side = 'left' | 'right';

const isOneway = (t: Tags, hw: string) =>
  ['yes', '1', 'true', '-1'].includes(t.oneway) || t.junction === 'roundabout' || t.junction === 'circular' || ((hw === 'motorway' || hw === 'motorway_link') && t.oneway !== 'no');

/** Fahrstreifen [in Wegrichtung, dagegen] */
function laneCounts(t: Tags, hw: string): [number, number] {
  // ohne lanes: Zahl der Pfeilangaben
  const cnt = (k: string) => (t[k] ? t[k].split('|').length : undefined);
  const n = num(t.lanes), f = num(t['lanes:forward']) ?? (n === undefined ? cnt('turn:lanes:forward') : undefined), b = num(t['lanes:backward']) ?? (n === undefined ? cnt('turn:lanes:backward') : undefined);
  if (isOneway(t, hw)) {
    const k = Math.max(1, Math.round(f ?? b ?? n ?? cnt('turn:lanes') ?? (baseClass(hw) === 'motorway' || baseClass(hw) === 'trunk' ? 2 : 1)));
    return t.oneway === '-1' ? [0, k] : [k, 0];
  }
  if (f !== undefined && b !== undefined) return [Math.max(1, f), Math.max(1, b)];
  if (n === undefined || n <= 2) return [1, 1];
  const ff = f ?? (b !== undefined ? n - b : Math.ceil(n / 2));
  return [Math.max(1, ff), Math.max(1, n - ff)];
}

/** Abbiegerichtungen einer Spur (OSM: through, left, slight_right;through …) */
export function turnOf(v?: string): Turn | undefined {
  if (!v || v === 'none') return undefined;
  let l = false, s = false, r = false;
  for (const x of v.split(';')) {
    if (x.startsWith('merge')) continue;
    if (x.includes('left')) l = true;
    else if (x.includes('right')) r = true;
    else if (x === 'through') s = true;
  }
  if (l && s && r) return 'all';
  if (l && s) return 'left-straight';
  if (r && s) return 'right-straight';
  if (l && r) return 'left-right';
  return l ? 'left' : r ? 'right' : s ? 'straight' : undefined;
}

/** Liste je Spur in Fahrtrichtung von links nach rechts (`key:forward`, bei Einbahn auch `key`) */
function perLane(t: Tags, key: string, forward: boolean, oneway: boolean, n: number): (string | undefined)[] {
  const raw = t[`${key}:${forward ? 'forward' : 'backward'}`] ?? (oneway && forward === (t.oneway !== '-1') ? t[key] : undefined);
  const list = raw?.split('|');
  return list && list.length === n ? list : Array(n).fill(undefined);
}

function bikeOn(t: Tags, s: Side): 'lane' | 'track' | undefined {
  const general = t.cycleway;
  let v: string | undefined = t[`cycleway:${s}`] ?? t['cycleway:both'];
  if (v === undefined && general) {
    if (general.startsWith('opposite')) v = s === 'left' ? general.replace('opposite_', '') : undefined;
    else v = general;
  }
  if (v === 'lane' || v === 'opposite_lane') return 'lane';
  if (v === 'track' || v === 'opposite_track') return 'track';
  return undefined;
}

/** Parkwinkel je Seite (neues Schema parking:*, altes parking:lane:*), undefined = kein Parken */
function parkingOn(t: Tags, s: Side): 0 | 45 | 90 | undefined {
  const v = t[`parking:${s}`] ?? t['parking:both'];
  if (v !== undefined) {
    if (!['lane', 'street_side', 'half_on_kerb', 'on_kerb', 'shoulder', 'yes'].includes(v)) return undefined;
    const o = t[`parking:${s}:orientation`] ?? t['parking:both:orientation'];
    return o === 'diagonal' ? 45 : o === 'perpendicular' ? 90 : 0;
  }
  const old = t[`parking:lane:${s}`] ?? t['parking:lane:both'];
  if (old === 'diagonal') return 45;
  if (old === 'perpendicular') return 90;
  return old === 'parallel' || old === 'marked' || old === 'yes' ? 0 : undefined;
}

function sidewalkOn(t: Tags, s: Side, hw: string): boolean {
  const per = t[`sidewalk:${s}`] ?? t['sidewalk:both'];
  if (per) return per !== 'no' && per !== 'none';
  const v = t.sidewalk;
  if (v) return v === 'both' || v === 'yes' || v === 'separate' || v === s;
  // nicht erfasst: innerorts üblich, außer an Schnellstraßen, Rampen und verkehrsberuhigten Bereichen
  const base = baseClass(hw);
  if (hw.endsWith('_link') || base === 'motorway' || base === 'trunk' || base === 'living_street') return false;
  // Kraftfahrstraße, Fußverbot, außerorts: kein Gehweg
  if (t.motorroad === 'yes' || t.foot === 'no') return false;
  if (/rural/.test(t['zone:traffic'] ?? '') || /rural/.test(t['source:maxspeed'] ?? '') || (num(t.maxspeed) ?? 0) >= 70) return false;
  // Brücke einer Richtungsfahrbahn: kein Gehweg
  if (isOneway(t, hw) && RANK[base] >= 3 && t.bridge && t.bridge !== 'no') return false;
  // getrennte Richtungsfahrbahn: nur außen (in Fahrtrichtung rechts)
  if (isOneway(t, hw) && RANK[base] >= 2) return s === (t.oneway === '-1' ? 'left' : 'right');
  return true;
}

const PARK_WIDTH = { 0: 2.0, 45: 4.6, 90: 5.0 } as const;

/**
 * Querschnitt in Wegrichtung (links → rechts). `trees` legt Baumstreifen an die Seiten:
 * Fahrbahn | Parken | Bäume | Radweg (Hochbord) | Gehweg.
 */
export function profileFromTags(t: Tags, trees: { left: boolean; right: boolean } = { left: false, right: false }): Strip[] {
  const hw = t.highway;
  if (hw === 'pedestrian') return [makeStrip('sidewalk', clamp(num(t.width) ?? 6, 3, 20))];
  const oneway = isOneway(t, hw);
  const [nf, nb] = laneCounts(t, hw);

  const park = { left: parkingOn(t, 'left'), right: parkingOn(t, 'right') };
  const bike = { left: bikeOn(t, 'left'), right: bikeOn(t, 'right') };
  // Fahrstreifenbreite aus der Fahrbahnbreite, sonst nach Straßenklasse
  let laneW = LANE_WIDTH[baseClass(hw)] ?? 3.0;
  const width = num(t.width) ?? num(t['width:carriageway']);
  if (width && nf + nb > 0) {
    const side = (s: Side) => (park[s] !== undefined && t[`parking:${s}`] !== 'street_side' ? PARK_WIDTH[park[s]!] : 0) + (bike[s] === 'lane' ? 1.85 : 0);
    laneW = clamp((width - side('left') - side('right')) / (nf + nb), 2.5, 3.75);
  }

  const lanes = (forward: boolean, n: number): Strip[] => {
    const turns = perLane(t, 'turn:lanes', forward, oneway, n);
    const bus = perLane(t, 'bus:lanes', forward, oneway, n).map((x, i) => x ?? perLane(t, 'psv:lanes', forward, oneway, n)[i]);
    const list = turns.map((tv, i) => {
      const s = makeStrip(bus[i] === 'designated' ? 'bus' : 'drive', bus[i] === 'designated' ? 3.25 : laneW, forward ? 1 : -1);
      const turn = turnOf(tv);
      if (turn) s.turn = turn;
      return s;
    });
    // in Fahrtrichtung links → rechts; gegen die Wegrichtung liegt das in Zeichenrichtung umgekehrt
    return forward ? list : list.reverse();
  };

  const outer = (s: Side): Strip[] => {
    const dirOf = (): 1 | -1 => {
      if (s === 'right') return 1;
      if (!oneway) return -1;
      const own = t['cycleway:left:oneway'];
      return own === '-1' || t.oneway === '-1' || t['oneway:bicycle'] === 'no' || t.cycleway?.startsWith('opposite') ? -1 : 1;
    };
    const list: Strip[] = [];
    if (bike[s] === 'lane') list.push(makeStrip('bike', clamp(num(t[`cycleway:${s}:width`]) ?? 1.85, 1.25, 3), dirOf()));
    if (park[s] !== undefined) {
      const p = makeStrip('parking', PARK_WIDTH[park[s]!]);
      if (park[s]) p.parkAngle = park[s] as 45 | 90;
      list.push(p);
    }
    if (trees[s]) list.push({ ...makeStrip('green', 2.0), planting: 'trees' });
    if (bike[s] === 'track') {
      if (t[`cycleway:${s}:oneway`] === 'no') list.push(makeStrip('bike', 1.6, -1), makeStrip('bike', 1.6, 1));
      else list.push(makeStrip('bike', clamp(num(t[`cycleway:${s}:width`]) ?? 2.0, 1.25, 3), dirOf()));
    }
    if (sidewalkOn(t, s, hw)) {
      const w = num(t[`sidewalk:${s}:width`] ?? t['sidewalk:both:width'] ?? t['sidewalk:width']);
      list.push(makeStrip('sidewalk', clamp(w ?? 2.5, 1.5, 6)));
    }
    // von der Fahrbahn nach außen aufgebaut; links in Zeichenrichtung also umgekehrt
    return s === 'left' ? list.reverse() : list;
  };

  const back = lanes(false, nb);
  const fwd = lanes(true, nf);
  // Wohnstraßen ohne Markierung: keine Mittellinie zwischen den Richtungen
  const unmarked = t.lane_markings === 'no' || (!t.lanes && ['residential', 'living_street', 'unclassified'].includes(baseClass(hw)));
  if (unmarked && back.length && fwd.length) back[back.length - 1].lineRight = 'none';
  return [...outer('left'), ...back, ...fwd, ...outer('right')];
}

// ---- Bauwerke: bridge, tunnel, covered, layer -----------------------------------

/**
 * Bauwerk eines Wegs: Brücke (bridge=*), Tunnel (tunnel=*), Durchfahrt/Überdachung
 * (tunnel=building_passage, covered=*), sonst nur nach layer (> 0 oben, < 0 unten); null = Gelände.
 */
export function structureFromTags(t: Tags): Structure | null {
  const layer = num(t.layer);
  const on = (v?: string) => !!v && v !== 'no';
  if (t.tunnel === 'building_passage') return { kind: 'covered', layer: 0 };
  if (on(t.bridge)) return normStructure({ kind: 'bridge', layer });
  if (on(t.tunnel)) return normStructure({ kind: 'tunnel', layer });
  if (on(t.covered)) return layer && layer < 0 ? normStructure({ kind: 'tunnel', layer }) : { kind: 'covered', layer: 0 };
  if (layer && layer > 0) return normStructure({ kind: 'bridge', layer });
  if (layer && layer < 0) return normStructure({ kind: 'tunnel', layer });
  return null;
}

/** Schlüssel des Bauwerks (gleich = Wegstücke dürfen zu einer Straße werden) */
const structureKey = (t: Tags) => {
  const s = structureFromTags(t);
  return s ? `${s.kind}${s.layer}` : '';
};


// ---- Regelung je Zufahrt aus Ampel-, Vorfahrt- und Stoppknoten ----------------

/** Regelung, die ein Knoten-Tag einer Zufahrt gibt */
type ControlRule = 'signal' | 'yield' | 'stop';
/** Fund: Kreuzungsknoten, Richtung zur Zufahrt (Grad, mathematisch), Abstand */
export interface ControlHit {
  junction: number;
  at: LngLat;
  deg: number;
  rule: ControlRule;
  dist: number;
  /** Ampel ohne Richtung bzw. auf dem Kreuzungsknoten: ganze Kreuzung */
  wide?: boolean;
}

const COMPASS: Record<string, number> = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
/** Gradzahl oder Himmelsrichtung, sonst undefined */
const compassOf = (v?: string) => (v === undefined ? undefined : v in COMPASS ? COMPASS[v] : /^\d+(\.\d+)?$/.test(v) ? parseFloat(v) % 360 : undefined);
const angDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
/** Zufahrt höchstens so weit vor der Kreuzung (m) */
export const CONTROL_REACH = 45;

/**
 * Ampel/Vorfahrt gewähren/Stopp der Zufahrt zuordnen: vom Knoten in Fahrtrichtung
 * (`traffic_signals:direction`/`direction`, Gradzahl gegen den Wegazimut) bis zur nächsten
 * Kreuzung (≤ 45 m) laufen.
 */
export function controlHits(nodes: Map<number, { id: number; lat: number; lon: number; tags?: Record<string, string> }>, ways: { id: number; nodes: number[]; tags?: Record<string, string> }[], fwd: (p: LngLat) => Vec): ControlHit[] {
  const pos = (id: number): Vec => {
    const n = nodes.get(id)!;
    return fwd([n.lon, n.lat]);
  };
  const nb = new Map<number, Set<number>>();
  const onWays = new Map<number, { w: (typeof ways)[number]; i: number }[]>();
  for (const w of ways)
    w.nodes.forEach((id, i) => {
      const s = nb.get(id) ?? nb.set(id, new Set()).get(id)!;
      if (i > 0 && w.nodes[i - 1] !== id) s.add(w.nodes[i - 1]);
      if (i < w.nodes.length - 1 && w.nodes[i + 1] !== id) s.add(w.nodes[i + 1]);
      (onWays.get(id) ?? onWays.set(id, []).get(id)!).push({ w, i });
    });
  const deg = (id: number) => nb.get(id)?.size ?? 0;
  /** Kompass-Azimut von a nach b */
  const azimuth = (a: number, b: number) => {
    const [p, q] = [pos(a), pos(b)];
    return ((Math.atan2(q[0] - p[0], q[1] - p[1]) * 180) / Math.PI + 360) % 360;
  };
  const owDir = (t: Record<string, string>) => (t.oneway === '-1' ? -1 : ['yes', '1', 'true'].includes(t.oneway) || t.junction === 'roundabout' || t.highway === 'motorway' || t.highway === 'motorway_link' ? 1 : 0);
  /** Lauf bis zur Kreuzung: Kreuzungsknoten, Punkt 15 m davor, Länge */
  const walk = (w: (typeof ways)[number], i: number, d: 1 | -1) => {
    const path: number[] = [w.nodes[i]];
    let dist = 0;
    for (let guard = 0; guard < 200; guard++) {
      let j = i + d;
      if (j < 0 || j >= w.nodes.length) {
        // Weg endet: am Durchgangsknoten weiter
        const here = w.nodes[i];
        if (deg(here) !== 2) return null;
        const next = (onWays.get(here) ?? []).find((x) => x.w !== w);
        if (!next) return null;
        w = next.w;
        i = next.i;
        d = next.i === 0 ? 1 : -1;
        j = i + d;
        if (j < 0 || j >= w.nodes.length) return null;
      }
      const a = w.nodes[i], b = w.nodes[j];
      const [p, q] = [pos(a), pos(b)];
      dist += Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (dist > CONTROL_REACH) return null;
      path.push(b);
      i = j;
      if (deg(b) >= 3) {
        // Bezugspunkt 15 m vor der Kreuzung (bzw. der Knoten selbst)
        let back = pos(path[0]), rest = 15;
        for (let k = path.length - 1; k > 0; k--) {
          const [u, v] = [pos(path[k]), pos(path[k - 1])];
          const l = Math.hypot(v[0] - u[0], v[1] - u[1]);
          if (l >= rest) {
            back = [u[0] + ((v[0] - u[0]) * rest) / l, u[1] + ((v[1] - u[1]) * rest) / l];
            break;
          }
          rest -= l;
        }
        const c = pos(b);
        return { junction: b, deg: (Math.atan2(back[1] - c[1], back[0] - c[0]) * 180) / Math.PI, dist };
      }
    }
    return null;
  };
  const out: ControlHit[] = [];
  for (const n of [...nodes.values()].sort((a, b) => a.id - b.id)) {
    const t = n.tags;
    const hw = t?.highway;
    if (hw !== 'traffic_signals' && hw !== 'give_way' && hw !== 'stop') continue;
    const list = onWays.get(n.id);
    if (!list?.length) continue; // neben der Straße bzw. Rad-/Fußweg
    const rule: ControlRule = hw === 'traffic_signals' ? 'signal' : hw === 'give_way' ? 'yield' : 'stop';
    const at: LngLat = [n.lon, n.lat];
    const raw = (hw === 'traffic_signals' ? t!['traffic_signals:direction'] : undefined) ?? t!.direction;
    const compass = compassOf(raw);
    if (deg(n.id) >= 3) {
      // auf dem Kreuzungsknoten: Ampel für alle, Schild nur mit Gradzahl
      if (rule === 'signal') out.push({ junction: n.id, at, deg: 0, rule, dist: 0, wide: true });
      else if (compass !== undefined) {
        let best: { id: number; d: number } | null = null;
        for (const m of nb.get(n.id)!) {
          const travel = azimuth(m, n.id);
          const d = Math.min(angDiff(travel, compass + 180), angDiff(travel, compass) + 10);
          if (d < 50 && (!best || d < best.d)) best = { id: m, d };
        }
        if (best) {
          const [c, q] = [pos(n.id), pos(best.id)];
          out.push({ junction: n.id, at, deg: (Math.atan2(q[1] - c[1], q[0] - c[0]) * 180) / Math.PI, rule, dist: 0 });
        }
      }
      continue;
    }
    const { w, i } = list[0];
    const ow = owDir(w.tags ?? {});
    /** Fahrtrichtung entlang w: Kompass-Azimut */
    const travelAz = (d: 1 | -1) => (w.nodes[i + d] !== undefined ? azimuth(n.id, w.nodes[i + d]) : (azimuth(w.nodes[i - d], n.id) + 360) % 360);
    let dirs: (1 | -1)[];
    let wide = false;
    if (raw === 'forward') dirs = [1];
    else if (raw === 'backward') dirs = [-1];
    else if (compass !== undefined) {
      if (ow) dirs = [ow as 1 | -1];
      else {
        // Schild blickt dem Verkehr entgegen; sonst Fahrtrichtung
        const facing = ([1, -1] as const).filter((d) => angDiff(travelAz(d), compass + 180) < 50);
        dirs = facing.length ? [...facing] : ([1, -1] as const).filter((d) => angDiff(travelAz(d), compass) < 50);
      }
    } else if (ow) dirs = [ow as 1 | -1];
    else {
      dirs = [1, -1];
      wide = rule === 'signal';
    }
    // gegen die Einbahnrichtung: nur Bus/Rad, für Kfz ohne Wirkung
    if (ow) dirs = dirs.filter((d) => d === ow);
    const crossingSignal = t!.crossing === 'traffic_signals' || t!.crossing === 'marked';
    const hits = dirs.map((d) => walk(w, i, d)).filter((h): h is NonNullable<typeof h> => !!h && (!crossingSignal || h.dist < 15));
    // ohne Richtung: nur die nächste Kreuzung, dort ganz signalisiert
    if (wide && hits.length > 1) hits.sort((a, b) => a.dist - b.dist).splice(1);
    for (const h of hits) out.push({ ...h, at, rule, ...(wide ? { wide: true } : {}) });
  }
  return out;
}

// ---- Umrechnung ---------------------------------------------------------------

type Id = number | string;

interface Raw {
  tags: Tags;
  /** Knoten-IDs: OSM-Zahl oder Hilfspunkt (Text) */
  ids: Id[];
  /** OSM-Wege, aus denen das Stück besteht */
  ways: number[];
}

interface Piece extends Raw {
  pts: LngLat[];
  profile: Strip[];
  /** Bereich, dessen Daten das Ergebnis bestimmen */
  dep: BBox;
  /** Abhängigkeit je Teilstrecke (nach dem Verbinden) */
  seg?: BBox[];
}

const unite = (a: BBox, b: BBox): BBox => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** Wie stark sich zwei Querschnitte gleichen müssen, damit Wegstücke zu einer Straße werden */
const signature = (p: Strip[]) => JSON.stringify(p.map((s) => [s.type, s.width.toFixed(2), s.dir, s.turn, s.planting, s.parkAngle, s.lineRight]));

/** Knotenschlüssel wie in render.ts */
const nodeKey = (p: LngLat) => `${p[0].toFixed(8)},${p[1].toFixed(8)}`;

/** Umgrenzendes Rechteck eines Vielecks */
export function bboxOf(ring: LngLat[]): BBox {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of ring) (w = Math.min(w, x)), (s = Math.min(s, y)), (e = Math.max(e, x)), (n = Math.max(n, y));
  return [w, s, e, n];
}

// ---- Kachelraster ---------------------------------------------------------------

/** Kantenlänge der Import-Kacheln (m) */
export const TILE_M = 500;
export interface Grid {
  dLon: number;
  dLat: number;
}
export type TileId = [number, number];

/** Festes Raster, überall gleich ausgerichtet */
export function gridAt(lat: number): Grid {
  const dLat = TILE_M / 111320;
  return { dLat, dLon: dLat / Math.cos((Math.round(lat) * Math.PI) / 180) };
}

export const tileOf = (g: Grid, p: LngLat): TileId => [Math.floor(p[0] / g.dLon), Math.floor(p[1] / g.dLat)];

/** Kachel-Rechteck, optional mit Rand (m) */
export function tileBox(g: Grid, [i, j]: TileId, margin = 0): BBox {
  const my = margin / 111320, mx = my * (g.dLon / g.dLat);
  return [i * g.dLon - mx, j * g.dLat - my, (i + 1) * g.dLon + mx, (j + 1) * g.dLat + my];
}

export interface ConvertOpts {
  /** an Kachelgrenzen in Teile zerlegen */
  grid?: Grid;
  /** Teil endgültig? `dep` samt Wirkabstand */
  final?: (dep: BBox) => boolean;
  /** schon übernommene Teile (Schlüssel aus `keys`) */
  skip?: Set<string>;
  /** zusätzliche Grenze (z. B. Stadtgebiet): nur Straßen innerhalb von Bereich und Grenze */
  clip?: LngLat[];
}

/** Punkt im Vieleck (gerade-ungerade) */
export function insidePolygon(ring: LngLat[], [x, y]: LngLat): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Rand um jede Kachel bei der Abfrage (m) */
export const TILE_MARGIN = 60;
/** Wirkabstand einer Entscheidung (m) */
export const REACH = 45;

/**
 * Umrechnen. `area` ist das Rechteck oder ein beliebiges Vieleck (Lasso) — Straßen werden an
 * seinem Rand abgeschnitten. Mit Raster nur endgültige Teile.
 */
export function osmToRoads(data: OsmData, area: BBox | LngLat[], opts: ConvertOpts = {}): OsmImport {
  const ring: LngLat[] =
    typeof area[0] === 'number'
      ? (([w, s, e, n]) => [[w, s], [e, s], [e, n], [w, n]] as LngLat[])(area as BBox)
      : (area as LngLat[]).slice();
  if (ring.length > 3 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) ring.pop();
  const bbox = bboxOf(ring);
  const grid = opts.grid;
  const clip = opts.clip && opts.clip.length >= 3 ? opts.clip : null;
  const clipBox = clip ? bboxOf(clip) : null;
  const nodes = new Map<number, OsmNode>();
  const wayById = new Map<number, OsmWay>();
  for (const e of data.elements) {
    // Overpass liefert Knoten teils doppelt (mit Tags und als Skelett ohne) — die Tags behalten
    if (e.type === 'node') {
      const n = e as OsmNode;
      if (n.tags || !nodes.has(n.id)) nodes.set(n.id, n);
    } else if (e.type === 'way') {
      const w = e as OsmWay;
      if (w.tags || !wayById.has(w.id)) wayById.set(w.id, w);
    }
  }
  // feste Reihenfolge, unabhängig vom Zusammensetzen
  const ways = [...wayById.values()].sort((a, b) => a.id - b.id);
  const center: LngLat = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
  // Bezugspunkt: Mitte des Bereichs
  const origin: LngLat = center;
  const proj = localProjection(origin);
  const at = new Map<Id, LngLat>();
  for (const n of nodes.values()) at.set(n.id, [n.lon, n.lat]);
  const dist = (a: Id, b: Id) => {
    const [p, q] = [proj.fwd(at.get(a)!), proj.fwd(at.get(b)!)];
    return Math.hypot(p[0] - q[0], p[1] - q[1]);
  };
  const lenOf = (ids: Id[]) => {
    let l = 0;
    for (let i = 1; i < ids.length; i++) l += dist(ids[i - 1], ids[i]);
    return l;
  };

  const roadWays = ways.filter((w) => {
    const t = w.tags ?? {};
    if (!CLASSES.includes(t.highway) || t.area === 'yes' || t.indoor === 'yes') return false;
    // Fußgängerzonen nur mit Namen — unbenannte „pedestrian“-Wege sind meist Park- und Platzwege
    if (t.highway === 'pedestrian' && !t.name) return false;
    return w.nodes.every((id) => at.has(id));
  });

  // ---- Kreisverkehre: Ring zu einem Knoten zusammenziehen ----
  const ringWays = roadWays.filter((w) => w.tags!.junction === 'roundabout' || w.tags!.junction === 'circular');
  const ringOf = new Map<number, string>();
  /** Kreisverkehrsmitte → Rechteck des Rings */
  const ringBox = new Map<string, BBox>();
  const junctions: Record<string, JunctionSettings> = {};
  const rbKeys = new Set<string>();
  {
    // zusammenhängende Ringstücke gruppieren
    const parent = new Map<number, number>();
    const find = (x: number): number => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r)!;
      while (parent.get(x) !== r) {
        const nx = parent.get(x)!;
        parent.set(x, r);
        x = nx;
      }
      return r;
    };
    for (const w of ringWays) for (const id of w.nodes) if (!parent.has(id)) parent.set(id, id);
    for (const w of ringWays) for (const id of w.nodes) parent.set(find(id), find(w.nodes[0]));
    const groups = new Map<number, number[]>();
    for (const id of parent.keys()) {
      const r = find(id);
      const g = groups.get(r);
      if (g) g.push(id);
      else groups.set(r, [id]);
    }
    const lanes = new Map<number, number>();
    for (const w of ringWays) {
      const r = find(w.nodes[0]);
      lanes.set(r, Math.max(lanes.get(r) ?? 1, num(w.tags!.lanes) ?? 1));
    }
    for (const [root, g] of groups) {
      g.sort((a, b) => a - b);
      const pts = g.map((id) => proj.fwd(at.get(id)!));
      const c: Vec = [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
      const r = pts.reduce((s, p) => s + Math.hypot(p[0] - c[0], p[1] - c[1]), 0) / pts.length;
      if (r > 40) continue; // großer Platz mit Kreisverkehr: als einzelne Straßen belassen
      // Name aus kleinster Knoten-ID
      const id = `rb${g[0]}`;
      const ll = proj.inv(c);
      at.set(id, ll);
      ringBox.set(id, bboxOf(g.map((n) => at.get(n)!)));
      for (const n of g) ringOf.set(n, id);
      const twoLanes = (lanes.get(root) ?? 1) >= 2;
      const rbLane = twoLanes ? 8.5 : 6.5;
      junctions[nodeKey(ll)] = {
        ...defaultJunction(),
        kind: r < 8 ? 'mini' : 'roundabout',
        control: 'none',
        rbLane,
        rbLanes: twoLanes ? 2 : 1,
        rbRadius: clamp(r + rbLane / 2, 10, 40),
      };
      rbKeys.add(nodeKey(ll));
    }
  }

  // ---- Wege auf den Ausschnitt zuschneiden ----
  const inside = (p: LngLat) => {
    const [x, y] = p;
    if (x < bbox[0] || x > bbox[2] || y < bbox[1] || y > bbox[3]) return false;
    if (clip && (x < clipBox![0] || x > clipBox![2] || y < clipBox![1] || y > clipBox![3] || !insidePolygon(clip, p))) return false;
    return insidePolygon(ring, p);
  };
  const edges = clip ? [ring, clip] : [ring];
  /** Parameter (0…1, aufsteigend), an denen die Strecke a–b den Rand schneidet */
  const cuts = (a: LngLat, b: LngLat): number[] => {
    const d = [b[0] - a[0], b[1] - a[1]];
    const out: number[] = [];
    for (const rg of edges)
    for (let i = 0, j = rg.length - 1; i < rg.length; j = i++) {
      const [c, e] = [rg[j], rg[i]];
      const f = [e[0] - c[0], e[1] - c[1]];
      const den = d[0] * f[1] - d[1] * f[0];
      if (Math.abs(den) < 1e-18) continue;
      const w = [c[0] - a[0], c[1] - a[1]];
      const s = (w[0] * f[1] - w[1] * f[0]) / den, u = (w[0] * d[1] - w[1] * d[0]) / den;
      if (s >= 0 && s <= 1 && u >= 0 && u <= 1) out.push(s);
    }
    return out.sort((x, y) => x - y);
  };
  const lerp = (a: LngLat, b: LngLat, t: number): LngLat => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  /** Schnittpunkt der Strecke a (innen) – b (außen) mit dem Rand: der erste von a aus */
  const exitPoint = (a: LngLat, b: LngLat): LngLat => lerp(a, b, cuts(a, b)[0] ?? 1);
  const isEdge = (id: Id) => typeof id === 'string' && id.startsWith('e');
  const raw: Raw[] = [];
  for (const w of roadWays) {
    if (ringOf.has(w.nodes[0]) && w.nodes.every((n) => ringOf.has(n))) continue; // Ringstück selbst
    // Randpunkte je Weg nummeriert
    let ek = 0;
    const edge = (p: LngLat) => {
      const id = `e${w.id}.${ek++}`;
      at.set(id, p);
      return id;
    };
    let run: Id[] = [];
    const flush = () => {
      if (run.length >= 2) raw.push({ tags: w.tags!, ids: run, ways: [w.id] });
      run = [];
    };
    const ins = w.nodes.map((id) => inside(at.get(id)!));
    w.nodes.forEach((id, i) => {
      const p = at.get(id)!;
      const prev = i > 0 ? at.get(w.nodes[i - 1])! : null;
      if (ins[i]) {
        if (prev && !ins[i - 1]) run.push(edge(exitPoint(p, prev)));
        run.push(ringOf.get(id) ?? id);
      } else if (prev && ins[i - 1]) {
        run.push(edge(exitPoint(prev, p)));
        flush();
      } else if (prev) {
        // beide Enden draußen, die Strecke läuft aber quer durch den Bereich
        const c = cuts(prev, p);
        for (let k = 0; k + 1 < c.length; k++) if (inside(lerp(prev, p, (c[k] + c[k + 1]) / 2))) raw.push({ tags: w.tags!, ids: [edge(lerp(prev, p, c[k])), edge(lerp(prev, p, c[k + 1]))], ways: [w.id] });
      }
    });
    flush();
  }

  // Zufahrten zum Kreisverkehr: Punkte im Ring entfallen, doppelte Mitte zusammenfassen
  for (const r of raw) {
    r.ids = r.ids.filter((id, i, a) => i === 0 || id !== a[i - 1]);
    const rb = r.ids.find((id) => typeof id === 'string' && id.startsWith('rb')) as string | undefined;
    if (!rb) continue;
    const st = junctions[nodeKey(at.get(rb)!)];
    r.ids = r.ids.filter((id) => id === rb || dist(id, rb) > st.rbRadius + 1);
  }

  // geschlossene Wege (Schleifen) in zwei Hälften teilen — Anfang und Ende wären sonst derselbe Punkt
  let pieces0: Raw[] = [];
  for (const r of raw) {
    if (r.ids.length < 2) continue;
    if (r.ids[0] === r.ids[r.ids.length - 1] && r.ids.length > 3) {
      const m = Math.floor(r.ids.length / 2);
      pieces0.push({ ...r, ids: r.ids.slice(0, m + 1) }, { ...r, ids: r.ids.slice(m) });
    } else pieces0.push(r);
  }

  // ---- Stummel am Rand des Bereichs: unter 20 m zwischen Rand und Knoten zerlegen die Kreuzung ----
  // innere Enden entfallender Stummel gelten als abgeschnitten
  const stubCut = new Set<Id>();
  pieces0 = pieces0.filter((r) => {
    const [a, b] = [r.ids[0], r.ids[r.ids.length - 1]];
    if (!((isEdge(a) || isEdge(b)) && lenOf(r.ids) < 20)) return true;
    for (const id of [a, b]) if (!isEdge(id)) stubCut.add(id);
    return false;
  });

  // ---- versetzte Kreuzungen: Kreuzungsknoten dichter als 8 m zu einem Knoten zusammenführen ----
  // (in OSM treffen sich Straßen oft an zwei Punkten wenige Meter auseinander — zwei Mini-Kreuzungen
  // mit Splittern dazwischen sähen kaputt aus; getrennte Richtungsfahrbahnen liegen weiter auseinander)
  // je Runde nächste Paare zuerst, jeder Knoten einmal
  for (let round = 0; round < 20; round++) {
    const arms = new Map<Id, number>();
    for (const r of pieces0) r.ids.forEach((id, i) => arms.set(id, (arms.get(id) ?? 0) + (i === 0 || i === r.ids.length - 1 ? 1 : 2)));
    const isJunction = (id: Id): id is number => typeof id === 'number' && (arms.get(id) ?? 0) >= 3;
    const cand: { a: number; b: number; d: number }[] = [];
    for (const r of pieces0)
      for (let i = 1; i < r.ids.length; i++) {
        const [a, b] = [r.ids[i - 1], r.ids[i]];
        if (a === b || !isJunction(a) || !isJunction(b)) continue;
        const d = dist(a, b);
        if (d < 8) cand.push({ a: Math.min(a, b), b: Math.max(a, b), d });
      }
    if (!cand.length) break;
    cand.sort((x, y) => x.d - y.d || x.a - y.a || x.b - y.b);
    const taken = new Set<number>();
    const repl = new Map<Id, Id>();
    for (const { a, b } of cand) {
      if (taken.has(a) || taken.has(b)) continue;
      taken.add(a).add(b);
      const [pa, pb] = [at.get(a)!, at.get(b)!];
      at.set(a, [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]);
      repl.set(b, a);
    }
    for (const r of pieces0) r.ids = r.ids.map((id) => repl.get(id) ?? id).filter((id, i, l) => i === 0 || id !== l[i - 1]);
    pieces0 = pieces0.filter((r) => r.ids.length >= 2);
  }

  // ---- Bäume: Einzelbäume und Baumreihen (alle 8 m ein Baum) ----
  const treePts: Vec[] = [];
  for (const n of nodes.values()) if (n.tags?.natural === 'tree') treePts.push(proj.fwd([n.lon, n.lat]));
  for (const w of ways) {
    if (w.tags?.natural !== 'tree_row') continue;
    const pts = w.nodes.filter((id) => at.has(id)).map((id) => proj.fwd(at.get(id)!));
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (let s = 0; s < l; s += 8) treePts.push([a[0] + ((b[0] - a[0]) * s) / l, a[1] + ((b[1] - a[1]) * s) / l]);
    }
  }
  const CELL = 32;
  const treeCells = new Map<string, Vec[]>();
  for (const q of treePts) {
    const k = `${Math.floor(q[0] / CELL)},${Math.floor(q[1] / CELL)}`;
    const c = treeCells.get(k);
    if (c) c.push(q);
    else treeCells.set(k, [q]);
  }
  const treesBeside = (pts: Vec[], profile: Strip[]) => {
    const cw = profile.filter((s) => ['drive', 'bus', 'bike', 'parking'].includes(s.type)).reduce((s, x) => s + x.width, 0) / 2;
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    // Kandidaten aus Gitterzellen entlang der Strecken
    const near = new Set<Vec>();
    const R = cw + 9;
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      for (let x = Math.floor((Math.min(a[0], b[0]) - R) / CELL); x <= Math.floor((Math.max(a[0], b[0]) + R) / CELL); x++)
        for (let y = Math.floor((Math.min(a[1], b[1]) - R) / CELL); y <= Math.floor((Math.max(a[1], b[1]) + R) / CELL); y++) for (const q of treeCells.get(`${x},${y}`) ?? []) near.add(q);
    }
    const count = { left: 0, right: 0 };
    for (const q of near) {
      let best: { d: number; off: number } | null = null;
      for (let i = 1; i < pts.length; i++) {
        const [a, b] = [pts[i - 1], pts[i]];
        const d: Vec = [b[0] - a[0], b[1] - a[1]];
        const l = Math.hypot(...d);
        if (l < 0.01) continue;
        const t = ((q[0] - a[0]) * d[0] + (q[1] - a[1]) * d[1]) / (l * l);
        if (t < 0 || t > 1) continue;
        const off = (d[0] * (q[1] - a[1]) - d[1] * (q[0] - a[0])) / l; // > 0 = links
        if (!best || Math.abs(off) < best.d) best = { d: Math.abs(off), off };
      }
      if (best && best.d > cw - 1 && best.d < cw + 8) count[best.off > 0 ? 'left' : 'right']++;
    }
    // mindestens zwei Bäume und einer je 25 m
    const dense = (n: number) => n >= 2 && n * 25 >= len;
    return { left: dense(count.left), right: dense(count.right) };
  };

  let pieces: Piece[] = pieces0.map((r) => {
    const pts = r.ids.map((id) => at.get(id)!);
    const trees = treesBeside(pts.map(proj.fwd), profileFromTags(r.tags));
    let dep = bboxOf(pts);
    for (const id of r.ids) if (ringBox.has(id as string)) dep = unite(dep, ringBox.get(id as string)!);
    return { ...r, pts, profile: profileFromTags(r.tags, trees), dep };
  });

  // ---- getrennte Richtungsfahrbahnen: Gegenfahrbahn gleichen Namens links daneben → innen kein Gehweg ----
  {
    const local = pieces.map((p) => p.pts.map(proj.fwd));
    const boxes = local.map((q) => bboxOf(q as unknown as LngLat[]));
    const byName = new Map<string, number[]>();
    pieces.forEach((p, i) => {
      if (!p.tags.name || !isOneway(p.tags, p.tags.highway)) return;
      const l = byName.get(p.tags.name);
      if (l) l.push(i);
      else byName.set(p.tags.name, [i]);
    });
    for (const list of byName.values()) {
      for (const i of list) {
        const p = pieces[i], t = p.tags;
        if (t.junction) continue;
        const pts = local[i];
        const m = Math.floor((pts.length - 1) / 2);
        const [a, b] = [pts[m], pts[m + 1]];
        const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (l < 0.1) continue;
        // Fahrtrichtung (gegen die Wegrichtung bei oneway=-1) und Mitte des Stücks
        const s = t.oneway === '-1' ? -1 : 1;
        const d: Vec = [((b[0] - a[0]) / l) * s, ((b[1] - a[1]) / l) * s];
        const c: Vec = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const twin = list.some((j) => {
          if (j === i) return false;
          const bb = boxes[j];
          if (c[0] < bb[0] - 40 || c[0] > bb[2] + 40 || c[1] < bb[1] - 40 || c[1] > bb[3] + 40) return false;
          const q = pieces[j];
          const qs = q.tags.oneway === '-1' ? -1 : 1;
          const qp = local[j];
          for (let k = 1; k < qp.length; k++) {
            const [u, v] = [qp[k - 1], qp[k]];
            const e: Vec = [v[0] - u[0], v[1] - u[1]];
            const el = Math.hypot(...e);
            if (el < 0.1) continue;
            const tt = clamp(((c[0] - u[0]) * e[0] + (c[1] - u[1]) * e[1]) / (el * el), 0, 1);
            const near: Vec = [u[0] + e[0] * tt - c[0], u[1] + e[1] * tt - c[1]];
            const dd = Math.hypot(...near);
            const left = d[0] * near[1] - d[1] * near[0] > 0;
            const opposite = (e[0] * qs * d[0] + e[1] * qs * d[1]) / el < -0.7;
            if (dd < 40 && left && opposite) return true;
          }
          return false;
        });
        if (!twin) continue;
        // links in Fahrtrichtung = Anfang des Querschnitts (bei oneway=-1 das Ende)
        const prof = s === 1 ? p.profile : p.profile.slice().reverse();
        while (prof[0]?.type === 'sidewalk') prof.shift();
        p.profile = s === 1 ? prof : prof.reverse();
      }
    }
  }

  // ---- Richtungsfahrbahnen (zwei parallele Einbahnstraßen) zu einer Straße mit Mittelstreifen ----
  // vor dem Angleichen und Verbinden, damit auch die zusammengeführten Straßen davon profitieren.
  // Paare aus den ganzen Wegen — unabhängig vom Zuschnitt
  {
    const whole: DualPiece[] = [];
    for (const w of roadWays) {
      if (ringOf.has(w.nodes[0]) && w.nodes.every((n) => ringOf.has(n))) continue;
      const ids: Id[] = w.nodes.map((id) => ringOf.get(id) ?? id).filter((id, i, a) => i === 0 || id !== a[i - 1]);
      if (ids.length < 2) continue;
      const profile = profileFromTags(w.tags!);
      const make = (l: Id[]): DualPiece => ({ tags: w.tags!, ids: l, pts: l.map((id) => at.get(id)!), profile, ways: [w.id] });
      if (ids[0] === ids[ids.length - 1] && ids.length > 3) {
        const m = Math.floor(ids.length / 2);
        whole.push(make(ids.slice(0, m + 1)), make(ids.slice(m)));
      } else whole.push(make(ids));
    }
    const plan = planDualCarriageways(whole, origin);
    for (const p of pieces)
      for (const w of p.ways) {
        const b = plan.dep.get(w);
        if (b) p.dep = unite(p.dep, b);
      }
    pieces = mergeDualCarriageways(pieces, at, origin, plan) as Piece[];
  }

  // ---- kurze Stücke derselben Straße an die Nachbarn angleichen ----
  // OSM-Wege derselben Straße sind oft stückweise unterschiedlich erfasst (Gehweg hier ja, dort
  // nicht; Breite mal gesetzt, mal nicht). Ein kurzes Stück mit eigenem Querschnitt ergäbe zwei
  // Verziehungen hintereinander („Hantel“) — es übernimmt den Querschnitt der Nachbarn, behält aber
  // seine Fahrstreifen-Aufteilung samt Abbiegepfeilen.
  {
    const lanesSig = (prof: Strip[]) => prof.filter((x) => x.type === 'drive' || x.type === 'bus' || x.type === 'tram').map((x) => x.type + x.dir).join(',');
    const sameStreet = (x: Piece, y: Piece) => (x.tags.name ?? '') === (y.tags.name ?? '') && x.tags.highway === y.tags.highway;
    const ends = new Map<Id, Piece[]>();
    for (const pc of pieces)
      for (const id of [pc.ids[0], pc.ids[pc.ids.length - 1]]) {
        const l = ends.get(id);
        if (l) l.push(pc);
        else ends.set(id, [pc]);
      }
    const useAt = new Map<Id, number>();
    for (const pc of pieces) for (const id of pc.ids) useAt.set(id, (useAt.get(id) ?? 0) + 1);
    /** Nachbar über einen Durchgangspunkt an diesem Ende, Querschnitt in Richtung von pc */
    const neighbour = (pc: Piece, atStart: boolean): { prof: Strip[]; o: Piece } | null => {
      const id = atStart ? pc.ids[0] : pc.ids[pc.ids.length - 1];
      if (useAt.get(id) !== 2) return null;
      const o = (ends.get(id) ?? []).find((x) => x !== pc);
      if (!o || !sameStreet(o, pc)) return null;
      // gleiche Laufrichtung, wenn der Nachbar dort endet, wo pc beginnt (bzw. umgekehrt)
      const sameDir = atStart ? o.ids[o.ids.length - 1] === id : o.ids[0] === id;
      return { prof: sameDir ? o.profile : reverseProfile(o.profile), o };
    };
    const adopt = (pc: Piece, from: Strip[], o: Piece) => {
      // hängt jetzt auch am Nachbarn
      pc.dep = unite(pc.dep, o.dep);
      const turns = pc.profile.filter((x) => x.type === 'drive' || x.type === 'bus').map((x) => x.turn);
      let k = 0;
      pc.profile = from.map((x) => {
        const c = { ...structuredClone(x), id: uid() };
        if (x.type === 'drive' || x.type === 'bus') {
          const t = turns[k++];
          if (t) c.turn = t;
          else delete c.turn;
        }
        return c;
      });
    };
    const lens = new Map(pieces.map((pc) => [pc, lenOf(pc.ids)]));
    for (const pc of pieces.slice().sort((x, y) => lens.get(x)! - lens.get(y)!)) {
      const l = lens.get(pc)!;
      if (l >= 40) break;
      const [na, nb] = [neighbour(pc, true), neighbour(pc, false)];
      const [a, b] = [na?.prof ?? null, nb?.prof ?? null];
      // liest beide Nachbarn
      for (const n of [na, nb]) if (n) pc.dep = unite(pc.dep, n.o.dep);
      const mine = lanesSig(pc.profile);
      // zwischen zwei gleichen Nachbarn: übernehmen; unter 15 m auch bei anderer Fahrstreifenzahl
      // (eine echte Abbiegespur ist nie so kurz — das ist Erfassungsrauschen)
      if (a && b && signature(a) === signature(b) && (lanesSig(a) === mine || l < 15)) adopt(pc, a, na!.o);
      else if (l < 25 && (a ?? b) && !(a && b) && lanesSig((a ?? b)!) === mine) adopt(pc, (a ?? b)!, (na ?? nb)!.o);
    }
  }

  // ---- Wegstücke mit gleichem Querschnitt zu durchgehenden Straßen verbinden ----
  const uses = () => {
    const m = new Map<Id, number>();
    for (const p of pieces) for (const id of p.ids) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  };
  {
    const use = uses();
    /** Stücke je Endpunkt */
    const byEnd = new Map<Id, Set<Piece>>();
    const link = (p: Piece, id: Id) => {
      const s = byEnd.get(id);
      if (s) s.add(p);
      else byEnd.set(id, new Set([p]));
    };
    for (const p of pieces) link(p, p.ids[0]), link(p, p.ids[p.ids.length - 1]);
    for (const p of pieces) p.seg = new Array(p.ids.length - 1).fill(p.dep);
    const gone = new Set<Piece>();
    const sigOf = new Map<Piece, string>();
    const sig = (p: Piece) => sigOf.get(p) ?? (sigOf.set(p, signature(p.profile)), sigOf.get(p)!);
    for (const a of pieces) {
      if (gone.has(a)) continue;
      for (;;) {
        const x = a.ids[a.ids.length - 1];
        if (use.get(x) !== 2) break;
        let b: Piece | undefined;
        for (const c of byEnd.get(x) ?? []) {
          if (c === a || (c.tags.name ?? '') !== (a.tags.name ?? '') || c.tags.maxspeed !== a.tags.maxspeed || structureKey(c.tags) !== structureKey(a.tags)) continue;
          const flip = c.ids[0] !== x;
          if ((flip ? signature(reverseProfile(c.profile)) : sig(c)) !== sig(a)) continue;
          if ((flip ? c.ids[0] : c.ids[c.ids.length - 1]) === a.ids[0]) continue; // würde eine Schleife schließen
          b = c;
          break;
        }
        if (!b) break;
        const flip = b.ids[0] !== x;
        const ids = flip ? b.ids.slice().reverse() : b.ids;
        const pts = flip ? b.pts.slice().reverse() : b.pts;
        byEnd.get(x)!.delete(a);
        byEnd.get(x)!.delete(b);
        byEnd.get(ids[ids.length - 1])?.delete(b);
        a.ids.push(...ids.slice(1));
        a.pts.push(...pts.slice(1));
        a.seg!.push(...(flip ? b.seg!.slice().reverse() : b.seg!));
        a.ways = [...new Set([...a.ways, ...b.ways])];
        use.set(x, 1);
        link(a, a.ids[a.ids.length - 1]);
        gone.add(b);
      }
    }
    pieces = pieces.filter((p) => !gone.has(p));
  }

  // ---- vereinfachen: Zwischenpunkte, die kaum von der Geraden abweichen, entfallen ----
  const use = uses();
  for (const p of pieces) {
    const local = p.pts.map(proj.fwd);
    const keep = new Array(local.length).fill(false);
    keep[0] = keep[local.length - 1] = true;
    p.ids.forEach((id, i) => (use.get(id) ?? 0) >= 2 && (keep[i] = true));
    // Abhängigkeit je Abschnitt zwischen festen Punkten
    const fixed = keep.flatMap((k, i) => (k ? [i] : []));
    const spanDep: BBox[] = [];
    for (let f = 1; f < fixed.length; f++) {
      let d = p.seg?.[fixed[f - 1]] ?? p.dep;
      for (let i = fixed[f - 1]; i < fixed[f]; i++) d = unite(d, p.seg?.[i] ?? p.dep);
      for (let i = fixed[f - 1]; i < fixed[f]; i++) spanDep[i] = d;
    }
    const dp = (i: number, j: number) => {
      if (j - i < 2) return;
      const [a, b] = [local[i], local[j]];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
      let worst = -1, at = -1;
      for (let k = i + 1; k < j; k++) {
        const d = Math.abs((b[0] - a[0]) * (local[k][1] - a[1]) - (b[1] - a[1]) * (local[k][0] - a[0])) / l;
        if (d > worst) (worst = d), (at = k);
      }
      if (worst > 0.5) {
        keep[at] = true;
        dp(i, at);
        dp(at, j);
      }
    };
    // zwischen fest zu haltenden Punkten (Knoten) jeweils einzeln vereinfachen
    let last = 0;
    for (let i = 1; i < local.length; i++) if (keep[i]) (dp(last, i), (last = i));
    p.seg = keep.flatMap((k, i) => (k && i < keep.length - 1 ? [spanDep[i]] : []));
    p.ids = p.ids.filter((_, i) => keep[i]);
    p.pts = p.pts.filter((_, i) => keep[i]);
  }
  pieces = pieces.filter((p) => p.pts.length >= 2 && Math.hypot(...(proj.fwd(p.pts[0]).map((v, k) => v - proj.fwd(p.pts[p.pts.length - 1])[k]) as Vec)) > 1);
  // kurze Stummel mit freiem Ende (Reste nach dem Zusammenführen naher Knoten) entfallen
  for (let changed = true; changed; ) {
    const count = uses();
    const before = pieces.length;
    pieces = pieces.filter((pc) => {
      const free = count.get(pc.ids[0]) === 1 || count.get(pc.ids[pc.ids.length - 1]) === 1;
      const edge = isEdge(pc.ids[0]) || isEdge(pc.ids[pc.ids.length - 1]);
      return !(free && !edge && lenOf(pc.ids) < 6);
    });
    changed = pieces.length < before;
  }

  // ---- Raster: Schnittpunkte mit Kachelgrenzen einfügen ----
  const gridIds = new Set<Id>();
  const isGrid = (id: Id) => gridIds.has(id);
  if (grid) {
    /** Schnittpunkte der Strecke u–v mit Rasterlinien, in Richtung u → v */
    const crossings = (u: Id, v: Id): Id[] => {
      // feste Richtung: exakt dieselben Zahlen
      const flip = String(u) > String(v);
      const [cu, cv] = flip ? [v, u] : [u, v];
      const [A, B] = [at.get(cu)!, at.get(cv)!];
      const hits: { t: number; id: string; p: LngLat }[] = [];
      for (const axis of [0, 1] as const) {
        const step = axis === 0 ? grid.dLon : grid.dLat;
        const [lo, hi] = [Math.min(A[axis], B[axis]), Math.max(A[axis], B[axis])];
        for (let i = Math.ceil(lo / step); i * step < hi; i++) {
          const L = i * step;
          if (L <= lo) continue;
          const t = (L - A[axis]) / (B[axis] - A[axis]);
          const p: LngLat = axis === 0 ? [L, A[1] + t * (B[1] - A[1])] : [A[0] + t * (B[0] - A[0]), L];
          hits.push({ t, id: `g|${cu}|${cv}|${axis}${i}`, p });
        }
      }
      hits.sort((x, y) => x.t - y.t);
      const out: Id[] = [];
      let last: LngLat | null = null;
      for (const h of hits) {
        // Ecke: ein Punkt genügt
        if (last && Math.hypot(...(proj.fwd(h.p).map((x, k) => x - proj.fwd(last!)[k]) as Vec)) < 0.05) continue;
        at.set(h.id, h.p);
        gridIds.add(h.id);
        out.push(h.id);
        last = h.p;
      }
      return flip ? out.reverse() : out;
    };
    for (const p of pieces) {
      const ids: Id[] = [p.ids[0]], pts: LngLat[] = [p.pts[0]], seg: BBox[] = [];
      for (let i = 1; i < p.ids.length; i++) {
        const d = p.seg?.[i - 1] ?? p.dep;
        for (const g of crossings(p.ids[i - 1], p.ids[i])) ids.push(g), pts.push(at.get(g)!), seg.push(d);
        ids.push(p.ids[i]), pts.push(p.pts[i]), seg.push(d);
      }
      Object.assign(p, { ids, pts, seg });
    }
  }

  // ---- Teile an Rasterpunkten, nur Endgültiges ausgeben ----
  const reachY = REACH / 111320, reachX = reachY / Math.cos((origin[1] * Math.PI) / 180);
  const parts: { p: Piece; ids: Id[]; pts: LngLat[]; mine: boolean; key: string }[] = [];
  const seen = new Set<string>();
  for (const p of pieces) {
    let s = 0;
    let d: BBox | null = null;
    for (let i = 1; i < p.ids.length; i++) {
      const sd = p.seg?.[i - 1] ?? p.dep;
      d = d ? unite(d, sd) : sd;
      if (i < p.ids.length - 1 && !isGrid(p.ids[i])) continue;
      const ids = p.ids.slice(s, i + 1), pts = p.pts.slice(s, i + 1);
      s = i;
      // Schlüssel aus Knoten-IDs, Richtung egal
      const fw = ids.join('>'), bw = ids.slice().reverse().join('>');
      const key = fw < bw ? fw : bw;
      // doppelte Knotenfolge nur einmal
      if (seen.has(key)) {
        d = null;
        continue;
      }
      seen.add(key);
      const mine = !opts.skip?.has(key) && (!opts.final || opts.final([d[0] - reachX, d[1] - reachY, d[2] + reachX, d[3] + reachY]));
      parts.push({ p, ids, pts, mine, key });
      d = null;
    }
  }

  /** Ende: Rand- oder Kachelschnitt = abgeschnitten, OSM-Knoten = Weg endet dort */
  const markOf = (id: Id): EndMark | undefined =>
    typeof id === 'number' ? { cut: stubCut.has(id) } : isEdge(id) || isGrid(id) ? { cut: true } : undefined;
  const roads: Road[] = parts.map(({ p, ids, pts }, i) => {
    const t = p.tags;
    const speed = t.maxspeed === 'walk' || t.highway === 'living_street' ? 7 : num(t.maxspeed);
    const [a, b] = [ids[0], ids[ids.length - 1]];
    const osm = { ...(typeof a === 'number' ? { a } : {}), ...(typeof b === 'number' ? { b } : {}), ways: p.ways.slice() };
    const st = structureFromTags(t);
    const cls = classFromHighway(t.highway);
    const [ma, mb] = [markOf(a), markOf(b)];
    return {
      id: uid(),
      name: t.name ?? t.ref ?? (t.highway === 'pedestrian' ? 'Fußgängerzone' : 'Straße'),
      points: pts.map(([x, y]) => [x, y] as LngLat),
      // je Teil eigene Streifen-IDs
      profile: i > 0 && parts[i - 1].p === p ? p.profile.map((s) => ({ ...s, id: uid() })) : p.profile,
      smooth: true,
      ...(speed ? { speed } : {}),
      osm,
      ...(st ? { structures: [{ ...st, from: 0, to: pts.length - 1 }] } : {}),
      ...(cls ? { cls } : {}),
      ...(t.ref ? { ref: t.ref } : {}),
      ...(ma || mb ? { ends: { ...(ma ? { a: ma } : {}), ...(mb ? { b: mb } : {}) } } : {}),
    };
  });

  // ---- Kreuzungen: Regelung aus Ampeln, Klassen und Querungen ----
  const rankOf = new Map(roads.map((r, i) => [r.id, (RANK[baseClass(parts[i].p.tags.highway)] ?? 1) + (parts[i].p.tags.priority_road === 'designated' ? 0.5 : 0)]));
  type ArmInfo = { arm: string; rank: number; deg: number; inb: boolean };
  const arms = new Map<string, ArmInfo[]>();
  const bearing = (from: LngLat, to: LngLat) => {
    const [a, b] = [proj.fwd(from), proj.fwd(to)];
    return (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
  };
  // Inneres von Brücken und Tunneln verbindet sich nicht mit dem Gelände (außer Straßenenden dort)
  const endKeys = new Set(roads.flatMap((r) => [nodeKey(r.points[0]), nodeKey(r.points[r.points.length - 1])]));
  roads.forEach((r) => {
    const lifted = !!r.structures?.some((x) => x.layer !== 0);
    r.points.forEach((pt, i) => {
      const k = nodeKey(pt);
      if (lifted && i > 0 && i < r.points.length - 1 && !endKeys.has(k)) return;
      const list = arms.get(k) ?? [];
      // Zufahrt: Fahrstreifen zum Knoten hin
      const toward = (d: 1 | -1) => r.profile.some((s) => (s.type === 'drive' || s.type === 'bus') && s.dir === d);
      if (i < r.points.length - 1) list.push({ arm: `${r.id}:f`, rank: rankOf.get(r.id)!, deg: bearing(pt, r.points[i + 1]), inb: toward(-1) });
      if (i > 0) list.push({ arm: `${r.id}:b`, rank: rankOf.get(r.id)!, deg: bearing(pt, r.points[i - 1]), inb: toward(1) });
      arms.set(k, list);
    });
  });
  const crossings = [...arms].filter(([k, a]) => a.length >= 3 && !junctions[k]).map(([k, a]) => ({ k, a, p: proj.fwd(k.split(',').map(Number) as LngLat) }));
  // Kreuzungen im Gitter
  const crossCells = new Map<string, (typeof crossings)[number][]>();
  for (const c of crossings) {
    const k = `${Math.floor(c.p[0] / CELL)},${Math.floor(c.p[1] / CELL)}`;
    const l = crossCells.get(k);
    if (l) l.push(c);
    else crossCells.set(k, [c]);
  }
  const nearest = (q: Vec, max: number) => {
    let best: (typeof crossings)[number] | null = null, bd = max;
    for (let x = Math.floor((q[0] - max) / CELL); x <= Math.floor((q[0] + max) / CELL); x++)
      for (let y = Math.floor((q[1] - max) / CELL); y <= Math.floor((q[1] + max) / CELL); y++)
        for (const c of crossCells.get(`${x},${y}`) ?? []) {
          const d = Math.hypot(c.p[0] - q[0], c.p[1] - q[1]);
          // gleich weit: kleinerer Schlüssel
          if (d < bd || (d === bd && best && c.k < best.k)) (bd = d), (best = c);
        }
    return best;
  };
  const crossingAt = new Map<string, Crossing>();
  // Regelung je Zufahrt: Fund → Kreuzung und Arm
  const wideSig = new Set<string>();
  const ruleAt = new Map<string, Map<string, { rule: ControlRule; dist: number; at?: number }>>();
  /** nächste Ampel je Arm (m vor dem Knoten), auch wenn ein Schild gilt */
  const sigDist = new Map<string, Map<string, number>>();
  for (const h of controlHits(nodes, roadWays, proj.fwd)) {
    const c = nearest(proj.fwd(nodes.get(h.junction) ? [nodes.get(h.junction)!.lon, nodes.get(h.junction)!.lat] : h.at), 20);
    if (!c) continue;
    if (h.wide) {
      wideSig.add(c.k);
      continue;
    }
    // passender Arm: Zufahrt in Richtung des Funds
    let best: ArmInfo | null = null, bd = 45;
    for (const x of c.a) {
      const d = angDiff(x.deg, h.deg);
      if (x.inb && d < bd) (bd = d), (best = x);
    }
    if (!best) continue;
    const m = ruleAt.get(c.k) ?? ruleAt.set(c.k, new Map()).get(c.k)!;
    // Abstand zur Kreuzung des Arms (Lauf endet evtl. an einem Nachbarknoten)
    const J = nodes.get(h.junction);
    const sp = proj.fwd(h.at);
    const at = J && nodeKey([J.lon, J.lat]) === c.k ? h.dist : Math.hypot(sp[0] - c.p[0], sp[1] - c.p[1]);
    if (h.rule === 'signal') {
      const sd = sigDist.get(c.k) ?? sigDist.set(c.k, new Map()).get(c.k)!;
      sd.set(best.arm, Math.min(sd.get(best.arm) ?? Infinity, at));
    }
    const old = m.get(best.arm);
    // am selben Mast (≤ 8 m): Ampel vor Schild; sonst gilt, was näher an der Kreuzung steht
    const better = !old || (Math.abs(h.dist - old.dist) <= 8 ? h.rule === 'signal' && old.rule !== 'signal' : h.dist < old.dist);
    if (better) m.set(best.arm, { rule: h.rule, dist: h.dist, at });
  }
  // Knoten in fester Reihenfolge
  for (const n of [...nodes.values()].sort((a, b) => a.id - b.id)) {
    const hw = n.tags?.highway;
    if (!hw) continue;
    const q = proj.fwd([n.lon, n.lat]);
    if (hw === 'crossing') {
      const c = nearest(q, 20);
      const kind = n.tags!.crossing;
      if (c) crossingAt.set(c.k, kind === 'traffic_signals' ? 'furt' : kind === 'zebra' || n.tags!.crossing_ref === 'zebra' ? 'zebra' : crossingAt.get(c.k) ?? 'none');
    } else if (hw === 'mini_roundabout') {
      const c = nearest(q, 5);
      if (c) junctions[c.k] = { ...defaultJunction(), kind: 'mini', control: 'none', rbRadius: 10, rbLane: 6.5 };
    }
  }
  const armRoles: Record<string, { deg: number; role?: ArmRole; inb?: boolean; stop?: number }[]> = {};
  // Verbindungsstück zu einer anderen Ampelkreuzung (≤ 30 m): gehört zum Ampelbereich
  const sigKeys = new Set([...wideSig, ...[...ruleAt].filter(([, m]) => [...m.values()].some((f) => f.rule === 'signal')).map(([k]) => k)]);
  const roadById = new Map(roads.map((r) => [r.id, r]));
  const linksSignal = (k: string, arm: string) => {
    const r = roadById.get(arm.slice(0, -2));
    if (!r) return false;
    const d = arm.endsWith(':f') ? 1 : -1;
    let i = r.points.findIndex((p) => nodeKey(p) === k), s = 0;
    for (; i >= 0 && i + d >= 0 && i + d < r.points.length; i += d) {
      const [p, q] = [proj.fwd(r.points[i]), proj.fwd(r.points[i + d])];
      s += Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (s > 30) return false;
      const nk = nodeKey(r.points[i + d]);
      if ((arms.get(nk)?.length ?? 0) >= 3) return sigKeys.has(nk);
    }
    return false;
  };
  // höchster Rang einer Ampelzufahrt je Knoten; im Umkreis von 35 m (Kreuzungsbereich)
  const sigRank = crossings.flatMap((c) => {
    const m = ruleAt.get(c.k);
    const r = Math.max(-1, ...c.a.filter((x) => m?.get(x.arm)?.rule === 'signal').map((x) => x.rank));
    return r >= 0 ? [{ p: c.p, r }] : [];
  });
  const sigTopNear = (p: Vec) => Math.max(-1, ...sigRank.filter((x) => Math.hypot(x.p[0] - p[0], x.p[1] - p[1]) < 35).map((x) => x.r));
  // Nachbarknoten eines Ampelknotens (Verbindung < 25 m): gehört zum Ampelbereich
  const nearSig = new Set<string>();
  for (const r of roads) {
    let last: { k: string; s: number } | null = null, s = 0;
    r.points.forEach((pt, i) => {
      if (i) s += Math.hypot(...(proj.fwd(pt).map((v, j) => v - proj.fwd(r.points[i - 1])[j]) as Vec));
      const k = nodeKey(pt);
      if ((arms.get(k)?.length ?? 0) < 3) return;
      if (last && s - last.s < 25) {
        if (sigKeys.has(last.k)) nearSig.add(k);
        if (sigKeys.has(k)) nearSig.add(last.k);
      }
      last = { k, s };
    });
  }
  for (const { k, a, p } of crossings) {
    if (junctions[k]) continue;
    const top = Math.max(...a.map((x) => x.rank)), low = Math.min(...a.map((x) => x.rank));
    const st: JunctionSettings = { ...defaultJunction(), radius: top >= 3 ? 8 : 6, radiusByClass: true, crossing: crossingAt.get(k) ?? 'none' };
    const found = ruleAt.get(k) ?? new Map<string, { rule: ControlRule; dist: number; at?: number }>();
    const own = (x: ArmInfo) => found.get(x.arm)?.rule;
    let roles: Record<string, ArmRole> | null = null;
    const wide = wideSig.has(k);
    if (wide || nearSig.has(k) || [...found.values()].some((f) => f.rule === 'signal')) {
      st.control = 'signals';
      if (st.crossing === 'none') st.crossing = 'furt';
      // Ampeln je Zufahrt erfasst: Zufahrt ohne Ampel, aber niederrangig = Vorfahrt gewähren
      const sigTop = sigTopNear(p);
      const rule = (x: ArmInfo): ArmRole => own(x) ?? (!wide && x.inb && x.rank < sigTop && !linksSignal(k, x.arm) ? 'yield' : 'signal');
      if (a.some((x) => rule(x) !== 'signal')) roles = Object.fromEntries(a.map((x) => [x.arm, rule(x)]));
    } else if (found.size) {
      // Schilder: übrige Arme mit höchstem Rang = Vorfahrt
      st.control = 'priority';
      // nur Zufahrten zählen; reine Ausfahrten haben Vorfahrt
      const freeTop = Math.max(-1, ...a.filter((x) => !own(x) && x.inb).map((x) => x.rank));
      roles = Object.fromEntries(a.map((x) => [x.arm, own(x) ?? (!x.inb || x.rank >= freeTop ? 'main' : 'yield')]));
    } else if (top > low) {
      st.control = 'priority';
      roles = Object.fromEntries(a.map((x) => [x.arm, x.rank === top ? 'main' : 'yield']));
    } else st.control = top <= 1 ? 'none' : 'stoplines';
    // Haltlinie an der Ampel bzw. am Stoppschild: Abstand vom Knoten (Ampel auch, wenn ein Schild gilt)
    const stops: Record<string, number> = {};
    for (const x of a) {
      const f = found.get(x.arm);
      const d = f && (f.rule === 'signal' || f.rule === 'stop') ? (f.at ?? f.dist) : sigDist.get(k)?.get(x.arm);
      if (d !== undefined && d > 0.5) stops[x.arm] = Math.round(d * 10) / 10;
    }
    const anyStop = Object.keys(stops).length > 0;
    if (roles || anyStop) {
      // mit Raster: Regelung nach Armrichtung
      if (grid) armRoles[k] = a.map((x) => ({ deg: x.deg, ...(roles ? { role: roles[x.arm] } : {}), inb: x.inb, ...(stops[x.arm] !== undefined ? { stop: stops[x.arm] } : {}) }));
      else {
        if (roles) st.roles = roles;
        if (anyStop) st.stopAt = stops;
      }
    }
    junctions[k] = st;
  }

  // ---- Inseln: Querungsinsel, Fahrbahnteiler, Inselfläche auf der Fahrbahnmitte ----
  {
    const spots: Vec[] = [];
    for (const n of nodes.values()) {
      const t = n.tags;
      if (t && ((t.highway === 'crossing' && t['crossing:island'] === 'yes') || t.traffic_calming === 'island')) spots.push(proj.fwd([n.lon, n.lat]));
    }
    for (const w of ways) {
      if (w.tags?.['area:highway'] !== 'traffic_island' || !w.nodes.every((id) => nodes.has(id))) continue;
      const q = w.nodes.slice(0, -1).map((id) => proj.fwd([nodes.get(id)!.lon, nodes.get(id)!.lat]));
      if (q.length) spots.push([q.reduce((s, p) => s + p[0], 0) / q.length, q.reduce((s, p) => s + p[1], 0) / q.length]);
    }
    const local = roads.map((r) => r.points.map(proj.fwd));
    for (const c of spots) {
      let best: { i: number; d: number } | null = null;
      local.forEach((q, i) => {
        // nur Straßen mit beiden Fahrtrichtungen
        if (!roads[i].profile.some((s) => s.dir === -1 && s.type === 'drive') || !roads[i].profile.some((s) => s.dir === 1 && s.type === 'drive')) return;
        for (let k = 1; k < q.length; k++) {
          const [a, b] = [q[k - 1], q[k]];
          const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1e-9;
          const u = Math.max(0, Math.min(1, ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy) / (l * l)));
          const d = Math.hypot(a[0] + dx * u - c[0], a[1] + dy * u - c[1]);
          if (d < 3 && (!best || d < best.d)) best = { i, d };
        }
      });
      if (best) (roads[(best as { i: number }).i].islands ??= []).push({ p: proj.inv(c), section: 0 });
    }
  }

  // ---- Ausgabe: eigene Teile und ihre Knoten ----
  const own = roads.filter((_, i) => parts[i].mine);
  const keysOut = parts.filter((x) => x.mine).map((x) => x.key);
  const seams = new Set<string>();
  parts.forEach(({ ids, pts, mine }) => {
    if (!mine) return;
    if (isGrid(ids[0])) seams.add(nodeKey(pts[0]));
    if (isGrid(ids[ids.length - 1])) seams.add(nodeKey(pts[pts.length - 1]));
  });
  const keys = new Set(own.flatMap((r) => r.points.map(nodeKey)));
  const outJ: Record<string, JunctionSettings> = {};
  for (const [k, st] of Object.entries(junctions)) if (keys.has(k)) outJ[k] = st;
  const outArms: Record<string, { deg: number; role?: ArmRole; inb?: boolean; stop?: number }[]> = {};
  for (const [k, list] of Object.entries(armRoles)) if (keys.has(k)) outArms[k] = list;
  // mit Raster: Baumstreifen der Teile
  const ownTrees = grid ? own.reduce((n, r) => n + r.profile.filter((s) => s.planting === 'trees').length, 0) : treePts.length;
  return {
    roads: own,
    junctions: outJ,
    ...(grid ? { arms: outArms, seams: [...seams], keys: keysOut, pending: parts.filter((x) => !x.mine && !opts.skip?.has(x.key)).length } : {}),
    stats: {
      roads: own.length,
      trees: ownTrees,
      signals: Object.values(outJ).filter((s) => s.control === 'signals').length,
      roundabouts: [...rbKeys].filter((k) => keys.has(k)).length,
    },
  };
}
