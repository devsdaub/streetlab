/** Kurze Meldungen unten rechts statt alert(). */
import { icon } from './icons';
import { h } from './ui';

export type ToastKind = 'info' | 'success' | 'warn' | 'error';

const ICONS: Record<ToastKind, string> = { info: 'info', success: 'check', warn: 'alert', error: 'alert' };

function host(): HTMLElement {
  let el = document.getElementById('toasts');
  if (!el) {
    el = h('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  return el;
}

/** Meldung zeigen; Fehler bleiben länger stehen */
export function toast(text: string, opts: { kind?: ToastKind; action?: { label: string; run: () => void }; ms?: number } = {}) {
  const kind = opts.kind ?? 'info';
  const ms = opts.ms ?? (kind === 'error' ? 8000 : kind === 'warn' ? 6000 : 3500);
  const close = () => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  };
  const el = h(
    'div',
    { class: `toast ${kind}`, 'data-toast': kind },
    h('span', { class: 'toast-ico' }, icon(ICONS[kind], 15)),
    h('span', { class: 'toast-text' }, text),
    opts.action
      ? h(
          'button',
          {
            type: 'button',
            class: 'toast-action',
            onclick: () => {
              opts.action!.run();
              close();
            },
          },
          opts.action.label,
        )
      : null,
    h('button', { type: 'button', class: 'toast-close', title: 'Schließen', onclick: close }, icon('close', 12)),
  );
  const list = host();
  list.append(el);
  // höchstens vier gleichzeitig
  while (list.children.length > 4) list.firstElementChild?.remove();
  setTimeout(close, ms);
  return close;
}
