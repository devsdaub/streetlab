/**
 * Verkehrsnachfrage: Tagesganglinie, Schätzung nach Straßenart, Einstellungen je Zufahrt und
 * Gebiet, Import von Zählwerten (CSV/JSON). Reine Funktionen ohne Browser — siehe docs/SIMULATION.md.
 */
import { PRESETS, STRIP_TYPES, type EndRole, type RoadClass, type StripType } from './model';

/**
 * Werktag: Anteil an der Spitzenstunde je Stunde (0–23). Dauerzählstelle B 10 Zuffenhausen
 * (Sept. 2026, Anteil am Tag in %) auf die Spitze 16 Uhr bezogen; Abendspitze leicht über der Frühspitze.
 */
export const WERKTAG = [
  0.068, 0.041, 0.041, 0.041, 0.135, 0.541, 0.905, 0.973, 0.838, 0.662, 0.608, 0.622, 0.743, 0.838, 0.878, 0.932, 1.0, 0.986, 0.797, 0.554, 0.419, 0.419, 0.297,
  0.189,
];
/** Wochenende: später, flacher, Mittagsspitze; Tagesmenge 75 % des Werktags (Sa ~85 %, So ~65 %) */
export const WOCHENENDE = [
  0.109, 0.072, 0.054, 0.045, 0.045, 0.072, 0.127, 0.226, 0.38, 0.543, 0.688, 0.797, 0.851, 0.833, 0.815, 0.797, 0.77, 0.725, 0.634, 0.498, 0.38, 0.299, 0.226,
  0.154,
];
export const PROFILES = { werktag: WERKTAG, wochenende: WOCHENENDE, konstant: null } as const;
export type ProfileName = keyof typeof PROFILES;

/** Wert einer Stundenreihe zur Uhrzeit (s seit Mitternacht), linear zwischen den Stundenmitten */
export function hourly(values: readonly number[], clock: number): number {
  const h = (((clock / 3600 - 0.5) % 24) + 24) % 24;
  const i = Math.floor(h), u = h - i;
  return values[i] * (1 - u) + values[(i + 1) % 24] * u;
}

/** Uhrzeit als „hh:mm“ */
export function fmtClock(clock: number): string {
  const m = Math.floor((((clock % 86400) + 86400) % 86400) / 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// ---- Straßenart -----------------------------------------------------------------

/** Straßenarten, wichtigste zuerst */
export const ROAD_CLASSES: RoadClass[] = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street', 'service'];

export const ROAD_CLASS_LABELS: Record<RoadClass, string> = {
  motorway: 'Autobahn',
  trunk: 'Schnellstraße',
  primary: 'Hauptverkehrsstraße',
  secondary: 'Hauptstraße',
  tertiary: 'Sammelstraße',
  unclassified: 'Erschließungsstraße',
  residential: 'Wohnstraße',
  living_street: 'Verkehrsberuhigt',
  service: 'Zufahrtsweg',
};

/**
 * Kfz/h je Fahrstreifen und Richtung zur Spitzenstunde an einer Netz-Zufahrt. Kalibriert an der
 * SVZ 2024 Region Stuttgart (DTV-Median × 8 % Spitzenstunde × 55 % Lastrichtung ÷ Streifen je
 * Richtung): Autobahn 97.000, Bundesstraße 20.400, Landesstraße 8.300, Kreisstraße 4.000 Kfz/24 h.
 * Wohnstraßen ohne Zählung: RASt 06 unter 400 Kfz/h im Querschnitt, Wohnweg unter 150.
 */
export const CLASS_FLOW: Record<RoadClass, number> = {
  motorway: 1400,
  trunk: 800,
  primary: 700,
  secondary: 370,
  tertiary: 180,
  unclassified: 100,
  residential: 50,
  living_street: 15,
  service: 8,
};

/** Sackgasse: Kfz/h je Richtung zur Spitzenstunde (Anlieger), ganzes Ende */
export const DEAD_END_FLOW: Record<RoadClass, number> = {
  motorway: 40,
  trunk: 40,
  primary: 40,
  secondary: 40,
  tertiary: 30,
  unclassified: 20,
  residential: 15,
  living_street: 5,
  service: 3,
};

/** Rang: größer = wichtiger */
export const classRank = (c: RoadClass) => ROAD_CLASSES.length - ROAD_CLASSES.indexOf(c);

/** OSM highway=… → Straßenart (unbekannt: undefined) */
export function classFromHighway(hw: string | undefined): RoadClass | undefined {
  const base = (hw ?? '').replace(/_link$/, '');
  if ((ROAD_CLASSES as string[]).includes(base)) return base as RoadClass;
  if (base === 'pedestrian') return 'service';
  if (base === 'road') return 'unclassified';
  return undefined;
}

export const isRoadClass = (x: unknown): x is RoadClass => typeof x === 'string' && (ROAD_CLASSES as string[]).includes(x);

type StripLike = { type: StripType; width: number; dir: 1 | -1 };

/** Vorlage mit gleichem Querschnitt (Art, Breite, Richtung) */
function presetOf(profile: StripLike[]) {
  return PRESETS.find(
    (p) =>
      p.strips.length === profile.length &&
      p.strips.every(([t, w, d], i) => profile[i].type === t && Math.abs(profile[i].width - (w ?? STRIP_TYPES[t].width)) < 0.01 && profile[i].dir === (d ?? 1)),
  );
}

/**
 * Straßenart aus dem Querschnitt schätzen (selbst gezeichnete oder alte Straßen): erkannte
 * Vorlage → ihre Kategorie, sonst Fahrstreifen je Richtung, Breite, Bus/Bahn, Mittelinsel, Parken.
 */
export function estimateClass(profile: StripLike[], speed?: number): RoadClass {
  const drive = profile.filter((s) => s.type === 'drive');
  const fwd = drive.filter((s) => s.dir === 1).length, bwd = drive.length - fwd;
  const n = Math.max(fwd, bwd), total = drive.length;
  const has = (t: StripType) => profile.some((s) => s.type === t);
  const w = total ? drive.reduce((a, s) => a + s.width, 0) / total : 0;
  if (!total) return has('bus') ? 'secondary' : 'service';
  if (speed !== undefined && speed <= 10) return 'living_street';
  const pre = presetOf(profile);
  if (pre) {
    if (pre.category === 'Wohnen') return 'residential';
    if (pre.category === 'Hauptverkehr') return n >= 2 ? 'primary' : 'secondary';
    if (pre.category === 'ÖPNV') return 'secondary';
    if (pre.category === 'Außerorts') return n >= 2 ? 'trunk' : 'secondary';
  }
  if (n >= 2) return w >= 3.6 && has('median') ? 'trunk' : 'primary';
  if (has('bus') || has('tram') || (speed ?? 0) >= 70 || w >= 3.5) return 'secondary';
  if (has('median') || (has('bike') && w >= 3.25)) return 'secondary';
  if (total === 1) return 'residential';
  if (w >= 3.25 && (speed ?? 50) > 30) return 'tertiary';
  if (has('parking') || w < 3.0 || (speed !== undefined && speed <= 30)) return 'residential';
  return 'unclassified';
}

/** Wichtigste geschätzte Art über alle Abschnitte einer Straße */
export function estimateRoadClass(profiles: StripLike[][], speed?: number): RoadClass {
  let best: RoadClass = 'service';
  for (const p of profiles) {
    const c = estimateClass(p, speed);
    if (classRank(c) > classRank(best)) best = c;
  }
  return best;
}

// ---- DTV (Schnittstelle für späteren Import) -----------------------------------------

/** Richtungsanteil zur Spitzenstunde (Lastrichtung, Dauerzählstellen BW 55–60 %) */
export const DTV_SPLIT = 0.55;

/**
 * Anteil der Spitzenstunde am Werktags-DTV (Dauerzählstellen BW 7–10 %, Median 8 %): stark
 * belastete Straßen 8 %, schwach belastete bis 10 %, dazwischen linear.
 */
export function dtvShare(dtv: number): number {
  const u = Math.max(0, Math.min(1, (10000 - dtv) / 8000));
  return 0.08 + 0.02 * u;
}

/** DTV (Kfz/24 h; Einbahn bzw. Richtungsfahrbahn: nur diese Richtung) → Kfz/h je Richtung zur Spitzenstunde */
export function peakFromDtv(dtv: number, oneway = false, share = dtvShare(oneway ? dtv * 2 : dtv), split = DTV_SPLIT): number {
  return Math.max(0, dtv) * share * (oneway ? 1 : split);
}

// ---- Rand oder Sackgasse ------------------------------------------------------------

/** Warum ein Ende Zufahrt oder Sackgasse ist */
export type EndWhy = 'user' | 'cut' | 'osm' | 'drawn' | 'heuristic';

export const END_WHY_LABELS: Record<EndWhy, string> = {
  user: 'von Hand gesetzt',
  cut: 'am Rand des Ausschnitts abgeschnitten',
  osm: 'Weg endet auch in OpenStreetMap',
  drawn: 'selbst gezeichnetes Ende',
  heuristic: 'geschätzt (älterer Import)',
};

/** Abstand zum Rand des Netzes, ab dem ein altes Ende als Rand gilt (m) */
export const EDGE_TOL = 30;

/**
 * Rolle eines offenen Endes. Reihenfolge: von Hand > Import-Markierung (abgeschnitten / endet in
 * OSM) > selbst gezeichnet (Zufahrt) > Heuristik für alte Importe ohne Markierung: ohne
 * OSM-Knoten am Ende (Schnittpunkt), Straßenart ab Sammelstraße oder nahe am Netzrand → Zufahrt.
 */
export function endRoleOf(o: { user?: EndRole; cut?: boolean; osmNode?: boolean; fromOsm?: boolean; cls: RoadClass; nearEdge?: boolean }): { role: EndRole; why: EndWhy } {
  if (o.user) return { role: o.user, why: 'user' };
  if (o.cut === true) return { role: 'entry', why: 'cut' };
  if (o.cut === false) return { role: 'dead', why: 'osm' };
  if (!o.fromOsm) return { role: 'entry', why: 'drawn' };
  if (!o.osmNode || classRank(o.cls) >= classRank('tertiary') || o.nearEdge) return { role: 'entry', why: 'heuristic' };
  return { role: 'dead', why: 'heuristic' };
}

/** Liegt p (m) näher als tol am Rand des Rechtecks [x0, y0, x1, y1]? */
export function nearBoxEdge(p: [number, number], box: [number, number, number, number], tol = EDGE_TOL): boolean {
  return Math.min(p[0] - box[0], box[2] - p[0], p[1] - box[1], box[3] - p[1]) <= tol;
}

// ---- Menge einer Zufahrt ---------------------------------------------------------------

/** Herkunft der Menge: Zählung > eigener Wert > DTV > Sackgasse > pauschal > Straßenart */
export type DemandSource = 'count' | 'own' | 'dtv' | 'dead' | 'flat' | 'class';

/**
 * Spitzenstunde einer Zufahrt (Kfz/h, ohne Tagesgang und Gesamtfaktor) ohne Zählung.
 * `flat` = pauschaler Wert je Fahrstreifen (statt Schätzung), `lanes` = Kfz-Streifen hinein.
 */
export function peakOf(o: { own?: number; dtv?: number; oneway?: boolean; role: EndRole; flat?: number; cls: RoadClass; lanes: number }): { peak: number; source: DemandSource } {
  if (o.own !== undefined) return { peak: o.own, source: 'own' };
  if (o.dtv) return { peak: peakFromDtv(o.dtv, o.oneway), source: 'dtv' };
  if (o.role === 'dead') return { peak: o.lanes ? DEAD_END_FLOW[o.cls] : 0, source: 'dead' };
  if (o.flat !== undefined) return { peak: o.flat * o.lanes, source: 'flat' };
  return { peak: CLASS_FLOW[o.cls] * o.lanes, source: 'class' };
}

/** Herkunft als Text für die Oberfläche */
export function sourceLabel(source: DemandSource, cls: RoadClass, dtv?: number, svz?: string): string {
  const art = ROAD_CLASS_LABELS[cls];
  switch (source) {
    case 'count':
      return 'Zählung';
    case 'own':
      return 'eigene Menge';
    case 'dtv':
      return svz ? `gemessen: SVZ 2024, Zählstelle ${svz}` : `gemessen (DTV ${Math.round(dtv ?? 0).toLocaleString('de-DE')})`;
    case 'dead':
      return `Sackgasse (${art})`;
    case 'flat':
      return 'pauschal je Fahrstreifen';
    default:
      return `geschätzt (${art})`;
  }
}

/** Einstellungen einer Zufahrt (offenes Netzende) */
export interface EntrySetting {
  /** Kfz/h zur Spitzenstunde (statt Vorgabe je Fahrstreifen) */
  flow?: number;
  /** Zielgewicht (Faktor, 1 = Vorgabe) */
  weight?: number;
  /** gezählte Kfz/h je Stunde 0–23 (null = keine Zählung) */
  counts?: (number | null)[];
}

/** Gebiet mit eigenem Quell- und Zielverkehr (Wohngebiet, Gewerbe …) */
export interface AreaSetting {
  id: string;
  name?: string;
  center: [number, number];
  /** Radius (m) */
  radius: number;
  /** Fahrten/h zur Spitzenstunde (je Richtung: so viele starten und so viele enden hier) */
  trips: number;
}

/**
 * Zufahrts-ID aus dem Knotenschlüssel eines offenen Endes (`end:<Straße>#<Stück>:a|b`):
 * Straße und Seite — bleibt gleich, solange das Straßenende besteht.
 */
export function entryId(nodeKey: string): string {
  return nodeKey.replace(/^end:/, '').replace(/#\d+:([ab])$/, ':$1');
}

/** Stunden-Reihe vervollständigen: fehlende Stunden nach der Ganglinie, auf die Zählung skaliert */
export function fillCounts(counts: (number | null | undefined)[], profile: readonly number[] = WERKTAG): number[] {
  let sc = 0, sp = 0;
  for (let h = 0; h < 24; h++) if (counts[h] != null) (sc += counts[h]!), (sp += profile[h]);
  const k = sp > 0 ? sc / sp : 0;
  return Array.from({ length: 24 }, (_, h) => (counts[h] != null ? counts[h]! : profile[h] * k));
}

// ---- Zählwerte importieren ----------------------------------------------------

export interface CountRow {
  /** Zufahrts-ID oder Straßenname */
  zufahrt?: string;
  lon?: number;
  lat?: number;
  stunde: number;
  kfz: number;
}

const NAMES: Record<keyof CountRow, string[]> = {
  zufahrt: ['zufahrt', 'ort', 'name', 'id', 'strasse', 'straße', 'querschnitt', 'zaehlstelle', 'zählstelle'],
  lon: ['lon', 'lng', 'laenge', 'länge', 'x'],
  lat: ['lat', 'breite', 'y'],
  stunde: ['stunde', 'hour', 'zeit', 'uhrzeit', 'von'],
  kfz: ['kfz', 'kfz_h', 'kfz/h', 'kfzh', 'menge', 'anzahl', 'count', 'fahrzeuge', 'q'],
};

const num = (s: unknown, thousands = false): number => {
  if (typeof s === 'number') return s;
  const t = String(s ?? '').trim().replace(/\s/g, '');
  if (thousands && /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) return Number(t.replace(/\./g, '').replace(',', '.'));
  // Dezimalkomma, Tausenderpunkt
  const n = /,\d{1,2}$/.test(t) || (/,/.test(t) && !/\./.test(t)) ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t.replace(/,/g, ''));
  return n;
};

/** „7“, „07:00“, „7-8“, „07:00–08:00“ → 7 */
export function parseHour(s: unknown): number {
  if (typeof s === 'number') return Math.floor(s);
  const m = String(s ?? '').trim().match(/^(\d{1,2})(?::\d{2})?/);
  return m ? Number(m[1]) : NaN;
}

function field(obj: Record<string, unknown>, key: keyof CountRow): unknown {
  for (const [k, v] of Object.entries(obj)) if (NAMES[key].includes(k.trim().toLowerCase())) return v;
  return undefined;
}

function rowOf(obj: Record<string, unknown>, line: string, errors: string[]): CountRow | null {
  const stunde = parseHour(field(obj, 'stunde'));
  const kfz = num(field(obj, 'kfz'), true);
  const z = field(obj, 'zufahrt');
  const lon = field(obj, 'lon'), lat = field(obj, 'lat');
  const row: CountRow = { stunde, kfz };
  if (z != null && String(z).trim()) row.zufahrt = String(z).trim();
  if (lon != null && lat != null && String(lon).trim() !== '') (row.lon = num(lon)), (row.lat = num(lat));
  if (!(stunde >= 0 && stunde <= 23)) return errors.push(`${line}: Stunde fehlt oder ungültig`), null;
  if (!(kfz >= 0)) return errors.push(`${line}: Kfz/h fehlt oder ungültig`), null;
  if (!row.zufahrt && !(Number.isFinite(row.lon) && Number.isFinite(row.lat))) return errors.push(`${line}: Zufahrt oder Koordinate fehlt`), null;
  return row;
}

/** CSV (Trenner ; , oder Tab, Kopfzeile nötig) oder JSON lesen */
export function parseCounts(text: string): { rows: CountRow[]; errors: string[] } {
  const errors: string[] = [];
  const rows: CountRow[] = [];
  const t = text.replace(/^\uFEFF/, '').trim();
  if (!t) return { rows, errors: ['Datei ist leer'] };
  if (t[0] === '[' || t[0] === '{') {
    let data: unknown;
    try {
      data = JSON.parse(t);
    } catch (e) {
      return { rows, errors: [`JSON fehlerhaft: ${(e as Error).message}`] };
    }
    if (Array.isArray(data)) {
      data.forEach((o, i) => {
        const r = o && typeof o === 'object' ? rowOf(o as Record<string, unknown>, `Eintrag ${i + 1}`, errors) : null;
        if (r) rows.push(r);
      });
    } else {
      // { "Zufahrt": { "7": 850, "8": 900 } }
      for (const [z, hours] of Object.entries(data as Record<string, unknown>)) {
        if (!hours || typeof hours !== 'object') {
          errors.push(`${z}: Stundenwerte fehlen`);
          continue;
        }
        for (const [hh, v] of Object.entries(hours as Record<string, unknown>)) {
          const r = rowOf({ zufahrt: z, stunde: hh, kfz: v }, `${z} ${hh}`, errors);
          if (r) rows.push(r);
        }
      }
    }
    return { rows, errors };
  }
  const lines = t.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  const head = lines[0];
  const sep = head.includes(';') ? ';' : head.includes('\t') ? '\t' : ',';
  const cols = head.split(sep).map((c) => c.trim().replace(/^"|"$/g, ''));
  if (!cols.some((c) => NAMES.stunde.includes(c.toLowerCase())) || !cols.some((c) => NAMES.kfz.includes(c.toLowerCase())))
    return { rows, errors: ['Kopfzeile braucht die Spalten „stunde“ und „kfz_h“ (sowie „zufahrt“ oder „lon“/„lat“)'] };
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(sep).map((c) => c.trim().replace(/^"|"$/g, ''));
    const obj: Record<string, unknown> = {};
    cols.forEach((c, j) => (obj[c] = cells[j]));
    const r = rowOf(obj, `Zeile ${i + 1}`, errors);
    if (r) rows.push(r);
  }
  return { rows, errors };
}

/** Bekannte Zufahrt für die Zuordnung */
export interface EntryRef {
  id: string;
  name: string;
  lngLat: [number, number];
}

/**
 * Zählwerte den Zufahrten zuordnen: über Zufahrts-ID, Straßenname (alle offenen Enden dieser
 * Straße) oder Koordinate (nächstes offenes Ende im Umkreis von 150 m).
 */
export function assignCounts(rows: CountRow[], entries: EntryRef[]): { counts: Record<string, (number | null)[]>; unmatched: string[]; ambiguous: string[]; matched: number } {
  const counts: Record<string, (number | null)[]> = {};
  let matched = 0;
  const unmatched = new Set<string>(), ambiguous = new Set<string>();
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const dist = (a: [number, number], b: [number, number]) => {
    const k = Math.cos((a[1] * Math.PI) / 180);
    return Math.hypot((a[0] - b[0]) * 111320 * k, (a[1] - b[1]) * 111320);
  };
  for (const r of rows) {
    let hits: EntryRef[] = [];
    if (r.zufahrt) {
      hits = entries.filter((e) => e.id === r.zufahrt);
      if (!hits.length) hits = entries.filter((e) => norm(e.name) === norm(r.zufahrt!));
    }
    if (!hits.length && Number.isFinite(r.lon) && Number.isFinite(r.lat)) {
      let best: EntryRef | null = null, bd = 150;
      for (const e of entries) {
        const d = dist([r.lon!, r.lat!], e.lngLat);
        if (d < bd) [best, bd] = [e, d];
      }
      if (best) hits = [best];
    }
    const label = r.zufahrt ?? `${r.lon},${r.lat}`;
    if (!hits.length) {
      unmatched.add(label);
      continue;
    }
    if (hits.length > 1) ambiguous.add(label);
    matched++;
    for (const e of hits) {
      const c = (counts[e.id] ??= Array(24).fill(null));
      c[r.stunde] = (c[r.stunde] ?? 0) + r.kfz;
    }
  }
  return { counts, unmatched: [...unmatched], ambiguous: [...ambiguous], matched };
}

/** Gespeicherte Einstellungen der Simulation (project.sim) */
export interface SimSettings {
  /** Startuhrzeit (s seit Mitternacht) */
  start?: number;
  profile?: ProfileName;
  /** Gesamtmengen-Faktor */
  demand?: number;
  /** pauschal Kfz/h je Zufahrtsfahrstreifen (statt Schätzung nach Straßenart); fehlt = Straßenart */
  flow?: number;
  /** je Zufahrts-ID */
  entries?: Record<string, EntrySetting>;
  areas?: AreaSetting[];
  /** Signalprogramme je Knoten (ID im Straßennetz, sonst Knotenschlüssel) */
  signals?: Record<string, import('./simsignal').SignalPlan>;
  /** mit Verkehr beginnen statt leer */
  prefill?: boolean;
}

export const SIM_DEFAULTS = { start: 6 * 3600, profile: 'werktag' as ProfileName, demand: 1, prefill: true };

/** Vorschlag für den Regler „pauschal je Fahrstreifen“ */
export const FLAT_DEFAULT = 250;
