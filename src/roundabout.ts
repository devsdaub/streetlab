/**
 * „Kreisverkehr aufziehen“: auf eine Kreuzung drücken und den Radius nach außen ziehen. Die
 * Vorschau zeigt Kreisfahrbahn und Mittelinsel; beim Loslassen wird der Knoten zum Kreisverkehr
 * (unter 10 m zum Mini-Kreisel). Auch bestehende Kreisverkehre lassen sich so neu bemessen.
 */
import type { Map as MapLibre, MapMouseEvent } from 'maplibre-gl';
import type { Feature, Polygon } from 'geojson';
import type { Editor } from './editor';
import { localProjection, type Vec } from './geometry';
import { EMPTY, setData } from './map';
import { defaultJunction, type LngLat } from './model';
import { armsAt } from './core/net';
import { areaOf, setClusterJunction } from './core/cluster';
import type { Store } from './store';

/** gleiche Grenzen wie im Inspektor (panel.ts) */
const MIN_R = 6, MAX_R = 40;
/** ab diesem Außenradius ein richtiger Kreisverkehr, darunter ein Mini-Kreisel */
const MINI_BELOW = 10;

export class RoundaboutTool {
  private drag: { key: string; members: string[]; center: LngLat; arms: number; r: number; moved: boolean; start: { x: number; y: number } } | null = null;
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
    window.addEventListener('mousemove', (e) => this.move(e));
    window.addEventListener('mouseup', () => this.up());
  }

  reset() {
    this.drag = null;
    this.map.dragPan.enable();
    this.label.style.display = 'none';
    setData(this.map, 'rb-preview', EMPTY);
  }

  private down(e: MapMouseEvent) {
    if (this.editor.mode !== 'roundabout' || e.originalEvent.button !== 0) return;
    // nächste Kreuzung (mindestens drei Arme) innerhalb von 30 px
    const net = this.store.project.net;
    const mpp = (40075016.686 * Math.cos((e.lngLat.lat * Math.PI) / 180)) / (512 * 2 ** this.map.getZoom());
    let best: { key: string; p: LngLat; arms: number; d: number } | null = null;
    // Kreuzungsbereiche zählen mit ihrer Mitte (Knoten liegen bis 20 m daneben)
    for (const id of this.store.index.near(e.lngLat.toArray() as LngLat, 30 * mpp + 21).nodes) {
      const n = net.nodes[id];
      const arms = n ? armsAt(net, id).length : 0;
      if (arms < 3) continue;
      const info = this.editor.getInfo(id);
      // Bereich: Mitte oder eigener Knoten
      const pts = info && info.nodes.length > 1 ? [info.center, n.pos] : [n.pos];
      const d = Math.min(...pts.map((p) => {
        const q = this.map.project(p);
        return Math.hypot(q.x - e.point.x, q.y - e.point.y);
      }));
      if (d < 30 && (!best || d < best.d)) best = { key: id, p: n.pos, arms, d };
    }
    if (!best) return;
    e.preventDefault();
    this.map.dragPan.disable();
    // Kreuzungsbereich aus mehreren Knoten wird als Ganzes zum Kreisverkehr
    const info = this.editor.getInfo(best.key);
    const area = areaOf(net, best.key, info);
    const st = area.settings;
    const r = st && st.kind !== 'cross' ? st.rbRadius : defaultJunction().rbRadius;
    const multi = area.members.length > 1 && info;
    this.drag = { key: area.lead, members: area.members, center: multi ? info.center : best.p, arms: multi ? info.arms.length : best.arms, r, moved: false, start: { x: e.point.x, y: e.point.y } };
    this.draw(e.point);
  }

  private move(e: MouseEvent) {
    if (!this.drag) return;
    const rect = this.map.getCanvas().getBoundingClientRect();
    const q = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    if (!this.drag.moved && Math.hypot(q.x - this.drag.start.x, q.y - this.drag.start.y) < 4) return;
    this.drag.moved = true;
    const proj = localProjection(this.drag.center);
    const v = proj.fwd(this.map.unproject([q.x, q.y]).toArray() as LngLat);
    // auf halbe Meter, damit die Maße glatt bleiben
    this.drag.r = Math.min(MAX_R, Math.max(MIN_R, Math.round(Math.hypot(v[0], v[1]) * 2) / 2));
    this.draw(q);
  }

  /** Breite der Kreisfahrbahn: Mini-Kreisel 6 m, sonst die bisherige (bzw. Vorgabe) */
  private laneFor(r: number) {
    const st = this.store.junction(this.drag!.key);
    if (r < MINI_BELOW) return 6;
    return st && st.kind === 'roundabout' ? st.rbLane : defaultJunction().rbLane;
  }

  private draw(at: { x: number; y: number }) {
    const { center, r, arms } = this.drag!;
    const proj = localProjection(center);
    const circle = (rad: number) => Array.from({ length: 65 }, (_, k) => proj.inv([rad * Math.cos((k / 64) * 2 * Math.PI), rad * Math.sin((k / 64) * 2 * Math.PI)] as Vec));
    const mini = r < MINI_BELOW;
    const lane = Math.min(this.laneFor(r), r - 1);
    const ring: Feature<Polygon> = { type: 'Feature', properties: { part: 'ring' }, geometry: { type: 'Polygon', coordinates: [circle(r), circle(r - lane).reverse()] } };
    const island: Feature<Polygon> = { type: 'Feature', properties: { part: 'island' }, geometry: { type: 'Polygon', coordinates: [circle(r - lane)] } };
    setData(this.map, 'rb-preview', { type: 'FeatureCollection', features: [ring, island] });
    this.label.textContent = `r ${String(r).replace('.', ',')} m · ${arms} Arme · ${mini ? 'Mini-Kreisel' : 'Kreisverkehr'}`;
    this.label.style.display = 'block';
    this.label.style.transform = `translate(${Math.round(at.x + 16)}px, ${Math.round(at.y + 14)}px)`;
  }

  private up() {
    if (!this.drag) return;
    const { key, members, r } = this.drag;
    const rbLane = this.laneFor(r);
    this.reset();
    const st = { ...defaultJunction(), ...structuredClone(areaOf(this.store.project.net, key, { key, nodes: members }).settings) };
    // Kreisverkehr regelt die Vorfahrt selbst; Spurverbindungen der Kreuzung passen nicht mehr
    const next = { ...st, kind: r < MINI_BELOW ? 'mini' : 'roundabout', rbRadius: r, rbLane, control: 'none' } as const;
    delete (next as { connections?: unknown }).connections;
    this.store.edit((net) => setClusterJunction(net, members, { ...next }), { reason: 'structure' });
    this.editor.selectNode(key);
  }
}
