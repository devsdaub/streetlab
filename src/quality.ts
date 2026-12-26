/**
 * Adaptive Qualität: misst die Bildzeit, solange die Simulation läuft, und schaltet bei
 * p95 über 33 ms schrittweise Teure ab — Dekor, Schatten, Kantenglättung (samt halber Auflösung
 * auf hochauflösenden Schirmen), 3D-Gebäude (nur „automatisch“), Fahrzeugkörper. Erholt sich die
 * Bildzeit (p95 unter 20 ms über längere Zeit), kommt eine Stufe zurück. Pausiert beim Bewegen der
 * Karte und solange Kacheln der Grundkarte laden.
 */
import type { Map as MapLibre } from 'maplibre-gl';
import type { Buildings } from './buildings';
import { setQualityLayers } from './map';
import type { SimView } from './simview';

export const QUALITY_STEPS = ['voll', 'ohne Dekor', 'ohne Schatten', 'ohne Kantenglättung', 'ohne 3D-Gebäude', 'Fahrzeuge flach'] as const;
const SLOW = 33;
const FAST = 20;

export class Quality {
  /** 0 = volle Qualität, höher = mehr abgeschaltet */
  level = 0;
  /** Bildzeit p95 der letzten Sekunde (ms) */
  p95 = 0;
  /** automatisch anpassen */
  enabled = true;
  onChange = () => {};
  private frames: number[] = [];
  private last = 0;
  private slow = 0;
  private fast = 0;
  private lastChange = 0;
  private raf = 0;
  /** Kachelquellen der Grundkarte (GeoJSON-Quellen laden bei laufender Simulation ständig nach) */
  private tileSources: string[] = [];

  constructor(
    private map: MapLibre,
    private sim: SimView,
    private buildings: Buildings,
  ) {
    const sources = () => {
      const all = this.map.getStyle()?.sources ?? {};
      this.tileSources = Object.keys(all).filter((id) => ['vector', 'raster', 'raster-dem'].includes(all[id].type));
    };
    map.on('styledata', sources);
    if (map.isStyleLoaded()) sources();
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick);
      const dt = now - this.last;
      this.last = now;
      // nur während der Simulation (dann zeichnet die Karte ständig); nicht beim Bewegen der Karte
      // oder Laden von Kacheln (vorübergehend), keine Ausreißer nach Pausen
      if (!this.sim.running || document.hidden || dt > 1000) return;
      if (this.map.isMoving() || this.tileSources.some((id) => this.map.getSource(id) && !this.map.isSourceLoaded(id))) {
        this.frames = [];
        this.slow = 0;
        return;
      }
      this.frames.push(dt);
      if (this.frames.reduce((a, b) => a + b, 0) >= 1000) this.evaluate(now);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** je Sekunde: zu langsam (drei Sekunden in Folge) eine Stufe ab, schnell (zehn) eine zurück */
  private evaluate(now: number) {
    const f = this.frames.sort((a, b) => a - b);
    this.p95 = f[Math.min(f.length - 1, Math.floor(f.length * 0.95))];
    this.frames = [];
    if (!this.enabled) return;
    if (this.p95 > SLOW) (this.slow++, (this.fast = 0));
    else if (this.p95 < FAST) (this.fast++, (this.slow = 0));
    else this.slow = this.fast = 0;
    if (this.slow >= 3 && this.level < QUALITY_STEPS.length - 1 && now - this.lastChange > 1500) this.set(this.level + 1, now);
    else if (this.fast >= 10 && this.level > 0 && now - this.lastChange > 10000) this.set(this.level - 1, now);
  }

  /** Stufe setzen (auch für Tests) */
  set(level: number, now = performance.now()) {
    level = Math.max(0, Math.min(QUALITY_STEPS.length - 1, level));
    this.slow = this.fast = 0;
    this.lastChange = now;
    if (level === this.level) return;
    this.level = level;
    this.apply();
    this.onChange();
  }

  private apply() {
    const L = this.level;
    setQualityLayers(this.map, { decor: L < 1, shadows: L < 2, aa: L < 3 });
    for (const l of [this.sim.layerDown, this.sim.layer, this.sim.layerUp]) {
      l.shadows = L < 2;
      l.bodies = L < 5;
    }
    // hochauflösende Schirme: mit halber Pixeldichte zeichnen
    const dpr = window.devicePixelRatio || 1;
    if (dpr > 1) this.map.setPixelRatio(L >= 3 ? 1 : dpr);
    this.buildings.suppress(L >= 4);
    this.map.triggerRepaint();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
  }
}
