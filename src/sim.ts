/**
 * Verkehrssimulation (mikroskopisch): Fahrzeuge folgen Spuren und Spurverbindungen,
 * Fahrverhalten nach dem Intelligent Driver Model (IDM), Spurwechsel nach MOBIL. Jede Fahrt hat
 * Quelle und Ziel und folgt dem schnellsten Weg (Reisezeit, laufend gemessen). Knoten regeln
 * Signalprogramme, Vorfahrt, Stopp und gegenseitigen Ausschluss in der Kreuzung. Die Nachfrage
 * folgt einer Tagesganglinie; Menge je Zufahrt aus Zählwerten, eigenem Wert, DTV oder geschätzt
 * nach Straßenart. Sackgassen (Weg endet auch in OSM) bringen nur wenig Anliegerverkehr.
 */
import type { Vec } from './geometry';
import type { EdgeDef, LaneClass, LaneDef, Network, NodeDef } from './network';
import { RouteGraph, pathTo } from './simroute';
import type { EndRole, RoadClass } from './model';
import { CLASS_FLOW, DEAD_END_FLOW, entryId, fillCounts, hourly, peakFromDtv, peakOf, type DemandSource, type EndWhy, type EntrySetting } from './simdemand';
import { buildProgram, connNode, heading, movements, phaseState, phasesOf, setGreens, turnOf, webster, type Program, type SignalPlan, type Turn } from './simsignal';

export type VehicleKind = 'car' | 'van' | 'truck' | 'bus' | 'bike' | 'tram';

/** Strecke, auf der ein Fahrzeug fährt: eine Spur oder eine Verbindung durch den Knoten */
interface Track {
  id: string;
  pts: Vec[];
  cum: number[];
  length: number;
  /** Spur: nach dieser Bogenlänge geht es in die Verbindung (je Verbindung verschieden) */
  lane?: LaneInfo;
  /** Verbindung durch einen Knoten */
  conn?: ConnInfo;
  vehicles: Vehicle[];
  /** Verbindungen, die auf diese Spur führen (> 1 = Einfädelpunkt) */
  feeders?: Track[];
  /** Konfliktpunkte mit kreuzenden Fahrwegen im selben Knoten (Bogenlänge hier / dort) */
  conflicts?: { other: Track; mine: number; theirs: number }[];
  /** Fahrwege von derselben Spur: bis zur Trennung (Bogenlänge) gemeinsam befahren */
  siblings?: { other: Track; split: number }[];
  /** zuletzt sortiert in Schritt */
  stamp: number;
  /** Fahrzeuge, die gerade von dieser Spur weggewechselt sind und noch hineinragen */
  ghosts?: Vehicle[];
}

interface LaneInfo {
  edge: EdgeDef;
  lane: LaneDef;
  outs: Exit[];
  conns?: Track[];
  /** Index der Kante */
  ei: number;
  /** Ausfahrten je Zielkante */
  byNext: Map<number, Exit[]>;
  /** Nachbarspuren gleicher Art (links = höherer Index) */
  left?: Track;
  right?: Track;
  bus: boolean;
}

interface ConnInfo {
  node: NodeDef;
  from: EdgeDef;
  /** Index der Zufahrtskante */
  fromEi: number;
  to: Track;
  entryS: number;
  turn: Turn;
  ringIn?: number;
  /** Signalprogramm des Knotens und Phasen mit Grün für diese Fahrbeziehung */
  prog?: Program;
  phases?: number[];
  /** Vorfahrt der Zufahrt (Vorfahrt per Schild, Allweg-Stopp) */
  role?: 'main' | 'yield' | 'stop';
  /** Zufahrt ohne Ampel am Ampelknoten */
  unsig?: boolean;
  /** Höchstgeschwindigkeit nach Kurvenradius (m/s) */
  vmax: number;
  /** Rang nach HBS (1 = Vorrang); Sicherheitszeit nach dem Räumen des Konfliktpunkts (s) */
  rank: number;
  margin: number;
  /** höherrangige Fahrwege: Kreuzungs- bzw. Einfädelpunkt (Bogenlänge hier und dort) */
  prio?: { other: Track; mine: number; theirs: number }[];
}

interface Exit {
  conn: Track;
  /** Bogenlänge auf der Spur, an der die Verbindung beginnt (Kreuzungsrand) */
  at: number;
  /** Bogenlänge der Haltlinie (vor der Querung, ≤ at) */
  stop: number;
  /** Index der Zielkante */
  to: number;
}

export interface Vehicle {
  id: number;
  kind: VehicleKind;
  len: number;
  track: Track;
  s: number;
  v: number;
  /** gewählte Ausfahrt der aktuellen Spur */
  exit: Exit | null;
  v0: number;
  a: number;
  T: number;
  s0: number;
  born: number;
  /** an Stopp-Regel bereits angehalten */
  stopped: boolean;
  /** wartet seit (s) an der Haltelinie */
  waitFrom: number | null;
  /** wartet seit (s) auf Platz hinter dem Knoten */
  roomFrom: number | null;
  /** zurückgelegter Weg der Front (älteste zuerst) — das Heck folgt genau dieser Spur */
  trail: Vec[];
  /** Ausfahrt, für die die Haltlinie mit Freigabe überfahren wurde */
  cleared: Exit | null;
  /** letzter Wartegrund an der Haltlinie */
  why: string | null;
  /** Fahrweg, vor dem an Stopp bzw. Vorfahrt achten angehalten bzw. verlangsamt wurde */
  look: Track | null;
  /** schon gewählte Ausfahrt der nächsten Spur (hinter einem Übergang mit vorgezogener Haltlinie) */
  nextExit: Exit | null;
  /** Weg als Kantenfolge, Lage darin */
  route: Int32Array | null;
  ri: number;
  /** Zielkante und Ankunftsstelle darauf (-1 = Spurende) */
  dest: number;
  destS: number;
  /** Platz in track.vehicles und sim.vehicles */
  i: number;
  k: number;
  /** seitlicher Versatz beim Spurwechsel (m, links positiv) */
  lat: number;
  /** Spur, von der gewechselt wurde, solange das Fahrzeug noch hineinragt */
  lcFrom: Track | null;
  /** Lage beim letzten Spurwechsel */
  lcS: number;
  /** vorige Strecke, Heck ragt evtl. hinein */
  prev: Track | null;
  /** nächste Prüfung auf Spurwechsel / Neuplanung */
  lcAt: number;
  replanAt: number;
  /** Wunschgeschwindigkeit relativ zur zulässigen */
  vf: number;
  /** Einfahrt in die aktuelle Kante */
  edgeT: number;
  /** freie Fahrzeit der Route bei der Abfahrt (für die Verlustzeit) */
  free: number;
  acc: number;
  color: number;
  /** Länge des mitgeschriebenen Wegs (m) */
  tl: number;
  /** Lage bei der letzten Aufzeichnung des Wegs */
  rt: Track | null;
  rs: number;
  /** Lage bei der letzten Anzeige, daraus Mitte und Richtung */
  pt: Track | null;
  ps: number;
  cx: number;
  cy: number;
  hx: number;
  hy: number;
}

export interface SimStats {
  time: number;
  /** Uhrzeit (s seit Mitternacht) */
  clock: number;
  vehicles: number;
  arrived: number;
  meanSpeed: number;
  meanTravel: number;
  /** mittlere Verlustzeit je Fahrt (s, letzte 15 min) */
  meanDelay: number;
  /** angekommene Fahrzeuge je Stunde (letzte 15 min hochgerechnet) */
  throughput: number;
  /** Fahrzeuge, die an Zufahrten auf Einlass warten */
  backlog: number;
  /** aktuelle Nachfrage aller Zufahrten (Kfz/h) */
  demand: number;
  /** längster Rückstau (m) */
  maxQueue: number;
}

/** Kennzahlen je Kante: Verkehrslage (0 = Stillstand … 1 = frei), Rückstau (m), Fahrzeuge */
export interface EdgeMetrics {
  level: Float32Array;
  queue: Float32Array;
  count: Uint16Array;
}

/** Messlauf: Summen seit startMeasure() */
export interface MeasureRaw {
  /** gemessene Dauer (s) */
  seconds: number;
  /** Fz-s, Fz-m Kfz, Rad-m je Kante */
  vt: Float64Array;
  vd: Float64Array;
  bd: Float64Array;
  /** Rückstau je Kante (m) */
  qMax: Float32Array;
  qMean: Float32Array;
  /** zulässige Geschwindigkeit je Kante (m/s) */
  speed: Float64Array;
  /** Fahrten, Reisezeit, Verlustzeit (s) */
  trips: number;
  travel: number;
  delay: number;
  delayN: number;
  /** begonnen, wartend, im Netz (Ende) */
  started: number;
  backlog: number;
  vehicles: number;
}

const isKfz = (k: VehicleKind) => k !== 'bike' && k !== 'tram';

export interface SimConfig {
  seed: number;
  /** Uhrzeit beim Start (s seit Mitternacht) */
  startClock: number;
  /** Tagesganglinie: 24 Anteile an der Spitzenstunde, null = konstant */
  profile: readonly number[] | null;
  /** Gesamtmengen-Faktor */
  demand: number;
  /** pauschal Kfz/h je Zufahrtsfahrstreifen zur Spitzenstunde; fehlt = nach Straßenart */
  flow?: number;
  /** je Zufahrts-ID (siehe entryId) */
  entries: Record<string, EntrySetting>;
  /** Gebiete mit Quell- und Zielverkehr; Mittelpunkt in lokalen Metern */
  areas: { id: string; name?: string; center: Vec; radius: number; trips: number }[];
  /** Signalprogramme je Knotenschlüssel */
  signals: Record<string, SignalPlan>;
  /** Wege planen (sonst Zufall an jeder Kreuzung) */
  routing: boolean;
  laneChange: boolean;
}

export const DEFAULT_CONFIG: SimConfig = {
  seed: 7,
  startClock: 8 * 3600,
  profile: null,
  demand: 1,
  entries: {},
  areas: [],
  signals: {},
  routing: true,
  laneChange: true,
};

/** Zufahrt am Netzrand */
export interface EntryInfo {
  id: string;
  key: string;
  pos: Vec;
  /** Fahrstreifen für Kfz hinein / hinaus */
  inLanes: number;
  outLanes: number;
  roadId: string;
  /** Nachfrage jetzt (Kfz/h), eingefahren, wartend */
  demand: number;
  entered: number;
  backlog: number;
  counted: boolean;
  /** Straßenart (clsEst = geschätzt), DTV und Zählstelle */
  cls: RoadClass;
  clsEst: boolean;
  dtv?: number;
  svz?: string;
  /** Zufahrt am Netzrand oder Sackgasse, mit Grund */
  role: EndRole;
  why: EndWhy;
  /** Herkunft der Menge */
  source: DemandSource;
}

const B = 2.5;
const LOOK = 80;
/** Gründe, die nicht mehr zum Anhalten zwingen, wenn es dafür zu spät ist */
const LATE = new Set(['room', 'merge']);
/** dasselbe hinter der Haltlinie (schon entschieden): auch Einfädeln */
const LATE_AFTER = new Set(['room', 'merge']);
/** größte Verzögerung für spät erkannte Hindernisse (m/s²) */
const B_LATE = 5;
/** Tempo (m/s) für Pflichtwechsel an der Haltlinie */
const LC_SLOW = 4;
/** je Meter vor der Haltlinie mehr Tempo für den Pflichtwechsel (m/s) */
const LC_RISE = 0.2;
/** nach so langem Warten (s) ohne Platz hinter dem Knoten: freie andere Ausfahrt */
const GIVE_UP = 15;
/** so lange (s) ohne Platz: auch eine Ausfahrt, von der das Ziel nicht erreichbar ist */
const GIVE_UP_DEST = 20;

function track(id: string, pts: Vec[]): Track {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { id, pts, cum, length: cum[cum.length - 1], vehicles: [], stamp: -1 };
}

/** Abschnitt der Polylinie, in dem Bogenlänge x liegt (binäre Suche) */
function segAt(cum: number[], x: number): number {
  let lo = 1, hi = cum.length - 1;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (cum[m] < x) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Punkt und Richtung bei Bogenlänge s */
export function pose(t: { pts: Vec[]; cum: number[]; length: number }, s: number): { p: Vec; h: Vec } {
  // entartete Strecke (ein Punkt): fester Ort, Richtung beliebig
  if (t.pts.length < 2) return { p: t.pts[0] ?? [0, 0], h: [1, 0] };
  const x = Math.max(0, Math.min(t.length, s));
  const i = segAt(t.cum, x);
  const a = t.pts[i - 1], b = t.pts[i];
  const l = t.cum[i] - t.cum[i - 1] || 1;
  const u = (x - t.cum[i - 1]) / l;
  return { p: [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u], h: [(b[0] - a[0]) / l, (b[1] - a[1]) / l] };
}

/** wie project, aber vor dem Anfang liegende Punkte ergeben negative Werte */
function projectExt(t: Track, q: Vec): number {
  const s = project(t, q);
  if (s > 0.01 || t.pts.length < 2) return s;
  const [a, b] = t.pts;
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return Math.min(0, ((q[0] - a[0]) * (b[0] - a[0]) + (q[1] - a[1]) * (b[1] - a[1])) / l);
}

/** Bogenlänge des Punkts auf einer Polylinie, der q am nächsten liegt */
function project(t: Track, q: Vec): number {
  let best = 0, bd = Infinity;
  for (let i = 1; i < t.pts.length; i++) {
    const a = t.pts[i - 1], b = t.pts[i];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy || 1;
    const u = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2));
    const d = Math.hypot(a[0] + dx * u - q[0], a[1] + dy * u - q[1]);
    if (d < bd) [bd, best] = [d, t.cum[i - 1] + u * Math.sqrt(l2)];
  }
  return best;
}

/** Lage s von Spur a auf die parallele Spur b übertragen */
function mapS(a: Track, b: Track, s: number): number {
  if (a.pts.length !== b.pts.length) return (s * b.length) / Math.max(a.length, 0.1);
  const i = segAt(a.cum, Math.max(0, Math.min(a.length, s)));
  const la = a.cum[i] - a.cum[i - 1] || 1;
  const u = (s - a.cum[i - 1]) / la;
  return b.cum[i - 1] + u * (b.cum[i] - b.cum[i - 1]);
}

const PARAMS: Record<VehicleKind, { len: number; a: number; T: number; s0: number; vmax: number }> = {
  car: { len: 4.5, a: 2.0, T: 1.0, s0: 2, vmax: 99 },
  van: { len: 5.5, a: 1.3, T: 1.3, s0: 2, vmax: 99 },
  truck: { len: 10, a: 0.9, T: 1.6, s0: 2.5, vmax: 22 },
  bus: { len: 12, a: 1.0, T: 1.5, s0: 2.5, vmax: 15 },
  bike: { len: 1.8, a: 1.0, T: 1.0, s0: 1, vmax: 5.5 },
  tram: { len: 30, a: 1.0, T: 2.0, s0: 3, vmax: 14 },
};

/** freier Platz am Spuranfang, damit ein Fahrzeug einfahren kann */
const entryNeed = (k: VehicleKind) => Math.max(10, PARAMS[k].len + 5.5);

/** IDM-Beschleunigung für Lücke und Geschwindigkeitsdifferenz */
function idm(v: Vehicle, gap: number, dv: number): number {
  const sStar = v.s0 + Math.max(0, v.v * v.T + (v.v * dv) / (2 * Math.sqrt(v.a * B)));
  const free = 1 - Math.pow(v.v / Math.max(v.v0, 0.1), 4);
  const inter = Number.isFinite(gap) ? Math.pow(sStar / Math.max(gap, 0.1), 2) : 0;
  return Math.max(-9, v.a * (free - inter));
}

/**
 * Zeitlücke: eigene Zeit bis zum Konfliktpunkt plus Sicherheitszeit (s) — für
 * Linksabbieger bei Grün und Vorfahrt nach Rang 2–4; ergibt Grenzzeitlücken wie im HBS.
 */
const MARGIN_SIGNAL_LEFT = 0;
const MARGIN_PRIORITY = [0, 1, 1.5, 2];
/** Kreisverkehr: Sicherheitszeit vor dem nächsten Fahrzeug auf dem Ring (s) */
const RING_MARGIN = 0.5;
/** Kreisverkehr: höchstens so viel Ring belegt (Anteil) */
const RING_FULL = 0.6;
/** Querbeschleunigung beim Abbiegen (m/s²) */
const LAT_ACC = 4;
/** Bevorrechtigte so nah am Konfliktpunkt (m): nicht davor einfahren */
const NEAR = 15;
/** Vorfahrt achten: so langsam an die Wartelinie (m/s) */
const YIELD_SPEED = 3;

/** Sättigungsverkehrsstärke je Fahrstreifen für automatische Signalpläne (Kfz/h) */
const SAT_FLOW = 1800;

/** Zuschlag je Abbiegen (s) — gerade Wege bevorzugt */
const TURN_COST: Record<Turn, number> = { straight: 0, right: 3, left: 6 };

interface Source {
  id: string;
  node: NodeDef;
  /** Kfz-Spuren hinaus ins Netz (ohne Busspuren) */
  lanes: Track[];
  /** Busspuren, Radspuren, Gleise mit eigener Taktung */
  extra: { lane: Track; cls: LaneClass; bus: boolean; acc: number; need: number }[];
  /** Fahrstreifen hinein (für Zielgewicht) */
  outLanes: number;
  acc: number;
  need: number;
  backlog: number;
  entered: number;
  counts: number[] | null;
  rate: number;
  cls: RoadClass;
  clsEst: boolean;
  dtv?: number;
  svz?: string;
  role: EndRole;
  why: EndWhy;
}

interface Sink {
  edge: number;
  weight: number;
  /** Ankunftsstelle (Gebiet) oder -1 = Ende */
  s: number;
  source?: string;
  /** Kfz-Ende: Knoten, Streifen, Kanten dort (für das Gewicht) */
  end?: { node: NodeDef; lanes: number; edges: number; oneway: boolean };
}

export class Simulation {
  time = 0;
  vehicles: Vehicle[] = [];
  cfg: SimConfig;
  private tracks: Track[] = [];
  private laneTracks: Track[] = [];
  private sources: Source[] = [];
  /** Gebiete: Kanten darin, aktueller Zähler */
  private areas: { id: string; edges: number[]; trips: number; acc: number; need: number; sinks: Sink[] }[] = [];
  private nextId = 1;
  private arrived = 0;
  private travel = 0;
  private rnd: () => number;
  private stepNo = 0;
  /** Fahrzeuge auf der Kreisfahrbahn je Knoten, mit Winkel (je Schritt neu) */
  private onRing = new Map<string, { v: Vehicle; a: number; len: number }[]>();
  private ringNodes: Map<string, NodeDef> | null = null;
  private connsByNode = new Map<string, Track[]>();
  /** Vorrang nach langer Wartezeit: Einfädeln (m:), Knoten (n:), Ampel-Fahrweg (g:), Platz (r:) */
  private holds = new Map<string, { by: string; until: number; since: number; rank: number }>();
  private programs = new Map<string, Program>();
  /** automatische Signalpläne: seit at bediente Fahrzeuge und Rückstau je Zufahrt */
  private autoSig = new Map<string, { at: number; served: Map<string, number>; queued: Map<string, number> }>();
  /** je Klasse: Kantengraph, Ziele */
  private graphs = new Map<LaneClass, RouteGraph>();
  private sinks = new Map<LaneClass, Sink[]>();
  private treeCache = new Map<string, { dist: Float64Array; prev: Int32Array; at: number }>();
  /** Kanten: freie und geschätzte Fahrzeit (s), Messungen */
  private freeTT: Float64Array;
  private cost: Float64Array;
  private ttSum: Float64Array;
  private ttN: Float64Array;
  private edgeLanes: Track[][];
  private edgeSpeed: Float64Array;
  metrics: EdgeMetrics;
  /** Verlauf: je simulierte Minute Uhrzeit, Fahrzeuge, ⌀ km/h, Durchsatz, Verlustzeit */
  series: { clock: number; vehicles: number; speed: number; throughput: number; delay: number }[] = [];
  private recent: { t: number; delay: number }[] = [];
  private recentHead = 0;
  private accBuf = new Float64Array(256);
  /** Zähler für Auswertung und Tests */
  counters = { laneChanges: 0, replans: 0, detours: 0, wrongLane: 0, atDest: 0, offDest: 0 };
  private lastMetrics = -1;
  private lastSeries = 0;
  /** laufender Messlauf */
  private rec: { t0: number; vt: Float64Array; vd: Float64Array; bd: Float64Array; qMax: Float32Array; qSum: Float64Array; qN: number; trips: number; travel: number; delay: number; delayN: number; started: number } | null = null;

  constructor(
    public net: Network,
    cfg: Partial<SimConfig> = {},
  ) {
    this.cfg = { ...DEFAULT_CONFIG, ...cfg };
    this.rnd = mulberry(this.cfg.seed);
    const E = net.edges.length;
    this.freeTT = new Float64Array(E);
    this.cost = new Float64Array(E);
    this.ttSum = new Float64Array(E);
    this.ttN = new Float64Array(E);
    this.edgeSpeed = new Float64Array(E);
    this.edgeLanes = Array.from({ length: E }, () => []);
    this.metrics = { level: new Float32Array(E).fill(1), queue: new Float32Array(E), count: new Uint16Array(E) };
    this.build();
  }

  /** pauschale Menge je Zufahrtsfahrstreifen (Kfz/h zur Spitzenstunde) — für ältere Aufrufer */
  get flow(): number | undefined {
    return this.cfg.flow;
  }
  set flow(v: number | undefined) {
    this.cfg.flow = v;
  }

  get clock() {
    return this.cfg.startClock + this.time;
  }

  /** Einstellungen ändern, ohne die Fahrzeuge zu verlieren */
  configure(cfg: Partial<SimConfig>) {
    const signals = cfg.signals && cfg.signals !== this.cfg.signals;
    const areas = cfg.areas && cfg.areas !== this.cfg.areas;
    const flow = 'flow' in cfg && cfg.flow !== this.cfg.flow;
    Object.assign(this.cfg, cfg);
    if (flow) for (const s of this.sinks.get('car') ?? []) if (s.end) s.weight = this.sinkWeight(s.edge, s.end);
    if (signals) (this.buildSignals(), (this.heads = null));
    if (areas) this.buildAreas();
    for (const s of this.sources) s.counts = this.countsOf(s.id);
  }

  // ---- Aufbau ----------------------------------------------------------------

  private build() {
    const laneTrack = new Map<string, Track>();
    this.net.edges.forEach((e, ei) => {
      this.edgeSpeed[ei] = e.speed;
      for (const l of e.lanes) {
        // Gehwege nicht; entartete Stücke ohne Länge (z. B. zwei Knoten übereinander) überspringen
        if (l.cls === 'ped' || l.shape.length < 2 || l.length < 0.2) continue;
        // Durchfahrtsperre: keine Kfz-Spuren
        if (e.noCar && l.cls === 'car') continue;
        const t = track(`${e.id}_${l.index}`, l.shape);
        t.lane = { edge: e, lane: l, outs: [], ei, byNext: new Map(), bus: l.type === 'bus' };
        laneTrack.set(t.id, t);
        this.tracks.push(t);
        this.laneTracks.push(t);
        this.edgeLanes[ei].push(t);
      }
      const len = e.lanes.find((l) => l.cls !== 'ped')?.length ?? 0;
      this.freeTT[ei] = Math.max(0.5, len / Math.max(e.speed, 1));
    });
    // Nachbarspuren gleicher Art: Spuren sind von rechts (0) nach links nummeriert
    for (const lanes of this.edgeLanes) {
      const byCls = new Map<LaneClass, Track[]>();
      for (const t of lanes) {
        const c = t.lane!.lane.cls;
        byCls.set(c, [...(byCls.get(c) ?? []), t]);
      }
      for (const list of byCls.values()) {
        list.sort((a, b) => a.lane!.lane.index - b.lane!.lane.index);
        for (let i = 0; i < list.length; i++) {
          if (i > 0 && list[i].lane!.lane.index - list[i - 1].lane!.lane.index === 1) list[i].lane!.right = list[i - 1];
          if (i < list.length - 1 && list[i + 1].lane!.lane.index - list[i].lane!.lane.index === 1) list[i].lane!.left = list[i + 1];
        }
      }
    }
    const nodeById = new Map([...this.net.nodes.values()].map((n) => [n.id, n]));
    const edgeById = new Map(this.net.edges.map((e) => [e.id, e]));
    for (const c of this.net.conns) {
      const from = laneTrack.get(`${c.from}_${c.fromLane}`), to = laneTrack.get(`${c.to}_${c.toLane}`);
      const eFrom = edgeById.get(c.from), eTo = edgeById.get(c.to);
      if (!from || !to || !eFrom || !eTo || !c.pts || c.pts.length < 2) continue;
      const at = c.explicit ? projectExt(from, c.pts[0]) : from.length;
      const entryS = c.explicit ? project(to, c.pts[c.pts.length - 1]) : 0;
      // Fahrweg beginnt am Kreuzungsrand — liegt der vor dem Spuranfang, auf der Spur davor
      const start = at < 0 && c.explicit ? c.pts[0] : pose(from, at).p;
      const pts = c.explicit ? [start, ...c.pts.slice(1, -1), pose(to, entryS).p] : [start, pose(to, entryS).p];
      const ct = track(`${c.from}>${c.to}:${c.fromLane}>${c.toLane}`, pts.length >= 2 ? pts : [pts[0], pts[0]]);
      const node = connNode(nodeById, eFrom, eTo);
      ct.conn = { node, from: eFrom, fromEi: from.lane!.ei, to, entryS, turn: turnOf(heading(from.pts, true), heading(to.pts, false)), vmax: Infinity, rank: 1, margin: 0, ...(c.role ? { role: c.role } : {}), ...(c.unsignalled ? { unsig: true } : {}) };
      if (ct.conn.turn !== 'straight' && !node.ring) ct.conn.vmax = Math.max(4, Math.min(12, Math.sqrt(LAT_ACC * minRadius(ct))));
      // Kreisverkehr: Winkel, an dem der Fahrweg auf die Kreisfahrbahn trifft
      if (node.ring && c.explicit && c.pts.length > 2) ct.conn.ringIn = Math.atan2(c.pts[1][1] - node.pos[1], c.pts[1][0] - node.pos[0]);
      // Haltlinie darf vor dem Spuranfang liegen (kurzer Arm hinter einem Übergang): dann negativ
      const stop = c.stop ? Math.min(at, projectExt(from, c.stop)) : at;
      const ex: Exit = { conn: ct, at, stop: at - stop < 15 ? stop : at, to: to.lane!.ei };
      from.lane!.outs.push(ex);
      const list = from.lane!.byNext.get(ex.to);
      if (list) list.push(ex);
      else from.lane!.byNext.set(ex.to, [ex]);
      (to.feeders ??= []).push(ct);
      (from.lane!.conns ??= []).push(ct);
      this.laneOfConn.set(ct, [from]);
      this.tracks.push(ct);
    }
    this.findConflicts();
    for (const t of this.tracks) {
      if (!t.conn) continue;
      const list = this.connsByNode.get(t.conn.node.id);
      if (list) list.push(t);
      else this.connsByNode.set(t.conn.node.id, [t]);
    }
    // Kantengraph je Klasse
    for (const t of this.laneTracks) {
      const cls = t.lane!.lane.cls;
      let g = this.graphs.get(cls);
      if (!g) this.graphs.set(cls, (g = new RouteGraph(this.net.edges.length)));
      for (const ex of t.lane!.outs) g.add(t.lane!.ei, ex.to, TURN_COST[ex.conn.conn!.turn]);
    }
    this.cost.set(this.freeTT);
    // Zufahrten und Ziele an offenen Enden
    const sinks = new Map<string, { edge: number; lanes: Map<LaneClass, number> }[]>();
    for (const t of this.laneTracks) {
      const e = t.lane!.edge, cls = t.lane!.lane.cls;
      const to = nodeById.get(e.to);
      if (to?.kind === 'end' && !t.lane!.outs.length) {
        const list = sinks.get(to.id) ?? sinks.set(to.id, []).get(to.id)!;
        let s = list.find((x) => x.edge === t.lane!.ei);
        if (!s) list.push((s = { edge: t.lane!.ei, lanes: new Map() }));
        s.lanes.set(cls, (s.lanes.get(cls) ?? 0) + 1);
      }
    }
    const sourceOf = new Map<string, Source>();
    for (const t of this.laneTracks) {
      const node = nodeById.get(t.lane!.edge.from);
      if (node?.kind !== 'end') continue;
      let src = sourceOf.get(node.id);
      if (!src) {
        const e = t.lane!.edge;
        src = {
          id: entryId(node.key), node, lanes: [], extra: [], outLanes: 0, acc: 0, need: this.expo(), backlog: 0, entered: 0, counts: null, rate: 0,
          cls: e.cls ?? 'residential', clsEst: !e.cls || !!e.clsEst, ...(e.dtv ? { dtv: e.dtv } : {}), ...(e.svz ? { svz: e.svz } : {}), role: node.end?.role ?? 'entry', why: node.end?.why ?? 'drawn',
        };
        src.counts = this.countsOf(src.id);
        sourceOf.set(node.id, src);
        this.sources.push(src);
      }
      const cls = t.lane!.lane.cls;
      if (cls === 'car' && !t.lane!.bus) src.lanes.push(t);
      else src.extra.push({ lane: t, cls, bus: t.lane!.bus, acc: 0, need: this.expo() * 0.2 });
    }
    for (const [nodeId, list] of sinks) {
      const node = nodeById.get(nodeId)!;
      const src = sourceOf.get(nodeId);
      const id = entryId(node.key);
      if (src) src.outLanes = list.reduce((s, x) => s + (x.lanes.get('car') ?? 0), 0);
      // Kfz-Ziele in Kfz/h wie die Schätzung der Zufahrt: Straßenart bzw. DTV, Sackgasse klein
      const carEdges = list.filter((x) => x.lanes.get('car')).length;
      for (const x of list)
        for (const [cls, n] of x.lanes) {
          const arr = this.sinks.get(cls) ?? this.sinks.set(cls, []).get(cls)!;
          const end = cls === 'car' ? { node, lanes: n, edges: carEdges, oneway: !src?.lanes.length } : undefined;
          arr.push({ edge: x.edge, weight: end ? this.sinkWeight(x.edge, end) : n, s: -1, source: id, ...(end ? { end } : {}) });
        }
    }
    this.buildSignals();
    this.buildAreas();
  }

  /** Zielgewicht eines Kfz-Endes (Kfz/h zur Spitzenstunde) */
  private sinkWeight(ei: number, end: NonNullable<Sink['end']>): number {
    const e = this.net.edges[ei];
    const cls = e.cls ?? 'residential';
    if (e.dtv) return peakFromDtv(e.dtv, end.oneway) / Math.max(1, end.edges);
    if (end.node.end?.role === 'dead') return DEAD_END_FLOW[cls] / Math.max(1, end.edges);
    return (this.cfg.flow ?? CLASS_FLOW[cls]) * end.lanes;
  }

  private countsOf(id: string): number[] | null {
    const c = this.cfg.entries[id]?.counts;
    return c && c.some((x) => x != null) ? fillCounts(c, this.cfg.profile ?? undefined) : null;
  }

  /** Signalprogramme: Phasen je Ampelknoten, Grün-Phasen je Fahrweg */
  private buildSignals() {
    this.programs.clear();
    this.autoSig.clear();
    const moves = movements(this.net);
    const rnd = mulberry(this.cfg.seed + 101);
    for (const n of this.net.nodes.values()) {
      if (n.control !== 'signals' || n.junctionKind !== 'cross' || n.kind !== 'junction') continue;
      const m = moves.get(n.id);
      if (!m?.length) continue;
      const plan = this.cfg.signals[n.key] ?? {};
      const prog = buildProgram(m, plan);
      // ohne Grünzeiten: automatisch aus der Nachfrage, zuerst nach Straßenart geschätzt
      if (!plan.greens?.length) {
        setGreens(prog, webster(prog.phases.map((ph) => Math.max(0, ...ph.moves.map((mv) => this.priorRatio(mv.edge))))));
        this.autoSig.set(n.id, { at: this.time, served: new Map(), queued: new Map() });
      }
      // ohne Vorgabe: zufälliger Versatz, damit nicht alle Knoten gleichzeitig schalten
      if (plan.offset === undefined) prog.offset = rnd() * prog.cycle;
      this.programs.set(n.id, prog);
    }
    for (const t of this.tracks) {
      if (!t.conn) continue;
      const prog = t.conn.unsig ? undefined : this.programs.get(t.conn.node.id);
      t.conn.prog = prog;
      t.conn.phases = prog ? phasesOf(prog, t.conn.from.id, t.conn.turn) : undefined;
    }
    this.buildRanks();
  }

  /**
   * Rangfolge nach HBS: Ampel — bedingt verträgliche Linksabbieger nach dem Gegenverkehr;
   * Vorfahrt per Schild — Hauptstrom geradeaus/rechts (1), links von der Hauptstraße und rechts
   * aus der Nebenstraße (2), Kreuzen (3), links aus der Nebenstraße (4). Sonst gleichrangig.
   */
  private buildRanks() {
    for (const t of this.tracks) {
      const c = t.conn;
      if (!c) continue;
      c.prio = undefined;
      if (c.node.ring || c.node.kind !== 'junction') (c.rank = 1), (c.margin = 0);
      else if (c.prog) (c.rank = c.turn === 'left' ? 2 : 1), (c.margin = MARGIN_SIGNAL_LEFT);
      else if (c.role && (c.node.control === 'priority' || c.node.control === 'signals')) {
        const main = c.role === 'main';
        c.rank = main ? (c.turn === 'left' ? 2 : 1) : c.turn === 'right' ? 2 : c.turn === 'straight' ? 3 : 4;
        c.margin = MARGIN_PRIORITY[c.rank - 1];
      } else (c.rank = 1), (c.margin = 0);
    }
    for (const list of this.connsByNode.values())
      for (const t of list) {
        const c = t.conn!;
        if (c.rank === 1) continue;
        const prio: { other: Track; mine: number; theirs: number }[] = [];
        // nicht gegenüber Fahrwegen derselben Zufahrt (Folgefahrt)
        for (const cf of t.conflicts ?? []) if (cf.other.conn!.rank < c.rank && cf.other.conn!.from !== c.from) prio.push({ other: cf.other, mine: cf.mine, theirs: cf.theirs });
        for (const f of c.to.feeders ?? []) if (f !== t && f.conn!.node === c.node && f.conn!.rank < c.rank && f.conn!.from !== c.from) prio.push({ other: f, mine: t.length, theirs: f.length });
        if (prio.length) c.prio = prio;
      }
  }

  /** Belastungsgrad einer Zufahrt vor der ersten Messung: Menge nach Straßenart / Sättigung */
  private priorRatio(edgeId: string): number {
    const e = this.net.edges.find((x) => x.id === edgeId);
    if (!e) return 0;
    const prof = this.cfg.profile ? hourly(this.cfg.profile, this.clock) : 1;
    return Math.min(0.9, ((this.cfg.flow ?? CLASS_FLOW[e.cls ?? 'residential']) * prof * this.cfg.demand) / SAT_FLOW);
  }

  /** Stehende Fahrzeuge vor der Haltlinie einer Zufahrt */
  private queuedOn(edgeId: string): number {
    const ei = this.net.edges.findIndex((x) => x.id === edgeId);
    let n = 0;
    for (const t of this.edgeLanes[ei] ?? []) for (const v of t.vehicles) if (v.v < 1) n++;
    return n;
  }

  /**
   * Automatische Pläne alle 5 min zum Umlaufbeginn neu nach Webster: Nachfrage je Zufahrt =
   * bediente Fahrzeuge plus Zuwachs des Rückstaus, je Fahrstreifen.
   */
  private retime() {
    for (const [id, a] of this.autoSig) {
      const prog = this.programs.get(id);
      if (!prog || this.time - a.at < 300) continue;
      const tc = (((this.time + prog.offset) % prog.cycle) + prog.cycle) % prog.cycle;
      if (tc > 0.15) continue;
      const span = (this.time - a.at) / 3600;
      const ratio = (edge: string) => {
        const lanes = this.net.edges.find((e) => e.id === edge)?.lanes.filter((l) => l.cls === 'car').length || 1;
        const q = a.queued.get(edge) ?? 0, now = this.queuedOn(edge);
        return ((a.served.get(edge) ?? 0) + Math.max(0, now - q)) / span / (SAT_FLOW * lanes);
      };
      setGreens(prog, webster(prog.phases.map((ph) => Math.max(0, ...ph.moves.map((mv) => ratio(mv.edge))))));
      // neuer Umlauf beginnt jetzt
      prog.offset = (((-this.time % prog.cycle) + prog.cycle) % prog.cycle);
      a.at = this.time;
      a.served.clear();
      for (const ph of prog.phases) for (const mv of ph.moves) a.queued.set(mv.edge, this.queuedOn(mv.edge));
    }
  }

  /** Gebiete: Kanten im Umkreis werden Quellen und Ziele */
  private buildAreas() {
    this.areas = [];
    for (const a of this.cfg.areas) {
      const edges: number[] = [];
      this.net.edges.forEach((e, ei) => {
        const lanes = this.edgeLanes[ei].filter((t) => t.lane!.lane.cls === 'car' && !t.lane!.bus && t.length > 30);
        if (!lanes.length) return;
        const mid = pose(lanes[0], lanes[0].length / 2).p;
        if (Math.hypot(mid[0] - a.center[0], mid[1] - a.center[1]) <= a.radius) edges.push(ei);
      });
      if (!edges.length) continue;
      const sinks = edges.map((ei) => ({ edge: ei, weight: 1, s: 0 }));
      this.areas.push({ id: a.id, edges, trips: a.trips, acc: 0, need: this.expo(), sinks });
    }
  }

  private expo() {
    return -Math.log(1 - this.rnd());
  }

  /** Programm eines Ampelknotens (für Anzeige und Editor) */
  program(nodeKey: string): Program | undefined {
    for (const n of this.net.nodes.values()) if (n.key === nodeKey) return this.programs.get(n.id);
    return undefined;
  }

  /** Signalbild für einen Fahrweg: 'green' | 'amber' | 'red', dazu geschützt (ohne Gegenverkehr) */
  private signalOf(conn: Track): { state: 'green' | 'amber' | 'red'; prot: boolean } | null {
    const c = conn.conn!;
    if (!c.prog || !c.phases) return null;
    let st: 0 | 1 | 2 = 0, prot = false;
    for (const i of c.phases) {
      const s = phaseState(c.prog, i, this.time);
      if (s > st || (s === 2 && c.prog.phases[i].protectedLeft)) {
        st = s;
        if (s === 2) prot = c.prog.phases[i].protectedLeft;
      }
    }
    return { state: st === 2 ? 'green' : st === 1 ? 'amber' : 'red', prot };
  }

  /** Signalbild für eine Zufahrt (irgendein Fahrweg von ihr) — ältere Schnittstelle */
  signalFor(nodeId: string, edgeId: string): 'green' | 'amber' | 'red' | null {
    for (const t of this.connsByNode.get(nodeId) ?? []) if (t.conn!.from.id === edgeId) return this.signalOf(t)?.state ?? null;
    return null;
  }

  /** Spuren mit Ampel und Lage ihres Signals (einmal berechnet) */
  private heads: { t: Track; pos: Vec; h: Vec }[] | null = null;

  /** Haltepunkte der Ampeln (für die Anzeige) */
  signalHeads(): { pos: Vec; h: Vec; state: 'green' | 'amber' | 'red' }[] {
    if (!this.heads) {
      this.heads = [];
      for (const t of this.laneTracks) {
        const outs = t.lane!.outs;
        if (!outs.length || !outs[0].conn.conn!.prog) continue;
        let at = Infinity;
        for (const o of outs) at = Math.min(at, o.stop);
        const { p: p0, h } = pose(t, Math.max(0, at));
        const p: Vec = at < 0 ? [p0[0] + h[0] * at, p0[1] + h[1] * at] : p0;
        this.heads.push({ t, pos: p, h });
      }
    }
    return this.heads.map(({ t, pos, h }) => {
      // Spur mit mehreren Richtungen: das freizügigste Signal
      let state: 'green' | 'amber' | 'red' = 'red';
      for (const o of t.lane!.outs) {
        const s = this.signalOf(o.conn)?.state;
        if (s === 'green' || (s === 'amber' && state === 'red')) state = s;
      }
      return { pos, h, state };
    });
  }

  // ---- Wege ------------------------------------------------------------------

  /** Baum kürzester Wege ab einer Kante (zwischengespeichert, regelmäßig neu mit aktuellen Zeiten) */
  private tree(cls: LaneClass, from: number) {
    const key = `${cls}|${from}`;
    let t = this.treeCache.get(key);
    if (!t || this.time - t.at > 60) {
      const g = this.graphs.get(cls);
      if (!g) return null;
      if (this.treeCache.size > 400) this.treeCache.clear();
      t = { ...g.tree(from, this.cost), at: this.time };
      this.treeCache.set(key, t);
    }
    return t;
  }

  /** Ziel wählen (gewichtet, erreichbar, nicht dieselbe Zufahrt) und Weg dorthin */
  private plan(cls: LaneClass, from: number, src: string | null): { route: Int32Array; dest: number; destS: number } | null {
    const tr = this.tree(cls, from);
    if (!tr) return null;
    const cands: Sink[] = [];
    let total = 0;
    const add = (s: Sink, w: number) => {
      if (w <= 0 || s.source === src || !Number.isFinite(tr.dist[s.edge])) return;
      cands.push({ ...s, weight: w });
      total += w;
    };
    for (const s of this.sinks.get(cls) ?? []) add(s, s.weight * (this.cfg.entries[s.source!]?.weight ?? 1));
    if (cls === 'car')
      for (const a of this.areas) {
        // Gebiet als Ziel: Gewicht nach seinen Fahrten (Zufahrten in Kfz/h)
        const w = a.trips / a.sinks.length;
        for (const s of a.sinks) if (s.edge !== from) add(s, w);
      }
    if (!cands.length) return null;
    let r = this.rnd() * total;
    let pick = cands[cands.length - 1];
    for (const c of cands) if ((r -= c.weight) <= 0) {
      pick = c;
      break;
    }
    const route = pathTo(tr.prev, from, pick.edge);
    if (!route) return null;
    let destS = -1;
    if (pick.s >= 0) {
      const lane = this.edgeLanes[pick.edge][0];
      destS = lane.length * (0.3 + this.rnd() * 0.4);
    }
    return { route, dest: pick.edge, destS };
  }

  /** Neuer Weg ab der aktuellen Kante zum bisherigen Ziel */
  private replan(v: Vehicle, from: number): boolean {
    if (v.dest < 0) return false;
    const cls = v.track.lane?.lane.cls ?? (v.kind === 'bike' ? 'bike' : v.kind === 'tram' ? 'tram' : 'car');
    const tr = this.tree(cls, from);
    const route = tr && Number.isFinite(tr.dist[v.dest]) ? pathTo(tr.prev, from, v.dest) : null;
    if (!route) return false;
    v.route = route;
    v.ri = 0;
    return true;
  }

  /** Ausfahrt einer Spur passend zur Route (k = Lage der Spurkante in der Route) */
  private pickExit(t: Track, v: Vehicle, k: number): Exit | null {
    const L = t.lane;
    const outs = L?.outs ?? [];
    if (!outs.length) return null;
    if (v.route && k >= 0 && k + 1 < v.route.length) {
      const cands = L!.byNext.get(v.route[k + 1]);
      if (cands?.length) {
        if (cands.length === 1) return cands[0];
        // Zielspur, von der es zur übernächsten Kante weitergeht; Busspuren nur für Busse
        const n2 = k + 2 < v.route.length ? v.route[k + 2] : -1;
        const ok = (x: Exit) => (n2 < 0 || x.conn.conn!.to.lane!.byNext.has(n2)) && (v.kind === 'bus' || !x.conn.conn!.to.lane!.bus);
        const good = cands.filter(ok);
        const list = good.length ? good : cands;
        return list[Math.floor(this.rnd() * list.length)];
      }
    } else if (v.route && k === v.route.length - 1 && v.destS >= 0) return null;
    // ohne Route oder falsche Spur: irgendeine Ausfahrt (Busspuren nur für Busse)
    const free = v.kind === 'bus' ? outs : outs.filter((o) => !o.conn.conn!.to.lane!.bus);
    const list = free.length ? free : outs;
    return list[Math.floor(this.rnd() * list.length)];
  }

  /** Führt die Spur auf der Route weiter? */
  private onRoute(t: Track, v: Vehicle): boolean {
    if (!v.route || v.ri + 1 >= v.route.length) return true;
    return t.lane!.byNext.has(v.route[v.ri + 1]);
  }

  // ---- Schritt -----------------------------------------------------------------

  step(dt: number) {
    // auf µs runden, keine Summierfehler
    this.time = Math.round((this.time + dt) * 1e6) / 1e6;
    this.stepNo++;
    this.spawn(dt);
    this.updateRing();
    // Beschleunigungen zuerst für alle berechnen, dann gemeinsam bewegen
    const n = this.vehicles.length;
    if (this.accBuf.length < n) this.accBuf = new Float64Array(n * 2);
    const acc = this.accBuf;
    for (let i = 0; i < n; i++) acc[i] = this.accel(this.vehicles[i]);
    for (let i = 0; i < n; i++) {
      const v = this.vehicles[i];
      v.acc = acc[i];
      v.v = Math.max(0, v.v + acc[i] * dt);
      v.s += v.v * dt;
      if (this.rec) this.tally(v, dt);
      if (v.v < 0.3) v.stopped = true;
      if (v.lat) v.lat = Math.sign(v.lat) * Math.max(0, Math.abs(v.lat) - dt * Math.max(0.9, v.v * 0.25));
      // alte Spur frei, wenn Heck drüben
      if (v.lcFrom && Math.abs(v.lat) < 0.4 && (v.track.lane?.edge !== v.lcFrom.lane!.edge || v.s - v.lcS >= v.len) && this.rearLeft(v, v.lcFrom)) this.dropGhost(v);
    }
    if (this.cfg.laneChange) for (let i = 0; i < n; i++) {
      const v = this.vehicles[i];
      if (v.lcAt <= this.time && v.track.lane && (v.track.lane.left || v.track.lane.right)) this.tryLaneChange(v);
    }
    for (const v of this.vehicles.slice()) this.advance(v);
    // Reihenfolge je Strecke nach Lage (fast sortiert: Einfügen genügt)
    for (const v of this.vehicles) {
      const t = v.track;
      if (t.stamp === this.stepNo) continue;
      t.stamp = this.stepNo;
      const a = t.vehicles;
      for (let i = 1; i < a.length; i++) {
        const x = a[i];
        let j = i - 1;
        while (j >= 0 && a[j].s > x.s) {
          a[j + 1] = a[j];
          j--;
        }
        a[j + 1] = x;
      }
      for (let i = 0; i < a.length; i++) a[i].i = i;
    }
    for (const v of this.vehicles) {
      this.record(v);
      const node = v.track.conn?.node;
      if (node && v.v > 0.3) this.nodeMoved.set(node.id, this.time);
    }
    if (this.time - this.lastMetrics >= 1) this.measure();
    if (this.autoSig.size) this.retime();
  }

  /** Front des Fahrzeugs (mit seitlichem Versatz beim Spurwechsel) */
  private front(v: Vehicle): { p: Vec; h: Vec } {
    const f = pose(v.track, v.s);
    if (!v.lat) return f;
    return { p: [f.p[0] - f.h[1] * v.lat, f.p[1] + f.h[0] * v.lat], h: f.h };
  }

  /** Weg der Front mitschreiben (alle 0,4 m), nur so lang wie das Fahrzeug; Lage für die Anzeige */
  private record(v: Vehicle) {
    if (v.rt === v.track && Math.abs(v.s - v.rs) < 0.01 && !v.lat) return;
    v.rt = v.track;
    v.rs = v.s;
    v.pt = null;
    const f = this.front(v);
    const p = f.p;
    const tr = v.trail;
    const last = tr[tr.length - 1];
    const d = last ? Math.hypot(p[0] - last[0], p[1] - last[1]) : 0;
    if (!last || d >= 0.4) {
      tr.push(p);
      v.tl += d;
      // vorne abschneiden, was länger als das Fahrzeug ist
      while (tr.length > 2) {
        const s0 = Math.hypot(tr[1][0] - tr[0][0], tr[1][1] - tr[0][1]);
        if (v.tl - s0 < v.len + 2) break;
        v.tl -= s0;
        tr.shift();
      }
    }
  }

  /** Ebene, auf der das Fahrzeug fährt (Front): 0 = Gelände, Brücke > 0, Tunnel < 0 */
  levelOf(v: Vehicle): number {
    const t = v.track;
    if (t.lane) return t.lane.edge.level ?? 0;
    return t.conn ? (t.conn.node.level ?? 0) : 0;
  }

  /** Mitte und Richtung für die Anzeige (nur neu, wenn sich das Fahrzeug bewegt hat) */
  displayPose(v: Vehicle) {
    if (v.pt === v.track && v.ps === v.s) return;
    v.pt = v.track;
    v.ps = v.s;
    const f = this.front(v);
    const p = f.p;
    const back = this.pointBehind(v, v.len, f);
    const hx = p[0] - back[0], hy = p[1] - back[1];
    const l = Math.hypot(hx, hy);
    v.cx = (p[0] + back[0]) / 2;
    v.cy = (p[1] + back[1]) / 2;
    if (l > 0.2) (v.hx = hx / l), (v.hy = hy / l);
    else (v.hx = f.h[0]), (v.hy = f.h[1]);
  }

  /** Punkt auf dem gefahrenen Weg, d Meter hinter der Front */
  pointBehind(v: Vehicle, d: number, f?: { p: Vec; h: Vec }): Vec {
    const front = f ?? this.front(v);
    let prev = front.p;
    let dir: Vec = front.h;
    for (let i = v.trail.length - 1; i >= 0; i--) {
      const q = v.trail[i];
      const seg = Math.hypot(prev[0] - q[0], prev[1] - q[1]);
      if (seg < 1e-6) continue;
      if (seg >= d) return [prev[0] + ((q[0] - prev[0]) * d) / seg, prev[1] + ((q[1] - prev[1]) * d) / seg];
      dir = [(prev[0] - q[0]) / seg, (prev[1] - q[1]) / seg];
      d -= seg;
      prev = q;
    }
    // gerade erst eingesetzt: Heck in Verlängerung nach hinten
    return [prev[0] - dir[0] * d, prev[1] - dir[1] * d];
  }

  // ---- Nachfrage -----------------------------------------------------------------

  /** Spitzenstunde einer Zufahrt ohne Zählung (Kfz/h) und Herkunft */
  private peakOf(src: Source) {
    return peakOf({ own: this.cfg.entries[src.id]?.flow, dtv: src.dtv, oneway: !src.outLanes, role: src.role, flat: this.cfg.flow, cls: src.cls, lanes: src.lanes.length });
  }

  /** Nachfrage einer Zufahrt jetzt (Kfz/h): Zählung > eigener Wert > DTV > Sackgasse > pauschal > Straßenart */
  private demandOf(src: Source): number {
    const c = this.clock;
    const prof = this.cfg.profile ? hourly(this.cfg.profile, c) : 1;
    const base = src.counts ? hourly(src.counts, c) : this.peakOf(src).peak * prof;
    return Math.max(0, base * this.cfg.demand);
  }

  private newVehicle(kind: VehicleKind, lane: Track, s: number, vFrac: number): Vehicle {
    const p = PARAMS[kind];
    const vf = 0.9 + this.rnd() * 0.2;
    const v0 = Math.min(p.vmax, lane.lane!.edge.speed) * vf;
    return {
      id: this.nextId++, kind, len: p.len, track: lane, s, v: v0 * vFrac, exit: null, v0, a: p.a, T: p.T, s0: p.s0, born: this.time,
      stopped: false, waitFrom: null, roomFrom: null, why: null, trail: [], cleared: null, look: null, nextExit: null, route: null, ri: 0, dest: -1, destS: -1, i: 0, k: 0, lat: 0,
      lcAt: this.time + 2 + this.rnd() * 2, replanAt: this.time + 30, vf, edgeT: this.time, free: 0, acc: 0, color: Math.floor(this.rnd() * 9),
      tl: 0, rt: null, rs: 0, pt: null, ps: 0, cx: 0, cy: 0, hx: 1, hy: 0, lcFrom: null, lcS: 0, prev: null,
    };
  }

  // ---- Messlauf -----------------------------------------------------------------

  /** Messung ab jetzt (Summen zurückgesetzt) */
  startMeasure() {
    const E = this.net.edges.length;
    this.rec = { t0: this.time, vt: new Float64Array(E), vd: new Float64Array(E), bd: new Float64Array(E), qMax: new Float32Array(E), qSum: new Float64Array(E), qN: 0, trips: 0, travel: 0, delay: 0, delayN: 0, started: 0 };
  }

  /** Stand der Messung */
  measureResult(): MeasureRaw | null {
    const r = this.rec;
    if (!r) return null;
    let backlog = 0;
    for (const s of this.sources) backlog += s.backlog;
    return {
      seconds: this.time - r.t0,
      vt: r.vt.slice(),
      vd: r.vd.slice(),
      bd: r.bd.slice(),
      qMax: r.qMax.slice(),
      qMean: Float32Array.from(r.qSum, (q) => (r.qN ? q / r.qN : 0)),
      speed: this.edgeSpeed.slice(),
      trips: r.trips,
      travel: r.travel,
      delay: r.delay,
      delayN: r.delayN,
      started: r.started,
      backlog,
      vehicles: this.vehicles.length,
    };
  }

  /** Schritt der Kante zuschreiben */
  private tally(v: Vehicle, dt: number) {
    const t = v.track;
    const ei = t.lane ? t.lane.ei : t.conn ? t.conn.fromEi : -1;
    if (ei < 0) return;
    const r = this.rec!;
    if (isKfz(v.kind)) {
      r.vt[ei] += dt;
      r.vd[ei] += v.v * dt;
    } else if (v.kind === 'bike') r.bd[ei] += v.v * dt;
  }

  /** Fahrzeug auf die Spur setzen (sortiert) */
  private insert(v: Vehicle, lane: Track) {
    if (this.rec && isKfz(v.kind)) this.rec.started++;
    const a = lane.vehicles;
    let j = 0;
    while (j < a.length && a[j].s < v.s) j++;
    a.splice(j, 0, v);
    for (let i = j; i < a.length; i++) a[i].i = i;
    v.track = lane;
    v.k = this.vehicles.length;
    this.vehicles.push(v);
  }

  /** Route und Ziel ab einer Kante festlegen */
  private assign(v: Vehicle, cls: LaneClass, from: number, src: string | null, k = 0) {
    if (!this.cfg.routing) return;
    const p = this.plan(cls, from, src);
    if (!p) return;
    v.route = p.route;
    v.dest = p.dest;
    v.destS = p.destS;
    v.ri = k;
    let free = 0;
    for (const e of p.route) free += this.freeTT[e];
    v.free = free;
  }

  private kindFor(): VehicleKind {
    const r = this.rnd();
    return r < 0.06 ? 'truck' : r < 0.16 ? 'van' : r < 0.2 ? 'bus' : 'car';
  }

  private spawn(dt: number) {
    for (const src of this.sources) {
      src.rate = this.demandOf(src);
      if (src.lanes.length) {
        src.acc += (src.rate / 3600) * dt;
        while (src.acc >= src.need) {
          src.acc -= src.need;
          src.need = this.expo();
          if (src.backlog < 300) src.backlog++;
        }
        // wartende Fahrzeuge einlassen: höchstens eines je Spur und Schritt
        for (let tries = 0; src.backlog > 0 && tries < src.lanes.length; tries++) if (!this.enter(src)) break;
      }
      // Busspuren, Radwege, Gleise
      const prof = this.cfg.profile ? hourly(this.cfg.profile, this.clock) : 1;
      for (const x of src.extra) {
        const car = src.role === 'dead' ? DEAD_END_FLOW[src.cls] : (this.cfg.flow ?? CLASS_FLOW[src.cls]);
        const perH = x.cls === 'bike' ? car * 0.3 * prof * this.cfg.demand : x.cls === 'tram' ? 12 * Math.max(0.3, prof) : 12 * Math.max(0.3, prof);
        x.acc += (perH / 3600) * dt;
        if (x.acc < x.need) continue;
        x.acc -= x.need;
        x.need = this.expo();
        const room = this.entryRoom(x.lane);
        const kind: VehicleKind = x.cls === 'bike' ? 'bike' : x.cls === 'tram' ? 'tram' : 'bus';
        if (room < entryNeed(kind)) continue; // Einfahrt belegt
        const v = this.newVehicle(kind, x.lane, 0, 0.7);
        this.assign(v, x.cls, x.lane.lane!.ei, src.id);
        v.exit = this.pickExit(x.lane, v, 0);
        this.seat(v, x.lane);
        v.v = this.entrySpeed(v, room - v.s);
        this.insert(v, x.lane);
      }
    }
    // Gebiete: Fahrten beginnen mitten im Netz
    for (const a of this.areas) {
      const prof = this.cfg.profile ? hourly(this.cfg.profile, this.clock) : 1;
      a.acc += ((a.trips * prof * this.cfg.demand) / 3600) * dt;
      if (a.acc < a.need) continue;
      a.acc -= a.need;
      a.need = this.expo();
      const ei = a.edges[Math.floor(this.rnd() * a.edges.length)];
      const lanes = this.edgeLanes[ei].filter((t) => t.lane!.lane.cls === 'car' && !t.lane!.bus);
      const lane = lanes[Math.floor(this.rnd() * lanes.length)];
      if (!lane) continue;
      const s = lane.length * (0.2 + this.rnd() * 0.5);
      if (!this.roomAt(lane, s, 4.5)) continue;
      const v = this.newVehicle(this.rnd() < 0.1 ? 'van' : 'car', lane, s, 0);
      this.assign(v, 'car', ei, null);
      v.exit = this.pickExit(lane, v, 0);
      if (v.exit && v.exit.stop - s < 15) continue;
      this.seat(v, lane);
      this.insert(v, lane);
    }
  }

  /** Platz für ein Fahrzeug der Länge len mit Front bei s? */
  private roomAt(lane: Track, s: number, len: number): boolean {
    for (const x of lane.vehicles) if (x.s > s - len - 6 && x.s - x.len < s + 8) return false;
    return true;
  }

  /** Freier Platz am Anfang einer Spur (auch Hecks, die schon in den Knoten ragen) */
  private entryRoom(t: Track): number {
    const first = t.vehicles[0];
    let room = first ? first.s - first.len : t.length;
    const tail = this.tailBack(t);
    if (tail) room = Math.min(room, tail.pos);
    const ghost = this.ghostTail(t);
    if (ghost) room = Math.min(room, ghost.pos);
    return room;
  }

  /** Heck auf die Spur setzen, Weg vorbelegen */
  private seat(v: Vehicle, lane: Track) {
    v.s = Math.max(v.s, Math.min(v.len, (v.exit ? v.exit.stop : lane.length) - 1));
    v.trail.length = 0;
    // vor dem Spuranfang: in dessen Verlängerung
    const h = pose(lane, 0).h, p0 = lane.pts[0];
    for (let d = v.len + 1; d >= 0; d -= 0.5) {
      const s = v.s - d;
      v.trail.push(s >= 0 ? pose(lane, s).p : [p0[0] + h[0] * s, p0[1] + h[1] * s]);
    }
    v.tl = v.len + 1;
  }

  /** Startgeschwindigkeit, mit der vor dem Hindernis noch gebremst werden kann */
  private entrySpeed(v: Vehicle, room: number): number {
    return Math.min(v.v0 * 0.7, Math.sqrt(2 * B * Math.max(0, room - v.s0 - 3)));
  }

  /** Ein wartendes Fahrzeug an einer Zufahrt einlassen */
  private enter(src: Source): boolean {
    if (!src.lanes.some((t) => this.entryRoom(t) >= 10)) return false;
    const kind = this.kindFor();
    const lane0 = src.lanes[0];
    const v = this.newVehicle(kind, lane0, 0, 0.7);
    this.assign(v, 'car', lane0.lane!.ei, src.id);
    // Spur passend zur Route, sonst die freieste
    let best: Track | null = null, bs = -Infinity, bestRoom = 0;
    for (const t of src.lanes) {
      const room = this.entryRoom(t);
      if (room < entryNeed(kind)) continue;
      const score = Math.min(room, 200) + (v.route && v.route.length > 1 && t.lane!.byNext.has(v.route[1]) ? 1000 : 0);
      if (score > bs) [best, bs, bestRoom] = [t, score, room];
    }
    if (!best) {
      this.nextId--;
      return false;
    }
    v.v0 = Math.min(PARAMS[kind].vmax, best.lane!.edge.speed) * v.vf;
    v.exit = this.pickExit(best, v, 0);
    this.seat(v, best);
    v.v = this.entrySpeed(v, bestRoom - v.s);
    this.insert(v, best);
    src.backlog--;
    src.entered++;
    return true;
  }

  /**
   * Netz mit Verkehr füllen: n Fahrzeuge mit Route auf freie Plätze entlang ihrer Wege setzen
   * (statt leer zu beginnen). Ergebnis: tatsächlich gesetzte Fahrzeuge.
   */
  populate(n: number): number {
    const srcs = this.sources.filter((s) => s.lanes.length);
    if (!srcs.length) return 0;
    let placed = 0;
    for (let tries = 0; placed < n && tries < n * 6; tries++) {
      const src = srcs[Math.floor(this.rnd() * srcs.length)];
      const lane0 = src.lanes[Math.floor(this.rnd() * src.lanes.length)];
      const p = this.cfg.routing ? this.plan('car', lane0.lane!.ei, src.id) : null;
      const route = p?.route ?? Int32Array.of(lane0.lane!.ei);
      const k = Math.floor(this.rnd() * route.length);
      const lanes = this.edgeLanes[route[k]].filter((t) => t.lane!.lane.cls === 'car' && !t.lane!.bus);
      const fit = lanes.filter((t) => k + 1 >= route.length || t.lane!.byNext.has(route[k + 1]));
      const pool = fit.length ? fit : lanes;
      const lane = pool[Math.floor(this.rnd() * pool.length)];
      if (!lane || lane.length < 20) continue;
      const kind = this.kindFor();
      const len = PARAMS[kind].len;
      const v = this.newVehicle(kind, lane, 0, 0.6);
      if (p) {
        v.route = p.route;
        v.dest = p.dest;
        v.destS = p.destS;
        v.ri = k;
        for (let j = k; j < route.length; j++) v.free += this.freeTT[route[j]];
      }
      const ex = this.pickExit(lane, v, k);
      const maxS = (ex ? ex.stop : lane.length) - 12;
      if (maxS < len + 2) continue;
      v.s = len + 2 + this.rnd() * (maxS - len - 2);
      if (k === route.length - 1 && v.destS >= 0 && v.s > v.destS - 5) continue;
      if (!this.roomAt(lane, v.s, len + 6)) continue;
      v.exit = ex;
      this.seat(v, lane);
      this.insert(v, lane);
      placed++;
    }
    return placed;
  }

  /** Fahrzeugzahl für einen eingeschwungenen Zustand bei der aktuellen Nachfrage (Schätzung) */
  autoCount(): number {
    let km = 0, q = 0, lanes = 0;
    for (const t of this.laneTracks) if (t.lane!.lane.cls === 'car' && !t.lane!.bus) km += t.length / 1000;
    for (const s of this.sources) (q += this.demandOf(s)), (lanes += s.lanes.length);
    // Dichte bei etwa 35 km/h; nicht jede Spur ist gleich belastet
    return Math.round(km * ((lanes ? q / lanes : 0) / 35) * 0.5);
  }

  // ---- Fahrverhalten -------------------------------------------------------------

  /** IDM-Beschleunigung mit Blick auf Vorderfahrzeug, Haltelinie und nächste Strecke */
  private accel(v: Vehicle): number {
    let v0 = v.v0;
    const t = v.track;
    v.why = null;
    const ring = t.conn?.node.ring;
    if (ring) v0 = Math.min(v0, ringSpeed(ring));
    else if (t.conn && t.conn.turn !== 'straight') v0 = Math.min(v0, v.kind === 'bike' ? 4 : t.conn.vmax);
    let gap = Infinity, dv = 0;

    const ahead = t.vehicles[v.i + 1];
    if (ahead) {
      gap = ahead.s - ahead.len - v.s;
      dv = v.v - ahead.v;
    }
    // Fahrweg mit gemeinsamem Anfang: wer dort vor mir ist, ist Vorderfahrzeug
    if (t.siblings)
      for (const sb of t.siblings) {
        if (v.s > sb.split) continue;
        for (const x of sb.other.vehicles) {
          if (x.s <= v.s || x.s - x.len > sb.split + 1) continue;
          const d = x.s - x.len - v.s;
          if (d < gap) [gap, dv] = [d, v.v - x.v];
        }
      }
    // Fahrzeug, das gerade von meiner Spur weggewechselt ist, ragt noch herein
    if (t.ghosts?.length)
      for (const g of t.ghosts) {
        const gs = g.track.lane?.edge === t.lane?.edge ? mapS(g.track, t, g.s) : project(t, this.front(g).p);
        const d = project(t, this.pointBehind(g, g.len)) - v.s;
        if (gs > v.s && d < gap) [gap, dv] = [d, v.v - g.v];
      }
    // im Knoten: Konfliktfläche nicht befahren, solange dort ein anderes Fahrzeug quert
    if (t.conflicts && t.conn && t.conn.node.kind === 'junction' && !t.conn.node.ring)
      for (const cf of t.conflicts) {
        const before = cf.mine - 2.5 - v.s;
        if (before < 0 || before > 30) continue;
        if (this.anyOnConn(cf.other, (u, s) => s >= cf.theirs - 2.5 && s - u.len <= cf.theirs + 2.5)) {
          const g = Math.max(0.1, before);
          if (g < gap) [gap, dv] = [g, v.v];
        }
      }
    // Pflichtwechsel kurz vor dem Knoten: langsamer heranfahren, damit der Wechsel ruhig gelingt
    if (t.lane && v.route && !v.cleared && !v.lcFrom && v.kind !== 'tram' && !this.onRoute(t, v)) {
      const rest = (v.exit ? v.exit.stop : t.length) - v.s;
      const vT = LC_SLOW + LC_RISE * Math.max(0, rest);
      if (rest > 0 && rest < 60 && v.v > vT && rest + 10 < gap) [gap, dv] = [rest + 10, v.v - vT];
    }
    // Ziel mitten auf der Kante (Gebiet): dort anhalten
    if (v.destS >= 0 && v.route && v.ri === v.route.length - 1 && t.lane) {
      const g = v.destS - v.s + 3;
      if (g < gap) [gap, dv] = [g, v.v];
    }
    // Haltlinie: gilt auch, wenn das Vorderfahrzeug schon darüber ist
    let blocked = false;
    let ex = t.lane ? v.exit : null;
    if (ex && v.cleared !== ex && (!ahead || ahead.s - ahead.len > ex.stop)) {
      const restStop = ex.stop - v.s;
      // schon über der Linie (ein Schritt ist bei Tempo länger als die Freigabezone): entschieden
      if (restStop < 0) v.cleared = ex;
      else if (restStop < LOOK) {
        this.noteLook(v, ex.conn, restStop);
        let why = this.blockedBy(v, ex.conn, restStop);
        // Platz fehlt erst, als Anhalten nicht mehr geht: weiterfahren statt Vollbremsung
        if (why && LATE.has(why) && v.v * v.v > 2 * B_LATE * Math.max(0, restStop - 0.5) && !this.mergeStuck(v, ex.conn, why)) why = null;
        const full = (why === 'room' || why === 'merge') && restStop < 5;
        v.roomFrom = full ? (v.roomFrom ?? this.time) : null;
        if (full && this.detour(v, ex, restStop)) (why = null), (ex = v.exit!);
        if (why) {
          this.noteWait(v, ex.conn, why);
          blocked = true;
          // vorn an der Haltlinie stehen (1 m davor)
          const g = Math.max(0.1, restStop - 1 + v.s0);
          if (g < gap) [gap, dv] = [g, v.v];
        } else if (restStop < 0.5 + v.v * 0.12) v.cleared = ex; // frei, und im nächsten Schritt schon darüber
      }
    }
    // vorgezogene Haltlinie der nächsten Spur (liegt noch auf dieser Spur, vor einem Übergang)
    const up = !blocked && !ahead ? this.upstreamStop(v) : null;
    if (up && v.cleared !== up.exit) {
      this.noteLook(v, up.exit.conn, up.rest);
      const why = this.blockedBy(v, up.exit.conn, up.rest);
      if (why) {
        this.noteWait(v, up.exit.conn, why);
        blocked = true;
        const g = Math.max(0.1, up.rest - 1 + v.s0);
        if (g < gap) [gap, dv] = [g, v.v];
      } else if (up.rest < 0.5) v.cleared = up.exit;
    }
    // auch der Kreuzungsrand kann noch vor dem Übergang liegen: dort nur Platz prüfen
    if (up && v.cleared === up.exit) {
      const restAt = up.rest + up.exit.at - up.exit.stop;
      const why = restAt < LOOK ? this.blockedBy(v, up.exit.conn, restAt, true) : null;
      if (why) {
        this.noteWait(v, up.exit.conn, why);
        blocked = true;
        const g = Math.max(0.1, restAt - 0.5);
        if (g < gap) [gap, dv] = [g, v.v];
      }
    }
    // nach der Haltlinie: am Kreuzungsrand nur noch prüfen, ob dahinter Platz ist
    if (ex && v.cleared === ex && !ahead) {
      const restAt = ex.at - v.s;
      let why = this.blockedBy(v, ex.conn, restAt, true);
      if (why && LATE_AFTER.has(why) && v.v * v.v > 2 * B_LATE * Math.max(0, restAt - 0.5) && !this.mergeStuck(v, ex.conn, why)) why = null;
      if (why) {
        this.noteWait(v, ex.conn, why);
        blocked = true;
        const g = Math.max(0.1, restAt - 0.5);
        if (g < gap) [gap, dv] = [g, v.v];
      }
    }
    // Vorausschau auf Fahrzeuge der nächsten Strecken — immer, auch wenn eine Haltlinie bremst
    const follow = (g: number, x: Vehicle) => {
      if (g < gap) [gap, dv] = [g, v.v - x.v];
    };
    if (!ahead) {
      const end = t.lane ? (v.exit ? v.exit.at : t.length) : t.length;
      const rest = end - v.s;
      if (rest < LOOK) {
        const next = t.lane ? v.exit?.conn : t.conn?.to;
        const entry = t.lane ? 0 : t.conn!.entryS;
        let lead = firstFrom(next, entry - 1);
        // gerade erst abgebogene Fahrzeuge derselben Spur auf anderen Fahrwegen
        if (t.lane && v.exit)
          for (const o of t.lane.outs) {
            const x = o.conn.vehicles[0];
            if (x && x.s < 12 && Math.abs(o.at - v.exit.at) < 2 && (!lead || x.s < lead.s)) lead = x;
          }
        // Heck eines Spurwechslers auf nächster Spur
        const ghost = next?.lane ? this.ghostTail(next) : null;
        if (ghost && ghost.pos >= entry - 1) follow(rest + ghost.pos - entry, ghost.v);
        // Einfädelpunkt besetzt (Fahrzeug steht über der Einmündung): rechtzeitig davor halten
        const stuck = next?.lane ? stuckAt(next, entry) : undefined;
        if (stuck && stuck !== lead) follow(Math.max(0.1, rest - 1), stuck);
        if (lead) follow(rest + (lead.s - entry) - lead.len, lead);
        else {
          // weiter vorausschauen: kurze Übergänge und Fahrwege bis zur nächsten Spur
          let cur = next, from = entry, dist = rest;
          for (let hop = 0; cur && dist < LOOK && hop < 4; hop++) {
            const x = hop ? firstFrom(cur, from - 1) : null;
            const st = hop && cur.lane ? stuckAt(cur, from) : undefined;
            if (st && st !== x) follow(Math.max(0.1, dist - 1), st);
            if (x) {
              follow(dist + x.s - from - x.len, x);
              break;
            }
            if (cur.lane) {
              // Spur leer: Heck eines Fahrzeugs, das schon in den nächsten Knoten eingefahren ist
              const tail = this.tailBack(cur);
              if (tail) follow(dist + tail.pos - from, tail.v);
              const ghost = this.ghostTail(cur);
              if (ghost && ghost.pos >= from - 1) follow(dist + ghost.pos - from, ghost.v);
              // kurze Spur mit einer Weiterfahrt: dahinter weiter vorausschauen
              const one = cur.lane.outs.length === 1 ? cur.lane.outs[0] : null;
              if (!one || one.at - from > 12) break;
              dist += one.at - from;
              from = 0;
              cur = one.conn;
              continue;
            }
            dist += cur.length - from;
            from = cur.conn!.entryS;
            cur = cur.conn!.to;
          }
        }
      }
    }
    // Reißverschluss: Fahrwege, die auf dieselbe Spur führen — dem Fahrzeug folgen, das näher am
    // Zusammenführungspunkt ist; gilt schon auf der Zufahrt, nicht erst auf dem Fahrweg
    const myConn = t.conn ? t : t.lane && v.exit ? v.exit.conn : null;
    if (myConn && (myConn.conn!.to.feeders?.length ?? 0) > 1) {
      const mine = t.conn ? t.length - v.s : v.exit!.at - v.s + myConn.length;
      if (mine < LOOK)
        for (const f of myConn.conn!.to.feeders!) {
          if (f === myConn) continue;
          const consider = (x: Vehicle, theirs: number) => {
            const isAhead = theirs < mine || (theirs === mine && x.id < v.id);
            if (!isAhead || mine - theirs > 40 || mine - theirs - x.len >= gap) return;
            gap = mine - theirs - x.len;
            dv = v.v - x.v;
          };
          for (const x of f.vehicles) consider(x, f.length - x.s);
          // Fahrzeuge noch auf der Zufahrt nur bei Fahrstreifen-Zusammenführung (Übergang);
          // an Kreuzungen und Kreiseln warten sie ohnehin, bis Einfädeln frei ist
          if (f.conn!.node.kind === 'pass')
            for (const lane of this.lanesInto(f))
              for (const x of lane.vehicles) if (x.exit?.conn === f) consider(x, x.exit.at - x.s + f.length);
        }
    }
    // Kreisfahrbahn: Abstand zum vorausfahrenden Fahrzeug auf dem Ring (auch auf anderen Fahrwegen)
    if (ring) {
      const list = this.onRing.get(t.conn!.node.id) ?? [];
      const me = list.find((x) => x.v === v);
      if (me && me.len) {
        let best = Infinity, lv: { v: Vehicle; len: number } | null = null;
        for (const o of list) {
          if (o.v === v) continue;
          const d = ccw(me.a, o.a) * ring;
          if (d > 0.1 && d - o.len < best) [best, lv] = [d - o.len, o];
        }
        if (lv && best < gap) {
          gap = best;
          dv = v.v - lv.v.v;
        }
      }
    }
    const sStar = v.s0 + Math.max(0, v.v * v.T + (v.v * dv) / (2 * Math.sqrt(v.a * B)));
    const free = 1 - Math.pow(v.v / Math.max(v0, 0.1), 4);
    const inter = Number.isFinite(gap) ? Math.pow(sStar / Math.max(gap, 0.1), 2) : 0;
    return Math.max(-9, v.a * (free - inter));
  }

  // ---- Spurwechsel (MOBIL) ---------------------------------------------------------

  private tryLaneChange(v: Vehicle) {
    v.lcAt = this.time + 0.8 + this.rnd() * 0.4;
    const cur = v.track;
    const L = cur.lane!;
    if (v.cleared || v.s < 4 || v.kind === 'tram') return;
    const ex = v.exit;
    const rest = (ex ? ex.stop : cur.length) - v.s;
    if (rest < 6) return;
    // Pflichtwechsel: aktuelle Spur führt nicht auf der Route weiter
    let want: 'left' | 'right' | null = null;
    if (v.route && !this.onRoute(cur, v)) {
      for (const side of ['left', 'right'] as const) {
        for (let t = L[side]; t; t = t.lane![side]) if (this.onRoute(t, v) && (v.kind === 'bus' || !t.lane!.bus)) {
          want ??= side;
          break;
        }
      }
      if (!want) return;
    }
    // freiwillig nicht kurz vor der Haltlinie und nicht gleich nach Einfahrt
    if (!want && ((ex && rest < 40) || v.s < 30)) return;
    // kein schneller Wechsel direkt vor der Haltlinie
    if (want && rest < 30 && v.v > LC_SLOW + LC_RISE * rest + 1) return;
    const urgent = !!want && rest < 60;
    const sides = want ? [want] : (['left', 'right'] as const);
    for (const side of sides) {
      const T = L[side];
      if (!T || (T.lane!.bus && v.kind !== 'bus')) continue;
      // freiwillig nur auf Spuren, die ebenfalls auf der Route weiterführen
      if (!want && !this.onRoute(T, v)) continue;
      const s2 = mapS(cur, T, v.s);
      if (s2 < v.len || s2 > T.length - 5) continue;
      const tEx = this.pickExitPeek(T, v);
      // freiwillig nicht kurz vor der Kreuzung
      if (tEx && tEx.stop - s2 < (want ? 6 : 20 + v.len)) continue;
      // Nachbarn auf der Zielspur
      const a = T.vehicles;
      let j = 0;
      while (j < a.length && a[j].s <= s2) j++;
      const lead = a[j] ?? null, foll = a[j - 1] ?? null;
      let gapF = lead ? lead.s - lead.len - s2 : Infinity;
      const gapB = foll ? s2 - v.len - foll.s : Infinity;
      // Heck eines Fahrzeugs, das die Zielspur gerade in den Knoten verlässt
      const tb = lead ? null : this.tailBack(T);
      if (tb) gapF = Math.min(gapF, tb.pos - s2);
      const minGap = urgent ? 1.5 : 3;
      if (gapF < minGap || gapB < minGap) continue;
      const aFoll = foll ? idm(foll, gapB, foll.v - v.v) : 0;
      if (aFoll < -(urgent ? 5 : want ? 3.5 : 2)) continue;
      // selbst nicht scharf bremsen müssen
      if (lead && idm(v, gapF, v.v - lead.v) < -(urgent ? 4 : 3)) continue;
      if (!want) {
        // Anreiz: eigener Vorteil plus Rücksicht auf die Folgefahrzeuge, Rechtsfahrgebot
        const myLead = cur.vehicles[v.i + 1];
        const meOld = idm(v, myLead ? myLead.s - myLead.len - v.s : Infinity, myLead ? v.v - myLead.v : 0);
        const meNew = idm(v, gapF, lead ? v.v - lead.v : 0);
        const follOld = foll ? idm(foll, lead ? lead.s - lead.len - foll.s : Infinity, lead ? foll.v - lead.v : 0) : 0;
        const back = cur.vehicles[v.i - 1];
        const backOld = back ? idm(back, v.s - v.len - back.s, back.v - v.v) : 0;
        const backNew = back ? idm(back, myLead ? myLead.s - myLead.len - back.s : Infinity, myLead ? back.v - myLead.v : 0) : 0;
        const gain = meNew - meOld + 0.3 * (aFoll - follOld + backNew - backOld) + (L.edge.speed > 15 ? (side === 'right' ? 0.15 : -0.15) : 0);
        if (gain < 0.5 || v.v < 2) continue;
      }
      this.changeLane(v, T, s2, side);
      return;
    }
  }

  /** Ausfahrt, die das Fahrzeug auf Spur T wählen würde (ohne Zufall: die erste passende) */
  private pickExitPeek(T: Track, v: Vehicle): Exit | null {
    const outs = T.lane!.outs;
    if (!outs.length) return null;
    if (v.route && v.ri + 1 < v.route.length) {
      const c = T.lane!.byNext.get(v.route[v.ri + 1]);
      if (c?.length) return c[0];
    }
    return outs[0];
  }

  /** hinterstes Heck weggewechselter Fahrzeuge */
  private ghostTail(t: Track): { pos: number; v: Vehicle } | null {
    let best: { pos: number; v: Vehicle } | null = null;
    for (const g of t.ghosts ?? []) {
      const pos = project(t, this.pointBehind(g, g.len));
      if (!best || pos < best.pos) best = { pos, v: g };
    }
    return best;
  }

  /** Heck weit genug von alter Spur */
  private rearLeft(v: Vehicle, old: Track): boolean {
    const r = this.pointBehind(v, v.len - 0.3);
    const s = project(old, r);
    if (s >= old.length - 0.05 && v.track !== old) return true;
    const p = pose(old, s).p;
    return Math.hypot(r[0] - p[0], r[1] - p[1]) >= 2;
  }

  private dropGhost(v: Vehicle) {
    const g = v.lcFrom?.ghosts;
    if (g) g.splice(g.indexOf(v) >>> 0, 1);
    v.lcFrom = null;
  }

  private changeLane(v: Vehicle, T: Track, s2: number, side: 'left' | 'right') {
    if (v.lcFrom) this.dropGhost(v);
    v.lcFrom = v.track;
    v.lcS = s2;
    (v.track.ghosts ??= []).push(v);
    const from = v.track.vehicles;
    from.splice(v.i, 1);
    for (let i = v.i; i < from.length; i++) from[i].i = i;
    const d = (v.track.lane!.lane.width + T.lane!.lane.width) / 2;
    const a = T.vehicles;
    let j = 0;
    while (j < a.length && a[j].s < s2) j++;
    a.splice(j, 0, v);
    for (let i = j; i < a.length; i++) a[i].i = i;
    v.track = T;
    v.s = s2;
    // alte Lage liegt auf der anderen Seite: Versatz baut sich ab
    v.lat = side === 'left' ? -d : d;
    v.exit = this.pickExit(T, v, v.ri);
    v.cleared = null;
    v.nextExit = null;
    v.waitFrom = null;
    v.roomFrom = null;
    v.lcAt = this.time + 4;
    this.counters.laneChanges++;
  }

  /**
   * Einfädeln: Zielspur am Einfädelpunkt frei und kein gleichrangiges Fahrzeug kommt zugleich an.
   * Höherrangige regelt die Zeitlücke (mustYield), parallele Streifen der Reißverschluss.
   */
  /** Einfädeln gesperrt, weil am Einfädelpunkt jemand steht (kein Zeitlückenfall: nie durchfahren) */
  private mergeStuck(v: Vehicle, conn: Track, why: string): boolean {
    if (why !== 'merge') return false;
    const entry = conn.conn!.entryS;
    return conn.conn!.to.vehicles.some((x) => x.v < 3 && x.s > entry - 6 && x.s - x.len < entry + v.len + 2);
  }

  private mergeFree(v: Vehicle, conn: Track, rest = 0): boolean {
    const c = conn.conn!;
    const target = c.to;
    if ((target.feeders?.length ?? 0) < 2) return true;
    if (this.mergeStuck(v, conn, 'merge')) return false;
    // wer lange gewartet hat, hat gerade Vorrang (Reißverschluss im Stau)
    const hold = this.holds.get('m:' + target.id);
    if (hold && hold.by !== conn.id && this.time < hold.until) return false;
    const tMe = timeTo(v, Math.max(0, rest) + conn.length);
    for (const f of target.feeders!) {
      const o = f.conn!;
      if (f === conn || o.rank !== c.rank) continue;
      const same = o.from === c.from;
      for (const x of f.vehicles) {
        const t = timeTo(x, Math.max(0, f.length - x.s));
        // zugleich am Einfädelpunkt: wer vorn ist, fährt
        if (same ? Math.abs(t - tMe) < 0.8 && (t < tMe || x.id < v.id) : Math.abs(t - tMe) < 1.5) return false;
      }
    }
    return true;
  }

  /**
   * Hinter dem Knoten seit langem kein Platz (Stau im Kreis um einen Block): andere Ausfahrt
   * derselben Spur nehmen, wenn dort frei ist, und ab dort neu planen
   */
  private detour(v: Vehicle, ex: Exit, rest: number): boolean {
    if (v.waitFrom === null || this.time - v.waitFrom < GIVE_UP || v.kind === 'tram') return false;
    const L = v.track.lane;
    if (!L) return false;
    // erst Ausfahrten, von denen das Ziel erreichbar bleibt; nach langem Warten auf Platz jede freie
    const giveUp = v.roomFrom !== null && this.time - v.roomFrom >= GIVE_UP_DEST;
    for (const pass of giveUp ? [0, 1] : [0])
      for (const o of L.outs) {
        if (o === ex || Math.abs(o.stop - ex.stop) > 1 || (v.kind !== 'bus' && o.conn.conn!.to.lane!.bus)) continue;
        let route: Int32Array | null = null;
        if (v.route && v.dest >= 0) {
          const tr = this.tree(L.lane.cls, o.to);
          const tail = tr && Number.isFinite(tr.dist[v.dest]) ? pathTo(tr.prev, o.to, v.dest) : null;
          if (tail) {
            route = new Int32Array(tail.length + 1);
            route[0] = L.ei;
            route.set(tail, 1);
          } else if (!pass) continue;
        }
        // an der Linie schon geschaut: gilt für die ganze Zufahrt
        const look = v.look;
        if (look === ex.conn) v.look = o.conn;
        if (this.blockedBy(v, o.conn, rest) !== null) {
          v.look = look;
          continue;
        }
        v.exit = o;
        v.nextExit = null;
        if (route) (v.route = route), (v.ri = 0);
        return true;
      }
    return false;
  }

  /** An der Haltelinie wartend: nach längerer Wartezeit Vorrang reservieren (gegen Verhungern) */
  private noteWait(v: Vehicle, conn: Track, why: string) {
    v.waitFrom ??= this.time;
    v.why = why;
    if (this.time - v.waitFrom < 8) return;
    const c = conn.conn!;
    // an Ampeln je Fahrweg, sonst je Knoten
    const key = why === 'merge' ? 'm:' + c.to.id : why === 'busy' ? (c.prog ? 'g:' + conn.id : 'n:' + c.node.id) : why === 'room' ? 'r:' + c.to.id : null;
    if (!key) return;
    const by = why === 'merge' ? conn.id : this.laneOf(conn);
    const h = this.holds.get(key);
    // wer deutlich länger wartet, übernimmt den Vorrang
    if (h && this.time < h.until && !(v.waitFrom < h.since - 5)) return;
    this.holds.set(key, { by, until: this.time + 6, since: v.waitFrom, rank: c.rank });
  }

  /** Stopp: an der Linie stehen geblieben; Vorfahrt achten: langsam an der Linie */
  private noteLook(v: Vehicle, conn: Track, rest: number) {
    const role = conn.conn!.role;
    if (v.look === conn || !role || role === 'main') return;
    if (rest < 4 && v.v < (role === 'stop' ? 0.3 : YIELD_SPEED)) v.look = conn;
  }

  /** Haltlinie der Spur hinter einem Übergang, die noch auf der aktuellen Spur liegt */
  private upstreamStop(v: Vehicle): { exit: Exit; rest: number } | null {
    const t = v.track;
    // auf der Spur vor einem Übergang oder auf dem Übergangsstück selbst:
    // die Haltlinie der nächsten Spur rechtzeitig kennen (kurze Stücke!)
    const passConn = t.lane ? v.exit?.conn : t;
    const c = passConn?.conn;
    if (!passConn || !c || c.node.kind !== 'pass') return null;
    v.nextExit ??= this.pickExit(c.to, v, this.nextIndex(v, c.to));
    const ne = v.nextExit;
    if (!ne) return null;
    const toConnEnd = t.lane ? v.exit!.at - v.s + passConn.length : passConn.length - v.s;
    const rest = toConnEnd + ne.stop - c.entryS;
    return rest < LOOK ? { exit: ne, rest } : null;
  }

  /** Lage der Spur `to` in der Route (nächste Kante), -1 = nicht auf der Route */
  private nextIndex(v: Vehicle, to: Track): number {
    if (!v.route) return -1;
    return v.route[v.ri + 1] === to.lane!.ei ? v.ri + 1 : -1;
  }

  /** Lage (auf der Spur) des hintersten Hecks, das aus einem Fahrweg am Spurende noch zurückragt */
  private tailBack(lane: Track): { pos: number; v: Vehicle } | null {
    let best: { pos: number; v: Vehicle } | null = null;
    for (const o of lane.lane?.outs ?? []) {
      const x = o.conn.vehicles[0];
      // Heck noch an oder vor dem Anfang des Fahrwegs
      if (!x || x.s - x.len >= 1) continue;
      const pos = o.at + x.s - x.len;
      if (!best || pos < best.pos) best = { pos, v: x };
    }
    return best;
  }

  /** Platz hinter dem Knoten bis zur nächsten Haltlinie */
  private roomAfter(v: Vehicle, conn: Track): boolean {
    const target = conn.conn!.to;
    const entry = conn.conn!.entryS;
    const need = v.len + 2.5;
    // schon im Knoten dorthin unterwegs
    let used = 0;
    for (const f of target.feeders ?? []) for (const x of f.vehicles) if (x !== v) used += x.len + 2.5;
    const ghost = this.ghostTail(target);
    if (ghost && ghost.pos >= entry - 1 && ghost.pos - entry < Math.min(need, target.length - entry - 1)) return false;
    // langsames Fahrzeug direkt hinter dem Knoten: kein Platz
    const last = firstFrom(target, entry - 1);
    const tail = last ? null : this.tailBack(target);
    const near = last ? { pos: last.s - last.len, v: last.v } : tail ? { pos: tail.pos, v: tail.v.v } : null;
    if (near && near.v < 3 && near.pos - entry < Math.min(need, Math.max(1, target.length - entry - 1))) return false;
    // freie Länge bis zur nächsten Haltlinie (auch über Übergänge): Länge minus belegter Platz
    let free = 0, cur: Track = target, from = entry, empty = !used, k = this.routeIndex(v, target);
    for (let hop = 0; ; hop++) {
      const outs = cur.lane?.outs ?? [];
      const o = outs[0];
      const pass = !!o && o.conn.conn!.node.kind === 'pass' && hop < 3;
      let end = cur.length;
      if (!pass) for (const x of outs) end = Math.min(end, x.stop);
      let occ = 0;
      for (const x of cur.vehicles) if (x.s > from) occ += Math.min(x.len, x.s - from) + 2.5;
      const t = this.tailBack(cur);
      if (t) occ += cur.length - t.pos;
      if (occ) empty = false;
      free += Math.max(0, end - from) - occ;
      if (free >= used + need) return true;
      // Spur ohne Weiterfahrt: Fahrzeuge verlassen das Netz
      if (cur.lane && !outs.length) return true;
      if (!pass || o.conn.vehicles.length) break;
      free += cur.length - end + o.conn.length;
      from = o.conn.conn!.entryS;
      cur = o.conn.conn!.to;
      if (k >= 0) k = v.route![k + 1] === cur.lane!.ei ? k + 1 : -1;
    }
    if (!empty) return false;
    if (free >= v.len + 1) return true;
    // zu kurz zum Warten: Folgeknoten nicht gesperrt
    if (this.roomDepth) return true;
    const nx = this.exitPeek(cur, v, k);
    if (!nx) return true;
    this.roomDepth++;
    const why = this.blockedBy(v, nx.conn, conn.length + free);
    this.roomDepth--;
    return why !== 'red' && why !== 'ring' && why !== 'room';
  }

  private roomDepth = 0;

  /** Lage der Spur t in der Route ab der aktuellen Kante, -1 = nicht darauf */
  private routeIndex(v: Vehicle, t: Track): number {
    if (!v.route || !t.lane) return -1;
    const ei = t.lane.ei;
    for (let k = Math.max(0, v.ri); k < v.route.length && k <= v.ri + 2; k++) if (v.route[k] === ei) return k;
    return -1;
  }

  /** Ausfahrt der Spur passend zur Route, ohne Zufall */
  private exitPeek(t: Track, v: Vehicle, k: number): Exit | null {
    const outs = t.lane?.outs ?? [];
    const cands = v.route && k >= 0 && k + 1 < v.route.length ? (t.lane!.byNext.get(v.route[k + 1]) ?? outs) : outs;
    return cands.find((x) => v.kind === 'bus' || !x.conn.conn!.to.lane!.bus) ?? cands[0] ?? null;
  }

  /** Fahrzeuge auf der Kreisfahrbahn mit ihrem Winkel erfassen */
  private updateRing() {
    this.onRing.clear();
    if (!this.ringNodes) {
      this.ringNodes = new Map();
      for (const t of this.tracks) if (t.conn?.node.ring) this.ringNodes.set(t.conn.node.id, t.conn.node);
    }
    if (!this.ringNodes.size) return;
    for (const v of this.vehicles) {
      const t = v.track;
      // Ring des Fahrwegs oder gerade verlassen
      const pc = v.prev?.conn;
      const n = t.conn?.node.ring ? t.conn.node : t.lane && pc?.node.ring && pc.to === t && v.s - pc.entryS < v.len + 1 ? pc.node : undefined;
      if (!n?.ring) continue;
      const on = (p: Vec) => Math.abs(Math.hypot(p[0] - n.pos[0], p[1] - n.pos[1]) - n.ring!) <= 1.5;
      const p = pose(t, v.s).p;
      let a: number, len: number;
      if (t.conn && on(p)) (a = Math.atan2(p[1] - n.pos[1], p[0] - n.pos[0])), (len = v.len);
      else if (t.conn && t.conn.ringIn !== undefined && v.s < ringStub(t) + 0.5) {
        // Einfahrender: schon an der Einfahrt sichtbar
        a = t.conn.ringIn;
        len = 0.5;
      } else {
        const r = this.pointBehind(v, v.len - 0.3);
        if (!on(r)) continue;
        // Front draußen: nur Heck zählt
        a = Math.atan2(r[1] - n.pos[1], r[0] - n.pos[0]);
        len = 0;
      }
      let list = this.onRing.get(n.id);
      if (!list) this.onRing.set(n.id, (list = []));
      list.push({ v, a, len });
    }
  }

  /** Kreisverkehr: einfahren, wenn auf dem Ring von links niemand naht und die Einfahrt frei ist */
  private ringFree(v: Vehicle, conn: Track, rest = 0): boolean {
    const c = conn.conn!;
    const R = c.node.ring!;
    if (c.ringIn === undefined) return true;
    // Zeit, bis ich auf dem Ring bin
    const tIn = travelTime(v.v, v.a, ringSpeed(R), Math.max(0, rest) + ringStub(conn));
    // nach langer Wartezeit genügt eine kürzere Lücke (ungeduldige Fahrer)
    const margin = v.waitFrom !== null && this.time - v.waitFrom > 30 ? RING_MARGIN / 2 : RING_MARGIN;
    // Ring fast voll: nicht einfahren (sonst Stillstand im Kreis)
    let occ = v.len + 2;
    for (const o of this.onRing.get(c.node.id) ?? []) if (o.len > 0.5) occ += o.len + 2;
    if (occ > RING_FULL * 2 * Math.PI * R) return false;
    // Fahrzeuge anderer Zufahrten, die gerade einfahren, aber noch nicht auf dem Ring sind
    // (nur Zufahrten kurz vor meiner, deren Fahrzeuge gleich vor mir auf dem Ring sind)
    for (const t of this.nodeConns(c.node.id)) {
      const theirs = t.conn!.ringIn;
      if (t.conn!.from.id === c.from.id || theirs === undefined || ccw(theirs, c.ringIn) * R > 25) continue;
      if (t.vehicles.some((x) => x.s < 6)) return false;
    }
    for (const o of this.onRing.get(c.node.id) ?? []) {
      // von derselben Spur voraus: Folgefahrt regelt den Abstand
      const oc = o.v.track.conn ? o.v.track : o.v.prev?.conn ? o.v.prev : null;
      if (o.v === v || (oc && this.lanesInto(oc)[0] === this.lanesInto(conn)[0])) continue;
      const before = ccw(o.a, c.ringIn) * R; // Strecke, bis es die Einfahrt erreicht
      const after = ccw(c.ringIn, o.a) * R; // schon an der Einfahrt vorbei
      // fährt aus: nur das Heck zählt
      if (!o.len) {
        if (before < 2 || after < 2) return false;
        continue;
      }
      // Kreisverkehr: erreicht die Einfahrt erst nach mir plus Sicherheitszeit, oder ist vorbei
      if (before / Math.max(o.v.v, 2) < tIn + margin || after < o.len + 1) return false;
    }
    return true;
  }

  private nodeConns(id: string): Track[] {
    return this.connsByNode.get(id) ?? [];
  }

  /** Darf das Fahrzeug jetzt in die Kreuzung einfahren? */
  /** Grund, warum das Fahrzeug nicht einfahren darf (null = frei) – auch für die Fehlersuche */
  blockedBy(v: Vehicle, conn: Track, rest: number, spaceOnly = false): string | null {
    const c = conn.conn!;
    const node = c.node;
    // Kreisverkehr: nur einfahren, wenn hinter der Ausfahrt Platz ist (sonst staut der Ring)
    if (node.ring && node.kind === 'junction') {
      if (!spaceOnly && (this.roomHeld(conn) || !this.roomAfter(v, conn))) return 'room';
      return this.ringFree(v, conn, rest) ? null : 'ring';
    }
    // Rot zuerst, sonst blockiert Vorrang andere
    if (!spaceOnly && node.kind === 'junction' && this.signalOf(conn)?.state === 'red') return 'red';
    if (!this.mergeFree(v, conn, rest)) return 'merge';
    // Kreuzung nicht blockieren: nur einfahren, wenn hinter dem Knoten Platz ist
    if (node.kind === 'junction' && !this.roomAfter(v, conn)) return 'room';
    if (node.kind !== 'junction') return null;
    // hinter der Haltlinie zählen nur noch Platz und kreuzender Verkehr (Ampel und Vorfahrt sind geklärt)
    if (spaceOnly) {
      if (this.conflictBusy(conn, v, rest)) return 'busy';
      // Nachzügler bei Rot lassen kreuzende Fahrwege mit Grün zuerst
      return this.signalOf(conn)?.state === 'red' && this.greenAgainst(conn) ? 'busy' : null;
    }
    // Platz hinter dem Knoten bekommt zuerst, wer schon lange darauf wartet (Reißverschluss)
    if (this.roomHeld(conn)) return 'room';
    const sig = this.signalOf(conn);
    if (sig) {
      const signal = sig.state;
      if (signal === 'red') return 'red';
      // Linksabbieger, die bei Grün auf eine Lücke gewartet haben, räumen bei Gelb die Kreuzung
      if (signal === 'amber' && c.turn === 'left' && v.waitFrom !== null && rest < 4) return this.conflictBusy(conn, v, rest) ? 'busy' : null;
      // bei Gelb nur weiter, wenn Anhalten nicht mehr möglich
      if (signal === 'amber' && rest > (v.v * v.v) / (2 * B) + 1) return 'amber';
      // Linksabbieger lassen den Gegenverkehr durch (im Knoten und gleich ankommend) — außer geschützt
      if (c.prio && !sig.prot && this.mustYield(v, conn, rest)) return 'oncoming';
      if (c.turn === 'left' && !sig.prot && this.oncomingWaiting(conn)) return 'oncoming';
      if (this.heldAgainst(conn)) return 'busy';
      return this.conflictBusy(conn, v, rest) ? 'busy' : null;
    }
    // Stopp: an der Linie anhalten; Vorfahrt achten: langsam heranfahren
    if ((c.role === 'stop' || c.role === 'yield') && v.look !== conn) return c.role;
    // Zeitlücke im bevorrechtigten Verkehr
    if (c.prio && this.mustYield(v, conn, rest)) return 'yield';
    // sonst: einfahren, wenn kein Fahrzeug auf einem kreuzenden Weg den Konfliktpunkt noch vor sich hat
    const hold = this.holds.get('n:' + node.id);
    if (hold && hold.by !== this.laneOf(conn) && this.time < hold.until && c.rank >= hold.rank) return 'busy';
    return this.conflictBusy(conn, v, rest) ? 'busy' : null;
  }

  /** Bevorrechtigtes Fahrzeug käme an den Konfliktpunkt, bevor ich dort bin (plus Sicherheitszeit) */
  private mustYield(v: Vehicle, conn: Track, rest: number): boolean {
    const c = conn.conn!;
    // im Knoten so schnell wie beim Abbiegen
    const vmax = Math.min(v.v0, c.vmax);
    // nach langem Warten genügen kürzere Lücken (ungeduldige Fahrer), zuletzt drängt man sich hinein
    const wait = v.waitFrom === null ? 0 : this.time - v.waitFrom;
    if (wait > 90) return false;
    const margin = c.margin - Math.max(0, Math.min(2, (wait - 30) / 30));
    const near = wait > 60 || c.prog ? 0 : NEAR;
    for (const p of c.prio!) {
      // Ampel: nur Fahrwege, die gerade nicht Rot haben
      if (p.other.conn!.prog && this.signalOf(p.other)?.state === 'red') continue;
      const clear = travelTime(v.v, v.a, vmax, Math.max(0, rest) + p.mine) + margin;
      if (this.arrivesWithin(p.other, p.theirs, clear, near)) return true;
    }
    return false;
  }

  /** Erreicht ein Fahrzeug Stelle `at` auf Fahrweg t binnen tg Sekunden (auf dem Fahrweg, der Zufahrt oder davor)? */
  private arrivesWithin(t: Track, at: number, tg: number, near = NEAR): boolean {
    // schon im Knoten, Punkt noch vor sich
    for (const u of t.vehicles) if (u.s < at) return true;
    const target = t.conn!.to.lane?.ei ?? -1;
    for (const lane of this.lanesInto(t)) {
      const ex = lane.lane!.outs.find((o) => o.conn === t);
      if (!ex && lane.lane) continue;
      const base = (ex ? ex.at : lane.length) + at;
      for (const u of lane.vehicles) {
        if (u.exit?.conn !== t || u.s > base) continue;
        // wartet selbst auf Platz oder Grün
        if (u.v < 0.5 && (u.why === 'room' || u.why === 'red' || u.why === 'amber')) continue;
        // nah an der Kreuzung (auch wenn es gerade bremst) oder bald dort
        if (base - u.s < near || timeTo(u, base - u.s) < tg) return true;
      }
      // davor: Fahrzeuge, deren Weg über diese Spur auf t führt
      if (base < tg * 17 && this.upstreamWithin(lane, base, target, tg, 0)) return true;
    }
    return false;
  }

  /** Fahrzeuge stromauf von `lane` (Abstand base vom Spuranfang bis zum Punkt), Weg führt auf Kante target */
  private upstreamWithin(lane: Track, base: number, target: number, tg: number, hop: number): boolean {
    for (const f of lane.feeders ?? []) {
      const into = f.length + base - f.conn!.entryS;
      for (const u of f.vehicles) if (onWay(u, target, hop + 2) && timeTo(u, into - u.s) < tg) return true;
      for (const up of this.lanesInto(f)) {
        const ex = up.lane!.outs.find((o) => o.conn === f);
        if (!ex) continue;
        const d0 = ex.at + into;
        for (const u of up.vehicles) if (u.exit?.conn === f && onWay(u, target, hop + 2) && timeTo(u, d0 - u.s) < tg) return true;
        if (hop < 1 && d0 < tg * 17) if (this.upstreamWithin(up, d0, target, tg, hop + 1)) return true;
      }
    }
    return false;
  }

  /**
   * Konfliktpunkte: Stellen, an denen sich zwei Fahrwege im selben Knoten so nahe kommen, dass
   * Fahrzeuge zusammenstoßen würden. Ausgenommen sind Wege von derselben Spur (Folgen) und auf
   * dieselbe Spur (Einfädeln) — die regeln Folgefahrt bzw. Einfädeln.
   */
  private findConflicts() {
    const byNode = new Map<string, Track[]>();
    for (const t of this.tracks) if (t.conn) (byNode.get(t.conn.node.id) ?? byNode.set(t.conn.node.id, []).get(t.conn.node.id)!).push(t);
    const sample = (t: Track) => {
      const out: { p: Vec; s: number }[] = [];
      for (let s = 0; s <= t.length; s += 1) out.push({ p: pose(t, s).p, s });
      return out;
    };
    /** Rasterweite: Abstände bis 4 m liegen in den 3 × 3 Nachbarzellen */
    const CELL = 4;
    for (const list of byNode.values()) {
      const samples = new Map(list.map((t) => [t, sample(t)]));
      const boxes = new Map<Track, [number, number, number, number]>();
      /** je Fahrweg: Punkte nach Zellen (dicht, ab Zelle c0/r0, nx × ny) */
      const grids = new Map<Track, { box: [number, number, number, number]; c0: number; r0: number; nx: number; ny: number; cells: number[][] }>();
      for (const [t, pts] of samples) {
        const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
        for (const { p } of pts) {
          box[0] = Math.min(box[0], p[0]);
          box[1] = Math.min(box[1], p[1]);
          box[2] = Math.max(box[2], p[0]);
          box[3] = Math.max(box[3], p[1]);
        }
        const c0 = Math.floor(box[0] / CELL), r0 = Math.floor(box[1] / CELL);
        const nx = Math.max(1, Math.floor(box[2] / CELL) - c0 + 1), ny = Math.max(1, Math.floor(box[3] / CELL) - r0 + 1);
        const cells: number[][] = Array.from({ length: nx * ny }, () => []);
        pts.forEach(({ p }, k) => cells[(Math.floor(p[0] / CELL) - c0) * ny + Math.floor(p[1] / CELL) - r0]?.push(k));
        boxes.set(t, box);
        grids.set(t, { box, c0, r0, nx, ny, cells });
      }
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const X = list[i], Y = list[j];
          if (X.conn!.to === Y.conn!.to) continue;
          const sx = samples.get(X)!, sy = samples.get(Y)!;
          // gleiche Startspur: erst dort, wo sich die Wege wieder treffen (nach dem Auseinanderlaufen)
          const sameStart = this.laneOfConn.get(X)?.[0] === this.laneOfConn.get(Y)?.[0] && Math.hypot(sx[0].p[0] - sy[0].p[0], sx[0].p[1] - sy[0].p[1]) < 0.5;
          let hit: [number, number] | null = null, apart = !sameStart;
          if (sameStart) {
            // gemeinsamer Anfang: bis dorthin, wo die Wege auseinander sind
            let split = 0;
            for (let k = 0; k < Math.min(sx.length, sy.length); k++) {
              split = sx[k].s;
              if (Math.hypot(sx[k].p[0] - sy[k].p[0], sx[k].p[1] - sy[k].p[1]) > 2.6) break;
            }
            (X.siblings ??= []).push({ other: Y, split });
            (Y.siblings ??= []).push({ other: X, split });
          }
          // jede Kreuzungsstelle, auch eine zweite
          let inZone = false;
          if (!sameStart) {
            // gleiches Ergebnis wie unten, aber nur Nachbarn aus dem Raster statt aller Punkte
            const gy = grids.get(Y)!, bx = boxes.get(X)!, by = gy.box;
            if (by[0] - bx[2] >= 2.2 || bx[0] - by[2] >= 2.2 || by[1] - bx[3] >= 2.2 || bx[1] - by[3] >= 2.2) continue;
            for (const a of sx) {
              const ci = Math.floor(a.p[0] / CELL) - gy.c0, cj = Math.floor(a.p[1] / CELL) - gy.r0;
              let first = -1, near = false;
              for (let di = ci - 1; di <= ci + 1; di++)
                for (let dj = cj - 1; dj <= cj + 1; dj++) {
                  if (di < 0 || dj < 0 || di >= gy.nx || dj >= gy.ny) continue;
                  for (const k of gy.cells[di * gy.ny + dj]) {
                    const b = sy[k];
                    const d = Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]);
                    if (d <= 4) near = true;
                    if (d < 2.2 && (first < 0 || k < first)) first = k;
                  }
                }
              const hitB = first >= 0 ? sy[first] : null;
              if (hitB && !inZone) {
                (X.conflicts ??= []).push({ other: Y, mine: a.s, theirs: hitB.s });
                (Y.conflicts ??= []).push({ other: X, mine: hitB.s, theirs: a.s });
              }
              if (hitB) inZone = true;
              else if (!near) inZone = false;
            }
            continue;
          }
          for (const a of sx) {
            hit = null;
            let near = Infinity;
            for (const b of sy) {
              const d = Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]);
              if (sameStart && !apart && d > 2.6) apart = true;
              if (apart) near = Math.min(near, d);
              if (apart && d < 2.2 && !hit) hit = [a.s, b.s];
            }
            if (hit && !inZone) {
              (X.conflicts ??= []).push({ other: Y, mine: hit[0], theirs: hit[1] });
              (Y.conflicts ??= []).push({ other: X, mine: hit[1], theirs: hit[0] });
            }
            if (hit) inZone = true;
            else if (near > 4) inZone = false;
          }
        }
    }
  }

  /** letzte Bewegung eines Fahrzeugs im Knoten (Erkennung gegenseitiger Blockaden) */
  private nodeMoved = new Map<string, number>();

  /**
   * Ein Fahrzeug auf einem kreuzenden Fahrweg hat den Konfliktpunkt noch nicht ganz passiert.
   * Ausnahme gegenseitige Blockade: steht der Knoten still und das Fahrzeug dort wartet seinerseits
   * auf meinen Fahrweg (es steht vor dem Konfliktpunkt, ich wäre vor ihm dort), darf ich fahren —
   * aber nur, wenn mein eigener Weg bis hinter den Konfliktpunkt frei ist.
   */
  private conflictBusy(conn: Track, me?: Vehicle, rest = 0): boolean {
    const c = conn.conn!;
    const still = this.time - (this.nodeMoved.get(c.node.id) ?? 0) > 8;
    const vmax = me ? Math.min(me.v0, c.vmax) : 0;
    for (const cf of conn.conflicts ?? []) {
      const tMe = me ? travelTime(me.v, me.a, vmax, Math.max(0, rest) + cf.mine) : 0;
      if (
        this.anyOnConn(cf.other, (u, s) => {
          if (s - u.len >= cf.theirs + 1) return false;
          // noch weit weg, vorher geräumt: stört nicht
          if (me) {
            const far = cf.theirs - 2.5 - s;
            if (far > 0 && travelTime(u.v, u.a, u.v0, far) > travelTime(me.v, me.a, Math.min(vmax, 8), Math.max(0, rest) + cf.mine + me.len + 4.5) + 2) return false;
          }
          // steht weit vor dem Konfliktpunkt im Stau: wartet, kommt nicht in meinen Weg
          if (still && me && u.v < 0.1 && cf.theirs - s > 3 && this.pathClear(conn, cf.mine)) return false;
          if (!me || u.v < 2 || rest < 3) return true;
          // fährt zügig und hat den Punkt lange geräumt, bevor ich dort bin
          return !(tMe > 3 && timeTo(u, cf.theirs + 1 + u.len - s) < tMe - 1.5);
        })
      )
        return true;
    }
    return false;
  }

  /** Fahrzeug auf dem Fahrweg (auch hineinragendes Heck) erfüllt f */
  private anyOnConn(t: Track, f: (u: Vehicle, s: number) => boolean): boolean {
    for (const u of t.vehicles) if (f(u, u.s)) return true;
    const c = t.conn;
    if (!c) return false;
    for (const u of c.to.vehicles) {
      const into = u.s - c.entryS;
      if (into > 25) break;
      // nur langsame, schnelle sind gleich draußen
      if (u.prev === t && into < u.len && u.v < 3 && f(u, t.length + into)) return true;
    }
    return false;
  }

  /** Mein Fahrweg ist bis hinter s frei (niemand darauf steht davor) */
  private pathClear(conn: Track, s: number): boolean {
    for (const x of conn.vehicles) if (x.s - x.len < s + 2) return false;
    return true;
  }

  /** Linksabbieger: Gegenverkehr wartet vorn und darf fahren */
  private oncomingWaiting(conn: Track): boolean {
    for (const cf of conn.conflicts ?? []) {
      if (cf.other.conn!.turn === 'left') continue;
      for (const lane of this.lanesInto(cf.other)) {
        const u = lane.vehicles[lane.vehicles.length - 1];
        if (u && u.exit?.conn === cf.other && u.v <= 1 && u.exit.stop - u.s < 5 && this.blockedBy(u, cf.other, u.exit.stop - u.s) === null) return true;
      }
    }
    return false;
  }

  /** Kreuzender Fahrweg hat Grün und ein Fahrzeug steht davor oder kommt gleich */
  private greenAgainst(conn: Track): boolean {
    for (const cf of conn.conflicts ?? []) {
      if (this.signalOf(cf.other)?.state !== 'green') continue;
      for (const lane of this.lanesInto(cf.other)) {
        const u = lane.vehicles[lane.vehicles.length - 1];
        if (u && u.exit?.conn === cf.other && u.cleared !== u.exit && u.exit.stop - u.s < 25) return true;
      }
    }
    return false;
  }

  /** Ampel: kreuzender Fahrweg wartet länger */
  private heldAgainst(conn: Track): boolean {
    const own = this.holds.get('g:' + conn.id);
    const mine = own && this.time < own.until ? own.since : Infinity;
    const rank = conn.conn!.rank;
    for (const cf of conn.conflicts ?? []) {
      const h = this.holds.get('g:' + cf.other.id);
      // nur unter Gleichrangigen (sonst Zeitlücke)
      if (h && this.time < h.until && h.since < mine && h.rank === rank) return true;
    }
    return false;
  }

  /** Platz hinter dem Knoten ist für eine andere Spur reserviert */
  private roomHeld(conn: Track): boolean {
    const h = this.holds.get('r:' + conn.conn!.to.id);
    return !!h && h.by !== this.laneOf(conn) && this.time < h.until;
  }

  /** Spur, von der ein Fahrweg ausgeht */
  private laneOf(conn: Track): string {
    return this.laneOfConn.get(conn)?.[0]?.id ?? conn.conn!.from.id;
  }

  private laneOfConn = new Map<Track, Track[]>();
  private lanesInto(conn: Track): Track[] {
    return this.laneOfConn.get(conn) ?? [];
  }

  /** Strecke wechseln, wenn das Ende erreicht ist */
  private advance(v: Vehicle) {
    for (let guard = 0; guard < 4; guard++) {
      const t = v.track;
      if (t.lane) {
        // Ziel mitten auf der Kante erreicht
        if (v.destS >= 0 && v.route && v.ri === v.route.length - 1 && v.s >= v.destS - 0.5) return this.remove(v, true);
        const end = v.exit ? v.exit.at : t.length;
        if (v.s < end) return;
        if (!v.exit) return this.remove(v, true);
        const why = v.cleared === v.exit ? this.blockedBy(v, v.exit.conn, 0, true) : this.blockedBy(v, v.exit.conn, 0);
        // über der Linie und zu schnell zum Anhalten: weiter statt Sprung auf 0
        if (why && !(v.v >= 3 && v.cleared === v.exit && LATE_AFTER.has(why) && !this.mergeStuck(v, v.exit.conn, why))) {
          // Einfahrt gesperrt: an der Haltelinie stehen bleiben
          v.s = end - 0.01;
          v.v = 0;
          return;
        }
        // Überhang begrenzen: nie über die nächste Haltelinie hinweg schieben (sehr nahe Knoten)
        // (bei vorgezogenem Kreuzungsrand ist der Abstand bauartbedingt und bleibt erhalten)
        const rest = end < 0 ? v.s - end : Math.min(v.s - end, 1);
        if (v.route && v.ri + 1 < v.route.length && v.exit.to !== v.route[v.ri + 1]) this.counters.wrongLane++;
        this.move(v, v.exit.conn, rest);
        v.stopped = false;
      } else {
        if (v.s < t.length) return;
        const rest = Math.min(v.s - t.length, 1);
        const to = t.conn!.to;
        this.move(v, to, t.conn!.entryS + rest);
        this.enterEdge(v, to);
        v.exit = v.nextExit ?? this.pickExit(to, v, v.ri);
        v.nextExit = null;
      }
    }
  }

  /** Neue Kante erreicht: Fahrzeit messen, Route fortschreiben oder neu planen */
  private enterEdge(v: Vehicle, to: Track) {
    const ei = to.lane!.ei;
    const prev = v.route && v.ri >= 0 ? v.route[v.ri] : -1;
    if (prev >= 0 && v.kind !== 'bike' && v.kind !== 'tram') {
      this.ttSum[prev] += this.time - v.edgeT;
      this.ttN[prev]++;
    }
    v.edgeT = this.time;
    v.v0 = Math.min(PARAMS[v.kind].vmax, to.lane!.edge.speed) * v.vf;
    if (!v.route) return;
    if (v.route[v.ri + 1] === ei) v.ri++;
    else if ((this.counters.detours++, !this.replan(v, ei))) {
      v.route = null;
      v.ri = -1;
    }
  }

  private move(v: Vehicle, to: Track, s: number) {
    const from = v.track.vehicles;
    from.splice(v.i, 1);
    for (let i = v.i; i < from.length; i++) from[i].i = i;
    v.prev = v.track;
    v.track = to;
    v.s = s;
    v.waitFrom = null;
    v.roomFrom = null;
    // Freigabe für eine vorgezogene Haltlinie gilt über den Übergang hinweg
    if (!v.nextExit || v.cleared !== v.nextExit) {
      if (!(to.lane && v.cleared && to.lane.outs.includes(v.cleared))) v.cleared = null;
    }
    // eingefahren: reservierter Vorrang ist eingelöst
    const c = to.conn;
    if (c) {
      this.holds.delete('g:' + to.id);
      const a = c.prog && this.autoSig.get(c.node.id);
      if (a) a.served.set(c.from.id, (a.served.get(c.from.id) ?? 0) + 1);
      const hn = this.holds.get('n:' + c.node.id);
      if (hn?.by === this.laneOf(to)) this.holds.delete('n:' + c.node.id);
      const hr = this.holds.get('r:' + c.to.id);
      if (hr?.by === this.laneOf(to)) this.holds.delete('r:' + c.to.id);
      const hm = this.holds.get('m:' + c.to.id);
      if (hm?.by === to.id) this.holds.delete('m:' + c.to.id);
    }
    v.i = to.vehicles.length;
    to.vehicles.push(v);
  }

  private remove(v: Vehicle, arrived: boolean) {
    if (v.lcFrom) this.dropGhost(v);
    const list = v.track.vehicles;
    list.splice(v.i, 1);
    for (let i = v.i; i < list.length; i++) list[i].i = i;
    const all = this.vehicles;
    const last = all.pop()!;
    if (last !== v) {
      all[v.k] = last;
      last.k = v.k;
    }
    if (arrived) {
      this.arrived++;
      if (v.dest >= 0) v.track.lane?.ei === v.dest ? this.counters.atDest++ : this.counters.offDest++;
      const tt = this.time - v.born;
      this.travel += tt;
      if (v.kind !== 'bike' && v.kind !== 'tram' && v.free > 0) this.recent.push({ t: this.time, delay: Math.max(0, tt - v.free) });
      else this.recent.push({ t: this.time, delay: -1 });
      // Messlauf: nur geplante Kfz-Fahrten
      const r = this.rec;
      if (r && isKfz(v.kind) && (v.dest >= 0 || !this.cfg.routing)) {
        r.trips++;
        r.travel += tt;
        if (v.free > 0) (r.delay += Math.max(0, tt - v.free)), r.delayN++;
      }
    }
  }

  // ---- Messung -----------------------------------------------------------------

  /** Verkehrslage je Kante, Rückstau, Fahrzeitschätzung für die Wegewahl; Verlauf je Minute */
  private measure() {
    this.lastMetrics = this.time;
    const { level, queue, count } = this.metrics;
    const E = this.net.edges.length;
    for (let e = 0; e < E; e++) {
      let n = 0, sv = 0, q = 0, occ = 0, cap = 0;
      for (const t of this.edgeLanes[e]) {
        const a = t.vehicles;
        if (t.lane!.lane.cls === 'car') cap += t.length;
        if (!a.length) continue;
        n += a.length;
        for (const x of a) (sv += x.v), (occ += x.len + 2);
        // Rückstau: zusammenhängend stehende Fahrzeuge ab dem vordersten
        const front = a[a.length - 1];
        const stopAt = front.exit ? front.exit.stop : t.length;
        if (front.v < 1.5 && stopAt - front.s < 15) {
          let tail = front.s - front.len;
          for (let i = a.length - 2; i >= 0; i--) {
            const x = a[i];
            if (x.v > 2 || tail - x.s > 12) break;
            tail = x.s - x.len;
          }
          q = Math.max(q, stopAt - tail);
        }
      }
      count[e] = n;
      queue[e] = q;
      if (this.rec) {
        if (q > this.rec.qMax[e]) this.rec.qMax[e] = q;
        this.rec.qSum[e] += q;
      }
      const ref = this.edgeSpeed[e];
      // langsam und dicht = rot; zwei Wagen an der Ampel färben die Strecke nicht
      const slow = n ? 1 - Math.min(1, sv / n / Math.max(ref * 0.85, 1)) : 0;
      level[e] = 1 - slow * Math.min(1, (occ / Math.max(cap, 1)) * 2.5);
      // Fahrzeitschätzung: gemessene Durchfahrten, dazu der aktuelle Stau
      const len = this.edgeLanes[e][0]?.length ?? 0;
      const meas = this.ttN[e] ? this.ttSum[e] / this.ttN[e] : this.freeTT[e];
      const jam = n && sv / n < 2 ? len / Math.max(sv / n, 0.5) : 0;
      const target = Math.min(600, Math.max(this.freeTT[e], meas, jam + q / 7 * 2));
      this.cost[e] = this.cost[e] * 0.8 + target * 0.2;
      if (this.ttN[e] > 20) (this.ttSum[e] /= 2), (this.ttN[e] /= 2);
      else if (!n && this.ttN[e]) (this.ttSum[e] *= 0.9), (this.ttN[e] *= 0.9);
    }
    if (this.rec) this.rec.qN++;
    // Neuplanung im Stau: wer lange steht, sucht einen anderen Weg
    if (this.cfg.routing)
      for (const v of this.vehicles) {
        if (!v.route || !v.track.lane || v.cleared || v.replanAt > this.time || v.v > 1) continue;
        v.replanAt = this.time + 30 + this.rnd() * 30;
        if (v.waitFrom === null && v.track.vehicles.length - v.i < 4) continue;
        const ei = v.track.lane.ei;
        const old = v.route, oldRi = v.ri;
        let oldCost = 0;
        for (let j = oldRi; j < old.length; j++) oldCost += this.cost[old[j]];
        if (!this.replan(v, ei)) {
          v.route = old;
          v.ri = oldRi;
          continue;
        }
        let nc = 0;
        for (const e of v.route!) nc += this.cost[e];
        // nur wechseln, wenn deutlich schneller
        if (nc > oldCost * 0.85 - 10) {
          v.route = old;
          v.ri = oldRi;
        } else {
          this.counters.replans++;
          if (!v.cleared) v.exit = this.pickExit(v.track, v, v.ri);
        }
      }
    // Verlauf
    while (this.recentHead < this.recent.length && this.recent[this.recentHead].t < this.time - 900) this.recentHead++;
    if (this.recentHead > 2000) (this.recent = this.recent.slice(this.recentHead)), (this.recentHead = 0);
    if (this.time - this.lastSeries >= 60) {
      this.lastSeries = this.time;
      const s = this.stats();
      this.series.push({ clock: s.clock, vehicles: s.vehicles, speed: s.meanSpeed * 3.6, throughput: s.throughput, delay: s.meanDelay });
      if (this.series.length > 24 * 60) this.series.shift();
    }
  }

  /** Lage eines Fahrzeugs (Mitte) und Fahrtrichtung */
  vehiclePose(v: Vehicle): { p: Vec; h: Vec } {
    this.displayPose(v);
    return { p: [v.cx, v.cy], h: [v.hx, v.hy] };
  }

  /** Zufahrten mit aktueller Nachfrage */
  entries(): EntryInfo[] {
    return this.sources.map((s) => ({
      id: s.id,
      key: s.node.key,
      pos: s.node.pos,
      inLanes: s.lanes.length,
      outLanes: s.outLanes,
      roadId: (s.lanes[0] ?? s.extra[0]?.lane)?.lane!.edge.roadId ?? '',
      demand: this.demandOf(s),
      entered: s.entered,
      backlog: s.backlog,
      counted: !!s.counts,
      cls: s.cls,
      clsEst: s.clsEst,
      ...(s.dtv ? { dtv: s.dtv } : {}),
      ...(s.svz ? { svz: s.svz } : {}),
      role: s.role,
      why: s.why,
      source: s.counts ? 'count' : this.peakOf(s).source,
    }));
  }

  stats(): SimStats {
    const n = this.vehicles.length;
    let sv = 0;
    for (const v of this.vehicles) sv += v.v;
    let dsum = 0, dn = 0, arr = 0;
    for (let i = this.recentHead; i < this.recent.length; i++) {
      const r = this.recent[i];
      if (r.t < this.time - 900) continue;
      arr++;
      if (r.delay >= 0) (dsum += r.delay), dn++;
    }
    const win = Math.min(900, Math.max(60, this.time));
    let backlog = 0, demand = 0, maxQueue = 0;
    for (const s of this.sources) (backlog += s.backlog), (demand += s.rate);
    for (const q of this.metrics.queue) maxQueue = Math.max(maxQueue, q);
    return {
      time: this.time,
      clock: this.clock,
      vehicles: n,
      arrived: this.arrived,
      meanSpeed: n ? sv / n : 0,
      meanTravel: this.arrived ? this.travel / this.arrived : 0,
      meanDelay: dn ? dsum / dn : 0,
      throughput: (arr / win) * 3600,
      backlog,
      demand,
      maxQueue,
    };
  }
}

/** Geschwindigkeit auf der Kreisfahrbahn (m/s) */
const ringSpeed = (R: number) => Math.max(4, Math.sqrt(LAT_ACC * R));

/** kleinster Kurvenradius eines Fahrwegs (Sehnen von 4 m) */
function minRadius(t: Track): number {
  let r = Infinity;
  for (let s = 2; s <= t.length - 2; s += 1) {
    const a = pose(t, s - 2).p, b = pose(t, s).p, c = pose(t, s + 2).p;
    const ab = Math.hypot(b[0] - a[0], b[1] - a[1]), bc = Math.hypot(c[0] - b[0], c[1] - b[1]), ca = Math.hypot(a[0] - c[0], a[1] - c[1]);
    const area2 = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    if (area2 > 1e-6) r = Math.min(r, (ab * bc * ca) / (2 * area2));
  }
  return r;
}

/** Zeit für Strecke d ab Geschwindigkeit v, beschleunigt mit a bis vmax */
function travelTime(v: number, a: number, vmax: number, d: number): number {
  vmax = Math.max(vmax, 1);
  v = Math.min(v, vmax);
  const ta = (vmax - v) / a;
  const da = v * ta + 0.5 * a * ta * ta;
  if (d <= da) return (Math.sqrt(v * v + 2 * a * d) - v) / a;
  return ta + (d - da) / vmax;
}

/** Zeit bis zur Strecke d: beschleunigt bis zur Wunschgeschwindigkeit */
function timeTo(u: Vehicle, d: number): number {
  return travelTime(u.v, u.a * 0.8, u.v0, d);
}

/** Weg des Fahrzeugs führt in k Kanten auf Kante target (ohne Weg: ja) */
function onWay(u: Vehicle, target: number, k: number): boolean {
  if (!u.route || target < 0) return true;
  const i = u.ri + k;
  return i < u.route.length ? u.route[i] === target : false;
}

/** erstes Fahrzeug einer Strecke ab Lage s (Liste ist nach Lage sortiert) */
/** langsames Fahrzeug, das über der Einmündung bei s steht (vorn schon davor oder knapp dahinter) */
function stuckAt(t: Track, s: number): Vehicle | undefined {
  for (const x of t.vehicles) if (x.v < 3 && x.s > s - 6 && x.s < s - 1 && x.s - x.len < s + 2) return x;
  return undefined;
}

function firstFrom(t: Track | undefined, s: number): Vehicle | undefined {
  if (!t) return undefined;
  const a = t.vehicles;
  for (let i = 0; i < a.length; i++) if (a[i].s >= s) return a[i];
  return undefined;
}

/** Länge der Einfahrt bis zur Kreisfahrbahn */
function ringStub(t: Track): number {
  return t.pts.length > 1 ? Math.hypot(t.pts[1][0] - t.pts[0][0], t.pts[1][1] - t.pts[0][1]) : 0;
}

/** Winkel von a bis b gegen den Uhrzeigersinn, 0 … 2π */
function ccw(a: number, b: number): number {
  let d = b - a;
  while (d < 0) d += 2 * Math.PI;
  while (d >= 2 * Math.PI) d -= 2 * Math.PI;
  return d;
}

/** kleiner, reproduzierbarer Zufallsgenerator */
export function mulberry(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
