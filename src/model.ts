export type LngLat = [number, number];

export type StripType =
  | 'drive'
  | 'bus'
  | 'bike'
  | 'parking'
  | 'sidewalk'
  | 'green'
  | 'median'
  | 'tram';

/** Linie an der rechten Kante eines Streifens (zum nächsten Streifen hin). */
export type LineStyle = 'auto' | 'none' | 'dashed' | 'solid' | 'wide';

export interface Strip {
  id: string;
  type: StripType;
  /** Breite in Metern */
  width: number;
  /** 1 = in Zeichenrichtung, -1 = entgegen */
  dir: 1 | -1;
  lineRight: LineStyle;
  /** Bepflanzung von Grünstreifen und Mittelinseln */
  planting?: Planting;
  /** Abbiegepfeile vor der Kreuzung (Fahrstreifen) */
  turn?: Turn;
  /** Parkwinkel: 0 = längs, 45 = schräg, 90 = senkrecht */
  parkAngle?: 0 | 45 | 90;
  /** Schrift auf der Fahrbahn, z. B. „30“, „TAXI“ */
  text?: string;
}

export type Planting = 'lawn' | 'trees' | 'bushes' | 'flowers' | 'mixed';

export const PLANTING_LABELS: Record<Planting, string> = {
  trees: 'Bäume',
  mixed: 'Bäume + Büsche',
  bushes: 'Büsche',
  flowers: 'Blumen',
  lawn: 'Rasen',
};

export interface Road {
  id: string;
  name: string;
  /** Mittellinie in Zeichenrichtung */
  points: LngLat[];
  /** Querschnitt von links nach rechts (in Zeichenrichtung gesehen) — gilt ab Punkt 0 */
  profile: Strip[];
  /** weitere Abschnitte: ab Stützpunkt `index` gilt `profile` (aufsteigend sortiert) */
  sections?: Section[];
  smooth: boolean;
  /** zulässige Höchstgeschwindigkeit (km/h) — Schilder an Anfang und Ende */
  speed?: number;
  /** Herkunft aus OpenStreetMap: Knoten-IDs der Enden und Wege (Import, Kacheln) */
  osm?: { a?: number; b?: number; ways?: number[] };
  /** Knoten-IDs an Anfang und Ende (abgeleitete Straßen; fehlt = freie Enden, z. B. Vorschau) */
  nodes?: { a: string; b: string };
  /** Bauwerke (Brücke, Tunnel) zwischen Stützpunkten, aufsteigend */
  structures?: RoadStructure[];
  /** Form freier Enden (fehlt = rund) */
  caps?: { a?: EndCap; b?: EndCap };
  /** Poller: Lage und gesperrter Abschnitt */
  filters?: { p: LngLat; section: number }[];
  /** Querungs- bzw. Mittelinseln auf der Fahrbahnmitte (Spuren unverändert) */
  islands?: { p: LngLat; section: number }[];
  /** Straßenart (OSM-Klasse); fehlt = aus dem Querschnitt geschätzt */
  cls?: RoadClass;
  /** durchschnittlicher täglicher Verkehr (Kfz/24 h, beide Richtungen; Richtungsfahrbahn: ihre) */
  dtv?: number;
  /** Herkunft des DTV: Zählstelle der Straßenverkehrszählung BW */
  svz?: string;
  /** Straßennummer aus OSM (ref, z. B. „B 14;B 27“) */
  ref?: string;
  /** offene Enden: am Rand abgeschnitten, Rolle von Hand */
  ends?: { a?: EndMark; b?: EndMark };
}

/** Straßenart nach OSM highway=… (Verbindungsrampen wie ihre Klasse) */
export type RoadClass = 'motorway' | 'trunk' | 'primary' | 'secondary' | 'tertiary' | 'unclassified' | 'residential' | 'living_street' | 'service';

/** Rolle eines offenen Endes in der Simulation */
export type EndRole = 'entry' | 'dead';

/** Merkmale eines Straßenendes */
export interface EndMark {
  /** true = beim Import abgeschnitten, false = Weg endet auch in OSM */
  cut?: boolean;
  /** von Hand: Zufahrt oder Sackgasse */
  role?: EndRole;
}

/** Abschluss eines freien Straßenendes */
export type EndCap = 'round' | 'flat' | 'turn';

export const END_CAP_LABELS: Record<EndCap, string> = {
  round: 'Rund',
  flat: 'Gerade',
  turn: 'Wendehammer',
};

// ---- Bauwerke: Brücke, Tunnel, Überdachung --------------------------------

export type StructureKind = 'bridge' | 'tunnel' | 'covered';

/** Bauwerk eines Abschnitts; Ebene wie OSM-layer (Brücke ≥ 1, Tunnel ≤ -1) */
export interface Structure {
  kind: StructureKind;
  layer: number;
}

/** Bauwerk einer Straße zwischen den Stützpunkten from < to */
export interface RoadStructure extends Structure {
  from: number;
  to: number;
}

export const STRUCTURE_LABELS: Record<StructureKind, string> = {
  bridge: 'Brücke',
  tunnel: 'Tunnel',
  covered: 'Überdachung',
};

/** Ebene passend zur Art: Brücke oben, Tunnel unten, Überdachung ebenerdig */
export function normStructure(s: { kind: StructureKind; layer?: number }): Structure {
  const l = Math.round(Number.isFinite(s.layer) ? s.layer! : 0);
  if (s.kind === 'bridge') return { kind: 'bridge', layer: Math.min(5, Math.max(1, l || 1)) };
  if (s.kind === 'tunnel' || l < 0) return { kind: 'tunnel', layer: Math.max(-5, Math.min(-1, l || -1)) };
  return { kind: 'covered', layer: 0 };
}

/** Ebene der Straße zwischen Stützpunkt i und i+1 (0 = Gelände) */
export function levelOf(road: Road, i: number): number {
  for (const s of road.structures ?? []) if (s.from <= i && i + 1 <= s.to) return s.layer;
  return 0;
}

/** Bauwerk der Straße zwischen Stützpunkt i und i+1 */
export function structureOf(road: Road, i: number): RoadStructure | undefined {
  return road.structures?.find((s) => s.from <= i && i + 1 <= s.to);
}

export interface Section {
  index: number;
  profile: Strip[];
  /** Länge der Verziehung zum vorigen Abschnitt (m), sonst automatisch */
  transition?: number;
  /** Grenz-Schlüssel (abgeleitete Straßen: Ereignis im Straßenzug) */
  key?: string;
  /** Index des Querschnitts-Ereignisses im Straßenzug */
  event?: number;
}

export type Turn = 'straight' | 'left' | 'right' | 'left-straight' | 'right-straight' | 'left-right' | 'all';

export const TURN_LABELS: Record<Turn, string> = {
  straight: 'Geradeaus',
  left: 'Links',
  right: 'Rechts',
  'left-straight': 'Links und geradeaus',
  'right-straight': 'Rechts und geradeaus',
  'left-right': 'Links und rechts',
  all: 'Alle Richtungen',
};

// ---- Abschnitte -----------------------------------------------------------

/** Querschnitt, der ab Stützpunkt i gilt */
export function profileAt(road: Road, i: number): Strip[] {
  let p = road.profile;
  for (const s of road.sections ?? []) if (s.index <= i) p = s.profile;
  return p;
}

/** Abschnittsnummer (0 = Anfang) ab Stützpunkt i */
export function sectionAt(road: Road, i: number): number {
  let k = 0;
  (road.sections ?? []).forEach((s, n) => {
    if (s.index <= i) k = n + 1;
  });
  return k;
}

/** Querschnitt von Abschnitt k lesen (0 = Grundquerschnitt) */
export const sectionProfile = (road: Road, k: number) => (k === 0 ? road.profile : road.sections![k - 1].profile);

export interface Project {
  name: string;
  /** abgeleitet aus dem Netz (nur lesen) */
  roads: Road[];
  view?: { center: LngLat; zoom: number };
  basemap?: string;
  /** Markierungsstil: Deutschland (weiß) oder USA (gelbe Mittellinie) */
  markingStyle?: MarkingStyle;
  /**
   * abgeleitet: Streifen-Zuordnung an Verziehungen, „Grenze|Streifen-ID“ → ID des Streifens, in
   * den er übergeht, oder "" = endet bzw. entsteht neu (Grenze = Knoten-ID oder ev:Straßenzug:k)
   */
  stripLinks?: Record<string, string>;
  /** Fahrzeuge, Radfahrer und Fußgänger als Belebung zeigen */
  traffic?: boolean;
  /** abgeleitet: Einstellungen je Knotenpunkt, Schlüssel = Knoten-ID */
  junctions?: Record<string, JunctionSettings>;
  /** feste Kreuzungszugehörigkeit je Knoten (abgeleitet aus dem Netz) */
  groups?: Record<string, NodeGroup>;
  /** Straßennetz mit Knoten-IDs — die Wahrheit */
  net?: import('./core/net').Net;
  /** Verkehrssimulation: Nachfrage, Zufahrten, Gebiete, Signalprogramme */
  sim?: import('./simdemand').SimSettings;
  /** gespeicherte Messläufe */
  runs?: import('./variants').MeasureRun[];
}

export type MarkingStyle = 'de' | 'us';

export type Crossing = 'none' | 'zebra' | 'furt';

export type JunctionKind = 'cross' | 'roundabout' | 'mini';

/** Verkehrsregelung am Knoten */
export type Control = 'none' | 'stoplines' | 'priority' | 'signals' | 'allstop';

/** Regelung einer Zufahrt (Arm); überschreibt die Vorbelegung des Knotens */
export type ArmRole = 'signal' | 'main' | 'yield' | 'stop' | 'rbl' | 'none';
/** Vorfahrt per Schild (für die Simulation) */
export type SignRole = 'main' | 'yield' | 'stop';

export interface JunctionSettings {
  kind: JunctionKind;
  /** Bordsteinradius an den Ecken bzw. Ein-/Ausfahrradius beim Kreisverkehr (m) */
  radius: number;
  /** Eckradius je Ecke nach Straßenart */
  radiusByClass?: boolean;
  /** Querung für alle Arme (einzelne Arme können abweichen) */
  crossing: Crossing;
  /** Querung je Arm, Schlüssel = Arm-ID (`Straßenzug:a|b`) */
  armCrossing?: Record<string, Crossing>;
  bikeCrossing: boolean;
  /** veraltet: früher „Haltlinien an/aus“, wird zu control übersetzt */
  stopLines: boolean;
  control?: Control;
  /** Regelung je Arm (fehlt = Vorbelegung aus control) */
  roles?: Record<string, ArmRole>;
  /** Haltlinie je Arm: Abstand vom Knoten (m), aus OSM oder gezogen */
  stopAt?: Record<string, number>;
  /** Kreuzungsanlage: allein lassen bzw. mit Nachbarn zusammenfassen */
  anlage?: 'solo' | 'join';
  /** Spurverbindungen: Zufahrtsstreifen-ID → Ausfahrtsstreifen-IDs (sonst automatisch) */
  connections?: Record<string, string[]>;
  /** Abbiegeleitlinien (gestrichelt) in der Kreuzung zeichnen */
  guides?: boolean;
  /** Kreisverkehr: Außenradius der Kreisfahrbahn (m) */
  rbRadius: number;
  /** Kreisverkehr: Breite der Kreisfahrbahn (m) */
  rbLane: number;
  /** Kreisverkehr: Fahrstreifen im Kreis */
  rbLanes?: 1 | 2;
  /** Durchgangsknoten mit Querschnittswechsel: Länge der Verziehung (m) */
  transition?: number;
  /** Fahrweg-Kreuzung (Prototyp): steht gleich an allen Knoten der Kreuzung */
  fahrweg?: FahrwegSettings;
}

/** Regelung eines Fahrwegs */
export type FahrwegRule = 'signal' | 'main' | 'yield' | 'stop' | 'none';

export const FAHRWEG_RULE_LABELS: Record<FahrwegRule, string> = {
  signal: 'Ampel',
  main: 'Vorfahrt',
  yield: 'Vorfahrt gewähren',
  stop: 'Stopp',
  none: 'Keine Regelung',
};

/**
 * Verschobenes Stück: Lage als Anteil 0…1 des Fahrwegs, Versatz (m, Ost/Nord), Übergang (m) und
 * Plateau (m, halbe Länge, auf der der volle Versatz gilt; fehlt = weicher Buckel)
 */
export interface FahrwegBend {
  at: number;
  dx: number;
  dy: number;
  reach: number;
  flat?: number;
}

/** Einstellungen einer Fahrbeziehung (alle ihre Spuren) */
export interface FahrwegMove {
  bends?: FahrwegBend[];
  rule?: FahrwegRule;
  /** eigene Haltlinie (sonst gemeinsam mit den Fahrbeziehungen derselben Zufahrt und Regel) */
  ownStop?: boolean;
  /** eigene Haltlinie: Lage als Anteil 0…1 des Fahrwegs */
  stop?: number;
}

/** Fahrweg-Kreuzung: Darstellung aus den Fahrwegen, Bearbeitung je Fahrbeziehung */
export interface FahrwegSettings {
  on: boolean;
  /** Kreuzung ohne Ampel: Ampeln der Fahrwege gelten nicht */
  noSignals?: boolean;
  /** je Fahrbeziehung, Schlüssel „Zufahrtsarm>Ausfahrtsarm“ */
  moves?: Record<string, FahrwegMove>;
  /** gemeinsame Haltlinie je Zufahrt und Regel (Schlüssel „Zufahrtsarm#Regel“): Abstand vor dem Ende der Zufahrt (m) */
  stops?: Record<string, number>;
}

export const defaultJunction = (): JunctionSettings => ({
  kind: 'cross',
  radius: 6,
  crossing: 'none',
  bikeCrossing: true,
  stopLines: true,
  control: 'stoplines',
  rbRadius: 15,
  rbLane: 6.5,
  rbLanes: 1,
});

/** effektive Regelung — ältere Projekte kennen nur stopLines */
export const controlOf = (st: JunctionSettings): Control => st.control ?? (st.stopLines ? 'stoplines' : 'none');

export const CONTROL_LABELS: Record<Control, string> = {
  none: 'Rechts vor links',
  stoplines: 'Haltlinien',
  priority: 'Vorfahrt per Schild',
  signals: 'Ampel',
  allstop: 'Stopp an allen Zufahrten',
};

export const ROLE_LABELS: Record<ArmRole, string> = {
  signal: 'Ampel',
  yield: 'Vorfahrt gewähren',
  stop: 'Stopp',
  main: 'Vorfahrt',
  rbl: 'Rechts vor links',
  none: 'Keine Regelung',
};

/**
 * Regelung eines Arms: eigene Angabe, sonst aus der Vorbelegung des Knotens.
 * `main` = Arm gehört zur Hauptrichtung (nur für „Vorfahrt per Schild“).
 */
export function armRuleOf(st: JunctionSettings, armId: string, main: boolean): ArmRole {
  const own = st.roles?.[armId];
  if (own) return own;
  const c = controlOf(st);
  if (c === 'signals') return 'signal';
  if (c === 'allstop') return 'stop';
  if (c === 'priority') return main ? 'main' : 'yield';
  return 'rbl';
}

/** Regelung des Knotens aus den Armen: Ampel, sobald ein Arm eine hat */
export function nodeControlOf(st: JunctionSettings, rules: ArmRole[]): Control {
  const c = controlOf(st);
  if (rules.includes('signal')) return 'signals';
  const signed = rules.some((r) => r === 'main' || r === 'yield' || r === 'stop');
  if (c === 'allstop') return rules.every((r) => r === 'stop') ? c : 'priority';
  if (c === 'signals') return signed ? 'priority' : 'none';
  return signed ? 'priority' : c;
}

export const KIND_LABELS: Record<JunctionKind, string> = {
  cross: 'Kreuzung',
  roundabout: 'Kreisverkehr',
  mini: 'Mini-Kreisel',
};

export const CROSSING_LABELS: Record<Crossing, string> = {
  none: 'keine Querung',
  zebra: 'Zebrastreifen',
  furt: 'Fußgängerfurt (Ampel)',
};

export interface StripTypeInfo {
  label: string;
  color: string;
  width: number;
  /** liegt auf Fahrbahnniveau (sonst Bordstein dazwischen) */
  carriageway: boolean;
  directional: boolean;
  rank: number;
  /** hat Bepflanzung */
  planted?: boolean;
}

export const STRIP_TYPES: Record<StripType, StripTypeInfo> = {
  drive: { label: 'Fahrstreifen', color: '#3f4145', width: 3.25, carriageway: true, directional: true, rank: 5 },
  bus: { label: 'Busstreifen', color: '#9b3b36', width: 3.5, carriageway: true, directional: true, rank: 5 },
  tram: { label: 'Stadtbahn/Metro', color: '#8f8f8c', width: 3.2, carriageway: true, directional: true, rank: 5 },
  bike: { label: 'Radweg', color: '#22985a', width: 2.0, carriageway: true, directional: true, rank: 4 },
  parking: { label: 'Parken', color: '#3f4145', width: 2.0, carriageway: true, directional: false, rank: 3 },
  median: { label: 'Mittelinsel', color: '#d4c0a6', width: 2.0, carriageway: false, directional: false, rank: 2, planted: true },
  sidewalk: { label: 'Gehweg', color: '#d4c0a6', width: 2.5, carriageway: false, directional: false, rank: 1 },
  green: { label: 'Grünstreifen', color: '#5f7046', width: 2.0, carriageway: false, directional: false, rank: 1, planted: true },
};

export const LINE_LABELS: Record<LineStyle, string> = {
  auto: 'Automatisch',
  none: 'keine Linie',
  dashed: 'Leitlinie (gestrichelt)',
  solid: 'durchgezogen',
  wide: 'Breitstrich',
};

/** feste Kreuzungszugehörigkeit eines Knotens: Kreuzung k, Fläche f (fehlt = eigene Fläche) */
export interface NodeGroup {
  k: string;
  f?: string;
}

export const uid = () => Math.random().toString(36).slice(2, 10);

/**
 * Lage der gezeichneten Linie im Querschnitt: Abstand der linken Außenkante nach links (m).
 * Die Linie liegt in der Mitte der Fahrbahn — Fahrstreifen samt direkt anliegender Rad- und
 * Parkstreifen —, so wie OSM-Linien und gezeichnete Straßen verlaufen. Ein Gehweg nur auf einer
 * Seite verschiebt die Fahrbahn also nicht (sonst knickt sie, wo er beginnt). Ohne Fahrstreifen:
 * Mitte des ganzen Querschnitts.
 */
export function leftEdge(profile: { type: StripType; width: number }[]): number {
  const total = profile.reduce((s, x) => s + x.width, 0);
  const core = profile.map((s, i) => (s.type === 'drive' || s.type === 'bus' || s.type === 'tram' ? i : -1)).filter((i) => i >= 0);
  if (!core.length) return total / 2;
  let first = core[0], last = core[core.length - 1];
  while (first > 0 && STRIP_TYPES[profile[first - 1].type].carriageway) first--;
  while (last < profile.length - 1 && STRIP_TYPES[profile[last + 1].type].carriageway) last++;
  let before = 0, block = 0;
  profile.forEach((s, i) => {
    if (i < first) before += s.width;
    else if (i <= last) block += s.width;
  });
  return before + block / 2;
}

type StripSpec = [StripType, number?, (1 | -1)?, Planting?];

export type PresetCategory = 'Wohnen' | 'Hauptverkehr' | 'ÖPNV' | 'Rad und Fuß' | 'Außerorts';
export const PRESET_CATEGORIES: PresetCategory[] = ['Wohnen', 'Hauptverkehr', 'ÖPNV', 'Rad und Fuß', 'Außerorts'];

/** Querschnitts-Vorlagen (Reihenfolge der ersten Einträge bleibt stabil) */
export const PRESETS: { name: string; category: PresetCategory; strips: StripSpec[] }[] = [
  { name: 'Wohnstraße, beidseitig Parken', category: 'Wohnen', strips: [['sidewalk', 2.5], ['parking'], ['drive', 3.0, -1], ['drive', 3.0, 1], ['parking'], ['sidewalk', 2.5]] },
  { name: 'Hauptstraße 2+2', category: 'Hauptverkehr', strips: [['sidewalk', 3.0], ['drive', 3.25, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['drive', 3.25, 1], ['sidewalk', 3.0]] },
  { name: 'Hauptstraße mit Radstreifen', category: 'Hauptverkehr', strips: [['sidewalk', 2.5], ['bike', 2.0, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['bike', 2.0, 1], ['sidewalk', 2.5]] },
  { name: 'Allee mit Mittelinsel', category: 'Hauptverkehr', strips: [['sidewalk', 3.0], ['green', 2.5], ['drive', 3.25, -1], ['median', 3.0], ['drive', 3.25, 1], ['green', 2.5], ['sidewalk', 3.0]] },
  { name: 'Umweltspur (Bus und Rad)', category: 'ÖPNV', strips: [['sidewalk', 2.5], ['bus', 3.5, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['bus', 3.5, 1], ['sidewalk', 2.5]] },
  { name: 'Fahrradstraße', category: 'Rad und Fuß', strips: [['sidewalk', 2.5], ['parking'], ['bike', 2.5, -1], ['bike', 2.5, 1], ['parking'], ['sidewalk', 2.5]] },
  { name: 'Einbahnstraße mit Gegenrichtungsradeln', category: 'Wohnen', strips: [['sidewalk', 2.5], ['parking'], ['drive', 3.5, 1], ['bike', 1.5, -1], ['sidewalk', 2.5]] },
  { name: 'Wohnstraße ohne Parken', category: 'Wohnen', strips: [['sidewalk', 2.5], ['drive', 3.0, -1], ['drive', 3.0, 1], ['sidewalk', 2.5]] },
  { name: 'Wohnstraße, einseitig Parken', category: 'Wohnen', strips: [['sidewalk', 2.5], ['parking'], ['drive', 3.0, -1], ['drive', 3.0, 1], ['sidewalk', 2.5]] },
  { name: 'Wohnstraße mit Baumreihen', category: 'Wohnen', strips: [['sidewalk', 2.5], ['green', 2.0, 1, 'trees'], ['parking'], ['drive', 3.0, -1], ['drive', 3.0, 1], ['parking'], ['green', 2.0, 1, 'trees'], ['sidewalk', 2.5]] },
  { name: 'Einbahnstraße, zwei Fahrstreifen', category: 'Wohnen', strips: [['sidewalk', 2.5], ['parking'], ['drive', 3.0, 1], ['drive', 3.0, 1], ['parking'], ['sidewalk', 2.5]] },
  { name: 'Hauptstraße mit geschütztem Radweg', category: 'Hauptverkehr', strips: [['sidewalk', 2.5], ['bike', 2.25, -1], ['green', 1.0, 1, 'bushes'], ['drive', 3.25, -1], ['drive', 3.25, 1], ['green', 1.0, 1, 'bushes'], ['bike', 2.25, 1], ['sidewalk', 2.5]] },
  { name: 'Hauptstraße, Parken und Radstreifen', category: 'Hauptverkehr', strips: [['sidewalk', 2.5], ['parking'], ['bike', 1.85, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['bike', 1.85, 1], ['parking'], ['sidewalk', 2.5]] },
  { name: 'Vierstreifig mit Grünmittelstreifen', category: 'Hauptverkehr', strips: [['sidewalk', 3.0], ['bike', 2.0, -1], ['drive', 3.25, -1], ['drive', 3.25, -1], ['median', 4.0, 1, 'trees'], ['drive', 3.25, 1], ['drive', 3.25, 1], ['bike', 2.0, 1], ['sidewalk', 3.0]] },
  { name: 'Boulevard mit Baumreihen', category: 'Hauptverkehr', strips: [['sidewalk', 4.0], ['green', 3.0, 1, 'trees'], ['bike', 2.0, -1], ['drive', 3.25, -1], ['median', 2.5, 1, 'flowers'], ['drive', 3.25, 1], ['bike', 2.0, 1], ['green', 3.0, 1, 'trees'], ['sidewalk', 4.0]] },
  { name: 'Busstreifen beidseitig', category: 'ÖPNV', strips: [['sidewalk', 3.0], ['bus', 3.5, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['bus', 3.5, 1], ['sidewalk', 3.0]] },
  { name: 'Stadtbahn in Mittellage', category: 'ÖPNV', strips: [['sidewalk', 3.0], ['drive', 3.25, -1], ['tram', 3.2, -1], ['tram', 3.2, 1], ['drive', 3.25, 1], ['sidewalk', 3.0]] },
  { name: 'Stadtbahn auf eigenem Gleiskörper', category: 'ÖPNV', strips: [['sidewalk', 3.0], ['bike', 2.0, -1], ['drive', 3.25, -1], ['green', 1.0, 1, 'lawn'], ['tram', 3.2, -1], ['tram', 3.2, 1], ['green', 1.0, 1, 'lawn'], ['drive', 3.25, 1], ['bike', 2.0, 1], ['sidewalk', 3.0]] },
  { name: 'Zweirichtungsradweg', category: 'Rad und Fuß', strips: [['bike', 1.6, -1], ['bike', 1.6, 1]] },
  { name: 'Gemeinsamer Geh- und Radweg', category: 'Rad und Fuß', strips: [['green', 1.0, 1, 'lawn'], ['sidewalk', 2.0], ['bike', 1.5, -1], ['bike', 1.5, 1], ['green', 1.0, 1, 'lawn']] },
  { name: 'Fußweg', category: 'Rad und Fuß', strips: [['sidewalk', 3.0]] },
  { name: 'Promenade mit Bäumen', category: 'Rad und Fuß', strips: [['sidewalk', 3.0], ['green', 3.0, 1, 'mixed'], ['sidewalk', 4.0], ['green', 3.0, 1, 'flowers'], ['sidewalk', 3.0]] },
  { name: 'Landstraße', category: 'Außerorts', strips: [['green', 2.0, 1, 'lawn'], ['drive', 3.5, -1], ['drive', 3.5, 1], ['green', 2.0, 1, 'lawn']] },
  { name: 'Landstraße mit Radweg', category: 'Außerorts', strips: [['green', 1.5, 1, 'lawn'], ['drive', 3.5, -1], ['drive', 3.5, 1], ['green', 2.0, 1, 'trees'], ['bike', 1.5, -1], ['bike', 1.5, 1], ['green', 1.0, 1, 'lawn']] },
  { name: 'Schnellstraße 2+2', category: 'Außerorts', strips: [['green', 2.0, 1, 'lawn'], ['drive', 3.75, -1], ['drive', 3.75, -1], ['median', 3.0, 1, 'lawn'], ['drive', 3.75, 1], ['drive', 3.75, 1], ['green', 2.0, 1, 'lawn']] },
];

export function makeStrip(type: StripType, width?: number, dir: 1 | -1 = 1): Strip {
  return { id: uid(), type, width: width ?? STRIP_TYPES[type].width, dir, lineRight: 'auto' };
}

/**
 * Querschnitt in Gegenrichtung gesehen: Reihenfolge und Fahrtrichtungen drehen sich um,
 * die Linie „rechts von Streifen k“ wandert zum neuen rechten Nachbarn.
 */
export function reverseProfile(profile: Strip[]): Strip[] {
  const n = profile.length;
  return profile.map((_, k) => {
    const old = profile[n - 1 - k];
    return { ...old, dir: -old.dir as 1 | -1, lineRight: profile[n - 2 - k]?.lineRight ?? 'auto' };
  });
}

/** Gleicher Querschnitt (gleich orientiert)? Dann laufen zwei Straßen nahtlos ineinander über. */
export function sameProfile(a: Strip[], b: Strip[]) {
  return (
    a.length === b.length &&
    a.every((s, i) => s.type === b[i].type && Math.abs(s.width - b[i].width) < 0.01 && s.dir === b[i].dir)
  );
}

export function presetProfile(index: number): Strip[] {
  return PRESETS[index].strips.map(([t, w, d, plant]) => ({ ...makeStrip(t, w, d ?? 1), ...(plant ? { planting: plant } : {}) }));
}

