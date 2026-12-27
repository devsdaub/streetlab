import { islandFeatures } from './islands';
import { findGaps } from './gaps';
import type { Feature, FeatureCollection, Polygon } from 'geojson';
import {
  band,
  cumulativeLength,
  dedupe,
  leftNormal,
  linePolygons,
  pointAt,
  polylineLength,
  localProjection,
  resample,
  offsetPolyline,
  slicePolyline,
  smoothPolyline,
  smoothWithIndex,
  type Vec,
} from './geometry';
import { stripColor, stripDecor } from './decor';
import { speedSign } from './glyphs';
import { capFeatures, capLength, capPlan, type CapPlan } from './endcap';
import { armKey, buildJunction, type ArmInput, type JunctionInfo, type JunctionResult } from './junction';
import { clusterLead, clusterSettings } from './core/cluster';
import { buildFahrwegKreuzung, fahrwegeKreuzung, nearestOn, type FahrwegBuild } from './fahrweg';
import { buildNetwork } from './network';
import {
  STRIP_TYPES,
  armRuleOf,
  controlOf,
  defaultJunction,
  leftEdge,
  reverseProfile,
  sameProfile,
  type FahrwegSettings,
  type JunctionSettings,
  type NodeGroup,
  type Project,
  type LineStyle,
  type LngLat,
  type MarkingStyle,
  levelOf,
  profileAt,
  sectionAt,
  structureOf,
  type Road,
  type Strip,
  type StructureKind,
} from './model';

type Marking = Exclude<LineStyle, 'auto'> | 'center';
type Line = { shift: number; width: number; color: string; dash?: [number, number] };

const WHITE = '#f4f4f0';
const YELLOW = '#f2c230';

/** Linien einer Markierungsart; shift = Versatz zur Streifengrenze (+ = links) */
function markingLines(kind: Marking, style: MarkingStyle): Line[] {
  switch (kind) {
    case 'dashed':
      return [{ shift: 0, width: 0.15, color: WHITE, dash: [3, 6] }];
    case 'solid':
      return [{ shift: 0, width: 0.15, color: WHITE }];
    case 'wide':
      return [{ shift: 0, width: 0.25, color: WHITE }];
    case 'center':
      return style === 'us'
        ? [{ shift: 0.1, width: 0.1, color: YELLOW }, { shift: -0.1, width: 0.1, color: YELLOW }]
        : [{ shift: 0, width: 0.15, color: WHITE, dash: [3, 6] }];
    default:
      return [];
  }
}

/** Überlappung der Teilstücke eines Zugs — verhindert Haarrisse an den Übergängen */
const OVERLAP = 0.3;

const isLane = (s: Strip) => s.type === 'drive' || s.type === 'bus';

function autoLine(a: Strip, b: Strip): Marking {
  if (isLane(a) && isLane(b)) {
    if (a.dir !== b.dir) return 'center';
    return a.type === b.type ? 'dashed' : 'wide';
  }
  if (a.type === 'bike' && b.type === 'bike') return a.dir !== b.dir ? 'center' : 'dashed';
  if ((a.type === 'bike' && isLane(b)) || (b.type === 'bike' && isLane(a))) return 'wide';
  if ((a.type === 'parking' && isLane(b)) || (b.type === 'parking' && isLane(a))) return 'solid';
  if ((a.type === 'tram') !== (b.type === 'tram') && (isLane(a) || isLane(b))) return 'solid';
  return 'none';
}

export interface RoadFeatures {
  surfaces: Feature<Polygon>[];
  markings: Feature<Polygon>[];
  decor: Feature<Polygon>[];
}

const emptyFeatures = (): RoadFeatures => ({ surfaces: [], markings: [], decor: [] });

export interface Built {
  /** alle Flächen (bei Bedarf zusammengestellt) */
  readonly surfaces: FeatureCollection;
  readonly markings: FeatureCollection;
  readonly decor: FeatureCollection;
  /** Kreuzungsdaten für den Editor, Schlüssel = Knoten-ID */
  junctions?: Map<string, JunctionInfo>;
  /** Verziehungen, Schlüssel = Grenze (Knoten-ID oder ev:…) */
  transitions?: Map<string, TransitionInfo>;
  /** beim letzten Aufbau geänderte Einträge (c:Zug, j:Knoten, s:Schilder) */
  changed?: Set<string>;
  /** Renderer mit allen Einträgen (je Paket) */
  renderer?: RoadRenderer;
}

/** Darstellungsoptionen, die das Ergebnis verändern (Teil der Cache-Schlüssel) */
export interface RenderOptions {
  style: MarkingStyle;
  traffic: boolean;
  /** Streifen-Zuordnung an Verziehungen (Project.stripLinks) */
  links?: Record<string, string>;
  /** feste Kreuzungszugehörigkeit je Knoten (Project.groups) */
  groups?: Record<string, NodeGroup>;
}

/** Verziehung zwischen zwei Querschnitten — für das Bearbeiten direkt in der Karte */
export interface TransitionInfo {
  key: string;
  /** Querschnitt vorher / nachher (in Zugrichtung) */
  A: Strip[];
  B: Strip[];
  length: number;
  auto: boolean;
  pairs: { a?: string; b?: string }[];
  /** Streifenmitten am Anfang (a) und Ende (b) der Verziehung — zum Verbinden in der Karte */
  ends: { id: string; side: 'a' | 'b'; pos: LngLat }[];
}

/** gleicher Punkt (abgeleitete Straßen teilen am Knoten exakt dieselbe Koordinate) */
const samePoint = (p: LngLat, q: LngLat) => Math.abs(p[0] - q[0]) < 1e-10 && Math.abs(p[1] - q[1]) < 1e-10;

/** Grenze innerhalb einer Straße (Querschnitts-Ereignis, Bauwerksgrenze), kein Knoten */
const isBoundary = (key: string) => key.startsWith('ev:') || key.startsWith('sec:') || key.startsWith('st:');

type Proj = ReturnType<typeof localProjection>;

/** Flächen und Markierungen eines Straßenstücks entlang einer (lokalen) Mittellinie. */
function stripFeatures(
  roadId: string,
  section: number,
  profile: Strip[],
  center: Vec[],
  proj: Proj,
  phase = 0,
  keepOut: [number, number] = [0, 0],
  opts: RenderOptions = { style: 'de', traffic: false },
  /** Rückschnitt der Mittelinsel (bei Querungen bis an den Knoten = Fußgänger-Insel) */
  noses: [number, number] = keepOut,
): RoadFeatures {
  const { style } = opts;
  const out = emptyFeatures();
  if (center.length < 2 || !profile.length) return out;
  const ring = (pts: Vec[]) => pts.map(proj.inv);
  let left = leftEdge(profile);

  profile.forEach((strip, i) => {
    const right = left - strip.width;
    const info = STRIP_TYPES[strip.type];
    const surface = (pts: Vec[], color: string, rank: number) =>
      out.surfaces.push({
        type: 'Feature',
        properties: { roadId, section, stripId: strip.id, type: strip.type, color, rank },
        geometry: { type: 'Polygon', coordinates: [ring(pts)] },
      });
    const L = polylineLength(center);
    const n0 = noses[0] > 0 ? noses[0] + 1 : 0, n1 = noses[1] > 0 ? noses[1] + 1 : 0;
    if (strip.type === 'median' && (n0 || n1) && L - n0 - n1 > strip.width) {
      // Mittelinsel endet vor der Kreuzung mit runder Nase, darunter Fahrbahn
      surface(band(center, left, right), STRIP_TYPES.drive.color, 4);
      const piece = slicePolyline(center, n0, L - n1);
      const mid = (left + right) / 2, r = strip.width / 2;
      const nose = (s: number, back: 1 | -1) => {
        const { p, t } = pointAt(piece, s);
        const n = leftNormal(t);
        const c: Vec = [p[0] + n[0] * mid, p[1] + n[1] * mid];
        return Array.from({ length: 13 }, (_, i) => {
          const a = (i / 12) * Math.PI;
          const u = r * Math.cos(a), v = r * Math.sin(a) * back;
          return [c[0] + n[0] * u + t[0] * v, c[1] + n[1] * u + t[1] * v] as Vec;
        });
      };
      surface(band(piece, left, right), stripColor(strip), info.rank + 3);
      if (n0) surface(nose(0, -1), stripColor(strip), info.rank + 3);
      if (n1) surface(nose(polylineLength(piece), 1), stripColor(strip), info.rank + 3);
    } else {
      surface(band(center, left, right), stripColor(strip), info.rank);
    }
    stripDecor(roadId, strip, left, right, center, ring, phase, keepOut, out, opts.traffic);

    const next = profile[i + 1];
    if (next) {
      const lines: Line[] = [];
      const cwHere = info.carriageway, cwNext = STRIP_TYPES[next.type].carriageway;
      if (cwHere !== cwNext) {
        // Bordstein: helle Kante, bei Fahrstreifen zusätzlich weiße Randlinie auf der Fahrbahn
        lines.push({ shift: 0, width: 0.1, color: '#ece4d8' });
        const lane = cwHere ? strip : next;
        if (isLane(lane)) lines.push({ shift: cwHere ? 0.35 : -0.35, width: 0.15, color: WHITE });
      }
      lines.push(...markingLines(strip.lineRight === 'auto' ? autoLine(strip, next) : strip.lineRight, style));
      for (const ln of lines) {
        for (const poly of linePolygons(offsetPolyline(center, right + ln.shift), ln.width, ln.dash, phase, keepOut)) {
          out.markings.push({
            type: 'Feature',
            properties: { roadId, color: ln.color },
            geometry: { type: 'Polygon', coordinates: [ring(poly)] },
          });
        }
      }
    }
    left = right;
  });
  return out;
}

/** Länge einer Querschnitts-Verziehung zwischen zwei verschiedenen Querschnitten (m) */
const TRANSITION = 20;

interface MorphStrip {
  type: Strip['type'];
  dir: 1 | -1;
  wA: number;
  wB: number;
  src: Strip;
  /** Streifen vorher, falls er einen anderen Typ hatte (Farbwechsel in der Mitte) */
  from?: Strip;
  aId?: string;
  bId?: string;
  /** Bord-Elemente (Gehweg, Grün, Parken) wechseln kurz in der Mitte statt über die ganze Länge */
  quick: boolean;
  /**
   * Seitenraum (Gehweg, Grün, Insel), der beginnt oder endet: setzt in der Mitte mit voller Breite
   * ein wie ein echter Bordstein — eine meterlange Spitze sähe aus wie ein Zeichenfehler
   */
  step?: boolean;
}

const flowing = (t: Strip['type']) => t === 'drive' || t === 'bus' || t === 'tram' || t === 'bike';

/**
 * Ordnet zwei Querschnitte einander zu. Festgelegte Zuordnungen (wie Spurverbindungen) haben
 * Vorrang; dazwischen gilt die längste gemeinsame Folge gleicher Streifen. Nicht zugeordnete
 * Streifen wachsen aus 0 bzw. laufen auf 0 aus.
 */
function alignProfiles(A: Strip[], B: Strip[], link: (id: string) => string | undefined = () => undefined): MorphStrip[] {
  const pair = (a: Strip, b: Strip): MorphStrip => ({
    type: b.type, dir: b.dir, wA: a.width, wB: b.width, src: b, aId: a.id, bId: b.id,
    from: a.type !== b.type ? a : undefined,
    quick: a.type !== b.type || !flowing(b.type),
  });
  const side = (t: Strip['type']) => !STRIP_TYPES[t].carriageway;
  const ends = (a: Strip): MorphStrip => ({ type: a.type, dir: a.dir, wA: a.width, wB: 0, src: a, aId: a.id, quick: !flowing(a.type), step: side(a.type) });
  const grows = (b: Strip): MorphStrip => ({ type: b.type, dir: b.dir, wA: 0, wB: b.width, src: b, bId: b.id, quick: !flowing(b.type), step: side(b.type) });

  const aIdx = new Map(A.map((x, i) => [x.id, i]));
  let fixed: [number, number][] = [];
  B.forEach((b, j) => {
    const l = link(b.id);
    if (l && aIdx.has(l)) fixed.push([aIdx.get(l)!, j]);
  });
  // nur reihenfolgetreue Zuordnungen (Streifen können sich nicht kreuzen)
  fixed.sort((x, y) => x[1] - y[1]);
  fixed = fixed.filter((p, k) => fixed.slice(0, k).every((q) => q[0] < p[0]));
  const blocked = (x: Strip) => link(x.id) !== undefined;

  const lcs = (As: Strip[], Bs: Strip[]): MorphStrip[] => {
    const same = (a: Strip, b: Strip) =>
      !blocked(a) && !blocked(b) && a.type === b.type && (!STRIP_TYPES[a.type].directional || a.dir === b.dir);
    const n = As.length, m = Bs.length;
    const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) dp[i][j] = same(As[i], Bs[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out: MorphStrip[] = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && same(As[i], Bs[j])) out.push(pair(As[i++], Bs[j++]));
      else if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) out.push(ends(As[i++]));
      else out.push(grows(Bs[j++]));
    }
    return out;
  };

  const out: MorphStrip[] = [];
  let pi = 0, pj = 0;
  for (const [fi, fj] of [...fixed, [A.length, B.length] as [number, number]]) {
    out.push(...lcs(A.slice(pi, fi), B.slice(pj, fj)));
    if (fi < A.length) out.push(pair(A[fi], B[fj]));
    pi = fi + 1;
    pj = fj + 1;
  }
  return out;
}

const smoothstep = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
};

/**
 * Verziehung: Flächen und Linien, deren Querversatz sich entlang der Strecke stetig ändert.
 * `zoneStart`/`zoneLen` beziehen sich auf die Bogenlänge im Zug, `s0` ist der Anfang des Stücks.
 */
function morphFeatures(
  roadId: string,
  section: number,
  tKey: string,
  morph: MorphStrip[],
  piece: Vec[],
  s0: number,
  zoneStart: number,
  zoneLen: number,
  proj: Proj,
  phase: number,
  style: MarkingStyle,
): RoadFeatures {
  const out = emptyFeatures();
  const pts = resample(piece, 0.75);
  if (pts.length < 2) return out;
  const cum = cumulativeLength(pts);
  const tRaw = cum.map((s) => Math.min(1, Math.max(0, (s0 + s - zoneStart) / zoneLen)));
  // Bord-Elemente wechseln im mittleren Drittel, Fahrstreifen über die ganze Länge
  const ease = (m: MorphStrip, t: number) => (m.step ? (t < 0.5 ? 0 : 1) : m.quick ? smoothstep((t - 0.35) / 0.3) : smoothstep(t));
  // Normale je Punkt: Mittel der angrenzenden Strecken
  const normals = pts.map((_, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return leftNormal([(b[0] - a[0]) / l, (b[1] - a[1]) / l]);
  });
  // Außenkanten laufen glatt; Sprünge der Bord-Elemente nehmen die Fahrstreifen auf
  const edge = (pick: (m: MorphStrip) => number) => {
    const ws = morph.map(pick);
    // Streifen ohne Breite zählen nicht (sonst verrutscht die Fahrbahnmitte)
    const left = leftEdge(morph.map((m, k) => ({ type: m.type, width: ws[k] })).filter((x) => x.width > 1e-6));
    return [left, left - ws.reduce((s, w) => s + w, 0)];
  };
  const [L0, R0] = edge((m) => m.wA), [L1, R1] = edge((m) => m.wB);
  const tiers = [morph.map((m) => flowing(m.type) && Math.min(m.wA, m.wB) < 0.05), morph.map((m) => flowing(m.type))];
  const lefts: number[] = [];
  const widths = tRaw.map((t) => {
    const w = morph.map((m) => m.wA + (m.wB - m.wA) * ease(m, t));
    const k = smoothstep(t);
    const L = L0 + (L1 - L0) * k, T = L - (R0 + (R1 - R0) * k);
    let d = T - w.reduce((s, x) => s + x, 0);
    for (const tier of tiers) {
      if (Math.abs(d) < 1e-6) break;
      const idx = morph.map((_, j) => j).filter((j) => tier[j]);
      if (d > 0) {
        // mehr Platz: an auslaufende bzw. beginnende Fahrstreifen
        const wt = idx.map((j) => Math.max(morph[j].wA, morph[j].wB));
        const sum = wt.reduce((s, x) => s + x, 0);
        if (sum > 0) idx.forEach((j, n) => (w[j] += (d * wt[n]) / sum));
        if (sum > 0) d = 0;
      } else {
        const sum = idx.reduce((s, j) => s + w[j], 0);
        if (sum <= 0) continue;
        const f = Math.min(1, -d / sum);
        for (const j of idx) w[j] -= w[j] * f;
        d += sum * f;
      }
    }
    // Rest (keine Fahrstreifen): zu gleichen Teilen nach außen
    lefts.push(L - d / 2);
    return w;
  });
  /** Versatz der linken Kante von Streifen j an Punkt i */
  const leftOf = (i: number, j: number) => {
    const w = widths[i];
    let left = lefts[i];
    for (let k = 0; k < j; k++) left -= w[k];
    return left;
  };
  const line = (j: number, side: 'l' | 'r', shift = 0) =>
    pts.map((p, i) => {
      const o = leftOf(i, j) - (side === 'r' ? widths[i][j] : 0) + shift;
      return [p[0] + normals[i][0] * o, p[1] + normals[i][1] * o] as Vec;
    });
  const ring = (r: Vec[]) => r.map(proj.inv);

  morph.forEach((m, j) => {
    if (Math.max(m.wA, m.wB) < 0.05) return;
    const info = STRIP_TYPES[m.type];
    const l = line(j, 'l'), r = line(j, 'r');
    // nur, wo der Streifen eine Breite hat (beginnende/endende Streifen nicht als Linie ins Leere)
    const present = widths.map((w) => w[j] > 0.02);
    const poly = (from0: number, to0: number, strip: Strip) => {
      let [from, to] = [from0, to0];
      while (from < to && !present[from]) from++;
      while (to > from && !present[to]) to--;
      const ll = l.slice(from, to + 1), rr = r.slice(from, to + 1).reverse();
      if (ll.length < 2) return;
      out.surfaces.push({
        type: 'Feature',
        properties: { roadId, section, stripId: m.src.id, type: strip.type, transition: tKey, color: stripColor(strip), rank: STRIP_TYPES[strip.type].rank },
        geometry: { type: 'Polygon', coordinates: [ring([...ll, ...rr, ll[0]])] },
      });
    };
    if (m.from) {
      // Typwechsel (z. B. Parken → Grün): Farbe wechselt in der Mitte
      const mid = Math.max(1, tRaw.findIndex((t) => t >= 0.5));
      poly(0, mid, m.from);
      poly(mid, pts.length - 1, m.src);
    } else poly(0, pts.length - 1, m.src);
    const next = morph[j + 1];
    if (!next) return;
    const lines: Line[] = [];
    const cwHere = info.carriageway, cwNext = STRIP_TYPES[next.type].carriageway;
    if (cwHere !== cwNext) lines.push({ shift: 0, width: 0.1, color: '#ece4d8' });
    const a = { ...m.src, type: m.type, dir: m.dir }, b = { ...next.src, type: next.type, dir: next.dir };
    // Leitlinien nur zwischen fließenden Streifen, Bord-Elemente bekommen nur ihre Kante
    if (!m.quick && !next.quick) lines.push(...markingLines(autoLine(a, b), style));
    // Linien nur, wo beide Nachbarn vorhanden sind (je zusammenhängendes Stück)
    const both = widths.map((w) => w[j] > 0.02 && w[j + 1] > 0.02);
    const runs: [number, number][] = [];
    both.forEach((b, i) => {
      if (!b) return;
      if (runs.length && runs[runs.length - 1][1] === i - 1) runs[runs.length - 1][1] = i;
      else runs.push([i, i]);
    });
    for (const ln of lines) {
      const full = line(j, 'r', ln.shift);
      for (const [a0, a1] of runs) {
        if (a1 - a0 < 1) continue;
        for (const poly of linePolygons(full.slice(a0, a1 + 1), ln.width, ln.dash, phase + (cum[a0] ?? 0))) {
          out.markings.push({ type: 'Feature', properties: { roadId, color: ln.color }, geometry: { type: 'Polygon', coordinates: [ring(poly)] } });
        }
      }
    }
  });
  return out;
}

/** Mittelpunkte der Streifen eines Querschnitts an Bogenlänge s */
function stripCenters(profile: Strip[], center: Vec[], s: number, proj: Proj) {
  const { p, t } = pointAt(center, s);
  const n = leftNormal(t);
  let left = leftEdge(profile);
  return profile.map((x) => {
    const o = left - x.width / 2;
    left -= x.width;
    return { id: x.id, pos: proj.inv([p[0] + n[0] * o, p[1] + n[1] * o]) };
  });
}

/** Einzelne Straße ohne Knotenbezug (z. B. Vorschau beim Zeichnen). */
export function buildRoad(road: Road): RoadFeatures {
  if (road.points.length < 2) return emptyFeatures();
  const proj = localProjection(road.points[0]);
  let center = dedupe(road.points.map(proj.fwd));
  if (road.smooth) center = smoothPolyline(center);
  return stripFeatures(road.id, 0, road.profile, center, proj);
}

/** Teilstück einer Straße zwischen zwei Knoten (oder Straßenenden) bzw. Abschnittsgrenzen. */
interface Segment {
  id: string;
  road: Road;
  raw: LngLat[];
  /** Querschnitt dieses Stücks (Abschnitt der Straße) */
  profile: Strip[];
  section: number;
  start?: string;
  end?: string;
  /** Ebene (0 = Gelände, Brücke > 0, Tunnel < 0) und Bauwerk */
  level: number;
  kind?: StructureKind;
  /** Abschnitt für Kfz gesperrt (Poller) */
  noCar?: boolean;
}

/** Schlüssel einer reinen Abschnittsgrenze (kein Knoten mit anderen Straßen) */
const sectionKey = (road: Road, i: number) => road.sections?.find((x) => x.index === i)?.key ?? `sec:${road.id}:${i}`;

interface Part {
  seg: Segment;
  /** true = Segment wird entgegen seiner Zeichenrichtung durchlaufen */
  rev: boolean;
}

/**
 * Zug = Folge von Segmenten, die an Durchgangsknoten (genau zwei Straßen) ineinander übergehen.
 * Er wird als eine Straße geglättet und gezeichnet; wechselt der Querschnitt, entsteht eine Verziehung.
 */
interface Chain {
  id: string;
  parts: Part[];
  /** Querschnitt je Teil, in Zugrichtung */
  profiles: Strip[][];
  start?: string;
  end?: string;
  proj: Proj;
  center: Vec[];
  length: number;
  /** Bogenlänge an jeder Teilgrenze (parts.length + 1 Werte) */
  bounds: number[];
  /** Fingerabdruck: Teile, Straßen-Stände, Enden — gleich = gleiche Geometrie und Querschnitte */
  geomKey: string;
  /** Umriss der Rohlage */
  box: Box;
  /** Länge der Rohlage (m) — die geglättete ist nie kürzer */
  rawLen: number;
}

/** Zug kürzer als L? Erst über die Rohlage, die Glättung nur wenn nötig */
const shorter = (c: Chain, L: number) => c.rawLen < L + 1e-6 && c.length < L;

/** fortlaufende Nummer je Objekt: neues Objekt = neuer Stand (abgeleitete Straßen sind unveränderlich) */
const objIds = new WeakMap<object, number>();
/** Knoten an den Enden einer Straße */
const roadEnds = (r: Road | undefined) => (r?.nodes && r.points.length >= 2 ? [r.nodes.a, r.nodes.b] : []);
let nextObjId = 1;
const idOf = (o: object | undefined) => {
  if (!o) return 0;
  let n = objIds.get(o);
  if (!n) objIds.set(o, (n = nextObjId++));
  return n;
};

/** Knoten (Knoten-IDs), an denen mindestens zwei Straßenenden liegen, mit ihrer Lage */
function findNodes(roads: Road[]): Map<string, LngLat> {
  const count = new Map<string, number>();
  for (const r of roads) if (r.nodes) for (const k of [r.nodes.a, r.nodes.b]) count.set(k, (count.get(k) ?? 0) + 1);
  const nodes = new Map<string, LngLat>();
  for (const r of roads) {
    if (!r.nodes || r.points.length < 2) continue;
    if ((count.get(r.nodes.a) ?? 0) >= 2) nodes.set(r.nodes.a, r.points[0]);
    if ((count.get(r.nodes.b) ?? 0) >= 2) nodes.set(r.nodes.b, r.points[r.points.length - 1]);
  }
  return nodes;
}

function segmentRoad(road: Road, isNode: (k: string) => boolean): Segment[] {
  const n = road.points.length;
  if (n < 2) return [];
  const secStarts = new Set((road.sections ?? []).map((x) => x.index));
  const stBounds = new Set((road.structures ?? []).flatMap((x) => [x.from, x.to]));
  const cuts = [0];
  for (let i = 1; i < n - 1; i++) if (secStarts.has(i) || stBounds.has(i)) cuts.push(i);
  cuts.push(n - 1);
  const keyAt = (i: number) => {
    if (i === 0 && road.nodes && isNode(road.nodes.a)) return road.nodes.a;
    if (i === n - 1 && road.nodes && isNode(road.nodes.b)) return road.nodes.b;
    if (secStarts.has(i)) return sectionKey(road, i);
    return stBounds.has(i) && i > 0 && i < n - 1 ? `st:${road.id}:${i}` : undefined;
  };
  const segs: Segment[] = [];
  const closed = new Set((road.filters ?? []).map((f) => f.section));
  for (let c = 0; c < cuts.length - 1; c++) {
    const [a, b] = [cuts[c], cuts[c + 1]];
    segs.push({
      id: `${road.id}#${c}`,
      road,
      raw: road.points.slice(a, b + 1),
      profile: profileAt(road, a),
      section: sectionAt(road, a),
      start: keyAt(a),
      end: keyAt(b),
      level: levelOf(road, a),
      ...(structureOf(road, a) ? { kind: structureOf(road, a)!.kind } : {}),
      ...(closed.has(sectionAt(road, a)) ? { noCar: true } : {}),
    });
  }
  return segs;
}

const oriented = (p: Part) => (p.rev ? reverseProfile(p.seg.profile) : p.seg.profile);

type End = { seg: Segment; atStart: boolean };

/** Richtung, in der ein Segment den Knoten verlässt */
const heading = (seg: Segment, atStart: boolean) => {
  const [p, q] = atStart ? [seg.raw[0], seg.raw[1]] : [seg.raw[seg.raw.length - 1], seg.raw[seg.raw.length - 2]];
  const k = Math.cos((p[1] * Math.PI) / 180);
  return Math.atan2(q[1] - p[1], (q[0] - p[0]) * k);
};

/**
 * Gehen die beiden Segment-Enden an `key` ineinander über? Durchgangsknoten: genau zwei Enden
 * verschiedener Segmente. Gleicher Querschnitt → nahtlos; anderer Querschnitt → Verziehung, aber
 * nur bei sanftem Knick (sonst Knotenpunkt mit Ecke). Abschnittsgrenzen werden immer verbunden.
 */
function linkable(key: string, list: End[] | undefined): boolean {
  if (!list || list.length !== 2 || list[0].seg === list[1].seg) return false;
  const [a, b] = list;
  if (isBoundary(key)) return true;
  const incoming = a.atStart ? reverseProfile(a.seg.profile) : a.seg.profile;
  const outgoing = b.atStart ? b.seg.profile : reverseProfile(b.seg.profile);
  if (sameProfile(incoming, outgoing)) return true;
  // beide Richtungen zeigen vom Knoten weg: geradeaus = 180° Unterschied
  let d = Math.abs(heading(a.seg, a.atStart) - heading(b.seg, b.atStart));
  if (d > Math.PI) d = 2 * Math.PI - d;
  return d >= (130 * Math.PI) / 180;
}

function chainGeometry(parts: Part[], start: string | undefined, end: string | undefined, geomKey: string): Chain {
  const raw: LngLat[] = [];
  const rawBounds: number[] = [];
  for (const p of parts) {
    const pts = p.rev ? p.seg.raw.slice().reverse() : p.seg.raw;
    for (const q of pts) if (!raw.length || !samePoint(raw[raw.length - 1], q)) raw.push(q);
    rawBounds.push(raw.length - 1);
  }
  rawBounds.unshift(0);
  const smooth = parts.every((p) => p.seg.road.smooth);
  const proj = localProjection(raw[0]);
  const local = raw.map(proj.fwd);
  let rawLen = 0;
  for (let i = 1; i < local.length; i++) rawLen += Math.hypot(local[i][0] - local[i - 1][0], local[i][1] - local[i - 1][1]);
  // geglättete Lage erst bei Bedarf (Ausschnitt, kurze Züge)
  let geo: { center: Vec[]; length: number; bounds: number[] } | null = null;
  const calc = () => {
    if (geo) return geo;
    const { pts, idx } = smooth ? smoothWithIndex(local) : { pts: local, idx: local.map((_, i) => i) };
    const cum = cumulativeLength(pts);
    return (geo = { center: dedupe(pts), length: cum[cum.length - 1], bounds: rawBounds.map((i) => cum[idx[i]]) });
  };
  return {
    id: parts.map((p) => p.seg.id).join('+'),
    parts,
    profiles: parts.map(oriented),
    start,
    end,
    proj,
    get center() {
      return calc().center;
    },
    get length() {
      return calc().length;
    },
    get bounds() {
      return calc().bounds;
    },
    geomKey,
    box: boxOf(raw),
    rawLen,
  };
}

/** Strecke ab dem Knoten, auf der der Querschnitt gleich bleibt (vor der ersten Verziehung) */
function uniformLength(c: Chain, atStart: boolean, share = Infinity) {
  const keys = c.profiles.map((p) => p.map((x) => `${x.type}${x.width}${x.dir}`).join('|'));
  let d: number;
  if (atStart) {
    const k = keys.findIndex((x) => x !== keys[0]);
    if (k < 0) return Infinity;
    d = c.bounds[k];
  } else {
    const last = keys.length - 1;
    let k = last;
    while (k > 0 && keys[k - 1] === keys[last]) k--;
    if (k === 0) return Infinity;
    d = c.length - c.bounds[k];
  }
  // der andere Knoten schiebt die Verziehung höchstens bis an unseren Anteil
  return Math.min(d, share - TRANSITION / 2 - 2) - TRANSITION / 2 - 2;
}

/** Abstand vom Ende bis zum ersten Ebenenwechsel (Tunnelportal, Brückenende) */
function levelRun(c: Chain, atStart: boolean): number {
  const last = c.parts.length - 1;
  if (atStart) {
    const k = c.parts.findIndex((p) => p.seg.level !== c.parts[0].seg.level);
    return k < 0 ? Infinity : c.bounds[k];
  }
  for (let k = last; k > 0; k--) if (c.parts[k - 1].seg.level !== c.parts[last].seg.level) return c.length - c.bounds[k];
  return Infinity;
}

/** Zug ohne Ebenenwechsel */
const oneLevel = (c: Chain) => c.parts.every((p) => p.seg.level === c.parts[0].seg.level);
/** Arm-ID (`Straße:a|b`) eines Zug-Endes */
function armIdOf(c: Chain, atStart: boolean): string {
  const part = atStart ? c.parts[0] : c.parts[c.parts.length - 1];
  const forward = atStart ? !part.rev : part.rev;
  return `${part.seg.road.id}:${forward ? 'a' : 'b'}`;
}
/** Kfz-Streifen am Zug-Ende zum Knoten hin (inbound) bzw. von ihm weg */
function lanesAt(c: Chain, atStart: boolean, inbound: boolean): boolean {
  const prof = atStart ? c.profiles[0] : c.profiles[c.profiles.length - 1];
  const d = (atStart ? -1 : 1) * (inbound ? 1 : -1);
  return prof.some((s) => (s.type === 'drive' || s.type === 'bus') && s.dir === d);
}

/** Arm eines Zugs an seinem Anfang bzw. Ende; share = Länge, die dem Knoten dort zusteht */
function toArm(c: Chain, atStart: boolean, share = c.start && c.end ? c.length / 2 : c.length, node?: string, internal = false): ArmInput {
  const local = atStart ? c.center : c.center.slice().reverse();
  const part = atStart ? c.parts[0] : c.parts[c.parts.length - 1];
  // verlässt die Straße den Knoten in ihrer Zeichenrichtung? Dann beginnt sie dort (Ende „a“)
  const forward = atStart ? !part.rev : part.rev;
  return {
    segId: c.id,
    roadId: part.seg.road.id,
    armId: `${part.seg.road.id}:${forward ? 'a' : 'b'}`,
    pts: slicePolyline(local, 0, 80).map(c.proj.inv),
    profile: atStart ? c.profiles[0] : c.profiles[c.profiles.length - 1],
    atStart,
    // beide Enden an Knoten: jeder Knoten darf höchstens seinen Anteil beanspruchen; die Fläche
    // reicht nie über ein Tunnelportal oder Brückenende
    maxTrim: Math.max(0.5, Math.min(share, levelRun(c, atStart)) - 0.5),
    both: !!(c.start && c.end),
    length: c.length,
    // Abbiegepfeile nicht bis in den Bogen
    uniform: Math.min(uniformLength(c, atStart, share), c.length - (capAt(c, !atStart)?.len ?? -Infinity) - 3),
    change: uniformLength(c, atStart) + TRANSITION / 2 + 2,
    sig: `${c.geomKey}|${atStart}|${share.toFixed(3)}|${internal ? 'i' : ''}`,
    ...(node ? { node } : {}),
    ...(internal ? { internal } : {}),
    ...(part.seg.road.cls ? { cls: part.seg.road.cls } : {}),
    share,
  };
}

/** Kreuzungsbereich: Verbindungsstücke bis zu dieser Länge (m) können Knoten zusammenfassen */
const CLUSTER_MAX = 25;
/** größter Abstand zweier Knoten eines Bereichs (m) */
const CLUSTER_SPAN = 35;
/** Verbindungsstücke liegen um so viel tiefer */
const INNER_RANK = 10;
/** bis zu dieser Länge teilen sich zwei Knoten einen Zug nach Bedarf statt je zur Hälfte */
const SHARE_RANGE = 70;
/** Kreuzungsanlage: Verbindung einer Richtung bis 42 m, beider Richtungen bis 30 m */
const ANLAGE_ONEWAY = 42;
const ANLAGE_TWOWAY = 30;
/** zusammengefasst auf Wunsch: Verbindung bis 80 m */
const ANLAGE_JOIN = 80;
/** größte Ausdehnung und Teilzahl einer Anlage */
const ANLAGE_SPAN = 130;
const ANLAGE_PARTS = 10;

/** Regelung eines Arms in einer Anlage: frei (innen) oder Zufahrt (Haltlinie, Signal) */
export interface ArmCtl {
  mode: 'free' | 'entry';
  /** Zufahrt bekommt das Signal der Anlage */
  rule?: 'signal';
  /** Haltlinie: Abstand vom Knoten (m) */
  stop?: number;
}

/** Kreuzungsanlage: Bereiche mit gemeinsamer Regelung */
interface AnlageRec {
  key: string;
  parts: string[];
  nodes: string[];
  sig: string;
  ctl?: Map<string, ArmCtl>;
}

/** Breite der Fahrbahn: Fahrstreifen samt direkt anliegender Rad- und Parkstreifen (m) */
function carriageway(p: Strip[]): number {
  const core = p.map((s, i) => (s.type === 'drive' || s.type === 'bus' || s.type === 'tram' ? i : -1)).filter((i) => i >= 0);
  if (!core.length) return 0;
  let first = core[0], last = core[core.length - 1];
  while (first > 0 && STRIP_TYPES[p[first - 1].type].carriageway) first--;
  while (last < p.length - 1 && STRIP_TYPES[p[last + 1].type].carriageway) last++;
  let w = 0;
  for (let i = first; i <= last; i++) w += p[i].width;
  return w;
}

/** Richtung eines Zugs vom Knoten weg (Sehne über die ersten 10 m) */
function chainDir(c: Chain, atStart: boolean): Vec {
  const line = atStart ? c.center : c.center.slice().reverse();
  const q = pointAt(line, Math.min(10, c.length)).p;
  const l = Math.hypot(q[0] - line[0][0], q[1] - line[0][1]) || 1;
  return [(q[0] - line[0][0]) / l, (q[1] - line[0][1]) / l];
}

type Trims = [number, number, number, number, number, number];
const NO_TRIMS: Trims = [0, 0, 0, 0, 0, 0];

/**
 * Flächen eines Zugs: je Teil ein Straßenstück (die Auswahl landet bei der richtigen Straße),
 * zwischen Teilen mit verschiedenem Querschnitt eine Verziehung.
 */
function chainFeatures(
  c: Chain,
  trims: Trims,
  junctions: Record<string, JunctionSettings>,
  opts: RenderOptions,
  /** Ebene der Kreuzungen an Anfang und Ende (fehlt = kein Knoten) */
  endLevels: [number | undefined, number | undefined] = [undefined, undefined],
): { feats: RoadFeatures; transitions: TransitionInfo[] } {
  const { style } = opts;
  const out = emptyFeatures();
  const transitions: TransitionInfo[] = [];
  /** Ebene als Eigenschaft `lv` (fehlt = Gelände) */
  const addAll = (f: RoadFeatures, lv = 0) => {
    for (const list of [f.surfaces, f.markings, f.decor]) if (lv) for (const x of list) x.properties!.lv = lv;
    for (const x of f.surfaces) out.surfaces.push(x);
    for (const x of f.markings) out.markings.push(x);
    for (const x of f.decor) out.decor.push(x);
  };
  let [t0, t1, k0, k1, m0, m1] = trims;
  const last = c.parts.length - 1;
  // freie Enden: Bogen statt gerader Kante
  const caps = endCaps(c, trims);
  if (caps[0]) [t0, k0, m0] = [caps[0].len, 1, 2];
  if (caps[1]) [t1, k1, m1] = [caps[1].len, 1, 2];
  // Querschnitt ohne Streifen-IDs vergleichen
  const pks = c.profiles.map((p) => JSON.stringify(p.map(({ id: _id, ...s }) => s)));
  /** Grenze zwischen Teil k und k+1: Abschnittsgrenze (ev:…) oder Durchgangsknoten */
  const boundary = (k: number) => {
    const p = c.parts[k];
    return (p.rev ? p.seg.start : p.seg.end) ?? '';
  };
  const override = (k: number) => {
    const key = boundary(k);
    if (isBoundary(key)) {
      const road = c.parts[k].seg.road;
      return road.sections?.find((x) => sectionKey(road, x.index) === key)?.transition;
    }
    return junctions[key]?.transition;
  };
  // Länge der Verziehung an jeder inneren Teilgrenze (0 = gleicher Querschnitt)
  const zone = c.parts.map((_, k) => {
    if (k === last || pks[k] === pks[k + 1]) return 0;
    const shortest = Math.min(c.bounds[k + 1] - c.bounds[k], c.bounds[k + 2] - c.bounds[k + 1]);
    const ov = override(k);
    return ov ? Math.min(ov, shortest * 0.95) : Math.min(TRANSITION, shortest * 0.8);
  });
  // Lage der Verziehung: mittig auf der Grenze, aber nie im Kreuzungsbereich
  // (Querung, Haltlinie, Pfeile) — dort wird sie auf die freie Strecke geschoben
  const freeLo = c.start || caps[0] ? t0 + k0 + 2 : 0, freeHi = c.length - (c.end || caps[1] ? t1 + k1 + 2 : 0);
  const zStart = zone.map((z, k) => {
    if (!z) return 0;
    const room = freeHi - freeLo;
    if (room < z) {
      zone[k] = Math.max(Math.min(z, 2), room);
      return room > 0 ? freeLo : c.bounds[k + 1] - zone[k] / 2;
    }
    return Math.min(Math.max(c.bounds[k + 1] - z / 2, freeLo), freeHi - z);
  });
  c.parts.forEach((part, k) => {
    const zOut = zone[k];
    const lo = k === 0 ? t0 : zone[k - 1] ? zStart[k - 1] + zone[k - 1] - OVERLAP : c.bounds[k] - OVERLAP;
    const hi = k === last ? c.length - t1 : zOut ? zStart[k] + OVERLAP : c.bounds[k + 1] + OVERLAP;
    // Strichmuster ab dem Kreuzungsrand takten, vor Haltlinien/Querungen frei lassen
    const keepOut: [number, number] = [k === 0 ? k0 : 0, k === last ? k1 : 0];
    const noses: [number, number] = [k === 0 ? m0 : 0, k === last ? m1 : 0];
    if (hi - lo >= 0.05) {
      // Liegt das Stück (wegen einer verschobenen Verziehung) teils auf der Nachbarstraße, an der
      // Straßengrenze teilen: jedes Teilstück gehört der Straße, auf der es liegt (Auswahl, Greifen)
      const cuts = [lo, ...c.bounds.slice(1, -1).filter((b) => b > lo + 0.5 && b < hi - 0.5), hi];
      for (let q = 0; q < cuts.length - 1; q++) {
        const [p0, p1] = [cuts[q], cuts[q + 1]];
        const m = (p0 + p1) / 2;
        let o = k;
        while (o > 0 && m < c.bounds[o]) o--;
        while (o < last && m >= c.bounds[o + 1]) o++;
        const owner = c.parts[o];
        const ko: [number, number] = [q === 0 ? keepOut[0] : 0, q === cuts.length - 2 ? keepOut[1] : 0];
        const no: [number, number] = [q === 0 ? noses[0] : 0, q === cuts.length - 2 ? noses[1] : 0];
        const ph = Math.max(0, p0) - t0;
        // an der Straßengrenze knapp überlappend (keine Haarfuge)
        const end = q < cuts.length - 2 ? p1 + 0.02 : p1;
        addAll(stripFeatures(owner.seg.road.id, owner.seg.section, c.profiles[k], slicePolyline(c.center, Math.max(0, p0), Math.min(c.length, end)), c.proj, ph, ko, opts, no), owner.seg.level);
      }
    }
    if (zOut > 0) {
      // Verziehung: was vor der Grenze liegt, gehört zu diesem Teil, der Rest zum nächsten
      const b = c.bounds[k + 1], zs = zStart[k], ze = zs + zOut;
      const tKey = boundary(k);
      // Zuordnung gilt je Übergang: Schlüssel „Grenze|Streifen-ID“
      const morph = alignProfiles(c.profiles[k], c.profiles[k + 1], (id) => opts.links?.[`${tKey}|${id}`]);
      transitions.push({
        key: tKey,
        A: c.profiles[k],
        B: c.profiles[k + 1],
        length: zOut,
        auto: !override(k),
        pairs: morph.map((x) => ({ a: x.aId, b: x.bId })),
        ends: [
          ...stripCenters(c.profiles[k], c.center, Math.max(0, zs), c.proj).map((e) => ({ ...e, side: 'a' as const })),
          ...stripCenters(c.profiles[k + 1], c.center, Math.min(c.length, zs + zOut), c.proj).map((e) => ({ ...e, side: 'b' as const })),
        ],
      });
      // als ein Stück (geteilt entstünden Splitter aus Keilen und einsetzenden Streifen); es gehört
      // der Straße, auf der die Mitte der Verziehung liegt
      const owner = zs + zOut / 2 < b ? part.seg : c.parts[k + 1].seg;
      const [from, to] = [Math.max(0, zs - OVERLAP), Math.min(c.length, ze + OVERLAP)];
      addAll(morphFeatures(owner.road.id, owner.section, tKey, morph, slicePolyline(c.center, from, to), from, zs, zOut, c.proj, from - t0, style), owner.level);
    }
  });
  caps.forEach((cap, i) => {
    if (!cap) return;
    const seg = (i ? c.parts[last] : c.parts[0]).seg;
    const line = i ? c.center : c.center.slice().reverse();
    addAll({ ...capFeatures(seg.road.id, seg.section, line, cap, c.proj.inv), decor: [] });
  });
  addAll(structureFeatures(c, t0, t1, endLevels));
  return { feats: out, transitions };
}

/** Bogen am freien Ende (nicht auf Bauwerken) */
function capAt(c: Chain, atStart: boolean): CapPlan | null {
  if (atStart ? c.start : c.end) return null;
  const part = atStart ? c.parts[0] : c.parts[c.parts.length - 1];
  if (part.seg.kind) return null;
  const prof = atStart ? reverseProfile(c.profiles[0]) : c.profiles[c.profiles.length - 1];
  return capPlan(prof, part.seg.road.caps?.[atStart !== part.rev ? 'a' : 'b']);
}

/** Bögen an beiden Enden, wo Platz ist */
function endCaps(c: Chain, trims: Trims): [CapPlan | null, CapPlan | null] {
  // Platz lassen für Kreuzung samt Querung
  const a = capAt(c, true), b = capAt(c, false);
  const ra = a && c.length - (c.end ? trims[1] + trims[3] + 12 : (b?.len ?? 0)) >= a.len + 4 ? a : null;
  const rb = b && c.length - (c.start ? trims[0] + trims[2] + 12 : (ra?.len ?? 0)) >= b.len + 4 ? b : null;
  return [ra, rb];
}

/** Farben der Bauwerke */
const CONCRETE = '#9c9890';
const PARAPET = '#c4bfb5';
const WALL = '#868279';

/**
 * Bauwerke eines Zugs: Brücke mit Fahrbahnplatte, Brüstung, Schlagschatten und Widerlagern an den
 * Enden; Tunnel mit gestrichelten Wänden und Portalen (ebenerdig, immer sichtbar); Überdachung als
 * Dach. Jede Fläche trägt ihre Ebene (`lv`); `pass` = Klicks gehen hindurch.
 */
function structureFeatures(c: Chain, t0: number, t1: number, endLevels: [number | undefined, number | undefined]): RoadFeatures {
  const out = emptyFeatures();
  const last = c.parts.length - 1;
  const add = (list: Feature<Polygon>[], pts: Vec[], props: Record<string, unknown>) => {
    if (pts.length >= 4) list.push({ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [pts.map(c.proj.inv)] } });
  };
  const slice = (a: number, b: number) => slicePolyline(c.center, Math.max(0, a), Math.min(c.length, b));
  for (let k = 0; k <= last; ) {
    const seg = c.parts[k].seg;
    if (!seg.kind) {
      k++;
      continue;
    }
    let j = k;
    while (j < last && c.parts[j + 1].seg.kind === seg.kind && c.parts[j + 1].seg.level === seg.level) j++;
    const lv = seg.level, kind = seg.kind, roadId = seg.road.id;
    const s0 = Math.max(k === 0 ? t0 : 0, c.bounds[k]), s1 = Math.min(j === last ? c.length - t1 : c.length, c.bounds[j + 1]);
    // Übergang ins Gelände: im Zug, am freien Ende oder an einer Kreuzung auf anderer Ebene
    const open0 = k > 0 || !c.start || endLevels[0] !== lv, open1 = j < last || !c.end || endLevels[1] !== lv;
    // an einer Kreuzung: ohne Flügel (sie lägen in der Kreuzungsfläche)
    const wings0 = k > 0 || !c.start, wings1 = j < last || !c.end;
    const first = k;
    k = j + 1;
    if (s1 - s0 < 0.5) continue;
    // Hüllkurve der Querschnitte im Bauwerk
    let L = -Infinity, R = Infinity;
    for (let i = first; i <= j; i++) {
      const prof = c.profiles[i];
      const l = leftEdge(prof);
      L = Math.max(L, l);
      R = Math.min(R, l - prof.reduce((w, x) => w + x.width, 0));
    }
    const run = slice(s0, s1);
    if (kind === 'bridge') {
      const h = Math.min(lv, 3);
      const sh: Vec = [1.6 * h, -2.4 * h];
      const deck = band(run, L + 0.6, R - 0.6);
      // Schatten wächst von den Widerlagern (Höhe 0) auf volle Höhe nach etwa 12 m
      const cum = cumulativeLength(run), len = cum[cum.length - 1];
      const rise = (d: number) => Math.min(1, d / 12);
      // Knicke der Rampe als Punkte einfügen (sonst bleibt ein gerader Lauf flach)
      const ramp = run.map((p, i) => ({ p, d: cum[i] }));
      for (const d of [12, len / 2, len - 12]) {
        const i = ramp.findIndex((q) => q.d >= d);
        if (i <= 0 || ramp[i].d - d < 1e-6 || d - ramp[i - 1].d < 1e-6) continue;
        const [a, b] = [ramp[i - 1], ramp[i]];
        const u = (d - a.d) / (b.d - a.d);
        ramp.splice(i, 0, { p: [a.p[0] + (b.p[0] - a.p[0]) * u, a.p[1] + (b.p[1] - a.p[1]) * u], d });
      }
      const lifted = ramp.map(({ p, d }) => {
        const f = Math.min(open0 ? rise(d) : 1, open1 ? rise(len - d) : 1);
        return [p[0] + sh[0] * f, p[1] + sh[1] * f] as Vec;
      });
      add(out.surfaces, band(lifted, L + 0.6, R - 0.6), { kind: 'shadow', color: 'rgba(0,0,0,0.34)', rank: -30, lv, pass: true });
      add(out.surfaces, deck, { roadId, kind: 'deck', color: CONCRETE, rank: -20, lv });
      // Brüstung je Seite: außen (Plattenrand) dunkle Kante, innen helle Kante; s = Richtung nach außen
      for (const [o, s] of [[L + 0.6, 1], [R - 0.6, -1]]) {
        const i = o - s * 0.45;
        add(out.decor, band(run, Math.max(o, i), Math.min(o, i)), { roadId, kind: 'railing', color: PARAPET, rank: 40, lv });
        add(out.decor, band(run, Math.max(o, o - s * 0.1), Math.min(o, o - s * 0.1)), { roadId, kind: 'railing', color: '#3d3f43', rank: 41, lv });
        add(out.decor, band(run, Math.max(i, i + s * 0.06), Math.min(i, i + s * 0.06)), { roadId, kind: 'railing', color: '#ece8df', rank: 41, lv });
      }
      // Widerlager: Flügel neben der Fahrbahn, Fuge quer
      for (const [s, open, dir, wings] of [[s0, open0, 1, wings0], [s1, open1, -1, wings1]] as [number, boolean, number, boolean][]) {
        if (!open) continue;
        const wing = wings ? (dir > 0 ? slice(s - 3, s + 1.5) : slice(s - 1.5, s + 3)) : dir > 0 ? slice(s, s + 1.5) : slice(s - 1.5, s);
        add(out.surfaces, band(wing, L + 1.7, L + 0.6), { roadId, kind: 'abutment', color: WALL, rank: -25, lv });
        add(out.surfaces, band(wing, R - 0.6, R - 1.7), { roadId, kind: 'abutment', color: WALL, rank: -25, lv });
        const joint = dir > 0 ? slice(s + 0.1, s + 0.35) : slice(s - 0.35, s - 0.1);
        if (joint.length >= 2) add(out.markings, band(joint, L + 0.2, R - 0.2), { roadId, color: '#3a3b3e', lv });
      }
    } else if (kind === 'tunnel') {
      for (const off of [L + 0.3, R - 0.3])
        for (const poly of linePolygons(offsetPolyline(run, off), 0.3, [3, 2])) add(out.markings, poly, { roadId, color: '#efe9dd', lv });
      // Portale ebenerdig: Kopf quer, Flügelmauern, dunkle Öffnung
      for (const [s, open, dir, wings] of [[s0, open0, 1, wings0], [s1, open1, -1, wings1]] as [number, boolean, number, boolean][]) {
        if (!open) continue;
        const inner = (a: number, b: number) => (dir > 0 ? slice(s + a, s + b) : slice(s - b, s - a));
        add(out.surfaces, band(inner(0, 1.2), L + 0.9, R - 0.9), { roadId, kind: 'portal', color: WALL, rank: 30 });
        add(out.surfaces, band(inner(1.2, Math.min(9, s1 - s0)), L + 0.3, R - 0.3), { kind: 'mouth', color: 'rgba(8,8,10,0.55)', rank: 29, pass: true });
        if (wings) for (const [a, b] of [[L + 0.9, L + 0.3], [R - 0.3, R - 0.9]]) add(out.surfaces, band(inner(-6, 1.2), a, b), { roadId, kind: 'portal', color: WALL, rank: 30 });
      }
    } else {
      // Überdachung: Dach halb durchsichtig, Ränder gestrichelt
      add(out.decor, band(run, L + 0.5, R - 0.5), { kind: 'roof', color: 'rgba(36,36,40,0.42)', rank: 80, pass: true });
      for (const off of [L + 0.5, R - 0.5])
        for (const poly of linePolygons(offsetPolyline(run, off), 0.25, [2, 2])) add(out.decor, poly, { kind: 'roof', color: '#cfc9bd', rank: 81, pass: true });
    }
  }
  return out;
}

/** befahrene Flächen — dort steht nie ein Schild */
const DRIVEN = new Set(['drive', 'bus', 'tram', 'bike', 'parking', 'asphalt', 'furt']);
/** Rastergröße für die Schild-Prüfung (Grad) */
const CELL = 0.0002;
const cellKey = (x: number, y: number) => `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`;

const inside = ([x, y]: number[], r: number[][]) => {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};

/**
 * Tempo-Schilder einer Straße (je Ende eine Gruppe von Teilflächen) — nur, wo sich die
 * Höchstgeschwindigkeit ändert oder die Straße frei endet, hinter dem Kreuzungsbereich.
 */
function speedSigns(road: Road, beyond: { a: boolean; b: boolean }, trimAt: { a: number; b: number }): Feature<Polygon>[][] {
  if (!road.speed || road.points.length < 2) return [];
  const proj = localProjection(road.points[0]);
  const pts = road.points.map(proj.fwd);
  const length = polylineLength(pts);
  const sign = speedSign(road.speed);
  const groups: Feature<Polygon>[][] = [];
  /**
   * Querversatz (+ = links in Zeichenrichtung) für ein Schild auf Gehweg oder Grün: bevorzugt
   * rechts in Fahrtrichtung, sonst auf der anderen Seite; ohne Seitenraum kein Schild.
   */
  const spot = (prof: Strip[], rightFirst: 'start' | 'end'): number | null => {
    let left = leftEdge(prof);
    const placed = prof.map((x) => {
      const o = { x, l: left, r: left - x.width };
      left -= x.width;
      return o;
    });
    const roadside = (x: Strip) => x.type === 'sidewalk' || x.type === 'green' || x.type === 'median';
    // vom Rand nach innen bis zur Fahrbahn
    const fromEdge = (list: typeof placed) => {
      for (const o of list) {
        if (roadside(o.x)) return (o.l + o.r) / 2;
        if (STRIP_TYPES[o.x.type].carriageway) return null;
      }
      return null;
    };
    // Fahrt in Zeichenrichtung: rechts = Ende des Querschnitts
    const right = rightFirst === 'start' ? placed.slice().reverse() : placed;
    const other = rightFirst === 'start' ? placed : placed.slice().reverse();
    return fromEdge(right) ?? fromEdge(other);
  };
  /** Schild ab dem Ende `from` (Anfang oder Ende der Straße), möglichst rechts in Fahrtrichtung */
  const placeSign = (from: 'start' | 'end', prof: Strip[]) => {
    const line = from === 'start' ? pts : pts.slice().reverse();
    const along = Math.max(6, (from === 'start' ? trimAt.a : trimAt.b) + 3);
    // kein Platz zwischen Kreuzungsbereich und Straßenmitte: lieber kein Schild als eines auf der Kreuzung
    if (along > length / 2) return;
    const off = spot(prof, from);
    if (off === null) return;
    const { p, t } = pointAt(line, along);
    const n = leftNormal(t);
    // Querversatz gilt in Zeichenrichtung; vom Ende her ist links und rechts vertauscht
    const o = from === 'start' ? off : -off;
    const c: Vec = [p[0] + n[0] * o, p[1] + n[1] * o];
    const lv = levelOf(road, from === 'start' ? 0 : pts.length - 2);
    groups.push(
      sign.map((sh) => ({
        type: 'Feature' as const,
        properties: { roadId: road.id, color: sh.color, rank: sh.rank ?? 6, kind: 'sign', sid: `${road.id}:${from}`, ...(lv ? { lv } : {}) },
        geometry: { type: 'Polygon' as const, coordinates: [sh.pts.map(([x, y]) => proj.inv([c[0] + t[0] * x + n[0] * y, c[1] + t[1] * x + n[1] * y]))] },
      })),
    );
  };
  if (!beyond.a) placeSign('start', road.profile);
  if (!beyond.b) placeSign('end', profileAt(road, pts.length - 1));
  return groups;
}

/** Poller quer über die Kfz-Streifen */
function filterFeatures(road: Road): Feature<Polygon>[] {
  const proj = localProjection(road.points[0]);
  const pts = road.points.map(proj.fwd);
  const out: Feature<Polygon>[] = [];
  for (const f of road.filters ?? []) {
    const c = proj.fwd(f.p);
    // Richtung am nächsten Teilstück
    let t: Vec = [1, 0], bd = Infinity, seg = 0;
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1;
      const u = Math.max(0, Math.min(1, ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy) / (l * l)));
      const d = Math.hypot(a[0] + dx * u - c[0], a[1] + dy * u - c[1]);
      if (d < bd) [bd, t, seg] = [d, [dx / l, dy / l], i - 1];
    }
    const n = leftNormal(t);
    const prof = f.section === 0 ? road.profile : road.sections?.[f.section - 1]?.profile ?? road.profile;
    let left = leftEdge(prof);
    const spans: [number, number][] = [];
    for (const x of prof) {
      if (x.type === 'drive' || x.type === 'bus') spans.push([left, left - x.width]);
      left -= x.width;
    }
    const lv = levelOf(road, seg);
    const at = (x: number, y: number): LngLat => proj.inv([c[0] + t[0] * x + n[0] * y, c[1] + t[1] * x + n[1] * y]);
    const poly = (ring: [number, number][], color: string, rank: number) =>
      out.push({ type: 'Feature', properties: { roadId: road.id, color, rank, kind: 'filter', ...(lv ? { lv } : {}) }, geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]].map(([x, y]) => at(x, y))] } });
    for (const [l, r] of spans) {
      // Schwelle in Blöcken
      const n0 = Math.max(2, Math.round((l - r) / 0.75));
      for (let i = 0; i < n0; i++) {
        const y0 = l - ((l - r) * i) / n0, y1 = l - ((l - r) * (i + 1)) / n0;
        poly([[-0.45, y0], [0.45, y0], [0.45, y1], [-0.45, y1]], i % 2 ? '#ffffff' : '#d62828', 8);
      }
      // Poller etwa alle 1,5 m
      const k = Math.max(1, Math.round((l - r) / 1.5));
      for (let i = 0; i <= k; i++) {
        const y = l - 0.35 - ((l - r - 0.7) * i) / k;
        const ring: [number, number][] = Array.from({ length: 12 }, (_, j) => [0.32 * Math.cos((j / 12) * 2 * Math.PI), y + 0.32 * Math.sin((j / 12) * 2 * Math.PI)]);
        poly(ring, '#2b2d31', 9);
        poly(ring.map(([x, yy]) => [x * 0.5, y + (yy - y) * 0.5]), '#f4f4f4', 10);
      }
    }
  }
  return out;
}

/** Mitte einer Schildgruppe */
const groupCenter = (parts: Feature<Polygon>[]) => {
  let [sx, sy, n] = [0, 0, 0];
  for (const f of parts) for (const [x, y] of f.geometry.coordinates[0]) (sx += x), (sy += y), n++;
  return [sx / n, sy / n];
};

export type FeatureKind = 'surfaces' | 'markings' | 'decor';
export const FEATURE_KINDS: FeatureKind[] = ['surfaces', 'markings', 'decor'];

/** Darstellungs-Eintrag: ein Zug (c:…), eine Kreuzung (j:…) oder die Schilder einer Straße (s:…) */
export interface RenderItem {
  key: string;
  /** Paket (Kartenquelle), räumlich zugeordnet */
  chunk: number;
  feats: RoadFeatures;
  /** Straßen und Knoten, zu denen der Eintrag gehört */
  roads: string[];
  nodes: string[];
  /** Umriss [w, s, o, n] (Ausschnitt, Verdrängen) */
  box?: Box;
}

/** seit dem letzten Aufbau geänderte Straßen und Knoten, mit Zugriff auf den neuen Stand */
export interface BuildHint {
  roads: Iterable<string>;
  nodes: Iterable<string>;
  road: (id: string) => Road | undefined;
}

/** Rechteck in Länge/Breite: [West, Süd, Ost, Nord] */
export type Box = [number, number, number, number];

/** Ausschnitt, für den Flächen gebaut werden: null = alles, 'none' = nichts (Übersicht) */
export type RenderView = { rect: Box; keep: Box; center: LngLat } | 'none' | null;

const boxOf = (pts: Iterable<LngLat>): Box => {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of pts) {
    if (x < w) w = x;
    if (x > e) e = x;
    if (y < s) s = y;
    if (y > n) n = y;
  }
  return [w, s, e, n];
};
const overlaps = (a: Box, b: Box) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
/** Abstand² eines Umrisses zur Mitte (Grad, grob) */
const dist2 = (b: Box, c: LngLat) => {
  const dx = Math.max(b[0] - c[0], 0, c[0] - b[2]), dy = Math.max(b[1] - c[1], 0, c[1] - b[3]);
  return dx * dx * 0.43 + dy * dy;
};

/** Kreuzungsdaten: einzelne bei Bedarf bauen, Aufzählen baut alle */
class LazyMap<V> extends Map<string, V> {
  constructor(
    private src: Map<string, V>,
    private one: (k: string) => void,
    private all: () => void,
  ) {
    super();
  }
  get(k: string) {
    this.one(k);
    return this.src.get(k);
  }
  has(k: string) {
    this.one(k);
    return this.src.has(k);
  }
  get size() {
    this.all();
    return this.src.size;
  }
  keys() {
    this.all();
    return this.src.keys();
  }
  values() {
    this.all();
    return this.src.values();
  }
  entries() {
    this.all();
    return this.src.entries();
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  forEach(fn: (v: V, k: string, m: Map<string, V>) => void) {
    this.all();
    this.src.forEach((v, k) => fn(v, k, this));
  }
}

/** Dev-Zähler der Darstellung */
export interface RenderStats {
  items: number;
  /** gebaute Einträge seit dem Zurücksetzen */
  built: number;
  /** größter Neuaufbau je Aufruf seit dem Zurücksetzen */
  maxPerRender: number;
  renders: number;
  backlog: number;
  lastMs: number;
  topoMs: number;
}

/** so viele Folgen einer Bearbeitung werden sofort gebaut, mehr nach Abstand mit Budget */
const URGENT_MAX = 400;

/** Zahl der Pakete, auf die die Darstellung verteilt wird */
export const RENDER_CHUNKS = 16;
/** Paket nach Lage (Zellen von etwa 250 m), damit Änderungen nur wenige Pakete berühren */
/** Restflächen: Suchweite (m), Rang, Raster (Grad) */
const GAP_REACH = 45;
const GAP_FAR = 150;
const GAP_RANK = -40;
const GAP_GRID = 0.001;
const gridCells = (b: Box) => {
  const out: string[] = [];
  for (let i = Math.floor(b[0] / GAP_GRID); i <= Math.floor(b[2] / GAP_GRID); i++) for (let j = Math.floor(b[1] / GAP_GRID); j <= Math.floor(b[3] / GAP_GRID); j++) out.push(`${i},${j}`);
  return out;
};

const chunkAt = (p: LngLat) => {
  const x = Math.floor(p[0] / 0.0035), y = Math.floor(p[1] / 0.0023);
  return (((x * 73856093) ^ (y * 19349663)) >>> 0) % RENDER_CHUNKS;
};

/** fortlaufende Feature-IDs (Kartenquellen werden per Differenz nachgeführt) */
let nextFeatureId = 1;
const withIds = (f: RoadFeatures) => {
  for (const k of FEATURE_KINDS) for (const x of f[k]) if (x.id === undefined) x.id = nextFeatureId++;
  return f;
};

/**
 * Baut das Netz inkrementell: Straßen werden an Knoten geteilt, an Durchgangsknoten zu Zügen
 * verkettet, an echten Kreuzungen zurückgeschnitten und durch Knotenflächen verbunden. Neu
 * berechnet wird nur, was sich geändert hat, samt direkter Nachbarn: geänderte Straßen (neues
 * Objekt), ihre Züge, die Kreuzungen an deren Enden und die Züge, deren Rückschnitt sich dadurch
 * ändert. Ergebnis je Zug, Kreuzung und Schildgruppe als Eintrag mit festem Paket.
 */
export class RoadRenderer {
  private roads = new Map<string, Road>();
  private settingIds = new Map<string, number>();
  private links: Record<string, string> | undefined;
  private optKey = '';
  private withJunctions = true;
  private ready = false;
  /** je Knoten: Straßen mit einem Ende dort (Anzahl der Enden) */
  private nodeRoads = new Map<string, Map<string, number>>();
  private nodeOn = new Set<string>();
  private nodePos = new Map<string, LngLat>();
  private segs = new Map<string, Segment[]>();
  /** Segment-Enden je Knoten bzw. Grenze */
  private segAt = new Map<string, End[]>();
  private chainOf = new Map<string, Chain>();
  private chains = new Map<string, Chain>();
  private trimOf = new Map<string, Trims>();
  private junctionRes = new Map<string, { sig: string; res: JunctionResult }>();
  private chainFeat = new Map<string, { key: string; transitions: TransitionInfo[] }>();
  /** Tempo-Schilder je Straße: Stand, aus dem sie berechnet wurden */
  private speedKey = new Map<string, string>();
  /** Schildgruppen je Eintrag (Kreuzungen, Tempo): ungefilterte Dekoration und Zelle der Mitte */
  private signsOf = new Map<string, { decor: Feature<Polygon>[]; groups: { feats: Feature<Polygon>[]; center: number[]; cell: string }[] }>();
  /** Zelle → Einträge mit einem Schild dort */
  private signCells = new Map<string, Set<string>>();
  /** Einträge, deren Schilder neu geprüft werden */
  private recheck = new Set<string>();
  private items = new Map<string, RenderItem>();
  /** Raster befahrener Flächen: Zelle → Einträge */
  private drivenCells = new Map<string, Set<string>>();
  private drivenOf = new Map<string, { cells: string[]; feats: Feature[] }>();
  /** Zellen, deren befahrene Flächen sich geändert haben (Schilder dort neu prüfen) */
  private cellsTouched = new Set<string>();
  /** Knoten → Schlüssel seines Kreuzungsbereichs (führender Knoten) */
  private clusterOf = new Map<string, string>();
  /** Bereich → seine Knoten */
  private members = new Map<string, string[]>();
  /** Bereich → seine Kreuzungsanlage */
  private anlageOf = new Map<string, AnlageRec>();
  /** beim Ziehen: Bereiche und Anlagen bleiben; danach die berührten Knoten einmal neu ordnen */
  private hold = false;
  private held = new Set<string>();
  /** beim letzten Bilden weggefallene Bereiche */
  private goneClusters = new Set<string>();
  /** Fahrweg-Kreuzungen: Ergebnis je Kreuzung; innere Züge (Zug → Kreuzung) zeichnen nichts */
  private fahrwegRes = new Map<string, { sig: string; build: FahrwegBuild; trims: Map<string, [number | undefined, number | undefined]>; inner: Set<string> }>();
  private fahrwegHidden = new Map<string, string>();
  /** Netz und Fahrwege je Fahrweg-Kreuzung (ohne Einstellungen) */
  private fahrwegBase = new Map<string, { sig: string; sn: ReturnType<typeof buildNetwork>; inside: Set<string>; strips: Map<string, Strip>; roads: Map<string, Road>; durch: ReturnType<typeof fahrwegeKreuzung> }>();
  /** beim Ziehen grob gerechnete Fahrweg-Kreuzungen (danach fein neu) */
  private fahrwegCoarse = new Map<string, string[]>();
  /** feste Zugehörigkeit: je Knoten, Knoten je Fläche bzw. Kreuzung */
  private groupOf = new Map<string, NodeGroup>();
  private byF = new Map<string, Set<string>>();
  private byK = new Map<string, Set<string>>();
  /** Kreuzungsdaten für den Editor, Schlüssel = Knoten-ID (alle Knoten eines Bereichs teilen sie) */
  readonly junctionInfo = new Map<string, JunctionInfo>();
  /** Verziehungen, Schlüssel = Grenze */
  readonly transitionInfo = new Map<string, TransitionInfo>();
  /** beim letzten Aufbau geänderte Einträge */
  changed = new Set<string>();

  // ---- Ausschnitt: Flächen nur in der Umgebung der Ansicht, nach Abstand, mit Zeitbudget
  private view: RenderView = null;
  /** noch zu bauen: Kreuzungen (Bereichsschlüssel), Züge, Schilder (Straßen) */
  private staleJ = new Set<string>();
  private staleC = new Set<string>();
  private staleS = new Set<string>();
  /** gerechnet, aber nicht angezeigt (außerhalb des Ausschnitts) */
  private hiddenJ = new Set<string>();
  /** in diesem Aufruf veraltet (Folge der Bearbeitung): zuerst und ohne Budget */
  private urgent = new Set<string>();
  /** Warteschlange nach Abstand (null = neu bilden) */
  private queue: string[] | null = null;
  private lastRoads: Road[] | null = null;
  private lastJunctions: Record<string, JunctionSettings> = {};
  private lastOpts: RenderOptions = { style: 'de', traffic: false };
  /** Einträge im Speicher, ab denen weit entfernte verdrängt werden */
  maxItems = 6000;
  private stat = { built: 0, maxPerRender: 0, renders: 0, lastMs: 0, topoMs: 0 };
  /** in build (Änderungen landen in changed) bzw. beim Abarbeiten der Warteschlange */
  private building = false;
  private draining = false;
  /** außerhalb von build geänderte Einträge (kommen mit dem nächsten build) */
  private late = new Set<string>();
  /** Restflächen je Bereich, Umrisse je Eintrag */
  private gapBox = new Map<string, Box>();
  private gapCells = new Map<string, Set<string>>();
  private staleG = new Set<string>();
  private itemBox = new Map<string, Box>();
  private itemCells = new Map<string, Set<string>>();
  /** Zählung der Kreuzungsbereiche (großes Netz): Bereiche mit drei Armen, seither geänderte */
  private counted = new Set<string>();
  private countDirty = new Set<string>();
  private countAll = true;

  private reset() {
    this.roads.clear();
    this.settingIds.clear();
    this.links = undefined;
    this.nodeRoads.clear();
    this.nodeOn.clear();
    this.nodePos.clear();
    this.segs.clear();
    this.segAt.clear();
    this.chainOf.clear();
    this.chains.clear();
    this.trimOf.clear();
    this.junctionRes.clear();
    this.chainFeat.clear();
    this.speedKey.clear();
    this.signsOf.clear();
    this.signCells.clear();
    this.recheck.clear();
    for (const k of this.items.keys()) this.changed.add(k);
    this.items.clear();
    this.drivenCells.clear();
    this.drivenOf.clear();
    this.cellsTouched.clear();
    this.junctionInfo.clear();
    this.transitionInfo.clear();
    this.clusterOf.clear();
    this.members.clear();
    this.anlageOf.clear();
    this.goneClusters.clear();
    this.groupOf.clear();
    this.byF.clear();
    this.byK.clear();
    this.fahrwegRes.clear();
    this.fahrwegHidden.clear();
    this.staleJ.clear();
    this.staleC.clear();
    this.staleS.clear();
    this.hiddenJ.clear();
    this.urgent.clear();
    this.queue = null;
    this.lastRoads = null;
    this.counted.clear();
    this.countDirty.clear();
    this.countAll = true;
    this.jCenter.clear();
    this.gapBox.clear();
    this.gapCells.clear();
    this.staleG.clear();
    this.itemBox.clear();
    this.itemCells.clear();
  }

  /** feste Zugehörigkeit eines Knotens nachführen; true = geändert */
  private setGroup(k: string, g: NodeGroup | undefined): boolean {
    const old = this.groupOf.get(k);
    if (old?.k === g?.k && old?.f === g?.f) return false;
    const drop = (m: Map<string, Set<string>>, key: string | undefined) => {
      const set = key ? m.get(key) : undefined;
      if (set && (set.delete(k), !set.size)) m.delete(key!);
    };
    const add = (m: Map<string, Set<string>>, key: string | undefined) => key && (m.get(key) ?? m.set(key, new Set()).get(key)!).add(k);
    drop(this.byF, old?.f);
    drop(this.byK, old?.k);
    if (g) {
      this.groupOf.set(k, g);
      add(this.byF, g.f);
      add(this.byK, g.k);
    } else this.groupOf.delete(k);
    return true;
  }

  /**
   * Gruppen der aktuellen Kreuzungen (Flächen je Kreuzung, Knoten je Fläche), nur Kreuzungen aus
   * mehr als einem Knoten — zum Festhalten (Import, Bearbeiten).
   */
  kreuzungGroups(): string[][][] {
    const out: string[][][] = [];
    const seen = new Set<string>();
    for (const [key, ms] of this.members) {
      if (seen.has(key)) continue;
      const rec = this.anlageOf.get(key);
      if (rec) {
        for (const p of rec.parts) seen.add(p);
        out.push(rec.parts.map((p) => [...(this.members.get(p) ?? [p])]));
      } else if (ms.length > 1) out.push([[...ms]]);
    }
    return out;
  }

  /** Züge, die an einem Knoten enden, mit ihrem Ende dort */
  private armsAt(k: string): { c: Chain; atStart: boolean }[] {
    const out: { c: Chain; atStart: boolean }[] = [];
    if (!this.nodeOn.has(k)) return out;
    const seen = new Set<Chain>();
    for (const e of this.segAt.get(k) ?? []) {
      const c = this.chainOf.get(e.seg.id);
      if (!c || seen.has(c)) continue;
      seen.add(c);
      if (c.start === k) out.push({ c, atStart: true });
      if (c.end === k) out.push({ c, atStart: false });
    }
    return out;
  }

  /** Verbindungsstück innerhalb eines Bereichs */
  private isInner(c: Chain, inside: Set<string>) {
    return !!c.start && !!c.end && c.start !== c.end && inside.has(c.start) && inside.has(c.end) && shorter(c, CLUSTER_MAX);
  }

  /** Paket des Bereichs, falls c darin Verbindungsstück ist */
  private innerArea(c: Chain): number | undefined {
    const key = c.start && this.clusterOf.get(c.start);
    if (!key || !c.end || this.clusterOf.get(c.end) !== key) return undefined;
    const members = this.members.get(key) ?? [];
    if (members.length < 2 || !this.isInner(c, new Set(members))) return undefined;
    return chunkAt(this.centerOf(members));
  }

  /** Platzbedarf eines Knotens entlang des Zugs c (m): halbe Fahrbahn der Querstraßen plus Eckradius */
  private need(k: string, c: Chain, junctions: Record<string, JunctionSettings>): number {
    const st = junctions[k];
    if (st && st.kind !== 'cross') return (st.rbRadius ?? 15) + (st.radius ?? 6) + 2;
    const atK = c.start === k;
    const own = chainDir(c, atK);
    const r = st?.radius ?? defaultJunction().radius;
    const hw = carriageway(atK ? c.profiles[0] : c.profiles[c.profiles.length - 1]) / 2;
    let need = r;
    for (const a of this.armsAt(k)) {
      if (a.c === c) continue;
      const d = chainDir(a.c, a.atStart);
      const cos = d[0] * own[0] + d[1] * own[1];
      // Fortsetzung geradeaus braucht keinen Platz entlang c
      if (cos < -0.82) continue;
      // Ausrundung zwischen c und dem Arm: Tangentenlänge auf c, spitze Ecken länger (gedeckelt)
      const sin = Math.max(Math.sqrt(Math.max(0, 1 - cos * cos)), 0.5);
      const w = carriageway(a.atStart ? a.c.profiles[0] : a.c.profiles[a.c.profiles.length - 1]) / 2;
      need = Math.max(need, Math.min((w + r) / sin + Math.max(0, (hw + r) * cos) / sin, w + r + 15));
    }
    return need;
  }

  /** Länge des Zugs ab diesem Ende, die dem Knoten dort zusteht */
  private shareOf(c: Chain, atStart: boolean, junctions: Record<string, JunctionSettings>): number {
    if (!c.start || !c.end) return c.length;
    if (c.start === c.end || c.length >= SHARE_RANGE) return c.length / 2;
    const [k, o] = atStart ? [c.start, c.end] : [c.end, c.start];
    const ck = this.clusterOf.get(k);
    if (ck && ck === this.clusterOf.get(o)) return c.length / 2;
    const nk = this.need(k, c, junctions), no = this.need(o, c, junctions);
    if (nk + no + 1 <= c.length) return c.length / 2;
    return (c.length * nk) / (nk + no);
  }

  private centerOf(members: string[]): LngLat {
    if (members.length === 1) return this.nodePos.get(members[0])!;
    let x = 0, y = 0;
    for (const m of members) {
      const p = this.nodePos.get(m)!;
      x += p[0];
      y += p[1];
    }
    return [x / members.length, y / members.length];
  }

  /**
   * Kreuzungsbereiche neu bestimmen, wo sich etwas geändert hat: nahe Kreuzungsknoten gleicher
   * Bauform, verbunden über einen kurzen Zug (kürzer als der Platzbedarf beider Knoten), werden
   * zusammengefasst — die kürzesten Verbindungen zuerst, solange der Bereich klein bleibt. Ergebnis
   * hängt nur an den zusammenhängenden Knotengruppen, also ist der schrittweise Aufbau gleich dem
   * vollständigen. Gibt die Schlüssel der neu zu bauenden Kreuzungen zurück.
   */
  private updateClusters(touched: Set<string>, junctions: Record<string, JunctionSettings>): Set<string> {
    const build = new Set<string>();
    // beim Ziehen: Zusammensetzung bleibt, nur neu bauen
    if (this.hold && [...touched].every((k) => isBoundary(k) || !this.nodeOn.has(k) || this.clusterOf.has(k))) {
      for (const k of touched) {
        const key = this.clusterOf.get(k);
        if (key && this.members.has(key)) build.add(key);
      }
      return build;
    }
    const cand = new Map<string, boolean>();
    const isCand = (k: string) => {
      let v = cand.get(k);
      if (v === undefined) cand.set(k, (v = this.armsAt(k).length >= 3));
      return v;
    };
    const kindOf = (k: string) => junctions[k]?.kind ?? 'cross';
    // betroffene Knotengruppen vollständig (samt früherer Bereiche ihrer Knoten)
    const comp = new Set<string>();
    const stack = [...touched].filter((k) => !isBoundary(k));
    while (stack.length) {
      const k = stack.pop()!;
      if (comp.has(k)) continue;
      comp.add(k);
      const old = this.clusterOf.get(k);
      if (old) for (const m of this.members.get(old) ?? []) stack.push(m);
      const f = this.groupOf.get(k)?.f;
      if (f) for (const m of this.byF.get(f) ?? []) stack.push(m);
      if (!isCand(k)) continue;
      for (const { c } of this.armsAt(k)) {
        const o = c.start === k ? c.end : c.start;
        if (o && o !== k && shorter(c, CLUSTER_MAX) && isCand(o)) stack.push(o);
      }
    }
    const links: { c: Chain; a: string; b: string; fixed?: boolean }[] = [];
    for (const k of comp) {
      if (!isCand(k)) continue;
      for (const { c, atStart } of this.armsAt(k)) {
        const o = c.end;
        // Knoten verschiedener Ebenen (über Portal oder Rampe verbunden) nie zusammenfassen
        if (!atStart || !o || o === k || !comp.has(o) || !isCand(o) || !oneLevel(c)) continue;
        // feste Zugehörigkeit: nur gleiche Fläche, solange über ein kurzes Stück verbunden
        const [gk, go] = [this.groupOf.get(k), this.groupOf.get(o)];
        if (gk || go) {
          if (gk?.f && gk.f === go?.f && shorter(c, CLUSTER_MAX)) links.push({ c, a: k, b: o, fixed: true });
          continue;
        }
        if (kindOf(k) !== kindOf(o)) continue;
        if (shorter(c, CLUSTER_MAX) && c.length < Math.min(CLUSTER_MAX, this.need(k, c, junctions) + this.need(o, c, junctions) + 3)) links.push({ c, a: k, b: o });
      }
    }
    links.sort((x, y) => x.c.length - y.c.length || (x.c.id < y.c.id ? -1 : x.c.id > y.c.id ? 1 : 0));
    const root = new Map<string, string>();
    const group = new Map<string, string[]>();
    for (const k of comp) {
      root.set(k, k);
      group.set(k, [k]);
    }
    const find = (k: string): string => {
      let r = k;
      while (root.get(r) !== r) r = root.get(r)!;
      root.set(k, r);
      return r;
    };
    const metres = (p: LngLat, q: LngLat) => Math.hypot((p[0] - q[0]) * 111320 * Math.cos((p[1] * Math.PI) / 180), (p[1] - q[1]) * 111320);
    for (const l of links) {
      const [ra, rb] = [find(l.a), find(l.b)];
      if (ra === rb) continue;
      const all = [...group.get(ra)!, ...group.get(rb)!];
      if (!l.fixed && (all.length > 8 || all.some((p, i) => all.slice(i + 1).some((q) => metres(this.nodePos.get(p)!, this.nodePos.get(q)!) > CLUSTER_SPAN)))) continue;
      root.set(rb, ra);
      group.set(ra, all);
      group.delete(rb);
    }
    // alt und neu vergleichen
    const oldKey = new Map<string, string | undefined>();
    const oldMembers = new Map<string, string>();
    for (const k of comp) {
      const o = this.clusterOf.get(k);
      oldKey.set(k, o);
      if (o) oldMembers.set(o, (this.members.get(o) ?? [o]).join(','));
    }
    const fresh = new Set<string>();
    for (const [r, list] of group) {
      if (find(r) !== r) continue;
      const ms = list.filter((m) => this.nodeOn.has(m)).sort();
      for (const m of list) if (!this.nodeOn.has(m)) this.clusterOf.delete(m);
      if (!ms.length) continue;
      const key = clusterLead(ms, (id) => junctions[id]);
      fresh.add(key);
      const changed = oldMembers.get(key) !== ms.join(',') || ms.some((m) => oldKey.get(m) !== key || touched.has(m));
      for (const m of ms) this.clusterOf.set(m, key);
      this.members.set(key, ms);
      if (changed) build.add(key);
    }
    // weggefallene Bereiche
    for (const [k, o] of oldKey) {
      if (o && !fresh.has(o)) {
        this.goneClusters.add(o);
        this.junctionRes.delete(o);
        this.members.delete(o);
        this.staleJ.delete(o);
        this.hiddenJ.delete(o);
        this.countDirty.add(o);
        this.jCenter.delete(o);
        this.setItem(`j:${o}`, null);
      }
      if (!this.clusterOf.has(k)) this.junctionInfo.delete(k);
    }
    return build;
  }

  /** Bereiche, die über ein Verbindungsstück an Bereich `key` hängen (Kandidaten einer Anlage) */
  private anlageLinks(key: string, junctions: Record<string, JunctionSettings>): { other: string; c: Chain; fixed?: boolean }[] {
    const out: { other: string; c: Chain; fixed?: boolean }[] = [];
    const ms = this.members.get(key) ?? [key];
    // feste Zugehörigkeit: Teile derselben Kreuzung, verbunden über ein Stück bis 80 m
    const fixedK = this.groupOf.get(ms[0])?.k;
    const own = junctions[key]?.anlage;
    if (own === 'solo' && !fixedK) return out;
    const inside = new Set(ms);
    for (const m of ms) {
      if (this.armsAt(m).length < 3) continue;
      for (const { c } of this.armsAt(m)) {
        const o = c.start === m ? c.end : c.start;
        if (!o || o === m || inside.has(o) || isBoundary(o) || this.armsAt(o).length < 3) continue;
        const ok = this.clusterOf.get(o) ?? o;
        if (ok === key) continue;
        const otherK = this.groupOf.get(o)?.k;
        if (fixedK || otherK) {
          if (fixedK === otherK && oneLevel(c) && shorter(c, ANLAGE_JOIN)) out.push({ other: ok, c, fixed: true });
          continue;
        }
        const other = junctions[ok]?.anlage;
        if (other === 'solo' || (junctions[m]?.kind ?? 'cross') !== 'cross' || (junctions[o]?.kind ?? 'cross') !== 'cross' || !oneLevel(c)) continue;
        const [up, down] = [lanesAt(c, true, true), lanesAt(c, true, false)];
        if (!up && !down) continue;
        const join = own === 'join' || other === 'join';
        // von selbst nur mit Ampel auf dem Verbindungsstück (OSM)
        if (!join && !this.signalOn(c, junctions)) continue;
        const max = join ? ANLAGE_JOIN : up && down ? ANLAGE_TWOWAY : ANLAGE_ONEWAY;
        if (shorter(c, max)) out.push({ other: ok, c });
      }
    }
    return out;
  }

  /** Ziehen beginnt bzw. endet: Bereiche und Anlagen bis dahin festhalten */
  holdClusters(on: boolean) {
    this.hold = on;
  }

  /** Nachbarbereiche, mit denen sich ein Bereich zu einer Anlage zusammenfassen ließe */
  anlageNeighbors(node: string): string[] {
    const k = this.clusterOf.get(node) ?? node;
    const out = new Set<string>();
    for (const m of this.members.get(k) ?? [k]) {
      if (this.armsAt(m).length < 3) continue;
      for (const { c } of this.armsAt(m)) {
        const o = c.start === m ? c.end : c.start;
        if (!o || o === m || isBoundary(o) || this.armsAt(o).length < 3 || !oneLevel(c) || !shorter(c, ANLAGE_JOIN)) continue;
        const ok = this.clusterOf.get(o) ?? o;
        if (ok !== k) out.add(ok);
      }
    }
    return [...out].sort();
  }

  /** Ampel auf einem Verbindungsstück: Haltlinie (OSM) an einem Ende, das kein Stoppschild hat */
  private signalOn(c: Chain, junctions: Record<string, JunctionSettings>): boolean {
    for (const atStart of [true, false]) {
      const n = atStart ? c.start : c.end;
      const st = n ? junctions[n] : undefined;
      const arm = armIdOf(c, atStart);
      if (st?.stopAt?.[arm] !== undefined && lanesAt(c, atStart, true) && armRuleOf({ ...defaultJunction(), ...st }, arm, false) !== 'stop') return true;
    }
    return false;
  }

  /**
   * Kreuzungsanlagen neu bilden, wo sich Bereiche geändert haben: Bereiche, verbunden über kurze
   * Verbindungsstücke, mit mindestens einem Ampelbereich, regeln gemeinsam (ein Signalprogramm,
   * Haltlinien nur an den Zufahrten). Gibt die neu zu bauenden Bereiche zurück.
   */
  private updateAnlagen(seeds: Iterable<string>, junctions: Record<string, JunctionSettings>): Set<string> {
    const out = new Set<string>();
    if (this.hold) {
      for (const k of seeds) for (const p of this.anlageOf.get(k)?.parts ?? []) if (this.members.has(p)) out.add(p);
      return out;
    }
    const comp = new Set<string>();
    const stack = [...seeds, ...this.goneClusters];
    this.goneClusters.clear();
    while (stack.length) {
      const k = stack.pop()!;
      if (comp.has(k)) continue;
      comp.add(k);
      for (const p of this.anlageOf.get(k)?.parts ?? []) if (!comp.has(p)) stack.push(p);
      if (!this.members.has(k)) continue;
      for (const l of this.anlageLinks(k, junctions)) if (!comp.has(l.other)) stack.push(l.other);
    }
    const live = [...comp].filter((k) => this.members.has(k)).sort();
    const links: { a: string; b: string; c: Chain; fixed?: boolean }[] = [];
    for (const k of live) for (const l of this.anlageLinks(k, junctions)) if (k < l.other && comp.has(l.other)) links.push({ a: k, b: l.other, c: l.c, fixed: l.fixed });
    links.sort((x, y) => x.c.length - y.c.length || (x.c.id < y.c.id ? -1 : x.c.id > y.c.id ? 1 : 0));
    const root = new Map(live.map((k) => [k, k]));
    const group = new Map(live.map((k) => [k, [k]]));
    const find = (k: string): string => {
      let r = k;
      while (root.get(r) !== r) r = root.get(r)!;
      root.set(k, r);
      return r;
    };
    const metres = (p: LngLat, q: LngLat) => Math.hypot((p[0] - q[0]) * 111320 * Math.cos((p[1] * Math.PI) / 180), (p[1] - q[1]) * 111320);
    for (const l of links) {
      const [ra, rb] = [find(l.a), find(l.b)];
      if (ra === rb) continue;
      const all = [...group.get(ra)!, ...group.get(rb)!];
      if (!l.fixed) {
        if (all.length > ANLAGE_PARTS) continue;
        const pts = all.flatMap((k) => this.members.get(k)!).map((m) => this.nodePos.get(m)!);
        if (pts.some((p, i) => pts.slice(i + 1).some((q) => metres(p, q) > ANLAGE_SPAN))) continue;
      }
      root.set(rb, ra);
      group.set(ra, all);
      group.delete(rb);
    }
    const signalled = (k: string) => {
      const st = clusterSettings(this.members.get(k)!, k, (id) => junctions[id]);
      return !!st && st.kind === 'cross' && (controlOf(st) === 'signals' || Object.values(st.roles ?? {}).includes('signal'));
    };
    const fresh = new Map<string, AnlageRec>();
    for (const [r, parts] of group) {
      if (find(r) !== r || parts.length < 2 || !parts.some(signalled)) continue;
      parts.sort();
      const nodes = parts.flatMap((p) => this.members.get(p)!).sort();
      const sig = parts
        .map((p) => `${p}:` + this.members.get(p)!.map((m) => `${m}=${idOf(junctions[m])}/` + this.armsAt(m).map((a) => a.c.geomKey).join('~')).join(','))
        .join(';');
      const rec: AnlageRec = { key: parts.find(signalled)!, parts, nodes, sig };
      for (const p of parts) fresh.set(p, rec);
    }
    for (const k of comp) {
      const old = this.anlageOf.get(k), now = fresh.get(k);
      const same = !!old && !!now && old.sig === now.sig && old.key === now.key;
      if (!same && (old || now) && this.members.has(k)) out.add(k);
      if (now) this.anlageOf.set(k, same ? old! : now);
      else this.anlageOf.delete(k);
    }
    // gleiche Anlage: alle Teile teilen denselben Eintrag
    for (const k of comp) {
      const rec = this.anlageOf.get(k);
      if (rec) for (const p of rec.parts) this.anlageOf.set(p, rec);
    }
    return out;
  }

  /**
   * Regelung je Arm einer Anlage: Arme zwischen ihren Teilen sind frei (keine Haltlinie, kein
   * Schild), äußere Zufahrten halten. Ampel auf einem Ast dahinter: Zufahrt bekommt das Signal.
   */
  private anlageCtl(rec: AnlageRec, junctions: Record<string, JunctionSettings>): Map<string, ArmCtl> {
    if (rec.ctl) return rec.ctl;
    const ctl = new Map<string, ArmCtl>();
    const parts = new Set(rec.parts);
    const partOf = (n: string) => {
      const k = this.clusterOf.get(n) ?? n;
      return parts.has(k) ? k : undefined;
    };
    const stOf = new Map(rec.parts.map((p) => [p, { ...defaultJunction(), ...clusterSettings(this.members.get(p)!, p, (id) => junctions[id]) }]));
    type A = { c: Chain; atStart: boolean; part: string; armId: string; other?: string; inb: boolean; outb: boolean };
    const armsOf = new Map<string, A[]>();
    for (const p of rec.parts) {
      const ms = this.members.get(p)!;
      const inside = new Set(ms);
      const list: A[] = [];
      for (const m of ms)
        for (const { c, atStart } of this.armsAt(m)) {
          if (ms.length > 1 && this.isInner(c, inside)) continue;
          const o = atStart ? c.end : c.start;
          const other = o && o !== m ? partOf(o) : undefined;
          list.push({ c, atStart, part: p, armId: armIdOf(c, atStart), other: other !== p ? other : undefined, inb: lanesAt(c, atStart, true), outb: lanesAt(c, atStart, false) });
        }
      armsOf.set(p, list);
    }
    const far = (a: A) => armsOf.get(a.other!)?.find((b) => b.c === a.c && b.atStart !== a.atStart);
    const ruleAt = (a: A) => armRuleOf(stOf.get(a.part)!, a.armId, false);
    const stopOf = (a: A) => stOf.get(a.part)!.stopAt?.[a.armId];
    // Aufteilung ohne Konflikt (eine äußere Zufahrt), Ampeln auf allen Ästen: Haltlinien dort
    const diverge = new Set<string>();
    for (const p of rec.parts) {
      const list = armsOf.get(p)!;
      const ins = list.filter((a) => a.inb);
      const branches = list.filter((a) => a.other && a.outb).map(far);
      if (ins.length === 1 && !ins[0].other && branches.length && branches.every((b) => b && b.inb && !b.outb && stopOf(b) !== undefined)) diverge.add(p);
    }
    for (const p of rec.parts)
      for (const a of armsOf.get(p)!) {
        if (!a.inb) continue;
        const k = armKey({ segId: a.c.id, atStart: a.atStart });
        if (a.other && diverge.has(a.other)) {
          ctl.set(k, { mode: 'entry', ...(ruleAt(a) === 'signal' ? {} : { rule: 'signal' as const }), stop: stopOf(a) });
          continue;
        }
        if (a.other || diverge.has(p)) {
          ctl.set(k, { mode: 'free' });
          continue;
        }
        const own = ruleAt(a);
        let rule: 'signal' | undefined;
        // ausdrücklich ohne Regelung: bleibt so
        if (own !== 'signal' && own !== 'none') {
          const ahead = armsOf.get(p)!.filter((b) => b.other && b.outb).map(far);
          if (ahead.some((b) => b && ruleAt(b) === 'signal')) rule = 'signal';
        }
        const stop = stopOf(a);
        ctl.set(k, { mode: 'entry', ...(rule ? { rule } : {}), ...(stop !== undefined ? { stop } : {}) });
      }
    rec.ctl = ctl;
    return ctl;
  }

  item(key: string): RenderItem | undefined {
    return this.items.get(key);
  }

  allItems(): IterableIterator<RenderItem> {
    return this.items.values();
  }

  /** Einträge, die zu diesen Straßen bzw. Knoten gehören */
  itemsOf(roads: Set<string>, nodes: Set<string>): string[] {
    const out: string[] = [];
    for (const it of this.items.values()) if (it.roads.some((r) => roads.has(r)) || it.nodes.some((n) => nodes.has(n))) out.push(it.key);
    return out;
  }

  build(
    roads: Road[],
    junctions: Record<string, JunctionSettings> = {},
    withJunctions = true,
    opts: RenderOptions = { style: 'de', traffic: false },
    /** Zeit (ms) für Offenes außerhalb der Bearbeitung; Rest folgt beim nächsten Aufruf */
    budget = Infinity,
    /** seit dem letzten Aufruf geänderte Straßen und Knoten (spart den Vergleich der ganzen Liste) */
    hint?: BuildHint,
  ): Built {
    const t0 = performance.now();
    const optKey = `${opts.style}${opts.traffic ? '+t' : ''}`;
    this.building = true;
    this.changed = this.late;
    this.late = new Set();
    if (!this.ready || optKey !== this.optKey || withJunctions !== this.withJunctions) {
      this.reset();
      this.optKey = optKey;
      this.withJunctions = withJunctions;
      this.ready = true;
    }
    this.lastJunctions = junctions;
    this.lastOpts = opts;
    // gleiche Straßenliste = nichts bearbeitet: nur Offenes bauen
    if (roads !== this.lastRoads) {
      this.topology(roads, junctions, this.lastRoads ? hint : undefined);
      this.lastRoads = roads;
    }
    // nach dem Ziehen: grob gerechnete Fahrweg-Kreuzungen fein neu
    if (!this.hold && this.fahrwegCoarse.size) {
      for (const nodes of this.fahrwegCoarse.values()) for (const n of nodes) if (this.members.has(this.clusterOf.get(n) ?? n)) this.markJ(this.clusterOf.get(n) ?? n);
      this.fahrwegCoarse.clear();
    }
    // nach dem Ziehen: berührte Knoten einmal neu ordnen
    if (!this.hold && this.held.size) {
      const nodes = new Set([...this.held].filter((k) => this.nodeOn.has(k)));
      this.held.clear();
      const builtJ = this.updateClusters(nodes, junctions);
      for (const key of builtJ) this.markJ(key);
      for (const key of this.updateAnlagen(builtJ, junctions)) this.markJ(key);
    }
    this.stat.topoMs = performance.now() - t0;
    this.flush(t0 + budget);
    this.building = false;
    this.stat.lastMs = performance.now() - t0;
    return this.result();
  }

  /** Lage und Verkettung für geänderte Straßen nachführen, Betroffenes zum Bauen vormerken */
  private topology(roads: Road[], junctions: Record<string, JunctionSettings>, hint?: BuildHint) {
    const withJunctions = this.withJunctions;
    // 1. geänderte Straßen (neues Objekt = neuer Stand)
    const dirtyRoads = new Set<string>();
    let next: Map<string, Road> | null = null;
    let nextOf: (id: string) => Road | undefined;
    /** Reihenfolge der Straßen — bestimmt Anfang und Richtung der Züge wie beim vollständigen Aufbau */
    let orderOf: (r: Road) => number;
    if (hint) {
      for (const id of hint.roads) if (this.roads.get(id) !== hint.road(id)) dirtyRoads.add(id);
      nextOf = hint.road;
      // Stelle in der Liste nur für die neu zu verkettenden Straßen
      const at = new Map<Road, number>();
      orderOf = (r) => {
        let i = at.get(r);
        if (i === undefined) at.set(r, (i = Math.max(0, roads.indexOf(r))));
        return i;
      };
    } else {
      const all = (next = new Map<string, Road>());
      const order = new Map<string, number>();
      for (const r of roads) {
        all.set(r.id, r);
        order.set(r.id, order.size);
      }
      for (const [id, r] of all) if (this.roads.get(id) !== r) dirtyRoads.add(id);
      for (const id of this.roads.keys()) if (!all.has(id)) dirtyRoads.add(id);
      nextOf = (id) => all.get(id);
      orderOf = (r) => order.get(r.id) ?? 0;
    }

    // 2. Knotengrad nachführen; Knoten, die zur Kreuzung werden oder es nicht mehr sind
    const touchedNodes = new Set<string>();
    const ends = roadEnds;
    for (const id of dirtyRoads) {
      for (const k of ends(this.roads.get(id))) {
        const m = this.nodeRoads.get(k);
        if (m) {
          m.delete(id);
          if (!m.size) this.nodeRoads.delete(k);
        }
        touchedNodes.add(k);
      }
      const r = nextOf(id);
      ends(r).forEach((k, i) => {
        let m = this.nodeRoads.get(k);
        if (!m) this.nodeRoads.set(k, (m = new Map()));
        m.set(id, (m.get(id) ?? 0) + 1);
        touchedNodes.add(k);
        this.nodePos.set(k, i === 0 ? r!.points[0] : r!.points[r!.points.length - 1]);
      });
    }
    const degree = (k: string) => {
      let d = 0;
      for (const n of this.nodeRoads.get(k)?.values() ?? []) d += n;
      return d;
    };
    for (const k of touchedNodes) {
      const on = withJunctions && degree(k) >= 2;
      if (on !== this.nodeOn.has(k)) {
        if (on) this.nodeOn.add(k);
        else this.nodeOn.delete(k);
        // Anfang/Ende der Segmente aller Straßen am Knoten ändern sich
        for (const id of this.nodeRoads.get(k)?.keys() ?? []) dirtyRoads.add(id);
      }
      if (!this.nodeRoads.has(k)) this.nodePos.delete(k);
    }

    // 3. Segmente neu, betroffene Züge auflösen
    const affected = new Set<Chain>();
    const keysOf = (list: Segment[] | undefined) => (list ?? []).flatMap((s) => [s.start, s.end]).filter((k): k is string => !!k);
    const chainsAtKey = (k: string) => {
      for (const e of this.segAt.get(k) ?? []) {
        const c = this.chainOf.get(e.seg.id);
        if (c) affected.add(c);
      }
    };
    for (const id of dirtyRoads) {
      const old = this.segs.get(id);
      for (const s of old ?? []) {
        const c = this.chainOf.get(s.id);
        if (c) affected.add(c);
      }
      for (const k of keysOf(old)) chainsAtKey(k);
      for (const s of old ?? []) for (const k of [s.start, s.end]) if (k) this.removeEnd(k, s);
      const r = nextOf(id);
      const fresh = r ? segmentRoad(r, (k) => this.nodeOn.has(k)) : [];
      if (fresh.length) this.segs.set(id, fresh);
      else this.segs.delete(id);
      for (const s of fresh) {
        if (s.start) this.addEnd(s.start, { seg: s, atStart: true });
        if (s.end) this.addEnd(s.end, { seg: s, atStart: false });
      }
      for (const k of keysOf(fresh)) chainsAtKey(k);
    }
    if (next) this.roads = next;
    else
      for (const id of dirtyRoads) {
        const r = nextOf(id);
        if (r) this.roads.set(id, r);
        else this.roads.delete(id);
      }
    // Segmente, die neu zu Zügen verkettet werden
    const pending = new Map<string, Segment>();
    const chainEndKeys = new Set<string>();
    const dissolved: string[] = [];
    const dissolve = (c: Chain) => {
      for (const p of c.parts) {
        if (this.chainOf.get(p.seg.id) === c) this.chainOf.delete(p.seg.id);
        const cur = this.segs.get(p.seg.road.id)?.find((s) => s.id === p.seg.id);
        if (cur) pending.set(cur.id, cur);
      }
      this.chains.delete(c.id);
      if (c.start) chainEndKeys.add(c.start);
      if (c.end) chainEndKeys.add(c.end);
      this.dropChainItem(c.id);
      this.staleC.delete(c.id);
      dissolved.push(c.id);
    };
    for (const c of affected) dissolve(c);
    for (const id of dirtyRoads) for (const s of this.segs.get(id) ?? []) pending.set(s.id, s);

    // 4. Züge aus den offenen Segmenten bilden
    const linkCache = new Map<string, boolean>();
    const isLinked = (k: string) => {
      let v = linkCache.get(k);
      if (v === undefined) linkCache.set(k, (v = linkable(k, this.segAt.get(k))));
      return v;
    };
    const other = (seg: Segment, atStart: boolean): End | undefined => {
      const k = atStart ? seg.start : seg.end;
      if (!k || !isLinked(k)) return undefined;
      return this.segAt.get(k)!.find((e) => e.seg !== seg || e.atStart !== atStart);
    };
    const nextPart = (p: Part): Part | undefined => {
      const o = other(p.seg, p.rev);
      return o && { seg: o.seg, rev: !o.atStart };
    };
    const prevPart = (p: Part): Part | undefined => {
      const o = other(p.seg, !p.rev);
      return o && { seg: o.seg, rev: o.atStart };
    };
    const fresh: Chain[] = [];
    const used = new Set<string>();
    const rank = (seg: Segment) => orderOf(seg.road) * 1e4 + +seg.id.slice(seg.id.lastIndexOf('#') + 1);
    /** Zug ab Segment s: an den Anfang zurücklaufen (Ringe brechen am Ausgangssegment ab), dann vorwärts */
    const walk = (s: Segment) => {
      let first: Part = { seg: s, rev: false };
      const seen = new Set([s.id]);
      for (let p = prevPart(first); p && !seen.has(p.seg.id); p = prevPart(p)) {
        seen.add(p.seg.id);
        first = p;
      }
      const parts: Part[] = [];
      const mine = new Set<string>();
      for (let p: Part | undefined = first; p && !used.has(p.seg.id) && !mine.has(p.seg.id); p = nextPart(p)) {
        mine.add(p.seg.id);
        parts.push(p);
      }
      return parts;
    };
    const sorted = () => [...pending.values()].sort((a, b) => rank(a) - rank(b));
    for (let list = sorted(), i = 0; i < list.length; i++) {
      const s0 = list[i];
      if (used.has(s0.id)) continue;
      let parts = walk(s0);
      // reicht der Zug in einen unveränderten hinein, wird dieser mit aufgelöst
      let grew = false;
      for (const p of parts) {
        const old = this.chainOf.get(p.seg.id);
        if (old && !fresh.includes(old)) {
          dissolve(old);
          grew = true;
        }
      }
      if (grew) {
        list = sorted();
        i = -1;
        continue;
      }
      // Anfang und Richtung wie beim vollständigen Aufbau: ab dem ersten Segment in Straßenreihenfolge
      const s = parts.reduce((m, p) => (rank(p.seg) < rank(m) ? p.seg : m), parts[0].seg);
      if (s !== s0) parts = walk(s);
      for (const p of parts) used.add(p.seg.id);
      const head = parts[0], tail = parts[parts.length - 1];
      const start = head.rev ? head.seg.end : head.seg.start;
      const end = tail.rev ? tail.seg.start : tail.seg.end;
      const geomKey = parts.map((p) => `${p.seg.id}${p.rev ? 'r' : ''}@${idOf(p.seg.road)}`).join('+') + `|${start ?? ''}|${end ?? ''}`;
      const c = chainGeometry(parts, start, end, geomKey);
      this.chains.set(c.id, c);
      for (const p of parts) this.chainOf.set(p.seg.id, c);
      fresh.push(c);
    }

    // 5. Kreuzungen: an den Enden neuer und aufgelöster Züge, an geänderten Knoten und Einstellungen
    const nodesToBuild = new Set<string>([...touchedNodes, ...chainEndKeys]);
    for (const c of fresh) {
      if (c.start) nodesToBuild.add(c.start);
      if (c.end) nodesToBuild.add(c.end);
    }
    // Einstellungen je Knoten vergleichen (neues Objekt = geändert)
    for (const k of hint ? hint.nodes : Object.keys(junctions)) {
      if (!junctions[k]) {
        if (this.settingIds.delete(k)) nodesToBuild.add(k);
        continue;
      }
      const id = idOf(junctions[k]);
      if (id !== this.settingIds.get(k)) {
        nodesToBuild.add(k);
        this.settingIds.set(k, id);
      }
    }
    if (!hint && this.settingIds.size > Object.keys(junctions).length)
      for (const k of [...this.settingIds.keys()])
        if (!junctions[k]) {
          this.settingIds.delete(k);
          nodesToBuild.add(k);
        }
    // feste Zugehörigkeit vergleichen
    const groups = this.lastOpts.groups ?? {};
    for (const k of hint ? hint.nodes : new Set([...Object.keys(groups), ...this.groupOf.keys()])) if (this.setGroup(k, groups[k])) nodesToBuild.add(k);
    for (const c of fresh) this.markC(c.id);
    // aufgelöste Züge ohne Nachfolger: ihre Verziehungen entfallen
    for (const id of dissolved)
      if (!this.chains.has(id)) {
        for (const t of this.chainFeat.get(id)?.transitions ?? []) if (this.transitionInfo.get(t.key) === t) this.transitionInfo.delete(t.key);
        this.chainFeat.delete(id);
      }
    // Anteil kurzer Züge hängt am Bedarf beider Enden: Knoten am anderen Ende mitbauen
    for (const k of [...nodesToBuild]) {
      if (isBoundary(k)) continue;
      for (const { c } of this.armsAt(k)) {
        const o = c.start === k ? c.end : c.start;
        if (o && o !== k && shorter(c, SHARE_RANGE)) nodesToBuild.add(o);
      }
    }
    if (this.hold) for (const k of nodesToBuild) this.held.add(k);
    const builtJ = this.updateClusters(nodesToBuild, junctions);
    for (const key of builtJ) this.markJ(key);
    for (const key of this.updateAnlagen(builtJ, junctions)) this.markJ(key);

    // 6. Streifen-Zuordnungen an Verziehungen geändert: betroffene Züge neu
    {
      const a = this.links ?? {}, b = this.lastOpts.links ?? {};
      const bounds = new Set<string>();
      for (const k of Object.keys(b)) if (a[k] !== b[k]) bounds.add(k.slice(0, k.lastIndexOf('|')));
      for (const k of Object.keys(a)) if (!(k in b)) bounds.add(k.slice(0, k.lastIndexOf('|')));
      for (const k of bounds)
        for (const e of this.segAt.get(k) ?? []) {
          const c = this.chainOf.get(e.seg.id);
          if (c) this.markC(c.id);
        }
      if (bounds.size || !this.links) this.links = { ...b };
    }
    // Verziehungslänge an Durchgangsknoten hängt an den Einstellungen des Knotens
    for (const k of nodesToBuild)
      if (!isBoundary(k))
        for (const e of this.segAt.get(k) ?? []) {
          const c = this.chainOf.get(e.seg.id);
          if (c && c.start !== k && c.end !== k) this.markC(c.id);
        }

    // 7. Tempo-Schilder geänderter Straßen und ihrer Nachbarn
    const signRoads = new Set<string>(dirtyRoads);
    for (const k of touchedNodes) for (const id of this.nodeRoads.get(k)?.keys() ?? []) signRoads.add(id);
    for (const id of signRoads) this.markSigns(id);
    for (const id of dirtyRoads) this.updateFilters(id);
    // sehr viel geändert (Laden): nicht in einem Zug, sondern nach Abstand mit Budget
    if (this.urgent.size > URGENT_MAX) {
      this.urgent.clear();
      this.queue = null;
    }
  }

  // ---- Bauen nach Bedarf ---------------------------------------------------------

  /** Ausschnitt setzen (Umgebung der Ansicht); wirkt beim nächsten build */
  setView(v: RenderView) {
    const a = this.view;
    if (a === v || (a && v && a !== 'none' && v !== 'none' && a.rect.every((x, i) => x === v.rect[i]) && a.keep.every((x, i) => x === v.keep[i]))) return;
    this.view = v;
    this.queue = null;
  }

  /** nur die Umgebung der Ansicht wird gebaut */
  get streaming() {
    return this.view !== null;
  }

  /** offene Einträge im Ausschnitt (0 = Ansicht fertig) */
  get backlog(): number {
    if (!this.queue) this.queue = this.makeQueue();
    while (this.queue.length && !this.isOpen(this.queue[this.queue.length - 1])) this.queue.pop();
    return this.queue.length || this.staleG.size;
  }

  /** Dev-Zähler; reset = Zähler für Neuaufbauten zurücksetzen */
  renderStats(reset = false): RenderStats {
    const out = { items: this.items.size, ...this.stat, backlog: this.backlog };
    if (reset) Object.assign(this.stat, { built: 0, maxPerRender: 0, renders: 0 });
    return out;
  }

  private mark(e: string) {
    if (this.building && !this.draining) this.urgent.add(e);
    else if (this.queue && this.wanted(e)) this.queue.push(e);
  }
  private markJ(key: string) {
    this.staleJ.add(key);
    this.jCenter.delete(key);
    this.countDirty.add(key);
    this.hiddenJ.delete(key);
    this.mark(`j:${key}`);
  }
  private markC(id: string) {
    this.staleC.add(id);
    this.mark(`c:${id}`);
  }
  private markS(id: string) {
    this.staleS.add(id);
    this.mark(`s:${id}`);
  }
  /** Schilder einer Straße und ihrer Nachbarn an den Enden neu prüfen */
  private markSigns(id: string) {
    this.markS(id);
    for (const k of roadEnds(this.roads.get(id))) for (const o of this.nodeRoads.get(k)?.keys() ?? []) if (o !== id) this.markS(o);
  }

  private isOpen(e: string) {
    const k = e.slice(2);
    return e[0] === 'j' ? this.staleJ.has(k) : e[0] === 'c' ? this.staleC.has(k) : e[0] === 's' ? this.staleS.has(k) : this.hiddenJ.has(k);
  }

  private roadBoxes = new WeakMap<Road, Box>();
  private roadBox(r: Road): Box {
    let b = this.roadBoxes.get(r);
    if (!b) this.roadBoxes.set(r, (b = boxOf(r.points)));
    return b;
  }

  /** Lage eines Eintrags (null = unbekannt, gilt als gewünscht) */
  private boxOfEntry(e: string): Box | null {
    const k = e.slice(2);
    if (e[0] === 'c') return this.chains.get(k)?.box ?? null;
    if (e[0] === 's') {
      const r = this.roads.get(k);
      return r ? this.roadBox(r) : null;
    }
    const p = this.centerOfKey(k);
    return p && [p[0], p[1], p[0], p[1]];
  }

  /** Mitte eines Kreuzungsbereichs (zwischengespeichert bis zur nächsten Änderung) */
  private jCenter = new Map<string, LngLat>();
  private centerOfKey(k: string): LngLat | null {
    let p = this.jCenter.get(k);
    if (p) return p;
    const ms = this.members.get(k) ?? [k];
    if (!ms.every((m) => this.nodePos.has(m))) return null;
    this.jCenter.set(k, (p = this.centerOf(ms)));
    return p;
  }

  private wanted(e: string): boolean {
    const v = this.view;
    if (v === null) return true;
    if (v === 'none') return false;
    const b = this.boxOfEntry(e);
    return !b || overlaps(b, v.rect);
  }

  /** offene Einträge im Ausschnitt, der nächste zuletzt */
  private makeQueue(): string[] {
    const v = this.view;
    if (v === 'none') return [];
    const r = v?.rect, c = v?.center;
    const list: { d: number; e: string }[] = [];
    const point = (p: LngLat | null, pre: string, k: string) => {
      if (!r || !p) list.push({ d: 0, e: pre + k });
      else if (p[0] >= r[0] && p[0] <= r[2] && p[1] >= r[1] && p[1] <= r[3]) list.push({ d: dist2([p[0], p[1], p[0], p[1]], c!), e: pre + k });
    };
    const box = (b: Box | null, pre: string, k: string) => {
      if (!r || !b) list.push({ d: 0, e: pre + k });
      else if (overlaps(b, r)) list.push({ d: dist2(b, c!), e: pre + k });
    };
    for (const k of this.staleJ) point(this.centerOfKey(k), 'j:', k);
    for (const k of this.hiddenJ) point(this.centerOfKey(k), 'h:', k);
    for (const k of this.staleC) {
      const ch = this.chains.get(k);
      if (!ch) this.staleC.delete(k);
      else box(ch.box, 'c:', k);
    }
    for (const k of this.staleS) {
      const rd = this.roads.get(k);
      box(rd ? this.roadBox(rd) : null, 's:', k);
    }
    if (r) list.sort((a, b) => b.d - a.d);
    else list.reverse();
    return list.map((x) => x.e);
  }

  /** einen Eintrag bauen (samt Kreuzungen, die er braucht); gibt die Zahl gebauter Einträge */
  private process(e: string): number {
    const k = e.slice(2);
    switch (e[0]) {
      case 'j':
        return this.staleJ.has(k) ? this.buildJ(k) : 0;
      case 'h':
        return this.hiddenJ.has(k) ? this.showJ(k) : 0;
      case 'c': {
        if (!this.staleC.has(k)) return 0;
        const c = this.chains.get(k);
        if (!c) return (this.staleC.delete(k), 0);
        return this.needJunctions(c.start, c.end) + this.buildC(c);
      }
      default: {
        if (!this.staleS.has(k)) return 0;
        this.staleS.delete(k);
        const r = this.roads.get(k);
        const n = r?.nodes ? this.needJunctions(r.nodes.a, r.nodes.b) : 0;
        this.updateSigns(k);
        return n + 1;
      }
    }
  }

  /** Kreuzungen an diesen Knoten bauen, falls offen (Rückschnitt der Züge) */
  private needJunctions(...nodes: (string | undefined)[]): number {
    let n = 0;
    for (const k of nodes) {
      if (!k || isBoundary(k)) continue;
      const key = this.clusterOf.get(k) ?? k;
      if (this.staleJ.has(key)) n += this.buildJ(key);
    }
    return n;
  }

  /** außerhalb des Ausschnitts: veraltete Darstellung entfernen, Eintrag bleibt offen */
  private hideStale(e: string) {
    const k = e.slice(2);
    if (!this.items.has(e)) return;
    this.setItem(e, null);
    if (e[0] === 's') this.speedKey.delete(k);
  }

  /** Folgen der Bearbeitung sofort, dann Offenes nach Abstand bis zur Frist */
  private flush(deadline: number) {
    let n = 0;
    const order = (e: string) => (e[0] === 'j' ? 0 : e[0] === 'c' ? 1 : 2);
    while (this.urgent.size) {
      const list = [...this.urgent].sort((a, b) => order(a) - order(b));
      this.urgent.clear();
      for (const e of list) {
        if (!this.isOpen(e)) continue;
        if (this.wanted(e)) n += this.process(e);
        else this.hideStale(e);
      }
    }
    if (performance.now() < deadline) {
      this.draining = true;
      if (!this.queue) this.queue = this.makeQueue();
      while (this.queue.length && performance.now() < deadline) n += this.process(this.queue.pop()!);
      this.draining = false;
    }
    // Restflächen erst bei fertigem Ausschnitt
    if (!this.queue?.length) this.updateGaps(deadline);
    this.dropSignsOnRoad();
    this.evict();
    this.stat.built += n;
    this.stat.maxPerRender = Math.max(this.stat.maxPerRender, n);
    if (n) this.stat.renders++;
  }

  /** zu viele Einträge: weit entfernte außerhalb des Haltebereichs verwerfen */
  private evict() {
    const v = this.view;
    if (v === null || this.items.size <= this.maxItems) return;
    const far: { d: number; key: string }[] = [];
    for (const it of this.items.values()) {
      if (!it.box || (v !== 'none' && overlaps(it.box, v.keep))) continue;
      far.push({ d: v === 'none' ? 0 : dist2(it.box, v.center), key: it.key });
    }
    far.sort((a, b) => b.d - a.d);
    const target = Math.floor(this.maxItems * 0.8);
    for (const { key } of far) {
      if (this.items.size <= target) break;
      const k = key.slice(2);
      this.setItem(key, null);
      if (key[0] === 'c') this.staleC.add(k);
      else if (key[0] === 'j') this.hiddenJ.add(k);
      else if (key[0] === 'g') continue;
      else {
        this.staleS.add(k);
        this.speedKey.delete(k);
      }
    }
    this.queue = null;
  }

  /** Kreuzung (Bereich) bauen: Flächen, Daten für den Editor, Rückschnitt der Arme */
  private buildJ(key: string): number {
    this.staleJ.delete(key);
    this.hiddenJ.delete(key);
    const junctions = this.lastJunctions, opts = this.lastOpts;
    const members = this.members.get(key) ?? [key];
    const inside = new Set(members);
    const armsOf: { c: Chain; atStart: boolean; node: string }[] = [];
    for (const m of members) for (const a of this.armsAt(m)) armsOf.push({ ...a, node: m });
    if (!armsOf.length) {
      this.junctionRes.delete(key);
      for (const m of members) this.junctionInfo.delete(m);
      this.setItem(`j:${key}`, null);
      return 0;
    }
    const st = { ...defaultJunction(), ...clusterSettings(members, key, (id) => junctions[id]) };
    const rec = this.anlageOf.get(key);
    const ctl = rec ? this.anlageCtl(rec, junctions) : undefined;
    const inputs = armsOf.map(({ c, atStart, node }) => {
      const internal = members.length > 1 && this.isInner(c, inside);
      const arm = toArm(c, atStart, this.shareOf(c, atStart, junctions), members.length > 1 ? node : undefined, internal);
      const k = ctl?.get(armKey({ segId: c.id, atStart }));
      if (k) {
        arm.ctl = k;
        arm.sig += `|${k.mode}${k.rule ?? ''}${k.stop ?? ''}`;
      }
      return arm;
    });
    const center = this.centerOf(members);
    // Fahrweg-Kreuzung: Darstellung aus den Fahrwegen der ganzen Kreuzung (Anlage bzw. Bereich)
    const kNodes = rec ? rec.nodes : members, kKey = rec?.key ?? key;
    const fs = kNodes.map((m) => junctions[m]?.fahrweg).find((x) => x?.on);
    const fw = fs ? this.fahrwegFor(kKey, kNodes, fs) : null;
    this.setFahrwegHidden(kKey, fw?.inner ?? new Set());
    const sig = `${members.map((m) => `${m}=${idOf(junctions[m])}`).join(',')}|${opts.style}|${fw?.sig ?? ''}|` + inputs.map((a) => a.sig).sort().join('#');
    const hit = this.junctionRes.get(key);
    const jkey = `j:${key}`;
    const shown = this.items.has(jkey);
    let res: JunctionResult;
    if (hit && hit.sig === sig) {
      res = hit.res;
      if (!shown) this.placeJ(key, res, members, center);
    } else {
      res = buildJunction(key, center, inputs, st, opts.style);
      // Kreuzung auf einer Brücke bzw. im Tunnel: alle Arme auf derselben Ebene
      const armLv = new Map(armsOf.map(({ c, atStart }) => [armKey({ segId: c.id, atStart }), (atStart ? c.parts[0] : c.parts[c.parts.length - 1]).seg.level]));
      const lvs = new Set(armLv.values());
      const lv = lvs.size === 1 ? [...lvs][0] : 0;
      // gemischte Ebenen: Elemente einer Zufahrt auf deren Ebene
      for (const list of [res.surfaces, res.markings, res.decor])
        for (const f of list) {
          const own = lv || (armLv.get(f.properties!.arm) ?? 0);
          delete f.properties!.arm;
          if (own) f.properties!.lv = own;
        }
      // Haltlinien und Pfeile: Ebene ihres Arms an ihrer Stelle (z. B. Brücke kurz vor dem Knoten)
      if (armsOf.some(({ c }) => c.parts.some((x) => x.seg.level))) {
        for (const f of res.markings) {
          if (f.properties!.kind !== 'stopline' && f.properties!.kind !== 'arrow') continue;
          const ring = f.geometry.coordinates[0];
          const m: LngLat = [ring.reduce((a, q) => a + q[0], 0) / ring.length, ring.reduce((a, q) => a + q[1], 0) / ring.length];
          let best: { c: Chain; d: number; s: number } | null = null;
          for (const { c, atStart } of armsOf) {
            const p = c.proj.fwd(m);
            let acc = 0;
            for (let k = 1; k < c.center.length; k++, acc += Math.hypot(c.center[k - 1][0] - c.center[k - 2][0], c.center[k - 1][1] - c.center[k - 2][1])) {
              const [a, b] = [c.center[k - 1], c.center[k]];
              const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1e-9;
              const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (l * l)));
              const d = Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
              const s = acc + t * l;
              // nur der Anfang des Arms am Knoten zählt
              if ((atStart ? s : c.length - s) < 80 && (!best || d < best.d)) best = { c, d, s };
            }
          }
          if (!best) continue;
          let k = 0;
          while (k < best.c.parts.length - 1 && best.c.bounds[k + 1] < best.s) k++;
          const at = best.c.parts[k].seg.level;
          if (at) f.properties!.lv = at;
          else delete f.properties!.lv;
        }
      }
      if (fw) res = this.fahrwegView(res, fw, key === kKey, new Set(members));
      this.junctionRes.set(key, { sig, res });
      if (shown) this.setItem(jkey, { feats: res, chunk: chunkAt(center), roads: [], nodes: members, box: [center[0], center[1], center[0], center[1]] });
      else this.placeJ(key, res, members, center);
    }
    if (fw) res.info.fahrweg = { key: kKey, nodes: kNodes, paths: fw.build.paths, moves: fw.build.moves, stops: fw.build.stops, islands: fw.build.islands };
    else delete res.info.fahrweg;
    if (rec) res.info.anlage = { key: rec.key, parts: rec.parts, nodes: rec.nodes };
    else delete res.info.anlage;
    for (const m of members) this.junctionInfo.set(m, res.info);
    for (const t of res.trims) {
      const c = this.chains.get(t.segId);
      if (!c) continue;
      const old = this.trimOf.get(c.id) ?? NO_TRIMS;
      const cur = old.slice() as Trims;
      cur[t.atStart ? 0 : 1] = t.trim;
      cur[t.atStart ? 2 : 3] = t.keepOut;
      cur[t.atStart ? 4 : 5] = t.median;
      this.trimOf.set(c.id, cur);
      if (cur.some((x, i) => x !== old[i]) || !this.items.has(`c:${c.id}`)) this.markC(c.id);
    }
    return 1;
  }

  /**
   * Fahrweg-Kreuzung berechnen (zwischengespeichert): Spurnetz der Straßen an ihren Knoten ohne
   * Bereiche, Fahrwege, Fläche und Markierungen; Rückschnitt der Arme bis zu den Enden der
   * Fahrwege; Züge zwischen zwei Knoten der Kreuzung zeichnen nichts.
   */
  private fahrwegFor(kKey: string, kNodes: string[], fs: FahrwegSettings) {
    const junctions = this.lastJunctions;
    const chains = new Set<Chain>();
    for (const m of kNodes) for (const a of this.armsAt(m)) chains.add(a.c);
    // beim Ziehen gröber (schnell), danach fein
    const cell = this.hold ? 0.5 : 0.2;
    if (this.hold) this.fahrwegCoarse.set(kKey, kNodes);
    const sig = `${cell}|` + kNodes.map((m) => `${m}=${idOf(junctions[m])}`).join(',') + '|' + [...chains].map((c) => c.geomKey).sort().join('#');
    const hit = this.fahrwegRes.get(kKey);
    if (hit && hit.sig === sig) return hit;
    const inK = new Set(kNodes);
    const roads = new Map<string, Road>();
    for (const c of chains) for (const p of c.parts) roads.set(p.seg.road.id, p.seg.road);
    // Netz und Fahrwege hängen nicht an den Fahrweg-Einstellungen: nach Inhalt zwischenspeichern
    const baseSig =
      kNodes.map((m) => `${m}=${JSON.stringify({ ...junctions[m], fahrweg: undefined })}`).join(',') +
      '|' +
      [...roads.values()].map((r) => JSON.stringify(r)).sort().join('#') +
      '|' +
      [...chains].map((c) => `${c.start}>${c.end}`).sort().join(',');
    let base = this.fahrwegBase.get(kKey);
    if (!base || base.sig !== baseSig) {
      const sn = buildNetwork({ roads: [...roads.values()], junctions } as Project, new Map());
      const inside = new Set([...sn.nodes.values()].filter((x) => inK.has(x.key)).map((x) => x.id));
      // Durchgangsknoten zwischen Knoten der Kreuzung gehören dazu
      for (const x of sn.nodes.values()) {
        if (x.kind !== 'pass' || inside.has(x.id)) continue;
        const adj = sn.edges.filter((e) => e.from === x.id || e.to === x.id).map((e) => (e.from === x.id ? e.to : e.from));
        if (adj.length && adj.every((id) => inside.has(id))) inside.add(x.id);
      }
      const strips = new Map<string, Strip>();
      for (const r of roads.values()) for (const p of [r.profile, ...(r.sections ?? []).map((x) => x.profile)]) for (const st of p) strips.set(st.id, st);
      base = { sig: baseSig, sn, inside, strips, roads, durch: fahrwegeKreuzung(sn, inside, (id) => strips.get(id)) };
      this.fahrwegBase.set(kKey, base);
    }
    const { sn, inside, strips } = base;
    const build = buildFahrwegKreuzung(sn, inside, (id) => strips.get(id), fs, junctions, kKey, (id) => roads.get(id)?.name ?? '', cell, base.durch);
    const inner = new Set<string>();
    const trims = new Map<string, [number | undefined, number | undefined]>();
    const ends = build.paths.flatMap((p) => [p.pts[0], p.pts[p.pts.length - 1]]);
    for (const c of chains) {
      const inS = !!c.start && inK.has(c.start), inE = !!c.end && inK.has(c.end);
      if (inS && inE) {
        inner.add(c.id);
        continue;
      }
      const t: [number | undefined, number | undefined] = [undefined, undefined];
      for (const q of ends) {
        const h = nearestOn(c.center, c.proj.fwd(q));
        if (h.d > 10) continue;
        if (inS) t[0] = Math.max(t[0] ?? 0, h.s - 0.5);
        if (inE) t[1] = Math.max(t[1] ?? 0, c.length - h.s - 0.5);
      }
      // Platz der Kreuzung am anderen Ende bleibt (deren Pfeile und Haltlinien liegen dort)
      const other = inS ? c.end : c.start;
      const room = other && !isBoundary(other) && this.armsAt(other).length >= 3 ? this.need(other, c, junctions) + 1 : 0.5;
      const cap = Math.max(0, c.length - room);
      if (t[0] !== undefined) t[0] = Math.min(t[0], cap);
      if (t[1] !== undefined) t[1] = Math.min(t[1], cap);
      if (t[0] !== undefined || t[1] !== undefined) trims.set(c.id, t);
    }
    const out = { sig, build, trims, inner };
    this.fahrwegRes.set(kKey, out);
    return out;
  }

  /** Züge innerhalb einer Fahrweg-Kreuzung ausblenden bzw. wieder zeichnen */
  private setFahrwegHidden(kKey: string, ids: Set<string>) {
    for (const [id, k] of [...this.fahrwegHidden])
      if (k === kKey && !ids.has(id)) {
        this.fahrwegHidden.delete(id);
        this.markC(id);
      }
    for (const id of ids)
      if (this.fahrwegHidden.get(id) !== kKey) {
        this.fahrwegHidden.set(id, kKey);
        this.markC(id);
      }
  }

  /** Bereich einer Fahrweg-Kreuzung: Flächen nur am führenden Bereich, Rückschnitt bis zu den Fahrwegen */
  private fahrwegView(res: JunctionResult, fw: { build: FahrwegBuild; trims: Map<string, [number | undefined, number | undefined]> }, lead: boolean, members: Set<string>): JunctionResult {
    const trims = res.trims.map((t) => {
      const c = this.chains.get(t.segId);
      const own = fw.trims.get(t.segId)?.[t.atStart ? 0 : 1];
      const at = c && (t.atStart ? c.start : c.end);
      if (own === undefined || !at || !members.has(at)) return t;
      const v = Math.max(0, Math.min(own, (c?.length ?? own) - 0.5));
      return { ...t, trim: v, keepOut: v, median: v };
    });
    return { info: res.info, surfaces: lead ? fw.build.surfaces : [], markings: lead ? fw.build.markings : [], decor: lead ? fw.build.decor : [], trims };
  }

  /** gerechnete Kreuzung anzeigen, wenn im Ausschnitt, sonst vormerken */
  private placeJ(key: string, res: JunctionResult, members: string[], center: LngLat) {
    const v = this.view;
    if (v === null || (v !== 'none' && center[0] >= v.rect[0] && center[0] <= v.rect[2] && center[1] >= v.rect[1] && center[1] <= v.rect[3]))
      this.setItem(`j:${key}`, { feats: res, chunk: chunkAt(center), roads: [], nodes: members, box: [center[0], center[1], center[0], center[1]] });
    else this.hiddenJ.add(key);
  }

  private showJ(key: string): number {
    this.hiddenJ.delete(key);
    const res = this.junctionRes.get(key)?.res;
    if (!res) return 0;
    const members = this.members.get(key) ?? [key];
    const center = this.centerOf(members);
    this.setItem(`j:${key}`, { feats: res, chunk: chunkAt(center), roads: [], nodes: members, box: [center[0], center[1], center[0], center[1]] });
    return 1;
  }

  /** Flächen eines Zugs (Rückschnitt aus den Kreuzungen an seinen Enden) */
  private buildC(c: Chain): number {
    this.staleC.delete(c.id);
    if (this.chains.get(c.id) !== c) return 0;
    const junctions = this.lastJunctions, opts = this.lastOpts;
    // innerhalb einer Fahrweg-Kreuzung: nichts zeichnen
    if (this.fahrwegHidden.has(c.id)) {
      this.chainFeat.delete(c.id);
      this.setItem(`c:${c.id}`, null);
      return 1;
    }
    const trims = this.trimOf.get(c.id) ?? NO_TRIMS;
    const linkSig = c.parts.length > 1 ? this.linkSig(c, opts.links) : '';
    const overrides = c.parts.length > 1 ? c.parts.map((p) => idOf(junctions[(p.rev ? p.seg.start : p.seg.end) ?? ''])).join(',') : '';
    const endLevels: [number | undefined, number | undefined] = [this.nodeLevel(c.start), this.nodeLevel(c.end)];
    // Verbindungsstück: im Paket des Bereichs, unter dessen Fläche
    const area = this.innerArea(c);
    const key = `${c.geomKey}|${trims.join(',')}|${linkSig}|${overrides}|${endLevels.join(',')}|${area ?? ''}`;
    const old = this.chainFeat.get(c.id);
    if (old && old.key === key && this.items.has(`c:${c.id}`)) return 0;
    const { feats, transitions } = chainFeatures(c, trims, junctions, opts, endLevels);
    if (area !== undefined) {
      feats.markings = [];
      for (const f of feats.surfaces) f.properties!.rank = (f.properties!.rank ?? 0) - INNER_RANK;
    }
    for (const t of old?.transitions ?? []) if (this.transitionInfo.get(t.key) === t) this.transitionInfo.delete(t.key);
    for (const t of transitions) this.transitionInfo.set(t.key, t);
    this.chainFeat.set(c.id, { key, transitions });
    const roadsOf = [...new Set(c.parts.map((p) => p.seg.road.id))];
    this.setItem(`c:${c.id}`, { feats, chunk: area ?? chunkAt(c.parts[0].seg.raw[0]), roads: roadsOf, nodes: [c.start, c.end].filter((k): k is string => !!k && !isBoundary(k)), box: c.box });
    this.markSigns(c.parts[0].seg.road.id);
    this.markSigns(c.parts[c.parts.length - 1].seg.road.id);
    return 1;
  }

  /** Kreuzungsdaten eines Knotens (baut die Kreuzung, falls offen) */
  private ensureJ(k: string) {
    const key = this.clusterOf.get(k) ?? k;
    if (this.staleJ.has(key)) this.buildJ(key);
  }

  /** alle offenen Kreuzungen rechnen (Simulation, Export) — angezeigt wird nur der Ausschnitt */
  private completeJ() {
    for (const key of [...this.staleJ]) if (this.staleJ.has(key)) this.buildJ(key);
  }

  /** Verziehung an einer Grenze (baut den Zug, falls offen) */
  private ensureT(k: string) {
    if (this.transitionInfo.has(k)) return;
    for (const e of this.segAt.get(k) ?? []) {
      const c = this.chainOf.get(e.seg.id);
      if (c && this.staleC.has(c.id)) this.needJunctions(c.start, c.end) + this.buildC(c);
    }
  }

  private completeC() {
    for (const id of [...this.staleC]) {
      const c = this.chains.get(id);
      if (c && this.staleC.has(id)) this.needJunctions(c.start, c.end) + this.buildC(c);
      else this.staleC.delete(id);
    }
  }

  /** Zahl der Kreuzungsbereiche mit mindestens drei Armen (ohne offene Kreuzungen zu bauen) */
  junctionCount(): number {
    if (!this.staleJ.size) {
      let n = 0;
      for (const [k, j] of this.junctionInfo) if (k === j.key && j.arms.length >= 3) n++;
      return n;
    }
    // Armzahl aus der Verkettung, nur für seit dem letzten Zählen geänderte Bereiche
    if (this.countAll) {
      this.counted.clear();
      for (const key of this.members.keys()) this.countDirty.add(key);
      this.countAll = false;
    }
    for (const key of this.countDirty) {
      const ms = this.members.get(key);
      let arms = 0;
      if (ms) {
        const inside = new Set(ms);
        for (const m of ms) for (const a of this.armsAt(m)) if (!(ms.length > 1 && this.isInner(a.c, inside))) arms++;
      }
      if (arms >= 3) this.counted.add(key);
      else this.counted.delete(key);
    }
    this.countDirty.clear();
    return this.counted.size;
  }

  /** Ebene einer Kreuzung: alle Arme auf derselben, sonst Gelände; undefined = kein Knoten */
  private nodeLevel(k: string | undefined): number | undefined {
    if (!k || isBoundary(k) || !this.nodeOn.has(k)) return undefined;
    const lvs = new Set<number>();
    for (const m of this.members.get(this.clusterOf.get(k) ?? k) ?? [k])
      for (const { c, atStart } of this.armsAt(m)) lvs.add((atStart ? c.parts[0] : c.parts[c.parts.length - 1]).seg.level);
    return lvs.size === 1 ? [...lvs][0] : 0;
  }

  /** Streifen-Zuordnungen an den Grenzen eines Zugs */
  private linkSig(c: Chain, links: Record<string, string> | undefined): string {
    if (!links) return '';
    let out = '';
    c.parts.forEach((p, k) => {
      if (k === c.parts.length - 1) return;
      const key = (p.rev ? p.seg.start : p.seg.end) ?? '';
      for (const prof of [c.profiles[k], c.profiles[k + 1]])
        for (const s of prof) {
          const v = links[`${key}|${s.id}`];
          if (v !== undefined) out += `${key}|${s.id}=${v};`;
        }
    });
    return out;
  }

  private addEnd(k: string, e: End) {
    const list = this.segAt.get(k);
    if (list) list.push(e);
    else this.segAt.set(k, [e]);
  }

  private removeEnd(k: string, seg: Segment) {
    const list = this.segAt.get(k);
    if (!list) return;
    const rest = list.filter((e) => e.seg !== seg);
    if (rest.length) this.segAt.set(k, rest);
    else this.segAt.delete(k);
  }

  private dropChainItem(id: string) {
    this.trimOf.delete(id);
    this.setItem(`c:${id}`, null);
  }

  /** Eintrag setzen (null = entfernen) und das Raster befahrener Flächen nachführen */
  private setItem(key: string, item: Omit<RenderItem, 'key'> | null) {
    const old = this.items.get(key);
    if (!old && !item) return;
    (this.building ? this.changed : this.late).add(key);
    if (key[0] === 'j' || key[0] === 'c') this.trackGaps(key, item);
    const oldDriven = this.drivenOf.get(key);
    if (oldDriven) {
      for (const c of oldDriven.cells) {
        const s = this.drivenCells.get(c);
        s?.delete(key);
        if (s && !s.size) this.drivenCells.delete(c);
        this.cellsTouched.add(c);
      }
      this.drivenOf.delete(key);
    }
    // Schildgruppen abmelden
    const oldSigns = this.signsOf.get(key);
    if (oldSigns) {
      for (const g of oldSigns.groups) this.signCells.get(g.cell)?.delete(key);
      this.signsOf.delete(key);
      this.recheck.delete(key);
    }
    if (!item) {
      this.items.delete(key);
      return;
    }
    const feats = withIds({ surfaces: item.feats.surfaces, markings: item.feats.markings, decor: item.feats.decor });
    this.items.set(key, { key, chunk: item.chunk, feats, roads: item.roads, nodes: item.nodes, box: item.box });
    // Schilder (Features mit sid) gruppieren und anmelden — sie werden zum Schluss geprüft
    const bySid = new Map<string, Feature<Polygon>[]>();
    for (const f of feats.decor) {
      const sid = f.properties?.sid as string | undefined;
      if (!sid) continue;
      const list = bySid.get(sid);
      if (list) list.push(f);
      else bySid.set(sid, [f]);
    }
    if (bySid.size) {
      const groups = [...bySid.values()].map((g) => {
        const center = groupCenter(g);
        return { feats: g, center, cell: cellKey(center[0], center[1]) };
      });
      this.signsOf.set(key, { decor: feats.decor, groups });
      for (const g of groups) {
        let set = this.signCells.get(g.cell);
        if (!set) this.signCells.set(g.cell, (set = new Set()));
        set.add(key);
      }
      this.recheck.add(key);
    }
    if (key.startsWith('s:')) return;
    const driven: Feature[] = [];
    const cells = new Set<string>();
    for (const f of feats.surfaces) {
      if (!DRIVEN.has(f.properties?.kind ?? f.properties?.type)) continue;
      driven.push(f);
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of (f.geometry as Polygon).coordinates[0]) (x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y));
      for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) for (let j = Math.floor(y0 / CELL); j <= Math.floor(y1 / CELL); j++) cells.add(`${i},${j}`);
    }
    if (!driven.length) return;
    const list = [...cells];
    this.drivenOf.set(key, { cells: list, feats: driven });
    for (const c of list) {
      let s = this.drivenCells.get(c);
      if (!s) this.drivenCells.set(c, (s = new Set()));
      s.add(key);
      this.cellsTouched.add(c);
    }
  }

  /** Tempo-Schilder einer Straße neu bestimmen, wenn sich Straße, Nachbarn oder Rückschnitt geändert haben */
  private updateSigns(roadId: string) {
    const road = this.roads.get(roadId);
    if (!road?.speed) {
      this.speedKey.delete(roadId);
      this.setItem(`s:${roadId}`, null);
      return;
    }
    const sameBeyond = (k: string | undefined) => {
      if (!k) return false;
      const others = [...(this.nodeRoads.get(k)?.keys() ?? [])].filter((o) => o !== roadId).map((o) => this.roads.get(o)!);
      return others.length > 0 && others.every((o) => o.speed === road.speed);
    };
    const beyond = { a: sameBeyond(road.nodes?.a), b: sameBeyond(road.nodes?.b) };
    // Rückschnitt des Zugs am Straßenende (Kreuzungsbereich) — Schilder stehen dahinter
    const trimAt = { a: 0, b: 0 };
    for (const s of this.segs.get(roadId) ?? []) {
      const c = this.chainOf.get(s.id);
      if (!c || !road.nodes) continue;
      const t = this.trimOf.get(c.id) ?? NO_TRIMS;
      const first = c.parts[0].seg.road.id === roadId, last = c.parts[c.parts.length - 1].seg.road.id === roadId;
      for (const end of ['a', 'b'] as const) {
        if (c.start === road.nodes[end] && first) trimAt[end] = t[0];
        if (c.end === road.nodes[end] && last) trimAt[end] = t[1];
      }
    }
    // freies Ende: Schild hinter dem Bogen
    const n = road.points.length;
    for (const end of ['a', 'b'] as const)
      if (!trimAt[end] && !(road.nodes && this.nodeOn.has(road.nodes[end])) && !structureOf(road, end === 'a' ? 0 : n - 2))
        trimAt[end] = capLength(profileAt(road, end === 'a' ? 0 : n - 1), road.caps?.[end]);
    const key = `${idOf(road)}|${beyond.a}${beyond.b}|${trimAt.a}|${trimAt.b}`;
    if (this.speedKey.get(roadId) === key) return;
    this.speedKey.set(roadId, key);
    const groups = speedSigns(road, beyond, trimAt);
    this.setItem(`s:${roadId}`, groups.length ? { feats: { surfaces: [], markings: [], decor: groups.flat() }, chunk: chunkAt(road.points[0]), roads: [roadId], nodes: [], box: this.roadBox(road) } : null);
  }

  /** Poller der Durchfahrtsperren einer Straße */
  private updateFilters(roadId: string) {
    const road = this.roads.get(roadId);
    const key = `f:${roadId}`;
    if (!road?.filters?.length && !road?.islands?.length) return this.setItem(key, null);
    this.setItem(key, { feats: { surfaces: [], markings: [], decor: [...filterFeatures(road), ...islandFeatures(road)] }, chunk: chunkAt(road.points[0]), roads: [roadId], nodes: [] });
  }

  /**
   * Schlussprüfung: Schilder (Tempo, Vorfahrt, Ampel), die auf einer befahrenen Fläche stünden
   * (z. B. an dicht folgenden Kreuzungen, deren Flächen sich gegenseitig nicht kennen), entfallen
   * ganz — lieber kein Schild als eines auf der Fahrbahn. Geprüft werden neue Schilder und solche,
   * unter denen sich etwas geändert hat.
   */
  private dropSignsOnRoad() {
    for (const c of this.cellsTouched) for (const key of this.signCells.get(c) ?? []) this.recheck.add(key);
    this.cellsTouched.clear();
    for (const key of this.recheck) {
      const it = this.items.get(key), sg = this.signsOf.get(key);
      if (!it || !sg) continue;
      const drop = new Set<Feature<Polygon>>();
      const islands = it.feats.surfaces.filter((f) => f.properties?.kind === 'island');
      for (const g of sg.groups) {
        const lv = g.feats[0]?.properties?.lv ?? 0;
        // auf einer eigenen Insel steht das Schild nicht auf der Fahrbahn
        const onIsland = islands.some((f) => (f.properties?.lv ?? 0) === lv && inside(g.center, (f.geometry as Polygon).coordinates[0]));
        const onRoad = [...(this.drivenCells.get(g.cell) ?? [])].some((k) => (k !== key || !onIsland) && this.drivenOf.get(k)!.feats.some((f) => (f.properties?.lv ?? 0) === lv && inside(g.center, (f.geometry as Polygon).coordinates[0])));
        if (onRoad) for (const f of g.feats) drop.add(f);
      }
      const decor = drop.size ? sg.decor.filter((f) => !drop.has(f)) : sg.decor;
      const cur = it.feats.decor;
      if (cur.length === decor.length && cur.every((f, i) => f === decor[i])) continue;
      it.feats = { ...it.feats, decor };
      this.changed.add(key);
    }
    this.recheck.clear();
  }

  /** Umriss nachführen, Restflächen vormerken */
  private trackGaps(key: string, item: Omit<RenderItem, 'key'> | null) {
    const old = this.itemBox.get(key);
    if (old) {
      this.markGaps(old);
      for (const c of gridCells(old)) this.itemCells.get(c)?.delete(key);
      this.itemBox.delete(key);
    }
    if (key[0] === 'j') {
      const k = key.slice(2);
      this.staleGap(k);
      if (item) this.registerGap(k);
    }
    if (!item) return;
    let b: Box | null = null;
    for (const f of item.feats.surfaces) {
      if (f.properties?.pass) continue;
      for (const [x, y] of (f.geometry as Polygon).coordinates[0]) b = b ? [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)] : [x, y, x, y];
    }
    if (!b) return;
    this.itemBox.set(key, b);
    for (const c of gridCells(b)) (this.itemCells.get(c) ?? this.itemCells.set(c, new Set()).get(c)!).add(key);
    this.markGaps(b);
  }

  private markGaps(b: Box) {
    for (const c of gridCells(b)) for (const k of this.gapCells.get(c) ?? []) if (overlaps(this.gapBox.get(k)!, b)) this.staleGap(k);
  }

  /** veraltete Restfläche sofort entfernen */
  private staleGap(k: string) {
    if (this.staleG.has(k)) return;
    this.staleG.add(k);
    this.setItem(`g:${k}`, null);
  }

  /** Suchrechteck anmelden */
  private registerGap(k: string) {
    const p = this.centerOfKey(k);
    const old = this.gapBox.get(k);
    if (old) for (const c of gridCells(old)) this.gapCells.get(c)?.delete(k);
    this.gapBox.delete(k);
    if (!p) return;
    const dx = GAP_REACH / (111320 * Math.cos((p[1] * Math.PI) / 180)), dy = GAP_REACH / 111320;
    const b: Box = [p[0] - dx, p[1] - dy, p[0] + dx, p[1] + dy];
    this.gapBox.set(k, b);
    for (const c of gridCells(b)) (this.gapCells.get(c) ?? this.gapCells.set(c, new Set()).get(c)!).add(k);
  }

  /** Restflächen neu bestimmen */
  private updateGaps(deadline: number) {
    for (const k of this.staleG) {
      if (performance.now() >= deadline) return;
      this.staleG.delete(k);
      const gk = `g:${k}`;
      const box = this.gapBox.get(k);
      const p = this.centerOfKey(k);
      if (!this.items.has(`j:${k}`) || !box || !p) {
        if (!this.items.has(`j:${k}`)) {
          for (const c of gridCells(box ?? [0, 0, 0, 0])) this.gapCells.get(c)?.delete(k);
          this.gapBox.delete(k);
        }
        this.setItem(gk, null);
        continue;
      }
      const proj = localProjection(p);
      const ringsIn = (b: Box) => {
        const rings: Vec[][] = [];
        const seen = new Set<string>();
        for (const c of gridCells(b))
          for (const key of this.itemCells.get(c) ?? []) {
            if (seen.has(key)) continue;
            seen.add(key);
            if (!overlaps(this.itemBox.get(key)!, b)) continue;
            for (const f of this.items.get(key)?.feats.surfaces ?? []) if (!f.properties?.pass) rings.push((f.geometry as Polygon).coordinates[0].map((q) => proj.fwd(q as LngLat)));
          }
        return rings;
      };
      // Lücke gehört dem nächsten Bereich
      const mine = (b: [number, number, number, number], at: Vec, hit: (b: [number, number, number, number]) => boolean) => {
        const gb = [...proj.inv([b[0], b[1]]), ...proj.inv([b[2], b[3]])] as Box;
        let owner = '', best = Infinity;
        for (const c of gridCells(gb))
          for (const o of this.gapCells.get(c) ?? []) {
            const q = this.centerOfKey(o);
            const ob = this.gapBox.get(o)!;
            if (!q || !overlaps(ob, gb)) continue;
            const [lo, hi] = [proj.fwd([ob[0], ob[1]]), proj.fwd([ob[2], ob[3]])];
            if (!hit([lo[0], lo[1], hi[0], hi[1]])) continue;
            const v = proj.fwd(q);
            const d = Math.hypot(v[0] - at[0], v[1] - at[1]);
            if (d < best - 1e-6 || (Math.abs(d - best) < 1e-6 && o < owner)) (best = d), (owner = o);
          }
        return owner === k;
      };
      const R = GAP_REACH;
      let found = findGaps(ringsIn(box), [-R, -R, R, R], mine);
      // angeschnitten: zu dieser Seite weitersuchen
      const lb: Vec = [-R, -R], ub: Vec = [R, R], F = GAP_FAR;
      for (let it = 0; it < 3 && found.cut; it++) {
        const c = found.cut, old = [...lb, ...ub].join();
        if (c & 1) lb[0] = -F;
        if (c & 4) lb[1] = -F;
        if (c & 2) ub[0] = F;
        if (c & 8) ub[1] = F;
        if ([...lb, ...ub].join() === old) break;
        found = findGaps(ringsIn([...proj.inv(lb), ...proj.inv(ub)] as Box), [lb[0], lb[1], ub[0], ub[1]], mine);
      }
      const surfaces: Feature<Polygon>[] = [];
      for (const g of found.gaps) {
        const poly = (r: Vec[], color: string, rank: number) =>
          surfaces.push({ type: 'Feature', properties: { color, rank, kind: g.kind, gap: true }, geometry: { type: 'Polygon', coordinates: [[...r, r[0]].map(proj.inv)] } });
        poly(g.curb, g.curbColor, GAP_RANK);
        for (const r of g.fill) poly(r, g.color, GAP_RANK + 1);
      }
      this.setItem(gk, surfaces.length ? { feats: { surfaces, markings: [], decor: [] }, chunk: chunkAt(p), roads: [], nodes: this.members.get(k) ?? [k], box } : null);
    }
  }

  private result(): Built {
    const items = this.items;
    const collect = (kind: FeatureKind): FeatureCollection => {
      const list: Feature[] = [];
      for (const it of items.values()) for (const f of it.feats[kind]) list.push(f);
      return { type: 'FeatureCollection', features: list };
    };
    const lazy: Partial<Record<FeatureKind, FeatureCollection>> = {};
    return {
      get surfaces() {
        return (lazy.surfaces ??= collect('surfaces'));
      },
      get markings() {
        return (lazy.markings ??= collect('markings'));
      },
      get decor() {
        return (lazy.decor ??= collect('decor'));
      },
      junctions: new LazyMap(
        this.junctionInfo,
        (k) => this.ensureJ(k),
        () => this.completeJ(),
      ),
      transitions: new LazyMap(
        this.transitionInfo,
        (k) => this.ensureT(k),
        () => this.completeC(),
      ),
      changed: this.changed,
      renderer: this,
    };
  }
}

// ---- Netzgraph für Simulation und SUMO-Export -------------------------------

/**
 * Kreuzungen erkennen wie die Darstellung (Bereiche, Anlagen), ohne etwas zu zeichnen. Liefert je
 * Kreuzung aus mehreren Knoten ihre Flächen — zum Festhalten im Netz (`setKreuzungen`).
 */
export function detectKreuzungen(roads: Road[], junctions: Record<string, JunctionSettings>, links?: Record<string, string>): string[][][] {
  const r = new RoadRenderer();
  r.setView('none');
  r.build(roads, junctions, true, { style: 'de', traffic: false, ...(links ? { links } : {}) }, 0);
  return r.kreuzungGroups();
}

export interface GraphSegment {
  id: string;
  road: Road;
  /** Querschnitt in Zeichenrichtung */
  profile: Strip[];
  /** Knoten am Anfang/Ende: Knoten-ID, Abschnittsgrenze (ev:…) oder offenes Ende (end:…) */
  start: string;
  end: string;
  /** (geglättete) Mittellinie in Zeichenrichtung */
  center: LngLat[];
  /** Ebene (0 = Gelände, Brücke > 0, Tunnel < 0) */
  level: number;
  /** für Kfz gesperrt (Durchfahrtsperre) */
  noCar?: boolean;
}

/** Straßennetz als Folge von Segmenten zwischen Knoten — Grundlage für Simulation und Export. */
export function networkGraph(roads: Road[]): { segments: GraphSegment[]; junctions: Set<string> } {
  const nodes = findNodes(roads);
  const segments = roads.flatMap((road) =>
    segmentRoad(road, (k) => nodes.has(k)).map((s) => {
      const proj = localProjection(s.raw[0]);
      let local = dedupe(s.raw.map(proj.fwd));
      if (road.smooth) local = smoothPolyline(local);
      return {
        id: s.id,
        road,
        profile: s.profile,
        start: s.start ?? `end:${s.id}:a`,
        end: s.end ?? `end:${s.id}:b`,
        center: local.map(proj.inv),
        level: s.level,
        ...(s.noCar ? { noCar: true } : {}),
      };
    }),
  );
  return { segments, junctions: new Set(nodes.keys()) };
}
