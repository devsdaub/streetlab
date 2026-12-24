// Bedientest der Oberfläche: Dock, Modus-Hinweis, Tooltips, Tastatur, Befehlspalette mit Ortssuche,
// Vorlagen-Bibliothek, Statusleiste, Toasts, Einführung, Thema, Seitenleiste, Luftbild-Regler,
// Querschnitts-Editor, Fenster ab 1280 px. Ohne Netz (Kacheln, Schriften, Ortssuche umgeleitet).
// Aufruf: PORT=5180 node scripts/ui-shell.mjs <ausgabeordner>
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const URL_ = `http://localhost:${process.env.PORT ?? 5180}/`;
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
let failed = 0;
const errors = [];
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const PLACE = { display_name: 'Schlossplatz, Stuttgart-Mitte, Stuttgart, Baden-Württemberg, Deutschland', lat: '48.7784', lon: '9.1800', boundingbox: ['48.7775', '48.7793', '9.1786', '9.1814'] };

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
const withRoad = {
  version: 1, name: 'Oberflächentest', basemap: 'sat', view: { center: ll(0, 0), zoom: 18 },
  roads: [{ id: 'ow', name: 'Ost-West', smooth: true, points: [ll(-70, 0), ll(70, 0)], profile: [S('a', 'sidewalk', 2.5), S('b', 'bike', 2, -1), S('c', 'drive', 3.25, -1), S('d', 'drive', 3.25, 1), S('e', 'bike', 2, 1), S('f', 'sidewalk', 2.5)] }],
};
const empty = { version: 1, name: 'Leer', basemap: 'sat', view: { center: ll(0, 0), zoom: 17 }, roads: [] };

/** Seite mit Projekt öffnen; Speicher nur beim ersten Laden leeren (Neuladen behält Einstellungen) */
async function open(project, viewport = { width: 1440, height: 900 }) {
  const page = await browser.newPage({ viewport });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => {
    errors.push(`Dialog statt Toast: ${d.message()}`);
    d.dismiss();
  });
  const searches = await offline(page, { places: [PLACE] });
  await page.addInitScript((p) => {
    if (sessionStorage.getItem('init')) return;
    sessionStorage.setItem('init', '1');
    localStorage.clear();
    indexedDB.deleteDatabase('streetlab');
    localStorage.setItem('streetlab.project.v1', JSON.stringify(p));
  }, project);
  await page.goto(URL_);
  await page.waitForFunction(() => window.__streetlab?.shell);
  await page.waitForTimeout(900);
  return { page, searches };
}
const ev = (page, fn, arg) => page.evaluate(fn, arg);
const mode = (page) => ev(page, () => window.__streetlab.editor.mode);
const text = (page, sel) => page.locator(sel).first().textContent();
const visible = (page, sel) => page.locator(sel).first().isVisible();
const px = (page, q) => ev(page, (q) => { const s = window.__streetlab.map.project(q); const r = document.getElementById('map').getBoundingClientRect(); return { x: s.x + r.left, y: s.y + r.top }; }, q);
const box = (page, sel) => page.locator(sel).first().boundingBox();

// ---- 1. Leeres Projekt: Einführung, Statusleiste --------------------------------------------
let { page, searches } = await open(empty);
check(await visible(page, '[data-dialog=intro]'), 'Einführung bei leerem Projekt');
check((await text(page, '[data-status=roads]')) === '0 Straßen' && (await text(page, '[data-status=junctions]')) === '0 Kreuzungen', 'Statusleiste: 0 Straßen, 0 Kreuzungen');
check((await text(page, '[data-status=zoom]')) === 'Zoom 17,0', `Statusleiste: Zoom (${await text(page, '[data-status=zoom]')})`);
check(/1 px ≈ \d+ cm/.test(await text(page, '[data-status=scale]')), `Statusleiste: Maßstab (${await text(page, '[data-status=scale]')})`);
check((await page.getAttribute('[data-status=save]', 'data-state')) === 'saved', 'Speicherzustand: gespeichert');
await ev(page, () => window.__streetlab.shell.setSaveState('saving'));
check((await page.getAttribute('[data-status=save]', 'data-state')) === 'saving' && (await text(page, '[data-status=save]')) === 'Speichert …', 'setSaveState("saving") zeigt Standardtext');
await ev(page, () => window.__streetlab.shell.setSaveState('error', 'Speicher voll'));
check((await text(page, '[data-status=save]')) === 'Speicher voll', 'setSaveState mit eigenem Text');
await ev(page, () => window.__streetlab.shell.setSaveState('saved'));

await page.click('[data-action=intro-draw]');
check((await mode(page)) === 'draw' && !(await visible(page, '[data-dialog=intro]')), 'Einführung: „Zeichnen“ wählt das Werkzeug und blendet sich aus');
check((await page.locator('.mode-hint.show').count()) === 1 && (await text(page, '.mode-hint b')) === 'Straße zeichnen', 'Modus-Hinweis zeigt das Werkzeug');
await page.click('[data-action=exit-tool]');
check((await mode(page)) === 'select' && (await page.locator('.mode-hint.show').count()) === 0, 'Hinweis: „Beenden“ beendet das Werkzeug');
check(await visible(page, '[data-dialog=intro]'), 'Einführung kommt zurück, solange das Projekt leer ist');

// ---- 2. Dock: alle Werkzeuge per Klick und per Taste ------------------------------------------
const TOOLS = { draw: 'd', curve: 'k', roundabout: 'r', section: 'a', import: 'b' };
let dockOk = true;
for (const [tool, key] of Object.entries(TOOLS)) {
  await page.click(`[data-tool=${tool}]`);
  const on = await ev(page, (t) => document.querySelector(`[data-tool=${t}]`).classList.contains('on') && document.querySelector(`[data-tool=${t}]`).getAttribute('aria-pressed') === 'true', tool);
  const hint = await page.locator('.mode-hint.show').count();
  if ((await mode(page)) !== tool || !on || !hint) dockOk = false, console.log('   Dock-Klick', tool, await mode(page), on, hint);
  await page.click(`[data-tool=${tool}]`);
  if ((await mode(page)) !== 'select') dockOk = false, console.log('   zweiter Klick beendet nicht', tool);
  await page.keyboard.press(key);
  const onKey = await ev(page, (t) => document.querySelector(`[data-tool=${t}]`).classList.contains('on'), tool);
  if ((await mode(page)) !== tool || !onKey) dockOk = false, console.log('   Taste', key, await mode(page));
  await page.keyboard.press('Escape');
  if ((await mode(page)) !== 'select') dockOk = false, console.log('   Esc', tool);
}
check(dockOk, 'Dock: jedes Werkzeug per Klick an/aus, per Taste an, Esc beendet, Zustand im Dock');
check(await page.locator('[data-tool=split]').isDisabled(), 'Teilen ist ohne Auswahl gesperrt');
check((await text(page, '[data-tool=select]')).includes('Auswählen'), 'Dock-Knöpfe haben Beschriftung (Tooltip)');

// Tooltip mit Taste
await page.hover('[data-tool=roundabout]');
await page.waitForTimeout(600);
const tip = await ev(page, () => { const t = document.querySelector('[data-tool=roundabout] .tip'); return { op: getComputedStyle(t).opacity, text: t.textContent }; });
check(+tip.op > 0.9 && tip.text === 'KreisverkehrR', `Tooltip mit Tastenkürzel (${tip.text}, ${tip.op})`);
await page.mouse.move(700, 300);

// Keine Layout-Sprünge: Dock bleibt beim Moduswechsel stehen
const d0 = await box(page, '.tooldock');
await page.keyboard.press('d');
await page.waitForTimeout(250);
const d1 = await box(page, '.tooldock');
check(Math.abs(d0.x - d1.x) < 0.5 && Math.abs(d0.y - d1.y) < 0.5 && Math.abs(d0.width - d1.width) < 0.5, 'Dock springt beim Moduswechsel nicht');
await page.keyboard.press('Escape');

// Tastatur: Pfeile im Dock, Enter löst aus, Leertaste startet keine Simulation
await page.focus('[data-tool=select]');
await page.keyboard.press('ArrowRight');
check(await ev(page, () => document.activeElement?.dataset.tool === 'draw'), 'Pfeil rechts wandert im Dock');
await page.keyboard.press('ArrowLeft');
await page.keyboard.press('ArrowLeft');
check(await ev(page, () => document.activeElement?.dataset.action === 'sim-play'), 'Pfeil links springt ans Ende');
await page.focus('[data-tool=curve]');
await page.keyboard.press('Enter');
check((await mode(page)) === 'curve', 'Enter auf einem Dock-Knopf wählt das Werkzeug');
await page.keyboard.press(' ');
check((await mode(page)) === 'select' && !(await ev(page, () => window.__streetlab.sim.running)), 'Leertaste auf einem Dock-Knopf löst ihn aus, nicht die Simulation');
await page.keyboard.press('Escape');

// Fang
const snap0 = await ev(page, () => window.__streetlab.editor.snapping);
await page.click('[data-action=snapping]');
const snap1 = await ev(page, () => [window.__streetlab.editor.snapping, document.querySelector('[data-action=snapping]').classList.contains('on'), localStorage.getItem('streetlab.snapping')]);
check(snap0 === true && snap1[0] === false && snap1[1] === false && snap1[2] === '0', 'Fang-Knopf schaltet aus und merkt es sich');
await page.keyboard.press('g');
check(await ev(page, () => window.__streetlab.editor.snapping && document.querySelector('[data-action=snapping]').classList.contains('on')), 'Taste G schaltet wieder an, Dock folgt');

// ---- 3. Zeichnen, Rückgängig/Wiederholen über das Dock, Zähler --------------------------------
await page.keyboard.press('d');
for (const [x, y] of [[-40, 10], [40, 10]]) { const q = await px(page, ll(x, y)); await page.mouse.click(q.x, q.y); }
await page.keyboard.press('Enter');
await page.waitForTimeout(400);
const n1 = await ev(page, () => window.__streetlab.store.project.roads.length);
check(n1 === 1 && (await text(page, '[data-status=roads]')) === '1 Straße', `gezeichnet: Zähler zeigt „${await text(page, '[data-status=roads]')}“`);
check(!(await visible(page, '[data-dialog=intro]')), 'Einführung verschwindet, sobald es Straßen gibt');
await page.keyboard.press('Escape');
await page.click('[data-action=undo]');
// Zähler folgt ein, zwei Bilder später
await page.waitForFunction(() => document.querySelector('[data-status=roads]')?.textContent === '0 Straßen', null, { timeout: 3000 }).catch(() => {});
check((await ev(page, () => window.__streetlab.store.project.roads.length)) === 0 && (await text(page, '[data-status=roads]')) === '0 Straßen', 'Rückgängig im Dock');
await page.click('[data-action=redo]');
await page.waitForTimeout(300);
check((await ev(page, () => window.__streetlab.store.project.roads.length)) === 1, 'Wiederholen im Dock');

// ---- 4. Befehlspalette -------------------------------------------------------------------------
await page.keyboard.press('Control+k');
check(await visible(page, '[data-dialog=palette]') && (await ev(page, () => document.activeElement?.classList.contains('pal-input'))), 'Strg+K öffnet die Palette, Fokus im Suchfeld');
check((await mode(page)) === 'select', 'Strg+K wählt nicht das Kurven-Werkzeug');
await page.keyboard.type('d');
check((await mode(page)) === 'select', 'Tippen in der Palette löst keine Kürzel aus');
await page.keyboard.press('Backspace');
await page.keyboard.type('kreis');
check((await text(page, '.pal-item.on .pal-label')) === 'Kreisverkehr', `Suche „kreis“: oben ${await text(page, '.pal-item.on .pal-label')}`);
await page.keyboard.press('Enter');
check((await mode(page)) === 'roundabout' && !(await visible(page, '[data-dialog=palette]')), 'Enter führt aus und schließt');
await page.keyboard.press('Escape');
await page.keyboard.press('Control+k');
await page.keyboard.press('Control+k');
check(!(await visible(page, '[data-dialog=palette]')), 'Strg+K schließt wieder');
await page.keyboard.press('Control+k');
await page.keyboard.type('vorlage allee');
const labels = await page.locator('.pal-item .pal-label').allTextContents();
check(labels[0] === 'Vorlage: Allee mit Mittelinsel', `mehrere Wörter: ${labels[0]}`);
await page.keyboard.press('ArrowDown');
await page.keyboard.press('ArrowUp');
await page.keyboard.press('Enter');
await page.waitForTimeout(200);
check((await ev(page, () => window.__streetlab.editor.drawProfile.map((s) => s.type).join(' '))) === 'sidewalk green drive median drive green sidewalk', 'Vorlage aus der Palette gilt fürs Zeichnen');
check((await page.locator('[data-toast=success]').count()) === 1, 'Bestätigung als Toast');
await page.keyboard.press('Control+k');
await page.keyboard.press('Escape');
check(!(await visible(page, '[data-dialog=palette]')) && (await mode(page)) === 'select', 'Esc schließt die Palette');

// Ortssuche (umgeleitet): genau eine Anfrage, Treffer anspringen
await page.keyboard.press('Control+k');
await page.keyboard.type('Schlossplatz Stuttgart');
const searchRow = page.locator('[data-command=place-search]');
check((await searchRow.count()) === 1, 'Palette bietet Ortssuche an');
check(searches.length === 0, 'Tippen fragt den Server nicht');
await searchRow.click();
await page.waitForSelector('[data-command=place-0]');
check(searches.length === 1 && searches[0] === 'Schlossplatz Stuttgart', `eine Anfrage an die Ortssuche (${searches.join('|')})`);
check((await text(page, '[data-command=place-0] .pal-label')).startsWith('Schlossplatz'), 'Treffer in der Liste');
await page.keyboard.press('Enter');
await page.waitForTimeout(1700);
const c = await ev(page, () => window.__streetlab.map.getCenter().toArray());
check(Math.abs(c[0] - 9.18) < 0.002 && Math.abs(c[1] - 48.7784) < 0.002, `Karte springt zum Ort (${c.map((v) => v.toFixed(4))})`);

// Toast statt alert: SVG-Export ohne Straßen
await page.keyboard.press('Control+z');
await page.waitForTimeout(300);
await page.keyboard.press('Control+k');
await page.keyboard.type('svg');
await page.keyboard.press('Enter');
await page.waitForTimeout(200);
check((await page.locator('[data-toast=warn]').count()) === 1 && (await text(page, '[data-toast=warn] .toast-text')) === 'Noch keine Straßen vorhanden.', 'Hinweis als Toast (kein alert)');
await page.click('[data-toast=warn] .toast-close');
await page.waitForTimeout(400);
check((await page.locator('[data-toast=warn]').count()) === 0, 'Toast lässt sich schließen');

// ---- 5. Thema und Seitenleiste ---------------------------------------------------------------
const bg = () => ev(page, () => getComputedStyle(document.getElementById('statusbar')).backgroundColor);
const bgDark = await bg();
await page.click('[data-action=theme]');
check((await ev(page, () => document.documentElement.dataset.theme)) === 'light' && (await bg()) !== bgDark, 'Helles Design');
await page.reload();
await page.waitForFunction(() => window.__streetlab?.shell);
check((await ev(page, () => document.documentElement.dataset.theme)) === 'light', 'Design bleibt nach Neuladen');
await page.click('[data-action=theme]');
check((await bg()) === bgDark, 'zurück zu dunkel');

const mapW = () => ev(page, () => window.__streetlab.map.getCanvas().clientWidth);
const w0 = await mapW();
await page.click('[data-action=toggle-panel]');
await page.waitForTimeout(500);
const w1 = await mapW();
check((await ev(page, () => document.getElementById('panel').getBoundingClientRect().width)) === 0 && w1 > w0 + 300, `Seitenleiste eingeklappt, Karte breiter (${w0} → ${w1})`);
await page.keyboard.press('p');
await page.waitForTimeout(500);
check((await mapW()) === w0, 'Taste P klappt wieder aus');
await page.click('[data-action=panel-tab]');
await page.waitForTimeout(500);
await page.reload();
await page.waitForFunction(() => window.__streetlab?.shell);
await page.waitForTimeout(300);
check((await ev(page, () => document.getElementById('panel').getBoundingClientRect().width)) === 0, 'eingeklappt bleibt nach Neuladen');
await page.click('[data-action=panel-tab]');
await page.waitForTimeout(500);

// Einführung ausblenden bleibt
await page.keyboard.press('Control+z');
await page.waitForTimeout(300);
if (await ev(page, () => window.__streetlab.store.project.roads.length)) await ev(page, () => { const { store } = window.__streetlab; store.replace({ version: 1, name: 'Leer', roads: [] }); });
await page.waitForTimeout(300);
check(await visible(page, '[data-dialog=intro]'), 'Einführung bei leerem Projekt nach Neuladen');
await page.click('[data-dialog=intro] .dock-close');
await page.reload();
await page.waitForFunction(() => window.__streetlab?.shell);
await page.waitForTimeout(400);
check(!(await visible(page, '[data-dialog=intro]')), 'ausgeblendete Einführung bleibt aus');
await page.keyboard.press('Control+k');
await page.keyboard.type('einführung');
await page.keyboard.press('Enter');
check(await visible(page, '[data-dialog=intro]'), 'Palette: „Einführung zeigen“');
await page.click('[data-action=intro-search]');
check(await visible(page, '[data-dialog=palette]'), 'Einführung: „Ort suchen“ öffnet die Palette');
await page.keyboard.press('Escape');
await page.close();

// ---- 6. Straße: Querschnitts-Editor, Vorlagen-Bibliothek, Luftbild-Regler, Uhr --------------------
({ page } = await open(withRoad));
check((await text(page, '[data-status=roads]')) === '1 Straße', 'Statusleiste zählt die geladene Straße');
check(!(await visible(page, '[data-dialog=intro]')), 'keine Einführung bei vorhandenen Straßen');
await page.click('#panel .list li');
await page.waitForTimeout(300);
const cells = page.locator('#panel .xs .cell');
check((await cells.count()) === 6, 'Querschnitt: ein Klickfeld je Streifen');
const geo = await ev(page, () => {
  const xs = document.querySelector('#panel .xs').getBoundingClientRect();
  return [...document.querySelectorAll('#panel .xs .cell')].map((c) => { const r = c.getBoundingClientRect(); return [r.left - xs.left, r.width, r.height === xs.height]; });
});
// Breiten verhalten sich wie die Streifenbreiten (2,5 : 2 : 3,25 …)
const unit = geo[0][1] / 2.5;
check(geo.every(([, w, full], i) => full && Math.abs(w - [2.5, 2, 3.25, 3.25, 2, 2.5][i] * unit) < 1.5), `Klickfelder maßstäblich (${geo.map((g) => g[1].toFixed(1)).join(' ')})`);
await cells.nth(2).click();
check((await ev(page, () => window.__streetlab.editor.selectedStrip)) === 'c', 'Klick in die Vorschau wählt den Streifen');
check((await page.locator('#panel .xs .cell.on').count()) === 1 && (await page.locator('#panel .strips li.open').count()) === 1, 'gewählter Streifen hervorgehoben, Details offen');
check((await text(page, '#panel .xs-widths span.on')) === '3,25', 'Breite des gewählten Streifens hervorgehoben');
await page.focus('#panel .xs .cell[data-strip=e]');
await page.keyboard.press('Enter');
check((await ev(page, () => window.__streetlab.editor.selectedStrip)) === 'e', 'Streifen per Tastatur wählbar');
await page.locator('#panel [data-action=strip-width] button[title="größer"]').click();
await page.waitForTimeout(200);
check((await text(page, '#panel .profile-scale span:nth-child(2)')).startsWith('15,75'), `Breite ändern aktualisiert die Vorschau (${await text(page, '#panel .profile-scale span:nth-child(2)')})`);

// Vorlagen-Bibliothek
await page.click('[data-action=preset]');
check(await visible(page, '[data-dialog=presets]'), 'Vorlagen-Bibliothek öffnet');
const tabs = await page.locator('.picker-tabs button').allTextContents();
check(tabs[0] === 'Alle' && tabs.includes('Hauptverkehr') && tabs.length === 6, `Kategorien: ${tabs.join(', ')}`);
const all = await page.locator('.preset').count();
await page.click('.picker-tabs button:has-text("ÖPNV")');
const opnv = await page.locator('.preset').count();
check(all > opnv && opnv >= 3, `Kategorie filtert (${all} → ${opnv})`);
await page.fill('.picker-search', 'baum');
const names = await page.locator('.preset-name').allTextContents();
check(names.length >= 3 && names.every((n) => /baum|bäum/i.test(n)) && (await text(page, '.picker-tabs button.on')) === 'Alle', `Suche „baum“ über alle Kategorien (${names.join(' | ')})`);
await page.fill('.picker-search', 'xyz');
check((await page.locator('.picker-empty').count()) === 1, 'leere Suche zeigt Hinweis');
await page.fill('.picker-search', 'boulevard');
await page.click('.preset:has-text("Boulevard")');
await page.waitForTimeout(300);
check((await ev(page, () => window.__streetlab.store.project.roads[0].profile.length)) === 9 && !(await visible(page, '[data-dialog=presets]')), 'Vorlage angewendet, Bibliothek geschlossen');

// Luftbild-Regler (live)
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
await page.waitForTimeout(200);
const look = page.locator('[data-action=basemap-look] input[type=range]');
check((await look.count()) === 2, 'Regler Abdunkeln und Entsättigen');
await look.nth(0).fill('0.6');
await look.nth(1).fill('1');
await page.waitForTimeout(200);
const paint = await ev(page, () => { const m = window.__streetlab.map; return [m.getPaintProperty('sat', 'raster-brightness-max'), m.getPaintProperty('sat', 'raster-saturation'), JSON.parse(localStorage.getItem('streetlab.basemapLook'))]; });
check(Math.abs(paint[0] - 0.52) < 1e-6 && paint[1] === -1 && paint[2].dim === 0.6, `Luftbild abgedunkelt und grau (${paint[0]}, ${paint[1]})`);
await page.reload();
await page.waitForFunction(() => window.__streetlab?.shell);
check((await ev(page, () => window.__streetlab.map.getPaintProperty('sat', 'raster-saturation'))) === -1, 'Luftbild-Einstellung bleibt nach Neuladen');
await page.waitForTimeout(1200);
await page.screenshot({ path: `${out}/ui-shell-look.png` });

// Auswahl in Akzentfarbe
check((await ev(page, () => window.__streetlab.map.getPaintProperty('strip-select-0', 'line-color'))) === '#f5a524', 'Streifen-Auswahl in Akzentfarbe');

// Simulationsuhr
check(!(await visible(page, '[data-status=clock]')), 'Uhr ausgeblendet ohne Simulation');
await page.mouse.click(600, 200);
await page.keyboard.press(' ');
await page.waitForTimeout(1400);
const clock = await text(page, '[data-status=clock]');
check((await visible(page, '[data-status=clock]')) && /\d\d:\d\d:\d\d/.test(clock) && clock.endsWith('1×'), `Uhr läuft (${clock})`);
check(await ev(page, () => document.querySelector('[data-action=sim-play]').classList.contains('on')), 'Simulations-Knopf im Dock zeigt „läuft“');
await page.keyboard.press(' ');
await page.keyboard.press('Control+k');
await page.keyboard.type('beenden');
await page.keyboard.press('Enter');
await page.waitForTimeout(200);
check(!(await visible(page, '[data-status=clock]')), 'Simulation beendet: Uhr weg');
await page.close();

// ---- 7. Fenster 1280 px: nichts ragt heraus, Hinweis und Dock passen in die Karte ------------------
({ page } = await open(withRoad, { width: 1280, height: 720 }));
await page.keyboard.press('k');
await page.waitForTimeout(300);
const lay = await ev(page, () => {
  const r = (s) => document.querySelector(s).getBoundingClientRect();
  const map = r('#map'), dock = r('.tooldock'), hint = r('.mode-hint'), top = r('.topbar'), nav = r('.maplibregl-ctrl-top-right'), sb = r('#statusbar');
  return {
    scroll: document.documentElement.scrollWidth <= innerWidth && document.body.scrollWidth <= innerWidth,
    dock: dock.left >= map.left && dock.right <= map.right && dock.bottom <= map.bottom,
    hint: hint.left >= map.left && hint.right <= map.right && hint.bottom <= dock.top,
    top: top.right < nav.left,
    sb: Math.round(sb.bottom) === innerHeight && sb.top >= map.bottom - 1,
  };
});
check(Object.values(lay).every(Boolean), `1280 × 720: Layout passt (${JSON.stringify(lay)})`);
await page.screenshot({ path: `${out}/ui-shell-1280.png` });
await page.close();

check(!errors.length, `keine Fehler im Browser${errors.length ? ': ' + errors.join(' · ') : ''}`);
await browser.close();
console.log(failed ? `${failed} Prüfungen fehlgeschlagen` : 'alle Prüfungen ok');
process.exit(failed ? 1 : 0);
