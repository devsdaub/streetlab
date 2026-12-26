/**
 * Signalprogramme für Ampelknoten: Phasen mit Grünzeiten, Gelb und Räumzeit, Versatz für die
 * Grüne Welle. Reine Funktionen — genutzt von der Simulation und vom Kreuzungseditor.
 */
import type { Vec } from './geometry';
import type { EdgeDef, Network, NodeDef } from './network';

export type Turn = 'left' | 'straight' | 'right';
/** zwei Phasen · geschützt Linksabbiegen · jede Zufahrt einzeln */
export type SignalMode = 'zwei' | 'geschuetzt' | 'arme';

/** Gespeicherte Einstellung je Ampelknoten (alles optional = Vorgabe) */
export interface SignalPlan {
  mode?: SignalMode;
  /** Grünzeiten je Phase (s); fehlt = automatisch aus der Nachfrage (Webster) */
  greens?: number[];
  /** Versatz (s) gegenüber der Simulationsuhr */
  offset?: number;
}

export interface Phase {
  /** Zufahrten (Kanten-IDs) mit ihren freigegebenen Fahrbeziehungen */
  moves: { edge: string; turns: Turn[] }[];
  green: number;
  /** Linksabbieger fahren ohne Gegenverkehr */
  protectedLeft: boolean;
  /** Beginn im Umlauf (s) */
  start: number;
}

export interface Program {
  phases: Phase[];
  cycle: number;
  offset: number;
}

export const AMBER = 3;
export const ALL_RED = 2;
export const SIGNAL_MODES: { value: SignalMode; label: string }[] = [
  { value: 'zwei', label: 'Zwei Phasen' },
  { value: 'geschuetzt', label: 'Links geschützt' },
  { value: 'arme', label: 'Je Zufahrt' },
];

/** Richtung am Anfang bzw. Ende einer Linie */
export const heading = (pts: Vec[], atEnd: boolean): number => {
  const [a, b] = atEnd ? [pts[pts.length - 2], pts[pts.length - 1]] : [pts[0], pts[1]];
  return Math.atan2(b[1] - a[1], b[0] - a[0]);
};

export const turnOf = (h0: number, h1: number): Turn => {
  let d = h1 - h0;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d) < Math.PI / 5 ? 'straight' : d > 0 ? 'left' : 'right';
};

/** Fahrbeziehung durch einen Knoten (aus den Spurverbindungen) */
export interface Movement {
  node: string;
  edge: string;
  turn: Turn;
  /** Richtung der Zufahrt am Knoten */
  heading: number;
}

/**
 * Knoten einer Verbindung: bei verkürzten Armen liegt das Ende der Zufahrt bzw. der Anfang der
 * Ausfahrt an einem Übergang — maßgeblich ist dann der Kreuzungsknoten auf der anderen Seite.
 */
export function connNode(nodes: Map<string, NodeDef>, from: EdgeDef, to: EdgeDef): NodeDef {
  const a = nodes.get(from.to)!;
  if (a.kind === 'junction') return a;
  const b = nodes.get(to.from);
  return b?.kind === 'junction' ? b : a;
}

/** Alle Fahrbeziehungen je Knoten-ID */
export function movements(net: Network): Map<string, Movement[]> {
  const nodeById = new Map([...net.nodes.values()].map((n) => [n.id, n]));
  const edgeById = new Map(net.edges.map((e) => [e.id, e]));
  const out = new Map<string, Movement[]>();
  const seen = new Set<string>();
  for (const c of net.conns) {
    // Zufahrt ohne Ampel: nicht im Signalplan
    if (c.unsignalled) continue;
    const from = edgeById.get(c.from), to = edgeById.get(c.to);
    const lf = from?.lanes.find((l) => l.index === c.fromLane), lt = to?.lanes.find((l) => l.index === c.toLane);
    if (!from || !to || !lf || !lt || lf.shape.length < 2 || lt.shape.length < 2) continue;
    const own = connNode(nodeById, from, to);
    // Kreuzungsanlage: ein Programm am tragenden Knoten
    const node = (own.anlage && net.nodes.get(own.anlage)) || own;
    const turn = turnOf(heading(lf.shape, true), heading(lt.shape, false));
    const k = `${node.id}|${from.id}|${turn}`;
    if (seen.has(k)) continue;
    seen.add(k);
    let list = out.get(node.id);
    if (!list) out.set(node.id, (list = []));
    list.push({ node: node.id, edge: from.id, turn, heading: heading(lf.shape, true) });
  }
  return out;
}

/** Zufahrten nach Achse gruppieren (gleiche oder Gegenrichtung = eine Achse) */
function axes(moves: Movement[]): string[][] {
  const edges = [...new Set(moves.map((m) => m.edge))];
  const head = new Map(moves.map((m) => [m.edge, m.heading]));
  if (!edges.length) return [];
  const ref = head.get(edges[0])!;
  const g: string[][] = [[], []];
  for (const e of edges) {
    let d = Math.abs(head.get(e)! - ref) % Math.PI;
    if (d > Math.PI / 2) d = Math.PI - d;
    g[d < Math.PI / 4 ? 0 : 1].push(e);
  }
  return g.filter((x) => x.length);
}

/**
 * Signalprogramm eines Knotens aus seinen Fahrbeziehungen und der Einstellung. Kreuzungsanlage
 * (clash = Zufahrten mit sich kreuzenden Wegen): Phasen so, dass sich keine Wege kreuzen.
 */
export function buildProgram(moves: Movement[], plan: SignalPlan = {}, clash?: [string, string][], bundle: string[][] = []): Program {
  const mode = plan.mode ?? 'zwei';
  const turnsOf = (edge: string) => [...new Set(moves.filter((m) => m.edge === edge).map((m) => m.turn))];
  const phases: Omit<Phase, 'start'>[] = [];
  // Äste einer Zufahrt: Richtung der ersten, immer in denselben Phasen
  const head = new Map(moves.map((m) => [m.edge, m.heading]));
  for (const g of bundle) for (const e of g) if (head.has(g[0])) head.set(e, head.get(g[0])!);
  const groups = axes(moves.map((m) => ({ ...m, heading: head.get(m.edge)! })));
  const unitOf = new Map(bundle.flatMap((g) => g.map((e) => [e, g[0]] as const)));
  const units = [...new Set(groups.flat().map((e) => unitOf.get(e) ?? e))];
  const members = (u: string) => groups.flat().filter((e) => (unitOf.get(e) ?? e) === u);
  const sets = clash && mode !== 'arme' ? clashFree(units, clash.map(([a, b]) => [unitOf.get(a) ?? a, unitOf.get(b) ?? b] as [string, string]).filter(([a, b]) => a !== b)) : null;
  if (sets) {
    for (const g of sets) phases.push({ moves: g.flatMap(members).map((e) => ({ edge: e, turns: turnsOf(e) })), green: 20, protectedLeft: true });
  } else if (mode === 'arme') {
    for (const g of groups) for (const e of g) phases.push({ moves: [{ edge: e, turns: turnsOf(e) }], green: 15, protectedLeft: true });
  } else if (mode === 'geschuetzt') {
    for (const g of groups) {
      const main = g.map((e) => ({ edge: e, turns: turnsOf(e).filter((t) => t !== 'left') })).filter((m) => m.turns.length);
      const left = g.map((e) => ({ edge: e, turns: turnsOf(e).filter((t) => t === 'left') })).filter((m) => m.turns.length);
      if (main.length) phases.push({ moves: main, green: 20, protectedLeft: false });
      if (left.length) phases.push({ moves: left, green: 8, protectedLeft: true });
    }
  } else {
    for (const g of groups) phases.push({ moves: g.map((e) => ({ edge: e, turns: turnsOf(e) })), green: 25, protectedLeft: false });
  }
  // nur eine Achse: Fußgängerphase dazu, damit das Signal wechselt
  if (phases.length === 1) phases.push({ moves: [], green: 12, protectedLeft: false });
  const greens = plan.greens?.length === phases.length ? plan.greens : null;
  let t = 0;
  const out: Phase[] = phases.map((p, i) => {
    const green = Math.max(3, Math.min(180, greens?.[i] ?? p.green));
    const ph = { ...p, green, start: t };
    t += green + AMBER + ALL_RED;
    return ph;
  });
  const cycle = t;
  const offset = (((plan.offset ?? 0) % cycle) + cycle) % cycle;
  return { phases: out, cycle, offset };
}

/** Phasen ohne kreuzende Wege nur bei wenigen Zufahrten; sonst Phasen nach Achsen */
const MAX_CLEAR_PHASES = 3;
const MAX_CLEAR_ENTRIES = 3;

/**
 * Phasen einer Kreuzungsanlage ohne kreuzende Wege: wenigste Phasen (Suche), dann jede Zufahrt
 * in jede verträgliche Phase dazu. null = mehr als MAX_CLEAR_PHASES nötig.
 */
function clashFree(list: string[], clash: [string, string][]): string[][] | null {
  const bad = new Set(clash.map(([a, b]) => `${a}|${b}`));
  const hits = (a: string, b: string) => bad.has(`${a}|${b}`) || bad.has(`${b}|${a}`);
  if (list.length > MAX_CLEAR_ENTRIES) return null;
  const color = new Array<number>(list.length).fill(-1);
  let best: number[] | null = null;
  let bestN = MAX_CLEAR_PHASES + 1;
  const search = (i: number, used: number) => {
    if (used >= bestN) return;
    if (i === list.length) return void ((best = color.slice()), (bestN = used));
    for (let k = 0; k <= used && k < MAX_CLEAR_PHASES; k++) {
      if (!list.every((x, j) => color[j] !== k || !hits(x, list[i]))) continue;
      color[i] = k;
      search(i + 1, Math.max(used, k + 1));
      color[i] = -1;
    }
  };
  search(0, 0);
  if (!best) return null;
  const sets: string[][] = [];
  (best as number[]).forEach((k, i) => (sets[k] ??= []).push(list[i]));
  for (const g of sets) for (const e of list) if (!g.includes(e) && g.every((x) => !hits(x, e))) g.push(e);
  return sets;
}

/** Mindestgrün (s) und Verlustzeit je Phase (s) für automatische Pläne */
export const MIN_GREEN = 8;
const LOST = 4;

/**
 * Webster: Umlauf C = (1,5 L + 5) / (1 − Y) aus den maßgebenden Belastungsgraden y = q/s je
 * Phase (60–90 s), Grünzeiten im Verhältnis der y, mindestens Mindestgrün.
 */
export function webster(y: number[]): number[] {
  const n = y.length;
  if (!n) return [];
  const sum = y.reduce((a, b) => a + b, 0);
  const Y = Math.min(0.85, sum);
  const C = Math.max(60, Math.min(90, (1.5 * n * LOST + 5) / (1 - Y)));
  const avail = C - n * (AMBER + ALL_RED);
  return y.map((v) => Math.max(MIN_GREEN, Math.round(avail * (sum > 0 ? v / sum : 1 / n))));
}

/** Grünzeiten eines Programms ersetzen (Beginn und Umlauf neu), gleiches Objekt */
export function setGreens(p: Program, greens: number[]) {
  let t = 0;
  p.phases.forEach((ph, i) => {
    ph.green = Math.max(3, Math.min(180, greens[i] ?? ph.green));
    ph.start = t;
    t += ph.green + AMBER + ALL_RED;
  });
  p.cycle = t;
}

/** Zustand einer Phase zur Zeit t: 0 = rot, 1 = gelb, 2 = grün */
export function phaseState(p: Program, i: number, time: number): 0 | 1 | 2 {
  const tc = (((time + p.offset) % p.cycle) + p.cycle) % p.cycle;
  const ph = p.phases[i];
  const d = tc - ph.start;
  return d >= 0 && d < ph.green ? 2 : d >= ph.green && d < ph.green + AMBER ? 1 : 0;
}

/** Phasen, in denen eine Fahrbeziehung Grün hat */
export function phasesOf(p: Program, edge: string, turn: Turn): number[] {
  const out: number[] = [];
  p.phases.forEach((ph, i) => {
    if (ph.moves.some((m) => m.edge === edge && m.turns.includes(turn))) out.push(i);
  });
  return out;
}

/** Beschriftung einer Phase aus Straßennamen und Fahrbeziehungen */
export function phaseLabel(ph: Phase, nameOf: (edge: string) => string): string {
  if (!ph.moves.length) return 'Fußgänger';
  const names = [...new Set(ph.moves.map((m) => nameOf(m.edge)))].join(' / ');
  const turns = new Set(ph.moves.flatMap((m) => m.turns));
  const what = turns.size === 1 && turns.has('left') ? 'links' : turns.has('left') ? 'alle Richtungen' : 'geradeaus/rechts';
  return `${names} · ${what}`;
}

/** Geradeaus-Fortsetzung je Kante (über Spurverbindungen, Kfz-Spuren) */
export function straightNext(net: Network): Map<string, string> {
  const edgeById = new Map(net.edges.map((e) => [e.id, e]));
  const out = new Map<string, string>();
  for (const c of net.conns) {
    const from = edgeById.get(c.from), to = edgeById.get(c.to);
    const lf = from?.lanes.find((l) => l.index === c.fromLane), lt = to?.lanes.find((l) => l.index === c.toLane);
    if (!from || !to || !lf || !lt || lf.cls !== 'car' || lf.shape.length < 2 || lt.shape.length < 2) continue;
    if (to.segId === from.segId || out.has(from.id)) continue;
    if (turnOf(heading(lf.shape, true), heading(lt.shape, false)) === 'straight') out.set(from.id, to.id);
  }
  return out;
}

/**
 * Grüne Welle durch eine Zufahrt: der Straßenzug, der geradeaus durch sie führt (stromauf bis
 * zum Anfang, stromab bis zum Ende), bekommt einen gemeinsamen Umlauf und Versätze, sodass eine
 * Kolonne mit der Progressionsgeschwindigkeit an jedem Knoten bei Beginn ihrer Grünphase ankommt.
 * Ergebnis: neue Einstellungen je Knotenschlüssel.
 */
export function greenWave(net: Network, approach: string, speedKmh: number, plans: Record<string, SignalPlan>): Record<string, SignalPlan> {
  const nodeById = new Map([...net.nodes.values()].map((n) => [n.id, n]));
  const edgeById = new Map(net.edges.map((e) => [e.id, e]));
  const next = straightNext(net);
  const prev = new Map<string, string>();
  for (const [a, b] of next) if (!prev.has(b)) prev.set(b, a);
  // Anfang suchen
  let start = approach;
  for (let i = 0, seen = new Set([start]); i < 50 && prev.has(start) && !seen.has(prev.get(start)!); i++) seen.add((start = prev.get(start)!));
  const moves = movements(net);
  const v = Math.max(1, speedKmh / 3.6);
  const hits: { key: string; arrive: number; plan: SignalPlan; moves: Movement[]; edge: string; clash?: [string, string][]; bundle?: string[][] }[] = [];
  let dist = 0;
  const seen = new Set<string>();
  for (let id: string | undefined = start; id && !seen.has(id); id = next.get(id)) {
    seen.add(id);
    const e = edgeById.get(id)!;
    dist += e.lanes.find((l) => l.cls === 'car')?.length ?? e.lanes[0]?.length ?? 0;
    // bei verkürzten Armen liegt der Ampelknoten hinter einem Übergang
    const to = edgeById.get(next.get(id) ?? '');
    const n0 = to ? connNode(nodeById, e, to) : nodeById.get(e.to);
    const n = (n0?.anlage && net.nodes.get(n0.anlage)) || n0;
    if (n?.control !== 'signals' || n.kind !== 'junction') continue;
    const m = moves.get(n.id) ?? [];
    if (m.some((x) => x.edge === id && x.turn === 'straight') && !hits.some((x) => x.key === n.key)) hits.push({ key: n.key, arrive: dist / v, plan: plans[n.key] ?? {}, moves: m, edge: id, clash: n.clash, bundle: n.bundle });
  }
  if (!hits.length) return {};
  const cycle = Math.max(...hits.map((x) => buildProgram(x.moves, x.plan, x.clash, x.bundle).cycle));
  const out: Record<string, SignalPlan> = {};
  for (const x of hits) {
    let p = buildProgram(x.moves, x.plan, x.clash, x.bundle);
    // auf den gemeinsamen Umlauf strecken: Mehrzeit geht an die Phasen der Welle
    if (p.cycle < cycle) {
      const extra = cycle - p.cycle;
      const mine = phasesOf(p, x.edge, 'straight');
      const greens = p.phases.map((ph, i) => ph.green + (mine.includes(i) ? extra / Math.max(1, mine.length) : 0));
      p = buildProgram(x.moves, { ...x.plan, greens }, x.clash, x.bundle);
    }
    const ph = p.phases[phasesOf(p, x.edge, 'straight')[0] ?? 0];
    const offset = (((ph.start - x.arrive) % cycle) + cycle) % cycle;
    out[x.key] = { ...x.plan, greens: p.phases.map((q) => Math.round(q.green * 10) / 10), offset: Math.round(offset * 10) / 10 };
  }
  return out;
}
