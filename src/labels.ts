/** Straßennamen in der Karte, entlang der Straße beschriftet. */
import type { Map as MapLibre } from 'maplibre-gl';
import type { Feature, LineString } from 'geojson';
import { FONT, glyphStats } from './fontglyphs';
import { setData } from './map';
import type { LngLat, Road } from './model';
import type { Store } from './store';

const KEY = 'streetlab.labels';
export const LABEL_LAYER = 'street-labels';

/** Platzhalternamen werden nicht beschriftet */
export const genericName = (name: string) => !name.trim() || /^(Straße|Weg|Fußgängerzone)( \d+)?$/.test(name.trim());

const same = (a: LngLat, b: LngLat) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;

/** Straßen gleichen Namens zu durchgehenden Linien verbinden */
export function labelLines(roads: Road[]): Feature<LineString>[] {
  const byName = new Map<string, Road[]>();
  for (const r of roads) {
    if (genericName(r.name) || r.points.length < 2) continue;
    const l = byName.get(r.name);
    if (l) l.push(r);
    else byName.set(r.name, [r]);
  }
  const out: Feature<LineString>[] = [];
  for (const [name, list] of byName) {
    const left = new Set(list);
    // Enden je Knoten (abgeleitete Straßen tragen Knoten-IDs)
    const ends = new Map<string, Road[]>();
    const endKey = (r: Road, end: 'a' | 'b') => r.nodes?.[end] ?? `${(end === 'a' ? r.points[0] : r.points[r.points.length - 1]).join(',')}`;
    for (const r of list)
      for (const e of ['a', 'b'] as const) {
        const k = endKey(r, e);
        const l = ends.get(k);
        if (l) l.push(r);
        else ends.set(k, [r]);
      }
    const next = (key: string) => {
      const c = ends.get(key)?.filter((r) => left.has(r)) ?? [];
      // Verzweigung: nicht weiterziehen
      return c.length === 1 ? c[0] : null;
    };
    while (left.size) {
      const first = left.values().next().value as Road;
      left.delete(first);
      let pts = [...first.points];
      let tail = endKey(first, 'b');
      let head = endKey(first, 'a');
      for (let r = next(tail); r; r = next(tail)) {
        left.delete(r);
        const fwd = endKey(r, 'a') === tail;
        const add = fwd ? r.points : [...r.points].reverse();
        pts = pts.concat(same(pts[pts.length - 1], add[0]) ? add.slice(1) : add);
        tail = endKey(r, fwd ? 'b' : 'a');
      }
      for (let r = next(head); r; r = next(head)) {
        left.delete(r);
        const fwd = endKey(r, 'b') === head;
        const add = fwd ? r.points : [...r.points].reverse();
        pts = (same(add[add.length - 1], pts[0]) ? add.slice(0, -1) : add).concat(pts);
        head = endKey(r, fwd ? 'a' : 'b');
      }
      out.push({ type: 'Feature', id: out.length + 1, properties: { name }, geometry: { type: 'LineString', coordinates: pts } });
    }
  }
  return out;
}

export class StreetLabels {
  private on: boolean;
  private timer = 0;
  /** zuletzt gesetzte Linien (für Tests) */
  lines: Feature<LineString>[] = [];

  constructor(
    private map: MapLibre,
    private store: Store,
  ) {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(KEY);
    } catch {
      /* Standard */
    }
    this.on = stored !== '0';
    map.addSource(LABEL_LAYER, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer(
      {
        id: LABEL_LAYER,
        type: 'symbol',
        source: LABEL_LAYER,
        minzoom: 14,
        layout: {
          visibility: this.on ? 'visible' : 'none',
          'symbol-placement': 'line',
          'text-field': ['get', 'name'],
          'text-font': FONT,
          'text-size': ['interpolate', ['linear'], ['zoom'], 14, 10, 17, 13, 20, 17],
          'symbol-spacing': 420,
          'text-max-angle': 35,
          'text-padding': 6,
          'text-letter-spacing': 0.04,
        },
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': 'rgba(16,18,22,0.88)',
          'text-halo-width': 1.6,
          'text-halo-blur': 0.4,
        },
      },
      map.getLayer('draft-surfaces') ? 'draft-surfaces' : undefined,
    );
    store.on(() => this.schedule());
    this.update();
  }

  get visible() {
    return this.on;
  }

  /** erzeugte Glyphen-Bereiche (für Tests) */
  get glyphRanges() {
    return glyphStats.ranges;
  }

  setVisible(v: boolean) {
    this.on = v;
    try {
      localStorage.setItem(KEY, v ? '1' : '0');
    } catch {
      /* egal */
    }
    this.map.setLayoutProperty(LABEL_LAYER, 'visibility', v ? 'visible' : 'none');
    if (v) this.update();
  }

  /** beim Ziehen nicht jedes Bild neu beschriften */
  private schedule() {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.update(), 250);
  }

  update() {
    clearTimeout(this.timer);
    if (!this.on) return;
    this.lines = labelLines(this.store.project.roads);
    setData(this.map, LABEL_LAYER, { type: 'FeatureCollection', features: this.lines });
  }
}
