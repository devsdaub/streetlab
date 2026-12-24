/** Werkzeug-Dock unten mittig, Modus-Hinweis darüber, Marke und Suche oben links. */
import type { Map as MapLibre } from 'maplibre-gl';
import type { Editor, Mode } from './editor';
import { icon, logo, toolIcon } from './icons';
import { PRESETS, normStructure, presetProfile, type StructureKind } from './model';
import { presetPicker, profileSvg } from './presets';
import type { SimView } from './simview';
import type { Store } from './store';
import { h, select } from './ui';

/** Was „Abschnitt ziehen“ setzt: den Querschnitt oder ein Bauwerk (null = ebenerdig) */
export type BrushTarget = 'profile' | 'ground' | 'bridge' | 'tunnel';

/** Werkzeuge im Dock: Modus, Icon, Name, Taste, Kurzbeschreibung */
export const TOOLS: { mode: Mode; label: string; key: string; hint: string }[] = [
  { mode: 'select', label: 'Auswählen', key: 'V', hint: 'Straßen, Streifen und Kreuzungen anklicken und bearbeiten' },
  { mode: 'draw', label: 'Straße zeichnen', key: 'D', hint: 'Klicken setzt Punkte · Doppelklick oder Enter beendet · G Fang · Alt kehrt Fang um' },
  { mode: 'curve', label: 'Kurve', key: 'K', hint: 'Am Straßenende beginnen: der Bogen läuft tangential heraus · sonst legt der 2. Klick die Richtung fest' },
  { mode: 'roundabout', label: 'Kreisverkehr', key: 'R', hint: 'Auf eine Kreuzung drücken und nach außen ziehen · Klick: 15 m · unter 10 m Mini-Kreisel' },
  { mode: 'section', label: 'Abschnitt ziehen', key: 'A', hint: 'Auf einer Straße entlangziehen: dort gilt der gewählte Querschnitt' },
  { mode: 'split', label: 'Straße teilen', key: 'S', hint: 'Auf die Straße klicken, wo ein neuer Abschnitt beginnen soll' },
  { mode: 'import', label: 'Bestand übernehmen', key: 'B', hint: 'Mit gedrückter Maustaste den Bereich umfahren, dessen Straßen aus OpenStreetMap übernommen werden' },
  { mode: 'measure', label: 'Messen', key: 'M', hint: 'Klicken setzt Punkte · erster Punkt schließt die Fläche · Enter beendet · Rücktaste zurück' },
];

/** Modi mit Querschnittswahl im Hinweis */
const WITH_PRESET: Mode[] = ['draw', 'curve', 'section'];

export class Toolbar {
  private drawPreset = 0;
  /** Abschnitt ziehen: Querschnitt oder Bauwerk */
  brushTarget: BrushTarget = 'profile';
  /** Verkehrssimulation (gesetzt von main) */
  sim: SimView | null = null;
  /** Andock-Bereich oben links (gesetzt von main) */
  dock: { show: (el: HTMLElement) => void; close: () => void } = { show: () => {}, close: () => {} };
  /** Suche/Befehlspalette öffnen (gesetzt von shell) */
  onSearch = () => {};

  private projectName = h('span', { class: 'tb-project' });
  private toolButtons = new Map<Mode, HTMLButtonElement>();
  private snapBtn!: HTMLButtonElement;
  private simBtn!: HTMLButtonElement;
  private hint = h('div', { class: 'mode-hint', 'aria-live': 'polite' });
  private hintKey = '';

  constructor(
    private root: HTMLElement,
    _map: MapLibre,
    private store: Store,
    private editor: Editor,
  ) {
    try {
      this.editor.snapping = localStorage.getItem('streetlab.snapping') !== '0';
    } catch {
      /* kein localStorage: Fang bleibt an */
    }
    this.build();
    this.render();
    // Projektname auch bei Eingaben im Inspektor
    store.on(() => (this.projectName.textContent = this.store.project.name));
  }

  /** Fang an/aus — bleibt für diesen Browser gespeichert */
  toggleSnapping() {
    this.editor.snapping = !this.editor.snapping;
    try {
      localStorage.setItem('streetlab.snapping', this.editor.snapping ? '1' : '0');
    } catch {
      /* kein localStorage */
    }
    this.render();
  }

  /** gewählte Vorlage — fürs Zeichnen und fürs Abschnitt-Ziehen */
  currentPreset() {
    return { strips: presetProfile(this.drawPreset), name: PRESETS[this.drawPreset].name };
  }

  /** Vorlage für neue Straßen festlegen */
  setPreset(i: number) {
    this.drawPreset = i;
    this.editor.drawProfile = presetProfile(i);
    this.editor.onDraft();
    this.render();
  }

  /** Bauwerk für neue Straßen (null = ebenerdig) */
  setDrawStructure(kind: Exclude<StructureKind, 'covered'> | null) {
    this.editor.drawStructure = kind ? normStructure({ kind }) : null;
    this.editor.onDraft();
    this.hintKey = '';
    this.render();
  }

  /** Was „Abschnitt ziehen“ setzt */
  setBrushTarget(t: BrushTarget) {
    this.brushTarget = t;
    this.hintKey = '';
    this.render();
  }

  /** Ebene neuer Straßen bzw. was der Abschnitt bekommt — schmale Auswahl im Hinweis */
  private levelControl(mode: Mode) {
    if (mode === 'section')
      return h(
        'div',
        { class: 'mh-level', title: 'Was der gezogene Abschnitt bekommt' },
        select<BrushTarget>(
          [
            { value: 'profile', label: 'Querschnitt' },
            { value: 'bridge', label: 'Brücke' },
            { value: 'tunnel', label: 'Tunnel' },
            { value: 'ground', label: 'Gelände' },
          ],
          this.brushTarget,
          (v) => this.setBrushTarget(v),
          'brush-target',
        ),
      );
    return h(
      'div',
      { class: 'mh-level', title: 'Ebene der neuen Straße: Brücken und Tunnel kreuzen ohne Knoten' },
      select<string>(
        [
          { value: 'ground', label: 'Gelände' },
          { value: 'bridge', label: 'Brücke' },
          { value: 'tunnel', label: 'Tunnel' },
        ],
        this.editor.drawStructure?.kind ?? 'ground',
        (v) => this.setDrawStructure(v === 'ground' ? null : (v as 'bridge' | 'tunnel')),
        'draw-level',
      ),
    );
  }

  /** Galerie öffnen; die Wahl gilt für die nächste gezeichnete Straße */
  openPicker() {
    this.dock.show(
      presetPicker(
        this.editor.mode === 'section' ? 'Querschnitt für den Abschnitt' : 'Querschnitt für neue Straße',
        this.drawPreset,
        (i) => {
          this.setPreset(i);
          this.dock.close();
        },
        () => this.dock.close(),
      ),
    );
  }

  /** Knopf mit Vorschau der gewählten Vorlage — öffnet die Galerie */
  private presetButton() {
    const thumb = h('span', { class: 'mini-thumb' });
    thumb.innerHTML = profileSvg(presetProfile(this.drawPreset), 2);
    return h(
      'button',
      { type: 'button', class: 'preset-button', 'data-action': 'draw-preset', title: 'Querschnitt wählen', onclick: () => this.openPicker() },
      thumb,
      h('span', { class: 'preset-button-name' }, PRESETS[this.drawPreset].name),
      icon('chevron', 14),
    );
  }

  /** Dock-Knopf mit Tooltip (Name + Taste) */
  private dockButton(ic: string, label: string, key: string | null, run: () => void, attrs: Record<string, string> = {}) {
    return h(
      'button',
      { type: 'button', class: 'tool', 'aria-label': key ? `${label} (${key})` : label, onclick: run, ...attrs },
      toolIcon(ic, 22),
      h('span', { class: 'tip', role: 'tooltip' }, h('span', {}, label), key ? h('kbd', {}, key) : null),
    );
  }

  private build() {
    const tools = TOOLS.map((t) => {
      const b = this.dockButton(t.mode, t.label, t.key, () => this.editor.setMode(this.editor.mode === t.mode && t.mode !== 'select' ? 'select' : t.mode), { 'data-tool': t.mode });
      this.toolButtons.set(t.mode, b);
      return b;
    });
    const by = (m: Mode) => tools[TOOLS.findIndex((t) => t.mode === m)];
    this.snapBtn = this.dockButton('magnet', 'Fang', 'G', () => this.toggleSnapping(), { 'data-action': 'snapping' });
    this.simBtn = this.dockButton('play', 'Simulation starten', 'Leertaste', () => (this.sim?.running ? this.sim.pause() : this.sim?.start()), { 'data-action': 'sim-play' });
    const sep = () => h('span', { class: 'dock-sep', 'aria-hidden': 'true' });
    const dock = h(
      'nav',
      { class: 'tooldock', role: 'toolbar', 'aria-label': 'Werkzeuge', onkeydown: (e) => this.dockKeys(e as KeyboardEvent) },
      by('select'),
      sep(),
      by('draw'),
      by('curve'),
      by('roundabout'),
      by('section'),
      by('split'),
      sep(),
      by('import'),
      by('measure'),
      sep(),
      this.dockButton('undo', 'Rückgängig', 'Strg+Z', () => this.store.undo(), { 'data-action': 'undo' }),
      this.dockButton('redo', 'Wiederholen', 'Strg+Y', () => this.store.redo(), { 'data-action': 'redo' }),
      this.snapBtn,
      sep(),
      this.simBtn,
    );
    const top = h(
      'div',
      { class: 'topbar' },
      h('div', { class: 'brand' }, logo(26), h('span', { class: 'brand-name' }, 'Streetlab')),
      this.projectName,
      h(
        'button',
        { type: 'button', class: 'search-pill', 'data-action': 'open-palette', onclick: () => this.onSearch() },
        icon('search', 14),
        h('span', {}, 'Ort oder Befehl suchen'),
        h('kbd', {}, 'Strg K'),
      ),
    );
    this.root.replaceChildren(top, h('div', { class: 'dock-wrap' }, this.hint, dock));
  }

  /** Pfeiltasten wandern durchs Dock; Leertaste/Enter gehören dem Knopf */
  private dockKeys(e: KeyboardEvent) {
    if (e.key === ' ' || e.key === 'Enter') {
      e.stopPropagation();
      return;
    }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const list = [...this.root.querySelectorAll<HTMLButtonElement>('.tooldock .tool:not(:disabled)')];
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    e.stopPropagation();
    list[(i + (e.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length].focus();
  }

  render() {
    const mode = this.editor.mode;
    this.projectName.textContent = this.store.project.name;
    for (const [m, b] of this.toolButtons) {
      const on = mode === m;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      if (m === 'split') b.disabled = !this.editor.selectedId && mode !== 'split';
    }
    this.snapBtn.classList.toggle('on', this.editor.snapping);
    this.snapBtn.setAttribute('aria-pressed', String(this.editor.snapping));
    this.snapBtn.querySelector('.tip > span')!.textContent = this.editor.snapping ? 'Fang ist an · Alt zeichnet frei' : 'Fang ist aus · Alt fängt';
    const running = !!this.sim?.running;
    this.simBtn.hidden = !this.sim;
    this.simBtn.classList.toggle('on', running);
    this.simBtn.setAttribute('aria-pressed', String(running));
    const label = running ? 'Simulation anhalten' : 'Simulation starten';
    this.simBtn.setAttribute('aria-label', `${label} (Leertaste)`);
    const tipText = this.simBtn.querySelector('.tip > span')!;
    if (tipText.textContent !== label) {
      tipText.textContent = label;
      this.simBtn.querySelector('svg')!.replaceWith(toolIcon(running ? 'pause' : 'play', 22));
    }
    this.renderHint(mode);
  }

  private renderHint(mode: Mode) {
    const key = `${mode}|${this.drawPreset}|${this.brushTarget}|${this.editor.drawStructure?.kind ?? ''}`;
    if (key === this.hintKey) return;
    this.hintKey = key;
    const t = TOOLS.find((x) => x.mode === mode);
    this.hint.dataset.mode = mode;
    if (!t || mode === 'select') {
      this.hint.classList.remove('show');
      return;
    }
    const controls = WITH_PRESET.includes(mode)
      ? h('div', { class: 'mh-controls' }, ...(mode === 'section' && this.brushTarget !== 'profile' ? [] : [this.presetButton()]), this.levelControl(mode))
      : null;
    this.hint.replaceChildren(
      h('span', { class: 'mh-ico' }, toolIcon(mode, 20)),
      h('div', { class: 'mh-text' }, h('b', {}, t.label), h('span', {}, t.hint)),
      ...(controls ? [controls] : []),
      h('button', { type: 'button', class: 'mh-exit', title: 'Werkzeug beenden', 'data-action': 'exit-tool', onclick: () => this.editor.cancel() }, h('kbd', {}, 'Esc'), 'Beenden'),
    );
    this.hint.classList.add('show');
  }
}
