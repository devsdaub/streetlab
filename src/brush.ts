/**
 * „Abschnitt ziehen“: auf einer Straße entlangziehen — der überstrichene Bereich bekommt den
 * gewählten Querschnitt, davor und danach bleibt die Straße, wie sie war (Verziehungen entstehen
 * automatisch). Gedacht vor allem für übernommene Bestandsstraßen.
 */
import type { Map as MapLibre, MapMouseEvent } from 'maplibre-gl';
import type { Feature, Polygon } from 'geojson';
import type { Editor } from './editor';
import { band, localProjection, slicePolyline, smoothWithIndex, type Vec } from './geometry';
import { EMPTY, setData } from './map';
import { STRUCTURE_LABELS, leftEdge, normStructure, type LngLat, type Road, type Strip } from './model';
import { corridorPoints, corridorsAt, eventAt, fractionAtSmoothed, liftCrossings, setCross, setStructure, type Net } from './core/net';
import type { Store } from './store';
import { toast } from './toast';
import type { BrushTarget } from './toolbar';

/** Mittellinie wie gezeichnet (geglättet) mit Bogenlängen — Grundlage für Lage und Treffer */
export function roadLine(road: { points: LngLat[]; smooth: boolean }) {
  const proj = localProjection(road.points[0]);
  const local = road.points.map(proj.fwd);
  const { pts, idx } = road.smooth ? smoothWithIndex(local) : { pts: local, idx: local.map((_, i) => i) };
  const cum = [0];
  for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
  /** nächste Stelle der Mittellinie zu q: Bogenlänge und Abstand (m) */
  const locate = (q: Vec) => {
    let best = { s: 0, d: Infinity };
    for (let k = 1; k < pts.length; k++) {
      const [a, b] = [pts[k - 1], pts[k]];
      const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      if (l2 < 1e-9) continue;
      const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2));
      const d = Math.hypot(a[0] + t * dx - q[0], a[1] + t * dy - q[1]);
      if (d < best.d) best = { s: cum[k - 1] + t * Math.sqrt(l2), d };
    }
    return best;
  };
  return { proj, local, pts, idx, cum, length: cum[cum.length - 1], locate };
}

/** Mittellinie eines Straßenzugs (wie im Netz, ohne Hilfspunkte der Ableitung) */
export const corridorLine = (net: Net, cid: string) => {
  const c = net.corridors[cid];
  return roadLine({ points: corridorPoints(net, c), smooth: c.smooth });
};

/** Lage (0…1) im Straßenzug zur Stelle p, gemessen auf der geglätteten Mittellinie */
export function locateOnCorridor(net: Net, cid: string, p: LngLat): { at: number; d: number } {
  const line = corridorLine(net, cid);
  const { s, d } = line.locate(line.proj.fwd(p));
  return { at: fractionAtSmoothed(net, cid, s), d };
}

/** Umriss einer Straße (größte Breite aller Abschnitte) — für die blaue Hervorhebung */
export function roadOutline(road: Road): LngLat[] {
  const line = roadLine(road);
  const profiles = [road.profile, ...(road.sections ?? []).map((x) => x.profile)];
  const left = Math.max(...profiles.map(leftEdge)) + 0.4;
  const right = Math.max(...profiles.map((p) => p.reduce((w, x) => w + x.width, 0) - leftEdge(p))) + 0.4;
  return band(line.pts, left, -right).map(line.proj.inv);
}

/**
 * Querschnitt `profile` zwischen den Bogenlängen a < b (auf der geglätteten Mittellinie) setzen;
 * davor und danach bleibt alles. Gibt den Index des neuen Querschnitts-Ereignisses zurück.
 */
export function applySection(net: Net, cid: string, a: number, b: number, profile: Strip[]): number {
  const L = corridorLine(net, cid).length;
  const at0 = a <= 0.5 ? 0 : fractionAtSmoothed(net, cid, a);
  const at1 = b >= L - 0.5 ? 1 : fractionAtSmoothed(net, cid, b);
  setCross(net, cid, at0, at1, profile);
  const c = net.corridors[cid];
  return eventAt(c, at0 + 1e-9);
}

/**
 * Bauwerk zwischen den Bogenlängen a < b setzen (null = ebenerdig); endet es an einer Kreuzung,
 * wird sie aufgelöst. Gibt zurück, ob Kreuzungen aufgelöst wurden.
 */
export function applyStructure(net: Net, cid: string, a: number, b: number, target: Exclude<BrushTarget, 'profile'>): boolean {
  const L = corridorLine(net, cid).length;
  const c = net.corridors[cid];
  // bis in den Kreuzungsbereich gezogen: Bauwerk reicht bis an den Knoten
  const reach = (node: string) => Math.max(3, ...corridorsAt(net, node).filter((o) => o.id !== cid).map((o) => Math.max(...o.cross.map((e) => e.profile.reduce((w, s) => w + s.width, 0))) / 2));
  const at0 = a <= reach(c.a) ? 0 : fractionAtSmoothed(net, cid, a);
  const at1 = b >= L - reach(c.b) ? 1 : fractionAtSmoothed(net, cid, b);
  setStructure(net, cid, at0, at1, target === 'ground' ? null : normStructure({ kind: target }));
  return liftCrossings(net, cid).length > 0;
}

export class SectionBrush {
  /** Querschnitt, der aufgetragen wird, und sein Name (gesetzt von der Werkzeugleiste) */
  profile: () => { strips: Strip[]; name: string } = () => ({ strips: [], name: '' });
  /** was der Abschnitt bekommt: Querschnitt oder Bauwerk (gesetzt von der Werkzeugleiste) */
  target: () => BrushTarget = () => 'profile';
  private drag: { cid: string; from: number; to: number; line: ReturnType<typeof roadLine> } | null = null;
  private label: HTMLDivElement;

  constructor(
    private map: MapLibre,
    private store: Store,
    private editor: Editor,
  ) {
    this.label = document.createElement('div');
    this.label.className = 'snap-label';
    this.label.dataset.guide = 'on';
    map.getContainer().append(this.label);
    map.on('mousedown', (e) => this.down(e));
    // am ganzen Fenster verfolgen: über Werkzeugleiste oder Panel bekommt die Karte keine Ereignisse
    window.addEventListener('mousemove', (e) => this.move(e));
    window.addEventListener('mouseup', () => this.up());
  }

  reset() {
    this.drag = null;
    this.map.dragPan.enable();
    this.label.style.display = 'none';
    setData(this.map, 'brush', EMPTY);
  }

  private toLocal(line: ReturnType<typeof roadLine>, e: { x: number; y: number }): Vec {
    return line.proj.fwd(this.map.unproject([e.x, e.y]).toArray() as LngLat);
  }

  private down(e: MapMouseEvent) {
    if (this.editor.mode !== 'section' || e.originalEvent.button !== 0) return;
    // Straße unter dem Cursor: Mittellinie innerhalb der halben Breite
    const net = this.store.project.net;
    const at = e.lngLat.toArray() as LngLat;
    let best: { cid: string; s: number; d: number; line: ReturnType<typeof roadLine> } | null = null;
    for (const cid of this.store.index.near(at, 40).corridors) {
      const c = net.corridors[cid];
      if (!c) continue;
      const line = corridorLine(net, cid);
      const { s, d } = line.locate(this.toLocal(line, e.point));
      const half = Math.max(...c.cross.map((x) => x.profile.reduce((w, y) => w + y.width, 0))) / 2;
      if (d < half && (!best || d < best.d)) best = { cid, s, d, line };
    }
    if (!best) return;
    e.preventDefault();
    this.map.dragPan.disable();
    this.drag = { cid: best.cid, from: best.s, to: best.s, line: best.line };
    this.draw(e.point);
  }

  private move(e: MouseEvent) {
    if (!this.drag) return;
    const r = this.map.getCanvas().getBoundingClientRect();
    const q = { x: e.clientX - r.left, y: e.clientY - r.top };
    this.drag.to = this.drag.line.locate(this.toLocal(this.drag.line, q)).s;
    this.draw(q);
  }

  private draw(at: { x: number; y: number }) {
    const { cid, from, to, line } = this.drag!;
    const [a, b] = [Math.min(from, to), Math.max(from, to)];
    const len = b - a;
    const { name, strips } = this.profile();
    const c = this.store.project.net.corridors[cid];
    if (len >= 0.5 && c) {
      const center = slicePolyline(line.pts, a, b);
      const prof = [strips, c.cross[0].profile];
      const left = Math.max(...prof.map(leftEdge)) + 0.4;
      const right = Math.max(...prof.map((p) => p.reduce((w, x) => w + x.width, 0) - leftEdge(p))) + 0.4;
      const ring = band(center, left, -right).map(line.proj.inv);
      const f: Feature<Polygon> = { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
      setData(this.map, 'brush', { type: 'FeatureCollection', features: [f] });
    }
    const t = this.target();
    const what = t === 'profile' ? name : t === 'ground' ? 'ebenerdig' : STRUCTURE_LABELS[t];
    this.label.textContent = `${Math.round(len)} m · ${what} · weiter ziehen nimmt mehr`;
    this.label.style.display = 'block';
    this.label.style.transform = `translate(${Math.round(at.x + 16)}px, ${Math.round(at.y + 14)}px)`;
  }

  private up() {
    if (!this.drag) return;
    const { cid, from, to } = this.drag;
    this.reset();
    const [a, b] = [Math.min(from, to), Math.max(from, to)];
    if (b - a < 3 || !this.store.project.net.corridors[cid]) return; // nur geklickt
    const t = this.target();
    if (t !== 'profile') {
      const lifted = this.store.edit((net) => applyStructure(net, cid, a, b, t), { reason: 'structure' });
      if (lifted) toast('Kreuzung aufgelöst: die Straßen kreuzen jetzt ohne Knoten', { kind: 'success' });
      this.editor.select(cid);
      return;
    }
    const k = this.store.edit((net) => applySection(net, cid, a, b, this.profile().strips), { reason: 'structure' });
    this.editor.select(cid, this.store.sectionOf(cid, k));
  }
}
