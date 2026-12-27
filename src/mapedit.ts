/**
 * Schnellbearbeitung: Klick auf einen Streifen, eine Verziehung oder eine Kreuzung öffnet ein
 * schlankes Bedienfeld fest oben links unter der Werkzeugleiste (verdeckt nichts an der Klickstelle).
 * Details stehen zusätzlich im Inspektor.
 */
import type { LngLatLike } from 'maplibre-gl';
import type { Editor } from './editor';
import { CONTROL_LABELS, FAHRWEG_RULE_LABELS, KIND_LABELS, controlOf, defaultJunction, type Control, type FahrwegRule, type JunctionKind, type JunctionSettings, type Strip } from './model';
import { setStripLink, setTransition, type Corridor } from './core/net';
import { areaOf, setClusterJunction } from './core/cluster';
import type { Built } from './render';
import type { Store } from './store';
import { stripDetails, stripLabel } from './stripeditor';
import { button, field, h, icon, segmented, select, slider, toggle } from './ui';

type Target =
  | { kind: 'strip'; roadId: string; stripId: string; at: LngLatLike }
  | { kind: 'transition'; key: string; at: LngLatLike }
  | { kind: 'node'; key: string; at: LngLatLike }
  | { kind: 'fahrweg'; key: string; move: string; at: LngLatLike };

/** Streifen per ID in einem Straßenzug finden (alle Querschnitte) — liefert die Netz-Objekte */
function findStrip(c: Corridor, id: string): { profile: Strip[]; index: number } | null {
  for (const { profile } of c.cross) {
    const index = profile.findIndex((s) => s.id === id);
    if (index >= 0) return { profile, index };
  }
  return null;
}

export class MapEditor {
  private target: Target | null = null;

  constructor(
    private dock: HTMLElement,
    private store: Store,
    private editor: Editor,
    private getBuilt: () => Built,
  ) {}

  open(target: Target) {
    this.target = target;
    this.render();
  }

  /** beliebigen Inhalt oben links andocken (z. B. die Vorlagen-Galerie) */
  show(el: HTMLElement) {
    this.target = null;
    this.dock.replaceChildren(h('div', { class: 'dock-card' }, el));
  }

  /** nach dem Neuberechnen: offenes Feld mit aktuellen Daten neu aufbauen */
  refresh() {
    if (this.target) this.render();
  }

  close() {
    if (this.editor.transitionEdit) {
      this.editor.transitionEdit = null;
      this.editor.selectedLane = null;
      this.editor.refreshOverlays();
    }
    this.target = null;
    this.dock.replaceChildren();
  }

  /** Einstellungen eines Knotens ändern (ein Rückgängig-Schritt) */
  private setJunction(members: string[], st: JunctionSettings) {
    this.store.edit((net) => setClusterJunction(net, members, st), { reason: 'structure' });
  }

  private render() {
    const t = this.target;
    if (!t) return;
    // Texteingabe nicht durch Neuaufbau stören
    const active = document.activeElement;
    const focused = active instanceof HTMLInputElement && this.dock.contains(active) ? active : null;
    if (focused && focused.type !== 'range' && focused.type !== 'checkbox') return;
    const at = focused ? [...this.dock.querySelectorAll('input')].indexOf(focused) : -1;
    const content = t.kind === 'strip' ? this.stripView(t) : t.kind === 'transition' ? this.transitionView(t.key) : t.kind === 'fahrweg' ? this.fahrwegView(t) : this.nodeView(t.key);
    if (!content) return this.close();
    content.prepend(h('button', { class: 'dock-close', title: 'Schließen (Esc)', onclick: () => this.close() }, icon('close', 14)));
    this.dock.replaceChildren(h('div', { class: 'dock-card' }, content));
    // Schieber behält den Fokus (Tastatur)
    const again = at >= 0 ? this.dock.querySelectorAll('input')[at] : undefined;
    if (again && again.type === focused?.type) again.focus();
  }

  private stripView(t: Extract<Target, { kind: 'strip' }>) {
    const c = this.store.project.net.corridors[t.roadId];
    const found = c && findStrip(c, t.stripId);
    if (!c || !found) return null;
    return h(
      'div',
      { class: 'me' },
      h('div', { class: 'me-head' }, h('span', { class: 'kicker' }, c.name), h('span', {}, stripLabel(found.profile[found.index]))),
      stripDetails({
        profile: found.profile,
        index: found.index,
        change: (fn) => this.store.editCorridor(c.id, fn, { reason: 'structure' }),
        compact: true,
        selectStrip: (id) => {
          if (!id) return this.close();
          this.target = { ...t, stripId: id };
          this.editor.selectStrip(id);
        },
      }),
    );
  }

  private transitionView(key: string) {
    const t = this.getBuilt().transitions?.get(key);
    if (!t) return null;
    const links = this.store.project.stripLinks ?? {};
    const k = (id: string) => `${key}|${id}`;
    const setLink = (bId: string, value: string) =>
      this.store.edit((net) => setStripLink(net, key, bId, value === 'auto' ? undefined : value === 'new' ? '' : value), { reason: 'structure' });
    const setLength = (v: number | undefined) => this.store.edit((net) => setTransition(net, key, v), { reason: 'structure' });
    const partnerOf = (bId: string) => t.pairs.find((p) => p.b === bId)?.a;
    const ending = t.A.filter((a) => !t.pairs.some((p) => p.a === a.id && p.b));
    return h(
      'div',
      { class: 'me' },
      h('div', { class: 'me-head' }, h('span', { class: 'kicker' }, 'Verziehung'), h('span', {}, `${t.A.length} → ${t.B.length} Streifen`)),
      field('Länge', slider(Math.round(t.length), 4, 60, 1, (v) => setLength(v))),
      t.auto ? null : button('Länge automatisch', () => setLength(undefined), { kind: 'ghost' }),
      button(
        this.editor.transitionEdit === key ? 'Verbinden beenden' : 'In der Karte verbinden',
        () => {
          this.editor.transitionEdit = this.editor.transitionEdit === key ? null : key;
          this.editor.selectedLane = null;
          this.editor.refreshOverlays();
          this.render();
        },
        { icon: 'lanes', kind: this.editor.transitionEdit === key ? 'primary' : undefined, action: 'transition-edit' },
      ),
      this.editor.transitionEdit === key
        ? h('div', { class: 'me-sub' }, 'Grünen Punkt (davor) wählen, dann roten Punkt (danach) anklicken. Roter Punkt allein: Streifen entsteht neu.')
        : null,
      h('div', { class: 'me-sub' }, 'Jeder Streifen danach geht hervor aus:'),
      h(
        'div',
        { class: 'me-map' },
        ...t.B.map((b) => {
          const explicit = links[k(b.id)];
          const current = explicit === undefined ? 'auto' : explicit === '' ? 'new' : explicit;
          const auto = partnerOf(b.id);
          const autoA = auto ? t.A.find((a) => a.id === auto) : undefined;
          return h(
            'div',
            { class: 'me-map-row' },
            h('span', { class: 'me-b', title: stripLabel(b) }, stripLabel(b)),
            select(
              [
                { value: 'auto', label: autoA ? `Automatisch: ${stripLabel(autoA)}` : 'Automatisch: neu' },
                { value: 'new', label: 'Neu, wächst heraus' },
                ...t.A.map((a, i) => ({ value: a.id, label: `${i + 1}. ${stripLabel(a)}` })),
              ],
              current,
              (v) => setLink(b.id, v),
            ),
          );
        }),
      ),
      ending.length ? h('div', { class: 'me-sub' }, `Läuft aus: ${ending.map(stripLabel).join(', ')}`) : null,
    );
  }

  /** Fahrweg einer Fahrweg-Kreuzung: wie gezogen wird, Regelung, Haltlinie, Punkte */
  private fahrwegView(t: Extract<Target, { kind: 'fahrweg' }>) {
    const e = this.editor;
    const info = this.getBuilt().junctions?.get(t.key)?.fahrweg;
    const m = info?.moves.find((x) => x.key === t.move);
    if (!info || !m) return null;
    const own = e.fahrwegSettings(info.nodes)?.moves?.[m.key];
    const bends = own?.bends ?? [];
    const metres = (v: number) => `${v.toFixed(1).replace('.', ',')} m`;
    return h(
      'div',
      { class: 'me', 'data-info': 'fahrweg-dock' },
      h('div', { class: 'me-head' }, h('span', { class: 'kicker' }, `Fahrweg${m.lanes > 1 ? ` · ${m.lanes} Spuren` : ''}`), h('span', {}, m.label)),
      field(
        'Ziehen',
        segmented(
          [
            { value: 'part', label: 'Teilstück', title: 'Nur ein Stück verbiegt sich, weich auslaufend' },
            { value: 'whole', label: 'Ganzes Stück', title: 'Das Stück in der Kreuzung verschiebt sich als Ganzes, die Enden bleiben' },
          ],
          e.fwMode,
          (v) => {
            e.fwMode = v as 'part' | 'whole';
            this.render();
          },
          'fahrweg-mode',
        ),
      ),
      e.fwMode === 'part' ? field('Reichweite', slider(Math.round(e.fwReach * 100), 10, 100, 5, (v) => (e.fwReach = v / 100), (v) => `${Math.round(v)} %`, true)) : null,
      field(
        'Richtung',
        segmented(
          [
            { value: 'free', label: 'Frei' },
            { value: 'across', label: 'Nur quer' },
          ],
          e.fwDir,
          (v) => {
            e.fwDir = v as 'free' | 'across';
            this.render();
          },
          'fahrweg-dir',
        ),
      ),
      field(
        'Regelung',
        select(
          [{ value: '', label: `${FAHRWEG_RULE_LABELS[m.auto]} (automatisch)` }, ...(Object.entries(FAHRWEG_RULE_LABELS) as [FahrwegRule, string][]).map(([value, label]) => ({ value, label }))],
          (own?.rule ?? '') as FahrwegRule | '',
          (v) =>
            e.editFahrwegMove(info.nodes, m.key, (x) => {
              if (v) x.rule = v as FahrwegRule;
              else delete x.rule;
            }),
          'fahrweg-rule',
        ),
      ),
      toggle(
        'Eigene Haltlinie',
        !!own?.ownStop,
        (v) =>
          e.editFahrwegMove(info.nodes, m.key, (x) => {
            if (v) x.ownStop = true;
            else {
              delete x.ownStop;
              delete x.stop;
            }
          }),
        'fahrweg-ownstop',
      ),
      h('div', { class: 'me-sub' }, bends.length ? `Punkte (${bends.length}): Rechtsklick oder Entf entfernt den gewählten.` : 'Linie greifen und ziehen; gesetzte Punkte erscheinen weiß.'),
      ...bends.map((b, i) =>
        h(
          'div',
          { class: 'me-map-row', 'data-point': String(i) },
          h('span', { class: 'me-b' }, `${b.flat ? 'Ganzes Stück' : `Teilstück ${i + 1}`} · ${metres(Math.hypot(b.dx, b.dy))}`),
          button('Entfernen', () => e.removeFahrwegPoint(info.nodes, m.key, i), { kind: 'ghost', action: 'fahrweg-point-remove' }),
        ),
      ),
      bends.length > 1 ? button('Alle Punkte entfernen', () => e.editFahrwegMove(info.nodes, m.key, (x) => delete x.bends), { kind: 'ghost', action: 'fahrweg-points-clear' }) : null,
    );
  }

  private nodeView(key: string) {
    if (!this.store.project.net.nodes[key]) return null;
    const { members, settings } = areaOf(this.store.project.net, key, this.getBuilt().junctions?.get(key));
    const st: JunctionSettings = { ...defaultJunction(), ...structuredClone(settings) };
    const set = (patch: Partial<JunctionSettings>) => this.setJunction(members, { ...st, ...patch });
    return h(
      'div',
      { class: 'me' },
      h('div', { class: 'me-head' }, h('span', { class: 'kicker' }, 'Knotenpunkt'), h('span', {}, 'Details im Inspektor')),
      segmented(
        (Object.keys(KIND_LABELS) as JunctionKind[]).map((k) => ({ value: k, label: KIND_LABELS[k] })),
        st.kind,
        (k) => set({ kind: k, ...(k === 'mini' ? { rbRadius: 9, rbLane: 6 } : k === 'roundabout' && st.kind === 'mini' ? { rbRadius: 15, rbLane: 6.5 } : {}) }),
      ),
      st.kind === 'cross'
        ? select(
            Object.entries(CONTROL_LABELS).map(([value, label]) => ({ value: value as Control, label })),
            controlOf(st),
            (v) => set({ control: v, stopLines: v !== 'none', roles: undefined }),
          )
        : null,
      st.kind === 'cross'
        ? button(
            this.editor.laneEdit ? 'Spurverbindungen fertig' : 'Spurverbindungen bearbeiten',
            () => {
              this.editor.laneEdit = !this.editor.laneEdit;
              this.editor.selectedLane = null;
              this.editor.refreshOverlays();
              this.editor.onChange();
              this.render();
            },
            { icon: 'lanes', kind: this.editor.laneEdit ? 'primary' : undefined },
          )
        : null,
    );
  }
}
