/** Varianten: Messlauf zusammenfassen und vergleichen. */
import type { Net } from './core/net';
import type { LngLat, Road } from './model';
import type { Network } from './network';
import type { MeasureRaw } from './sim';
import type { ProfileName, SimSettings } from './simdemand';

/** Werte eines Straßenzugs je Stunde */
export interface RoadStat {
  name: string;
  /** Länge (m) */
  len: number;
  /** Kfz/h im Querschnitt (beide Richtungen) */
  veh: number;
  /** Rad/h im Querschnitt */
  bike: number;
  /** ⌀ km/h, null = kein Verkehr */
  kmh: number | null;
  /** Verlust in Fz-min je Stunde */
  delay: number;
  /** längster und mittlerer Rückstau (m) */
  queue: number;
  qMean: number;
  /** ganz oder abschnittsweise für Kfz gesperrt */
  closed?: boolean;
}

export interface RunTotals {
  /** angekommene Kfz-Fahrten in der Messzeit */
  trips: number;
  /** Fahrten je Stunde */
  throughput: number;
  /** ⌀ Reisezeit und Verlustzeit je Fahrt (s) */
  meanTravel: number;
  meanDelay: number;
  /** Verlustzeit im Netz (Fz-h) */
  delayH: number;
  /** Fahrleistung (Fz-km) */
  vkm: number;
  /** ⌀ Geschwindigkeit (km/h) */
  meanSpeed: number;
  /** begonnene Fahrten, wartend an Zufahrten am Ende */
  started: number;
  backlog: number;
  /** längster Rückstau (m) */
  maxQueue: number;
}

/** Gespeicherter Messlauf im Projekt */
export interface MeasureRun {
  id: string;
  name: string;
  /** angelegt (ms seit 1970) */
  created: number;
  /** Messzeit (Uhrzeit s), Einschwingen (s) */
  from: number;
  to: number;
  warm: number;
  profile: ProfileName;
  seed: number;
  /** Fingerabdruck Netz und Nachfrage */
  netHash: string;
  demandHash: string;
  /** gesperrte Straßenzüge beim Lauf */
  closed: number;
  totals: RunTotals;
  roads: Record<string, RoadStat>;
  /** vereinfachte Linie je Straßenzug */
  geom: Record<string, LngLat[]>;
}

/** Zeiträume für Messläufe */
export const PERIODS = [
  { id: 'frueh', label: 'Frühspitze 7–9 Uhr', from: 7 * 3600, to: 9 * 3600 },
  { id: 'abend', label: 'Abendspitze 16–18 Uhr', from: 16 * 3600, to: 18 * 3600 },
  { id: 'frueh1', label: 'Spitzenstunde 7–8 Uhr', from: 7 * 3600, to: 8 * 3600 },
] as const;
export const WARM_UP = 1800;
export const RUN_SEED = 7;

// ---- Fingerabdrücke ------------------------------------------------------------

function fnv(s: string, h = 2166136261): number {
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Fingerabdruck des Netzes (unabhängig von der Reihenfolge) */
export function netHash(net: Net): string {
  let h = 2166136261;
  for (const id of Object.keys(net.corridors).sort()) h = fnv(JSON.stringify(net.corridors[id]), h);
  for (const id of Object.keys(net.nodes).sort()) h = fnv(JSON.stringify(net.nodes[id]), h);
  return h.toString(36);
}

/** Fingerabdruck der Nachfrage (ohne Signale) */
export function demandHash(sim: SimSettings | undefined): string {
  const { profile, demand, flow, entries, areas } = sim ?? {};
  return fnv(JSON.stringify([profile ?? null, demand ?? null, flow ?? null, entries ?? null, areas ?? null])).toString(36);
}

// ---- Messlauf zusammenfassen ----------------------------------------------------

const r1 = (x: number) => Math.round(x * 10) / 10;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;

/** Linie vereinfachen (Douglas-Peucker in Metern), auf 5 Stellen gerundet */
export function simplifyLine(pts: LngLat[], tol = 1.5): LngLat[] {
  if (pts.length <= 2) return pts.map((p) => [r5(p[0]), r5(p[1])]);
  const kx = 111320 * Math.cos((pts[0][1] * Math.PI) / 180), ky = 111320;
  const xy = pts.map((p) => [p[0] * kx, p[1] * ky]);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = xy[a], [bx, by] = xy[b];
    const dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy) || 1;
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((xy[i][0] - ax) * dy - (xy[i][1] - ay) * dx) / l;
      if (d > bd) [best, bd] = [i, d];
    }
    if (best > 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return pts.filter((_, i) => keep[i]).map((p) => [r5(p[0]), r5(p[1])]);
}

/** Kantensummen zu Werten je Straßenzug */
export function aggregateRun(
  net: Pick<Network, 'edges'>,
  raw: MeasureRaw,
  roads: Road[],
  meta: Omit<MeasureRun, 'totals' | 'roads' | 'geom' | 'closed'>,
): MeasureRun {
  const hours = Math.max(raw.seconds, 1) / 3600;
  const acc = new Map<string, { segLen: Map<string, number>; vt: number; vd: number; bd: number; loss: number; q: number; qm: number; closed: boolean }>();
  net.edges.forEach((e, i) => {
    let a = acc.get(e.roadId);
    if (!a) acc.set(e.roadId, (a = { segLen: new Map(), vt: 0, vd: 0, bd: 0, loss: 0, q: 0, qm: 0, closed: false }));
    const len = Math.max(0, ...e.lanes.filter((l) => l.cls !== 'ped').map((l) => l.length));
    a.segLen.set(e.segId, Math.max(a.segLen.get(e.segId) ?? 0, len));
    a.vt += raw.vt[i];
    a.vd += raw.vd[i];
    a.bd += raw.bd[i];
    a.loss += Math.max(0, raw.vt[i] - raw.vd[i] / Math.max(raw.speed[i], 0.5));
    a.q = Math.max(a.q, raw.qMax[i]);
    a.qm = Math.max(a.qm, raw.qMean[i]);
    if (e.noCar) a.closed = true;
  });
  const out: Record<string, RoadStat> = {};
  const geom: Record<string, LngLat[]> = {};
  let vt = 0, vd = 0, loss = 0, maxQueue = 0, closed = 0;
  for (const r of roads) {
    const a = acc.get(r.id);
    if (!a) continue;
    let len = 0;
    for (const l of a.segLen.values()) len += l;
    len = Math.max(len, 1);
    out[r.id] = {
      name: r.name,
      len: Math.round(len),
      veh: r1(a.vd / len / hours),
      bike: r1(a.bd / len / hours),
      kmh: a.vt > 1 ? r1((a.vd / a.vt) * 3.6) : null,
      delay: r1(a.loss / 60 / hours),
      queue: Math.round(a.q),
      qMean: r1(a.qm),
      ...(a.closed ? { closed: true } : {}),
    };
    geom[r.id] = simplifyLine(r.points);
    vt += a.vt;
    vd += a.vd;
    loss += a.loss;
    maxQueue = Math.max(maxQueue, a.q);
    if (a.closed) closed++;
  }
  return {
    ...meta,
    closed,
    totals: {
      trips: raw.trips,
      throughput: Math.round(raw.trips / hours),
      meanTravel: r1(raw.trips ? raw.travel / raw.trips : 0),
      meanDelay: r1(raw.delayN ? raw.delay / raw.delayN : 0),
      delayH: r1(loss / 3600),
      vkm: r1(vd / 1000),
      meanSpeed: r1(vt > 0 ? (vd / vt) * 3.6 : 0),
      started: raw.started,
      backlog: raw.backlog,
      maxQueue: Math.round(maxQueue),
    },
    roads: out,
    geom,
  };
}

// ---- Vergleich -----------------------------------------------------------------

export interface RoadDiff {
  id: string;
  name: string;
  /** in beiden, nur A, nur B */
  status: 'both' | 'onlyA' | 'onlyB';
  a?: RoadStat;
  b?: RoadStat;
  /** Änderung Kfz/h, relativ */
  d: number;
  rel: number | null;
  geom: LngLat[];
}

export interface TotalRow {
  key: keyof RunTotals;
  label: string;
  unit: string;
  a: number;
  b: number;
  d: number;
  pct: number | null;
  /** 1 mehr besser, -1 weniger besser */
  better: 1 | -1 | 0;
}

export interface Comparison {
  roads: RoadDiff[];
  totals: TotalRow[];
  /** größte Zu- und Abnahme */
  up: RoadDiff[];
  down: RoadDiff[];
  /** Straßenzüge nur in einem der Läufe */
  only: number;
  /** Kartenskala (Kfz/h) */
  scale: number;
  sameDemand: boolean;
  samePeriod: boolean;
}

export const TOTAL_ROWS: { key: keyof RunTotals; label: string; unit: string; better: 1 | -1 | 0 }[] = [
  { key: 'trips', label: 'Fahrten (angekommen)', unit: '', better: 1 },
  { key: 'throughput', label: 'Durchsatz', unit: 'Kfz/h', better: 1 },
  { key: 'meanTravel', label: '⌀ Reisezeit', unit: 's', better: -1 },
  { key: 'meanDelay', label: '⌀ Verlustzeit je Fahrt', unit: 's', better: -1 },
  { key: 'delayH', label: 'Verlustzeit gesamt', unit: 'Fz-h', better: -1 },
  { key: 'vkm', label: 'Fahrleistung', unit: 'Fz-km', better: 0 },
  { key: 'meanSpeed', label: '⌀ Geschwindigkeit', unit: 'km/h', better: 1 },
  { key: 'backlog', label: 'Warten an Zufahrten', unit: 'Kfz', better: -1 },
  { key: 'maxQueue', label: 'Längster Rückstau', unit: 'm', better: -1 },
];

/** gerundete Skala: 1, 2, 5 × 10ⁿ */
export function niceScale(x: number): number {
  const v = Math.max(10, x);
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** Zwei Messläufe gegenüberstellen (B gegenüber A) */
export function compareRuns(a: MeasureRun, b: MeasureRun, top = 5): Comparison {
  const roads: RoadDiff[] = [];
  for (const [id, x] of Object.entries(a.roads)) {
    const y = b.roads[id];
    if (y) roads.push({ id, name: y.name || x.name, status: 'both', a: x, b: y, d: r1(y.veh - x.veh), rel: x.veh >= 1 ? (y.veh - x.veh) / x.veh : null, geom: b.geom[id] ?? a.geom[id] ?? [] });
    else roads.push({ id, name: x.name, status: 'onlyA', a: x, d: r1(-x.veh), rel: x.veh >= 1 ? -1 : null, geom: a.geom[id] ?? [] });
  }
  for (const [id, y] of Object.entries(b.roads)) if (!a.roads[id]) roads.push({ id, name: y.name, status: 'onlyB', b: y, d: r1(y.veh), rel: null, geom: b.geom[id] ?? [] });
  const both = roads.filter((r) => r.status === 'both');
  // Skala ohne gesperrte Straßen
  const open = both.filter((r) => !r.a?.closed && !r.b?.closed);
  const mags = (open.length ? open : both).map((r) => Math.abs(r.d)).sort((x, y) => x - y);
  const p95 = mags.length ? mags[Math.min(mags.length - 1, Math.floor(mags.length * 0.95))] : 0;
  const totals = TOTAL_ROWS.map((t) => {
    const va = a.totals[t.key] ?? 0, vb = b.totals[t.key] ?? 0;
    return { ...t, a: va, b: vb, d: r1(vb - va), pct: Math.abs(va) > 1e-9 ? ((vb - va) / Math.abs(va)) * 100 : null };
  });
  // nennenswert: mindestens 1 Kfz/h Änderung
  const up = both.filter((r) => r.d >= 1).sort((x, y) => y.d - x.d || x.id.localeCompare(y.id)).slice(0, top);
  const down = both.filter((r) => r.d <= -1).sort((x, y) => x.d - y.d || x.id.localeCompare(y.id)).slice(0, top);
  return {
    roads,
    totals,
    up,
    down,
    only: roads.length - both.length,
    scale: niceScale(p95),
    sameDemand: a.demandHash === b.demandHash,
    samePeriod: a.from === b.from && a.to === b.to && a.profile === b.profile,
  };
}

/** Zahl deutsch formatiert */
export function fmtNum(x: number, digits = 0): string {
  return x.toLocaleString('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Änderung in Prozent mit Vorzeichen */
export function fmtPct(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return '–';
  const v = Math.round(p);
  return `${v > 0 ? '+' : v < 0 ? '−' : '±'}${fmtNum(Math.abs(v))} %`;
}

/** Änderung mit Vorzeichen */
export function fmtDelta(d: number, digits = 0): string {
  const v = Math.round(d * 10 ** digits) / 10 ** digits;
  return `${v > 0 ? '+' : v < 0 ? '−' : '±'}${fmtNum(Math.abs(v), digits)}`;
}
