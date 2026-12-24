/** Kleine UI-Bausteine: DOM-Helfer, Linien-Icons und Bedienelemente im einheitlichen Stil. */
import { icon } from './icons';

export { icon };

type Child = Node | string | null | false | undefined;
export type Attrs = Record<string, string | number | boolean | ((e: Event) => void) | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    if (typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = String(v);
    else if (typeof v === 'boolean') (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

export const val = (e: Event) => (e.target as HTMLInputElement).value;
export const fmtM = (m: number) => `${m.toFixed(2).replace('.', ',')} m`;

// ---- Bedienelemente ----------------------------------------------------------

export function button(label: Child, onclick: () => void, opts: { kind?: 'primary' | 'ghost' | 'danger'; title?: string; icon?: string; active?: boolean; disabled?: boolean; action?: string } = {}) {
  return h(
    'button',
    {
      type: 'button',
      class: ['btn', opts.kind ?? '', opts.active ? 'active' : '', label ? '' : 'icon-only'].filter(Boolean).join(' '),
      title: opts.title,
      disabled: !!opts.disabled,
      'data-action': opts.action,
      onclick,
    },
    opts.icon ? icon(opts.icon) : null,
    label,
  );
}

/** Segment-Umschalter: eine von mehreren Optionen */
export function segmented<T extends string | number>(options: { value: T; label: string; title?: string }[], value: T, onChange: (v: T) => void, action?: string) {
  return h(
    'div',
    { class: 'segmented', 'data-action': action },
    ...options.map((o) =>
      h('button', { class: o.value === value ? 'on' : '', title: o.title, 'data-value': String(o.value), onclick: () => o.value !== value && onChange(o.value) }, o.label),
    ),
  );
}

/** Schalter (an/aus) mit Beschriftung */
export function toggle(label: string, value: boolean, onChange: (v: boolean) => void, action?: string) {
  return h(
    'label',
    { class: 'toggle', 'data-action': action },
    h('input', { type: 'checkbox', checked: value, onchange: (e) => onChange((e.target as HTMLInputElement).checked) }),
    h('span', { class: 'track' }, h('span', { class: 'thumb' })),
    h('span', { class: 'toggle-label' }, label),
  );
}

/** Auswahlliste */
export function select<T extends string>(options: { value: T; label: string }[], value: T, onChange: (v: T) => void, action?: string) {
  return h(
    'div',
    { class: 'select' },
    h(
      'select',
      { onchange: (e) => onChange(val(e) as T), 'data-action': action },
      ...options.map((o) => h('option', { value: o.value, selected: o.value === value }, o.label)),
    ),
    icon('chevron', 14),
  );
}

/** Zahlenfeld mit − / + (Meter) */
export function stepper(value: number, onChange: (v: number) => void, opts: { step?: number; min?: number; max?: number; action?: string } = {}) {
  const step = opts.step ?? 0.25, min = opts.min ?? 0.25, max = opts.max ?? 30;
  const clamp = (v: number) => Math.min(max, Math.max(min, Math.round(v / step) * step));
  // nur echte Änderungen melden
  const set = (v: number) => {
    const c = clamp(v);
    if (Math.abs(c - value) > 1e-9) onChange(c);
    else input.value = String(Number(value.toFixed(2)));
  };
  const input: HTMLInputElement = h('input', {
    type: 'number',
    step,
    min,
    max,
    value: Number(value.toFixed(2)),
    onchange: (e) => {
      const v = parseFloat(val(e).replace(',', '.'));
      if (Number.isFinite(v)) set(v);
    },
  });
  return h(
    'div',
    { class: 'stepper', 'data-action': opts.action },
    h('button', { title: 'kleiner', onclick: () => set(value - step) }, icon('minus', 14)),
    input,
    h('span', { class: 'unit' }, 'm'),
    h('button', { title: 'größer', onclick: () => set(value + step) }, icon('plus', 14)),
  );
}

/** Schieberegler mit Wertanzeige; `live` meldet schon beim Ziehen */
export function slider(value: number, min: number, max: number, step: number, onChange: (v: number) => void, format = fmtM, live = false) {
  const out = h('span', { class: 'slider-value' }, format(value));
  // Füllstand für die Spur (CSS-Variable)
  const fill = (v: number) => `--p:${(((v - min) / (max - min || 1)) * 100).toFixed(1)}%`;
  const input = h('input', {
    type: 'range',
    min,
    max,
    step,
    value,
    style: fill(value),
    oninput: (e) => {
      out.textContent = format(+val(e));
      input.setAttribute('style', fill(+val(e)));
      if (live) onChange(+val(e));
    },
    onchange: (e) => !live && onChange(+val(e)),
  });
  return h('div', { class: 'slider' }, input, out);
}

/** Beschriftete Zeile: Label links, Bedienelement rechts */
export const field = (label: string, control: Node, hint?: string) =>
  h('div', { class: 'field' }, h('label', {}, label), control, hint ? h('div', { class: 'hint' }, hint) : null);

/** Abschnitt im Inspektor */
export const group = (title: string | null, ...children: Child[]) =>
  h('section', { class: 'group' }, title ? h('h3', {}, title) : null, ...children);

/** Farbfeld für Streifentypen */
export const chip = (color: string) => h('span', { class: 'chip', style: `background:${color}` });

/** Einklappbarer Abschnitt; der Zustand bleibt im Browser gespeichert */
export function foldGroup(id: string, title: string, defaultOpen: boolean, ...children: Child[]) {
  const key = `streetlab.fold.${id}`;
  let open = defaultOpen;
  try {
    const v = localStorage.getItem(key);
    if (v !== null) open = v === '1';
  } catch {
    /* ohne Speicher: Standard */
  }
  const el = h(
    'details',
    { class: 'group fold', open, 'data-fold': id },
    h('summary', {}, h('h3', {}, title), icon('chevron', 14)),
    h('div', { class: 'fold-body' }, ...children),
  );
  el.addEventListener('toggle', () => {
    try {
      localStorage.setItem(key, el.open ? '1' : '0');
    } catch {
      /* egal */
    }
  });
  return el;
}
