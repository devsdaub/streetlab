// Dasselbe Projekt in zwei Tabs: gleichzeitiges Zeichnen, Projektliste, Löschen, Notkopie.
import { BASE, expect, loadChecks, ll, test, xy } from './lib.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- Hilfen

/** sammelt Hinweise (Meldungen, Banner) der Seite */
function hintObserver() {
  if (window.__mtHints) return;
  const hints = (window.__mtHints = []);
  const scan = () => {
    for (const el of document.querySelectorAll('[data-toast]')) {
      if (el.__mtSeen) continue;
      el.__mtSeen = true;
      hints.push({ kind: `toast-${el.dataset.toast}`, text: el.querySelector('.toast-text')?.textContent ?? el.textContent });
    }
    const b = document.querySelector('.save-banner');
    if (b && b.style.display !== 'none') {
      const text = b.querySelector('.save-banner-text')?.textContent ?? '';
      if (!hints.some((h) => h.kind === 'banner' && h.text === text)) hints.push({ kind: 'banner', state: b.dataset.state, text });
    }
  };
  const start = () => {
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
    scan();
  };
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start);
}

/** Hinweis zählt: Warnung, Fehler, Banner oder Meldung zu anderem Tab */
const relevant = (h) => h.kind === 'toast-warn' || h.kind === 'toast-error' || h.kind === 'banner' || /Tab|Fenster/i.test(h.text);

/** Bedienhilfen für einen Tab */
function tab(page, { errors, reload }) {
  const ev = (fn, arg) => page.evaluate(fn, arg);
  const px = async (x, y) =>
    ev((q) => {
      const s = window.__streetlab.map.project(q);
      const r = document.getElementById('map').getBoundingClientRect();
      return { x: s.x + r.left, y: s.y + r.top };
    }, ll(x, y));
  const t = {
    page,
    errors,
    ev,
    async settled() {
      if (!(await ev(() => window.__streetlab.settled(10000)))) throw new Error('Tab kommt nicht zur Ruhe');
    },
    async ready() {
      await page.waitForFunction(() => window.__streetlab?.settled, null, { timeout: 30000 });
      await t.settled();
    },
    /** Straße per Maus zeichnen (Meter), Enter schließt ab */
    async draw(points) {
      await page.bringToFront();
      if ((await ev(() => window.__streetlab.editor.mode)) !== 'draw') await page.keyboard.press('d');
      await expect.poll(() => ev(() => window.__streetlab.editor.mode === 'draw'), { message: 'Werkzeug Zeichnen' });
      for (const [x, y] of points) {
        const p = await px(x, y);
        await page.mouse.move(p.x, p.y, { steps: 4 });
        await page.mouse.down();
        await page.mouse.up();
      }
      await page.keyboard.press('Enter');
      await t.settled();
    },
    // Hintergrund-Tabs rechnen gedrosselt
    reload: async () => {
      await page.bringToFront();
      await reload();
      await ev(hintObserver);
    },
    /** Tab wird wieder aktiv (Fokus, sichtbar) */
    async focus() {
      await page.bringToFront();
      await ev(() => {
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
    },
    /** Stand im Speicher des Tabs */
    state: () =>
      ev(() => {
        const s = window.__streetlab.store;
        return { id: s.projectId, name: s.project.name, state: s.saveState, readonly: s.readonly, doc: JSON.parse(JSON.stringify(s.doc())) };
      }),
    /** Projektliste in der Seitenleiste (Auswahl aufheben, sonst Straßenansicht) */
    async list() {
      if (await ev(() => !!(window.__streetlab.editor.selectedId || window.__streetlab.editor.selectedNode))) {
        await ev(() => window.__streetlab.editor.select(null));
        await t.settled();
      }
      return page.$$eval('#panel ul.projects li[data-project]', (l) => l.map((e) => ({ id: e.dataset.project, name: e.querySelector(':scope > span')?.textContent ?? '' })));
    },
    hints: () => ev(() => (window.__mtHints ?? []).slice()),
  };
  return t;
}

/** Tab A aus dem Testgerüst; Beobachter auch für spätere Seiten */
async function tabA({ page, app }) {
  seedNo = 0;
  await page.context().addInitScript(hintObserver);
  await page.evaluate(hintObserver);
  return tab(page, { errors: app.errors, reload: () => app.reload() });
}

/** je Test neu gezählt: gleiche Folgen bei jedem Lauf */
let seedNo = 0;
/** weiteren Tab per window.open öffnen (Sitzungsspeicher wird übernommen) */
async function openTab(A, { allow = [] } = {}) {
  const ctx = A.page.context();
  const [page] = await Promise.all([ctx.waitForEvent('page'), A.page.evaluate((u) => void window.open(u, '_blank'), BASE)]);
  const errors = [];
  const ok = (s) => allow.some((re) => re.test(s));
  page.on('pageerror', (e) => !ok(e.message) && errors.push(`Seitenfehler: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !ok(m.text()) && errors.push(`Konsole: ${m.text()}`));
  page.on('dialog', (d) => {
    errors.push(`Dialog: ${d.message()}`);
    d.dismiss().catch(() => {});
  });
  page.on('crash', () => errors.push('Seite abgestürzt'));
  const t = tab(page, {
    errors,
    reload: async () => {
      await t.settled();
      await page.reload();
      await t.ready();
    },
  });
  await t.ready();
  // eigene Zufallsfolge: Tabs erzeugen sonst gleiche IDs
  await page.evaluate((seed) => {
    let a = seed >>> 0;
    Math.random = () => {
      a = (a + 0x6d2b79f5) | 0;
      let x = Math.imul(a ^ (a >>> 15), 1 | a);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
  }, 0x5eed0000 + ++seedNo);
  return t;
}

/** Dialoge (prompt, confirm) gezielt beantworten */
function dialogs(page, errors) {
  const queue = [];
  page.removeAllListeners('dialog');
  page.on('dialog', async (d) => {
    const next = queue.shift();
    if (!next) {
      errors.push(`Dialog unerwartet: ${d.message()}`);
      return void d.dismiss().catch(() => {});
    }
    if (next.type !== d.type()) errors.push(`Dialog ${d.type()} statt ${next.type}`);
    await (next.accept ? d.accept(next.text) : d.dismiss()).catch(() => {});
  });
  return { next: (x) => queue.push(x) };
}

async function openFold(page) {
  const d = page.locator('#panel details[data-fold=file]');
  if (!(await d.evaluate((el) => el.open))) await d.locator('summary').click();
}
const listItem = (page, id) => page.locator(`#panel li[data-project="${id}"]`);

/** IndexedDB direkt lesen (eigene Verbindung) */
const idb = (page, op, key) =>
  page.evaluate(
    ([op, key]) =>
      new Promise((res, rej) => {
        const r = indexedDB.open('streetlab', 1);
        r.onsuccess = () => {
          const db = r.result;
          const s = db.transaction('projects').objectStore('projects');
          const q = op === 'keys' ? s.getAllKeys() : s.get(key);
          q.onsuccess = () => (db.close(), res(q.result));
          q.onerror = () => (db.close(), rej(q.error));
        };
        r.onerror = () => rej(r.error);
      }),
    [op, key],
  );

/** Lage der Straßenzüge: mittlere y-Koordinate (m, auf 5 m gerundet) */
function ysOf(doc) {
  const { corridors, nodes } = doc.net;
  return Object.values(corridors)
    .map((c) => Math.round((xy(nodes[c.a].pos)[1] + xy(nodes[c.b].pos)[1]) / 10) * 5)
    .sort((a, b) => a - b);
}

/** gespeicherter Projektstand: lesbar, gültig, Straßenlagen */
async function docInfo(raw) {
  if (typeof raw !== 'string') return { ok: false, why: `kein Text (${typeof raw})` };
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    return { ok: false, why: `kein JSON: ${e.message}` };
  }
  if (doc.format !== 'streetlab' || typeof doc.schema !== 'number' || !doc.net) return { ok: false, why: 'kein Projektformat' };
  const { checkNet } = await loadChecks();
  const bad = checkNet(doc.net);
  return { ok: bad.length === 0, why: bad.slice(0, 3).join(' · '), name: doc.name, ys: ysOf(doc) };
}

/** Bibliothek in IndexedDB: Verzeichnis, Projektstände, Notkopie */
async function stored(page) {
  const index = (await idb(page, 'get', 'lib:index')) ?? { current: null, projects: [] };
  const keys = (await idb(page, 'keys')).filter((k) => typeof k === 'string' && k.startsWith('doc:'));
  const docs = {};
  for (const k of keys) docs[k.slice(4)] = await docInfo(await idb(page, 'get', k));
  const listed = index.projects.map((p) => p.id).sort();
  const docIds = Object.keys(docs).sort();
  return {
    current: index.current,
    projects: index.projects.map((p) => ({ id: p.id, name: p.name })),
    docs,
    // jeder Eintrag hat einen lesbaren Stand, kein Stand ohne Eintrag
    consistent: JSON.stringify(listed) === JSON.stringify(docIds) && Object.values(docs).every((d) => d.ok) && (index.current === null || listed.includes(index.current)),
    pending: await page.evaluate(() => localStorage.getItem('streetlab.pending')),
  };
}

const allYs = (lib) => [...new Set(Object.values(lib.docs).flatMap((d) => d.ys ?? []))].sort((a, b) => a - b);

/** wahr, sobald fn() wahr wird (sonst falsch nach timeout) */
async function within(fn, timeout = 1500) {
  try {
    await expect.poll(fn, { timeout });
    return true;
  } catch {
    return false;
  }
}

/** Speichern in IndexedDB scheitert (Browser bricht beim Schließen ab) */
const blockDocWrites = (t) =>
  t.ev(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v, k) {
      if (typeof k === 'string' && k.startsWith('doc:')) throw new DOMException('Schreiben blockiert (Test)', 'AbortError');
      return put.call(this, v, k);
    };
  });

/** Seite verlassen: pagehide auslösen, Notkopie lesen, Tab schließen */
async function leave(t) {
  const pending = await t.ev(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    return localStorage.getItem('streetlab.pending');
  });
  await sleep(100);
  await t.page.close();
  return pending ? { id: JSON.parse(pending).id, ys: ysOf(JSON.parse(JSON.parse(pending).json)) } : null;
}

const SAVE_FAIL = [/Speichern fehlgeschlagen/];

/** zweites Projekt anlegen, danach wieder das erste öffnen */
async function withSecondProject(A, name) {
  const P = (await A.state()).id;
  await A.ev((name) => window.__streetlab.store.newProject(name), name);
  await A.settled();
  const Q = (await A.state()).id;
  await A.ev((id) => window.__streetlab.store.openProject(id), P);
  await A.settled();
  return { P, Q };
}

// ---------------------------------------------------------------- Gleichzeitig zeichnen

test('Zwei Tabs, dasselbe Projekt: Straße in A und in B — nach Neuladen beider Tabs nichts still verworfen, Datei heil', async (t) => {
  const A = await tabA(t);
  const B = await openTab(A);
  const P = (await A.state()).id;
  expect((await B.state()).id, 'B öffnet dasselbe Projekt').toBe(P);

  await A.draw([[-60, 0], [60, 0]]);
  expect(ysOf((await A.state()).doc), 'A: eigene Straße').toEqual([0]);
  await B.draw([[-60, 40], [60, 40]]);
  expect(ysOf((await B.state()).doc), 'B: eigene Straße').toContain(40);

  await A.reload();
  await B.reload();
  await A.page.bringToFront();
  const lib = await stored(A.page);
  const savedYs = lib.docs[P]?.ys ?? null;
  const hints = [...(await A.hints()), ...(await B.hints())].filter(relevant);
  const ysA = ysOf((await A.state()).doc);
  const ysB = ysOf((await B.state()).doc);
  t.app.record('gespeichert', savedYs);
  t.app.record('hinweise', hints.map((h) => h.kind));
  const seen = {
    dateiHeil: !!lib.docs[P]?.ok,
    bibliothekKonsistent: lib.consistent,
    beideTabsGleich: JSON.stringify(ysA) === JSON.stringify(ysB),
    // beide Straßen gespeichert oder sichtbarer Hinweis auf den Konflikt
    nichtStillVerworfen: (savedYs?.includes(0) && savedYs?.includes(40)) || hints.length > 0,
    keineFehler: A.errors.length === 0 && B.errors.length === 0,
  };
  expect({ seen, savedYs, ysA, ysB, hints }, 'Stand nach Neuladen').toEqual({
    seen: { dateiHeil: true, bibliothekKonsistent: true, beideTabsGleich: true, nichtStillVerworfen: true, keineFehler: true },
    savedYs,
    ysA,
    ysB,
    hints,
  });
});

// ---------------------------------------------------------------- Projektliste

test('Zwei Tabs: A legt ein neues Projekt an — Liste in B nach Fokus und Neuladen aktuell, B bleibt auf seinem Projekt', async (t) => {
  const A = await tabA(t);
  const B = await openTab(A);
  const P = (await A.state()).id;
  await B.draw([[-60, 40], [60, 40]]);

  await A.page.bringToFront();
  await openFold(A.page);
  await A.page.click('#panel [data-action=project-new]');
  await expect.poll(async () => (await A.state()).id !== P, { message: 'A wechselt ins neue Projekt' });
  await A.settled();
  const N = (await A.state()).id;

  await B.focus();
  const seen = {};
  seen.listeNachFokus = await within(async () => (await B.list()).some((p) => p.id === N));
  const b1 = await B.state();
  seen.bBleibtNachFokus = b1.id === P && JSON.stringify(ysOf(b1.doc)) === '[40]';

  // B ändert weiter und speichert
  await B.draw([[-60, -40], [60, -40]]);
  let lib = await stored(B.page);
  seen.neuesProjektGespeichert = lib.projects.some((p) => p.id === N) && !!lib.docs[N]?.ok;
  seen.bStandGespeichert = JSON.stringify(lib.docs[P]?.ys) === '[-40,40]';
  seen.bibliothekKonsistent = lib.consistent;

  await B.reload();
  const b2 = await B.state();
  seen.bNachNeuladenAufSeinemProjekt = b2.id === P && JSON.stringify(ysOf(b2.doc)) === '[-40,40]';
  seen.listeNachNeuladen = (await B.list()).some((p) => p.id === N);
  await A.reload();
  seen.aNachNeuladenAufNeuemProjekt = (await A.state()).id === N;
  seen.keineFehler = A.errors.length === 0 && B.errors.length === 0;
  lib = await stored(A.page);
  t.app.record('seen', seen);
  expect({ seen, projekte: lib.projects.map((p) => p.name) }, 'neues Projekt aus Tab A').toEqual({
    seen: {
      listeNachFokus: true,
      bBleibtNachFokus: true,
      neuesProjektGespeichert: true,
      bStandGespeichert: true,
      bibliothekKonsistent: true,
      bNachNeuladenAufSeinemProjekt: true,
      listeNachNeuladen: true,
      aNachNeuladenAufNeuemProjekt: true,
      keineFehler: true,
    },
    projekte: lib.projects.map((p) => p.name),
  });
  expect(lib.projects.map((p) => p.id).sort(), 'beide Projekte im Verzeichnis').toEqual([N, P].sort());
});

test('Zwei Tabs: A benennt ein Projekt um — Liste in B nach Fokus und Neuladen aktuell, Umbenennung bleibt nach Speichern in B', async (t) => {
  const A = await tabA(t);
  const { P, Q } = await withSecondProject(A, 'Zweitprojekt');
  const B = await openTab(A);
  expect((await B.state()).id, 'B auf P').toBe(P);
  expect((await B.list()).find((p) => p.id === Q)?.name, 'B kennt Q').toBe('Zweitprojekt');

  const dlg = dialogs(A.page, A.errors);
  await A.page.bringToFront();
  await openFold(A.page);
  dlg.next({ type: 'prompt', accept: true, text: 'Umbenannt' });
  await listItem(A.page, Q).locator('[data-action=project-rename]').click();
  await expect.poll(async () => (await A.list()).find((p) => p.id === Q)?.name === 'Umbenannt', { message: 'A zeigt neuen Namen' });
  await A.settled();

  await B.focus();
  const seen = {};
  seen.listeNachFokus = await within(async () => (await B.list()).find((p) => p.id === Q)?.name === 'Umbenannt');
  await B.draw([[-60, 40], [60, 40]]);
  let lib = await stored(B.page);
  seen.nameImVerzeichnis = lib.projects.find((p) => p.id === Q)?.name === 'Umbenannt';
  seen.nameImStand = lib.docs[Q]?.name === 'Umbenannt';
  seen.bStandGespeichert = JSON.stringify(lib.docs[P]?.ys) === '[40]';
  seen.bibliothekKonsistent = lib.consistent;
  await B.reload();
  seen.bNachNeuladenAufP = (await B.state()).id === P;
  seen.listeBNachNeuladen = (await B.list()).find((p) => p.id === Q)?.name === 'Umbenannt';
  await A.reload();
  seen.listeANachNeuladen = (await A.list()).find((p) => p.id === Q)?.name === 'Umbenannt';
  seen.keineFehler = A.errors.length === 0 && B.errors.length === 0;
  lib = await stored(A.page);
  t.app.record('seen', seen);
  expect({ seen, projekte: lib.projects.map((p) => p.name).sort() }, 'Umbenennen in Tab A').toEqual({
    seen: {
      listeNachFokus: true,
      nameImVerzeichnis: true,
      nameImStand: true,
      bStandGespeichert: true,
      bibliothekKonsistent: true,
      bNachNeuladenAufP: true,
      listeBNachNeuladen: true,
      listeANachNeuladen: true,
      keineFehler: true,
    },
    projekte: ['E2E', 'Umbenannt'],
  });
});

test('Zwei Tabs: A löscht ein anderes Projekt — Liste in B nach Fokus und Neuladen ohne es, Speichern in B holt es nicht zurück', async (t) => {
  const A = await tabA(t);
  const { P, Q } = await withSecondProject(A, 'Wegwerfprojekt');
  const B = await openTab(A);
  expect((await B.list()).map((p) => p.id).sort(), 'B kennt beide').toEqual([P, Q].sort());

  const dlg = dialogs(A.page, A.errors);
  await A.page.bringToFront();
  await openFold(A.page);
  dlg.next({ type: 'confirm', accept: true });
  await listItem(A.page, Q).locator('[data-action=project-delete]').click();
  await expect.poll(async () => !(await A.list()).some((p) => p.id === Q), { message: 'A: Projekt gelöscht' });
  await A.settled();
  expect((await A.state()).id, 'A bleibt auf P').toBe(P);

  await B.focus();
  const seen = {};
  seen.listeNachFokus = await within(async () => !(await B.list()).some((p) => p.id === Q));
  await B.draw([[-60, 40], [60, 40]]);
  let lib = await stored(B.page);
  seen.geloeschtBleibtWeg = !lib.projects.some((p) => p.id === Q) && !(Q in lib.docs);
  seen.bStandGespeichert = JSON.stringify(lib.docs[P]?.ys) === '[40]';
  seen.bibliothekKonsistent = lib.consistent;
  await B.reload();
  seen.bNachNeuladenAufP = (await B.state()).id === P;
  seen.listeBNachNeuladen = !(await B.list()).some((p) => p.id === Q);
  await A.reload();
  seen.listeANachNeuladen = !(await A.list()).some((p) => p.id === Q);
  seen.keineFehler = A.errors.length === 0 && B.errors.length === 0;
  lib = await stored(A.page);
  t.app.record('seen', seen);
  expect({ seen, projekte: lib.projects.map((p) => p.name) }, 'Löschen in Tab A').toEqual({
    seen: {
      listeNachFokus: true,
      geloeschtBleibtWeg: true,
      bStandGespeichert: true,
      bibliothekKonsistent: true,
      bNachNeuladenAufP: true,
      listeBNachNeuladen: true,
      listeANachNeuladen: true,
      keineFehler: true,
    },
    projekte: ['E2E'],
  });
});

// ---------------------------------------------------------------- Offenes Projekt gelöscht

test('Zwei Tabs: A löscht das in B offene Projekt, B ändert weiter — kein Fehler, verständlicher Zustand, nichts geht verloren', async (t) => {
  const A = await tabA(t);
  const B = await openTab(A);
  const P = (await A.state()).id;

  const dlg = dialogs(A.page, A.errors);
  await A.page.bringToFront();
  await openFold(A.page);
  dlg.next({ type: 'confirm', accept: true });
  await listItem(A.page, P).locator('[data-action=project-delete]').click();
  await expect.poll(async () => (await A.state()).id !== P, { message: 'A wechselt in ein neues Projekt' });
  await A.settled();
  const M = (await A.state()).id;
  expect((await A.state()).name, 'A legt „Mein Stadtteil“ an').toBe('Mein Stadtteil');

  await B.focus();
  await B.draw([[-60, 40], [60, 40]]);
  const b = await B.state();
  const hintsB = (await B.hints()).filter(relevant);
  let lib = await stored(B.page);
  const seen = {};
  seen.keineFehlerInB = B.errors.length === 0;
  seen.bNichtFehlerhaft = b.state === 'saved' || b.state === 'readonly' || hintsB.length > 0;
  // neu angelegt (im Verzeichnis, B zeigt es) oder Hinweis
  seen.verstaendlich = hintsB.length > 0 || (lib.projects.some((p) => p.id === b.id) && (await B.list()).some((p) => p.id === b.id));
  seen.bAenderungErhalten = allYs(lib).includes(40);
  seen.projektAusAErhalten = lib.projects.some((p) => p.id === M) && !!lib.docs[M]?.ok;
  seen.bibliothekKonsistent = lib.consistent;
  await A.reload();
  seen.aNachNeuladenAufM = (await A.state()).id === M;
  seen.listeAMitM = (await A.list()).some((p) => p.id === M);
  await B.reload();
  const b2 = await B.state();
  await A.page.bringToFront();
  seen.bNachNeuladenNachvollziehbar = ysOf(b2.doc).includes(40) || hintsB.length > 0;
  seen.keineFehler = A.errors.length === 0 && B.errors.length === 0;
  lib = await stored(A.page);
  t.app.record('seen', seen);
  t.app.record('hinweiseB', hintsB.map((h) => h.kind));
  expect({ seen, projekte: lib.projects.map((p) => p.name).sort(), hinweiseB: hintsB }, 'gelöschtes Projekt in Tab B').toEqual({
    seen: {
      keineFehlerInB: true,
      bNichtFehlerhaft: true,
      verstaendlich: true,
      bAenderungErhalten: true,
      projektAusAErhalten: true,
      bibliothekKonsistent: true,
      aNachNeuladenAufM: true,
      listeAMitM: true,
      bNachNeuladenNachvollziehbar: true,
      keineFehler: true,
    },
    projekte: lib.projects.map((p) => p.name).sort(),
    hinweiseB: hintsB,
  });
});

// ---------------------------------------------------------------- Notkopie

test('Notkopie aus zwei Tabs: nur der geänderte Tab liefert sie, der saubere überschreibt sie nicht', async (t) => {
  const A = await tabA(t);
  const P = (await A.state()).id;
  const B = await openTab(A, { allow: SAVE_FAIL });
  const C = await openTab(A, { allow: SAVE_FAIL });

  await blockDocWrites(B);
  await B.draw([[-60, 0], [60, 0]]);
  expect((await B.state()).state, 'B: Speichern scheitert').toBe('error');
  const fromB = await leave(B);
  expect(fromB, 'Notkopie aus B').toEqual({ id: P, ys: [0] });
  const fromC = await leave(C);
  expect(fromC, 'sauberer Tab C lässt die Notkopie stehen').toEqual({ id: P, ys: [0] });
  expect(B.errors.concat(C.errors), 'B, C ohne Fehler').toEqual([]);

  await A.reload();
  const a = await A.state();
  const lib = await stored(A.page);
  expect(a.id, 'gleiches Projekt').toBe(P);
  expect(ysOf(a.doc), 'Notkopie aus B übernommen').toEqual([0]);
  expect(lib.docs[P], 'in IndexedDB geschrieben').toEqual({ ok: true, why: '', name: 'E2E', ys: [0] });
  expect(lib.pending, 'Notkopie verbraucht').toBe(null);
  expect(lib.consistent, 'Bibliothek konsistent').toBe(true);
  expect(a.state, 'gespeichert').toBe('saved');
  expect(a.readonly, 'nicht schreibgeschützt').toBe(false);
  await t.app.expectHealthy();
});

test('Notkopie aus zwei Tabs mit verschiedenen Änderungen: beim nächsten Start geht keine still verloren', async (t) => {
  const A = await tabA(t);
  const P = (await A.state()).id;
  const B = await openTab(A, { allow: SAVE_FAIL });
  const C = await openTab(A, { allow: SAVE_FAIL });

  await blockDocWrites(B);
  await blockDocWrites(C);
  await B.draw([[-60, 0], [60, 0]]);
  expect(await leave(B), 'Notkopie aus B').toEqual({ id: P, ys: [0] });
  await C.draw([[-60, 40], [60, 40]]);
  const fromC = await leave(C);
  expect(fromC?.id, 'Notkopie aus C für P').toBe(P);

  await A.reload();
  const a = await A.state();
  const lib = await stored(A.page);
  const hints = (await A.hints()).filter(relevant);
  const ys = allYs(lib);
  t.app.record('gespeichert', ys);
  t.app.record('hinweise', hints.map((h) => h.kind));
  const seen = {
    bibliothekKonsistent: lib.consistent,
    notkopieVerbraucht: lib.pending === null,
    nichtSchreibgeschuetzt: !a.readonly,
    // beide Stände erhalten (auch als eigenes Projekt) oder Hinweis beim Start
    keineStillVerloren: (ys.includes(0) && ys.includes(40)) || hints.length > 0,
    keineFehler: A.errors.length === 0 && B.errors.length === 0 && C.errors.length === 0,
  };
  expect({ seen, ys, notkopieC: fromC, hints }, 'nächster Start').toEqual({
    seen: { bibliothekKonsistent: true, notkopieVerbraucht: true, nichtSchreibgeschuetzt: true, keineStillVerloren: true, keineFehler: true },
    ys,
    notkopieC: fromC,
    hints,
  });
});

test('Notkopie eines veralteten Tabs überschreibt beim nächsten Start keinen neueren gespeicherten Stand', async (t) => {
  const A = await tabA(t);
  const P = (await A.state()).id;
  const B = await openTab(A, { allow: SAVE_FAIL });
  const C = await openTab(A);

  // C speichert normal, B kennt das nicht
  await C.draw([[-60, 40], [60, 40]]);
  expect((await stored(C.page)).docs[P]?.ys, 'C gespeichert').toEqual([40]);
  await blockDocWrites(B);
  await B.draw([[-60, 0], [60, 0]]);
  const fromB = await leave(B);
  expect(fromB, 'veraltete Notkopie aus B ohne Cs Straße').toEqual({ id: P, ys: [0] });
  expect(await leave(C), 'C sauber: Notkopie bleibt').toEqual({ id: P, ys: [0] });

  await A.reload();
  const a = await A.state();
  const lib = await stored(A.page);
  const hints = (await A.hints()).filter(relevant);
  const ys = allYs(lib);
  t.app.record('gespeichert', ys);
  t.app.record('hinweise', hints.map((h) => h.kind));
  const seen = {
    bibliothekKonsistent: lib.consistent,
    notkopieVerbraucht: lib.pending === null,
    neuererStandErhalten: ys.includes(40),
    notkopieErhaltenOderHinweis: ys.includes(0) || hints.length > 0,
    nichtSchreibgeschuetzt: !a.readonly,
    keineFehler: A.errors.length === 0 && B.errors.length === 0 && C.errors.length === 0,
  };
  expect({ seen, ys, hints }, 'nächster Start').toEqual({
    seen: { bibliothekKonsistent: true, notkopieVerbraucht: true, neuererStandErhalten: true, notkopieErhaltenOderHinweis: true, nichtSchreibgeschuetzt: true, keineFehler: true },
    ys,
    hints,
  });
});
