/**
 * Projekte und Speichern (funktional, schlichtes Markup): Liste der Projekte im Browser, Neu,
 * Öffnen, Umbenennen, Löschen; Projektdatei verknüpfen (automatisch mitspeichern), klassisch
 * herunterladen bzw. hochladen; Speicherzustand und Warnung bei Lesefehlern.
 */
import type { Map as MapLibre } from 'maplibre-gl';
import type { Editor } from './editor';
import type { SaveState, Store } from './store';
import { toast } from './toast';
import { button, foldGroup, h } from './ui';

const STATE_LABELS: Record<SaveState, string> = {
  saved: 'Gespeichert',
  saving: 'Wird gespeichert …',
  dirty: 'Ungespeicherte Änderungen',
  error: 'Speichern fehlgeschlagen',
  readonly: 'Schreibgeschützt — Änderungen werden nicht gespeichert',
};

/** Text zum Speicherzustand (auch für andere Anzeigen nutzbar) */
export function saveStatusText(store: Store): string {
  let t = STATE_LABELS[store.saveState];
  if (store.saveState === 'error' && store.saveError) t += `: ${store.saveError}`;
  const f = store.file;
  if (f?.state === 'permission') t += ` · Datei „${f.name}“: Zugriff erneuern`;
  else if (f?.state === 'error') t += ` · Datei „${f.name}“: ${f.error ?? 'Fehler'}`;
  return t;
}

let watching: Store | null = null;

/** Statuszeilen im Dokument nachführen, ohne die Seitenleiste neu aufzubauen */
function watch(store: Store) {
  if (watching === store) return;
  watching = store;
  store.onSaveState(() => {
    for (const el of document.querySelectorAll<HTMLElement>('[data-save-status]')) {
      el.textContent = saveStatusText(store);
      el.dataset.state = store.saveState;
    }
  });
}

const fmtDate = (ms: number) => new Date(ms).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
const fmtSize = (b?: number) => (b === undefined ? '' : b > 1e6 ? `${(b / 1e6).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

/** Fehler einer Aktion sichtbar melden (Abbrechen im Dateidialog ist kein Fehler) */
async function run(what: string, fn: () => Promise<unknown> | unknown) {
  try {
    await fn();
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return;
    console.error(e);
    toast(`${what} fehlgeschlagen: ${(e as Error)?.message ?? e}`, { kind: 'error' });
  }
}

/** Projekt als .streetlab.json herunterladen */
export function downloadProject(store: Store) {
  download(store);
}

/** Datei wählen und als neues Projekt öffnen */
export function uploadProject(store: Store, editor: Editor) {
  const input = h('input', {
    type: 'file',
    accept: '.json,application/json',
    onchange: (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      void run('Öffnen', async () => {
        editor.select(null);
        await store.importDoc(await file.text(), file.name.replace(/\.(streetlab\.)?json$/i, ''));
      });
    },
  });
  input.click();
}

/** Aktion mit Fehlermeldung als Hinweis */
export const projectAction = (what: string, fn: () => Promise<unknown> | unknown) => void run(what, fn);

function download(store: Store) {
  const blob = new Blob([store.exportJson()], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `${store.fileBase()}.streetlab.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** unlesbaren Stand unverändert herunterladen (zum Retten oder Weitergeben) */
async function downloadRaw(store: Store) {
  const raw = await store.brokenRaw();
  if (raw === null) return void toast('Es ist kein gespeicherter Stand vorhanden.', { kind: 'warn' });
  const blob = new Blob([raw], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `${store.fileBase()}-unlesbar.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Gruppe „Projekte“ für die Seitenleiste */
export function projectsGroup(store: Store, _map: MapLibre, editor: Editor): HTMLElement {
  watch(store);
  const status = h('p', { class: 'muted small', 'data-save-status': '', 'data-state': store.saveState }, saveStatusText(store));
  const input = h('input', {
    type: 'file',
    accept: '.json,application/json',
    style: 'display:none',
    'data-action': 'project-upload',
    onchange: (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      void run('Öffnen', async () => {
        editor.select(null);
        await store.importDoc(await file.text(), file.name.replace(/\.(streetlab\.)?json$/i, ''));
      });
    },
  });

  const f = store.file;
  const fileRow = store.fileSupported
    ? h(
        'div',
        { class: 'row' },
        f
          ? h('span', { class: 'muted small', 'data-file': f.name }, `Datei: ${f.name}`)
          : button('Mit Datei verknüpfen …', () => void run('Verknüpfen', () => store.linkFile()), { icon: 'file', action: 'project-link', disabled: !store.canManage || store.readonly, title: 'Projektdatei wählen — wird danach bei jeder Änderung mitgespeichert' }),
        f?.state === 'permission' ? button('Zugriff erneuern', () => void run('Zugriff', () => store.renewFilePermission()), { kind: 'primary', action: 'project-permission' }) : null,
        f ? button('Lösen', () => void run('Lösen', () => store.unlinkFile()), { kind: 'ghost', action: 'project-unlink', title: 'Verknüpfung mit der Datei aufheben' }) : null,
        button('Datei öffnen …', () => void run('Öffnen', () => store.openLinkedFile()), { icon: 'folder', kind: 'ghost', action: 'project-open-file', disabled: !store.canManage, title: 'Projektdatei öffnen und verknüpfen' }),
      )
    : null;

  const list = store.projects();
  const items = list.map((m) =>
    h(
      'li',
      { 'data-project': m.id, class: m.id === store.projectId ? 'current' : '' },
      h('span', {}, m.id === store.projectId ? h('b', {}, m.name) : m.name),
      h('span', { class: 'muted small' }, [fmtDate(m.updated), fmtSize(m.bytes), m.file ? `↔ ${m.file}` : ''].filter(Boolean).join(' · ')),
      h(
        'span',
        { class: 'row' },
        m.id === store.projectId ? null : button('Öffnen', () => void run('Öffnen', () => (editor.select(null), store.openProject(m.id))), { kind: 'ghost', action: 'project-open' }),
        button(
          null,
          () => {
            const name = prompt('Neuer Name', m.name);
            if (name && name.trim()) void run('Umbenennen', () => store.renameProject(m.id, name));
          },
          { icon: 'draw', kind: 'ghost', title: 'Umbenennen', action: 'project-rename' },
        ),
        button(
          null,
          () => {
            if (confirm(`Projekt „${m.name}“ endgültig aus dem Browser löschen? Das lässt sich nicht rückgängig machen.`)) void run('Löschen', () => (editor.select(null), store.deleteProject(m.id)));
          },
          { icon: 'trash', kind: 'danger', title: 'Löschen', action: 'project-delete' },
        ),
      ),
    ),
  );

  return foldGroup(
    'file',
    'Projekte',
    false,
    status,
    store.readonly ? h('p', { class: 'small', 'data-notice': 'readonly' }, store.readonlyReason ?? '') : null,
    fileRow,
    h(
      'div',
      { class: 'row' },
      button('Herunterladen', () => download(store), { icon: 'file', action: 'project-download', title: 'Projekt als .streetlab.json speichern' }),
      button('Hochladen …', () => input.click(), { icon: 'folder', kind: 'ghost', action: 'project-import', title: 'Datei als neues Projekt öffnen' }),
      input,
    ),
    store.canManage
      ? h(
          'div',
          { class: 'row' },
          button('Neues Projekt', () => void run('Anlegen', () => (editor.select(null), store.newProject())), { icon: 'plus', action: 'project-new' }),
        )
      : null,
    items.length ? h('ul', { class: 'list projects' }, ...items) : null,
  );
}

/**
 * Sichtbarer Hinweis oben auf der Karte, solange der Speicher schreibgeschützt ist oder das
 * Speichern fehlschlägt — mit Ausweg (herunterladen, neues Projekt).
 */
export function mountSaveBanner(store: Store, parent: HTMLElement = document.body) {
  const el = h('div', { class: 'save-banner', role: 'alert', style: 'display:none' });
  parent.append(el);
  const update = () => {
    const bad = store.readonly || store.saveState === 'error' || store.file?.state === 'permission';
    el.style.display = bad ? 'block' : 'none';
    if (!bad) return;
    el.dataset.state = store.readonly ? 'readonly' : store.saveState === 'error' ? 'error' : 'permission';
    const reason = store.readonlyReason ?? '';
    const text = store.readonly
      ? `${reason}${/[.!?]$/.test(reason) ? '' : '.'} Der gespeicherte Stand bleibt unverändert; Änderungen hier werden nicht gespeichert.`
      : store.saveState === 'error'
        ? `Speichern fehlgeschlagen: ${store.saveError ?? 'unbekannter Fehler'}`
        : `Die Projektdatei „${store.file?.name}“ braucht nach dem Neuladen wieder Schreibzugriff.`;
    const act = (label: string, fn: () => unknown) => h('button', { type: 'button', class: 'btn', onclick: () => void run(label, fn) }, label);
    el.replaceChildren(
      ...[
      h('span', { class: 'save-banner-text' }, text),
      store.brokenId ? act('Gespeicherten Stand sichern', () => downloadRaw(store)) : null,
      store.readonly || store.saveState === 'error' ? act('Herunterladen', () => download(store)) : null,
      store.readonly && store.canManage ? act('Neues Projekt', () => store.newProject()) : null,
      store.saveState === 'error' ? act('Erneut versuchen', () => store.flush()) : null,
      store.file?.state === 'permission' ? act('Zugriff erneuern', () => store.renewFilePermission()) : null,
      ].filter((x): x is HTMLElement => !!x),
    );
  };
  store.onSaveState(update);
  store.on((reason) => reason === 'load' && update());
  update();
  return el;
}
