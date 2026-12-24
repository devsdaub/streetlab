/**
 * 3D-Gebäude aus den Vektorkacheln von OpenFreeMap (OpenMapTiles-Schema, Ebene „building“) mit
 * Schrägansicht. Standardmäßig aus; erst beim Einschalten wird der Server abgefragt.
 */
import type { Map as MapLibre } from 'maplibre-gl';

export const BUILDINGS_URL = 'https://tiles.openfreemap.org/planet';
export const BUILDINGS_LAYER = 'buildings-3d';
const SOURCE = 'buildings';
const KEY = 'streetlab.buildings';
const PITCH = 55;

const DAY = '#d9d3c7';
const NIGHT = '#3a4157';

export class Buildings {
  private on = false;
  private darkness = 0;
  private failures = 0;
  private reported = false;
  /** Server liefert nicht (einmal je Sitzung gemeldet) */
  onFail = () => {};

  constructor(private map: MapLibre) {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(KEY);
    } catch {
      /* Standard: aus */
    }
    map.on('error', (e: any) => {
      if (e?.sourceId !== SOURCE || this.reported) return;
      // Kachelbeschreibung fehlt: sofort melden, einzelne Kacheln erst gehäuft
      if (!e.tile || ++this.failures >= 3) {
        this.reported = true;
        this.onFail();
      }
    });
    if (stored === '1') this.setVisible(true, false);
  }

  get visible() {
    return this.on;
  }

  /** ein/aus; `animate` = Kamera sanft kippen */
  setVisible(v: boolean, animate = true) {
    if (v === this.on) return;
    this.on = v;
    try {
      localStorage.setItem(KEY, v ? '1' : '0');
    } catch {
      /* egal */
    }
    const map = this.map;
    if (v) {
      this.failures = 0;
      if (!map.getSource(SOURCE)) map.addSource(SOURCE, { type: 'vector', url: BUILDINGS_URL, attribution: '© OpenFreeMap, © OpenMapTiles, © OpenStreetMap-Mitwirkende' });
      if (!map.getLayer(BUILDINGS_LAYER))
        map.addLayer(
          {
            id: BUILDINGS_LAYER,
            type: 'fill-extrusion',
            source: SOURCE,
            'source-layer': 'building',
            minzoom: 14,
            filter: ['!=', ['get', 'hide_3d'], true],
            paint: {
              'fill-extrusion-color': this.color(),
              'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 14, 0, 15, ['coalesce', ['get', 'render_height'], ['get', 'height'], 9]],
              'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0],
              'fill-extrusion-opacity': 0.88,
              'fill-extrusion-vertical-gradient': true,
            },
          },
          // unter der Abdunklung, damit nachts auch Gebäude dunkel sind
          map.getLayer('ambience-shade') ? 'ambience-shade' : map.getLayer('sim') ? 'sim' : undefined,
        );
      map.dragRotate.enable();
      map.touchZoomRotate.enableRotation();
      map.easeTo({ pitch: PITCH, duration: animate ? 700 : 0 });
    } else {
      if (map.getLayer(BUILDINGS_LAYER)) map.removeLayer(BUILDINGS_LAYER);
      if (map.getSource(SOURCE)) map.removeSource(SOURCE);
      map.dragRotate.disable();
      map.touchZoomRotate.disableRotation();
      map.easeTo({ pitch: 0, bearing: 0, duration: animate ? 600 : 0 });
    }
  }

  /** nachts dunklere Fassaden */
  setDarkness(d: number) {
    this.darkness = d;
    if (this.map.getLayer(BUILDINGS_LAYER)) this.map.setPaintProperty(BUILDINGS_LAYER, 'fill-extrusion-color', this.color());
  }

  private color() {
    const a = parseInt(DAY.slice(1), 16), b = parseInt(NIGHT.slice(1), 16);
    const mix = (s: number) => Math.round(((a >> s) & 255) + (((b >> s) & 255) - ((a >> s) & 255)) * this.darkness);
    return `rgb(${mix(16)},${mix(8)},${mix(0)})`;
  }
}
