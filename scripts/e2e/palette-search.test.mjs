// Befehlspalette und Ortssuche: Öffnen, Filtern, Tastatur, Bedingungen, jeder Befehl, Nominatim.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLACES, ROOT, expect, test } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));

const GROUPS = ['Werkzeuge', 'Bearbeiten', 'Querschnitt', 'Ansicht', 'Bauwerk', 'Simulation', 'Varianten', 'Export', 'Projekt', 'Hilfe'];
const PAL = '[data-dialog=palette]';
const INPUT = `${PAL} .pal-input`;

// ---------------------------------------------------------------- Hilfen

const isOpen = (page) => page.evaluate((s) => !document.querySelector(s).hidden, PAL);

async function expectOpen(page, open, message) {
  await expect.poll(async () => (await isOpen(page)) === open, { message: message ?? (open ? 'Palette offen' : 'Palette zu') });
}

/** Palette per Strg+K öffnen (falls zu), optional Suchtext */
async function openPal(page, query) {
  if (!(await isOpen(page))) await page.keyboard.press('Control+k');
  await expectOpen(page, true);
  if (query !== undefined) await page.fill(INPUT, query);
}

/** Listeneinträge in Reihenfolge, mit Gruppe und Zustand */
const listing = (page) =>
  page.evaluate(() => {
    const rows = [...document.querySelectorAll('#pal-list > *')];
    const items = [];
    const groups = [];
    let group = null;
    for (const r of rows) {
      if (r.classList.contains('pal-group')) groups.push((group = r.textContent));
      else if (r.classList.contains('pal-item'))
        items.push({
          id: r.dataset.command,
          label: r.querySelector('.pal-label').textContent,
          group,
          kbd: r.querySelector('kbd')?.textContent ?? null,
          on: r.classList.contains('on'),
          sel: r.getAttribute('aria-selected'),
          dom: r.id,
        });
    }
    const empty = document.querySelector('#pal-list .pal-empty')?.textContent ?? null;
    const input = document.querySelector('[data-dialog=palette] .pal-input');
    return { items, groups, empty, active: input.getAttribute('aria-activedescendant'), focus: document.activeElement === input };
  });

const ids = async (page) => (await listing(page)).items.map((x) => x.id);

/** Befehl über die Palette per Klick ausführen */
async function runCmd(page, id, query = '') {
  await openPal(page, query);
  const loc = page.locator(`#pal-list [data-command="${id}"]`);
  if (!(await loc.count())) throw new Error(`Befehl ${id} nicht in der Liste (${(await ids(page)).join(', ')})`);
  await loc.click();
  await expectOpen(page, false, `Palette nach ${id} zu`);
}

/** jüngste sichtbare Meldung */
const lastToast = (page) =>
  page.evaluate(() => {
    const t = [...document.querySelectorAll('#toasts .toast:not(.out)')].at(-1);
    return t ? { kind: t.dataset.toast, text: t.querySelector('.toast-text').textContent } : null;
  });

async function expectToast(page, text, kind) {
  return expect.poll(
    async () => {
      const all = await page.evaluate(() => [...document.querySelectorAll('#toasts .toast')].map((t) => ({ kind: t.dataset.toast, text: t.querySelector('.toast-text').textContent })));
      return all.find((t) => t.text === text && (!kind || t.kind === kind)) ?? false;
    },
    { message: `Meldung „${text}“${kind ? ` (${kind})` : ''}` },
  );
}

const S = (page, fn, arg) => page.evaluate(fn, arg);
const mode = (page) => S(page, () => window.__streetlab.editor.mode);
const selected = (page) => S(page, () => window.__streetlab.editor.selectedId);
const roadCount = (page) => S(page, () => window.__streetlab.store.project.roads.length);

/** eine Straße zeichnen und auswählen */
async function roadSelected(app) {
  await app.draw([[-60, 0], [60, 0]]);
  const id = await S(app.page, () => window.__streetlab.store.project.roads[0].id);
  await S(app.page, (id) => window.__streetlab.editor.select(id), id);
  await app.settled();
  return id;
}

/** Ortssuche mit eigener, zurückgehaltener Antwort */
async function gatedNominatim(app, { status = 200, body = PLACES } = {}) {
  let release;
  const gate = new Promise((r) => (release = r));
  await app.page.route(/nominatim\.openstreetmap\.org/, async (route) => {
    app.net.searches.push(new URL(route.request().url()).searchParams.get('q'));
    await gate;
    await route
      .fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) })
      .catch(() => {});
  });
  return () => release();
}

/**
 * Downloads in der Seite abfangen (Dateiname, Inhalt). Echte Downloads öffnen hier eine
 * Geisterseite, deren Schließen den Testlauf mit TargetClosedError beendet.
 */
const hookDownloads = (page) =>
  S(page, () => {
    window.__dl = [];
    if (window.__dlHooked) return;
    window.__dlHooked = true;
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download) return orig.call(this);
      const name = this.download;
      fetch(this.href)
        .then((r) => r.text())
        .then((text) => window.__dl.push({ name, text }));
    };
  });
const nextDownload = (page) =>
  expect.poll(
    async () => {
      const l = await S(page, () => window.__dl);
      return l.length ? l : false;
    },
    { message: 'Download' },
  );

/** Fold in der Seitenleiste offen und im sichtbaren Bereich */
async function expectFoldShown(page, id) {
  return expect.poll(
    () =>
      S(
        page,
        (id) => {
          const panel = document.getElementById('panel');
          const d = panel.querySelector(`details[data-fold=${id}]`);
          if (!d?.open || document.documentElement.classList.contains('panel-hidden')) return false;
          const p = panel.getBoundingClientRect();
          const r = d.getBoundingClientRect();
          const atTop = Math.abs(r.top - p.top) <= 2;
          const atEnd = panel.scrollTop >= panel.scrollHeight - panel.clientHeight - 1;
          // ganz oben, sonst am Ende der Scrollstrecke sichtbar
          return (atTop || (atEnd && r.top >= p.top - 1 && r.top < p.bottom - 30)) && { top: r.top - p.top, scroll: panel.scrollTop };
        },
        id,
      ),
    { message: `Fold ${id} offen und sichtbar` },
  );
}

/** Seitenleiste ganz nach unten scrollen */
const scrollPanelEnd = (page) =>
  S(page, () => {
    const p = document.getElementById('panel');
    p.scrollTop = p.scrollHeight;
    return p.scrollTop;
  });

// ---------------------------------------------------------------- Öffnen und Schließen

test('Palette: Strg+K öffnet und schließt, auch aus dem Namensfeld, nie Kurve', async ({ page, app }) => {
  expect(await isOpen(page), 'anfangs zu').toBe(false);
  await page.keyboard.press('Control+k');
  await expectOpen(page, true);
  const l = await listing(page);
  expect(l.focus, 'Fokus im Eingabefeld').toBe(true);
  expect(await mode(page), 'Strg+K schaltet kein Kurvenwerkzeug').toBe('select');
  await page.keyboard.press('Control+k');
  await expectOpen(page, false);
  expect(await mode(page), 'nach zweitem Strg+K').toBe('select');

  // Fokus im Projekt-Namensfeld
  const name = page.locator('#panel .title-input').first();
  await name.focus();
  await page.keyboard.press('Control+k');
  await expectOpen(page, true, 'Strg+K aus dem Namensfeld');
  expect((await listing(page)).focus, 'Fokus wandert ins Suchfeld').toBe(true);
  expect(await mode(page)).toBe('select');
  await page.keyboard.press('Control+k');
  await expectOpen(page, false);
  expect(await S(page, () => document.activeElement?.classList.contains('title-input')), 'Fokus zurück im Namensfeld').toBe(true);
  expect(await name.inputValue(), 'Namensfeld unverändert').toBe('E2E');
  expect(await mode(page)).toBe('select');
  expect((await app.project()).name).toBe('E2E');
});

test('Palette: ? öffnet (nicht aus Eingabefeld), Statusleisten- und Topbar-Knopf öffnen', async ({ page }) => {
  await page.keyboard.press('?');
  await expectOpen(page, true, '? öffnet');
  expect((await listing(page)).focus, 'Fokus im Suchfeld').toBe(true);
  await page.keyboard.press('Escape');
  await expectOpen(page, false);

  // im Eingabefeld ist ? ein Zeichen
  const name = page.locator('#panel .title-input').first();
  await name.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('?');
  expect(await isOpen(page), '? im Namensfeld öffnet nicht').toBe(false);
  expect(await name.inputValue(), '? landet im Namensfeld').toBe('E2E?');
  await name.fill('E2E');

  await page.click('#statusbar [data-action=palette]');
  await expectOpen(page, true, 'Statusleisten-Knopf öffnet');
  expect((await listing(page)).focus).toBe(true);
  await page.keyboard.press('Escape');
  await expectOpen(page, false);

  await page.click('#toolbar [data-action=open-palette]');
  await expectOpen(page, true, 'Topbar-Suchknopf öffnet');
  expect((await listing(page)).focus).toBe(true);
  await page.keyboard.press('Escape');
  await expectOpen(page, false);
});

test('Palette: ? tippt kein Fragezeichen in das Suchfeld', async ({ page }) => {
  await page.keyboard.press('?');
  await expectOpen(page, true);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  expect(await page.inputValue(INPUT), 'Suchfeld nach ?').toBe('');
  const l = await listing(page);
  expect(l.empty, 'kein „Nichts gefunden.“').toBe(null);
  expect(l.items.length, 'volle Befehlsliste').toBeGreaterThan(40);
});

test('Palette: Esc schließt, Fokus zurück, Auswahl bleibt', async ({ page, app }) => {
  const id = await roadSelected(app);
  // Fokus im Namensfeld der Straße
  const name = page.locator('#panel .title-input').first();
  await name.focus();
  await page.keyboard.press('Control+k');
  await expectOpen(page, true);
  await page.keyboard.press('Escape');
  await expectOpen(page, false);
  expect(await S(page, () => document.activeElement?.classList.contains('title-input')), 'Fokus zurück im Namensfeld').toBe(true);
  expect(await selected(page), 'Auswahl bleibt (Esc nicht beim Karten-Handler)').toBe(id);

  // ohne Fokus-Element: Esc schließt, Auswahl bleibt
  await S(page, () => document.activeElement?.blur());
  await page.keyboard.press('Control+k');
  await expectOpen(page, true);
  await page.keyboard.press('Escape');
  await expectOpen(page, false);
  expect(await selected(page), 'Auswahl bleibt').toBe(id);
  expect(await mode(page)).toBe('select');

  // Gegenprobe: Esc ohne Palette hebt die Auswahl auf
  await app.key('Escape');
  expect(await selected(page), 'Esc ohne Palette').toBe(null);
});

test('Palette: mousedown auf den Hintergrund schließt, Klick in die Palette nicht', async ({ page }) => {
  await openPal(page);
  await page.click(`${PAL} .pal-foot`);
  expect(await isOpen(page), 'Klick in die Fußzeile').toBe(true);
  await page.click(`${PAL} .pal-group >> nth=0`);
  expect(await isOpen(page), 'Klick auf Gruppenüberschrift').toBe(true);
  await page.click(`${PAL} .pal-head kbd`);
  expect(await isOpen(page), 'Klick in den Kopf').toBe(true);

  // nur mousedown, ohne mouseup
  await page.mouse.move(40, 500);
  await page.mouse.down();
  await expectOpen(page, false, 'mousedown auf Hintergrund schließt');
  await page.mouse.up();
  expect(await mode(page)).toBe('select');
  expect(await roadCount(page), 'Klick erreicht die Karte nicht').toBe(0);
});

test('Palette: Klick auf die Palette (Fußzeile) lässt Fokus im Suchfeld, Tasten nicht an die Karte', async ({ page }) => {
  await openPal(page);
  await page.click(`${PAL} .pal-foot`);
  expect(await isOpen(page)).toBe(true);
  await page.keyboard.press('d');
  expect(await mode(page), 'd nach Klick in die Palette').toBe('select');
  expect((await listing(page)).focus, 'Fokus im Suchfeld').toBe(true);
});

// ---------------------------------------------------------------- Liste und Filter

test('Palette: leere Eingabe listet alle verfügbaren Befehle nach Gruppen mit Tasten', async ({ page, app }) => {
  await openPal(page);
  const l = await listing(page);
  const got = l.items.map((x) => x.id);
  const day = await S(page, () => window.__streetlab.daylight.mode);
  const fileSupported = await S(page, () => window.__streetlab.store.fileSupported);
  const expected = [
    ...['select', 'draw', 'curve', 'roundabout', 'section', 'import', 'measure'].map((m) => `tool-${m}`),
    'undo', 'redo', 'snapping', 'presets',
    ...Array.from({ length: 25 }, (_, i) => `preset-${i}`),
    'fit', 'panel', 'theme', 'look', 'tunnels',
    'draw-level-ground', 'draw-level-bridge', 'draw-level-tunnel',
    'sim-toggle', ...[1, 2, 5, 10, 30, 60].map((v) => `sim-speed-${v}`),
    'run-measure-frueh', 'run-measure-abend', 'run-measure-frueh1', 'variants',
    'export-svg', 'export', 'file', 'project-new', 'project-download', 'project-upload',
    ...(fileSupported ? ['project-link'] : []),
    'intro', 'keys',
    ...['auto', 'day', 'dusk', 'night'].filter((m) => m !== day).map((m) => `daylight-${m}`),
    'labels', 'buildings', 'record',
  ];
  expect([...got].sort(), 'genau die verfügbaren Befehle').toEqual([...expected].sort());
  for (const no of ['tool-split', 'delete-road', 'deselect', 'sim-stop', 'record-stop', 'filter-toggle', 'cmp-map', `daylight-${day}`]) expect(got, 'nicht verfügbar').not.toContain(no);

  // Gruppen in fester Reihenfolge (erstes Auftreten)
  const firsts = [...new Set(l.groups)];
  expect(firsts, 'Gruppen').toEqual(GROUPS);
  const groupOf = Object.fromEntries(l.items.map((x) => [x.id, x.group]));
  expect(groupOf['tool-draw']).toBe('Werkzeuge');
  expect(groupOf['undo']).toBe('Bearbeiten');
  expect(groupOf['preset-3']).toBe('Querschnitt');
  expect(groupOf['fit']).toBe('Ansicht');
  expect(groupOf['draw-level-bridge']).toBe('Bauwerk');
  expect(groupOf['sim-speed-5']).toBe('Simulation');
  expect(groupOf['export-svg']).toBe('Export');
  expect(groupOf['project-new']).toBe('Projekt');
  expect(groupOf['keys']).toBe('Hilfe');

  // Tastenkürzel-Anzeigen
  const kbd = Object.fromEntries(l.items.map((x) => [x.id, x.kbd]));
  expect(kbd, 'kbd-Anzeigen').toEqual({
    ...kbd,
    'tool-select': 'V', 'tool-draw': 'D', 'tool-curve': 'K', 'tool-roundabout': 'R', 'tool-section': 'A', 'tool-import': 'B', 'tool-measure': 'M',
    undo: 'Strg+Z', redo: 'Strg+Y', snapping: 'G', panel: 'P', 'sim-toggle': 'Leertaste',
    fit: null, theme: null, 'export-svg': null, intro: null,
  });
  expect(l.items[0].on && l.items[0].sel === 'true', 'erster Eintrag aktiv').toBe(true);
  expect(l.active).toBe(l.items[0].dom);
  app.record('befehle', got);
});

test('Palette: jede Gruppenüberschrift erscheint in der leeren Liste nur einmal', async ({ page }) => {
  await openPal(page);
  const { groups } = await listing(page);
  const dup = groups.filter((g, i) => groups.indexOf(g) !== i);
  expect(dup, `doppelte Überschriften in ${JSON.stringify(groups)}`).toEqual([]);
});

test('Palette: Filter mit Rangfolge, Umlauten, mehreren Wörtern und Stichwörtern', async ({ page, app }) => {
  await openPal(page, 'kurve');
  let l = await listing(page);
  expect(l.items[0]?.id, '„kurve“ oben').toBe('tool-curve');
  expect(l.items[0].on, 'oberster Treffer aktiv').toBe(true);

  await page.fill(INPUT, 'brucke');
  let got = await ids(page);
  expect(got[0], '„brucke“ → Brücke oben').toBe('draw-level-bridge');
  for (const id of ['draw-level-ground', 'draw-level-bridge', 'draw-level-tunnel']) expect(got, `„brucke“ findet ${id}`).toContain(id);
  await page.fill(INPUT, 'BRÜCKE');
  expect(await ids(page), 'Groß/Umlaut egal').toEqual(got);

  await page.fill(INPUT, 'neue tunnel');
  got = (await ids(page)).filter((x) => x !== 'place-search');
  expect([...got].sort(), '„neue tunnel“ verlangt beide Wörter').toEqual(['draw-level-bridge', 'draw-level-ground', 'draw-level-tunnel']);
  await page.fill(INPUT, 'tunnel');
  got = await ids(page);
  expect(got, '„tunnel“ allein findet auch den Anzeige-Schalter').toContain('tunnels');

  await page.fill(INPUT, 'einrasten');
  got = (await ids(page)).filter((x) => x !== 'place-search');
  expect(got, 'Stichwort „einrasten“').toEqual(['snapping']);

  // Label beginnt mit dem Wort vor Label enthält es
  await page.fill(INPUT, 'export');
  got = await ids(page);
  expect(got.indexOf('export'), 'Export … vor …exportieren').toBeLessThan(got.indexOf('export-svg'));
  expect(got.indexOf('export-svg'), '…exportieren vor nur Gruppe Export').toBeLessThan(got.indexOf('record'));
  await page.fill(INPUT, 'projekt');
  got = await ids(page);
  const starts = ['file', 'project-download', 'project-upload'].map((x) => got.indexOf(x));
  const contains = ['project-new', 'project-link'].map((x) => got.indexOf(x)).filter((i) => i >= 0);
  expect(starts.every((i) => i >= 0) && contains.length > 0, `Treffer für „projekt“: ${got.join(',')}`).toBe(true);
  expect(Math.max(...starts), `beginnt vor enthält: ${got.join(',')}`).toBeLessThan(Math.min(...contains));
  app.record('projekt', got);
});

test('Palette: Pfeiltasten zyklisch, Maus setzt aktiven Eintrag, Enter und Klick führen aus', async ({ page }) => {
  await openPal(page, 'simulation');
  let l = await listing(page);
  const n = l.items.length;
  expect(n, 'Treffer für „simulation“').toBeGreaterThanOrEqual(5);
  const state = async () => {
    const x = await listing(page);
    const on = x.items.map((it, i) => (it.on ? i : -1)).filter((i) => i >= 0);
    const sel = x.items.map((it, i) => (it.sel === 'true' ? i : -1)).filter((i) => i >= 0);
    expect(on, '.on genau einmal').toHaveLength(1);
    expect(sel, 'aria-selected folgt').toEqual(on);
    expect(x.active, 'aria-activedescendant folgt').toBe(`pal-opt-${on[0]}`);
    expect(x.focus, 'Fokus im Suchfeld').toBe(true);
    return on[0];
  };
  expect(await state()).toBe(0);
  await page.keyboard.press('ArrowDown');
  expect(await state()).toBe(1);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  expect(await state(), 'hoch von 0 → letzter').toBe(n - 1);
  await page.keyboard.press('ArrowDown');
  expect(await state(), 'runter vom letzten → 0').toBe(0);
  for (let i = 0; i < n + 2; i++) await page.keyboard.press('ArrowDown');
  expect(await state(), 'n+2 mal runter').toBe(2 % n);

  // Maus über Eintrag 3
  const box = await page.locator('#pal-list .pal-item >> nth=3').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
  expect(await state(), 'Mausbewegung').toBe(3);

  // Enter führt den aktiven aus
  await page.fill(INPUT, 'fang');
  l = await listing(page);
  expect(l.items[0].id).toBe('snapping');
  const snap0 = await S(page, () => window.__streetlab.editor.snapping);
  await page.keyboard.press('Enter');
  await expectOpen(page, false, 'Enter schließt');
  expect(await S(page, () => window.__streetlab.editor.snapping), 'Enter hat Fang umgeschaltet').toBe(!snap0);

  // Klick führt aus
  await openPal(page, 'fang');
  await page.click('#pal-list [data-command=snapping]');
  await expectOpen(page, false, 'Klick schließt');
  expect(await S(page, () => window.__streetlab.editor.snapping), 'Klick hat Fang zurückgeschaltet').toBe(snap0);
});

// ---------------------------------------------------------------- Bedingungen

test('Palette: when-Bedingungen für Auswahl, Simulation, Datei, Tageszeit, Aufnahme', async ({ page, app }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await S(page, () => window.__streetlab.editor.select(null));
  await openPal(page);
  let got = await ids(page);
  for (const id of ['tool-split', 'delete-road', 'deselect']) expect(got, `${id} ohne Auswahl`).not.toContain(id);
  await page.keyboard.press('Escape');

  const id = await S(page, () => window.__streetlab.store.project.roads[0].id);
  await S(page, (id) => window.__streetlab.editor.select(id), id);
  await openPal(page);
  got = await ids(page);
  for (const id of ['tool-split', 'delete-road', 'deselect']) expect(got, `${id} mit Auswahl`).toContain(id);
  await page.keyboard.press('Escape');

  // Knoten gewählt: Aufheben ja, Straßenbefehle nein
  const node = await S(page, () => Object.keys(window.__streetlab.store.project.net.nodes)[0]);
  await S(page, (k) => window.__streetlab.editor.selectNode(k), node);
  await openPal(page);
  got = await ids(page);
  expect(got, 'deselect mit Knoten').toContain('deselect');
  expect(got, 'delete-road mit Knoten').not.toContain('delete-road');
  expect(got, 'tool-split mit Knoten').not.toContain('tool-split');
  await page.keyboard.press('Escape');
  await S(page, () => window.__streetlab.editor.select(null));

  // Simulation
  await openPal(page);
  expect(await ids(page), 'sim-stop ohne Simulation').not.toContain('sim-stop');
  await page.keyboard.press('Escape');
  await S(page, () => window.__streetlab.sim.start());
  await openPal(page);
  expect(await ids(page), 'sim-stop läuft').toContain('sim-stop');
  await page.keyboard.press('Escape');
  await S(page, () => window.__streetlab.sim.pause());
  await openPal(page);
  expect(await ids(page), 'sim-stop pausiert').toContain('sim-stop');
  await page.keyboard.press('Escape');
  await S(page, () => window.__streetlab.sim.stop());
  await openPal(page);
  expect(await ids(page), 'sim-stop beendet').not.toContain('sim-stop');
  await page.keyboard.press('Escape');

  // Projektdatei verknüpfen
  await S(page, () => void (window.showSaveFilePicker ??= async () => { throw new DOMException('x', 'AbortError'); }));
  const linkShown = async () => {
    await openPal(page);
    const r = (await ids(page)).includes('project-link');
    await page.keyboard.press('Escape');
    await expectOpen(page, false);
    return r;
  };
  expect(await linkShown(), 'project-link mit Dateizugriff').toBe(true);
  await S(page, () => void (window.__streetlab.store.file = { name: 'x.streetlab.json', state: 'ok' }));
  expect(await linkShown(), 'project-link mit verknüpfter Datei').toBe(false);
  await S(page, () => {
    window.__streetlab.store.file = null;
    window.__streetlab.store.readonlyReason = 'Test';
  });
  expect(await linkShown(), 'project-link schreibgeschützt').toBe(false);
  await S(page, () => {
    window.__streetlab.store.readonlyReason = null;
    delete window.showSaveFilePicker;
    delete Window.prototype.showSaveFilePicker;
    window.showSaveFilePicker = undefined;
  });
  expect(await S(page, () => window.__streetlab.store.fileSupported), 'fileSupported aus').toBe(false);
  expect(await linkShown(), 'project-link ohne fileSupported').toBe(false);

  // Tageszeit: aktueller Modus fehlt, nach Wechsel der neue
  const day = await S(page, () => window.__streetlab.daylight.mode);
  await openPal(page);
  got = await ids(page);
  expect(got).not.toContain(`daylight-${day}`);
  const other = ['auto', 'day', 'dusk', 'night'].filter((m) => m !== day);
  for (const m of other) expect(got).toContain(`daylight-${m}`);
  const next = day === 'night' ? 'day' : 'night';
  await page.click(`#pal-list [data-command=daylight-${next}]`);
  await expectOpen(page, false);
  expect(await S(page, () => window.__streetlab.daylight.mode), 'Tageszeit gewechselt').toBe(next);
  expect(await page.getAttribute('#panel [data-action=daylight] button.on', 'data-value'), 'Panel-Segment folgt').toBe(next);
  await openPal(page);
  got = await ids(page);
  expect(got, 'neuer Modus fehlt').not.toContain(`daylight-${next}`);
  expect(got, 'alter Modus wieder da').toContain(`daylight-${day}`);
  await page.keyboard.press('Escape');

  // Aufnahme
  await openPal(page);
  got = await ids(page);
  expect(got).toContain('record');
  expect(got).not.toContain('record-stop');
  await page.keyboard.press('Escape');
  await S(page, () => void Object.defineProperty(window.__streetlab.recorder, 'recording', { get: () => true, configurable: true }));
  await openPal(page);
  got = await ids(page);
  expect(got, 'während Aufnahme').toContain('record-stop');
  expect(got, 'während Aufnahme').not.toContain('record');
  await page.keyboard.press('Escape');
  await S(page, () => delete window.__streetlab.recorder.recording);
  await S(page, () => window.__streetlab.daylight.setMode('auto'));
});

// ---------------------------------------------------------------- Befehle einzeln

test('Befehl tool-*: jedes Werkzeug setzt den Modus', async ({ page, app }) => {
  await roadSelected(app);
  for (const m of ['draw', 'curve', 'roundabout', 'section', 'split', 'import', 'measure', 'select']) {
    if (m === 'split') {
      // Teilen braucht eine Auswahl
      await S(page, () => window.__streetlab.editor.setMode('select'));
      await S(page, () => window.__streetlab.editor.select(window.__streetlab.store.project.roads[0].id));
    }
    await runCmd(page, `tool-${m}`);
    await expect.poll(async () => (await mode(page)) === m, { message: `Modus ${m}` });
    expect(await page.getAttribute(`[data-tool=${m}]`, 'aria-pressed'), `Dock ${m}`).toBe('true');
    if (m !== 'select') expect(await page.getAttribute('.mode-hint', 'data-mode'), `Hinweis ${m}`).toBe(m);
  }
  await app.expectHealthy();
});

test('Befehle undo und redo', async ({ page, app }) => {
  await app.draw([[-60, 0], [60, 0]]);
  expect(await roadCount(page)).toBe(1);
  await runCmd(page, 'undo', 'rückgängig');
  await app.settled();
  expect(await roadCount(page), 'undo').toBe(0);
  await runCmd(page, 'redo', 'wiederholen');
  await app.settled();
  expect(await roadCount(page), 'redo').toBe(1);
  await app.expectHealthy();
});

test('Befehl snapping schaltet Fang samt Dock und Speicher', async ({ page }) => {
  const s0 = await S(page, () => window.__streetlab.editor.snapping);
  await runCmd(page, 'snapping');
  expect(await S(page, () => window.__streetlab.editor.snapping)).toBe(!s0);
  expect(await page.getAttribute('[data-action=snapping]', 'aria-pressed')).toBe(String(!s0));
  expect(await S(page, () => localStorage.getItem('streetlab.snapping'))).toBe(!s0 ? '1' : '0');
  await runCmd(page, 'snapping');
  expect(await S(page, () => window.__streetlab.editor.snapping)).toBe(s0);
  expect(await page.getAttribute('[data-action=snapping]', 'aria-pressed')).toBe(String(s0));
});

test('Befehle delete-road und deselect', async ({ page, app }) => {
  await roadSelected(app);
  await runCmd(page, 'deselect');
  expect(await selected(page), 'deselect').toBe(null);
  expect(await roadCount(page)).toBe(1);
  const id = await S(page, () => window.__streetlab.store.project.roads[0].id);
  await S(page, (id) => window.__streetlab.editor.select(id), id);
  const n = await roadCount(page);
  await runCmd(page, 'delete-road', 'löschen');
  await app.settled();
  expect(await roadCount(page), 'delete-road').toBe(n - 1);
  expect(await selected(page), 'Auswahl weg').toBe(null);
  await app.expectHealthy();
});

test('Befehl presets öffnet die Vorlagen-Galerie', async ({ page }) => {
  await runCmd(page, 'presets', 'vorlagen-bib');
  await expect.poll(() => page.locator('[data-dialog=presets]').isVisible(), { message: 'Galerie sichtbar' });
  expect(await page.locator('[data-dialog=presets] .picker-grid > *').count(), 'Vorlagen in der Galerie').toBeGreaterThan(5);
});

test('Befehle preset-0…24 setzen die Vorlage mit Meldung', async ({ page, app }) => {
  await app.tool('draw');
  await openPal(page);
  const presets = (await listing(page)).items.filter((x) => x.id.startsWith('preset-'));
  await page.keyboard.press('Escape');
  expect(presets.map((x) => x.id), 'preset-0…24').toEqual(Array.from({ length: 25 }, (_, i) => `preset-${i}`));
  const profiles = [];
  for (const p of presets) {
    const name = p.label.replace(/^Vorlage: /, '');
    await runCmd(page, p.id);
    await expect.poll(async () => (await lastToast(page))?.text === `Neue Straßen bekommen: ${name}` || (await lastToast(page)), { message: `Meldung ${p.id}` });
    const t = await lastToast(page);
    expect(t, `Meldung ${p.id}`).toEqual({ kind: 'success', text: `Neue Straßen bekommen: ${name}` });
    expect(await page.textContent('.mode-hint .preset-button-name'), `Hinweis zeigt ${name}`).toBe(name);
    profiles.push(await S(page, () => JSON.stringify(window.__streetlab.editor.drawProfile.map((s) => [s.type, s.width]))));
  }
  expect(new Set(profiles).size, 'verschiedene Querschnitte').toBeGreaterThan(10);
  expect(await mode(page), 'Modus bleibt Zeichnen').toBe('draw');
  // Wirkung: neue Straße bekommt die letzte Vorlage
  await app.draw([[-50, 0], [50, 0]]);
  const strips = await S(page, () => JSON.stringify(window.__streetlab.store.project.roads[0].profile.map((s) => [s.type, s.width])));
  expect(strips, 'Straße mit gewählter Vorlage').toBe(profiles.at(-1));
  app.record('profile', profiles);
  await app.expectHealthy();
});

test('Befehl fit ohne Straßen meldet „Noch keine Straßen im Projekt.“', async ({ page }) => {
  const before = await S(page, () => [window.__streetlab.map.getCenter().toArray(), window.__streetlab.map.getZoom()]);
  await runCmd(page, 'fit', 'ganzes netz');
  await expectToast(page, 'Noch keine Straßen im Projekt.', 'info');
  expect(await S(page, () => [window.__streetlab.map.getCenter().toArray(), window.__streetlab.map.getZoom()]), 'Ansicht unverändert').toEqual(before);
});

test('Befehl fit zeigt alle Straßenpunkte', { project: fixture('mein-stadtteil.json') }, async ({ page, app }) => {
  await app.jump(3000, -2000, 19);
  const inside = () =>
    S(page, () => {
      const S = window.__streetlab;
      const b = S.map.getBounds();
      const pts = S.store.project.roads.flatMap((r) => r.points);
      return { n: pts.length, out: pts.filter((p) => !b.contains(p)).length };
    });
  expect((await inside()).out, 'vorher außerhalb').toBeGreaterThan(0);
  await runCmd(page, 'fit');
  await expect.poll(async () => (await inside()).out === 0, { message: 'alle Punkte im Ausschnitt', timeout: 8000 });
  await app.settled();
  const r = await inside();
  expect(r.n).toBeGreaterThan(10);
  expect(await S(page, () => window.__streetlab.map.getZoom()), 'Zoom höchstens 19').toBeLessThanOrEqual(19);
});

test('Befehl panel blendet die Seitenleiste ein und aus', async ({ page }) => {
  const hidden = () => S(page, () => document.documentElement.classList.contains('panel-hidden'));
  expect(await hidden()).toBe(false);
  await runCmd(page, 'panel');
  expect(await hidden(), 'aus').toBe(true);
  expect(await page.getAttribute('#panel', 'aria-hidden')).toBe('true');
  expect(await S(page, () => localStorage.getItem('streetlab.panel'))).toBe('0');
  await runCmd(page, 'panel');
  expect(await hidden(), 'ein').toBe(false);
  expect(await page.getAttribute('#panel', 'aria-hidden')).toBe('false');
});

test('Befehl theme wechselt helles/dunkles Design', async ({ page }) => {
  const theme = () => S(page, () => document.documentElement.dataset.theme ?? 'dark');
  const t0 = await theme();
  await runCmd(page, 'theme', 'design');
  const t1 = await theme();
  expect(t1, 'Design gewechselt').toBe(t0 === 'light' ? 'dark' : 'light');
  expect(await page.getAttribute('#statusbar [data-action=theme]', 'title'), 'Statusleiste folgt').toBe(t1 === 'dark' ? 'Helles Design' : 'Dunkles Design');
  expect(await S(page, () => localStorage.getItem('streetlab.theme'))).toBe(t1);
  await runCmd(page, 'theme', 'design');
  expect(await theme()).toBe(t0);
});

test('Befehl look öffnet Darstellung und scrollt hin', { storage: { 'streetlab.fold.look': '0' } }, async ({ page, app }) => {
  await roadSelected(app);
  expect(await S(page, () => document.querySelector('#panel details[data-fold=look]')), 'Straßenansicht ohne Darstellung').toBe(null);
  await runCmd(page, 'look', 'luftbild');
  await expectFoldShown(page, 'look');
  expect(await selected(page), 'Auswahl aufgehoben').toBe(null);

  // nochmals aus gescrolltem Zustand
  await S(page, () => (document.querySelector('#panel details[data-fold=look]').open = false));
  const end = await scrollPanelEnd(page);
  expect(end, 'Seitenleiste gescrollt').toBeGreaterThan(0);
  await runCmd(page, 'look', 'luftbild');
  const r = await expectFoldShown(page, 'look');
  expect(r.scroll, 'nach oben gescrollt').toBeLessThan(end);
});

test('Befehl tunnels schaltet Tunnel samt Panel-Schalter', async ({ page }) => {
  const st = () =>
    S(page, () => ({
      box: document.querySelector('#panel [data-action=tunnels] input').checked,
      pref: localStorage.getItem('streetlab.tunnels'),
    }));
  expect((await st()).box, 'anfangs an').toBe(true);
  await runCmd(page, 'tunnels', 'tunnel zeigen');
  expect(await st(), 'aus').toEqual({ box: false, pref: '0' });
  await runCmd(page, 'tunnels', 'tunnel zeigen');
  expect(await st(), 'an').toEqual({ box: true, pref: '1' });
});

test('Befehle draw-level-ground/bridge/tunnel setzen die Ebene im Hinweis', async ({ page, app }) => {
  await app.tool('draw');
  const lvl = () => S(page, () => ({ sel: document.querySelector('.mode-hint select[data-action=draw-level]')?.value, kind: window.__streetlab.editor.drawStructure?.kind ?? null }));
  expect(await lvl()).toEqual({ sel: 'ground', kind: null });
  await runCmd(page, 'draw-level-bridge', 'brücke');
  expect(await lvl(), 'Brücke').toEqual({ sel: 'bridge', kind: 'bridge' });
  await runCmd(page, 'draw-level-tunnel', 'neue tunnel');
  expect(await lvl(), 'Tunnel').toEqual({ sel: 'tunnel', kind: 'tunnel' });
  // Wirkung: neue Straße als Tunnel
  await app.draw([[-50, 0], [50, 0]]);
  const kinds = await S(page, () => (window.__streetlab.store.project.roads[0].structures ?? []).map((s) => s.kind));
  expect(kinds, 'gezeichnete Straße ist Tunnel').toEqual(['tunnel']);
  await app.tool('draw');
  await runCmd(page, 'draw-level-ground', 'ebenerdig');
  expect(await lvl(), 'Gelände').toEqual({ sel: 'ground', kind: null });
  expect(await mode(page)).toBe('draw');
  await app.expectHealthy();
});

test('Befehle sim-toggle und sim-stop', async ({ page, app }) => {
  await app.draw([[-80, 0], [80, 0]]);
  const st = () => S(page, () => ({ running: window.__streetlab.sim.running, active: !!window.__streetlab.sim.sim, dock: document.querySelector('[data-action=sim-play]').getAttribute('aria-pressed') }));
  await runCmd(page, 'sim-toggle');
  expect(await st(), 'gestartet').toEqual({ running: true, active: true, dock: 'true' });
  await expect.poll(() => page.locator('#statusbar [data-status=clock]').isVisible(), { message: 'Uhr sichtbar' });
  await runCmd(page, 'sim-toggle');
  expect(await st(), 'angehalten').toEqual({ running: false, active: true, dock: 'false' });
  await runCmd(page, 'sim-stop');
  expect(await st(), 'beendet').toEqual({ running: false, active: false, dock: 'false' });
  expect(await page.locator('#statusbar [data-status=clock]').isHidden(), 'Uhr aus').toBe(true);
});

test('Befehle sim-speed-1/2/5/10/30/60 setzen den Zeitraffer wie die Segmente der Seitenleiste', async ({ page, app }) => {
  await app.draw([[-80, 0], [80, 0]]);
  // Simulationsbereich nur ohne Auswahl sichtbar
  await S(page, () => window.__streetlab.editor.select(null));
  const seg = () => S(page, () => [...document.querySelectorAll('#panel [data-action=sim-speed] button.on')].map((b) => b.dataset.value));
  for (const v of [10, 30, 1, 60, 5]) {
    await runCmd(page, `sim-speed-${v}`, `zeitraffer ${v}×`);
    expect(await S(page, () => window.__streetlab.sim.speed), `Tempo ${v}`).toBe(v);
    expect(await seg(), `Segment ${v}`).toEqual([String(v)]);
  }
  // laufend: Palette 2× → Segment und Statusleiste folgen
  await S(page, () => window.__streetlab.sim.start());
  await runCmd(page, 'sim-speed-2', 'zeitraffer 2');
  expect(await S(page, () => window.__streetlab.sim.speed)).toBe(2);
  expect(await seg(), 'Segment 2×').toEqual(['2']);
  await expect.poll(async () => /2×/.test((await page.textContent('#statusbar [data-status=clock]')) ?? ''), { message: 'Statusleiste 2×' });
  // Panel bleibt bedienbar: Segment 10× wählen
  await page.click('#panel [data-action=sim-speed] button[data-value="10"]');
  expect(await S(page, () => window.__streetlab.sim.speed), 'Segment 10× nach 2×').toBe(10);
  expect(await seg()).toEqual(['10']);
  await expect.poll(async () => /10×/.test((await page.textContent('#statusbar [data-status=clock]')) ?? ''), { message: 'Statusleiste 10×' });
  await S(page, () => window.__streetlab.sim.stop());
  await app.expectHealthy();
});

test('Befehl export-svg lädt SVG herunter, ohne Straßen Warnung', async ({ page, app }) => {
  await runCmd(page, 'export-svg', 'svg');
  await expectToast(page, 'Noch keine Straßen vorhanden.', 'warn');
  await app.draw([[-60, 0], [60, 0]]);
  await hookDownloads(page);
  await runCmd(page, 'export-svg', 'svg');
  const [d] = await nextDownload(page);
  expect(d.name).toBe('E2E.svg');
  const text = d.text;
  expect(text, 'SVG-Inhalt').toMatch(/<svg[\s>]/);
  expect(text, 'Pfade der Straße').toMatch(/<path /);
  expect(text.length, 'mit Inhalt').toBeGreaterThan(500);
});

test('Befehle export, file und keys öffnen ihre Folds', { storage: { 'streetlab.panel': '0' } }, async ({ page, app }) => {
  await roadSelected(app);
  expect(await S(page, () => document.documentElement.classList.contains('panel-hidden')), 'Seitenleiste anfangs zu').toBe(true);
  for (const [cmd, fold] of [['export', 'export'], ['file', 'file'], ['keys', 'keys']]) {
    await S(page, () => {
      for (const d of document.querySelectorAll('#panel details[data-fold]')) d.open = false;
    });
    await scrollPanelEnd(page);
    await runCmd(page, cmd);
    await expectFoldShown(page, fold);
    expect(await selected(page), `${cmd}: Auswahl aufgehoben`).toBe(null);
  }
  expect(await S(page, () => document.querySelectorAll('#panel details[data-fold=keys] dt').length), 'Tastenkürzel-Liste').toBeGreaterThan(10);
});

test('Befehl project-new legt ein leeres Projekt an', async ({ page, app }) => {
  await app.draw([[-60, 0], [60, 0]]);
  const id0 = await S(page, () => window.__streetlab.store.projectId);
  await runCmd(page, 'project-new', 'neues projekt');
  await expect.poll(async () => (await S(page, () => window.__streetlab.store.projectId)) !== id0, { message: 'Projekt gewechselt' });
  await app.settled();
  expect(await S(page, () => ({ name: window.__streetlab.store.project.name, roads: window.__streetlab.store.project.roads.length, n: window.__streetlab.store.projects().length }))).toEqual({ name: 'Neues Projekt', roads: 0, n: 2 });
  expect(await page.textContent('#toolbar .tb-project')).toBe('Neues Projekt');
});

test('Befehl project-download lädt den Projektstand herunter', async ({ page, app }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await hookDownloads(page);
  await runCmd(page, 'project-download', 'herunterladen');
  const [d] = await nextDownload(page);
  expect(d.name).toBe('E2E.streetlab.json');
  const doc = JSON.parse(d.text);
  expect(doc, 'Inhalt = Projektstand').toEqual(await app.project());
});

test('Befehl project-upload öffnet Dateiauswahl und übernimmt die Datei', async ({ page }) => {
  const fc = page.waitForEvent('filechooser');
  await runCmd(page, 'project-upload', 'hochladen');
  const chooser = await fc;
  const src = fixture('mein-stadtteil.json');
  await chooser.setFiles({ name: 'stadtteil.streetlab.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(src)) });
  await expect.poll(async () => (await S(page, () => window.__streetlab.store.project.name)) === src.name, { message: 'Projekt übernommen' });
  const r = await S(page, () => ({ roads: window.__streetlab.store.project.roads.length, n: window.__streetlab.store.projects().length }));
  expect(r.roads, 'Straßen aus Datei').toBeGreaterThan(5);
  expect(r.n, 'als neues Projekt').toBe(2);
});

test('Befehl project-link fragt den Speicherort ab', async ({ page }) => {
  await S(page, () => {
    window.showSaveFilePicker = async (o) => {
      window.__pick = o;
      throw new DOMException('Abgebrochen', 'AbortError');
    };
  });
  await runCmd(page, 'project-link', 'verknüpfen');
  await expect.poll(() => S(page, () => window.__pick?.suggestedName ?? false), { message: 'Dateidialog aufgerufen' });
  expect(await S(page, () => window.__pick.suggestedName)).toBe('E2E.streetlab.json');
  expect(await S(page, () => window.__streetlab.store.file), 'abgebrochen: keine Datei').toBe(null);
  expect(await S(page, () => document.querySelectorAll('#toasts [data-toast=error]').length), 'Abbruch ist kein Fehler').toBe(0);
});

test('Befehl intro zeigt die Einführung', async ({ page }) => {
  expect(await page.locator('[data-dialog=intro]').count(), 'anfangs aus').toBe(0);
  await runCmd(page, 'intro', 'einführung');
  await expect.poll(() => page.locator('#intro.show [data-dialog=intro]').isVisible(), { message: 'Einführung sichtbar' });
  // Schritt „Ort suchen“ öffnet die Palette
  await page.click('[data-action=intro-search]');
  await expectOpen(page, true, 'Einführung → Palette');
  await page.keyboard.press('Escape');
});

test('Befehl labels schaltet Straßennamen', async ({ page }) => {
  const v0 = await S(page, () => window.__streetlab.labels.visible);
  await runCmd(page, 'labels', 'straßennamen');
  expect(await S(page, () => window.__streetlab.labels.visible)).toBe(!v0);
  expect(await S(page, () => document.querySelector('#panel [data-action=labels] input').checked), 'Panel-Schalter folgt').toBe(!v0);
});

test('Befehl wirft: Fehler-Toast „<Label>: <Meldung>“, Palette zu', async ({ page }) => {
  await S(page, () => {
    window.__streetlab.store.undo = () => {
      throw new Error('Speicher kaputt');
    };
  });
  await runCmd(page, 'undo', 'rückgängig');
  await expectToast(page, 'Rückgängig: Speicher kaputt', 'error');
  expect(await isOpen(page)).toBe(false);
  // asynchroner Fehler ebenso
  await S(page, () => {
    window.__streetlab.store.redo = async () => {
      throw new Error('später kaputt');
    };
  });
  await runCmd(page, 'redo', 'wiederholen');
  await expectToast(page, 'Wiederholen: später kaputt', 'error');
});

// ---------------------------------------------------------------- Projekte als Befehle

test('Palette: andere Projekte als Befehle, Ausführen wechselt', async ({ page, app }) => {
  await S(page, async () => {
    await window.__streetlab.store.newProject('Alpha');
    await window.__streetlab.store.newProject('Beta');
  });
  await app.settled();
  expect(await S(page, () => window.__streetlab.store.project.name)).toBe('Beta');
  await openPal(page, 'projekt öffnen');
  let l = await listing(page);
  const opens = () => l.items.filter((x) => x.id.startsWith('project-open-'));
  expect(opens().map((x) => x.label).sort(), 'nur die anderen beiden').toEqual(['Projekt öffnen: Alpha', 'Projekt öffnen: E2E']);
  expect(opens().every((x) => x.group === 'Projekt')).toBe(true);
  const alpha = opens().find((x) => x.label.endsWith('Alpha'));
  await page.click(`#pal-list [data-command="${alpha.id}"]`);
  await expectOpen(page, false);
  await expect.poll(async () => (await S(page, () => window.__streetlab.store.project.name)) === 'Alpha', { message: 'Alpha geöffnet' });
  await app.settled();
  await openPal(page, 'projekt öffnen');
  l = await listing(page);
  expect(opens().map((x) => x.label).sort(), 'nach Wechsel').toEqual(['Projekt öffnen: Beta', 'Projekt öffnen: E2E']);
  await page.keyboard.press('Escape');
});

// ---------------------------------------------------------------- Ortssuche

test('Ortssuche: Eintrag ab 3 Zeichen, Lage in der Liste, Tippen fragt nicht an', async ({ page, app }) => {
  await openPal(page, 'ex');
  let l = await listing(page);
  expect(l.items.map((x) => x.id), '2 Zeichen: keine Ortssuche').not.toContain('place-search');
  await page.fill(INPUT, 'export');
  l = await listing(page);
  expect(l.items.at(-1), 'unter passenden Befehlen').toEqual({ ...l.items.at(-1), id: 'place-search', label: 'Ort suchen: „export“', group: 'Ort' });
  expect(l.items.length, 'Befehle davor').toBeGreaterThan(1);
  expect(l.items[0].id).not.toBe('place-search');
  await page.fill(INPUT, 'Schlossplatz');
  l = await listing(page);
  expect(l.items.map((x) => x.id), 'nichts passt: Ortssuche allein oben').toEqual(['place-search']);
  expect(l.items[0].label).toBe('Ort suchen: „Schlossplatz“');
  expect(l.items[0].on, 'aktiv').toBe(true);
  await page.keyboard.type(' Stuttgart', { delay: 10 });
  expect((await listing(page)).items[0].label).toBe('Ort suchen: „Schlossplatz Stuttgart“');
  await app.settled();
  expect(app.net.searches, 'Tippen fragt nicht an').toEqual([]);
});

test('Ortssuche: Enter fragt genau einmal an, Spinner, Treffer in „Orte“', async ({ page, app }) => {
  const release = await gatedNominatim(app);
  await openPal(page, 'Schlossplatz');
  await page.keyboard.press('Enter');
  await expect.poll(() => app.net.searches.length === 1, { message: 'Anfrage gestellt' });
  expect(app.net.searches).toEqual(['Schlossplatz']);
  expect(await isOpen(page), 'Palette bleibt offen').toBe(true);
  await expect.poll(async () => (await listing(page)).empty === 'Suche läuft …', { message: 'Spinner' });
  expect(await page.locator('#pal-list .pal-empty .spinner').count(), 'Spinner-Element').toBe(1);
  // zweites Enter während der Suche
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));
  expect(app.net.searches, 'keine zweite Anfrage').toEqual(['Schlossplatz']);
  release();
  await expect.poll(async () => (await listing(page)).items[0]?.group === 'Orte', { message: 'Treffer da' });
  const l = await listing(page);
  expect(l.items.map((x) => x.label), 'Treffer aus PLACES').toEqual(PLACES.map((p) => p.display_name));
  expect(l.groups, 'Gruppe Orte').toEqual(['Orte']);
  expect(l.empty, 'kein Spinner mehr').toBe(null);
  expect(l.focus, 'Fokus im Suchfeld').toBe(true);
  expect(l.items[0].on).toBe(true);
  expect(app.net.searches).toEqual(['Schlossplatz']);
});

test('Ortssuche: Schlossplatz → flyTo Zoom 18, Echterdingen → fitBounds', async ({ page, app }) => {
  const view = () => S(page, () => ({ c: window.__streetlab.map.getCenter().toArray(), z: window.__streetlab.map.getZoom() }));
  await openPal(page, 'Schlossplatz');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await listing(page)).items[0]?.group === 'Orte', { message: 'Treffer' });
  await page.click('#pal-list [data-command=place-0]');
  await expectOpen(page, false);
  await expect.poll(async () => {
    const v = await view();
    return Math.abs(v.z - 18) < 1e-6 && Math.abs(v.c[0] - 9.18) < 1e-6 && Math.abs(v.c[1] - 48.7784) < 1e-6;
  }, { message: 'Schlossplatz angeflogen', timeout: 8000 });
  await app.settled();

  await openPal(page, 'Echterdingen');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await listing(page)).items[0]?.group === 'Orte', { message: 'Treffer' });
  await page.keyboard.press('ArrowDown');
  expect((await listing(page)).items[1].on).toBe(true);
  await page.keyboard.press('Enter');
  await expectOpen(page, false);
  const [s, n, w, e] = PLACES[1].boundingbox.map(Number);
  await expect.poll(async () => {
    const v = await view();
    return v.c[0] > w && v.c[0] < e && v.c[1] > s && v.c[1] < n && v.z < 17;
  }, { message: 'Echterdingen als Ausschnitt', timeout: 8000 });
  await app.settled();
  const v = await view();
  expect(v.z, 'Zoom ≤ 18').toBeLessThanOrEqual(18);
  // Ausschnitt enthält die bbox
  expect(await S(page, ([w, s, e, n]) => {
    const b = window.__streetlab.map.getBounds();
    return b.contains([w, s]) && b.contains([e, n]);
  }, [w, s, e, n]), 'bbox im Ausschnitt').toBe(true);
  expect(app.net.searches).toEqual(['Schlossplatz', 'Echterdingen']);
  app.record('ansicht', { z: +v.z.toFixed(4) });
});

test('Ortssuche: Esc in der Trefferliste zurück zu Befehlen, zweites Esc schließt', async ({ page, app }) => {
  await openPal(page, 'Schlossplatz');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await listing(page)).items[0]?.group === 'Orte', { message: 'Treffer' });
  await page.keyboard.press('Escape');
  expect(await isOpen(page), 'erstes Esc lässt offen').toBe(true);
  const l = await listing(page);
  expect(l.items.map((x) => x.id), 'wieder Befehlsliste mit Ortssuche').toEqual(['place-search']);
  expect(await page.inputValue(INPUT), 'Suchtext bleibt').toBe('Schlossplatz');
  await page.keyboard.press('Escape');
  await expectOpen(page, false, 'zweites Esc schließt');
  expect(app.net.searches).toEqual(['Schlossplatz']);
});

test('Ortssuche: keine Treffer → Warnung', { places: [] }, async ({ page, app }) => {
  await openPal(page, 'Nirgendwo');
  await page.keyboard.press('Enter');
  await expectToast(page, 'Kein Ort gefunden für „Nirgendwo“.', 'warn');
  expect(app.net.searches).toEqual(['Nirgendwo']);
  expect(await isOpen(page), 'Palette bleibt offen').toBe(true);
  const l = await listing(page);
  expect(l.items, 'leere Trefferliste').toEqual([]);
  expect(l.empty).toBe('Nichts gefunden.');
});

test('Ortssuche: HTTP 500 → Fehler-Toast', async ({ page, app }) => {
  app.allowConsole(/status of 500/);
  const release = await gatedNominatim(app, { status: 500, body: { error: 'kaputt' } });
  release();
  await openPal(page, 'Schlossplatz');
  await page.keyboard.press('Enter');
  await expectToast(page, 'Ortssuche fehlgeschlagen: Server antwortet mit 500', 'error');
  expect(app.net.searches).toEqual(['Schlossplatz']);
  expect(await isOpen(page)).toBe(true);
  const l = await listing(page);
  expect(l.items.map((x) => x.id), 'Ortssuche erneut möglich').toEqual(['place-search']);
  expect(l.empty).toBe(null);
});

test('Palette: unpassender Text unter 3 Zeichen → „Nichts gefunden.“', async ({ page }) => {
  await openPal(page, 'qx');
  const l = await listing(page);
  expect(l.items).toEqual([]);
  expect(l.empty).toBe('Nichts gefunden.');
  expect(l.active, 'kein aktiver Eintrag').toBe(null);
  // Pfeile und Enter tun nichts
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  expect(await isOpen(page)).toBe(true);
});

test('Palette: Tasten im Suchfeld wirken nicht auf Karte, Editor, Simulation', async ({ page, app }) => {
  const id = await roadSelected(app);
  const before = await app.project();
  const snap = await S(page, () => window.__streetlab.editor.snapping);
  await openPal(page);
  for (const k of ['d', 'k', 'b', 'g', 'r', 'v', 'Space', 'Delete', 'Backspace', 'Control+z', 'Control+y', 'p']) await page.keyboard.press(k);
  await app.settled();
  expect(await isOpen(page), 'Palette offen').toBe(true);
  expect(await mode(page), 'kein Werkzeugwechsel').toBe('select');
  expect(await selected(page), 'Auswahl bleibt').toBe(id);
  expect(await roadCount(page), 'nichts gelöscht/rückgängig').toBe(1);
  expect(await S(page, () => ({ running: window.__streetlab.sim.running, active: !!window.__streetlab.sim.sim })), 'Simulation unberührt').toEqual({ running: false, active: false });
  expect(await S(page, () => window.__streetlab.editor.snapping), 'Fang unberührt').toBe(snap);
  expect(await S(page, () => document.documentElement.classList.contains('panel-hidden')), 'Seitenleiste unberührt').toBe(false);
  expect(await app.project(), 'Projekt unverändert').toEqual(before);
  await page.keyboard.press('Escape');
  await expectOpen(page, false);
  expect(await selected(page)).toBe(id);
});
