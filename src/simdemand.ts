/**
 * Verkehrsnachfrage: Tagesganglinie, Einstellungen je Zufahrt und Gebiet, Import von Zählwerten
 * (CSV/JSON). Reine Funktionen ohne Browser — Format siehe docs/SIMULATION.md.
 */

/** Werktag: Anteil an der Spitzenstunde je Stunde (0–23), Früh- und Abendspitze */
export const WERKTAG = [
  0.06, 0.04, 0.03, 0.03, 0.06, 0.2, 0.55, 0.95, 1.0, 0.72, 0.6, 0.62, 0.68, 0.66, 0.68, 0.78, 0.92, 1.0, 0.86, 0.62, 0.45, 0.34, 0.24, 0.13,
];
/** Wochenende: später, flacher, Mittagsspitze */
export const WOCHENENDE = [
  0.12, 0.08, 0.06, 0.05, 0.05, 0.08, 0.14, 0.25, 0.42, 0.6, 0.76, 0.88, 0.94, 0.92, 0.9, 0.88, 0.85, 0.8, 0.7, 0.55, 0.42, 0.33, 0.25, 0.17,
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
  /** Kfz/h je Zufahrtsfahrstreifen zur Spitzenstunde */
  flow?: number;
  /** je Zufahrts-ID */
  entries?: Record<string, EntrySetting>;
  areas?: AreaSetting[];
  /** Signalprogramme je Knoten (ID im Straßennetz, sonst Knotenschlüssel) */
  signals?: Record<string, import('./simsignal').SignalPlan>;
  /** mit Verkehr beginnen statt leer */
  prefill?: boolean;
}

export const SIM_DEFAULTS = { start: 6 * 3600, profile: 'werktag' as ProfileName, demand: 1, flow: 250, prefill: true };
