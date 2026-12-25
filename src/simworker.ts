/// <reference lib="webworker" />
/**
 * Simulation im Web Worker: rechnet unabhängig von der Darstellung, schickt Bilder (Float32Array,
 * übertragen statt kopiert), Kennzahlen und Verkehrslage zurück. Protokoll siehe SimView.
 */
import { localProjection } from './geometry';
import type { LngLat } from './model';
import type { Network } from './network';
import { Simulation, type MeasureRaw, type SimConfig } from './sim';
import { writeFrame } from './simframe';

export type ToWorker =
  | { t: 'init'; net: Pick<Network, 'nodes' | 'edges' | 'conns'>; origin: LngLat; cfg: Partial<SimConfig>; time: number; populate: number }
  | { t: 'config'; cfg: Partial<SimConfig> }
  /** dt simulierte Sekunden rechnen (höchstens budget ms), danach ein Bild */
  | { t: 'advance'; dt: number; budget: number; buf?: ArrayBuffer }
  | { t: 'ff'; seconds: number }
  | { t: 'populate'; n: number }
  | { t: 'stats' }
  /** Tests: jeder Schritt kostet zusätzlich so viele ms */
  | { t: 'debug'; stepCost: number }
  /** Messlauf in eigener Simulation */
  | { t: 'measure'; net: Pick<Network, 'nodes' | 'edges' | 'conns'>; origin: LngLat; cfg: Partial<SimConfig>; warm: number; secs: number };

export type FromWorker =
  | { t: 'frame'; buf: ArrayBuffer; counts: number[]; ref: [number, number]; time: number; done: number; ms: number }
  /** angefordert, aber noch kein ganzer Schritt fällig */
  | { t: 'idle' }
  /** series: neue Einträge seit dem letzten Mal (seriesReset: ganzer Verlauf) */
  | { t: 'stats'; stats: ReturnType<Simulation['stats']>; level: Float32Array; queue: Float32Array; count: Uint16Array; series: Simulation['series']; seriesReset: boolean; entries: ReturnType<Simulation['entries']> }
  | { t: 'ff'; done: number; of: number }
  | { t: 'measured'; raw: MeasureRaw }
  | { t: 'error'; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;
let sim: Simulation | null = null;
let origin: LngLat = [0, 0];
let lastStats = 0;
let spare: Float32Array | undefined;
/** angefangener Schritt (s) */
let owed = 0;
/** zuletzt übertragener Eintrag des Verlaufs */
let seriesLast: Simulation['series'][number] | null = null;
let stepCost = 0;

/** Schritt; in Tests künstlich verteuert */
function step(s: Simulation) {
  s.step(0.1);
  if (stepCost) for (const end = performance.now() + stepCost; performance.now() < end; );
}

const post = (m: FromWorker, transfer: Transferable[] = []) => ctx.postMessage(m, transfer);

function sendStats() {
  if (!sim) return;
  lastStats = performance.now();
  const at = seriesLast ? sim.series.lastIndexOf(seriesLast) : -1;
  const series = at >= 0 ? sim.series.slice(at + 1) : sim.series.slice(-24 * 60);
  seriesLast = sim.series[sim.series.length - 1] ?? null;
  post({
    t: 'stats',
    stats: sim.stats(),
    level: sim.metrics.level.slice(),
    queue: sim.metrics.queue.slice(),
    count: sim.metrics.count.slice(),
    series,
    seriesReset: at < 0,
    entries: sim.entries(),
  });
}

function frame(done: number, ms: number) {
  if (!sim) return;
  const f = writeFrame(sim, origin, spare);
  spare = undefined;
  post({ t: 'frame', buf: f.buf.buffer as ArrayBuffer, counts: f.counts, ref: f.ref, time: sim.time, done, ms }, [f.buf.buffer]);
}

/** Messlauf mit festen Schritten */
function measure(m: Extract<ToWorker, { t: 'measure' }>) {
  const proj = localProjection(m.origin);
  const run = new Simulation({ ...m.net, toLocal: proj.fwd, toLngLat: proj.inv }, m.cfg);
  run.populate(run.autoCount());
  const warm = Math.round(m.warm * 10), all = warm + Math.round(m.secs * 10);
  let last = performance.now();
  for (let i = 0; i < all; i++) {
    if (i === warm) run.startMeasure();
    run.step(0.1);
    if (performance.now() - last > 200) {
      last = performance.now();
      post({ t: 'ff', done: (i + 1) / 10, of: all / 10 });
    }
  }
  if (!warm) run.startMeasure();
  post({ t: 'measured', raw: run.measureResult()! });
}

ctx.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    if (m.t === 'measure') return measure(m);
    if (m.t === 'debug') return void (stepCost = m.stepCost);
    if (m.t === 'init') {
      origin = m.origin;
      const proj = localProjection(origin);
      const net: Network = { ...m.net, toLocal: proj.fwd, toLngLat: proj.inv };
      sim = new Simulation(net, m.cfg);
      seriesLast = null;
      sim.time = m.time;
      if (m.populate) sim.populate(m.populate < 0 ? sim.autoCount() : m.populate);
      frame(0, 0);
      sendStats();
    } else if (!sim) return;
    else if (m.t === 'config') {
      sim.configure(m.cfg);
      sendStats();
    } else if (m.t === 'advance') {
      if (m.buf) spare = new Float32Array(m.buf);
      // feste Schritte von 0,1 s; Rechenzeit begrenzt (Zeitraffer drosselt sich selbst)
      const t0 = performance.now();
      owed += m.dt;
      let done = 0;
      while (owed >= 0.1 - 1e-9) {
        step(sim);
        owed -= 0.1;
        done += 0.1;
        if (performance.now() - t0 > m.budget) {
          owed = Math.min(owed, 0.1);
          break;
        }
      }
      if (done) frame(done, performance.now() - t0);
      else post({ t: 'idle' });
      if (performance.now() - lastStats > 400) sendStats();
    } else if (m.t === 'ff') {
      // vorspulen ohne Bilder, mit Fortschritt
      let t = 0, last = performance.now();
      while (t < m.seconds - 1e-6) {
        step(sim);
        t += 0.1;
        if (performance.now() - last > 200) {
          last = performance.now();
          post({ t: 'ff', done: t, of: m.seconds });
        }
      }
      post({ t: 'ff', done: m.seconds, of: m.seconds });
      frame(0, 0);
      sendStats();
    } else if (m.t === 'populate') {
      sim.populate(m.n);
      frame(0, 0);
      sendStats();
    } else if (m.t === 'stats') sendStats();
  } catch (err) {
    post({ t: 'error', message: String((err as Error)?.stack ?? err) });
  }
};
