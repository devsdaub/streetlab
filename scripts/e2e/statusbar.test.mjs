// Statusleiste: Speicherzustand, Zähler, Zoom, Maßstab, Simulationsuhr, Aufnahme.
import { O, ll, test } from './lib.mjs';

// ---------------------------------------------------------------- Hilfen

/** Karte springen lassen; gibt nichts zurück (Karte nicht serialisieren) */
const jump = async (app, x, y, zoom) => {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
};

/** sichtbarer Zustand der Statusleiste */
const bar = (page) =>
  page.evaluate(() => {
    const q = (s) => document.querySelector(`#statusbar [data-status="${s}"]`);
    const shown = (el) => !!el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getClientRects().length > 0;
    const save = q('save');
    const clock = q('clock');
    const rec = q('rec');
    return {
      save: { state: save.dataset.state, text: save.textContent.trim(), title: save.title },
      roads: q('roads').textContent,
      junctions: q('junctions').textContent,
      zoom: q('zoom').textContent,
      scale: q('scale').textContent,
      clock: { shown: shown(clock), time: clock.querySelector('b')?.textContent ?? null, speed: clock.querySelector('span.muted')?.textContent ?? null },
      rec: rec ? { shown: shown(rec), text: [...rec.children].map((c) => c.textContent).filter(Boolean).join(' ') } : null,
    };
  });

/** wartet, bis die Zähler den erwarteten Text zeigen */
const expectCounts = async (app, expect, roads, junctions, note = '') => {
  await app.settled();
  await expect.poll(
    async () => {
      const b = await bar(app.page);
      return b.roads === roads && b.junctions === junctions;
    },
    { message: `${note}Zähler „${roads} · ${junctions}“`, timeout: 3000 },
  ).catch(async (e) => {
    const b = await bar(app.page);
    throw new Error(`${e.message} — angezeigt: „${b.roads} · ${b.junctions}“`);
  });
};

/** Straßen im Projekt (Wahrheit für den Zähler) */
const roadCount = (app) => app.ev(() => window.__streetlab.store.project.roads.length);

/** Kreuzungsbereiche laut Darstellung: Knoten ≥ 3 Arme, je Bereich einmal */
const junctionAreas = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const net = S.store.project.net;
    const keys = new Set();
    let nodes = 0;
    for (const id of Object.keys(net.nodes)) {
      if (S.net.armsAt(net, id).length < 3) continue;
      nodes++;
      keys.add(S.editor.getInfo(id)?.key ?? id);
    }
    return { nodes, areas: keys.size };
  });

/** Aufrufe von setSaveState mitschreiben (Zustand, Text, Titel direkt aus dem DOM) */
const watchSave = (page) =>
  page.evaluate(() => {
    const sb = window.__streetlab.shell.statusbar;
    const el = document.querySelector('#statusbar [data-status="save"]');
    const orig = sb.setSaveState.bind(sb);
    window.__saveLog = [];
    sb.setSaveState = (...a) => {
      orig(...a);
      window.__saveLog.push({ state: el.dataset.state, text: el.textContent.trim(), title: el.title });
    };
  });
const saveLog = (page) => page.evaluate(() => window.__saveLog);

/** gespeicherter Projektstand in IndexedDB */
const storedDoc = (page, projectId = null) =>
  page.evaluate(async (pid) => {
    const id = pid ?? window.__streetlab.store.projectId;
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('streetlab');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    try {
      return await new Promise((res, rej) => {
        const q = db.transaction('projects').objectStore('projects').get(`doc:${id}`);
        q.onsuccess = () => res(q.result ?? null);
        q.onerror = () => rej(q.error);
      });
    } finally {
      db.close();
    }
  }, projectId);

/** Maßstab wie in der Spezifikation: cm unter 1 m, eine Stelle unter 10 m, sonst ganze Meter */
const scaleText = (zoom, lat = O[1]) => {
  const mpp = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
  const n = (v, d) => v.toFixed(d).replace('.', ',');
  return mpp < 1 ? `1 px ≈ ${n(mpp * 100, 0)} cm` : `1 px ≈ ${n(mpp, mpp < 10 ? 1 : 0)} m`;
};

const CROSS_A = [[-60, 0], [60, 0]];
const CROSS_B = [[0, -50], [0, 50]];

// ---------------------------------------------------------------- Start

test('Statusleiste: leerer Start zeigt Grundzustand', async ({ page, app, expect }) => {
  const b = await bar(page);
  expect(b.save, 'Speicherzustand').toEqual({ state: 'saved', text: 'Im Browser gespeichert', title: 'Gespeichert' });
  expect(await app.saveState(), 'Store gespeichert').toBe('saved');
  expect(b.roads).toBe('0 Straßen');
  expect(b.junctions).toBe('0 Kreuzungen');
  expect(b.zoom).toBe('Zoom 17,6');
  expect(b.scale, 'Maßstab').toMatch(/^1 px ≈ \d+ cm$/);
  expect(b.scale, 'Maßstab bei Zoom 17,6').toBe('1 px ≈ 26 cm');
  expect(b.clock.shown, 'Uhr verborgen').toBe(false);
  expect(b.rec?.shown ?? false, 'Aufnahme-Anzeige verborgen').toBe(false);
  // alle Bausteine stehen in der sichtbaren Leiste
  const visible = await page.evaluate(() =>
    ['save', 'roads', 'junctions', 'zoom', 'scale'].every((s) => {
      const el = document.querySelector(`#statusbar [data-status="${s}"]`);
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom <= innerHeight && r.top >= 0;
    }),
  );
  expect(visible, 'Statusleiste sichtbar im Fenster').toBe(true);
  app.record('start', b);
});

// ---------------------------------------------------------------- Zähler

test('Zähler: erste Straße Einzahl, zweite Mehrzahl', async ({ app, expect }) => {
  await app.draw([[-60, -30], [60, -30]]);
  expect(await roadCount(app), 'Straßen im Projekt').toBe(1);
  await expectCounts(app, expect, '1 Straße', '0 Kreuzungen', 'erste Straße: ');
  await app.draw([[-60, 30], [60, 30]]);
  expect(await roadCount(app), 'Straßen im Projekt').toBe(2);
  await expectCounts(app, expect, '2 Straßen', '0 Kreuzungen', 'zweite Straße: ');
  await app.expectHealthy();
  app.record('zähler', await bar(app.page));
});

test('Zähler: Kreuz mit vier Armen ist eine Kreuzung', async ({ app, expect }) => {
  await app.draw(CROSS_A);
  await app.draw(CROSS_B);
  const nodes = await app.nodes();
  expect(nodes.filter((n) => n.arms === 4), 'Knoten mit 4 Armen').toHaveLength(1);
  expect(nodes.filter((n) => n.arms === 3), 'Knoten mit 3 Armen').toHaveLength(0);
  expect(await junctionAreas(app), 'Kreuzungsbereiche').toEqual({ nodes: 1, areas: 1 });
  const roads = await roadCount(app);
  await expectCounts(app, expect, `${roads} ${roads === 1 ? 'Straße' : 'Straßen'}`, '1 Kreuzung');
  await app.expectHealthy();
  app.record('kreuz', { roads, bar: await bar(app.page) });
});

test('Zähler: T-Einmündung mit drei Armen zählt', async ({ app, expect }) => {
  await app.draw(CROSS_A);
  await app.draw([[0, -50], [0, 0]]);
  const nodes = await app.nodes();
  expect(nodes.filter((n) => n.arms === 3), 'Knoten mit 3 Armen').toHaveLength(1);
  expect(nodes.filter((n) => n.arms >= 4), 'keine 4er-Knoten').toHaveLength(0);
  expect(await junctionAreas(app)).toEqual({ nodes: 1, areas: 1 });
  const roads = await roadCount(app);
  await expectCounts(app, expect, `${roads} ${roads === 1 ? 'Straße' : 'Straßen'}`, '1 Kreuzung');
  await app.expectHealthy();
  app.record('t', { roads, bar: await bar(app.page) });
});

test('Zähler: Durchgangsknoten mit zwei Armen zählt nicht', async ({ app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.draw([[0, 0], [60, 20]]);
  const nodes = await app.nodes();
  expect(nodes.filter((n) => n.arms === 2), 'Knoten mit 2 Armen').toHaveLength(1);
  expect(nodes.filter((n) => n.arms >= 3), 'keine Kreuzungsknoten').toHaveLength(0);
  const roads = await roadCount(app);
  expect(roads, 'Straßen im Projekt').toBeGreaterThanOrEqual(1);
  await expectCounts(app, expect, `${roads} ${roads === 1 ? 'Straße' : 'Straßen'}`, '0 Kreuzungen');
  await app.expectHealthy();
  app.record('durchgang', { roads, bar: await bar(app.page) });
});

test('Zähler: Kreuzungsbereich aus mehreren Knoten zählt einmal', async ({ app, expect }) => {
  // zwei nahe Parallelstraßen, eine Querstraße: zwei Knoten, ein Bereich
  await app.draw([[-70, 0], [70, 0]]);
  await app.draw([[-70, 12], [70, 12]]);
  await app.draw([[0, -50], [0, 60]]);
  const nodes = await app.nodes();
  expect(nodes.filter((n) => n.arms === 4), 'zwei Knoten mit 4 Armen').toHaveLength(2);
  const j = await junctionAreas(app);
  expect(j, 'zwei Knoten bilden einen Bereich').toEqual({ nodes: 2, areas: 1 });
  const roads = await roadCount(app);
  await expectCounts(app, expect, `${roads} ${roads === 1 ? 'Straße' : 'Straßen'}`, '1 Kreuzung');
  await app.expectHealthy();
  app.record('bereich', { roads, bar: await bar(app.page) });
});

test('Zähler: Rückgängig, Wiederholen und Projektwechsel', async ({ page, app, expect }) => {
  await app.draw(CROSS_A);
  await expectCounts(app, expect, '1 Straße', '0 Kreuzungen', 'eine Straße: ');
  await app.draw(CROSS_B);
  const roads = await roadCount(app);
  const full = `${roads} Straßen`;
  await expectCounts(app, expect, full, '1 Kreuzung', 'Kreuz: ');

  await app.undo();
  expect(await roadCount(app), 'nach Rückgängig').toBe(1);
  await expectCounts(app, expect, '1 Straße', '0 Kreuzungen', 'Rückgängig: ');
  await app.undo();
  await expectCounts(app, expect, '0 Straßen', '0 Kreuzungen', 'zweimal Rückgängig: ');
  await app.redo();
  await expectCounts(app, expect, '1 Straße', '0 Kreuzungen', 'Wiederholen: ');
  await app.redo();
  await expectCounts(app, expect, full, '1 Kreuzung', 'zweimal Wiederholen: ');

  // neues Projekt über die Seitenleiste
  await page.click('#statusbar [data-status="save"]');
  await page.waitForSelector('#panel details[data-fold="file"][open] [data-action="project-new"]');
  await page.click('#panel [data-action="project-new"]');
  await expect.poll(async () => (await app.ev(() => window.__streetlab.store.projects().length)) === 2, { message: 'zweites Projekt' });
  await expectCounts(app, expect, '0 Straßen', '0 Kreuzungen', 'neues Projekt: ');
  expect((await bar(page)).save.text, 'neues Projekt gespeichert').toBe('Im Browser gespeichert');

  // zurück zum ersten Projekt
  await page.click('#statusbar [data-status="save"]');
  await page.waitForSelector('#panel details[data-fold="file"][open] [data-action="project-open"]');
  await page.click('#panel [data-action="project-open"]');
  await expect.poll(async () => (await app.project()).name === 'E2E', { message: 'Projekt E2E offen' });
  await expectCounts(app, expect, full, '1 Kreuzung', 'zurückgewechselt: ');
  await app.expectHealthy();
  app.record('wechsel', { roads, bar: await bar(page) });
});

// ---------------------------------------------------------------- Speicherzustand

test('Speicherzustand: Änderung zeigt dirty, saving, dann saved', async ({ page, app, expect }) => {
  await watchSave(page);
  await app.draw(CROSS_A);
  const log = await saveLog(page);
  const states = log.map((e) => e.state);
  const iDirty = states.indexOf('dirty');
  const iSaving = states.indexOf('saving', iDirty);
  const iSaved = states.indexOf('saved', iSaving);
  expect(iDirty >= 0 && iSaving > iDirty && iSaved > iSaving, `Reihenfolge dirty → saving → saved: ${JSON.stringify(states)}`).toBe(true);
  expect(log[iDirty], 'dirty').toEqual({ state: 'dirty', text: 'Ungespeicherte Änderungen', title: 'Ungespeicherte Änderungen' });
  expect(log[iSaving], 'saving').toEqual({ state: 'saving', text: 'Speichert …', title: 'Wird gespeichert …' });
  expect(log[iSaved], 'saved').toEqual({ state: 'saved', text: 'Im Browser gespeichert', title: 'Gespeichert' });
  // Endzustand und echter Inhalt im Speicher
  expect((await bar(page)).save, 'Ende').toEqual({ state: 'saved', text: 'Im Browser gespeichert', title: 'Gespeichert' });
  const raw = await storedDoc(page);
  expect(typeof raw, 'Projekt in IndexedDB').toBe('string');
  expect(JSON.parse(raw), 'gespeicherter Stand = aktueller Stand').toEqual(await app.project());
  app.record('ablauf', log.slice(iDirty, iSaved + 1));
});

test('Speicherzustand: Schreibfehler zeigt error, Erneut versuchen speichert', async ({ page, app, expect }) => {
  app.allowConsole(/Speichern fehlgeschlagen/);
  await app.draw(CROSS_A);
  const before = await storedDoc(page);
  // IndexedDB-Schreiben für Projektstände scheitert
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.__restorePut = () => (IDBObjectStore.prototype.put = put);
    IDBObjectStore.prototype.put = function (v, k) {
      if (String(k).startsWith('doc:')) throw new DOMException('Kontingent überschritten', 'QuotaExceededError');
      return put.call(this, v, k);
    };
  });
  await app.draw(CROSS_B);
  let b = await bar(page);
  expect(b.save.state, 'data-state').toBe('error');
  expect(b.save.text).toBe('Speichern fehlgeschlagen');
  expect(b.save.title, 'langer Text im title').toBe('Speichern fehlgeschlagen: Kontingent überschritten');
  expect(await app.saveState()).toBe('error');
  expect(await storedDoc(page), 'Speicher unverändert').toBe(before);
  const banner = await page.evaluate(() => {
    const el = document.querySelector('.save-banner');
    return el && getComputedStyle(el).display !== 'none' ? { state: el.dataset.state, text: el.querySelector('.save-banner-text')?.textContent } : null;
  });
  expect(banner, 'Hinweis oben').toEqual({ state: 'error', text: 'Speichern fehlgeschlagen: Kontingent überschritten' });

  // Speicher wieder heil: Erneut versuchen
  await page.evaluate(() => window.__restorePut());
  await page.click('.save-banner >> text=Erneut versuchen');
  await app.settled();
  b = await bar(page);
  expect(b.save, 'nach Erneut versuchen').toEqual({ state: 'saved', text: 'Im Browser gespeichert', title: 'Gespeichert' });
  expect(JSON.parse(await storedDoc(page)), 'jetzt gespeichert').toEqual(await app.project());
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('.save-banner')).display), 'Hinweis weg').toBe('none');
  app.record('fehler', b.save);
});

test('Speicherzustand: unlesbares Projekt ist schreibgeschützt', async ({ page, app, expect }) => {
  app.allowConsole(/ließ sich nicht lesen/);
  await app.draw(CROSS_A);
  const id = await app.ev(() => window.__streetlab.store.projectId);
  // gespeicherten Stand zerstören, dann neu laden
  await page.evaluate(async () => {
    const id = window.__streetlab.store.projectId;
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('streetlab');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    await new Promise((res, rej) => {
      const tx = db.transaction('projects', 'readwrite');
      tx.objectStore('projects').put('kaputt{', `doc:${id}`);
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  });
  await app.reload();
  await jump(app, 0, 0, 17.6);
  let b = await bar(page);
  expect(b.save.state, 'data-state').toBe('readonly');
  expect(b.save.text).toBe('Schreibgeschützt');
  expect(b.save.title, 'langer Text').toBe('Schreibgeschützt — Änderungen werden nicht gespeichert');
  await expectCounts(app, expect, '0 Straßen', '0 Kreuzungen', 'leer schreibgeschützt: ');
  // Änderung bleibt schreibgeschützt, Speicher unangetastet
  await app.draw(CROSS_B);
  await expectCounts(app, expect, '1 Straße', '0 Kreuzungen', 'nach Zeichnen: ');
  b = await bar(page);
  expect(b.save.state, 'bleibt schreibgeschützt').toBe('readonly');
  expect(b.save.text).toBe('Schreibgeschützt');
  expect(await app.ev(() => window.__streetlab.store.projectId), 'kein beschreibbares Projekt').toBe(null);
  expect(await storedDoc(page, id), 'Speicher unverändert').toBe('kaputt{');
  app.record('readonly', b.save);
});

test('Speicherzustand: verknüpfte Datei zeigt Dateinamen', async ({ page, app, expect }) => {
  // Dateiwahl gestubbt: echter Handle aus dem privaten Dateisystem des Browsers
  await page.evaluate(() => {
    window.__picked = [];
    window.showSaveFilePicker = async (opts) => {
      window.__picked.push(opts?.suggestedName ?? null);
      const root = await navigator.storage.getDirectory();
      return root.getFileHandle(opts?.suggestedName ?? 'projekt.streetlab.json', { create: true });
    };
  });
  const readFile = (name) =>
    page.evaluate(async (n) => {
      const root = await navigator.storage.getDirectory();
      return (await (await root.getFileHandle(n)).getFile()).text();
    }, name);

  await app.draw(CROSS_A);
  // Seitenleiste neu aufbauen, damit der Verknüpfen-Knopf erscheint
  await page.click('#statusbar [data-status="save"]');
  await page.waitForSelector('#panel details[data-fold="file"][open] [data-action="project-link"]');
  await page.click('#panel [data-action="project-link"]');
  await expect.poll(async () => (await bar(page)).save.text === 'Gespeichert · E2E.streetlab.json', { message: 'Dateiname im Speicherzustand' });
  expect(await page.evaluate(() => window.__picked), 'vorgeschlagener Name').toEqual(['E2E.streetlab.json']);
  await app.settled();
  expect(JSON.parse(await readFile('E2E.streetlab.json')), 'Datei enthält Stand').toEqual(await app.project());

  // Änderung wird in die Datei mitgespeichert
  await app.draw(CROSS_B);
  let b = await bar(page);
  expect(b.save, 'nach Änderung').toEqual({ state: 'saved', text: 'Gespeichert · E2E.streetlab.json', title: 'Gespeichert' });
  expect(JSON.parse(await readFile('E2E.streetlab.json')), 'Datei nachgeführt').toEqual(await app.project());

  // nach Neuladen bleibt die Verknüpfung
  await app.reload();
  await expect.poll(async () => (await bar(page)).save.text === 'Gespeichert · E2E.streetlab.json', { message: 'Verknüpfung nach Neuladen' });
  b = await bar(page);
  expect(b.save.state).toBe('saved');
  app.record('datei', b.save);
});

test('Speicherzustand: Klick öffnet Seitenleiste mit Projekten, hebt Auswahl auf', async ({ page, app, expect }) => {
  await app.draw(CROSS_A);
  await app.key('Escape');
  await app.click(-30, 0);
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Straße gewählt').toBeTruthy();
  // Seitenleiste ausblenden (Taste P), Projekte zugeklappt
  await page.keyboard.press('p');
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('panel-hidden')), { message: 'Seitenleiste aus' });
  expect(await page.locator('#panel details[data-fold="file"]').count(), 'Straßenansicht ohne Projekte').toBe(0);

  await page.click('#statusbar [data-status="save"]');
  await expect.poll(
    () =>
      page.evaluate(() => {
        const d = document.querySelector('#panel details[data-fold="file"]');
        return !document.documentElement.classList.contains('panel-hidden') && !!d?.open;
      }),
    { message: 'Seitenleiste offen, Projekte aufgeklappt' },
  );
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Auswahl aufgehoben').toBeFalsy();
  expect(await page.getAttribute('#panel', 'aria-hidden'), 'Seitenleiste zugänglich').toBe('false');
  expect(await page.locator('#panel details[data-fold="file"] [data-save-status]').textContent(), 'Statuszeile in Projekte').toBe('Gespeichert');
  expect(await page.locator('#panel details[data-fold="file"]').isVisible(), 'Projekte sichtbar').toBe(true);
  // nochmal klicken: bleibt offen
  await page.click('#statusbar [data-status="save"]');
  await app.settled();
  expect(await page.evaluate(() => !document.documentElement.classList.contains('panel-hidden') && document.querySelector('#panel details[data-fold="file"]').open), 'bleibt offen').toBe(true);
});

// ---------------------------------------------------------------- Zoom und Maßstab

test('Zoom und Maßstab folgen der Karte (cm, eine Stelle, ganze Meter)', async ({ page, app, expect }) => {
  const cases = [
    [17.6, 'Zoom 17,6', '1 px ≈ 26 cm'],
    [20, 'Zoom 20,0', '1 px ≈ 5 cm'],
    [16.5, 'Zoom 16,5', '1 px ≈ 56 cm'],
    [15, 'Zoom 15,0', '1 px ≈ 1,6 m'],
    [14.3, 'Zoom 14,3', '1 px ≈ 2,6 m'],
    [13.5, 'Zoom 13,5', '1 px ≈ 4,5 m'],
    [12, 'Zoom 12,0', '1 px ≈ 13 m'],
  ];
  const seen = [];
  for (const [z, zoomText, scale] of cases) {
    await jump(app, 0, 0, z);
    expect(await app.ev(() => window.__streetlab.map.getZoom()), `Karte auf ${z}`).toBeCloseTo(z, 1e-9);
    const b = await bar(page);
    expect(b.zoom, `Zoomtext bei ${z}`).toBe(zoomText);
    expect(b.scale, `Maßstab bei ${z}`).toBe(scale);
    expect(b.scale, `Formel bei ${z}`).toBe(scaleText(z));
    seen.push([b.zoom, b.scale]);
  }
  // Text kommt ein Bild nach der Bewegung, nicht später
  const next = await page.evaluate(async () => {
    const S = window.__streetlab;
    S.map.jumpTo({ zoom: 18.2 });
    const el = document.querySelector('#statusbar [data-status="zoom"]');
    const sync = el.textContent;
    await new Promise((r) => requestAnimationFrame(r));
    return { sync, frame: el.textContent };
  });
  expect(next.frame, 'nach einem Bild').toBe('Zoom 18,2');
  expect(next.sync, 'nicht vor dem Bild (gebündelt)').toBe('Zoom 12,0');
  await app.settled();
  expect((await bar(page)).scale).toBe(scaleText(18.2));
  await jump(app, 0, 0, 17.6);
  app.record('zoom', seen);
});

// ---------------------------------------------------------------- Simulationsuhr

/** Klick auf einen Knopf der Seitenleiste (Simulation) */
const simClick = (page, action) => page.click(`#panel [data-action="${action}"]`);
const clockIs = async (page, expect, time, speed, message) => {
  await expect
    .poll(async () => {
      const c = (await bar(page)).clock;
      return c.shown && c.time === time && c.speed === speed;
    }, { message, timeout: 8000 })
    .catch(async (e) => {
      throw new Error(`${e.message} — angezeigt: ${JSON.stringify((await bar(page)).clock)}`);
    });
};

test('Simulationsuhr: Start 06:00, Zeitraffer, Mitternacht, Beenden', async ({ page, app, expect }) => {
  await app.draw(CROSS_A);
  await app.draw(CROSS_B);
  await app.key('Escape');
  expect((await bar(page)).clock.shown, 'vor Start verborgen').toBe(false);
  // Starten und sofort anhalten (ein Schritt, keine Rechenzeit vergeht)
  await page.evaluate(() => {
    document.querySelector('#panel [data-action="sim-toggle"]').click();
    document.querySelector('#panel [data-action="sim-toggle"]').click();
  });
  expect(await app.ev(() => !!window.__streetlab.sim.sim && !window.__streetlab.sim.running), 'aktiv, angehalten').toBe(true);
  await clockIs(page, expect, '06:00:00', '1×', 'Uhr nach Start');

  // laufen lassen: Uhr zählt weiter
  await simClick(page, 'sim-toggle');
  await expect.poll(async () => {
    const t = (await bar(page)).clock.time;
    return t && t > '06:00:00';
  }, { message: 'Uhr läuft', timeout: 10000 });
  await simClick(page, 'sim-toggle');
  expect(await app.ev(() => window.__streetlab.sim.running), 'angehalten').toBe(false);
  // Neu beginnen: Uhr zurück auf Startzeit
  await simClick(page, 'sim-restart');
  await clockIs(page, expect, '06:00:00', '1×', 'nach Neu beginnen');

  // Zeitraffer über die Seitenleiste
  await page.click('#panel [data-action="sim-speed"] [data-value="10"]');
  await clockIs(page, expect, '06:00:00', '10×', 'Zeitraffer 10×');

  // Beginn 23 Uhr, vorspulen über Mitternacht
  await page.selectOption('#panel [data-action="sim-start"]', '23');
  await clockIs(page, expect, '23:00:00', '10×', 'Beginn 23 Uhr');
  await simClick(page, 'sim-ff15');
  await clockIs(page, expect, '23:15:00', '10×', 'plus 15 min');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null), { message: 'Vorspulen fertig' });
  await simClick(page, 'sim-ff60');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null), { message: 'Vorspulen fertig', timeout: 30000 });
  const clock = await app.ev(() => window.__streetlab.sim.stats.clock);
  expect(clock, 'Simulationsuhr über Mitternacht').toBeCloseTo(23 * 3600 + 900 + 3600, 0.01);
  // Anzeige = Uhr modulo 24 h, abgerundet
  const day = clock % 86400;
  const want = [day / 3600, (day % 3600) / 60, day % 60].map((v) => String(Math.floor(v)).padStart(2, '0')).join(':');
  await clockIs(page, expect, want, '10×', 'nach Mitternacht umgebrochen');
  expect(want, 'Stunde nach Umbruch').toMatch(/^00:1[45]:\d\d$/);

  // Beenden blendet aus
  await simClick(page, 'sim-stop');
  await expect.poll(async () => !(await bar(page)).clock.shown, { message: 'Uhr ausgeblendet' });
  expect(await app.ev(() => window.__streetlab.sim.sim), 'Simulation beendet').toBe(null);
  app.record('uhr', (await app.project()).sim ?? null);
});

test('Simulationsuhr: Vorspulen über Mitternacht zeigt volle Minute', async ({ page, app, expect }) => {
  await app.draw(CROSS_A);
  await app.key('Escape');
  await page.evaluate(() => {
    document.querySelector('#panel [data-action="sim-toggle"]').click();
    document.querySelector('#panel [data-action="sim-toggle"]').click();
  });
  await page.selectOption('#panel [data-action="sim-start"]', '23');
  await clockIs(page, expect, '23:00:00', '1×', 'Beginn 23 Uhr');
  await simClick(page, 'sim-ff15');
  await clockIs(page, expect, '23:15:00', '1×', 'plus 15 min');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null), { message: 'Vorspulen fertig' });
  await simClick(page, 'sim-ff60');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null), { message: 'Vorspulen fertig', timeout: 30000 });
  app.record('uhr-roh', await app.ev(() => window.__streetlab.sim.stats.clock));
  // 23:00 + 15 min + 1 h = 00:15:00
  await clockIs(page, expect, '00:15:00', '1×', '23:00 + 1:15 h');
});

test('Simulationsuhr: Zeitraffer aus der Befehlspalette erscheint sofort', async ({ page, app, expect }) => {
  await app.draw(CROSS_A);
  await app.key('Escape');
  await page.evaluate(() => {
    document.querySelector('#panel [data-action="sim-toggle"]').click();
    document.querySelector('#panel [data-action="sim-toggle"]').click();
  });
  await clockIs(page, expect, '06:00:00', '1×', 'Uhr nach Start');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal-input');
  await page.fill('.pal-input', 'Zeitraffer 30');
  await page.click('[data-command="sim-speed-30"]');
  expect(await app.ev(() => window.__streetlab.sim.speed), 'Zeitraffer gesetzt').toBe(30);
  await app.settled();
  await clockIs(page, expect, '06:00:00', '30×', 'Statusleiste zeigt 30×');
});

// ---------------------------------------------------------------- Aufnahme

test('Aufnahme-Anzeige erscheint und verschwindet nach Klick', async ({ page, app, expect }) => {
  expect((await bar(page)).rec.shown, 'vorher verborgen').toBe(false);
  // Speichern der Datei abgefangen (kein Download im Test)
  await page.evaluate(() => {
    window.__videos = [];
    window.__streetlab.recorder.onSave = (blob, name) => window.__videos.push({ size: blob.size, name });
  });
  // Start über die Befehlspalette, Anzeige im selben Augenblick lesen
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal-input');
  await page.fill('.pal-input', 'Video aufnehmen');
  const first = await page.evaluate(() => {
    document.querySelector('[data-command="record"]').click();
    const rec = document.querySelector('#statusbar [data-status="rec"]');
    return { hidden: rec.hidden, text: [...rec.children].map((c) => c.textContent).filter(Boolean).join(' ') };
  });
  expect(first, 'Anzeige beim Start').toEqual({ hidden: false, text: 'Aufnahme 0:00 Klick beendet' });
  let b = await bar(page);
  expect(b.rec.shown, 'sichtbar').toBe(true);
  expect(await app.ev(() => window.__streetlab.recorder.recording), 'nimmt auf').toBe(true);
  // Zeit zählt hoch
  await expect.poll(async () => (await bar(page)).rec.text === 'Aufnahme 0:01 Klick beendet', { message: 'Anzeige 0:01', timeout: 4000 });

  await page.click('#statusbar [data-status="rec"]');
  await expect.poll(async () => !(await bar(page)).rec.shown, { message: 'Anzeige weg' });
  expect(await app.ev(() => window.__streetlab.recorder.recording), 'Aufnahme beendet').toBe(false);
  const toastText = await expect.poll(
    () => page.evaluate(() => [...document.querySelectorAll('[data-toast] .toast-text')].map((t) => t.textContent).find((t) => /^Video gespeichert|^Die Aufnahme war leer/.test(t)) ?? null),
    { message: 'Hinweis nach Aufnahme', timeout: 8000 },
  );
  // Inhalt hängt an der Bildrate des Browsers: nur Hinweis prüfen, nicht aufzeichnen
  expect(toastText, 'Hinweis nach Aufnahme').toMatch(/^(Video gespeichert \(\d+,\d MB\)\.|Die Aufnahme war leer\.)$/);
  const videos = await page.evaluate(() => window.__videos);
  if (toastText.startsWith('Video')) {
    expect(videos, 'eine Videodatei').toHaveLength(1);
    expect(videos[0].name, 'Dateiname').toMatch(/^E2E-\d{4}-\d{2}-\d{2}-\d{4}\.webm$/);
    expect(videos[0].size, 'Datei nicht leer').toBeGreaterThan(0);
  } else expect(videos, 'leer: keine Datei').toHaveLength(0);
});
