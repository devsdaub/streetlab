/**
 * Straßenverkehrszählung Baden-Württemberg (SVZ 2024): Zählstellen lesen und den Straßenzügen
 * zuordnen. Zählstelle → nächster Straßenzug im Umkreis mit passender Straßennummer (OSM ref),
 * Wert entlang derselben Nummer weitergeben bis zur nächsten Zählstelle, einem großen Knoten oder
 * einem Wechsel der Straßenart. Richtungsfahrbahnen bekommen je die Hälfte. Reine Funktionen.
 *
 * Quelle: MobiData BW, „Karte der Straßenverkehrszählung“, Datenlizenz Deutschland –
 * Namensnennung – 2.0 (dl-de/by-2-0). Datei: public/data/svz-bw-2024.csv
 */
import { corridorPoints, corridorsAt, touchCorridor, type Corridor, type Net } from './core/net';
import type { LngLat } from './model';
import { classRank } from './simdemand';

export const SVZ_FILE = 'data/svz-bw-2024.csv';
export const SVZ_CREDIT = 'Verkehrszählung: MobiData BW, SVZ 2024, Lizenz dl-de/by-2-0';

export interface SvzStation {
  id: string;
  /** A, B, L, K */
  klasse: string;
  nummer: string;
  lngLat: LngLat;
  /** DTV 2024 (Kfz/24 h, Querschnitt) und Schwerverkehr */
  dtv: number;
  sv?: number;
}

/** CSV mit Anführungszeichen (auch mit Zeilenumbrüchen darin) in Zeilen zerlegen */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  const t = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) {
      if (ch === '"' && t[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') row.push(cell), (cell = '');
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && t[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((x) => x !== '')) rows.push(row);
      (row = []), (cell = '');
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}

/** Zählstellen aus der SVZ-CSV (Spalten svznr, klasse, nummer, gpsx1, gpsy1, DTV2024, DTVSV) */
export function parseSvz(text: string): SvzStation[] {
  const [head, ...rows] = csvRows(text);
  if (!head) return [];
  const col = (n: string) => head.findIndex((h) => h.trim().toLowerCase() === n.toLowerCase());
  const [id, kl, nr, x, y, dtv, sv] = ['svznr', 'klasse', 'nummer', 'gpsx1', 'gpsy1', 'DTV2024', 'DTVSV'].map(col);
  if ([id, kl, nr, x, y, dtv].some((i) => i < 0)) return [];
  const out: SvzStation[] = [];
  for (const r of rows) {
    const lon = Number(r[x]), lat = Number(r[y]), d = Number(r[dtv]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || !(d > 0) || !r[kl] || !r[nr]) continue;
    const s: SvzStation = { id: r[id].trim(), klasse: r[kl].trim().toUpperCase(), nummer: r[nr].trim(), lngLat: [lon, lat], dtv: d };
    if (sv >= 0 && Number(r[sv]) >= 0 && r[sv] !== '') s.sv = Number(r[sv]);
    out.push(s);
  }
  return out;
}

/** „B 14“, „b14“ → „B14“ */
export const refKey = (s: string) => s.replace(/\s+/g, '').toUpperCase();
/** Straßennummern eines ref-Tags („B 14;B 27“) */
export const refsOf = (ref?: string) => (ref ? ref.split(/[;,]/).map(refKey).filter(Boolean) : []);

/** Einbahn (Richtungsfahrbahn): alle Fahrstreifen in eine Richtung; Richtung ±1 */
function onewayDir(c: Corridor): 0 | 1 | -1 {
  const dirs = new Set(c.cross[0].profile.filter((s) => s.type === 'drive' || s.type === 'bus').map((s) => s.dir));
  return dirs.size === 1 ? ([...dirs][0] as 1 | -1) : 0;
}

export interface SvzResult {
  /** zugeordnete Zählstellen */
  stations: string[];
  /** Straßenzüge mit gemessenem Wert (direkt und weitergegeben) */
  corridors: number;
  /** Zählstellen im Netzbereich ohne passenden Straßenzug */
  unmatched: string[];
}

/**
 * Zählstellen dem Netz zuordnen (innerhalb einer Änderung aufrufen — rückgängig machbar). Frühere
 * SVZ-Werte werden ersetzt, eigene DTV-Werte ohne Zählstelle bleiben.
 */
export function assignSvz(net: Net, stations: SvzStation[], radius = 50): SvzResult {
  const cs = Object.values(net.corridors);
  for (const c of cs)
    if (c.svz) {
      touchCorridor(net, c.id);
      delete c.dtv;
      delete c.svz;
    }
  const res: SvzResult = { stations: [], corridors: 0, unmatched: [] };
  if (!cs.length) return res;
  // Bereich des Netzes (mit Umkreis)
  let box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const n of Object.values(net.nodes)) box = [Math.min(box[0], n.pos[0]), Math.min(box[1], n.pos[1]), Math.max(box[2], n.pos[0]), Math.max(box[3], n.pos[1])];
  const kx = 111320 * Math.cos((((box[1] + box[3]) / 2) * Math.PI) / 180);
  const m = radius / 111320;
  const inBox = (p: LngLat) => p[0] >= box[0] - m * 1.6 && p[0] <= box[2] + m * 1.6 && p[1] >= box[1] - m && p[1] <= box[3] + m;
  const byRef = new Map<string, Corridor[]>();
  for (const c of cs) for (const r of refsOf(c.ref)) (byRef.get(r) ?? byRef.set(r, []).get(r)!).push(c);
  /** Abstand (m) und Fahrtrichtung am nächsten Punkt */
  const near = (c: Corridor, p: LngLat) => {
    const q = corridorPoints(net, c).map(([x, y]) => [(x - p[0]) * kx, (y - p[1]) * 111320]);
    let best = { d: Infinity, h: [1, 0] };
    for (let i = 1; i < q.length; i++) {
      const [a, b] = [q[i - 1], q[i]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1e-9;
      const t = Math.max(0, Math.min(1, -(a[0] * dx + a[1] * dy) / (l * l)));
      const d = Math.hypot(a[0] + t * dx, a[1] + t * dy);
      if (d < best.d) best = { d, h: [dx / l, dy / l] };
    }
    const dir = onewayDir(c) || 1;
    return { d: best.d, h: [best.h[0] * dir, best.h[1] * dir] };
  };
  // je Straßenzug: Wert (Kfz/24 h auf diesem Straßenzug), Zählstelle, Straßennummer
  const got = new Map<string, { dtv: number; svz: string; key: string }>();
  const queue: string[] = [];
  const seed = (c: Corridor, dtv: number, s: SvzStation, key: string) => {
    if (got.has(c.id)) return;
    got.set(c.id, { dtv: Math.round(dtv), svz: s.id, key });
    queue.push(c.id);
  };
  // feste Reihenfolge: Zählstellen nach Nummer
  for (const s of [...stations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!inBox(s.lngLat)) continue;
    const key = refKey(s.klasse + s.nummer);
    const cand = (byRef.get(key) ?? []).map((c) => ({ c, ...near(c, s.lngLat) })).filter((x) => x.d <= radius);
    cand.sort((a, b) => a.d - b.d || (a.c.id < b.c.id ? -1 : 1));
    const first = cand[0];
    if (!first) {
      res.unmatched.push(s.id);
      continue;
    }
    res.stations.push(s.id);
    if (onewayDir(first.c)) {
      // Richtungsfahrbahnen: Gegenfahrbahn daneben, je die Hälfte
      const other = cand.find((x) => x.c !== first.c && onewayDir(x.c) && x.h[0] * first.h[0] + x.h[1] * first.h[1] < -0.3);
      seed(first.c, s.dtv / 2, s, key);
      if (other) seed(other.c, s.dtv / 2, s, key);
    } else seed(first.c, s.dtv, s, key);
  }
  /** großer Knoten: dort kreuzt eine andere Straße ab Hauptstraße (Landesstraße) */
  const big = (nodeId: string, key: string, self: Corridor) =>
    corridorsAt(net, nodeId).some((o) => o !== self && !refsOf(o.ref).includes(key) && !!o.cls && classRank(o.cls) >= classRank('secondary'));
  // weitergeben entlang derselben Nummer, nächste Zählstelle zuerst (Breitensuche)
  for (let i = 0; i < queue.length; i++) {
    const x = net.corridors[queue[i]];
    const v = got.get(x.id)!;
    for (const nodeId of new Set([x.a, x.b])) {
      if (big(nodeId, v.key, x)) continue;
      for (const y of corridorsAt(net, nodeId)) {
        if (y === x || got.has(y.id) || !refsOf(y.ref).includes(v.key) || (x.cls && y.cls && x.cls !== y.cls)) continue;
        // Richtungsfahrbahn ↔ beide Richtungen: halbieren bzw. verdoppeln
        const [ox, oy] = [!!onewayDir(x), !!onewayDir(y)];
        const dtv = ox === oy ? v.dtv : ox ? v.dtv * 2 : v.dtv / 2;
        got.set(y.id, { dtv: Math.round(dtv), svz: v.svz, key: v.key });
        queue.push(y.id);
      }
    }
  }
  for (const [id, v] of got) {
    const c = net.corridors[id];
    if (c.dtv && !c.svz) continue; // eigener Wert bleibt
    touchCorridor(net, id);
    c.dtv = v.dtv;
    c.svz = v.svz;
    res.corridors++;
  }
  return res;
}
