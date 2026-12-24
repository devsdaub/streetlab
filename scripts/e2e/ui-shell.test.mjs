// Oberflächenrahmen: Werkzeug-Dock, Modus-Hinweis, Tastenkürzel, Seitenleiste, Thema, Einführung, Toasts.
import { ExpectError, test } from './lib.mjs';

// ---------------------------------------------------------------- Erwartete Werte

/** Werkzeuge im Dock: Modus, Name, Taste, Hinweistext */
const TOOLS = [
  ['select', 'Auswählen', 'V', 'Straßen, Streifen und Kreuzungen anklicken und bearbeiten'],
  ['draw', 'Straße zeichnen', 'D', 'Klicken setzt Punkte · Doppelklick oder Enter beendet · G Fang · Alt kehrt Fang um'],
  ['curve', 'Kurve', 'K', 'Am Straßenende beginnen: der Bogen läuft tangential heraus · sonst legt der 2. Klick die Richtung fest'],
  ['roundabout', 'Kreisverkehr', 'R', 'Auf eine Kreuzung drücken und nach außen ziehen · Klick: 15 m · unter 10 m Mini-Kreisel'],
  ['section', 'Abschnitt ziehen', 'A', 'Auf einer Straße entlangziehen: dort gilt der gewählte Querschnitt'],
  ['split', 'Straße teilen', 'S', 'Auf die Straße klicken, wo ein neuer Abschnitt beginnen soll'],
  ['import', 'Bestand übernehmen', 'B', 'Mit gedrückter Maustaste den Bereich umfahren, dessen Straßen aus OpenStreetMap übernommen werden'],
  ['measure', 'Messen', 'M', 'Klicken setzt Punkte · erster Punkt schließt die Fläche · Enter beendet · Rücktaste zurück'],
].map(([mode, label, key, hint]) => ({ mode, label, key, hint }));
const TOOL = Object.fromEntries(TOOLS.map((t) => [t.mode, t]));
/** Werkzeuge mit eigener Taste, die ohne Auswahl wirken */
const KEYED = ['draw', 'curve', 'roundabout', 'section', 'import', 'measure'];
const NO_CONTROLS = ['roundabout', 'split', 'import', 'measure'];
const DOCK_ORDER = ['select', '|', 'draw', 'curve', 'roundabout', 'section', 'split', '|', 'import', 'measure', '|', 'undo', 'redo', 'snapping', '|', 'sim-play'];
const DOCK_LABELS = {
  select: 'Auswählen (V)',
  draw: 'Straße zeichnen (D)',
  curve: 'Kurve (K)',
  roundabout: 'Kreisverkehr (R)',
  section: 'Abschnitt ziehen (A)',
  split: 'Straße teilen (S)',
  import: 'Bestand übernehmen (B)',
  measure: 'Messen (M)',
  undo: 'Rückgängig (Strg+Z)',
  redo: 'Wiederholen (Strg+Y)',
  snapping: 'Fang (G)',
  'sim-play': 'Simulation starten (Leertaste)',
};
const DOCK_KEYS = { undo: 'Strg+Z', redo: 'Strg+Y', snapping: 'G', 'sim-play': 'Leertaste' };
const SNAP_ON = 'Fang ist an · Alt zeichnet frei';
const SNAP_OFF = 'Fang ist aus · Alt fängt';
const PRESET0 = 'Wohnstraße, beidseitig Parken';
const PRESET1 = 'Hauptstraße 2+2';
/** Pfade der Icons (Statusleiste, Dock) zum Wiedererkennen */
const SUN_D = 'M8 5.5a2.5 2.5 0 110 5 2.5 2.5 0 010-5zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1';
const MOON_D = 'M13 9.5A5.5 5.5 0 016.5 3a5.5 5.5 0 106.5 6.5z';

// ---------------------------------------------------------------- Hilfen

/** Zustand von Editor, Fang und Simulation */
const state = (app) =>
  app.ev(() => {
    const s = window.__streetlab;
    return {
      mode: s.editor.mode,
      snapping: s.editor.snapping,
      running: s.sim.running,
      selectedId: s.editor.selectedId,
      selectedNode: s.editor.selectedNode,
      laneEdit: s.editor.laneEdit,
    };
  });

/** Dock-Knöpfe: an, gedrückt, deaktiviert */
const dockState = (page) =>
  page.$$eval('.tooldock [data-tool]', (els) =>
    Object.fromEntries(els.map((b) => [b.dataset.tool, { on: b.classList.contains('on'), pressed: b.getAttribute('aria-pressed'), disabled: b.disabled }])),
  );

/** genau dieses Werkzeug ist im Dock gedrückt */
async function expectOnlyOn(page, expect, mode, note) {
  const d = await dockState(page);
  for (const [m, s] of Object.entries(d)) {
    expect(s.on, `${note}: ${m} .on`).toBe(m === mode);
    expect(s.pressed, `${note}: ${m} aria-pressed`).toBe(String(m === mode));
  }
}

const setMode = async (app, m) => {
  await app.ev((m) => window.__streetlab.editor.setMode(m), m);
  await app.settled();
};

/** Taste drücken und Ruhe abwarten */
const press = async (app, k) => {
  await app.page.keyboard.press(k);
  await app.settled();
};

/** Straße zeichnen, danach Auswahl aufheben (wahlweise behalten) */
async function road(app, pts, { keep = false } = {}) {
  await app.draw(pts);
  if (!keep) await app.ev(() => window.__streetlab.editor.select(null));
  await app.settled();
  return app.ev(() => window.__streetlab.editor.selectedId);
}

/** Straße wählen per Klick in die Karte */
async function pickRoad(app, x, y) {
  await setMode(app, 'select');
  await app.click(x, y);
  await app.settled();
  const id = await app.ev(() => window.__streetlab.editor.selectedId);
  if (!id) throw new ExpectError(`Klick auf (${x}, ${y}) wählt keine Straße`);
  return id;
}

const hint = (page) =>
  page.$eval('.mode-hint', (el) => ({
    show: el.classList.contains('show'),
    mode: el.dataset.mode,
    ico: !!el.querySelector('.mh-ico svg'),
    bold: el.querySelector('.mh-text b')?.textContent ?? null,
    text: el.querySelector('.mh-text span')?.textContent ?? null,
    exit: el.querySelector('[data-action=exit-tool]')?.textContent ?? null,
    exitKbd: el.querySelector('[data-action=exit-tool] kbd')?.textContent ?? null,
    controls: !!el.querySelector('.mh-controls'),
    preset: el.querySelector('[data-action=draw-preset] .preset-button-name')?.textContent ?? null,
    thumb: el.querySelector('[data-action=draw-preset] .mini-thumb')?.innerHTML ?? null,
    level: [...(el.querySelector('select[data-action=draw-level]')?.options ?? [])].map((o) => `${o.value}:${o.textContent}`),
    levelValue: el.querySelector('select[data-action=draw-level]')?.value ?? null,
    brush: [...(el.querySelector('select[data-action=brush-target]')?.options ?? [])].map((o) => `${o.value}:${o.textContent}`),
    brushValue: el.querySelector('select[data-action=brush-target]')?.value ?? null,
    opacity: getComputedStyle(el).opacity,
    visibility: getComputedStyle(el).visibility,
  }));

const htmlState = (page) =>
  page.evaluate(() => ({
    panelHidden: document.documentElement.classList.contains('panel-hidden'),
    ariaHidden: document.getElementById('panel').getAttribute('aria-hidden'),
    expanded: document.querySelector('[data-action=panel-tab]').getAttribute('aria-expanded'),
    theme: document.documentElement.dataset.theme,
  }));

/** Zustand beim Parsen (vor dem App-Modul): Klasse und Thema */
const watchFirstPaint = (page) =>
  page.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      if (document.readyState !== 'interactive' || window.__e2eFirst) return;
      const d = document.documentElement;
      window.__e2eFirst = { panelHidden: d.classList.contains('panel-hidden'), theme: d.dataset.theme, appLoaded: !!window.__streetlab };
    });
  });

const introShown = (page) => page.evaluate(() => !!document.querySelector('#intro.show [data-dialog=intro]'));
const paletteOpen = (page) => page.evaluate(() => !document.querySelector('[data-dialog=palette]').hidden);

/** Befehl in der Palette ausführen */
async function runCommand(app, label) {
  await app.page.click('[data-action=open-palette]');
  // Maus weg von der Liste: Überfahren wählt sonst einen Eintrag
  await app.page.mouse.move(4, 500);
  await app.page.keyboard.type(label);
  const first = await app.page.$eval('.pal-list [role=option]', (el) => el.textContent);
  const active = await app.page.$eval('.pal-list .pal-item.on', (el) => el.textContent);
  if (!first.includes(label) || active !== first) throw new ExpectError(`Palette: Treffer für „${label}“ ist „${first}“, gewählt „${active}“`);
  await app.page.keyboard.press('Enter');
  await app.settled();
}

/** Mausfokus auf ein Element ohne Klick */
const focus = (page, sel) => page.focus(sel);

const activeInfo = (page) =>
  page.evaluate(() => {
    const a = document.activeElement;
    return a ? a.dataset.tool ?? a.dataset.action ?? a.tagName : null;
  });

const boxOf = (page, sel) =>
  page.$eval(sel, (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// ---------------------------------------------------------------- Werkzeug-Dock

test('Dock: Aufbau, Beschriftungen, Tooltips', async ({ page, app, expect }) => {
  const order = await page.$$eval('.tooldock > *', (els) => els.map((e) => (e.classList.contains('dock-sep') ? '|' : e.dataset.tool ?? e.dataset.action ?? e.tagName)));
  expect(order, 'Reihenfolge im Dock').toEqual(DOCK_ORDER);
  expect(await page.locator('[data-tool]').count(), 'Anzahl [data-tool]').toBe(8);
  expect(await page.$eval('.tooldock', (e) => [e.getAttribute('role'), e.getAttribute('aria-label')]), 'Dock-Rolle').toEqual(['toolbar', 'Werkzeuge']);

  const buttons = await page.$$eval('.tooldock button.tool', (els) =>
    els.map((b) => ({
      id: b.dataset.tool ?? b.dataset.action,
      aria: b.getAttribute('aria-label'),
      type: b.getAttribute('type'),
      tipRole: b.querySelector('.tip')?.getAttribute('role') ?? null,
      tipText: b.querySelector('.tip > span')?.textContent ?? null,
      kbd: b.querySelector('.tip kbd')?.textContent ?? null,
      icon: !!b.querySelector(':scope > svg'),
    })),
  );
  expect(buttons.length, 'Knöpfe im Dock').toBe(12);
  for (const b of buttons) {
    expect(b.aria, `aria-label ${b.id}`).toBe(DOCK_LABELS[b.id]);
    expect(b.type, `type ${b.id}`).toBe('button');
    expect(b.tipRole, `Tooltip ${b.id}`).toBe('tooltip');
    expect(b.icon, `Icon ${b.id}`).toBeTruthy();
    const tool = TOOL[b.id];
    expect(b.kbd, `kbd ${b.id}`).toBe(tool ? tool.key : DOCK_KEYS[b.id]);
    if (tool) expect(b.tipText, `Tooltip-Text ${b.id}`).toBe(tool.label);
  }
  expect(buttons.find((b) => b.id === 'snapping').tipText, 'Fang-Tooltip').toBe(SNAP_ON);
  expect(buttons.find((b) => b.id === 'sim-play').tipText, 'Sim-Tooltip').toBe('Simulation starten');

  // Tooltip erscheint beim Überfahren
  const op = () => page.$eval('[data-tool=draw] .tip', (t) => +getComputedStyle(t).opacity);
  expect(await op(), 'Tooltip vorher unsichtbar').toBe(0);
  await page.hover('[data-tool=draw]');
  await expect.poll(async () => (await op()) === 1, { message: 'Tooltip sichtbar beim Überfahren' });
  app.record('order', order);
});

test('Dock: Klick auf jedes Werkzeug schaltet ein, zweiter Klick zurück auf Auswählen', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]], { keep: true });
  expect((await state(app)).selectedId, 'Straße gewählt').toBeTruthy();
  // Teilen braucht die Auswahl: zuerst
  for (const m of ['split', ...KEYED, 'select']) {
    if (m === 'split') expect((await dockState(page)).split.disabled, 'Teilen aktiv mit Auswahl').toBe(false);
    await page.click(`[data-tool=${m}]`);
    await app.settled();
    expect(await app.mode(), `Klick ${m}`).toBe(m);
    await expectOnlyOn(page, expect, m, `nach Klick ${m}`);
    await page.click(`[data-tool=${m}]`);
    await app.settled();
    expect(await app.mode(), `zweiter Klick ${m}`).toBe('select');
    await expectOnlyOn(page, expect, 'select', `zweiter Klick ${m}`);
  }
  await app.expectHealthy();
});

test('Tasten V D K R A B M schalten Werkzeuge, zweimal zurück, Großbuchstabe gleich', async ({ app, expect }) => {
  for (const shift of [false, true]) {
    for (const m of KEYED) {
      const k = TOOL[m].key;
      const key = shift ? `Shift+${k}` : k.toLowerCase();
      await press(app, key);
      expect(await app.mode(), `${key} ein`).toBe(m);
      await expectOnlyOn(app.page, expect, m, `${key}`);
      await press(app, key);
      expect(await app.mode(), `${key} nochmals`).toBe('select');
    }
    // V: aus jedem Werkzeug zurück, in Auswählen bleibt es
    await press(app, shift ? 'Shift+D' : 'd');
    await press(app, shift ? 'Shift+V' : 'v');
    expect(await app.mode(), 'V aus Zeichnen').toBe('select');
    await press(app, shift ? 'Shift+V' : 'v');
    expect(await app.mode(), 'V in Auswählen').toBe('select');
    await expectOnlyOn(app.page, expect, 'select', 'V');
  }
  expect((await state(app)).snapping, 'Fang unverändert').toBe(true);
});

test('S ohne Auswahl wirkungslos, mit Auswahl Teilen ein und aus', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  expect((await dockState(page)).split.disabled, 'Teilen ohne Auswahl deaktiviert').toBe(true);
  await press(app, 's');
  expect(await app.mode(), 'S ohne Auswahl').toBe('select');
  await page.click('[data-tool=split]', { force: true });
  await app.settled();
  expect(await app.mode(), 'Klick auf deaktivierten Knopf').toBe('select');

  const id = await pickRoad(app, -30, 0);
  expect((await dockState(page)).split.disabled, 'Teilen mit Auswahl aktiv').toBe(false);
  await press(app, 's');
  expect(await app.mode(), 'S mit Auswahl').toBe('split');
  await expectOnlyOn(page, expect, 'split', 'S');
  expect((await dockState(page)).split.disabled, 'Teilen im Teilen-Modus aktiv').toBe(false);
  await press(app, 's');
  expect(await app.mode(), 'S nochmals').toBe('select');
  expect((await state(app)).selectedId, 'Auswahl bleibt').toBe(id);
  expect((await app.counts()).corridors, 'nichts geteilt').toBe(1);
});

test('Strg+R, Strg+A, Strg+M lösen kein Werkzeug aus', async ({ app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  for (const k of ['Control+r', 'Control+a', 'Control+m', 'Control+Shift+R', 'Control+Shift+A', 'Control+Shift+M']) {
    await press(app, k);
    const s = await state(app);
    expect(s.mode, k).toBe('select');
    expect(s.snapping, `${k}: Fang`).toBe(true);
  }
  // auch mitten in einem Werkzeug: kein Wechsel
  await setMode(app, 'measure');
  await press(app, 'Control+m');
  expect(await app.mode(), 'Strg+M im Messen').toBe('measure');
  await setMode(app, 'roundabout');
  await press(app, 'Control+r');
  expect(await app.mode(), 'Strg+R im Kreisverkehr').toBe('roundabout');
  expect((await app.counts()).corridors, 'Straßen unverändert').toBe(1);
});

test('Strg+D, Strg+B, Strg+S, Strg+G, Strg+V lösen kein Werkzeug und keinen Fang aus', async ({ app, expect }) => {
  const id = await road(app, [[-60, 0], [60, 0]], { keep: true });
  const deviations = [];
  /** [Taste, Ausgangsmodus, mit Auswahl] */
  const cases = [
    ['Control+d', 'select', false],
    ['Control+d', 'draw', false],
    ['Control+b', 'select', false],
    ['Control+s', 'select', true],
    ['Control+g', 'select', false],
    ['Control+v', 'draw', false],
    ['Control+v', 'measure', false],
  ];
  for (const [k, from, sel] of cases) {
    await app.ev(([m, sel, id]) => {
      const e = window.__streetlab.editor;
      e.setMode(m);
      if (sel) e.select(id);
    }, [from, sel, id]);
    await app.settled();
    const before = await state(app);
    await press(app, k);
    const after = await state(app);
    if (after.mode !== before.mode) deviations.push(`${k} in ${from}: Modus ${before.mode} → ${after.mode}`);
    if (after.snapping !== before.snapping) {
      deviations.push(`${k} in ${from}: Fang ${before.snapping} → ${after.snapping}`);
      await app.ev(() => window.__streetlab.editor.snapping || document.querySelector('[data-action=snapping]').click());
    }
  }
  app.record('deviations', deviations);
  if (deviations.length) throw new ExpectError(`Strg-Kürzel lösen Werkzeug/Fang aus: ${deviations.join(' · ')}`);
});

test('Fokus in Eingabefeldern: Tippen und Leertaste ändern nichts, Entf löscht keine Straße', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  const typeAll = async (note) => {
    const before = await state(app);
    const counts = await app.counts();
    await page.keyboard.type('dkrabmgvs');
    await page.keyboard.press('Space');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await app.settled();
    const after = await state(app);
    expect(after.mode, `${note}: Modus`).toBe(before.mode);
    expect(after.snapping, `${note}: Fang`).toBe(before.snapping);
    expect(after.running, `${note}: Simulation`).toBe(false);
    expect(after.selectedId, `${note}: Auswahl`).toBe(before.selectedId);
    expect(await app.counts(), `${note}: Straßen`).toEqual(counts);
    expect(await htmlState(page), `${note}: Seitenleiste`).toEqual({ panelHidden: false, ariaHidden: 'false', expanded: 'true', theme: 'dark' });
  };

  // Projektname (nichts gewählt)
  await page.click('#panel .inspector-head .title-input');
  await typeAll('Projektname');
  expect(await page.$eval('#panel .inspector-head .title-input', (i) => i.value), 'Projektname getippt').toBe('E2Edkrabmgvs');

  // Hintergrund-Auswahl (select)
  await page.focus('#panel select[data-action=basemap]');
  await typeAll('Auswahlliste');
  await page.keyboard.press('Escape'); // offene Liste schließen
  await app.ev(() => document.activeElement?.blur());

  // Straßenname (Straße gewählt)
  const id = await pickRoad(app, -30, 0);
  await page.click('#panel .title-input');
  await page.keyboard.press('End');
  await typeAll('Straßenname');
  expect((await state(app)).selectedId, 'Straße bleibt gewählt').toBe(id);

  // Schrift-Feld im Streifen-Bedienfeld
  await app.ev(() => document.activeElement?.blur());
  await pickRoad(app, -30, 1.2);
  await expect.poll(() => page.$('#dock [data-action=strip-text]'), { message: 'Schrift-Feld im Andock-Bereich' });
  await page.click('#dock [data-action=strip-text]');
  await typeAll('Schrift');
  await app.ev(() => document.activeElement?.blur());
  await app.settled();
  await app.expectHealthy();
});

test('Esc: Werkzeug beenden, Spurbearbeitung beenden, Auswahl aufheben, Eingabefeld verlassen', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  await road(app, [[0, -60], [0, 60]]);
  // Werkzeug → Auswählen
  await press(app, 'k');
  await press(app, 'Escape');
  expect(await app.mode(), 'Esc im Werkzeug').toBe('select');

  // Kreuzung wählen, Spurbearbeitung ein
  await app.click(0, 0);
  await app.settled();
  const node = (await state(app)).selectedNode;
  expect(node, 'Kreuzung gewählt').toBeTruthy();
  await page.click('#panel [data-action=lane-edit]');
  await app.settled();
  expect((await state(app)).laneEdit, 'Spurbearbeitung an').toBe(true);
  await press(app, 'Escape');
  let s = await state(app);
  expect([s.mode, s.laneEdit, s.selectedNode], 'Esc in Spurbearbeitung').toEqual(['select', false, node]);
  await press(app, 'Escape');
  s = await state(app);
  expect([s.selectedNode, s.selectedId], 'Esc hebt Auswahl auf').toEqual([null, null]);

  // Straße gewählt → Esc hebt auf
  await pickRoad(app, -30, 0);
  await press(app, 'Escape');
  expect((await state(app)).selectedId, 'Esc hebt Straßenauswahl auf').toBe(null);

  // Fokus im Schrift-Feld der Andock-Karte
  await pickRoad(app, -30, 1.2);
  await expect.poll(() => page.$('#dock [data-action=strip-text]'), { message: 'Andock-Karte offen' });
  await page.click('#dock [data-action=strip-text]');
  expect(await page.evaluate(() => document.activeElement?.dataset.action), 'Fokus im Feld').toBe('strip-text');
  await press(app, 'Escape');
  expect(await page.evaluate(() => document.activeElement === document.body), 'Fokus verlassen').toBe(true);
  expect(await page.$eval('#dock', (d) => d.childElementCount), 'Andock-Karte geschlossen').toBe(0);
  expect((await state(app)).selectedId, 'Auswahl aufgehoben').toBe(null);

  // Fokus im Projektnamen während eines Werkzeugs
  await press(app, 'd');
  await page.focus('#panel .title-input');
  await press(app, 'Escape');
  expect(await app.mode(), 'Esc aus Eingabefeld beendet Werkzeug').toBe('select');
  expect(await page.evaluate(() => document.activeElement === document.body), 'Projektname verlassen').toBe(true);
});

// ---------------------------------------------------------------- Modus-Hinweis

test('Modus-Hinweis: unsichtbar in Auswählen, sonst Icon, Name, Text und Beenden', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  let h = await hint(page);
  expect(h.show, 'Hinweis in Auswählen').toBe(false);
  expect(h.visibility, 'Hinweis in Auswählen verborgen').toBe('hidden');
  for (const m of ['draw', 'curve', 'roundabout', 'section', 'split', 'import', 'measure']) {
    if (m === 'split') await pickRoad(app, -30, 0);
    await app.tool(m);
    await app.settled();
    await expect.poll(async () => (await hint(page)).opacity === '1', { message: `Hinweis ${m} eingeblendet` });
    h = await hint(page);
    expect([h.show, h.mode, h.ico, h.visibility], `Hinweis ${m}`).toEqual([true, m, true, 'visible']);
    expect(h.bold, `Name ${m}`).toBe(TOOL[m].label);
    expect(h.text, `Text ${m}`).toBe(TOOL[m].hint);
    expect([h.exitKbd, h.exit], `Beenden ${m}`).toEqual(['Esc', 'EscBeenden']);
    await page.click('.mode-hint [data-action=exit-tool]');
    await app.settled();
    expect(await app.mode(), `Beenden ${m}`).toBe('select');
    expect((await hint(page)).show, `Hinweis nach Beenden ${m}`).toBe(false);
  }
});

test('Modus-Hinweis: Vorlage und Ebene beim Zeichnen, Ziel beim Abschnitt, sonst keine Bedienelemente', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  const LEVELS = ['ground:Gelände', 'bridge:Brücke', 'tunnel:Tunnel'];
  for (const m of ['draw', 'curve']) {
    await app.tool(m);
    const h = await hint(page);
    expect(h.preset, `Vorlage ${m}`).toBe(PRESET0);
    expect(h.thumb, `Vorschaubild ${m}`).toContain('<svg');
    expect(h.level, `Ebenen ${m}`).toEqual(LEVELS);
    expect(h.levelValue, `Ebene ${m}`).toBe('ground');
    expect(h.brush, `kein Abschnittsziel ${m}`).toEqual([]);
  }
  // Ebene wirkt auf neue Straßen
  await page.selectOption('.mode-hint select[data-action=draw-level]', 'bridge');
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.drawStructure?.kind ?? null), 'Ebene Brücke').toBe('bridge');
  expect((await hint(page)).levelValue, 'Auswahl bleibt Brücke').toBe('bridge');
  await page.selectOption('.mode-hint select[data-action=draw-level]', 'ground');
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.drawStructure), 'Ebene Gelände').toBe(null);

  await app.tool('section');
  let h = await hint(page);
  expect(h.brush, 'Ziele im Abschnitt').toEqual(['profile:Querschnitt', 'bridge:Brücke', 'tunnel:Tunnel', 'ground:Gelände']);
  expect(h.brushValue, 'Ziel Querschnitt').toBe('profile');
  expect(h.preset, 'Vorlage bei Querschnitt').toBe(PRESET0);
  expect(h.level, 'keine Ebenen-Auswahl im Abschnitt').toEqual([]);
  for (const t of ['bridge', 'tunnel', 'ground']) {
    await page.selectOption('.mode-hint select[data-action=brush-target]', t);
    await app.settled();
    h = await hint(page);
    expect([h.brushValue, h.preset], `Ziel ${t}`).toEqual([t, null]);
    expect(await app.mode(), 'Modus bleibt').toBe('section');
  }
  await page.selectOption('.mode-hint select[data-action=brush-target]', 'profile');
  await app.settled();
  expect((await hint(page)).preset, 'Vorlage wieder da').toBe(PRESET0);

  for (const m of NO_CONTROLS) {
    if (m === 'split') await pickRoad(app, -30, 0);
    await app.tool(m);
    h = await hint(page);
    expect([h.show, h.controls, h.preset, h.level.length, h.brush.length], `ohne Bedienelemente ${m}`).toEqual([true, false, null, 0, 0]);
    expect(await page.$$eval('.mode-hint select, .mode-hint [data-action=draw-preset]', (e) => e.length), `keine Auswahl ${m}`).toBe(0);
    await setMode(app, 'select');
  }
});

test('Vorlagen-Galerie aus dem Hinweis: Titel, Wahl schließt, Knopf folgt', async ({ page, app, expect }) => {
  await app.tool('draw');
  const before = await hint(page);
  await page.click('.mode-hint [data-action=draw-preset]');
  await expect.poll(() => page.$('#dock [data-dialog=presets]'), { message: 'Galerie offen' });
  expect(await page.$eval('#dock .picker-title > span:last-child', (e) => e.textContent), 'Titel beim Zeichnen').toBe('Querschnitt für neue Straße');
  expect(await page.$eval('#dock .preset.on .preset-name', (e) => e.textContent), 'aktuelle Vorlage markiert').toBe(PRESET0);
  // Galerie startet in der Kategorie der Vorlage
  expect(await page.$eval('#dock .picker-tabs [aria-selected=true]', (e) => e.textContent), 'Kategorie').toBe('Wohnen');
  expect(await page.$('#dock .preset[data-preset="1"]'), 'andere Kategorie ausgeblendet').toBe(null);
  await page.click('#dock .picker-tabs button:has-text("Alle")');
  await page.click('#dock .preset[data-preset="1"]');
  await app.settled();
  expect(await page.$eval('#dock', (d) => d.childElementCount), 'Galerie geschlossen').toBe(0);
  const after = await hint(page);
  expect(after.preset, 'Knopfname folgt').toBe(PRESET1);
  expect(after.thumb !== before.thumb, 'Vorschaubild folgt').toBe(true);
  expect(await app.mode(), 'Modus bleibt').toBe('draw');
  expect(await app.ev(() => window.__streetlab.editor.drawProfile.filter((s) => s.type === 'drive').length), 'Profil mit vier Fahrstreifen').toBe(4);

  // neue Straße bekommt die Vorlage
  await app.click(-40, 0);
  await app.click(40, 0);
  await press(app, 'Enter');
  const view = await app.view();
  expect(view.roads[0].profile.filter((s) => s.type === 'drive').length, 'gezeichnete Straße 2+2').toBe(4);

  // im Abschnitt-Werkzeug anderer Titel
  await app.tool('section');
  await page.click('.mode-hint [data-action=draw-preset]');
  await expect.poll(() => page.$('#dock [data-dialog=presets]'), { message: 'Galerie im Abschnitt offen' });
  expect(await page.$eval('#dock .picker-title > span:last-child', (e) => e.textContent), 'Titel im Abschnitt').toBe('Querschnitt für den Abschnitt');
  expect(await page.$eval('#dock .preset.on .preset-name', (e) => e.textContent), 'gewählte Vorlage markiert').toBe(PRESET1);
  await page.click('#dock .picker-tabs button:has-text("Alle")');
  await page.click('#dock .preset[data-preset="0"]');
  await app.settled();
  expect(await page.$eval('#dock', (d) => d.childElementCount), 'Galerie im Abschnitt geschlossen').toBe(0);
  expect((await hint(page)).preset, 'Knopf im Abschnitt folgt').toBe(PRESET0);
  expect(await app.mode(), 'Modus bleibt Abschnitt').toBe('section');
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Fang, Rückgängig, Simulation, Pfeiltasten

test('Fang-Knopf: Standard an, Klick und G schalten, bleibt nach Neuladen', async ({ page, app, expect }) => {
  const snap = () =>
    page.$eval('[data-action=snapping]', (b) => ({
      on: b.classList.contains('on'),
      pressed: b.getAttribute('aria-pressed'),
      tip: b.querySelector('.tip > span').textContent,
      editor: window.__streetlab.editor.snapping,
      stored: localStorage.getItem('streetlab.snapping'),
    }));
  expect(await snap(), 'Standard').toEqual({ on: true, pressed: 'true', tip: SNAP_ON, editor: true, stored: null });
  await page.click('[data-action=snapping]');
  await app.settled();
  expect(await snap(), 'nach Klick').toEqual({ on: false, pressed: 'false', tip: SNAP_OFF, editor: false, stored: '0' });
  await press(app, 'g');
  expect(await snap(), 'nach G').toEqual({ on: true, pressed: 'true', tip: SNAP_ON, editor: true, stored: '1' });
  await press(app, 'G');
  expect(await snap(), 'nach Shift+G').toEqual({ on: false, pressed: 'false', tip: SNAP_OFF, editor: false, stored: '0' });
  await app.reload();
  expect(await snap(), 'nach Neuladen').toEqual({ on: false, pressed: 'false', tip: SNAP_OFF, editor: false, stored: '0' });
  expect(await app.mode(), 'G wechselt kein Werkzeug').toBe('select');
});

test('Rückgängig/Wiederholen im Dock wirken wie Strg+Z / Strg+Y', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  const s1 = await app.project();
  await road(app, [[0, -60], [0, 60]]);
  const s2 = await app.project();
  expect(s2.net ?? s2, 'zwei Straßen').not.toEqual(s1.net ?? s1);
  await page.click('[data-action=undo]');
  await app.settled();
  expect(await app.project(), 'Knopf Rückgängig').toEqual(s1);
  await app.redo();
  expect(await app.project(), 'Strg+Y').toEqual(s2);
  await app.undo();
  expect(await app.project(), 'Strg+Z').toEqual(s1);
  await page.click('[data-action=redo]');
  await app.settled();
  expect(await app.project(), 'Knopf Wiederholen').toEqual(s2);
  // bis zum Anfang und wieder vor
  await page.click('[data-action=undo]');
  await page.click('[data-action=undo]');
  await app.settled();
  expect((await app.counts()).corridors, 'alles rückgängig').toBe(0);
  await page.click('[data-action=undo]');
  await app.settled();
  expect((await app.counts()).corridors, 'Rückgängig am Anfang wirkungslos').toBe(0);
  await press(app, 'Control+Shift+Z');
  expect(await app.project(), 'Strg+Umschalt+Z').toEqual(s1);
  await app.expectHealthy();
});

test('Sim-Knopf: Start, Pause, Leertaste auf Dock-Knopf schaltet nur einmal', async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]]);
  const sim = () =>
    page.$eval('[data-action=sim-play]', (b) => ({
      running: window.__streetlab.sim.running,
      on: b.classList.contains('on'),
      pressed: b.getAttribute('aria-pressed'),
      aria: b.getAttribute('aria-label'),
      tip: b.querySelector('.tip > span').textContent,
      pause: b.querySelectorAll(':scope > svg rect').length === 4,
      play: b.querySelector(':scope > svg path')?.getAttribute('d')?.startsWith('M7.5 4.5l12') ?? false,
    }));
  const RUN = { running: true, on: true, pressed: 'true', aria: 'Simulation anhalten (Leertaste)', tip: 'Simulation anhalten', pause: true, play: false };
  const STOP = { running: false, on: false, pressed: 'false', aria: 'Simulation starten (Leertaste)', tip: 'Simulation starten', pause: false, play: true };
  expect(await sim(), 'Ausgangslage').toEqual(STOP);
  await page.click('[data-action=sim-play]');
  await app.settled();
  expect(await sim(), 'Klick startet').toEqual(RUN);
  await page.click('[data-action=sim-play]');
  await app.settled();
  expect(await sim(), 'Klick pausiert').toEqual(STOP);

  // Leertaste mit Fokus auf dem Sim-Knopf: genau ein Umschalten
  await focus(page, '[data-action=sim-play]');
  await press(app, 'Space');
  expect(await sim(), 'Leertaste auf Sim-Knopf').toEqual(RUN);
  await press(app, 'Space');
  expect(await sim(), 'Leertaste nochmals').toEqual(STOP);
  // Leertaste auf anderem Dock-Knopf: nur der Knopf
  await focus(page, '[data-action=snapping]');
  await press(app, 'Space');
  expect((await state(app)).snapping, 'Leertaste auf Fang schaltet Fang').toBe(false);
  expect((await sim()).running, 'Simulation bleibt aus').toBe(false);
  await focus(page, '[data-tool=draw]');
  await press(app, 'Enter');
  expect(await app.mode(), 'Enter auf Zeichnen').toBe('draw');
  expect((await sim()).running, 'Simulation bleibt aus (Enter)').toBe(false);
  // globales Kürzel ohne Fokus
  await app.ev(() => document.activeElement?.blur());
  await setMode(app, 'select');
  await press(app, 'Space');
  expect((await sim()).running, 'Leertaste global startet').toBe(true);
  await press(app, 'Space');
  expect((await sim()).running, 'Leertaste global pausiert').toBe(false);
});

test('Pfeiltasten im Dock: Fokus zyklisch, deaktivierte übersprungen', async ({ page, app, expect }) => {
  await focus(page, '[data-tool=select]');
  const right = [];
  for (let i = 0; i < 11; i++) {
    await page.keyboard.press('ArrowRight');
    right.push(await activeInfo(page));
  }
  expect(right, 'Pfeil rechts ohne Auswahl').toEqual(['draw', 'curve', 'roundabout', 'section', 'import', 'measure', 'undo', 'redo', 'snapping', 'sim-play', 'select']);
  const left = [];
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('ArrowLeft');
    left.push(await activeInfo(page));
  }
  expect(left, 'Pfeil links').toEqual(['sim-play', 'snapping', 'redo']);
  expect(await app.ev(() => window.scrollX + window.scrollY), 'keine Seitenbewegung').toBe(0);

  // mit Auswahl ist Teilen erreichbar
  await road(app, [[-60, 0], [60, 0]], { keep: true });
  await focus(page, '[data-tool=section]');
  await page.keyboard.press('ArrowRight');
  expect(await activeInfo(page), 'Teilen mit Auswahl').toBe('split');
  await page.keyboard.press('ArrowLeft');
  expect(await activeInfo(page), 'zurück').toBe('section');
  expect(await app.mode(), 'Pfeile schalten kein Werkzeug').toBe('select');
});

// ---------------------------------------------------------------- Kopfzeile, Seitenleiste, Thema

test('Kopfzeile: Marke, Projektname folgt Umbenennung und Rückgängig, Suche öffnet Palette', async ({ page, app, expect }) => {
  expect(await page.$eval('.topbar .brand-name', (e) => e.textContent), 'Marke').toBe('Streetlab');
  expect(await page.$eval('.topbar .brand svg.logo', (e) => !!e), 'Logo').toBe(true);
  const tb = () => page.$eval('.topbar .tb-project', (e) => e.textContent);
  expect(await tb(), 'Projektname').toBe('E2E');
  await page.click('#panel .inspector-head .title-input');
  await page.keyboard.press('End');
  await page.keyboard.type(' Ost');
  expect(await page.$eval('#panel .inspector-head .title-input', (i) => i.value), 'Eingabe').toBe('E2E Ost');
  expect(await app.ev(() => window.__streetlab.store.project.name), 'Projekt umbenannt').toBe('E2E Ost');
  // Kopfzeile sofort? (Prüfung am Ende, damit der Rest läuft)
  const immediate = await expect.poll(async () => (await tb()) === 'E2E Ost', { timeout: 1500 }).then(() => true, () => false);
  const shown = await tb();
  await app.ev(() => document.activeElement?.blur());
  await app.undo();
  expect(await app.ev(() => window.__streetlab.store.project.name), 'Rückgängig').toBe('E2E');
  expect(await tb(), 'Kopfzeile nach Rückgängig').toBe('E2E');
  await app.redo();
  expect(await tb(), 'Kopfzeile nach Wiederholen').toBe('E2E Ost');

  // Suche
  expect(await paletteOpen(page), 'Palette zu').toBe(false);
  await page.click('.topbar [data-action=open-palette]');
  expect(await paletteOpen(page), 'Palette offen').toBe(true);
  expect(await page.evaluate(() => document.activeElement?.classList.contains('pal-input')), 'Fokus in der Suche').toBe(true);
  await press(app, 'Escape');
  expect(await paletteOpen(page), 'Esc schließt Palette').toBe(false);
  expect(immediate, `Kopfzeile folgt der Umbenennung im Inspektor sofort (zeigt „${shown}“)`).toBe(true);
});

test('Seitenleiste: P, Tab und Statusleiste blenden aus und ein, Zustand bleibt', { timeout: 150000 }, async ({ page, app, expect }) => {
  await watchFirstPaint(page);
  await app.jump(10, 5, 17.3);
  const view0 = await app.ev(() => JSON.stringify(window.__streetlab.store.project.view));
  const doc0 = (await app.project()).view;
  const width = () => app.ev(() => window.__streetlab.map.getCanvas().clientWidth);
  const SHOWN = { panelHidden: false, ariaHidden: 'false', expanded: 'true', theme: 'dark' };
  const HIDDEN = { panelHidden: true, ariaHidden: 'true', expanded: 'false', theme: 'dark' };
  expect(await htmlState(page), 'Start').toEqual(SHOWN);
  const w0 = await width();
  const panelW = await app.ev(() => document.getElementById('panel').getBoundingClientRect().width);
  expect(panelW, 'Seitenleiste sichtbar').toBeGreaterThan(200);

  const toggles = [
    ['P', () => press(app, 'p')],
    ['Tab', () => page.click('[data-action=panel-tab]')],
    ['Statusleiste', () => page.click('#statusbar [data-action=toggle-panel]')],
    ['Shift+P', () => press(app, 'Shift+P')],
  ];
  for (const [name, run] of toggles) {
    await run();
    await app.settled();
    expect(await htmlState(page), `${name}: aus`).toEqual(HIDDEN);
    await expect.poll(async () => (await width()) >= w0 + panelW - 2, { message: `${name}: Karte breiter` });
    expect(await app.ev(() => localStorage.getItem('streetlab.panel')), `${name}: gespeichert`).toBe('0');
    await run();
    await app.settled();
    expect(await htmlState(page), `${name}: ein`).toEqual(SHOWN);
    await expect.poll(async () => Math.abs((await width()) - w0) <= 1, { message: `${name}: Karte wieder schmal` });
    expect(await app.ev(() => localStorage.getItem('streetlab.panel')), `${name}: gespeichert ein`).toBe('1');
  }
  expect(await app.ev(() => JSON.stringify(window.__streetlab.store.project.view)), 'Ansicht nicht gespeichert').toBe(view0);
  expect((await app.project()).view, 'Ansicht im Projekt unverändert').toEqual(doc0);
  expect(await app.saveState(), 'nichts zu speichern').toBe('saved');

  // P im Eingabefeld bzw. mit Strg/Alt wirkt nicht
  await page.click('#panel .inspector-head .title-input');
  await page.keyboard.press('p');
  expect((await htmlState(page)).panelHidden, 'P im Eingabefeld').toBe(false);
  await app.ev(() => document.activeElement?.blur());
  for (const k of ['Control+p', 'Alt+p', 'Control+Alt+p', 'Meta+p']) {
    await press(app, k);
    expect((await htmlState(page)).panelHidden, k).toBe(false);
  }

  // ausgeblendet über Neuladen
  await press(app, 'p');
  await app.reload();
  expect(await app.ev(() => window.__e2eFirst), 'Klasse vor dem App-Start').toEqual({ panelHidden: true, theme: 'dark', appLoaded: false });
  expect(await htmlState(page), 'nach Neuladen aus').toEqual(HIDDEN);
  expect(await app.ev(() => document.getElementById('panel').getBoundingClientRect().width), 'Seitenleiste breitenlos').toBe(0);
  await press(app, 'p');
  expect(await htmlState(page), 'wieder ein').toEqual(SHOWN);
});

test('Thema: Statusleiste schaltet dunkel/hell, Icon und Titel folgen, bleibt nach Neuladen', async ({ page, app, expect }) => {
  await watchFirstPaint(page);
  await road(app, [[-60, 0], [60, 0]]);
  await road(app, [[0, -60], [0, 60]]);
  const theme = () =>
    page.$eval('#statusbar [data-action=theme]', (b) => ({
      theme: document.documentElement.dataset.theme,
      title: b.title,
      aria: b.getAttribute('aria-label'),
      d: b.querySelector('svg path').getAttribute('d'),
      stored: localStorage.getItem('streetlab.theme'),
    }));
  const DARK = (stored) => ({ theme: 'dark', title: 'Helles Design', aria: 'Helles Design', d: SUN_D, stored });
  const LIGHT = { theme: 'light', title: 'Dunkles Design', aria: 'Dunkles Design', d: MOON_D, stored: 'light' };
  expect(await theme(), 'Start dunkel').toEqual(DARK(null));
  await app.screenshot('dunkel');
  const bgDark = await app.ev(() => getComputedStyle(document.getElementById('panel')).backgroundColor);
  await page.click('#statusbar [data-action=theme]');
  await app.settled();
  expect(await theme(), 'hell').toEqual(LIGHT);
  const bgLight = await app.ev(() => getComputedStyle(document.getElementById('panel')).backgroundColor);
  expect(bgLight !== bgDark, `Seitenleiste ändert Farbe (${bgDark} → ${bgLight})`).toBe(true);
  await app.screenshot('hell');
  await app.reload();
  expect(await app.ev(() => window.__e2eFirst?.theme), 'hell vor dem App-Start').toBe('light');
  expect(await theme(), 'hell nach Neuladen').toEqual(LIGHT);
  await page.click('#statusbar [data-action=theme]');
  await app.settled();
  expect(await theme(), 'wieder dunkel').toEqual(DARK('dark'));
  await app.reload();
  expect(await theme(), 'dunkel nach Neuladen').toEqual(DARK('dark'));
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Einführung

const INTRO = { storage: { 'streetlab.intro': '' } };

test('Einführung: sichtbar im leeren Projekt, jeder Schritt schließt sie', INTRO, async ({ page, app, expect }) => {
  expect(await introShown(page), 'Einführung sichtbar').toBe(true);
  expect(
    await page.$$eval('[data-dialog=intro] .intro-step', (els) => els.map((e) => `${e.dataset.action}:${e.querySelector('kbd').textContent}`)),
    'Schritte',
  ).toEqual(['intro-search:Strg K', 'intro-import:B', 'intro-draw:D', 'intro-sim:Leertaste']);
  expect(await page.$eval('[data-dialog=intro]', (e) => [e.getAttribute('role'), e.getAttribute('aria-label')]), 'Dialog').toEqual(['dialog', 'Erste Schritte']);

  const fresh = async () => {
    await app.reload();
    expect(await introShown(page), 'Einführung nach Neuladen').toBe(true);
  };
  await page.click('[data-action=intro-search]');
  await app.settled();
  expect(await paletteOpen(page), 'Suche: Palette offen').toBe(true);
  expect(await introShown(page), 'Suche: Einführung zu').toBe(false);

  await fresh();
  await page.click('[data-action=intro-import]');
  await app.settled();
  expect(await app.mode(), 'Bestand: Modus').toBe('import');
  expect(await introShown(page), 'Bestand: Einführung zu').toBe(false);

  await fresh();
  await page.click('[data-action=intro-draw]');
  await app.settled();
  expect(await app.mode(), 'Zeichnen: Modus').toBe('draw');
  expect(await introShown(page), 'Zeichnen: Einführung zu').toBe(false);

  await fresh();
  await page.click('[data-action=intro-sim]');
  await app.settled();
  expect((await state(app)).running, 'Simulieren: läuft').toBe(true);
  expect(await introShown(page), 'Simulieren: Einführung zu').toBe(false);
});

test('Einführung: Kreuz merkt sich das Ausblenden', INTRO, async ({ page, app, expect }) => {
  expect(await introShown(page), 'sichtbar').toBe(true);
  await page.click('[data-dialog=intro] .dock-close');
  await app.settled();
  expect(await introShown(page), 'ausgeblendet').toBe(false);
  expect(await app.ev(() => localStorage.getItem('streetlab.intro')), 'gespeichert').toBe('off');
  await press(app, 'Escape');
  expect(await introShown(page), 'bleibt weg nach Esc').toBe(false);
  await app.reload();
  expect(await introShown(page), 'bleibt weg nach Neuladen').toBe(false);
});

test('Einführung: erste Straße blendet aus, Palette zeigt sie nur in Auswählen, Werkzeug blendet aus', INTRO, async ({ page, app, expect }) => {
  expect(await introShown(page), 'sichtbar').toBe(true);
  await app.draw([[-60, 0], [60, 0]], { via: 'click' });
  expect(await introShown(page), 'nach erster Straße').toBe(false);
  await press(app, 'Escape');
  expect(await introShown(page), 'mit Straße nach Esc').toBe(false);

  await runCommand(app, 'Einführung zeigen');
  expect(await introShown(page), 'Palette zeigt Einführung').toBe(true);
  await press(app, 'd');
  expect(await introShown(page), 'Werkzeugwechsel blendet aus').toBe(false);
  await press(app, 'v');
  expect(await introShown(page), 'zurück in Auswählen bleibt weg').toBe(false);

  // im Werkzeug: Befehl zeigt sie nicht
  await press(app, 'm');
  await runCommand(app, 'Einführung zeigen');
  expect(await app.mode(), 'Modus bleibt Messen').toBe('measure');
  expect(await introShown(page), 'Palette im Werkzeug zeigt keine Einführung').toBe(false);
});

// ---------------------------------------------------------------- Toasts

test('Toasts: höchstens vier, Kreuz schließt, Arten aus der Oberfläche', async ({ page, app, expect }) => {
  const texts = () => page.$$eval('#toasts .toast:not(.out) .toast-text', (els) => els.map((e) => e.textContent));
  await app.ev(async () => {
    const { toast } = await import('/src/toast.ts');
    for (let i = 1; i <= 5; i++) toast(`Meldung ${i}`, { ms: 60000 });
  });
  expect(await page.$$eval('#toasts .toast', (e) => e.length), 'vier gleichzeitig').toBe(4);
  expect(await texts(), 'ältester entfernt').toEqual(['Meldung 2', 'Meldung 3', 'Meldung 4', 'Meldung 5']);
  await page.click('#toasts .toast:nth-child(2) .toast-close');
  await expect.poll(async () => (await page.$$eval('#toasts .toast', (e) => e.length)) === 3, { message: 'Kreuz schließt' });
  expect(await texts(), 'nach Kreuz').toEqual(['Meldung 2', 'Meldung 4', 'Meldung 5']);
  await app.ev(() => document.querySelectorAll('#toasts .toast').forEach((t) => t.remove()));

  // Arten aus der Oberfläche
  await runCommand(app, 'Ganzes Netz zeigen');
  await runCommand(app, 'Netz als SVG exportieren');
  await runCommand(app, `Vorlage: ${PRESET1}`);
  const kinds = await page.$$eval('#toasts .toast', (els) => els.map((e) => [e.dataset.toast, e.classList.contains(e.dataset.toast), e.querySelector('.toast-text').textContent]));
  expect(kinds, 'Arten').toEqual([
    ['info', true, 'Noch keine Straßen im Projekt.'],
    ['warn', true, 'Noch keine Straßen vorhanden.'],
    ['success', true, `Neue Straßen bekommen: ${PRESET1}`],
  ]);
  expect(await page.$eval('#toasts', (e) => [e.getAttribute('role'), e.getAttribute('aria-live')]), 'Ansage').toEqual(['status', 'polite']);
});

test('Toasts: Standzeiten Info 3,5 s, Warnung 6 s, Fehler 8 s', { timeout: 30000 }, async ({ app, expect }) => {
  const times = await app.ev(async () => {
    const { toast } = await import('/src/toast.ts');
    const host = () => document.getElementById('toasts');
    const one = (kind) =>
      new Promise((res) => {
        const t0 = performance.now();
        toast(`Art ${kind}`, { kind });
        const el = host().lastElementChild;
        let out = null;
        const mo = new MutationObserver(() => {
          if (out === null && el.classList.contains('out')) out = performance.now() - t0;
          if (!el.isConnected) {
            mo.disconnect();
            res({ kind: el.dataset.toast, out, gone: performance.now() - t0 });
          }
        });
        mo.observe(el, { attributes: true });
        mo.observe(host(), { childList: true });
      });
    return Promise.all(['info', 'warn', 'error'].map(one));
  });
  const expected = { info: 3500, warn: 6000, error: 8000 };
  for (const t of times) {
    expect(t.out, `${t.kind}: ausblenden`).toBeGreaterThanOrEqual(expected[t.kind] - 5);
    expect(t.out, `${t.kind}: ausblenden spätestens`).toBeLessThan(expected[t.kind] + 400);
    expect(t.gone - t.out, `${t.kind}: entfernt nach Ausblenden`).toBeLessThan(600);
  }
  app.record('kinds', times.map((t) => t.kind));
});

// ---------------------------------------------------------------- Karte: Ziehen, mittlere Maustaste

test('Kartenzug: html.map-dragging während des Zugs, weg nach mouseup oder blur', async ({ page, app, expect }) => {
  const dragging = () => app.ev(() => document.documentElement.classList.contains('map-dragging'));
  const p = await app.px(20, 20);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  expect(await dragging(), 'beim Drücken').toBe(true);
  await page.mouse.move(p.x + 60, p.y + 30, { steps: 6 });
  expect(await dragging(), 'beim Ziehen').toBe(true);
  expect(await app.ev(() => getComputedStyle(document.querySelector('[data-tool=draw]')).pointerEvents), 'Dock lässt Maus durch').toBe('none');
  await page.mouse.up();
  expect(await dragging(), 'nach mouseup').toBe(false);
  expect(await app.ev(() => getComputedStyle(document.querySelector('[data-tool=draw]')).pointerEvents), 'Dock wieder bedienbar').not.toBe('none');
  await app.settled();
  const moved = await app.px(20, 20);
  expect(Math.round(moved.x - p.x), 'Karte verschoben x').toBe(60);

  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  expect(await dragging(), 'zweiter Zug').toBe(true);
  await app.ev(() => window.dispatchEvent(new Event('blur')));
  expect(await dragging(), 'nach blur').toBe(false);
  await page.mouse.up();
  await app.settled();
});

test('Enter/Leertaste auf Knöpfen in Seitenleiste, Statusleiste, Einführung, Andock-Bereich lösen keine Kürzel aus', INTRO, async ({ page, app, expect }) => {
  const running = async () => (await state(app)).running;
  // Einführung: Leertaste auf Schritt „Zeichnen“
  await focus(page, '[data-action=intro-draw]');
  await press(app, 'Space');
  expect(await app.mode(), 'Einführung: Schritt ausgelöst').toBe('draw');
  expect(await running(), 'Einführung: keine Simulation').toBe(false);

  // Zeichnen mit zwei Punkten, Enter auf der Statusleiste beendet den Entwurf nicht
  await app.click(-60, 0);
  await app.click(60, 0);
  await focus(page, '#statusbar [data-action=theme]');
  await press(app, 'Enter');
  expect(await app.ev(() => document.documentElement.dataset.theme), 'Enter schaltet Thema').toBe('light');
  expect(await app.mode(), 'Entwurf läuft weiter').toBe('draw');
  expect((await app.counts()).corridors, 'keine Straße entstanden').toBe(0);
  await press(app, 'Space');
  expect(await app.ev(() => document.documentElement.dataset.theme), 'Leertaste schaltet Thema zurück').toBe('dark');
  expect(await running(), 'Statusleiste: keine Simulation').toBe(false);
  await app.ev(() => document.activeElement?.blur());
  await press(app, 'Enter');
  expect((await app.counts()).corridors, 'Enter in der Karte beendet').toBe(1);

  // Seitenleiste: Leertaste auf „Zoomen“
  await pickRoad(app, -30, 0);
  const zoom0 = await app.ev(() => window.__streetlab.map.getZoom());
  const zoomBtn = page.locator('#panel button', { hasText: 'Zoomen' });
  await zoomBtn.focus();
  await press(app, 'Space');
  expect(await running(), 'Zoomen: keine Simulation').toBe(false);
  await expect.poll(async () => Math.abs((await app.ev(() => window.__streetlab.map.getZoom())) - zoom0) > 0.05, { message: 'Zoomen ausgelöst' });
  await app.settled();
  await zoomBtn.focus();
  await press(app, 'Enter');
  expect(await running(), 'Zoomen per Enter: keine Simulation').toBe(false);
  expect(await app.mode(), 'Zoomen: Modus').toBe('select');

  // Seitenleiste: summary eines Abschnitts
  await app.ev(() => window.__streetlab.editor.select(null));
  await app.settled();
  const summary = '#panel details[data-fold=look] > summary';
  const open0 = await page.$eval('#panel details[data-fold=look]', (d) => d.open);
  await focus(page, summary);
  await press(app, 'Space');
  expect(await page.$eval('#panel details[data-fold=look]', (d) => d.open), 'summary klappt').toBe(!open0);
  await focus(page, summary);
  await press(app, 'Enter');
  expect(await page.$eval('#panel details[data-fold=look]', (d) => d.open), 'summary klappt zurück').toBe(open0);
  expect(await running(), 'summary: keine Simulation').toBe(false);

  // Andock-Bereich: Schließen der Galerie per Leertaste
  await app.tool('draw');
  await page.click('.mode-hint [data-action=draw-preset]');
  await expect.poll(() => page.$('#dock [data-dialog=presets]'), { message: 'Galerie offen' });
  await focus(page, '#dock .picker-head .dock-close');
  await press(app, 'Space');
  expect(await page.$eval('#dock', (d) => d.childElementCount), 'Galerie geschlossen').toBe(0);
  expect(await running(), 'Andock: keine Simulation').toBe(false);
  expect(await app.mode(), 'Andock: Modus bleibt').toBe('draw');
  await app.expectHealthy();
});

test('Mittlere Maustaste verschiebt die Karte in jedem Modus, Entwurf bleibt', { timeout: 150000 }, async ({ page, app, expect }) => {
  await road(app, [[-60, -40], [60, -40]], { keep: true });
  await app.ev(() => {
    window.__e2eAux = [];
    const keep = (e) => e.button === 1 && window.__e2eAux.push(e);
    window.addEventListener('mousedown', keep, true);
    window.addEventListener('auxclick', keep, true);
  });
  const pan = async (note) => {
    const a = await app.px(0, 0);
    const start = await app.px(-10, 10);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(start.x + 80, start.y + 40, { steps: 8 });
    await page.mouse.up({ button: 'middle' });
    await app.settled();
    const b = await app.px(0, 0);
    expect([Math.round(b.x - a.x), Math.round(b.y - a.y)], `${note}: Verschiebung`).toEqual([80, 40]);
    expect(await app.ev(() => document.documentElement.classList.contains('map-dragging')), `${note}: kein Kartenzug-Zustand`).toBe(false);
  };
  const before = await app.counts();
  for (const m of ['select', 'curve', 'roundabout', 'section', 'split', 'import', 'measure']) {
    await setMode(app, m);
    await pan(m);
    expect(await app.mode(), `${m}: Modus bleibt`).toBe(m);
    expect(await app.counts(), `${m}: Netz unverändert`).toEqual(before);
    if (m === 'measure') expect(await app.ev(() => window.__streetlab.measure.pts.length), 'Messen: keine Punkte').toBe(0);
    if (m === 'split') await app.ev(() => window.__streetlab.editor.select(window.__streetlab.store.project.roads[0].id));
  }
  // mitten im Zeichnen (Karte zurück zum Ursprung)
  await app.jump(0, 0);
  await app.tool('draw');
  await app.click(-50, 20);
  await app.click(0, 20);
  await pan('Zeichnen');
  expect(await app.mode(), 'Zeichnen läuft weiter').toBe('draw');
  expect(await app.ev(() => window.__streetlab.editor.draft.length), 'Entwurfspunkte bleiben').toBe(2);
  await app.click(50, 20);
  await press(app, 'Enter');
  const roads = await app.corridors();
  const drawn = roads.find((r) => Math.abs(r.points[0][1] - 20) < 1);
  expect(!!drawn, 'gezeichnete Straße auf y=20').toBe(true);
  const xs = drawn.points.map((p) => Math.round(p[0])).sort((a, b) => a - b);
  expect([xs[0], xs.at(-1)], 'Endpunkte an der Welt, nicht am Bildschirm').toEqual([-50, 50]);

  // kein Auto-Scroll: mittlere Taste ohne Standardverhalten
  const aux = await app.ev(() => window.__e2eAux.map((e) => `${e.type}:${e.defaultPrevented}`));
  expect(aux.filter((x) => x.startsWith('mousedown')).every((x) => x.endsWith('true')), `mousedown verhindert (${aux})`).toBe(true);
  expect(aux.some((x) => x.startsWith('auxclick')), 'auxclick kam an').toBe(true);
  expect(aux.filter((x) => x.startsWith('auxclick')).every((x) => x.endsWith('true')), `auxclick verhindert (${aux})`).toBe(true);
  expect(await app.ev(() => [window.scrollX, window.scrollY, document.scrollingElement.scrollTop]), 'Seite gescrollt').toEqual([0, 0, 0]);
  await app.expectHealthy();
});

// ---------------------------------------------------------------- Fenstergröße, Neuladen

test('Fenster 1280×800: Dock, Hinweis, Kopfzeile, Seitenleiste überlappen nicht, Knöpfe erreichbar', { viewport: { width: 1280, height: 800 } }, async ({ page, app, expect }) => {
  await road(app, [[-60, 0], [60, 0]], { keep: true });
  for (const m of ['draw', 'section', 'split', 'import']) {
    if (m === 'split') await pickRoad(app, -30, 0);
    await app.tool(m);
    await expect.poll(async () => (await hint(page)).opacity === '1', { message: `Hinweis ${m}` });
    const boxes = {
      dock: await boxOf(page, '.tooldock'),
      hint: await boxOf(page, '.mode-hint'),
      top: await boxOf(page, '.topbar'),
      panel: await boxOf(page, '#panel'),
    };
    const names = Object.keys(boxes);
    for (let i = 0; i < names.length; i++)
      for (let j = i + 1; j < names.length; j++) expect(overlap(boxes[names[i]], boxes[names[j]]), `${m}: ${names[i]} überlappt ${names[j]} ${JSON.stringify([boxes[names[i]], boxes[names[j]]])}`).toBe(false);
    for (const [n, b] of Object.entries(boxes)) {
      expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= 1280 + 0.5 && b.y + b.h <= 800 + 0.5, `${m}: ${n} im Fenster ${JSON.stringify(b)}`).toBe(true);
    }
    // jeder Knopf liegt oben (nicht verdeckt)
    const hidden = await page.$$eval('.tooldock button.tool', (els) =>
      els
        .filter((b) => {
          const r = b.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !b.contains(top);
        })
        .map((b) => b.dataset.tool ?? b.dataset.action),
    );
    expect(hidden, `${m}: verdeckte Dock-Knöpfe`).toEqual([]);
    await setMode(app, 'select');
  }
  // alle Werkzeuge per Klick erreichbar
  await pickRoad(app, -30, 0);
  for (const m of ['split', ...KEYED]) {
    await page.click(`[data-tool=${m}]`);
    await app.settled();
    expect(await app.mode(), `Klick ${m}`).toBe(m);
    await page.click('.mode-hint [data-action=exit-tool]');
    await app.settled();
  }
  await page.click('[data-action=snapping]');
  await page.click('[data-action=snapping]');
  await page.click('[data-action=sim-play]');
  await page.click('[data-action=sim-play]');
  await app.settled();
  const s = await state(app);
  expect([s.snapping, s.running], 'Fang und Simulation per Klick hin und zurück').toEqual([true, false]);
  await app.screenshot('1280x800');
  await app.expectHealthy();
});

test('Neuladen in jedem Thema und Seitenleisten-Zustand ohne Fehler', async ({ page, app, expect }) => {
  await watchFirstPaint(page);
  await road(app, [[-60, 0], [60, 0]]);
  for (const [theme, panel] of [
    ['light', '1'],
    ['light', '0'],
    ['dark', '0'],
    ['dark', '1'],
  ]) {
    await app.ev(([t, p]) => {
      localStorage.setItem('streetlab.theme', t);
      localStorage.setItem('streetlab.panel', p);
    }, [theme, panel]);
    await app.reload();
    const note = `${theme}/${panel === '1' ? 'ein' : 'aus'}`;
    expect(await app.ev(() => window.__e2eFirst), `${note}: vor dem App-Start`).toEqual({ panelHidden: panel === '0', theme, appLoaded: false });
    expect(await htmlState(page), `${note}: Zustand`).toEqual({
      panelHidden: panel === '0',
      ariaHidden: String(panel === '0'),
      expanded: String(panel === '1'),
      theme,
    });
    expect((await app.counts()).corridors, `${note}: Straße da`).toBe(1);
    expect(await page.locator('[data-tool]').count(), `${note}: Dock`).toBe(8);
    expect(app.net.unexpected, `${note}: Netzanfragen`).toEqual([]);
    await app.expectHealthy(`${note}: `);
  }
});
