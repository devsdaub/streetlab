/**
 * Messen (M): Klicks setzen Punkte, angezeigt werden Teil- und Gesamtlänge; ein Klick auf den
 * ersten Punkt schließt die Fläche. Fängt an Knoten und Stützpunkten des Netzes.
 */
import type { Map as MapLibre, MapMouseEvent } from 'maplibre-gl';
import type { Feature } from 'geojson';
import type { Editor } from './editor';
import { FONT_BOLD } from './fontglyphs';
import { localProjection } from './geometry';
import { EMPTY, setData } from './map';
import type { LngLat } from './model';
import type { Store } from './store';
import { h } from './ui';

const SNAP_PX = 10;

/** Abstand in Metern, wie die übrigen Längen im Editor (ebene Näherung) */
export function distance(a: LngLat, b: LngLat) {
  const proj = localProjection([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  const p = proj.fwd(a), q = proj.fwd(b);
  return Math.hypot(p[0] - q[0], p[1] - q[1]);
}

export function pathLength(pts: LngLat[]) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += distance(pts[i - 1], pts[i]);
  return s;
}

/** Fläche eines Rings (m², eben um den Schwerpunkt) */
export function ringArea(pts: LngLat[]) {
  if (pts.length < 3) return 0;
  const c: LngLat = [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
  const proj = localProjection(c);
  const v = pts.map((p) => proj.fwd(p));
  let a = 0;
  for (let i = 0; i < v.length; i++) {
    const p = v[i], q = v[(i + 1) % v.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) / 2;
}

const de = (n: number, d: number) => n.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });

/** Länge lesbar: unter 1 km in Metern */
export function fmtLength(m: number) {
  // Grenzen am gerundeten Wert prüfen
  if (Number(m.toFixed(1)) < 100) return `${de(m, 1)} m`;
  if (Number(m.toFixed(0)) < 1000) return `${de(m, 0)} m`;
  return `${de(m / 1000, 2)} km`;
}

/** Fläche lesbar: ab 1 ha in Hektar */
export function fmtArea(m2: number) {
  if (Number(m2.toFixed(0)) >= 10000) return `${de(m2 / 10000, 2)} ha`;
  return `${de(m2, 0)} m²`;
}

export class MeasureTool {
  private pts: LngLat[] = [];
  private hover: LngLat | null = null;
  private closed = false;
  /** abgeschlossen: der nächste Klick beginnt neu */
  private done = false;
  private box: HTMLElement;
  private capEl = h('span', { class: 'muted', 'data-measure': 'caption' });
  private lenEl = h('b', { 'data-measure': 'length' });
  private areaEl = h('span', { 'data-measure': 'area' });
  private infoEl = h('span', { class: 'muted', 'data-measure': 'info' });

  constructor(
    private map: MapLibre,
    private store: Store,
    private editor: Editor,
  ) {
    this.box = h(
      'div',
      { class: 'measure-box', hidden: true, 'data-dialog': 'measure', 'aria-live': 'polite' },
      h('div', { class: 'measure-vals' }, this.capEl, this.lenEl, this.areaEl),
      this.infoEl,
      h('button', { type: 'button', class: 'measure-new', 'data-action': 'measure-new', title: 'Neue Messung', onclick: () => this.clear() }, 'Neu'),
    );
    map.getContainer().append(this.box);
    map.addSource('measure', { type: 'geojson', data: EMPTY });
    const before = map.getLayer('edit-line') ? 'edit-line' : undefined;
    map.addLayer({ id: 'draft-measure-fill', type: 'fill', source: 'measure', filter: ['==', ['get', 'part'], 'area'], paint: { 'fill-color': '#f5a524', 'fill-opacity': 0.16 } }, before);
    for (const preview of [false, true])
      map.addLayer(
        {
          id: preview ? 'draft-measure-preview' : 'draft-measure-line',
          type: 'line',
          source: 'measure',
          filter: ['all', ['==', ['get', 'part'], 'line'], ['==', ['get', 'preview'], preview]],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': '#f5a524', 'line-width': 2.5, ...(preview ? { 'line-dasharray': [1.5, 1.5] } : {}) },
        },
        before,
      );
    map.addLayer(
      {
        id: 'draft-measure-points',
        type: 'circle',
        source: 'measure',
        filter: ['==', ['get', 'part'], 'point'],
        paint: {
          'circle-radius': ['case', ['get', 'first'], 6, 4.5],
          'circle-color': '#ffffff',
          'circle-stroke-color': '#f5a524',
          'circle-stroke-width': ['case', ['get', 'snap'], 3.5, 2],
        },
      },
      before,
    );
    map.addLayer(
      {
        id: 'draft-measure-labels',
        type: 'symbol',
        source: 'measure',
        filter: ['==', ['get', 'part'], 'label'],
        layout: {
          'text-field': ['get', 'text'],
          'text-font': FONT_BOLD,
          'text-size': 12,
          'text-offset': [0, -1],
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        },
        paint: { 'text-color': '#1d150c', 'text-halo-color': '#f5a524', 'text-halo-width': 2.2 },
      },
      before,
    );
    map.on('click', (e) => this.click(e));
    map.on('mousemove', (e) => this.move(e));
    map.on('dblclick', (e) => {
      if (this.editor.mode !== 'measure') return;
      e.preventDefault();
      this.finish();
    });
    window.addEventListener('keydown', (e) => {
      if (this.editor.mode !== 'measure') return;
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
      if (e.key === 'Enter') this.finish();
      else if (e.key === 'Backspace' && this.pts.length && !this.done) {
        e.preventDefault();
        this.pts.pop();
        this.closed = false;
        this.draw();
      }
    });
  }

  /** gemessene Werte (für Tests und Anzeige) */
  get result() {
    const ring = this.closed ? [...this.pts, this.pts[0]] : this.pts;
    return { points: this.pts.length, length: pathLength(ring), area: this.closed ? ringArea(this.pts) : 0, closed: this.closed, done: this.done };
  }

  /** Werkzeug verlassen: alles weg */
  reset() {
    this.clear();
    this.box.hidden = true;
  }

  private clear() {
    this.pts = [];
    this.hover = null;
    this.closed = false;
    this.done = false;
    this.draw();
  }

  private finish() {
    if (this.pts.length < 2) return;
    this.done = true;
    this.hover = null;
    this.draw();
  }

  /** Fang an Knoten und Stützpunkten des Netzes */
  private snap(e: MapMouseEvent): { p: LngLat; snap: boolean } {
    const p = e.lngLat.toArray() as LngLat;
    const mpp = (40075016.686 * Math.cos((p[1] * Math.PI) / 180)) / (512 * 2 ** this.map.getZoom());
    const near = this.store.index.near(p, SNAP_PX * mpp + 1);
    const net = this.store.project.net;
    let best: { p: LngLat; d: number } | null = null;
    const consider = (q: LngLat) => {
      const s = this.map.project(q);
      const d = Math.hypot(s.x - e.point.x, s.y - e.point.y);
      if (d < SNAP_PX && (!best || d < best.d)) best = { p: [q[0], q[1]], d };
    };
    for (const id of near.nodes) if (net.nodes[id]) consider(net.nodes[id].pos);
    for (const id of near.corridors) for (const q of net.corridors[id]?.shape ?? []) consider(q);
    const b = best as { p: LngLat; d: number } | null;
    return b ? { p: b.p, snap: true } : { p, snap: false };
  }

  private click(e: MapMouseEvent) {
    if (this.editor.mode !== 'measure') return;
    if (this.done) this.clear();
    // erster Punkt angeklickt: Fläche schließen
    if (this.pts.length >= 3) {
      const f = this.map.project(this.pts[0]);
      if (Math.hypot(f.x - e.point.x, f.y - e.point.y) < SNAP_PX) {
        this.closed = true;
        this.done = true;
        this.hover = null;
        this.draw();
        return;
      }
    }
    const { p } = this.snap(e);
    const last = this.pts[this.pts.length - 1];
    // Doppelklick setzt keinen doppelten Punkt
    if (last) {
      const a = this.map.project(last);
      if (Math.hypot(a.x - e.point.x, a.y - e.point.y) < 3) return;
    }
    this.pts.push(p);
    this.draw();
  }

  private move(e: MapMouseEvent) {
    if (this.editor.mode !== 'measure' || this.done) return;
    const s = this.snap(e);
    this.hover = s.p;
    this.hoverSnap = s.snap;
    this.draw();
  }
  private hoverSnap = false;

  private draw() {
    const feats: Feature[] = [];
    const line = this.closed ? [...this.pts, this.pts[0]] : this.pts;
    if (this.closed) feats.push({ type: 'Feature', properties: { part: 'area' }, geometry: { type: 'Polygon', coordinates: [line] } });
    if (line.length >= 2) feats.push({ type: 'Feature', properties: { part: 'line', preview: false }, geometry: { type: 'LineString', coordinates: line } });
    const live = !this.done && this.hover && this.pts.length ? this.hover : null;
    if (live) feats.push({ type: 'Feature', properties: { part: 'line', preview: true }, geometry: { type: 'LineString', coordinates: [this.pts[this.pts.length - 1], live] } });
    // Teillängen an den Strecken
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1], b = line[i];
      feats.push({ type: 'Feature', properties: { part: 'label', text: fmtLength(distance(a, b)) }, geometry: { type: 'Point', coordinates: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] } });
    }
    this.pts.forEach((p, i) => feats.push({ type: 'Feature', properties: { part: 'point', first: i === 0, snap: false }, geometry: { type: 'Point', coordinates: p } }));
    if (live) feats.push({ type: 'Feature', properties: { part: 'point', first: false, snap: this.hoverSnap }, geometry: { type: 'Point', coordinates: live } });
    setData(this.map, 'measure', feats.length ? { type: 'FeatureCollection', features: feats } : EMPTY);

    const r = this.result;
    const show = this.editor.mode === 'measure';
    this.box.hidden = !show;
    if (!show) return;
    const total = live ? r.length + distance(this.pts[this.pts.length - 1], live) : r.length;
    this.capEl.textContent = !this.pts.length ? '' : r.closed ? 'Umfang' : 'Strecke';
    this.lenEl.textContent = this.pts.length ? fmtLength(total) : 'Ersten Punkt setzen';
    this.lenEl.dataset.value = total.toFixed(2);
    this.areaEl.textContent = r.closed ? `Fläche ${fmtArea(r.area)}` : '';
    this.areaEl.dataset.value = r.area.toFixed(1);
    this.infoEl.textContent = r.closed
      ? 'Klick beginnt neu'
      : r.done
        ? `${r.points} Punkte · Klick beginnt neu`
        : this.pts.length >= 3
          ? 'Ersten Punkt anklicken für die Fläche · Enter beendet'
          : this.pts.length
            ? 'Weitere Punkte · Doppelklick oder Enter beendet'
            : '';
  }

  /** Anzeige beim Einschalten */
  enter() {
    this.clear();
  }
}
