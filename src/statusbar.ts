/** Statusleiste unter der Karte: Speicherzustand, Netzgröße, Simulationsuhr, Zoom und Maßstab. */
import type { Map as MapLibre } from 'maplibre-gl';
import { icon } from './icons';
import { h } from './ui';

export type SaveState = 'saved' | 'saving' | 'dirty' | 'error' | 'readonly';

const SAVE_TEXT: Record<SaveState, string> = {
  saved: 'Gespeichert',
  saving: 'Speichert …',
  dirty: 'Ungespeicherte Änderungen',
  error: 'Speichern fehlgeschlagen',
  readonly: 'Schreibgeschützt',
};

const num = (n: number, d = 1) => n.toFixed(d).replace('.', ',');

export class Statusbar {
  onTogglePanel = () => {};
  onToggleTheme = () => {};
  onPalette = () => {};
  onSave = () => {};

  private save = h('button', { type: 'button', class: 'sb-save', 'data-state': 'saved', 'data-status': 'save', onclick: () => this.onSave() });
  private roads = h('span', { 'data-status': 'roads' });
  private nodes = h('span', { 'data-status': 'junctions' });
  private clock = h('span', { class: 'sb-clock', 'data-status': 'clock', hidden: true });
  private zoom = h('span', { 'data-status': 'zoom' });
  private scale = h('span', { 'data-status': 'scale' });
  private themeBtn: HTMLButtonElement;
  private pending = false;

  constructor(
    root: HTMLElement,
    private map: MapLibre,
  ) {
    const btn = (ic: string, title: string, run: () => void, action: string) =>
      h('button', { type: 'button', class: 'sb-btn', title, 'aria-label': title, 'data-action': action, onclick: () => run() }, icon(ic, 14));
    this.themeBtn = btn('sun', 'Helles Design', () => this.onToggleTheme(), 'theme');
    root.replaceChildren(
      h('div', { class: 'sb-group' }, this.save, h('span', { class: 'sb-sep' }), this.roads, this.nodes),
      h('div', { class: 'sb-group sb-mid' }, this.clock),
      h(
        'div',
        { class: 'sb-group' },
        this.zoom,
        this.scale,
        h('span', { class: 'sb-sep' }),
        h('button', { type: 'button', class: 'sb-btn sb-cmd', title: 'Befehle und Ortssuche', 'data-action': 'palette', onclick: () => this.onPalette() }, icon('search', 13), h('span', {}, 'Befehle'), h('kbd', {}, 'Strg K')),
        this.themeBtn,
        btn('sidebar', 'Seitenleiste ein/aus (P)', () => this.onTogglePanel(), 'toggle-panel'),
      ),
    );
    this.setSaveState('saved', 'Im Browser gespeichert');
    this.setCounts(0, 0);
    map.on('move', () => this.scheduleView());
    this.updateView();
  }

  /** Speicherzustand anzeigen (Text optional, sonst Standardtext) */
  setSaveState(state: SaveState, text?: string, title?: string) {
    this.save.dataset.state = state;
    this.save.title = title ?? 'Projekte und Speichern';
    this.save.replaceChildren(h('i', { class: 'sb-dot' }), h('span', {}, text ?? SAVE_TEXT[state]));
  }

  setCounts(roads: number, junctions: number) {
    this.roads.textContent = `${roads} ${roads === 1 ? 'Straße' : 'Straßen'}`;
    this.nodes.textContent = `${junctions} ${junctions === 1 ? 'Kreuzung' : 'Kreuzungen'}`;
  }

  /** Simulationsuhr: Uhrzeit in s seit Mitternacht, null = ausblenden */
  setClock(seconds: number | null, speed = 1) {
    this.clock.hidden = seconds === null;
    if (seconds === null) return;
    const day = ((seconds % 86400) + 86400) % 86400;
    const hh = Math.floor(day / 3600), mm = Math.floor((day % 3600) / 60), ss = Math.floor(day % 60);
    const t = [hh, mm, ss].map((x) => String(x).padStart(2, '0')).join(':');
    this.clock.replaceChildren(icon('clock', 13), h('b', {}, t), h('span', { class: 'muted' }, `${speed}×`));
  }

  setTheme(theme: 'dark' | 'light') {
    const next = theme === 'dark' ? 'Helles Design' : 'Dunkles Design';
    this.themeBtn.title = next;
    this.themeBtn.setAttribute('aria-label', next);
    this.themeBtn.replaceChildren(icon(theme === 'dark' ? 'sun' : 'moon', 14));
  }

  private scheduleView() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.updateView();
    });
  }

  private updateView() {
    const z = this.map.getZoom();
    const lat = (this.map.getCenter().lat * Math.PI) / 180;
    const mpp = (40075016.686 * Math.cos(lat)) / (512 * 2 ** z);
    this.zoom.textContent = `Zoom ${num(z)}`;
    this.scale.textContent = mpp < 1 ? `1 px ≈ ${num(mpp * 100, 0)} cm` : `1 px ≈ ${num(mpp, mpp < 10 ? 1 : 0)} m`;
  }
}
