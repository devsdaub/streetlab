/**
 * Querungs- und Mittelinseln (OSM crossing:island, traffic_calming=island, area:highway=traffic_island):
 * erhöhte Insel auf der Grenze zwischen den Fahrtrichtungen. Spuren bleiben unverändert.
 */
import type { Feature, Polygon } from 'geojson';
import { leftNormal, localProjection, type Vec } from './geometry';
import { leftEdge, levelOf, type LngLat, type Road, type Strip } from './model';

/** Länge und Breite einer Insel (m) */
export const ISLAND_LEN = 7;
export const ISLAND_W = 1.6;

/** Querlage der Richtungsgrenze im Querschnitt (+ = links); null = Einbahn */
export function medianOffset(prof: Strip[]): number | null {
  let left = leftEdge(prof);
  let back: number | null = null, fwd: number | null = null;
  for (const s of prof) {
    if (s.type === 'drive' || s.type === 'bus' || s.type === 'tram') {
      if (s.dir === -1) back = left - s.width;
      else if (fwd === null) fwd = left;
    }
    left -= s.width;
  }
  return back !== null && fwd !== null ? (back + fwd) / 2 : null;
}

export function islandFeatures(road: Road): Feature<Polygon>[] {
  if (!road.islands?.length) return [];
  const proj = localProjection(road.points[0]);
  const pts = road.points.map(proj.fwd);
  const out: Feature<Polygon>[] = [];
  for (const f of road.islands) {
    const c = proj.fwd(f.p);
    let t: Vec = [1, 0], bd = Infinity, seg = 0;
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1;
      const u = Math.max(0, Math.min(1, ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy) / (l * l)));
      const d = Math.hypot(a[0] + dx * u - c[0], a[1] + dy * u - c[1]);
      if (d < bd) [bd, t, seg] = [d, [dx / l, dy / l], i - 1];
    }
    const prof = f.section === 0 ? road.profile : road.sections?.[f.section - 1]?.profile ?? road.profile;
    const off = medianOffset(prof);
    if (off === null) continue;
    const n = leftNormal(t);
    const lv = levelOf(road, seg);
    const at = (x: number, y: number): LngLat => proj.inv([c[0] + t[0] * x + n[0] * (off + y), c[1] + t[1] * x + n[1] * (off + y)]);
    /** Stadion: Halbkreise an den Enden */
    const ring = (len: number, w: number): [number, number][] => {
      const r = w / 2, h = len / 2 - r, k = 8;
      const arc = (cx: number, a0: number): [number, number][] => Array.from({ length: k + 1 }, (_, j) => [cx + r * Math.cos(a0 + (Math.PI * j) / k), r * Math.sin(a0 + (Math.PI * j) / k)]);
      return [...arc(h, -Math.PI / 2), ...arc(-h, Math.PI / 2)];
    };
    const poly = (r: [number, number][], color: string, rank: number) =>
      out.push({ type: 'Feature', properties: { roadId: road.id, color, rank, kind: 'island', ...(lv ? { lv } : {}) }, geometry: { type: 'Polygon', coordinates: [[...r, r[0]].map(([x, y]) => at(x, y))] } });
    poly(ring(ISLAND_LEN, ISLAND_W), '#ece4d8', 7);
    poly(ring(ISLAND_LEN - 0.5, ISLAND_W - 0.5), '#b9b3a8', 8);
  }
  return out;
}
