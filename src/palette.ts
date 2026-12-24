/** Befehlspalette (Strg+K): Werkzeuge, Aktionen und Ortssuche an einer Stelle. */
import type { Map as MapLibre } from 'maplibre-gl';
import { icon } from './icons';
import { toast } from './toast';
import { h } from './ui';

export interface Command {
  id: string;
  label: string;
  group: string;
  icon?: string;
  /** Tastenkürzel zur Anzeige */
  keys?: string;
  /** zusätzliche Suchbegriffe */
  keywords?: string;
  /** nur anbieten, wenn true */
  when?: () => boolean;
  run: () => void | Promise<void>;
}

type Place = { display_name: string; lat: string; lon: string; boundingbox?: [string, string, string, string] };

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

export class Palette {
  private commands: Command[] = [];
  /** wechselnde Befehle (z. B. Projekte), beim Öffnen erfragt */
  private providers: (() => Command[])[] = [];
  private root: HTMLElement;
  private input: HTMLInputElement;
  private list: HTMLElement;
  private items: Command[] = [];
  private active = 0;
  private places: Command[] | null = null;
  private placeQuery = '';
  private busy = false;
  private returnFocus: Element | null = null;

  constructor(private map: MapLibre) {
    this.input = h('input', {
      type: 'text',
      class: 'pal-input',
      placeholder: 'Befehl, Werkzeug oder Ort suchen …',
      'aria-label': 'Befehl oder Ort suchen',
      role: 'combobox',
      'aria-controls': 'pal-list',
      'aria-expanded': 'true',
      autocomplete: 'off',
      spellcheck: 'false',
      oninput: () => {
        this.places = null;
        this.active = 0;
        this.render();
      },
      onkeydown: (e) => this.onKey(e as KeyboardEvent),
    });
    this.list = h('div', { class: 'pal-list', role: 'listbox', id: 'pal-list' });
    this.root = h(
      'div',
      { class: 'pal-backdrop', hidden: true, 'data-dialog': 'palette', onmousedown: (e) => e.target === this.root && this.close() },
      h(
        'div',
        {
          class: 'pal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': 'Befehlspalette',
          // Klicks daneben lassen Fokus im Suchfeld
          onmousedown: (e) => e.target !== this.input && e.preventDefault(),
        },
        h('div', { class: 'pal-head' }, icon('search', 16), this.input, h('kbd', {}, 'Esc')),
        this.list,
        h('div', { class: 'pal-foot' }, h('span', {}, h('kbd', {}, '↑'), h('kbd', {}, '↓'), ' wählen'), h('span', {}, h('kbd', {}, 'Enter'), ' ausführen'), h('span', { class: 'grow' }), h('span', { class: 'muted' }, 'Ortssuche: © OpenStreetMap')),
      ),
    );
    document.body.append(this.root);
    // vor den übrigen Tastenkürzeln (Strg+K, sonst K = Kurve)
    window.addEventListener(
      'keydown',
      (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          e.stopPropagation();
          this.isOpen ? this.close() : this.open();
        }
      },
      true,
    );
  }

  get isOpen() {
    return !this.root.hidden;
  }

  add(...cmds: Command[]) {
    this.commands.push(...cmds);
  }

  /** Befehle, die sich ändern (bei jeder Suche neu erfragt) */
  provide(fn: () => Command[]) {
    this.providers.push(fn);
  }

  open(query = '') {
    if (!this.isOpen) this.returnFocus = document.activeElement;
    this.root.hidden = false;
    this.input.value = query;
    this.places = null;
    this.active = 0;
    this.render();
    this.input.focus();
    this.input.select();
  }

  close() {
    if (!this.isOpen) return;
    this.root.hidden = true;
    const back = this.returnFocus;
    this.returnFocus = null;
    if (back instanceof HTMLElement && back !== document.body && document.contains(back)) back.focus();
    // verstecktes Suchfeld darf Fokus nicht behalten
    if (document.activeElement === this.input) this.input.blur();
  }

  private matches(q: string): Command[] {
    const words = norm(q).split(/\s+/).filter(Boolean);
    const avail = [...this.commands, ...this.providers.flatMap((f) => f())].filter((c) => !c.when || c.when());
    if (!words.length) {
      // ohne Suche nach Gruppen geordnet
      const order = [...new Set(avail.map((c) => c.group))];
      return avail.map((c, i) => ({ c, i, g: order.indexOf(c.group) })).sort((a, b) => a.g - b.g || a.i - b.i).map((x) => x.c);
    }
    const scored = avail
      .map((c) => {
        const hay = norm(`${c.label} ${c.group} ${c.keywords ?? ''}`);
        if (!words.every((w) => hay.includes(w))) return null;
        const label = norm(c.label);
        const score = (label.startsWith(words[0]) ? 0 : label.includes(words[0]) ? 1 : 2) + label.length / 1000;
        return { c, score };
      })
      .filter((x): x is { c: Command; score: number } => !!x);
    return scored.sort((a, b) => a.score - b.score).map((x) => x.c);
  }

  private render() {
    const q = this.input.value.trim();
    const found = this.places ?? this.matches(q);
    const search: Command[] =
      !this.places && q.length >= 3
        ? [{ id: 'place-search', label: `Ort suchen: „${q}“`, group: 'Ort', icon: 'pin', run: () => this.searchPlace(q) }]
        : [];
    // Ortssuche oben, wenn kein Befehl passt
    this.items = found.length ? [...found, ...search] : search;
    this.active = Math.min(this.active, Math.max(0, this.items.length - 1));
    const rows: HTMLElement[] = [];
    let group = '';
    this.items.forEach((c, i) => {
      if (c.group !== group) {
        group = c.group;
        rows.push(h('div', { class: 'pal-group' }, group));
      }
      rows.push(
        h(
          'div',
          {
            class: 'pal-item' + (i === this.active ? ' on' : ''),
            id: `pal-opt-${i}`,
            role: 'option',
            'aria-selected': String(i === this.active),
            'data-command': c.id,
            onmousemove: () => {
              if (this.active === i) return;
              this.active = i;
              this.highlight();
            },
            // Fokus bleibt im Suchfeld
            onmousedown: (e) => e.preventDefault(),
            onclick: () => this.run(i),
          },
          h('span', { class: 'pal-ico' }, icon(c.icon ?? 'sparkle', 15)),
          h('span', { class: 'pal-label' }, c.label),
          c.keys ? h('kbd', {}, c.keys) : null,
        ),
      );
    });
    if (this.busy) rows.push(h('div', { class: 'pal-empty' }, h('span', { class: 'spinner' }), 'Suche läuft …'));
    else if (!this.items.length) rows.push(h('div', { class: 'pal-empty' }, q ? 'Nichts gefunden.' : 'Keine Befehle.'));
    this.list.replaceChildren(...rows);
    this.highlight();
  }

  private highlight() {
    this.list.querySelectorAll('.pal-item').forEach((el, i) => {
      el.classList.toggle('on', i === this.active);
      el.setAttribute('aria-selected', String(i === this.active));
      if (i === this.active) (el as HTMLElement).scrollIntoView({ block: 'nearest' });
    });
    if (this.items.length) this.input.setAttribute('aria-activedescendant', `pal-opt-${this.active}`);
    else this.input.removeAttribute('aria-activedescendant');
  }

  private onKey(e: KeyboardEvent) {
    // Eingaben gehören der Palette, nicht den Kartenkürzeln
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (this.places) {
        this.places = null;
        this.render();
      } else this.close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = this.items.length;
      if (!n) return;
      this.active = (this.active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      this.highlight();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      this.run(this.active);
    }
  }

  private async run(i: number) {
    const c = this.items[i];
    if (!c) return;
    // Ortssuche hält die Palette offen, alles andere schließt sie
    if (c.id === 'place-search') return c.run();
    this.close();
    try {
      await c.run();
    } catch (err) {
      toast(`${c.label}: ${(err as Error).message ?? err}`, { kind: 'error' });
    }
  }

  /** Nominatim: höchstens eine Anfrage je Bestätigung, keine Vorschläge beim Tippen */
  private async searchPlace(q: string) {
    if (this.busy && q === this.placeQuery) return;
    this.placeQuery = q;
    this.busy = true;
    this.render();
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6&accept-language=de&q=${encodeURIComponent(q)}`);
      if (!res.ok) throw new Error(`Server antwortet mit ${res.status}`);
      const hits = (await res.json()) as Place[];
      if (q !== this.placeQuery) return;
      this.places = hits.map((p, k) => ({
        id: `place-${k}`,
        label: p.display_name,
        group: 'Orte',
        icon: 'pin',
        run: () => this.flyTo(p),
      }));
      if (!hits.length) toast(`Kein Ort gefunden für „${q}“.`, { kind: 'warn' });
    } catch (err) {
      toast(`Ortssuche fehlgeschlagen: ${(err as Error).message}`, { kind: 'error' });
    } finally {
      this.busy = false;
      this.active = 0;
      if (this.isOpen) {
        this.render();
        this.input.focus();
      }
    }
  }

  private flyTo(p: Place) {
    const b = p.boundingbox?.map(Number);
    // kleine Treffer (Straße, Platz) nah heranholen, große als Ausschnitt
    if (b && b.every(Number.isFinite) && Math.abs(b[1] - b[0]) > 0.004)
      this.map.fitBounds(
        [
          [b[2], b[0]],
          [b[3], b[1]],
        ],
        { padding: 60, maxZoom: 18, duration: 1200 },
      );
    else this.map.flyTo({ center: [+p.lon, +p.lat], zoom: 18, duration: 1200 });
  }
}
