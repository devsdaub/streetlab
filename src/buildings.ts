/**
 * 3D-Gebäude aus den Vektorkacheln von OpenFreeMap (OpenMapTiles-Schema, Ebene „building“) mit
 * Schrägansicht. Standardmäßig aus; erst beim Einschalten wird der Server abgefragt. Erst ab
 * Zoom 15 und nur aus Kacheln ab Stufe 15 (in der Schrägansicht nicht bis zum Horizont).
 * „Automatisch“: bei schwacher Bildrate ausgeblendet (adaptive Qualität).
 */
import type { Map as MapLibre } from 'maplibre-gl';

export const BUILDINGS_URL = 'https://tiles.openfreemap.org/planet';
export const BUILDINGS_LAYER = 'buildings-3d';
const SOURCE = 'buildings';
const KEY = 'streetlab.buildings';
const AUTO_KEY = 'streetlab.buildings.auto';
const PITCH = 55;
/** ab diesem Zoom (Karte und Kachel) */
export const BUILDINGS_MINZOOM = 15;

const DAY = '#d9d3c7';
const NIGHT = '#3a4157';

export class Buildings {
  private on = false;
  /** automatisch: bei schwacher Bildrate aus */
  private autoMode = true;
  /** von der adaptiven Qualität ausgeblendet */
  private suppressed = false;
  private darkness = 0;
  private failures = 0;
  private reported = false;
  /** Server liefert nicht (einmal je Sitzung gemeldet) */
  onFail = () => {};

  constructor(private map: MapLibre) {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(KEY);
      this.autoMode = localStorage.getItem(AUTO_KEY) !== '0';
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

  /** an / aus / automatisch (an, bei schwacher Bildrate aus) */
  get mode(): 'on' | 'off' | 'auto' {
    return !this.on ? 'off' : this.autoMode ? 'auto' : 'on';
  }

  setMode(m: 'on' | 'off' | 'auto', animate = true) {
    if (m !== 'off') {
      this.autoMode = m === 'auto';
      try {
        localStorage.setItem(AUTO_KEY, this.autoMode ? '1' : '0');
      } catch {
        /* egal */
      }
      this.applySuppressed();
    }
    this.setVisible(m !== 'off', animate);
  }

  /** gerade ausgeblendet (automatisch, schwache Bildrate) */
  get hidden() {
    return this.on && this.autoMode && this.suppressed;
  }

  /** adaptive Qualität: ausblenden bzw. wieder zeigen (nur im Modus „automatisch“) */
  suppress(v: boolean) {
    this.suppressed = v;
    this.applySuppressed();
  }

  private applySuppressed() {
    if (this.map.getLayer(BUILDINGS_LAYER)) this.map.setLayoutProperty(BUILDINGS_LAYER, 'visibility', this.autoMode && this.suppressed ? 'none' : 'visible');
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
            minzoom: BUILDINGS_MINZOOM,
            layout: { visibility: this.autoMode && this.suppressed ? 'none' : 'visible' },
            // Kachelstufe: ferne (gröbere) Kacheln der Schrägansicht ohne Gebäude
            filter: ['all', ['!=', ['get', 'hide_3d'], true], ['>=', ['zoom'], BUILDINGS_MINZOOM]],
            paint: {
              'fill-extrusion-color': this.color(),
              'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], BUILDINGS_MINZOOM, 0, BUILDINGS_MINZOOM + 1, ['coalesce', ['get', 'render_height'], ['get', 'height'], 9]],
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
