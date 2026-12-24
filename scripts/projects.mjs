// Bedientest Projekte und Speichern: Speicherzustand, Neuladen, mehrere Projekte (Neu, Öffnen,
// Umbenennen, Löschen), Herunterladen/Hochladen im Dateiformat, alte Dateien, Sofortspeichern beim
// Verlassen, Lesefehler → schreibgeschützt ohne Überschreiben, verknüpfte Projektdatei.
// Aufruf: node scripts/projects.mjs <ausgabeordner>   (Dev-Server, Port aus PORT)
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';
import { readFileSync } from 'node:fs';
import { ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const URL_ = `http://localhost:${process.env.PORT ?? 5180}/`;
const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
await offline(page); // keine echten Kachel-Abrufe
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'Umbenannt' : undefined));
let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const ready = () => page.waitForFunction(() => window.__streetlab?.editor && window.__streetlab?.lastBuildMs !== undefined, null, { timeout: 60000 });
const S = () => page.evaluate(() => { const s = window.__streetlab.store; return { state: s.saveState, readonly: s.readonly, id: s.projectId, name: s.project.name, roads: s.project.roads.length, projects: s.projects().map((p) => p.name), file: s.file }; });
const saved = () => page.waitForFunction(() => window.__streetlab.store.saveState === 'saved', null, { timeout: 15000 });
/** Rohinhalt eines Schlüssels in IndexedDB */
const idb = (key) => page.evaluate((key) => new Promise((res, rej) => { const r = indexedDB.open('streetlab', 1); r.onsuccess = () => { const q = r.result.transaction('projects').objectStore('projects').get(key); q.onsuccess = () => { res(q.result); r.result.close(); }; q.onerror = () => rej(q.error); }; }), key);
const idbPut = (key, value) => page.evaluate(([key, value]) => new Promise((res) => { const r = indexedDB.open('streetlab', 1); r.onsuccess = () => { const tx = r.result.transaction('projects', 'readwrite'); tx.objectStore('projects').put(value, key); tx.oncomplete = () => { r.result.close(); res(); }; }; }), [key, value]);
const draw = (a, b) => page.evaluate(([a, b]) => { const s = window.__streetlab.store; return s.edit((net) => { const { addCorridor } = window.__streetlab.net; return addCorridor(net, { pos: a }, [], { pos: b }, s.project.roads[0]?.profile ?? [{ id: 'x1', type: 'drive', width: 3, dir: 1, lineRight: 'auto' }], 'Testweg'); }); }, [a, b]);
const openFold = async () => {
  if (!(await page.$('details[data-fold=file][open]'))) await page.click('details[data-fold=file] summary');
};

// Edge meldet beim Schließen nach Downloads gelegentlich eine verwaiste Navigation — kein Testfehler
process.on('unhandledRejection', (e) => {
  if (e?.name === 'TargetClosedError') return;
  console.error(e);
  process.exit(1);
});

// 1. frischer Browser: ein leeres Projekt, gespeichert
await page.goto(URL_);
await ready();
await page.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('streetlab'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
await page.reload();
await ready();
let s = await S();
check(s.projects.length === 1 && s.state === 'saved' && !s.readonly, `erster Start: ein Projekt, Zustand ${s.state} ${await page.evaluate(() => window.__streetlab.store.readonlyReason ?? "")}`);

// 2. Änderung → dirty → gespeichert; nach Neuladen noch da
const states = [];
await page.exposeFunction('__state', (x) => states.push(x));
await page.evaluate(() => window.__streetlab.store.onSaveState((x) => window.__state(x)));
await draw(ll(0, 0), ll(80, 0));
await saved();
check(states.includes('dirty') && states.includes('saving') && states.at(-1) === 'saved', `Speicherzustand: ${[...new Set(states)].join(' → ')}`);
const doc = JSON.parse(await idb(`doc:${(await S()).id}`));
check(doc.format === 'streetlab' && doc.schema === 2 && !doc.roads && Object.keys(doc.net.corridors).length === 1, 'gespeichert im Dateiformat (schema 2, ohne Straßen)');
await page.reload();
await ready();
s = await S();
check(s.roads === 1, `nach Neuladen: ${s.roads} Straße`);

// 3. Sofortspeichern beim Verlassen: Änderung und sofort neu laden (ohne die Wartezeit abzuwarten)
await draw(ll(0, 30), ll(80, 30));
await page.reload();
await ready();
check((await S()).roads === 2, 'Änderung direkt vor dem Verlassen ist gespeichert');

// 4. mehrere Projekte: neu, wechseln, umbenennen, löschen
const first = (await S()).id;
await openFold();
await page.click('[data-action=project-new]');
await page.waitForFunction((f) => window.__streetlab.store.projectId !== f, first);
s = await S();
check(s.projects.length === 2 && s.roads === 0, `neues Projekt angelegt und geöffnet (${s.projects.join(', ')})`);
await saved();
await openFold();
await page.click(`li[data-project="${first}"] [data-action=project-open]`);
await page.waitForFunction((f) => window.__streetlab.store.projectId === f, first);
check((await S()).roads === 2, 'zurück zum ersten Projekt: Straßen wieder da');
await openFold();
await page.click(`li[data-project="${first}"] [data-action=project-rename]`);
await page.waitForFunction(() => window.__streetlab.store.project.name === 'Umbenannt');
await saved();
check((await S()).projects.includes('Umbenannt'), 'Projekt umbenannt');
// Rückgängig gilt auch für den Namen
await page.keyboard.press('Control+z');
check((await S()).name !== 'Umbenannt', 'Umbenennen rückgängig');
await page.keyboard.press('Control+y');
await saved();
const second = (await page.evaluate(() => window.__streetlab.store.projects().map((p) => p.id))).find((id) => id !== first);
await openFold();
await page.click(`li[data-project="${second}"] [data-action=project-delete]`);
await page.waitForFunction(() => window.__streetlab.store.projects().length === 1);
check((await idb(`doc:${second}`)) === undefined && (await S()).id === first, 'anderes Projekt gelöscht, aktuelles bleibt');

// 5. Herunterladen und Hochladen
await openFold();
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-action=project-download]')]);
const file = `${out}/projekt-download.streetlab.json`;
await dl.saveAs(file);
const down = JSON.parse(readFileSync(file, 'utf8'));
check(dl.suggestedFilename().endsWith('.streetlab.json') && down.format === 'streetlab' && down.schema === 2 && !down.roads && Object.keys(down.net.corridors).length === 2, `Herunterladen: ${dl.suggestedFilename()}`);
// alte Datei (Version 1 mit Straßen) hochladen → neues Projekt im aktuellen Format
const v1 = JSON.parse(readFileSync(new URL('fixtures/mein-stadtteil.json', import.meta.url), 'utf8'));
await openFold();
await page.setInputFiles('input[data-action=project-upload]', { name: 'alt.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(v1)) });
await page.waitForFunction((n) => window.__streetlab.store.projects().length === 2 && window.__streetlab.store.project.roads.length > 0, null, { timeout: 15000 });
s = await S();
check(s.roads >= v1.roads.length && s.name === v1.name, `alte Datei als neues Projekt übernommen (${s.roads} Straßenzüge)`);
await saved();
// unlesbare Datei: Meldung (Hinweis), nichts ändert sich
await openFold();
await page.setInputFiles('input[data-action=project-upload]', { name: 'kaputt.json', mimeType: 'application/json', buffer: Buffer.from('{"hallo":1}') });
await page.waitForTimeout(500);
const msgs = await page.$$eval('[data-toast=error]', (l) => l.map((e) => e.textContent));
check(msgs.some((m) => m.includes('Keine Streetlab-Datei')) && (await S()).projects.length === 2, `unlesbare Datei: Meldung „${msgs[0] ?? ''}“`);

// 6. Lesefehler: beschädigter Stand → schreibgeschützt, sichtbare Warnung, nichts wird überschrieben
const cur = (await S()).id;
await idbPut(`doc:${cur}`, '{"format":"streetlab","schema":2,"net":kaputt');
await page.reload();
await ready();
s = await S();
const banner = await page.evaluate(() => { const b = document.querySelector('.save-banner'); return b && getComputedStyle(b).display !== 'none' ? b.textContent : ''; });
check(s.readonly && s.state === 'readonly' && banner.includes('ließ sich nicht lesen'), `schreibgeschützt mit Warnung: „${banner.slice(0, 80)}…“`);
await page.screenshot({ path: `${out}/projekte-schreibgeschuetzt.png` });
const [raw] = await Promise.all([page.waitForEvent('download'), page.click('.save-banner button:has-text("Gespeicherten Stand sichern")')]);
await raw.saveAs(`${out}/unlesbar.json`);
check(readFileSync(`${out}/unlesbar.json`, 'utf8') === '{"format":"streetlab","schema":2,"net":kaputt', 'unlesbarer Stand lässt sich unverändert sichern');
await draw(ll(0, 60), ll(50, 60));
await page.waitForTimeout(800);
check((await idb(`doc:${cur}`)) === '{"format":"streetlab","schema":2,"net":kaputt', 'beschädigter Stand wurde nicht überschrieben');
// neueres Format ebenso
await idbPut(`doc:${cur}`, JSON.stringify({ format: 'streetlab', schema: 99, name: 'Zukunft', net: { nodes: {}, corridors: {} } }));
await page.reload();
await ready();
check((await S()).readonly && (await page.evaluate(() => window.__streetlab.store.readonlyReason)).includes('neueren Version'), 'Datei aus neuerer Version: schreibgeschützt');
// Ausweg: neues Projekt aus dem Hinweis
await page.click('.save-banner button:has-text("Neues Projekt")');
await page.waitForFunction(() => !window.__streetlab.store.readonly);
check(!(await S()).readonly && (await S()).projects.length === 3, 'Ausweg „Neues Projekt“ beendet den Schreibschutz');
check(JSON.parse(await idb(`doc:${cur}`)).schema === 99, 'unlesbares Projekt bleibt unverändert erhalten');

// 7. verknüpfte Projektdatei (Datei im privaten Dateisystem des Browsers statt Dateidialog)
await page.evaluate(() => {
  window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('verknuepft.streetlab.json', { create: true });
});
await openFold();
await page.click('[data-action=project-link]');
await page.waitForFunction(() => window.__streetlab.store.file?.state === 'ok');
await draw(ll(0, 0), ll(60, 0));
await saved();
const fileText = () => page.evaluate(async () => (await (await (await navigator.storage.getDirectory()).getFileHandle('verknuepft.streetlab.json')).getFile()).text());
let linked = JSON.parse(await fileText());
check(linked.format === 'streetlab' && Object.keys(linked.net.corridors).length === 1, 'Änderung landet automatisch in der verknüpften Datei');
// nach Neuladen: Zugriff muss per Klick erneuert werden (wie bei echten Dateien)
await page.addInitScript(() => {
  let granted = false;
  const proto = Object.getPrototypeOf(FileSystemFileHandle.prototype);
  proto.queryPermission = async () => (granted ? 'granted' : 'prompt');
  proto.requestPermission = async () => ((granted = true), 'granted');
});
await page.reload();
await ready();
check((await S()).file?.state === 'permission', 'nach Neuladen: Zugriff auf die Datei muss erneuert werden');
await page.click('.save-banner button:has-text("Zugriff erneuern")');
await page.waitForFunction(() => window.__streetlab.store.file?.state === 'ok');
await draw(ll(0, 20), ll(60, 20));
await saved();
linked = JSON.parse(await fileText());
check(Object.keys(linked.net.corridors).length === 2, 'nach dem Erneuern wird wieder in die Datei gespeichert');
await page.screenshot({ path: `${out}/projekte-liste.png` });

check(!errors.length, `keine Fehler im Browser${errors.length ? ': ' + errors.join(' · ') : ''}`);
await browser.close();
process.exit(failed ? 1 : 0);
