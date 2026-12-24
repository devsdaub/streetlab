/**
 * Tageszeit: Abenddämmerung und Nacht dunkeln die Karte ab, Straßenlaternen und Scheinwerfer
 * leuchten. „Automatisch“ folgt der Uhr der Simulation (ohne Simulation: Tag).
 */
import type { Map as MapLibre } from 'maplibre-gl';
import type { Feature, Point } from 'geojson';
import { localProjection, pointAt, polylineLength, type Vec } from './geometry';
import { BRIDGE_FILL_LAYERS, BRIDGE_FIRST, EMPTY, setData } from './map';
import { leftEdge, levelOf, type Road } from './model';
import type { Store } from './store';

export type DayMode = 'auto' | 'day' | 'dusk' | 'night';
export const DAY_LABELS: Record<DayMode, string> = { auto: 'Automatisch', day: 'Tag', dusk: 'Abend', night: 'Nacht' };

const KEY = 'streetlab.daylight';
const LAMP_STEP = 30;
const MAX_LAMPS = 40000;

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/** Dunkelheit 0…1 zur Uhrzeit (Sekunden seit Mitternacht) */
export function darknessAt(seconds: number) {
  const h = (((seconds / 3600) % 24) + 24) % 24;
  if (h >= 7.5 && h <= 17.5) return 0;
  if (h > 17.5 && h < 20) return smooth((h - 17.5) / 2.5);
  if (h >= 5 && h < 7.5) return 1 - smooth((h - 5) / 2.5);
  return 1;
}

/** Farbe `color` wie unter der Abdunklung (Anteil k), Deckkraft bleibt */
export function shadeColor(rgb: number[], k: number): unknown[] {
  const ch = (i: number) => ['+', ['*', ['at', i, ['var', 'c']], 1 - k], rgb[i] * k];
  return ['let', 'c', ['to-rgba', ['to-color', ['get', 'color']]], ['rgba', ch(0), ch(1), ch(2), ['at', 3, ['var', 'c']]]];
}

/** Laternen entlang der Straßenränder, versetzt auf beiden Seiten */
export function lampPoints(roads: Road[], step = LAMP_STEP): Feature<Point>[] {
  const out: Feature<Point>[] = [];
  for (const r of roads) {
    if (r.points.length < 2 || !r.profile.length) continue;
    const proj = localProjection(r.points[0]);
    const line = r.points.map((p) => proj.fwd(p));
    const len = polylineLength(line);
    if (len < 8) continue;
    const total = r.profile.reduce((s, x) => s + x.width, 0);
    const left = leftEdge(r.profile) - 0.6;
    const right = leftEdge(r.profile) - total + 0.6;
    const both = total > 14;
    const sides = (k: number) => (both ? [left, right] : total < 4 ? [left] : [k % 2 ? right : left]);
    const n = Math.max(1, Math.round(len / step));
    let seg = 0, acc = 0;
    for (let k = 0; k < n; k++) {
      const s = ((k + 0.5) / n) * len;
      while (seg < line.length - 2 && acc + Math.hypot(line[seg + 1][0] - line[seg][0], line[seg + 1][1] - line[seg][1]) < s) {
        acc += Math.hypot(line[seg + 1][0] - line[seg][0], line[seg + 1][1] - line[seg][1]);
        seg++;
      }
      // im Tunnel keine Laternen sichtbar
      const lv = levelOf(r, seg);
      if (lv < 0) continue;
      const { p, t } = pointAt(line, s);
      for (const off of sides(k)) {
        const q: Vec = [p[0] - t[1] * off, p[1] + t[0] * off];
        out.push({ type: 'Feature', properties: { lv }, geometry: { type: 'Point', coordinates: proj.inv(q) } });
      }
    }
    if (out.length > MAX_LAMPS) break;
  }
  return out;
}

export class Daylight {
  mode: DayMode;
  /** aktuelle Dunkelheit 0…1 */
  darkness = 0;
  private clock: number | null = null;
  private lampsDirty = true;
  private timer = 0;
  /** Anzahl Laternen (für Tests) */
  lamps = 0;
  /** nach jeder Änderung der Dunkelheit (z. B. Fahrzeuge, Gebäude) */
  listeners: ((d: number) => void)[] = [];

  constructor(
    private map: MapLibre,
    private store: Store,
  ) {
    let m: string | null = null;
    try {
      m = localStorage.getItem(KEY);
    } catch {
      /* Standard */
    }
    this.mode = m && m in DAY_LABELS ? (m as DayMode) : 'auto';
    const world: Feature = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]]] } };
    map.addSource('ambience-shade', { type: 'geojson', data: { type: 'FeatureCollection', features: [world] } });
    map.addSource('ambience-lamps', { type: 'geojson', data: EMPTY });
    const top = map.getLayer('sim') ? 'sim' : undefined;
    // Gelände unter den Brücken, Brücken eigens
    const ground = map.getLayer(BRIDGE_FIRST) ? BRIDGE_FIRST : top;
    const shade = (id: string, extra: object, before: string | undefined) =>
      map.addLayer({ id, type: 'fill', ...extra, layout: { visibility: 'none' }, paint: { 'fill-color': '#0a1430', 'fill-opacity': 0, 'fill-antialias': false } } as any, before);
    const lamps = (suffix: string, filter: unknown, before: string | undefined) => {
      map.addLayer(
        {
          id: `ambience-glow${suffix}`,
          type: 'circle',
          source: 'ambience-lamps',
          filter: filter as any,
          minzoom: 14,
          layout: { visibility: 'none' },
          paint: {
            // etwa 11 m Lichtkreis
            'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 14, 1.8, 22, 450],
            'circle-color': '#ffc66e',
            'circle-blur': 1,
            'circle-opacity': 0,
            'circle-pitch-alignment': 'map',
          },
        },
        before,
      );
      map.addLayer(
        {
          id: `ambience-lamps${suffix}`,
          type: 'circle',
          source: 'ambience-lamps',
          filter: filter as any,
          minzoom: 15.5,
          layout: { visibility: 'none' },
          paint: {
            'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 15.5, 0.8, 22, 22],
            'circle-color': '#fff4d8',
            'circle-blur': 0.4,
            'circle-opacity': 0,
            'circle-pitch-alignment': 'map',
          },
        },
        before,
      );
    };
    shade('ambience-shade', { source: 'ambience-shade' }, ground);
    lamps('', ['<=', ['get', 'lv'], 0], ground);
    // Laternen auf Brücken über den Brücken
    if (ground !== top) lamps('-b', ['>', ['get', 'lv'], 0], top);
    store.on(() => {
      this.lampsDirty = true;
      if (this.darkness > 0) this.scheduleLamps();
    });
    this.apply();
  }

  setMode(m: DayMode) {
    this.mode = m;
    try {
      localStorage.setItem(KEY, m);
    } catch {
      /* egal */
    }
    this.apply();
  }

  /** Simulationsuhr (Sekunden) oder null ohne Simulation */
  setClock(seconds: number | null) {
    this.clock = seconds;
    if (this.mode === 'auto') this.apply();
  }

  /** Dunkelheit aus Modus und Uhr */
  target() {
    switch (this.mode) {
      case 'day':
        return 0;
      case 'dusk':
        return 0.55;
      case 'night':
        return 1;
      default:
        return this.clock === null ? 0 : darknessAt(this.clock);
    }
  }

  private scheduleLamps() {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.updateLamps(), 300);
  }

  private updateLamps() {
    clearTimeout(this.timer);
    if (!this.lampsDirty) return;
    this.lampsDirty = false;
    const pts = lampPoints(this.store.project.roads);
    this.lamps = pts.length;
    setData(this.map, 'ambience-lamps', { type: 'FeatureCollection', features: pts });
  }

  apply() {
    const d = Math.round(this.target() * 100) / 100;
    if (d === this.darkness && this.map.getLayoutProperty('ambience-shade', 'visibility') === (d > 0 ? 'visible' : 'none')) return;
    this.darkness = d;
    const vis = d > 0 ? 'visible' : 'none';
    if (d > 0) this.updateLamps();
    // Dämmerung violett-warm, Nacht tiefblau
    const dusk = [74, 40, 84], night = [8, 18, 46];
    const k = smooth((d - 0.3) / 0.6);
    const col = dusk.map((c, i) => Math.round(c + (night[i] - c) * k));
    // Laternen gehen erst in der Dämmerung an
    const lamp = smooth((d - 0.25) / 0.5);
    const has = (id: string) => !!this.map.getLayer(id);
    this.map.setPaintProperty('ambience-shade', 'fill-color', `rgb(${col.join(',')})`);
    this.map.setPaintProperty('ambience-shade', 'fill-opacity', 0.7 * d);
    this.map.setLayoutProperty('ambience-shade', 'visibility', vis);
    // Brücken liegen über der Abdunklung: Farbe genauso mischen
    const color = d > 0 ? shadeColor(col, 0.7 * d) : ['get', 'color'];
    for (const id of BRIDGE_FILL_LAYERS.filter(has)) this.map.setPaintProperty(id, 'fill-color', color);
    for (const id of ['ambience-glow', 'ambience-glow-b'].filter(has)) this.map.setPaintProperty(id, 'circle-opacity', 0.5 * lamp);
    for (const id of ['ambience-lamps', 'ambience-lamps-b'].filter(has)) this.map.setPaintProperty(id, 'circle-opacity', 0.95 * lamp);
    for (const id of ['ambience-glow', 'ambience-lamps', 'ambience-glow-b', 'ambience-lamps-b'].filter(has)) this.map.setLayoutProperty(id, 'visibility', lamp > 0 ? 'visible' : 'none');
    for (const f of this.listeners) f(d);
  }
}
