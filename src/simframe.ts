/**
 * Bild der Simulation als kompakte Zahlenreihe für die Darstellung: je Fahrzeug (bzw. Wagen einer
 * Bahn) und Ampel eine Instanz mit Lage in Mercator (relativ zu einem Bezugspunkt), Richtung,
 * Farbe und Bremslicht — nach Form sortiert, damit jede Form in einem Aufruf gezeichnet wird.
 */
import type { LngLat } from './model';
import type { Simulation, VehicleKind } from './sim';

/** Formen in Zeichenreihenfolge */
export const MESHES = ['car', 'van', 'truck', 'bus', 'bike', 'tram', 'signal'] as const;
export type MeshName = (typeof MESHES)[number];
/** Zahlen je Instanz: dx, dy (Mercator), hx, hy (Richtung, Meter), Farbe, Bremslicht, Tempo (m/s) */
export const STRIDE = 7;

/** Farbtafel: 0–8 Pkw, 9 Lkw-Aufbau, 10 Bus, 11 frei, 12 Bahn, 13–15 Ampel grün/gelb/rot */
export const PALETTE = [
  '#e2e3e4', '#e2e3e4', '#c9ccd0', '#2e3033', '#8e959c', '#9b2c2c', '#2c4a7a', '#f1efe9', '#3d5c3a',
  '#e9e6df', '#d9443b', '#3d6fb6', '#e8e9ea', '#2fbf71', '#f5b82e', '#e5383b',
];

const SIGNAL_COLOR = { green: 13, amber: 14, red: 15 } as const;
const MESH_OF: Record<VehicleKind, number> = { car: 0, van: 1, truck: 2, bus: 3, bike: 4, tram: 5 };
/** Wagen einer Bahn: [Anfang, Ende] in Metern hinter der Front */
export const TRAM_PARTS: [number, number][] = [[0, 10.1], [10.1, 20.3], [20.3, 30]];

/** Mercator-Koordinaten (0…1) aus Länge/Breite */
export function mercator(lng: number, lat: number): [number, number] {
  return [(lng + 180) / 360, (180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))) / 360];
}

const M_PER_DEG = 111320;

export interface Frame {
  buf: Float32Array;
  /** Instanzen je Form (Reihenfolge wie MESHES) */
  counts: number[];
  /** Bezugspunkt (Mercator) */
  ref: [number, number];
}

/**
 * Bild schreiben. `origin` = Ursprung der lokalen Projektion des Netzes (lokal [0,0]).
 * `buf` wird wiederverwendet, wenn groß genug.
 */
export function writeFrame(sim: Simulation, origin: LngLat, buf?: Float32Array): Frame {
  const k = Math.cos((origin[1] * Math.PI) / 180);
  const ref = mercator(origin[0], origin[1]);
  const heads = sim.signalHeads();
  const counts = MESHES.map(() => 0);
  for (const v of sim.vehicles) counts[MESH_OF[v.kind]] += v.kind === 'tram' ? TRAM_PARTS.length : 1;
  counts[6] = heads.length;
  const total = counts.reduce((a, b) => a + b, 0);
  if (!buf || buf.length < total * STRIDE) buf = new Float32Array(Math.ceil(total * 1.3 + 64) * STRIDE);
  const at = [0];
  for (let i = 1; i < MESHES.length; i++) at[i] = at[i - 1] + counts[i - 1];
  const out = buf;
  const put = (mesh: number, x: number, y: number, hx: number, hy: number, color: number, brake: number, speed = 0) => {
    const o = at[mesh]++ * STRIDE;
    const [mx, my] = mercator(origin[0] + x / (M_PER_DEG * k), origin[1] + y / M_PER_DEG);
    out[o] = mx - ref[0];
    out[o + 1] = my - ref[1];
    out[o + 2] = hx;
    out[o + 3] = hy;
    out[o + 4] = color;
    out[o + 5] = brake;
    out[o + 6] = speed;
  };
  for (const v of sim.vehicles) {
    const brake = v.acc < -0.8 || v.v < 0.3 ? 1 : 0;
    if (v.kind === 'tram') {
      for (const [a, b] of TRAM_PARTS) {
        const pa = sim.pointBehind(v, a), pb = sim.pointBehind(v, b);
        const l = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) || 1;
        put(5, (pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[0] - pb[0]) / l, (pa[1] - pb[1]) / l, 12, brake, v.v);
      }
      continue;
    }
    const color = v.kind === 'truck' ? 9 : v.kind === 'bus' ? 10 : v.color;
    sim.displayPose(v);
    put(MESH_OF[v.kind], v.cx, v.cy, v.hx, v.hy, color, brake, v.v);
  }
  for (const s of heads) put(6, s.pos[0], s.pos[1], s.h[0], s.h[1], SIGNAL_COLOR[s.state], 0);
  return { buf: out, counts, ref };
}
