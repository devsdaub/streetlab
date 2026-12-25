// Kreuzungen: Bauform, Regelung, Vorfahrt, Querungen, Spurverbindungen, Kreuzungsbereiche.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, ll, test, ExpectError } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));

// ---------------------------------------------------------------- Szenen (altes Format, Meter)

/** Querschnitt mit festen Streifen-IDs */
const strips = (pre, spec) => spec.map(([type, width, dir = 1], i) => ({ id: `${pre}${i}`, type, width, dir, lineRight: 'auto' }));
const HAUPT = [['sidewalk', 2.5], ['bike', 2, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['bike', 2, 1], ['sidewalk', 2.5]];
const WOHN = [['sidewalk', 2.5], ['parking', 2], ['drive', 3, -1], ['drive', 3, 1], ['parking', 2], ['sidewalk', 2.5]];
const EINBAHN2 = [['drive', 3.25, 1], ['drive', 3.25, 1], ['sidewalk', 2.5]];
const EINBAHN = [['sidewalk', 2.5], ['parking', 2], ['drive', 3.5, 1], ['sidewalk', 2.5]];
const RADWEG = [['bike', 1.6, -1], ['bike', 1.6, 1]]; // Vorlage „Zweirichtungsradweg“
const FUSS = [['sidewalk', 3]]; // Vorlage „Fußweg“

const road = (id, name, pts, spec) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile: strips(`${id}.`, spec), smooth: true });
const scene = (roads, { center = [0, 0], zoom = 18.6 } = {}) => ({ version: 1, name: 'E2E', basemap: 'none', view: { center: ll(...center), zoom }, roads });

/** Hauptstraße (Radstreifen) × Wohnstraße, Knoten in der Mitte */
const CROSS = () =>
  scene([road('ow', 'Hauptstraße', [[-60, 0], [0, 0], [60, 0]], HAUPT), road('ns', 'Wohnstraße', [[0, -60], [0, 0], [0, 60]], WOHN)]);
/** zwei Richtungsfahrbahnen (12 m Abstand), gekreuzt von der Querstraße */
const DUAL = () =>
  scene([
    road('bn', 'Bundesstraße', [[70, 6], [0, 6], [-70, 6]], EINBAHN2),
    road('bs', 'Bundesstraße', [[-70, -6], [0, -6], [70, -6]], EINBAHN2),
    road('q', 'Querstraße', [[0, -60], [0, -6], [0, 6], [0, 60]], WOHN),
  ]);
/** versetzte Einmündungen, 10 m auseinander */
const OFFSET = () =>
  scene(
    [road('ax', 'Achse', [[-60, 0], [0, 0], [10, 0], [70, 0]], WOHN), road('no', 'Nordweg', [[0, 0], [0, 60]], WOHN), road('su', 'Südweg', [[10, 0], [10, -60]], WOHN)],
    { center: [5, 0] },
  );

// ---------------------------------------------------------------- Geometrie

const M = 111320;
const meters = (o, [lng, lat]) => [(lng - o[0]) * M * Math.cos((o[1] * Math.PI) / 180), (lat - o[1]) * M];
const ringArea = (ring) => {
  const q = ring.map((p) => meters(ring[0], p));
  let a = 0;
  for (let i = 1; i < q.length; i++) a += q[i - 1][0] * q[i][1] - q[i][0] * q[i - 1][1];
  return Math.abs(a / 2);
};
const centroid = (f) => {
  const r = f.geometry.coordinates[0].slice(0, -1);
  return [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];
};
/** Abstand Punkt → Linienzug in Metern */
const polyDist = (p, pts) => {
  const q = pts.map((x) => meters(p, x));
  let best = Infinity;
  for (let i = 1; i < q.length; i++) {
    const [a, b] = [q[i - 1], q[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, -(a[0] * dx + a[1] * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(a[0] + t * dx, a[1] + t * dy));
  }
  return best;
};
const round = (v, d = 1) => Math.round(v * 10 ** d) / 10 ** d;

// ---------------------------------------------------------------- Darstellung auswerten

/** Darstellung wie im Browser (scripts/checks.mjs), Regelverstöße und Ergebnis */
async function render(app) {
  const r = await app.checkRender();
  return Array.isArray(r) ? { errs: r, built: null } : r;
}

/** Netz, Darstellungsregeln und Seitenfehler (lib.expectHealthy liest errs nicht) */
async function healthy(app, note = '') {
  const n = await app.checkNet();
  if (n.length) throw new ExpectError(`${note}Netz ungültig: ${n.slice(0, 5).join(' · ')}`);
  const { errs } = await render(app);
  if (errs.length) throw new ExpectError(`${note}Darstellung: ${errs.slice(0, 5).join(' · ')}`);
  if (app.errors.length) throw new ExpectError(`${note}${app.errors.join(' · ')}`);
}

const SIGN_OF = (parts) => {
  const colors = new Set(parts.map((p) => p.color));
  if (colors.has('#2fbf71')) return 'signal';
  if (colors.has('#f2c230')) return 'main';
  if (colors.has('#1f5fbf')) return 'zebra';
  const red = parts.find((p) => p.color === '#c8262c');
  if (red) return red.rank === 7 ? 'stop' : 'yield';
  return 'other';
};

/**
 * Elemente eines Knotens bzw. Bereichs: Flächen, Markierungen, Schilder je Arm.
 * Zuordnung zum Arm über den nächsten Arm-Straßenzug.
 */
function junctionParts(built, roads, key) {
  const info = built.junctions.get(key);
  const byId = new Map(roads.map((r) => [r.id, r]));
  const armOf = (f) => {
    const c = centroid(f);
    let best = null, d = Infinity;
    for (const a of info?.arms ?? []) {
      const r = byId.get(a.roadId);
      const dd = r ? polyDist(c, r.points) : Infinity;
      if (dd < d) [d, best] = [dd, a.armId];
    }
    return best;
  };
  const mine = (kind) => built[kind].features.filter((f) => f.properties.node === info?.key);
  const surf = mine('surfaces'), mark = mine('markings'), deco = mine('decor');
  const sids = new Map();
  for (const f of deco) if (f.properties.kind === 'sign') (sids.get(f.properties.sid) ?? sids.set(f.properties.sid, []).get(f.properties.sid)).push(f);
  const signs = [...sids.entries()].map(([sid, parts]) => ({ sid, type: SIGN_OF(parts.map((p) => p.properties)), arm: armOf(parts[0]) }));
  const byArm = (list) => {
    const out = {};
    for (const f of list) {
      const a = armOf(f);
      out[a] = (out[a] ?? 0) + 1;
    }
    return out;
  };
  const kind = (list, k) => list.filter((f) => f.properties.kind === k);
  return {
    info,
    asphalt: kind(surf, 'asphalt'),
    area: kind(surf, 'asphalt').reduce((s, f) => s + ringArea(f.geometry.coordinates[0]), 0),
    surfaces: surf,
    furt: kind(surf, 'furt'),
    stoplines: kind(mark, 'stopline'),
    stoplinesByArm: byArm(kind(mark, 'stopline')),
    zebraByArm: byArm(kind(mark, 'zebra')),
    furtLinesByArm: byArm(kind(mark, 'crossing')),
    plain: mark.filter((f) => !f.properties.kind),
    signs,
    signTypes: signs.map((s) => s.type).sort(),
    signsByArm: Object.fromEntries(signs.map((s) => [s.arm, s.type])),
  };
}

async function parts(app, key) {
  const { built, errs } = await render(app);
  const { roads } = await app.view();
  return { ...junctionParts(built, roads, key), errs, built, roads };
}

/** im Browser sichtbare Elemente des Knotens: Schild-IDs und Arten */
const visible = (app, key) =>
  app.ev((key) => {
    const m = window.__streetlab.map;
    const layers = m.getStyle().layers.map((l) => l.id).filter((id) => /^(surfaces|markings|decor)-/.test(id));
    const fs = m.queryRenderedFeatures({ layers }).filter((f) => f.properties.node === key);
    const sids = [...new Set(fs.filter((f) => f.properties.sid).map((f) => f.properties.sid))].sort();
    const kinds = [...new Set(fs.map((f) => f.properties.kind).filter(Boolean))].sort();
    return { sids, kinds };
  }, key);

// ---------------------------------------------------------------- Zustand und Bedienung

/** Auswahl im Editor samt Kreuzungsdaten */
const selection = (app) =>
  app.ev(() => {
    const e = window.__streetlab.editor;
    const i = e.selectedNode ? e.getInfo(e.selectedNode) : null;
    return { node: e.selectedNode, road: e.selectedId, laneEdit: e.laneEdit, lane: e.selectedLane, info: i ? JSON.parse(JSON.stringify(i)) : null };
  });

/** Einstellungen je Knoten (nur eingestellte) */
const settingsOf = (app) =>
  app.ev(() => Object.fromEntries(Object.values(window.__streetlab.store.project.net.nodes).filter((n) => n.junction).map((n) => [n.id, JSON.parse(JSON.stringify(n.junction))])));

/** Karte auf Meter-Punkt und Zoom setzen (app.jump serialisiert die ganze Karte zurück) */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => {
    window.__streetlab.map.jumpTo({ center: c, zoom: z });
  }, [ll(x, y), zoom]);
  await app.settled();
}

/** oberste Flächen an einer Stelle: Ebene und Zugehörigkeit */
async function hitsAt(app, x, y) {
  const p = await app.px(x, y);
  return app.ev((p) => {
    const m = window.__streetlab.map;
    const r = document.getElementById('map').getBoundingClientRect();
    return m
      .queryRenderedFeatures([p.x - r.left, p.y - r.top])
      .filter((f) => f.layer.id.startsWith('surfaces'))
      .map((f) => ({ layer: f.layer.id, node: f.properties.node ?? null, road: f.properties.roadId ?? null, type: f.properties.kind ?? f.properties.type }));
  }, p);
}

const undoDepth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const blur = (app) => app.ev(() => document.activeElement?.blur());

/** Knoten mit mindestens drei Armen nahe (x, y) */
async function nodeAt(app, x, y) {
  const ns = (await app.nodes()).filter((n) => n.arms >= 3);
  const n = ns.find((n) => Math.hypot(app.xy(n.pos)[0] - x, app.xy(n.pos)[1] - y) < 1);
  if (!n) throw new ExpectError(`kein Kreuzungsknoten bei ${x}/${y}`);
  return n.id;
}

/** Kreuzung anklicken; gibt die Auswahl zurück */
async function pick(app, x, y, expect) {
  await app.click(x, y);
  await app.settled();
  const s = await selection(app);
  expect(s.node, `Klick ${x}/${y} wählt einen Knoten (gewählt: Straße ${s.road})`).toBeTruthy();
  return s;
}

/** Kopf des Inspektors */
const head = (page) =>
  page.evaluate(() => {
    const q = (s) => document.querySelector(`#panel .inspector-head ${s}`)?.textContent?.trim() ?? null;
    return { kicker: q('.kicker > span'), title: q('.title'), sub: q('.muted.small') };
  });

/** Zeilen „Zufahrten“ im Inspektor mit Arm-ID (Reihenfolge wie im Inspektor) */
async function armRows(app) {
  const order = await app.ev(() => {
    const S = window.__streetlab;
    const net = S.store.project.net;
    const i = S.editor.getInfo(S.editor.selectedNode);
    const outer = new Set(i.arms.map((a) => a.armId));
    return i.nodes
      .filter((m) => net.nodes[m])
      .flatMap((m) => S.net.armsAt(net, m).map(({ c, end }) => ({ armId: `${c.id}:${end}`, node: m })))
      .filter((a) => outer.has(a.armId));
  });
  const labels = await app.page.locator('#panel .arm').evaluateAll((els) => els.map((e) => e.dataset.arm));
  if (labels.length !== order.length) throw new ExpectError(`Zufahrten im Inspektor: ${labels.length}, Arme: ${order.length}`);
  return order.map((a, i) => ({ ...a, label: labels[i], index: i }));
}
const armByLabel = (rows, label) => {
  const r = rows.filter((x) => x.label === label);
  if (r.length !== 1) throw new ExpectError(`Zufahrt „${label}“ ${r.length}× gefunden (${rows.map((x) => x.label).join(', ')})`);
  return r[0];
};

/** Auswahlliste im Inspektor setzen (optional in einer Zufahrt) */
async function choose(app, action, value, row = null) {
  const scope = row === null ? app.page.locator('#panel') : app.page.locator('#panel .arm').nth(row);
  await scope.locator(`select[data-action=${action}]`).selectOption(value);
  await app.settled();
}
const selectValue = (app, action, row = null) =>
  (row === null ? app.page.locator('#panel') : app.page.locator('#panel .arm').nth(row)).locator(`select[data-action=${action}]`).inputValue();

/** Schalter im Inspektor */
const toggleLoc = (app, label) => app.page.locator('#panel label.toggle', { hasText: label });
async function flip(app, label) {
  await toggleLoc(app, label).click();
  await app.settled();
}
const isOn = (app, label) => toggleLoc(app, label).locator('input').isChecked();

/** Eckradius per Tastatur am Regler (Pos1 = 1 m, Ende = 20 m) */
async function radiusKey(app, key) {
  const inp = app.page.locator('#panel .field', { hasText: 'Eckradius' }).locator('input[type=range]');
  await inp.focus();
  await app.page.keyboard.press(key);
  await app.settled();
  await blur(app);
}

const laneBtn = (page) => page.locator('#panel [data-action=lane-edit]');
const resetBtn = (page) => page.locator('#panel section.group', { has: page.locator('h3', { hasText: /^Spurverbindungen$/ }) }).locator('button', { hasText: 'Zurücksetzen' });
const dockLaneBtn = (page) => page.locator('#dock .me > button.btn');

/** Spur-Overlay: Quelldaten und Farbregel */
const laneOverlay = (app) =>
  app.ev(() => {
    const m = window.__streetlab.map;
    const data = (id) => m.getSource(id).serialize().data.features.map((f) => f.properties);
    const rendered = m.queryRenderedFeatures({ layers: ['lane-links', 'lane-ends'] }).length;
    return { links: data('lane-links'), ends: data('lane-ends'), rendered, color: m.getPaintProperty('lane-links', 'line-color'), endColor: m.getPaintProperty('lane-ends', 'circle-color') };
  });
/** Farbe aus einem match-Ausdruck */
const matchColor = (expr, v) => {
  for (let i = 2; i < expr.length - 1; i += 2) if (expr[i] === v) return expr[i + 1];
  return expr[expr.length - 1];
};

/** Spurende in der Karte anklicken (Position aus den Kreuzungsdaten) */
async function clickLane(app, lane) {
  const p = await app.px(...app.xy(lane.pos));
  await app.page.mouse.move(p.x, p.y, { steps: 3 });
  await app.page.mouse.down();
  await app.page.mouse.up();
  await app.settled();
}

// ================================================================ Tests

test('Kreuzung: zwei Straßen kreuzen, Klick auf die Fläche öffnet Inspektor und Kartenfenster', async ({ page, app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[0, -50], [0, 50]]);
  await app.key('Escape');
  const s = await pick(app, 3, 3, expect);
  expect(s.info.nodes, 'ein Knoten').toHaveLength(1);
  expect(s.info.arms, 'vier Arme').toHaveLength(4);
  expect(await head(page), 'Kopf des Inspektors').toEqual({ kicker: 'Knotenpunkt', title: 'Kreuzung', sub: 'Straße 1 · Straße 2' });
  // Inspektor: Bauform, Regelung, Spurverbindungen
  expect(await page.locator('#panel [data-action=kind] button').allInnerTexts()).toEqual(['Kreuzung', 'Kreisverkehr', 'Mini-Kreisel']);
  expect(await page.locator('#panel [data-action=kind] button.on').getAttribute('data-value')).toBe('cross');
  expect(await page.locator('#panel select[data-action=control] option').allInnerTexts()).toEqual(['Rechts vor links', 'Haltlinien', 'Vorfahrt per Schild', 'Ampel', 'Stopp an allen Zufahrten']);
  expect(await laneBtn(page).innerText()).toBe('Bearbeiten');
  expect(await page.locator('#panel .arm').count(), 'Zufahrten').toBe(4);
  // Kartenfenster oben links
  expect(await page.locator('#dock .me-head').innerText()).toMatch(/Knotenpunkt\s*Details im Inspektor/i);
  expect(await page.locator('#dock .segmented button').allInnerTexts(), 'Bauform-Segment').toEqual(['Kreuzung', 'Kreisverkehr', 'Mini-Kreisel']);
  expect(await page.locator('#dock .segmented button.on').getAttribute('data-value')).toBe('cross');
  expect(await page.locator('#dock select').inputValue(), 'Regelung im Kartenfenster').toBe('stoplines');
  expect(await page.locator('#dock select option').count()).toBe(5);
  expect(await dockLaneBtn(page).innerText()).toBe('Spurverbindungen bearbeiten');
  await healthy(app);
  await app.screenshot('inspektor');
});

test('Kreuzung: Standardwerte Eckradius 6, keine Querung, Radfurt an, Haltlinien', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  expect(await settingsOf(app), 'ohne Einstellung gespeichert').toEqual({});
  await pick(app, 0, 0, expect);
  const radius = page.locator('#panel .field', { hasText: 'Eckradius' });
  expect(await radius.locator('input[type=range]').inputValue()).toBe('6');
  expect(await radius.locator('input[type=range]').getAttribute('min')).toBe('1');
  expect(await radius.locator('input[type=range]').getAttribute('max')).toBe('20');
  expect(await radius.locator('.slider-value').innerText()).toBe('6,00 m');
  expect(await selectValue(app, 'crossing'), 'Querung (alle)').toBe('none');
  expect(await selectValue(app, 'control'), 'Regelung').toBe('stoplines');
  expect(await isOn(app, 'Radfurt'), 'Radfurt').toBe(true);
  expect(await isOn(app, 'Abbiegeleitlinien'), 'Abbiegeleitlinien').toBe(false);
  for (let i = 0; i < 4; i++) expect(await selectValue(app, 'arm-crossing', i), `Querung Arm ${i}`).toBe('');
  // Darstellung des Standards: Haltlinie je Zufahrt, Radfurten, keine Schilder, keine Querung
  const p = await parts(app, key);
  expect(p.asphalt, 'eine Kreuzungsfläche').toHaveLength(1);
  expect(Object.values(p.stoplinesByArm), 'Haltlinie an jeder Zufahrt').toEqual([1, 1, 1, 1]);
  expect(p.signs, 'keine Schilder').toHaveLength(0);
  expect(p.furt.length, 'Radfurten (Hauptstraße mit Radstreifen)').toBe(2);
  expect(Object.keys(p.zebraByArm).length + Object.keys(p.furtLinesByArm).length, 'keine Querung').toBe(0);
  // Standard heißt: kein Eintrag am Knoten
  expect(await settingsOf(app)).toEqual({});
  await healthy(app);
});

test('Kreuzung: Eckradius 1–20 verändert die Kreuzungsfläche', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const a6 = (await parts(app, key)).area;
  await radiusKey(app, 'Home');
  expect((await settingsOf(app))[key]?.radius, 'Pos1 → 1 m').toBe(1);
  expect(await page.locator('#panel .field', { hasText: 'Eckradius' }).locator('.slider-value').innerText()).toBe('1,00 m');
  const a1 = (await parts(app, key)).area;
  await healthy(app, 'Radius 1: ');
  await radiusKey(app, 'End');
  expect((await settingsOf(app))[key]?.radius, 'Ende → 20 m').toBe(20);
  const p20 = await parts(app, key);
  await healthy(app, 'Radius 20: ');
  expect(a1, `Fläche 1 m (${round(a1)} m²) < 6 m (${round(a6)} m²)`).toBeLessThan(a6);
  expect(p20.area, `Fläche 20 m (${round(p20.area)} m²) deutlich größer als 6 m`).toBeGreaterThan(a6 * 1.3);
  app.record('Flächen', [a1, a6, p20.area].map((v) => round(v)));
  // Pfeiltaste: halbe Meter
  await radiusKey(app, 'ArrowLeft');
  expect((await settingsOf(app))[key]?.radius, 'Pfeil links → 19,5 m').toBe(19.5);
});

test('Kreuzung: Regelung setzt control und stopLines, Markierungen und Schilder folgen', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const rows = await armRows(app);
  const arm = (l) => armByLabel(rows, l).armId;
  const [hw, ho, ws, wn] = [arm('Hauptstraße aus Westen'), arm('Hauptstraße aus Osten'), arm('Wohnstraße aus Süden'), arm('Wohnstraße aus Norden')];
  const expected = {
    none: { lines: {}, signs: {} },
    stoplines: { lines: { [hw]: 1, [ho]: 1, [ws]: 1, [wn]: 1 }, signs: {} },
    signals: { lines: { [hw]: 1, [ho]: 1, [ws]: 1, [wn]: 1 }, signs: { [hw]: 'signal', [ho]: 'signal', [ws]: 'signal', [wn]: 'signal' } },
    allstop: { lines: { [hw]: 1, [ho]: 1, [ws]: 1, [wn]: 1 }, signs: { [hw]: 'stop', [ho]: 'stop', [ws]: 'stop', [wn]: 'stop' } },
    // automatisch: breitere, gerade durchgehende Straße hat Vorfahrt, Wartelinie gestrichelt
    priority: { signs: { [hw]: 'main', [ho]: 'main', [ws]: 'yield', [wn]: 'yield' } },
  };
  for (const c of ['none', 'signals', 'allstop', 'priority', 'stoplines']) {
    await choose(app, 'control', c);
    const st = (await settingsOf(app))[key];
    expect(st?.control, `${c}: control`).toBe(c);
    expect(st?.stopLines, `${c}: stopLines`).toBe(c !== 'none');
    expect(await selectValue(app, 'control'), `${c}: Auswahl`).toBe(c);
    expect(await page.locator('#dock select').inputValue(), `${c}: Kartenfenster`).toBe(c);
    const p = await parts(app, key);
    if (expected[c].lines) expect(Object.fromEntries(Object.entries(p.stoplinesByArm).sort()), `${c}: Haltlinien je Arm`).toEqual(Object.fromEntries(Object.entries(expected[c].lines).sort()));
    expect(Object.fromEntries(Object.entries(p.signsByArm).sort()), `${c}: Schilder je Arm`).toEqual(Object.fromEntries(Object.entries(expected[c].signs).sort()));
    if (c === 'priority') {
      expect(p.stoplinesByArm[hw] ?? 0, 'Vorfahrt: keine Haltlinie auf der Hauptstraße').toBe(0);
      expect(p.stoplinesByArm[ws], 'Vorfahrt gewähren: gestrichelte Wartelinie (mehrere Teile)').toBeGreaterThan(1);
    }
    // sichtbar in der Karte
    const v = await visible(app, key);
    expect(v.sids, `${c}: sichtbare Schilder = gebaute`).toEqual(p.signs.map((s) => s.sid).sort());
    expect(v.kinds.includes('stopline'), `${c}: Haltlinie sichtbar`).toBe(c !== 'none');
    await healthy(app, `${c}: `);
  }
});

test('Kreuzung: Regelung je Arm, „wie Knoten“ entfernt den Eintrag, Vorbelegung setzt zurück', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  expect(await page.locator('#panel select[data-action=role]').count(), 'Haltlinien: Regelung je Zufahrt').toBe(4);
  await choose(app, 'control', 'priority');
  expect(await page.locator('#panel select[data-action=role]').count(), 'Rolle je Zufahrt').toBe(4);
  expect((await page.locator('#panel .arm').nth(0).locator('select[data-action=role] option').allInnerTexts()).slice(1)).toEqual(['Ampel', 'Vorfahrt gewähren', 'Stopp', 'Vorfahrt', 'Rechts vor links']);
  const rows = await armRows(app);
  const ws = armByLabel(rows, 'Wohnstraße aus Süden');
  const ho = armByLabel(rows, 'Hauptstraße aus Osten');
  for (const [role, sign] of [['stop', 'stop'], ['main', 'main'], ['yield', 'yield']]) {
    await choose(app, 'role', role, ws.index);
    expect((await settingsOf(app))[key]?.roles, `Süden: ${role}`).toEqual({ [ws.armId]: role });
    expect((await parts(app, key)).signsByArm[ws.armId], `Schild Süden bei ${role}`).toBe(sign);
    expect(await selectValue(app, 'role', ws.index)).toBe(role);
  }
  await choose(app, 'role', 'stop', ws.index);
  await choose(app, 'role', 'yield', ho.index);
  let p = await parts(app, key);
  expect(p.signsByArm[ho.armId], 'Osten: Vorfahrt gewähren statt automatisch Vorfahrt').toBe('yield');
  expect(p.signsByArm[ws.armId], 'Süden bleibt Stopp').toBe('stop');
  expect((await settingsOf(app))[key].roles).toEqual({ [ws.armId]: 'stop', [ho.armId]: 'yield' });
  // automatisch: Eintrag fällt weg, Schild wieder automatisch
  await choose(app, 'role', '', ho.index);
  const roles = (await settingsOf(app))[key].roles;
  expect(ho.armId in roles, 'automatisch entfernt den Eintrag').toBe(false);
  expect(roles[ws.armId]).toBe('stop');
  expect((await parts(app, key)).signsByArm[ho.armId], 'Osten wieder automatisch Vorfahrt').toBe('main');
  // andere Vorbelegung: Arme zurückgesetzt, Schilder folgen der Regelung
  await choose(app, 'control', 'signals');
  expect(await selectValue(app, 'role', ws.index), 'Vorbelegung setzt den Arm zurück').toBe('');
  p = await parts(app, key);
  expect(p.signTypes, 'Ampel an allen Zufahrten').toEqual(['signal', 'signal', 'signal', 'signal']);
  // teilweise signalisiert: Süden Vorfahrt gewähren
  await choose(app, 'role', 'yield', ws.index);
  p = await parts(app, key);
  expect(p.signsByArm[ws.armId], 'Süden: Vorfahrt gewähren').toBe('yield');
  expect(p.signTypes.filter((t) => t === 'signal').length, 'übrige drei mit Ampel').toBe(3);
  await healthy(app);
});

test('Kreuzung: Ampel zeigt die Signalprogramm-Gruppe', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const group = page.locator('#panel .sim-signal');
  for (const c of ['none', 'stoplines', 'priority', 'allstop']) {
    await choose(app, 'control', c);
    expect(await group.count(), `${c}: keine Signalgruppe`).toBe(0);
  }
  await choose(app, 'control', 'signals');
  expect(await group.count(), 'Ampel: Signalgruppe').toBe(1);
  expect(await group.getAttribute('data-signal'), 'Signalgruppe des Knotens').toBe(key);
  const text = await group.innerText();
  expect(text).toMatch(/Signalprogramm/i);
  expect(text).toContain('Phase 1');
  expect(text).toContain('Phase 2');
  expect(text).toContain('Hauptstraße');
  expect(text).toContain('Wohnstraße');
  // auch über das Kartenfenster
  await page.locator('#dock select').selectOption('none');
  await app.settled();
  expect(await group.count(), 'Kartenfenster: Rechts vor links').toBe(0);
  await page.locator('#dock select').selectOption('signals');
  await app.settled();
  expect(await group.count(), 'Kartenfenster: Ampel').toBe(1);
  expect((await settingsOf(app))[key].control).toBe('signals');
});

test('Kreuzung: Querung (alle) keine, Zebrastreifen, Fußgängerfurt an allen Armen', { project: CROSS() }, async ({ app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const arms = (await armRows(app)).map((r) => r.armId).sort();
  for (const c of ['zebra', 'furt', 'none']) {
    await choose(app, 'crossing', c);
    expect((await settingsOf(app))[key]?.crossing, `${c}: crossing`).toBe(c);
    const p = await parts(app, key);
    const zebra = Object.keys(p.zebraByArm).sort(), furt = Object.keys(p.furtLinesByArm).sort();
    expect(zebra, `${c}: Zebrastreifen an`).toEqual(c === 'zebra' ? arms : []);
    expect(furt, `${c}: Fußgängerfurt an`).toEqual(c === 'furt' ? arms : []);
    expect(p.signTypes, `${c}: Schilder`).toEqual(c === 'zebra' ? ['zebra', 'zebra', 'zebra', 'zebra'] : []);
    const v = await visible(app, key);
    expect(v.kinds.includes('zebra'), `${c}: Zebrastreifen sichtbar`).toBe(c === 'zebra');
    expect(v.kinds.includes('crossing'), `${c}: Furt sichtbar`).toBe(c === 'furt');
    await healthy(app, `${c}: `);
  }
});

test('Kreuzung: Querung je Arm überschreibt nur diesen Arm', { project: CROSS() }, async ({ app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  await choose(app, 'crossing', 'zebra');
  const rows = await armRows(app);
  const all = rows.map((r) => r.armId).sort();
  const ws = armByLabel(rows, 'Wohnstraße aus Süden'), hw = armByLabel(rows, 'Hauptstraße aus Westen');
  expect(await app.page.locator('#panel .arm').nth(0).locator('select[data-action=arm-crossing] option').allInnerTexts()).toEqual(['Querung wie alle', 'keine Querung', 'Zebrastreifen', 'Fußgängerfurt (Ampel)']);
  await choose(app, 'arm-crossing', 'none', ws.index);
  let st = (await settingsOf(app))[key];
  expect(st.armCrossing, 'nur Süden ohne Querung').toEqual({ [ws.armId]: 'none' });
  expect(st.crossing).toBe('zebra');
  let p = await parts(app, key);
  expect(Object.keys(p.zebraByArm).sort(), 'Zebrastreifen an den anderen drei').toEqual(all.filter((a) => a !== ws.armId));
  await choose(app, 'arm-crossing', 'furt', hw.index);
  p = await parts(app, key);
  expect(Object.keys(p.furtLinesByArm), 'Furt nur im Westen').toEqual([hw.armId]);
  expect(Object.keys(p.zebraByArm).sort(), 'Zebrastreifen an zwei Armen').toEqual(all.filter((a) => a !== ws.armId && a !== hw.armId));
  await healthy(app, 'gemischt: ');
  // „Querung wie alle“ entfernt die Ausnahme
  await choose(app, 'arm-crossing', '', ws.index);
  await choose(app, 'arm-crossing', '', hw.index);
  st = (await settingsOf(app))[key];
  expect(Object.keys(st.armCrossing ?? {}), 'keine Ausnahmen mehr').toEqual([]);
  p = await parts(app, key);
  expect(Object.keys(p.zebraByArm).sort(), 'wieder überall Zebrastreifen').toEqual(all);
  await healthy(app);
});

test('Kreuzung: Radfurt und Abbiegeleitlinien schalten die Markierungen', { project: CROSS() }, async ({ app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const p0 = await parts(app, key);
  expect(p0.furt.length, 'Radfurten an').toBe(2);
  await flip(app, 'Radfurt');
  expect((await settingsOf(app))[key].bikeCrossing).toBe(false);
  expect(await isOn(app, 'Radfurt')).toBe(false);
  const p1 = await parts(app, key);
  expect(p1.furt.length, 'Radfurt aus: keine grünen Bänder').toBe(0);
  expect(p1.plain.length, 'Radfurt aus: Randlinien der Furt weg').toBeLessThan(p0.plain.length);
  await healthy(app, 'Radfurt aus: ');
  await flip(app, 'Radfurt');
  expect((await parts(app, key)).furt.length, 'Radfurt wieder an').toBe(2);
  // Leitlinien: gestrichelte Linien entlang der Linksabbieger
  const lefts = p0.info.links.filter((l) => l.move === 'left' && !l.bike);
  expect(lefts.length, 'Linksabbiege-Verbindungen').toBe(4);
  await flip(app, 'Abbiegeleitlinien');
  expect((await settingsOf(app))[key].guides).toBe(true);
  const p2 = await parts(app, key);
  const added = p2.plain.filter((f) => !p0.plain.some((g) => JSON.stringify(g.geometry) === JSON.stringify(f.geometry)));
  expect(added.length, 'Leitlinien zusätzlich gezeichnet').toBeGreaterThan(8);
  const onLeft = added.filter((f) => lefts.some((l) => polyDist(centroid(f), l.pts) < 0.3));
  expect(onLeft.length, 'alle neuen Striche liegen auf Linksabbiege-Kurven').toBe(added.length);
  await healthy(app, 'Leitlinien: ');
  await flip(app, 'Abbiegeleitlinien');
  expect((await parts(app, key)).plain.length, 'Leitlinien aus').toBe(p0.plain.length);
});

test('Kreuzung: Armnamen nennen Straße und Himmelsrichtung', { project: CROSS() }, async ({ page, app, expect }) => {
  await pick(app, 0, 0, expect);
  const rows = await armRows(app);
  expect(rows.map((r) => r.label).sort()).toEqual(['Hauptstraße aus Osten', 'Hauptstraße aus Westen', 'Wohnstraße aus Norden', 'Wohnstraße aus Süden']);
  // Geometrie prüfen: Arm aus Osten liegt östlich usw.
  const { roads } = await app.view();
  for (const r of rows) {
    const rd = roads.find((x) => x.id === r.armId.split(':')[0]);
    const far = r.armId.endsWith(':a') ? rd.points.at(-1) : rd.points[0];
    const [x, y] = app.xy(far);
    const dir = Math.abs(x) > Math.abs(y) ? (x > 0 ? 'Osten' : 'Westen') : y > 0 ? 'Norden' : 'Süden';
    expect(r.label.endsWith(`aus ${dir}`), `${r.label}: fernes Ende bei ${round(x)}/${round(y)}`).toBe(true);
  }
  expect(await page.locator('#panel .arm .arm-name').allInnerTexts(), 'Beschriftung = data-arm').toEqual(rows.map((r) => r.label));
});

test('Spurverbindungen: Bearbeiten zeigt farbige Verbindungen, Fertig beendet', { project: CROSS() }, async ({ page, app, expect }) => {
  await pick(app, 0, 0, expect);
  let o = await laneOverlay(app);
  expect(o.links.length + o.ends.length, 'ohne Bearbeiten kein Overlay').toBe(0);
  await laneBtn(page).click();
  await app.settled();
  const s = await selection(app);
  expect(s.laneEdit).toBe(true);
  expect(await laneBtn(page).innerText()).toBe('Fertig');
  expect(await laneBtn(page).getAttribute('class'), 'Fertig hervorgehoben').toContain('primary');
  expect(await page.locator('#panel section.group', { has: page.locator('h3', { hasText: /^Spurverbindungen$/ }) }).locator('p').innerText()).toContain('Zufahrt (grün) anklicken, dann Ausfahrten (rot)');
  o = await laneOverlay(app);
  expect(o.links.length, 'eine Linie je Verbindung').toBe(s.info.links.length);
  expect(o.ends.length, 'ein Punkt je Spurende').toBe(s.info.lanes.length);
  expect(o.rendered, 'Overlay sichtbar').toBeGreaterThan(0);
  expect([...new Set(o.links.map((l) => l.move))].sort(), 'Arten').toEqual(['bike', 'left', 'right', 'straight']);
  const color = (m) => matchColor(o.color, m);
  expect({ left: color('left'), straight: color('straight'), right: color('right'), bike: color('bike') }, 'Farben').toEqual({ left: '#f59e0b', straight: '#38bdf8', right: '#c084fc', bike: '#22c55e' });
  expect(JSON.stringify(o.endColor)).toBe(JSON.stringify(['case', ['==', ['get', 'kind'], 'in'], '#22c55e', '#ef4444']));
  expect(o.links.every((l) => !l.active && !l.dim), 'nichts gewählt: nichts gedimmt').toBe(true);
  // Kfz-Verbindungen je Zufahrt: links, geradeaus, rechts
  const ins = s.info.lanes.filter((l) => l.kind === 'in' && !l.bike);
  for (const l of ins) expect(s.info.links.filter((k) => k.from === l.id).map((k) => k.move).sort(), `Zufahrt ${l.armId}`).toEqual(['left', 'right', 'straight']);
  await laneBtn(page).click();
  await app.settled();
  expect((await selection(app)).laneEdit).toBe(false);
  expect(await laneBtn(page).innerText()).toBe('Bearbeiten');
  o = await laneOverlay(app);
  expect(o.links.length + o.ends.length, 'Fertig: Overlay weg').toBe(0);
});

test('Spurverbindungen: Zufahrt wählen dimmt den Rest, Ausfahrt schaltet Verbindung um', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  await jump(app, 0, 0, 19.6);
  await laneBtn(page).click();
  await app.settled();
  const { info } = await selection(app);
  const rows = await armRows(app);
  const west = armByLabel(rows, 'Hauptstraße aus Westen').armId;
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike && l.armId === west);
  const auto = info.links.filter((l) => l.from === inL.id);
  const right = auto.find((l) => l.move === 'right');
  const outRight = info.lanes.find((l) => l.kind === 'out' && l.id === right.to && !l.bike);
  // grün: Zufahrt aktiv, Rest gedimmt
  await clickLane(app, inL);
  expect((await selection(app)).lane, 'Zufahrt gewählt').toBe(inL.id);
  let o = await laneOverlay(app);
  expect(o.links.filter((l) => l.active).length, 'aktive Linien = Verbindungen der Zufahrt').toBe(auto.length);
  expect(o.links.filter((l) => l.dim).length, 'übrige gedimmt').toBe(info.links.length - auto.length);
  expect(o.ends.filter((e) => e.selected && e.kind === 'in').map((e) => e.id), 'Punkt hervorgehoben').toEqual([inL.id]);
  const depth = await undoDepth(app);
  // rot: bestehende Verbindung (rechts) abwählen
  await clickLane(app, outRight);
  let conns = (await settingsOf(app))[key]?.connections;
  expect(conns?.[inL.id]?.slice().sort(), 'rechts abgewählt').toEqual(auto.filter((l) => l !== right).map((l) => l.to).sort());
  expect(await undoDepth(app), 'ein Rückgängig-Schritt').toBe(depth + 1);
  expect((await selection(app)).lane, 'Zufahrt bleibt gewählt').toBe(inL.id);
  o = await laneOverlay(app);
  expect(o.links.filter((l) => l.active).length, 'eine Linie weniger aktiv').toBe(auto.length - 1);
  let p = await parts(app, key);
  expect(p.info.links.some((l) => l.from === inL.id && l.to === right.to), 'Darstellung ohne Rechtsabbieger').toBe(false);
  // rot nochmals: wieder verbunden, ein drittes Mal: wieder entfernt
  await clickLane(app, outRight);
  conns = (await settingsOf(app))[key].connections;
  expect(conns[inL.id].slice().sort(), 'rechts wieder verbunden').toEqual(auto.map((l) => l.to).sort());
  expect((await parts(app, key)).info.links.some((l) => l.from === inL.id && l.to === right.to), 'Darstellung mit Rechtsabbieger').toBe(true);
  expect((await laneOverlay(app)).links.filter((l) => l.active).length).toBe(auto.length);
  await clickLane(app, outRight);
  conns = (await settingsOf(app))[key].connections;
  expect(conns[inL.id].includes(right.to), 'rechts wieder entfernt').toBe(false);
  expect(conns[inL.id].length).toBe(auto.length - 1);
  expect(await undoDepth(app), 'drei Klicks, drei Schritte').toBe(depth + 3);
  // grün nochmals: Auswahl aufgehoben
  await clickLane(app, inL);
  expect((await selection(app)).lane, 'zweiter Klick hebt die Wahl auf').toBe(null);
  o = await laneOverlay(app);
  expect(o.links.some((l) => l.dim || l.active), 'nichts mehr gedimmt').toBe(false);
  await healthy(app);
});

test('Spurverbindungen: gewählte Zufahrt hebt nur ihren eigenen Punkt hervor', { project: CROSS() }, async ({ page, app, expect }) => {
  await pick(app, 0, 0, expect);
  await jump(app, 0, 0, 19.6);
  await laneBtn(page).click();
  await app.settled();
  const { info } = await selection(app);
  const west = armByLabel(await armRows(app), 'Hauptstraße aus Westen').armId;
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike && l.armId === west);
  await clickLane(app, inL);
  const o = await laneOverlay(app);
  const sel = o.ends.filter((e) => e.selected).map((e) => `${e.kind}:${e.id}`);
  // durchgehende Straße: Ausfahrt gegenüber trägt dieselbe Streifen-ID
  const twin = info.lanes.filter((l) => l.kind === 'out' && l.id === inL.id).map((l) => l.armId);
  expect(sel, `hervorgehoben (Ausfahrt mit gleicher ID an ${twin.join(', ') || '–'})`).toEqual([`in:${inL.id}`]);
});

test('Spurverbindungen: rot ohne gewählte Zufahrt bewirkt nichts', { project: CROSS() }, async ({ page, app, expect }) => {
  await pick(app, 0, 0, expect);
  await jump(app, 0, 0, 19.6);
  await laneBtn(page).click();
  await app.settled();
  const { info } = await selection(app);
  const before = await app.project();
  const depth = await undoDepth(app);
  for (const out of info.lanes.filter((l) => l.kind === 'out' && !l.bike)) {
    await clickLane(app, out);
    const s = await selection(app);
    expect(s.laneEdit && !!s.node, 'Bearbeiten und Auswahl bleiben').toBe(true);
    expect(s.lane, 'keine Zufahrt gewählt').toBe(null);
  }
  expect(await undoDepth(app), 'kein Rückgängig-Schritt').toBe(depth);
  expect((await app.project()).net, 'Netz unverändert').toEqual(before.net);
});

test('Spurverbindungen: Zurücksetzen erst nach Festlegung, löscht sie wieder', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  expect(await resetBtn(page).isDisabled(), 'ohne Festlegung gesperrt').toBe(true);
  await jump(app, 0, 0, 19.6);
  await laneBtn(page).click();
  await app.settled();
  const { info } = await selection(app);
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike);
  const target = info.links.find((l) => l.from === inL.id && l.move === 'left');
  await clickLane(app, inL);
  await clickLane(app, info.lanes.find((l) => l.kind === 'out' && l.id === target.to && !l.bike));
  expect(Object.keys((await settingsOf(app))[key].connections ?? {}), 'festgelegt').toEqual([inL.id]);
  expect(await resetBtn(page).isDisabled(), 'jetzt bedienbar').toBe(false);
  await resetBtn(page).click();
  await app.settled();
  expect((await settingsOf(app))[key].connections, 'Festlegung gelöscht').toBe(undefined);
  expect(await resetBtn(page).isDisabled(), 'wieder gesperrt').toBe(true);
  const now = (await selection(app)).info.links.filter((l) => l.from === inL.id).map((l) => l.to).sort();
  expect(now, 'wieder automatisch').toEqual(info.links.filter((l) => l.from === inL.id).map((l) => l.to).sort());
});

test('Spurverbindungen: Esc beendet erst die Spurbearbeitung, dann die Auswahl', { project: CROSS() }, async ({ page, app, expect }) => {
  await pick(app, 0, 0, expect);
  await laneBtn(page).click();
  await app.settled();
  const { info } = await selection(app);
  await clickLane(app, info.lanes.find((l) => l.kind === 'in' && !l.bike));
  await app.key('Escape');
  let s = await selection(app);
  expect(s.laneEdit, 'Esc 1: Spurbearbeitung aus').toBe(false);
  expect(s.lane, 'Esc 1: Zufahrt abgewählt').toBe(null);
  expect(s.node, 'Esc 1: Kreuzung bleibt gewählt').toBe(info.key);
  expect(await laneBtn(page).innerText()).toBe('Bearbeiten');
  const o = await laneOverlay(app);
  expect(o.links.length + o.ends.length, 'Overlay weg').toBe(0);
  expect(await head(page).then((h) => h.kicker)).toBe('Knotenpunkt');
  await app.key('Escape');
  s = await selection(app);
  expect(s.node, 'Esc 2: Auswahl aufgehoben').toBe(null);
  expect(await page.locator('#panel .inspector-head .kicker').innerText(), 'Projektansicht').toMatch(/^Projekt$/i);
  expect(await page.locator('#dock').innerHTML(), 'Kartenfenster geschlossen').toBe('');
});

test('Kartenfenster: Spurverbindungen-Knopf schaltet die Spurbearbeitung', { project: CROSS() }, async ({ page, app, expect }) => {
  await pick(app, 0, 0, expect);
  await dockLaneBtn(page).click();
  await app.settled();
  expect((await selection(app)).laneEdit, 'Kartenfenster startet Spurbearbeitung').toBe(true);
  expect(await dockLaneBtn(page).innerText()).toBe('Spurverbindungen fertig');
  expect(await dockLaneBtn(page).getAttribute('class')).toContain('primary');
  expect(await laneBtn(page).innerText(), 'Inspektor zeigt Fertig').toBe('Fertig');
  expect((await laneOverlay(app)).links.length, 'Overlay da').toBeGreaterThan(0);
  await dockLaneBtn(page).click();
  await app.settled();
  expect((await selection(app)).laneEdit).toBe(false);
  expect(await laneBtn(page).innerText()).toBe('Bearbeiten');
  expect((await laneOverlay(app)).links.length).toBe(0);
  await healthy(app);
});

test('Kartenfenster: Spurverbindungen-Knopf folgt dem Inspektor', { project: CROSS() }, async ({ page, app, expect }) => {
  await pick(app, 0, 0, expect);
  await laneBtn(page).click();
  await app.settled();
  expect((await selection(app)).laneEdit, 'Inspektor startet Spurbearbeitung').toBe(true);
  expect(await dockLaneBtn(page).innerText(), 'Kartenfenster zeigt den Zustand').toBe('Spurverbindungen fertig');
  expect(await dockLaneBtn(page).getAttribute('class'), 'Kartenfenster hervorgehoben').toContain('primary');
});

test('Kartenfenster: Bauform-Segment wirkt wie im Inspektor', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  await page.locator('#dock .segmented button[data-value=roundabout]').click();
  await app.settled();
  let st = (await settingsOf(app))[key];
  expect([st.kind, st.rbRadius, st.rbLane], 'Kreisverkehr').toEqual(['roundabout', 15, 6.5]);
  expect((await head(page)).title, 'Inspektor: Kreisverkehr').toBe('Kreisverkehr');
  expect(await page.locator('#panel [data-action=kind] button.on').getAttribute('data-value')).toBe('roundabout');
  expect(await page.locator('#dock select').count(), 'Kreisverkehr: keine Regelung im Kartenfenster').toBe(0);
  expect(await dockLaneBtn(page).count(), 'Kreisverkehr: kein Spurverbindungs-Knopf').toBe(0);
  await healthy(app, 'Kreisverkehr: ');
  await page.locator('#dock .segmented button[data-value=mini]').click();
  await app.settled();
  st = (await settingsOf(app))[key];
  expect([st.kind, st.rbRadius, st.rbLane], 'Mini-Kreisel').toEqual(['mini', 9, 6]);
  await healthy(app, 'Mini-Kreisel: ');
  // vom Mini-Kreisel zurück zum Kreisverkehr: wie im Inspektor wieder 15 m / 6,5 m
  await page.locator('#dock .segmented button[data-value=roundabout]').click();
  await app.settled();
  st = (await settingsOf(app))[key];
  expect([st.kind, st.rbRadius, st.rbLane], 'Kartenfenster Mini → Kreisverkehr (Inspektor setzt 15 / 6,5)').toEqual(['roundabout', 15, 6.5]);
  await page.locator('#dock .segmented button[data-value=cross]').click();
  await app.settled();
  expect((await settingsOf(app))[key].kind).toBe('cross');
  expect(await dockLaneBtn(page).innerText()).toBe('Spurverbindungen bearbeiten');
  await healthy(app);
});

test('Kreuzung: Bauform im Inspektor, Mini-Kreisel zurück zum Kreisverkehr', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const kind = (v) => page.locator(`#panel [data-action=kind] button[data-value=${v}]`).click().then(() => app.settled());
  await kind('mini');
  let st = (await settingsOf(app))[key];
  expect([st.kind, st.rbRadius, st.rbLane], 'Mini-Kreisel').toEqual(['mini', 9, 6]);
  expect(await page.locator('#panel select[data-action=control]').count(), 'Kreisel: keine Regelung').toBe(0);
  expect(await laneBtn(page).count(), 'Kreisel: keine Spurverbindungen').toBe(0);
  await healthy(app, 'Mini: ');
  await kind('roundabout');
  st = (await settingsOf(app))[key];
  expect([st.kind, st.rbRadius, st.rbLane], 'Kreisverkehr').toEqual(['roundabout', 15, 6.5]);
  expect(await page.locator('#panel .field', { hasText: 'Fahrstreifen im Kreis' }).count()).toBe(1);
  await healthy(app, 'Kreisverkehr: ');
  await kind('cross');
  expect((await settingsOf(app))[key].kind).toBe('cross');
  expect(await page.locator('#panel .field', { hasText: 'Eckradius' }).count()).toBe(1);
  await healthy(app);
});

test('Kreuzung: Standard wiederherstellen entfernt alle Einstellungen', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  await choose(app, 'control', 'signals');
  await choose(app, 'crossing', 'zebra');
  await radiusKey(app, 'End');
  await flip(app, 'Abbiegeleitlinien');
  expect(Object.keys(await settingsOf(app))).toEqual([key]);
  await page.locator('#panel button', { hasText: 'Standard wiederherstellen' }).click();
  await app.settled();
  expect(await settingsOf(app), 'kein Eintrag mehr').toEqual({});
  expect((await app.view()).junctions, 'abgeleitete Sicht ohne Kreuzungseinstellung').toEqual({});
  expect(await selectValue(app, 'control')).toBe('stoplines');
  expect(await selectValue(app, 'crossing')).toBe('none');
  const p = await parts(app, key);
  expect(p.signs, 'keine Ampeln, keine Zebraschilder').toHaveLength(0);
  expect(Object.keys(p.zebraByArm)).toHaveLength(0);
  expect(Object.values(p.stoplinesByArm)).toEqual([1, 1, 1, 1]);
  await healthy(app);
});

// ---------------------------------------------------------------- Kreuzungsbereiche

/** Bereich der Richtungsfahrbahnen wählen und Einstellungen verteilt setzen */
async function setupDual(app, expect) {
  const north = await nodeAt(app, 0, 6), south = await nodeAt(app, 0, -6);
  const s = await pick(app, 0, 6, expect);
  expect(s.info.nodes.slice().sort(), 'Bereich aus beiden Knoten').toEqual([north, south].sort());
  await choose(app, 'control', 'priority');
  const rows = await armRows(app);
  // Rolle an einem Arm des einen, Querung an einem Arm des anderen Knotens
  const roleArm = armByLabel(rows, 'Querstraße aus Süden');
  const crossArm = armByLabel(rows, 'Querstraße aus Norden');
  expect(roleArm.node, 'Querstraße aus Süden hängt am Südknoten').toBe(south);
  expect(crossArm.node, 'Querstraße aus Norden hängt am Nordknoten').toBe(north);
  await choose(app, 'role', 'stop', roleArm.index);
  await choose(app, 'arm-crossing', 'zebra', crossArm.index);
  // Spurverbindung einer Zufahrt am Südknoten
  await jump(app, 0, 0, 19.6);
  await app.page.locator('#panel [data-action=lane-edit]').click();
  await app.settled();
  const { info } = await selection(app);
  const southArms = new Set(info.arms.filter((a) => a.node === south).map((a) => a.armId));
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike && southArms.has(l.armId) && !l.armId.startsWith('q'));
  const auto = info.links.filter((l) => l.from === inL.id);
  const drop = auto.find((l) => l.move === 'left') ?? auto[0];
  await clickLane(app, inL);
  await clickLane(app, info.lanes.find((l) => l.kind === 'out' && l.id === drop.to && !l.bike));
  await app.page.locator('#panel [data-action=lane-edit]').click();
  await app.settled();
  return { north, south, roleArm, crossArm, inL, kept: auto.filter((l) => l !== drop).map((l) => l.to).sort(), lead: info.key };
}

test('Kreuzungsbereich: Richtungsfahrbahnen bilden einen Bereich mit gemeinsamen Einstellungen', { project: DUAL() }, async ({ page, app, expect }) => {
  const north = await nodeAt(app, 0, 6), south = await nodeAt(app, 0, -6);
  const s = await pick(app, 0, 6, expect);
  expect(s.info.nodes.slice().sort()).toEqual([north, south].sort());
  expect(await head(page), 'Kopf').toEqual({ kicker: 'Kreuzungsbereich · 2 Knoten', title: 'Kreuzung', sub: 'Bundesstraße · Querstraße' });
  expect(s.info.arms.length, 'sechs äußere Arme').toBe(6);
  expect(s.info.inner.length, 'ein Verbindungsstück').toBe(1);
  expect(await page.locator('#panel .arm').count()).toBe(6);
  expect(await page.locator('[data-status=junctions]').innerText(), 'Statusleiste').toBe('1 Kreuzung');
  let p = await parts(app, s.info.key);
  expect(p.asphalt, 'eine Kreuzungsfläche').toHaveLength(1);
  expect(p.built.junctions.get(north).key, 'beide Knoten teilen den Bereich').toBe(p.built.junctions.get(south).key);
  // Regelung Ampel landet an beiden Knoten
  await choose(app, 'control', 'signals');
  let st = await settingsOf(app);
  expect([st[north]?.control, st[south]?.control], 'Ampel an beiden Knoten').toEqual(['signals', 'signals']);
  p = await parts(app, s.info.key);
  expect(p.signTypes, 'eine Ampel je Zufahrt (vier Zufahrten)').toEqual(['signal', 'signal', 'signal', 'signal']);
  expect(await page.locator('#panel .sim-signal').count(), 'ein Signalprogramm').toBe(1);
  await healthy(app, 'Ampel: ');
  // Rollen, Querung je Arm, Spurverbindungen verteilt
  const d = await setupDual(app, expect);
  st = await settingsOf(app);
  expect([st[north].control, st[south].control], 'Vorfahrt per Schild an beiden').toEqual(['priority', 'priority']);
  expect(st[south].roles, 'Rolle am Knoten des Arms').toEqual({ [d.roleArm.armId]: 'stop' });
  expect(st[north].roles, 'nicht am anderen Knoten').toBe(undefined);
  expect(st[north].armCrossing, 'Querung am Knoten des Arms').toEqual({ [d.crossArm.armId]: 'zebra' });
  expect(st[south].armCrossing).toBe(undefined);
  expect(Object.keys(st[south].connections ?? {}), 'Spurverbindung am Knoten der Zufahrt').toEqual([d.inL.id]);
  expect(st[north].connections, 'nicht am anderen Knoten').toBe(undefined);
  expect(st[south].connections[d.inL.id].slice().sort()).toEqual(d.kept);
  // Darstellung: Stopp am Südarm der Querstraße, Zebrastreifen nur am Nordarm
  p = await parts(app, d.lead);
  expect(p.signsByArm[d.roleArm.armId], 'Stoppschild').toBe('stop');
  expect(Object.keys(p.zebraByArm), 'Zebrastreifen nur Querstraße Nord').toEqual([d.crossArm.armId]);
  expect(await page.locator('[data-status=junctions]').innerText()).toBe('1 Kreuzung');
  await healthy(app);
});

test('Kreuzungsbereich: zerfällt beim Wegziehen, bildet sich mit seinen Einstellungen neu', { project: DUAL() }, async ({ page, app, expect }) => {
  const d = await setupDual(app, expect);
  const before = await settingsOf(app);
  // gewählten (führenden) Knoten 40 m von der anderen Fahrbahn wegziehen: Griff auf dem Knoten
  await jump(app, 0, 0, 17.8);
  const s0 = await pick(app, 0, 6, expect);
  const lead = s0.node;
  const y0 = lead === d.north ? 6 : -6, y1 = y0 + Math.sign(y0) * 40;
  await app.drag([0, y0], [0, y1]);
  const moved = (await app.nodes()).find((n) => n.id === lead);
  expect(Math.hypot(app.xy(moved.pos)[0], app.xy(moved.pos)[1] - y1), `Knoten verschoben (${app.xy(moved.pos).map((v) => round(v))})`).toBeLessThan(1);
  let p = await parts(app, d.north);
  expect(p.built.junctions.get(d.north).nodes, 'Nordknoten allein').toEqual([d.north]);
  expect(p.built.junctions.get(d.south).nodes, 'Südknoten allein').toEqual([d.south]);
  expect(await page.locator('[data-status=junctions]').innerText(), 'Statusleiste: zwei Kreuzungen').toBe('2 Kreuzungen');
  expect(await settingsOf(app), 'Einstellungen bleiben an den Knoten').toEqual(before);
  // jede Kreuzung zeigt ihren Teil
  const pS = junctionParts(p.built, p.roads, d.south);
  expect(pS.signsByArm[d.roleArm.armId], 'Südknoten: Stoppschild bleibt').toBe('stop');
  expect(Object.keys(p.zebraByArm), 'Nordknoten: Zebrastreifen bleibt').toEqual([d.crossArm.armId]);
  await healthy(app, 'zerfallen: ');
  // zurückziehen (Knoten bleibt gewählt)
  expect((await selection(app)).node, 'Knoten weiter gewählt').toBe(lead);
  await app.drag([0, y1], [0, y0]);
  p = await parts(app, d.north);
  expect(p.built.junctions.get(d.north).nodes.slice().sort(), 'wieder ein Bereich').toEqual([d.north, d.south].sort());
  expect(await page.locator('[data-status=junctions]').innerText()).toBe('1 Kreuzung');
  expect(await settingsOf(app), 'Einstellungen unverändert').toEqual(before);
  expect(p.signsByArm[d.roleArm.armId], 'Bereich: Stoppschild').toBe('stop');
  expect(Object.keys(p.zebraByArm), 'Bereich: Zebrastreifen').toEqual([d.crossArm.armId]);
  // Inspektor zeigt alles gemeinsam
  await app.key('Escape');
  await app.key('Escape');
  await pick(app, 0, 6, expect);
  expect((await head(page)).kicker).toBe('Kreuzungsbereich · 2 Knoten');
  const rows = await armRows(app);
  expect(await selectValue(app, 'role', armByLabel(rows, 'Querstraße aus Süden').index)).toBe('stop');
  expect(await selectValue(app, 'arm-crossing', armByLabel(rows, 'Querstraße aus Norden').index)).toBe('zebra');
  expect(await selectValue(app, 'control')).toBe('priority');
  await healthy(app);
});

test('Kreuzungsbereich: versetzte Einmündungen (10 m) bilden einen Bereich', { project: OFFSET() }, async ({ page, app, expect }) => {
  const a = await nodeAt(app, 0, 0), b = await nodeAt(app, 10, 0);
  const s = await pick(app, -4, 4, expect);
  expect(s.info.nodes.slice().sort(), 'beide T-Knoten').toEqual([a, b].sort());
  const hd = await head(page);
  expect([hd.kicker, hd.title, hd.sub.split(' · ').sort()]).toEqual(['Kreuzungsbereich · 2 Knoten', 'Kreuzung', ['Achse', 'Nordweg', 'Südweg']]);
  expect(s.info.arms.length, 'vier äußere Arme').toBe(4);
  expect(await page.locator('[data-status=junctions]').innerText()).toBe('1 Kreuzung');
  let p = await parts(app, s.info.key);
  expect(p.asphalt, 'eine Fläche').toHaveLength(1);
  expect(Object.values(p.stoplinesByArm), 'Haltlinien nur an den vier äußeren Zufahrten').toEqual([1, 1, 1, 1]);
  await choose(app, 'control', 'allstop');
  const st = await settingsOf(app);
  expect([st[a]?.control, st[b]?.control]).toEqual(['allstop', 'allstop']);
  p = await parts(app, s.info.key);
  expect(p.signTypes, 'Stopp an vier Zufahrten').toEqual(['stop', 'stop', 'stop', 'stop']);
  await healthy(app);
});

test('Kreuzungsbereich: Klick in die Mitte wählt den Bereich, nicht das Verbindungsstück', { project: DUAL() }, async ({ app, expect }) => {
  const found = [];
  for (const [name, proj, at, lead] of [['Richtungsfahrbahnen', null, [0, 0], [0, 6]], ['versetzte Einmündungen', OFFSET(), [5, 0], [0, 0]]]) {
    if (proj) await app.setProject(proj);
    const a = await nodeAt(app, ...lead);
    const top = (await hitsAt(app, ...at))[0];
    await app.key('Escape');
    await app.click(...at);
    await app.settled();
    const s = await selection(app);
    const ok = !!s.node && s.info.nodes.includes(a);
    found.push(`${name}: ${ok ? 'Bereich' : `Straße ${s.road}`} (oben: ${top ? `${top.layer} ${top.node ? 'Kreuzung' : `${top.road} ${top.type}`}` : '–'})`);
  }
  expect(found.map((x) => x.split(' (')[0]), `Klick in die Mitte — ${found.join(' · ')}`).toEqual(['Richtungsfahrbahnen: Bereich', 'versetzte Einmündungen: Bereich']);
});

test('Kreuzungsbereich: Verbindungsstück ohne Fahrbahnmarkierung', { project: DUAL() }, async ({ app, expect }) => {
  const found = {};
  for (const [name, proj] of [['Richtungsfahrbahnen', null], ['versetzte Einmündungen', OFFSET()]]) {
    if (proj) await app.setProject(proj);
    const { built } = await render(app);
    const infos = [...new Set(built.junctions.values())].filter((i) => i.nodes.length > 1);
    expect(infos.length, `${name}: ein Bereich`).toBe(1);
    const inner = new Set(infos[0].inner.map((s) => s.split('#')[0]));
    found[name] = built.markings.features.filter((f) => inner.has(f.properties.roadId) && f.properties.color === '#f4f4f0').length;
  }
  expect(found, 'weiße Linien auf Verbindungsstücken').toEqual({ Richtungsfahrbahnen: 0, 'versetzte Einmündungen': 0 });
});

// ---------------------------------------------------------------- Bestand und Formen

for (const f of ['mein-stadtteil.json', 'mein-stadtteil-2.json']) {
  test(`Fixture ${f}: jeder Knoten mit drei und mehr Armen lässt sich anklicken`, { project: fixture(f), timeout: 120000 }, async ({ page, app, expect }) => {
    const nodes = (await app.nodes()).filter((n) => n.arms >= 3);
    expect(nodes.length, 'Kreuzungsknoten im Bestand').toBeGreaterThan(0);
    const seen = [];
    for (const n of nodes) {
      const [x, y] = app.xy(n.pos);
      await app.key('Escape');
      await jump(app, x, y, 19.5);
      await app.click(x, y);
      await app.settled();
      const s = await selection(app);
      expect(s.node, `Knoten ${n.id} (${n.arms} Arme): Klick wählt eine Kreuzung (gewählt: ${s.road})`).toBeTruthy();
      expect(s.info.nodes.includes(n.id), `Knoten ${n.id}: gewählt ${s.node} gehört zum Bereich`).toBe(true);
      const hd = await head(page);
      expect(hd.kicker, `Knoten ${n.id}: Kopf`).toMatch(/^(Knotenpunkt|Kreuzungsbereich · \d+ Knoten)$/);
      expect(['Kreuzung', 'Kreisverkehr', 'Mini-Kreisel'].includes(hd.title), `Knoten ${n.id}: Titel ${hd.title}`).toBe(true);
      expect(await page.locator('#panel .arm').count(), `Knoten ${n.id}: eine Zeile je äußerem Arm`).toBe(s.info.arms.length);
      expect(app.errors, `Knoten ${n.id}: keine Fehler`).toEqual([]);
      seen.push([n.id, hd.kicker, s.info.arms.length]);
    }
    app.record('Knoten', seen);
    await healthy(app);
  });
}

/** Form laden, Kreuzung anklicken, Darstellung prüfen */
async function shape(app, expect, at, arms) {
  const key = await nodeAt(app, ...at);
  const s = await pick(app, ...at, expect);
  expect(s.info.nodes, 'ein Knoten').toEqual([key]);
  expect(s.info.arms.length, 'Arme').toBe(arms);
  expect(await app.page.locator('#panel .arm').count(), 'Zufahrten im Inspektor').toBe(arms);
  await healthy(app);
  return { key, s, p: await parts(app, key) };
}

test('Form: T-Einmündung', { project: scene([road('h', 'Hauptstraße', [[-60, 0], [0, 0], [60, 0]], WOHN), road('t', 'Seitenstraße', [[0, 0], [0, -60]], WOHN)]) }, async ({ app, expect }) => {
  const { p } = await shape(app, expect, [0, 0], 3);
  expect(p.asphalt).toHaveLength(1);
  expect(Object.values(p.stoplinesByArm), 'Haltlinie an jeder der drei Zufahrten').toEqual([1, 1, 1]);
  const labels = (await armRows(app)).map((r) => r.label).sort();
  expect(labels).toEqual(['Hauptstraße aus Osten', 'Hauptstraße aus Westen', 'Seitenstraße aus Süden']);
  await choose(app, 'control', 'priority');
  const q = await parts(app, p.info.key);
  expect(q.signTypes, 'T: Hauptstraße Vorfahrt, Seitenstraße wartet').toEqual(['main', 'main', 'yield']);
  await healthy(app);
});

test(
  'Form: fünf Arme',
  { project: scene([road('h', 'Hauptstraße', [[-60, 0], [0, 0], [60, 0]], WOHN), road('w', 'Wohnstraße', [[0, -60], [0, 0], [0, 60]], WOHN), road('d', 'Diagonale', [[0, 0], [45, 45]], WOHN)]) },
  async ({ app, expect }) => {
    const { p } = await shape(app, expect, [0, 0], 5);
    const labels = (await armRows(app)).map((r) => r.label);
    expect(labels.includes('Diagonale aus Nordosten'), `Nordosten (${labels.join(', ')})`).toBe(true);
    expect(Object.values(p.stoplinesByArm), 'Haltlinie an fünf Zufahrten').toEqual([1, 1, 1, 1, 1]);
    await choose(app, 'crossing', 'zebra');
    expect(Object.keys((await parts(app, p.info.key)).zebraByArm).length, 'Zebrastreifen an fünf Armen').toBe(5);
    await healthy(app);
  },
);

test(
  'Form: spitzer Winkel 20°',
  { project: scene([road('h', 'Hauptstraße', [[-60, 0], [0, 0], [60, 0]], WOHN), road('s', 'Schräge', [[0, 0], [60 * Math.cos(Math.PI / 9), 60 * Math.sin(Math.PI / 9)]], WOHN)]) },
  async ({ app, expect }) => {
    const { p } = await shape(app, expect, [0, 0], 3);
    expect(p.asphalt).toHaveLength(1);
    expect(p.area, `Fläche plausibel (${round(p.area)} m²)`).toBeGreaterThan(50);
    expect(p.area, `Fläche plausibel (${round(p.area)} m²)`).toBeLessThan(3000);
    await radiusKey(app, 'End');
    await healthy(app, 'Radius 20: ');
    await choose(app, 'crossing', 'zebra');
    await healthy(app, 'Zebrastreifen: ');
  },
);

test(
  'Form: mit Einbahnstraße',
  { project: scene([road('h', 'Hauptstraße', [[-60, 0], [0, 0], [60, 0]], WOHN), road('e', 'Einbahnstraße', [[0, 60], [0, 0], [0, -60]], EINBAHN)]) },
  async ({ app, expect }) => {
    const { s, p } = await shape(app, expect, [0, 0], 4);
    const rows = await armRows(app);
    const fromN = armByLabel(rows, 'Einbahnstraße aus Norden').armId, toS = armByLabel(rows, 'Einbahnstraße aus Süden').armId;
    const kinds = (arm) => [...new Set(s.info.lanes.filter((l) => l.armId === arm && !l.bike).map((l) => l.kind))];
    expect(kinds(fromN), 'aus Norden nur Zufahrt').toEqual(['in']);
    expect(kinds(toS), 'nach Süden nur Ausfahrt').toEqual(['out']);
    expect(s.info.links.some((l) => s.info.lanes.find((x) => x.id === l.to && x.kind === 'out')?.armId === fromN), 'keine Fahrt in die Einbahnstraße hinein').toBe(false);
    expect(p.stoplinesByArm[toS] ?? 0, 'keine Haltlinie an der Ausfahrt').toBe(0);
    expect(p.stoplinesByArm[fromN], 'Haltlinie an der Einfahrt').toBe(1);
  },
);

test(
  'Form: mit Radweg-Vorlage',
  { project: scene([road('h', 'Wohnstraße', [[-60, 0], [0, 0], [60, 0]], WOHN), road('r', 'Radweg', [[0, -60], [0, 0], [0, 60]], RADWEG)]) },
  async ({ app, expect }) => {
    const { s, p } = await shape(app, expect, [0, 0], 4);
    expect(s.info.lanes.filter((l) => l.bike).length, 'Rad-Spurenden').toBeGreaterThan(0);
    expect(s.info.links.filter((l) => l.bike).length, 'Rad-Verbindungen').toBeGreaterThan(0);
    expect(p.furt.length, 'Radfurt über die Wohnstraße').toBeGreaterThan(0);
    await flip(app, 'Radfurt');
    expect((await parts(app, p.info.key)).furt.length, 'Radfurt aus').toBe(0);
    await healthy(app, 'Radfurt aus: ');
  },
);

test('Form: nur Fußwege', { project: scene([road('f1', 'Fußweg Ost-West', [[-40, 0], [0, 0], [40, 0]], FUSS), road('f2', 'Fußweg Nord-Süd', [[0, -40], [0, 0], [0, 40]], FUSS)]) }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await app.click(0, 0);
  await app.settled();
  const s = await selection(app);
  expect(s.node, 'Fußwegkreuzung anklickbar').toBe(key);
  expect((await head(page)).sub).toBe('Fußweg Ost-West · Fußweg Nord-Süd');
  expect(s.info.lanes, 'keine Fahrstreifen').toHaveLength(0);
  const p = await parts(app, key);
  expect(p.surfaces.length, 'Fläche an der Kreuzung').toBeGreaterThan(0);
  expect(p.stoplines.length + p.signs.length, 'keine Haltlinien, keine Schilder').toBe(0);
  await choose(app, 'control', 'signals');
  expect((await parts(app, key)).signs, 'ohne Fahrbahn keine Ampel').toHaveLength(0);
  await healthy(app);
});

// ---------------------------------------------------------------- Ziehen, Rückgängig, Neuladen

test('Kreuzung: Arm-Knoten verschieben aktualisiert die Fläche, Einstellungen bleiben', { project: CROSS() }, async ({ app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  await choose(app, 'control', 'signals');
  await choose(app, 'crossing', 'zebra');
  const st0 = (await settingsOf(app))[key];
  const p0 = await parts(app, key);
  // fernes Ende des Ostarms nach Nordosten ziehen
  await app.key('Escape');
  await app.key('Escape');
  await app.click(45, 1.6);
  await app.settled();
  const sel = await selection(app);
  expect(sel.road, 'Ostarm gewählt').toBeTruthy();
  await app.drag([60, 0], [50, 35]);
  const east = (await app.corridors()).find((c) => c.id === sel.road);
  expect(Math.hypot(east.points.at(-1)[0] - 50, east.points.at(-1)[1] - 35), 'Ende verschoben').toBeLessThan(1);
  const p1 = await parts(app, key);
  expect(JSON.stringify(p1.asphalt[0].geometry) !== JSON.stringify(p0.asphalt[0].geometry), 'Fläche neu berechnet').toBe(true);
  const arm = p1.info.arms.find((a) => a.roadId === sel.road);
  expect(round(arm.ang, 2), 'Armrichtung folgt dem Ende').toBe(round(Math.atan2(35, 50), 2));
  expect((await settingsOf(app))[key], 'Einstellungen unverändert').toEqual(st0);
  expect(p1.signTypes, 'Ampeln weiter an vier Zufahrten').toEqual(p0.signTypes);
  expect(Object.keys(p1.zebraByArm).length, 'Zebrastreifen an vier Armen').toBe(4);
  await healthy(app, 'Armende: ');
  // Kreuzungsknoten selbst verschieben
  await app.ev((id) => window.__streetlab.editor.selectNode(id), key);
  await app.settled();
  await app.drag([0, 0], [4, -3]);
  const n = (await app.nodes()).find((x) => x.id === key);
  expect(Math.hypot(app.xy(n.pos)[0] - 4, app.xy(n.pos)[1] + 3), 'Kreuzungsknoten verschoben').toBeLessThan(0.6);
  const p2 = await parts(app, key);
  const c2 = meters(ll(0, 0), centroid(p2.asphalt[0]));
  const c1 = meters(ll(0, 0), centroid(p1.asphalt[0]));
  expect(Math.hypot(c2[0] - c1[0] - 4, c2[1] - c1[1] + 3), 'Fläche wandert mit').toBeLessThan(2);
  expect((await settingsOf(app))[key], 'Einstellungen bleiben am Knoten').toEqual(st0);
  await healthy(app, 'Knoten: ');
});

test('Kreuzung: jede Einstellung ist ein Rückgängig-Schritt', { project: CROSS() }, async ({ app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const rowsBefore = await armRows(app);
  const ws = armByLabel(rowsBefore, 'Wohnstraße aus Süden');
  const steps = [
    ['Eckradius', () => radiusKey(app, 'End')],
    ['Regelung', () => choose(app, 'control', 'priority')],
    ['Rolle', () => choose(app, 'role', 'stop', ws.index)],
    ['Querung alle', () => choose(app, 'crossing', 'zebra')],
    ['Querung Arm', () => choose(app, 'arm-crossing', 'furt', ws.index)],
    ['Radfurt', () => flip(app, 'Radfurt')],
    ['Leitlinien', () => flip(app, 'Abbiegeleitlinien')],
    ['Bauform', () => app.page.locator('#panel [data-action=kind] button[data-value=mini]').click().then(() => app.settled())],
    ['Bauform zurück', () => app.page.locator('#panel [data-action=kind] button[data-value=cross]').click().then(() => app.settled())],
  ];
  const states = [await settingsOf(app)];
  for (const [name, fn] of steps) {
    const d = await undoDepth(app);
    await fn();
    expect(await undoDepth(app), `${name}: genau ein Schritt`).toBe(d + 1);
    const st = await settingsOf(app);
    expect(JSON.stringify(st) !== JSON.stringify(states.at(-1)), `${name}: Einstellung geändert`).toBe(true);
    states.push(st);
  }
  const last = states.at(-1)[key];
  expect([last.radius, last.control, last.roles[ws.armId], last.crossing, last.armCrossing[ws.armId], last.bikeCrossing, last.guides, last.kind]).toEqual([20, 'priority', 'stop', 'zebra', 'furt', false, true, 'cross']);
  for (let i = steps.length - 1; i >= 0; i--) {
    await blur(app);
    await app.undo();
    expect(await settingsOf(app), `Rückgängig ${steps[i][0]}`).toEqual(states[i]);
  }
  expect(await settingsOf(app), 'alles zurück: Standard').toEqual({});
  for (let i = 0; i < steps.length; i++) await app.redo();
  expect(await settingsOf(app), 'Wiederholen: Endstand').toEqual(states.at(-1));
  await healthy(app);
});

test('Kreuzung: Neuladen behält alle Einstellungen', { project: CROSS() }, async ({ page, app, expect }) => {
  const key = await nodeAt(app, 0, 0);
  await pick(app, 0, 0, expect);
  const rows = await armRows(app);
  const ws = armByLabel(rows, 'Wohnstraße aus Süden'), ho = armByLabel(rows, 'Hauptstraße aus Osten');
  await radiusKey(app, 'Home');
  await choose(app, 'control', 'priority');
  await choose(app, 'role', 'stop', ws.index);
  await choose(app, 'crossing', 'furt');
  await choose(app, 'arm-crossing', 'zebra', ho.index);
  await flip(app, 'Abbiegeleitlinien');
  await jump(app, 0, 0, 19.6);
  await laneBtn(page).click();
  await app.settled();
  const { info } = await selection(app);
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike && l.armId === ws.armId);
  const drop = info.links.find((l) => l.from === inL.id && l.move === 'right');
  await clickLane(app, inL);
  await clickLane(app, info.lanes.find((l) => l.kind === 'out' && l.id === drop.to && !l.bike));
  const before = await app.project();
  const st = (await settingsOf(app))[key];
  expect(st.connections?.[inL.id]?.includes(drop.to), 'Verbindung abgewählt').toBe(false);
  const p0 = await parts(app, key);
  await app.reload();
  expect(await app.project(), 'Projekt nach Neuladen gleich').toEqual(before);
  expect((await settingsOf(app))[key], 'Einstellungen nach Neuladen').toEqual(st);
  await pick(app, 0, 0, expect);
  expect(await page.locator('#panel .field', { hasText: 'Eckradius' }).locator('input[type=range]').inputValue()).toBe('1');
  expect(await selectValue(app, 'control')).toBe('priority');
  expect(await selectValue(app, 'role', ws.index)).toBe('stop');
  expect(await selectValue(app, 'crossing')).toBe('furt');
  expect(await selectValue(app, 'arm-crossing', ho.index)).toBe('zebra');
  expect(await isOn(app, 'Abbiegeleitlinien')).toBe(true);
  expect(await resetBtn(page).isDisabled(), 'festgelegte Verbindung bleibt').toBe(false);
  const p1 = await parts(app, key);
  expect(p1.signTypes, 'Schilder wie vorher').toEqual(p0.signTypes);
  expect(p1.info.links.length, 'Verbindungen wie vorher').toBe(p0.info.links.length);
  await healthy(app);
});
