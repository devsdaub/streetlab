// Brücken, Tunnel und Überdachungen: Zeichnen, Fang, Inspektor, Auflösen, Abschnitt ziehen,
// Teilen/Umdrehen/Zusammenfügen, Darstellung je Ebene, Auswahl, Simulation, SUMO, Import, Speichern.
import { readFileSync } from 'node:fs';
import { hashSeed, test, ll, xy } from './lib.mjs';
import { scenes } from '../scenes.mjs';

// ---------------------------------------------------------------- Hilfen

// Edge öffnet für Downloads kurz eigene Ziele; deren Schließen ist kein Testfehler
process.on('unhandledRejection', (e) => {
  if (e?.name === 'TargetClosedError') return;
  throw e;
});

const TOAST_LIFT = 'Kreuzung aufgelöst: die Straßen kreuzen jetzt ohne Knoten';
const scene = (name, extra = {}) => ({ ...structuredClone(scenes[name]), basemap: 'none', ...extra });

/** Netz als JSON */
const getNet = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
const armsAt = (net, id) => Object.values(net.corridors).reduce((k, c) => k + (c.a === id) + (c.b === id), 0);
/** Knoten mit mindestens `min` Armen */
const junctionNodes = (net, min = 3) => Object.keys(net.nodes).filter((id) => armsAt(net, id) >= min);
/** Punkte eines Straßenzugs in Metern */
const ptsOf = (net, c) => [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos].map(xy);
const segDist = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
};
/** Straßenzug, dessen Mittellinie dem Punkt am nächsten liegt */
const corridorAt = (net, x, y) => {
  let best = null;
  for (const c of Object.values(net.corridors)) {
    const P = ptsOf(net, c);
    const d = Math.min(...P.slice(1).map((q, i) => segDist([x, y], P[i], q)));
    if (!best || d < best.d) best = { c, d };
  }
  return best && best.d < 3 ? best.c : null;
};
/** Bauwerke gerundet, feste Schlüsselreihenfolge */
const spans = (c) => (c?.structures ?? []).map((s) => ({ kind: s.kind, layer: s.layer, from: +s.from.toFixed(3), to: +s.to.toFixed(3) }));
const pos = (net, id) => xy(net.nodes[id].pos);
const near = (p, x, y, tol) => Math.hypot(p[0] - x, p[1] - y) <= tol;
/** Objekt mit sortierten Schlüsseln (Vergleich unabhängig von der Einfügereihenfolge) */
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/** Netz, Darstellungsregeln, keine Fehler bisher */
async function healthy(app, expect, note = '') {
  expect((await app.checkNet()).slice(0, 5), `${note}Netz-Invarianten`).toEqual([]);
  const r = await app.checkRender();
  expect((r.errs ?? r).slice(0, 5), `${note}Darstellungsregeln`).toEqual([]);
  expect(app.errors.slice(0, 5), `${note}Fehler im Browser`).toEqual([]);
}

/** Toasts ab jetzt mitschreiben (sie verschwinden nach 3,5 s) */
const watchToasts = (app) =>
  app.ev(() => {
    window.__toasts = [];
    const seen = new WeakSet();
    const grab = () => {
      for (const el of document.querySelectorAll('#toasts .toast')) {
        if (seen.has(el)) continue;
        seen.add(el);
        window.__toasts.push({ kind: el.dataset.toast, text: el.querySelector('.toast-text')?.textContent ?? '' });
      }
    };
    grab();
    new MutationObserver(grab).observe(document.body, { subtree: true, childList: true });
  });
const toasts = (app) => app.ev(() => window.__toasts.slice());

/** Ebene neuer Straßen im Hinweis wählen (danach Esc: Fokus weg, Werkzeug aus) */
async function setDrawLevel(app, level) {
  await app.tool('draw');
  await app.page.selectOption('select[data-action=draw-level]', level);
  await app.page.keyboard.press('Escape');
  await app.settled();
}

/** Abschnitt-Ziel wählen (Werkzeug bleibt aktiv) */
async function setBrushTarget(app, target) {
  await app.tool('section');
  await app.page.selectOption('select[data-action=brush-target]', target);
}

/** Abschnitt ziehen entlang der Punkte (Meter); gibt die Beschriftung kurz vor dem Loslassen zurück */
async function brush(app, path) {
  const pts = [];
  for (const [x, y] of path) pts.push(await app.px(x, y));
  await app.page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
  await app.page.mouse.down();
  for (const q of pts.slice(1)) await app.page.mouse.move(q.x, q.y, { steps: 8 });
  const label = await app.ev(() => [...document.querySelectorAll('.snap-label')].find((l) => l.style.display === 'block')?.textContent ?? '');
  await app.page.mouse.up();
  await app.settled();
  return label;
}

/** im Auswahlmodus an (x, y) klicken; gibt die gewählte Straße zurück */
async function pick(app, x, y) {
  if ((await app.mode()) !== 'select') await app.key('Escape');
  await app.click(x, y);
  await app.settled();
  return app.ev(() => window.__streetlab.editor.selectedId);
}

/** Knopf im Inspektor drücken */
async function press(app, selector) {
  await app.page.click(selector);
  await app.settled();
}

/** aktiver Wert eines Segment-Umschalters (null = keiner aktiv, undefined = nicht da) */
const segValue = (app, action) =>
  app.ev((a) => {
    const el = document.querySelector(`[data-action="${a}"]`);
    if (!el) return undefined;
    return el.querySelector('button.on')?.dataset.value ?? null;
  }, action);
const segValues = (app, action) => app.ev((a) => [...document.querySelectorAll(`[data-action="${a}"] button`)].map((b) => b.dataset.value), action);

/** gerenderte Features je Art in den Kartenebenen */
const rendered = (app, layers) =>
  app.ev((ls) => {
    const m = window.__streetlab.map;
    const k = {};
    for (const f of m.queryRenderedFeatures({ layers: ls.filter((l) => m.getLayer(l)) })) {
      const key = f.properties.kind ?? f.properties.type ?? 'ohne';
      k[key] = (k[key] ?? 0) + 1;
    }
    return k;
  }, layers);
/** Ebenen des Geländes (Pakete), ohne Tunnel und Brücken */
const groundSurfaceLayers = (app) => app.ev(() => window.__streetlab.map.getStyle().layers.map((l) => l.id).filter((id) => /^surfaces-/.test(id) && !/^surfaces-(t|b1|b2)$/.test(id)));
/** Features einer Quelle (alle Kacheln): Ebene und Straße */
const sourceFeatures = (app, source) =>
  app.ev((s) => window.__streetlab.map.querySourceFeatures(s).map((f) => ({ lv: f.properties.lv ?? 0, kind: f.properties.kind ?? f.properties.type ?? null, roadId: f.properties.roadId ?? null })), source);
/** gerenderte Features an einem Punkt (Meter) */
const featuresAt = async (app, x, y, layers) => {
  const p = await app.px(x, y);
  return app.ev(
    ([p, ls]) => {
      const m = window.__streetlab.map;
      const r = document.getElementById('map').getBoundingClientRect();
      return m.queryRenderedFeatures([p.x - r.left, p.y - r.top], { layers: ls.filter((l) => m.getLayer(l)) }).map((f) => ({ layer: f.layer.id, kind: f.properties.kind ?? f.properties.type ?? null, roadId: f.properties.roadId ?? null, pass: !!f.properties.pass }));
    },
    [p, layers],
  );
};
const visibility = (app, id) => app.ev((id) => window.__streetlab.map.getLayoutProperty(id, 'visibility') ?? 'visible', id);

/** Karte auf Meter-Punkt und Zoom setzen (ohne die Karte als Rückgabewert) */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}
/** Reihenfolge aller Kartenebenen samt eigenen (Fahrzeuge) */
const layerOrder = (app) => app.ev(() => window.__streetlab.map.getLayersOrder());

/** Befehl in der Palette ausführen */
async function palette(app, text) {
  await app.page.keyboard.press('Control+k');
  await app.page.keyboard.type(text);
  await app.page.keyboard.press('Enter');
  await app.settled();
}

/** n Downloads abwarten, die `trigger` auslöst; Inhalt je Dateiname */
async function downloads(app, n, trigger) {
  const files = {};
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`nur ${Object.keys(files).length} von ${n} Downloads`)), 20000);
    const on = async (d) => {
      try {
        files[d.suggestedFilename()] = readFileSync(await d.path(), 'utf8');
      } catch (e) {
        files[d.suggestedFilename()] = `FEHLER ${e.message}`;
      }
      if (Object.keys(files).length >= n) {
        clearTimeout(timer);
        app.page.off('download', on);
        resolve();
      }
    };
    app.page.on('download', on);
  });
  await trigger();
  await done;
  return files;
}

const svgExport = async (app) => Object.values(await downloads(app, 1, () => palette(app, 'Netz als SVG')))[0];

/** Simulation starten (Leertaste) und auf gezeichnete Bilder warten */
async function startSim(app, expect) {
  await app.key('Escape');
  await app.page.keyboard.press(' ');
  await expect.poll(() => app.ev(() => window.__streetlab.sim.frames > 3), { timeout: 20000, message: 'Simulation zeichnet' });
  await app.ev(() => (window.__streetlab.sim.speed = 10));
}
const stopSim = (app) => app.ev(() => window.__streetlab.sim.stop());

/**
 * Spurnetz der laufenden Simulation: Kanten mit Ebene je Straßenname, Knoten mit Lage (m) und
 * Verbindungen an Kreuzungsknoten zwischen verschiedenen Ebenen.
 */
const simNet = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const nw = S.sim.net;
    const name = new Map(S.store.project.roads.map((r) => [r.id, r.name]));
    const nodes = new Map([...nw.nodes.values()].map((n) => [n.id, n]));
    const edges = new Map(nw.edges.map((e) => [e.id, e]));
    return {
      edges: nw.edges.map((e) => ({ id: e.id, road: name.get(e.roadId) ?? e.roadId, level: e.level, from: e.from, to: e.to })),
      nodes: [...nw.nodes.values()].map((n) => ({ id: n.id, kind: n.kind, level: n.level, ll: nw.toLngLat(n.pos) })),
      crossLevel: nw.conns.filter((c) => {
        const a = edges.get(c.from), b = edges.get(c.to);
        return a && b && a.level !== b.level && nodes.get(a.to)?.kind === 'junction';
      }).length,
    };
  });

// ---------------------------------------------------------------- Zeichnen

test('Brücke zeichnen über bestehende Straße: ohne Knoten, Ebene 1, Platte mit Schatten und Brüstung in Quelle b1', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  expect(await app.counts(), 'Straße unten').toEqual({ corridors: 1, nodes: 2, roads: 1 });
  await setDrawLevel(app, 'bridge');
  expect(await app.ev(() => window.__streetlab.editor.drawStructure), 'Ebene für neue Straßen').toEqual({ kind: 'bridge', layer: 1 });
  await app.draw([[0, -50], [0, 50]]);
  const net = await getNet(app);
  expect(await app.counts(), 'Knoten +2, kein Teilen').toEqual({ corridors: 2, nodes: 4, roads: 2 });
  expect(junctionNodes(net), 'keine Kreuzung').toEqual([]);
  const bridge = corridorAt(net, 0, 30), below = corridorAt(net, 30, 0);
  expect(spans(bridge), 'Bauwerk der neuen Straße').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
  expect(spans(below), 'Straße unten bleibt ebenerdig').toEqual([]);

  // Darstellung: Brücke in eigener Ebene b1, Straße darunter im Gelände
  const b1 = await rendered(app, ['surfaces-b1']);
  expect((b1.deck ?? 0) > 0 && (b1.drive ?? 0) > 0 && (b1.abutment ?? 0) > 0, `Platte, Fahrbahn, Widerlager in surfaces-b1 ${JSON.stringify(b1)}`).toBeTruthy();
  expect((await rendered(app, ['bshadow-b1'])).shadow ?? 0, 'Schlagschatten in bshadow-b1').toBeGreaterThan(0);
  expect((await rendered(app, ['decor-b1'])).railing ?? 0, 'Brüstung in decor-b1').toBeGreaterThan(0);
  const src = await sourceFeatures(app, 'surfaces-b1');
  expect(src.length > 0 && src.every((f) => f.lv === 1), 'Quelle b1 enthält nur Ebene 1').toBeTruthy();
  expect(src.filter((f) => f.roadId).every((f) => f.roadId === bridge.id), 'Quelle b1 enthält nur die Brücke').toBeTruthy();
  const ground = await groundSurfaceLayers(app);
  const groundFeats = await app.ev((ls) => window.__streetlab.map.queryRenderedFeatures({ layers: ls }).map((f) => f.properties.roadId ?? null), ground);
  expect(groundFeats.includes(below.id), 'Straße unten im Gelände gezeichnet').toBeTruthy();
  expect(groundFeats.includes(bridge.id), 'Brücke nicht im Gelände').toBeFalsy();
  const order = await app.ev(() => window.__streetlab.map.getStyle().layers.map((l) => l.id));
  const at = (id) => order.indexOf(id);
  expect(at('surfaces-t') < at('shadow-0') && at('shadow-0') < at('bshadow-b1') && at('bshadow-b1') < at('surfaces-b1') && at('surfaces-b1') < at('decor-b1') && at('decor-b1') < at('bshadow-b2'), 'Reihenfolge Tunnel < Gelände < Schatten b1 < Brücke b1 < Ebene 2').toBeTruthy();
  app.record('bridge', spans(bridge));
  await app.screenshot('bruecke');
  await healthy(app, expect);
});

test('Tunnel zeichnen unter bestehender Straße: ohne Knoten, Ebene −1, gedämpft in Quelle t, Portale', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await setDrawLevel(app, 'tunnel');
  expect(await app.ev(() => window.__streetlab.editor.drawStructure), 'Ebene für neue Straßen').toEqual({ kind: 'tunnel', layer: -1 });
  await app.draw([[0, -50], [0, 50]]);
  const net = await getNet(app);
  expect(await app.counts(), 'Knoten +2, kein Teilen').toEqual({ corridors: 2, nodes: 4, roads: 2 });
  expect(junctionNodes(net), 'keine Kreuzung').toEqual([]);
  const tunnel = corridorAt(net, 0, 30);
  expect(spans(tunnel), 'Bauwerk der neuen Straße').toEqual([{ kind: 'tunnel', layer: -1, from: 0, to: 1 }]);

  const t = await rendered(app, ['surfaces-t']);
  expect(t.drive ?? 0, `Fahrbahn in surfaces-t ${JSON.stringify(t)}`).toBeGreaterThan(0);
  const src = await sourceFeatures(app, 'surfaces-t');
  expect(src.length > 0 && src.every((f) => f.lv === -1), 'Quelle t enthält nur Ebene −1').toBeTruthy();
  expect(await app.ev(() => window.__streetlab.map.getPaintProperty('surfaces-t', 'fill-opacity')), 'Tunnel gedämpft').toBeCloseTo(0.45, 1e-3);
  expect(await app.ev(() => window.__streetlab.map.getPaintProperty('markings-t', 'fill-opacity')), 'Tunnel-Markierungen gedämpft').toBeCloseTo(0.45, 1e-3);
  // Portale liegen ebenerdig (im Gelände), dazu die dunkle Öffnung
  const ground = await groundSurfaceLayers(app);
  const g = await rendered(app, ground);
  expect(g.portal ?? 0, `Portale im Gelände ${JSON.stringify(g)}`).toBeGreaterThanOrEqual(2);
  expect(g.mouth ?? 0, 'Tunnelöffnung').toBeGreaterThanOrEqual(2);
  for (const y of [-50, 50]) {
    const f = await featuresAt(app, 0, y + (y < 0 ? 0.6 : -0.6), ground);
    expect(f.some((x) => x.kind === 'portal'), `Portal am Ende y = ${y}`).toBeTruthy();
  }
  app.record('tunnel', spans(tunnel));
  await app.screenshot('tunnel');
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Fang

test('Fang: rastet nicht im Inneren einer Brücke ein, nur an ihren Enden; Richtungsfang übergeht Brücken', async ({ app, expect }) => {
  await setDrawLevel(app, 'bridge');
  await app.draw([[0, -50], [0, 50]]);
  await setDrawLevel(app, 'ground');
  let net = await getNet(app);
  const bridge = Object.values(net.corridors)[0];
  expect(spans(bridge), 'Brücke').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);

  // Start auf der Brückenmitte: kein T-Knoten, Brücke bleibt ganz
  await app.draw([[0, 10], [40, 10]]);
  net = await getNet(app);
  expect(Object.keys(net.corridors).length, 'zwei Straßenzüge (Brücke nicht geteilt)').toBe(2);
  expect(junctionNodes(net), 'kein T-Knoten').toEqual([]);
  const fresh = Object.values(net.corridors).find((c) => c.id !== bridge.id);
  const start = pos(net, fresh.a);
  expect(armsAt(net, fresh.a), 'Anfang frei').toBe(1);
  expect(near(start, 0, 10, 0.6), `Anfang bleibt, wo geklickt ${JSON.stringify(start)}`).toBeTruthy();
  expect(net.nodes[bridge.a] && net.nodes[bridge.b] && armsAt(net, bridge.a) === 1 && armsAt(net, bridge.b) === 1, 'Brückenenden unverändert').toBeTruthy();

  // Ende am Brückenende: rastet ein (gemeinsamer Knoten)
  await app.draw([[40, 50], [0.8, 50.6]]);
  net = await getNet(app);
  const toEnd = Object.values(net.corridors).find((c) => c.id !== bridge.id && c.id !== fresh.id);
  const endNode = [bridge.a, bridge.b].find((id) => near(pos(net, id), 0, 50, 0.5));
  expect(!!endNode && (toEnd.a === endNode || toEnd.b === endNode), 'Straße hängt am Brückenende').toBeTruthy();
  expect(armsAt(net, endNode), 'Brückenende mit zwei Armen').toBe(2);

  // Richtungsfang rechtwinklig zur Brücke: kein „Anschluss“ auf der Brücke, Länge auf ganze Meter
  await app.tool('draw');
  await app.click(-40, -25);
  await app.move(1.4, -25);
  const guide = await app.ev(() => window.__streetlab.editor.guide?.label ?? null);
  expect(guide, 'Richtungsfang aktiv').toBeTruthy();
  expect(guide, 'kein Anschluss an die Brücke').not.toMatch(/Anschluss/);
  await app.click(1.4, -25);
  await app.page.keyboard.press('Enter');
  await app.settled();
  net = await getNet(app);
  const ray = corridorAt(net, -20, -25);
  const rayStart = pos(net, ray.a), rayEnd = pos(net, ray.b);
  const rayLen = Math.hypot(rayEnd[0] - rayStart[0], rayEnd[1] - rayStart[1]);
  const rayNote = `${guide}: ${JSON.stringify(ptsOf(net, ray).map((p) => p.map((v) => +v.toFixed(2))))}`;
  expect(Math.abs(rayLen - Math.round(rayLen)), `Länge auf ganze Meter gerundet (${rayNote})`).toBeLessThan(0.02);
  expect(Math.abs(rayEnd[1] - rayStart[1]), `rechtwinklig zur Brücke (${rayNote})`).toBeLessThan(0.02);
  expect(rayEnd[0], `Ende nicht auf der Brückenmitte eingerastet (${rayNote})`).toBeGreaterThan(0.5);
  expect(junctionNodes(net), 'weiterhin kein Knoten an der Brücke').toEqual([]);
  expect(Object.values(net.corridors).filter((c) => c.structures).length, 'Brücke weiter ein Straßenzug').toBe(1);

  // Gegenprobe ebenerdig: gleicher Zug an eine Straße auf dem Gelände rastet mit Anschluss ein
  await app.draw([[-50, -55], [-50, -28]]);
  const target = corridorAt(await getNet(app), -50, -45);
  const tx = ptsOf(await getNet(app), target)[0][0];
  await app.tool('draw');
  await app.click(-10, -40);
  await app.move(-51.4, -40);
  const guide2 = await app.ev(() => window.__streetlab.editor.guide?.label ?? null);
  expect(guide2, 'Gegenprobe: Anschluss an Straße auf dem Gelände').toMatch(/Anschluss/);
  await app.click(-51.4, -40);
  await app.page.keyboard.press('Enter');
  await app.settled();
  net = await getNet(app);
  const tee = junctionNodes(net);
  expect(tee.length === 1 && Math.abs(pos(net, tee[0])[0] - tx) < 0.02 && Math.abs(pos(net, tee[0])[1] + 40) < 0.5, `Gegenprobe: T-Knoten genau auf der Straße ${JSON.stringify(tee.map((id) => pos(net, id)))}`).toBeTruthy();
  app.record('ray', Math.round(rayLen));
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Inspektor

test('Inspektor Bauwerk: Gelände/Brücke/Tunnel/Dach für den gewählten Abschnitt, Ebenen 1…3 und −1…−3, Dach ohne Ebene', async ({ app, page, expect }) => {
  await app.draw([[-50, 0], [50, 0]]);
  const id = await pick(app, -25, 0);
  expect(id, 'Straße gewählt').toBeTruthy();
  // zweiter Abschnitt ab x = 5
  await page.keyboard.press('s');
  await expect.poll(async () => (await app.mode()) === 'split', { message: 'Teilen' });
  await app.click(5, 0);
  await app.settled();
  expect(await segValue(app, 'sections'), 'zweiter Abschnitt gewählt').toBe('1');
  let c = (await getNet(app)).corridors[id];
  const cut = c.cross[1].at;
  expect(Math.abs(cut - 0.55), `Abschnittsgrenze bei 55 % (${cut})`).toBeLessThan(0.01);
  expect(await segValue(app, 'structure'), 'ebenerdig').toBe('ground');
  expect(await segValue(app, 'structure-layer'), 'ohne Ebene').toBe(undefined);

  const expectSpan = async (kind, layer, note) => {
    c = (await getNet(app)).corridors[id];
    expect(spans(c), note).toEqual(kind ? [{ kind, layer, from: +cut.toFixed(3), to: 1 }] : []);
    expect(await segValue(app, 'structure'), `${note}: Umschalter`).toBe(kind ?? 'ground');
  };

  await press(app, '[data-action=structure] button[data-value=bridge]');
  await expectSpan('bridge', 1, 'Brücke');
  expect(await segValues(app, 'structure-layer'), 'Ebenen der Brücke').toEqual(['1', '2', '3']);
  expect(await segValue(app, 'structure-layer'), 'Ebene 1').toBe('1');
  expect(await page.textContent('[data-info=structures]'), 'Zusammenfassung').toMatch(/^Brücke 5\d–100 m · Ebene 1$/);
  for (const l of [2, 3]) {
    await press(app, `[data-action=structure-layer] button[data-value="${l}"]`);
    await expectSpan('bridge', l, `Ebene ${l}`);
    expect(await segValue(app, 'structure-layer'), `Ebene ${l} aktiv`).toBe(String(l));
  }
  expect((await rendered(app, ['surfaces-b2'])).deck ?? 0, 'Ebene 3 liegt in Quelle b2').toBeGreaterThan(0);
  expect((await rendered(app, ['surfaces-b1'])).deck ?? 0, 'nichts mehr in b1').toBe(0);

  await press(app, '[data-action=structure] button[data-value=tunnel]');
  await expectSpan('tunnel', -1, 'Tunnel');
  expect(await segValues(app, 'structure-layer'), 'Ebenen des Tunnels').toEqual(['-1', '-2', '-3']);
  for (const l of [-2, -3]) {
    await press(app, `[data-action=structure-layer] button[data-value="${l}"]`);
    await expectSpan('tunnel', l, `Ebene ${l}`);
  }
  expect((await rendered(app, ['surfaces-t'])).drive ?? 0, 'Tunnel in Quelle t').toBeGreaterThan(0);

  await press(app, '[data-action=structure] button[data-value=covered]');
  await expectSpan('covered', 0, 'Dach');
  expect(await segValue(app, 'structure-layer'), 'Dach ohne Ebene').toBe(undefined);
  expect(await page.textContent('[data-info=structures]'), 'Zusammenfassung Dach').toMatch(/^Überdachung 5\d–100 m$/);
  expect((await rendered(app, await groundSurfaceLayers(app).then((g) => g.map((x) => x.replace('surfaces', 'decor'))))).roof ?? 0, 'Dach gezeichnet').toBeGreaterThan(0);

  // erster Abschnitt blieb die ganze Zeit ebenerdig
  await press(app, '[data-action=sections] button[data-value="0"]');
  expect(await segValue(app, 'structure'), 'erster Abschnitt ebenerdig').toBe('ground');
  await press(app, '[data-action=sections] button[data-value="1"]');
  await press(app, '[data-action=structure] button[data-value=ground]');
  await expectSpan(null, 0, 'Gelände');
  expect(await page.locator('[data-info=structures]').count(), 'keine Zusammenfassung').toBe(0);
  app.record('cut', +cut.toFixed(3));
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Auflösen

/** zwei Straßen mit Kreuzung (0, 0): Ost-West und Nord-Süd */
async function crossing(app, expect) {
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[0, -50], [0, 50]]);
  const net = await getNet(app);
  const j = junctionNodes(net, 4);
  expect(j.length, 'Kreuzung mit vier Armen').toBe(1);
  return { net, node: j[0] };
}

test('Kreuzung auflösen: ein Arm wird Brücke → Toast, Knoten weg, je ein Straßenzug, Brücke reicht halbe Breite + 4 m über die Straße', async ({ app, expect }) => {
  const { net: before, node } = await crossing(app, expect);
  const ow = corridorAt(before, 30, 0);
  const halfOW = ow.cross[0].profile.reduce((w, s) => w + s.width, 0) / 2;
  await watchToasts(app);
  const south = await pick(app, 0, -30);
  expect(south, 'südlicher Arm gewählt').toBe(corridorAt(before, 0, -30).id);
  await press(app, '[data-action=structure] button[data-value=bridge]');
  const net = await getNet(app);
  expect((await toasts(app)).map((t) => `${t.kind}: ${t.text}`), 'Hinweis').toContain(`success: ${TOAST_LIFT}`);
  expect(!!net.nodes[node], 'Kreuzungsknoten entfällt').toBeFalsy();
  expect(junctionNodes(net), 'keine Kreuzung mehr').toEqual([]);
  expect(await app.counts(), 'zwei Straßen, vier Enden').toEqual({ corridors: 2, nodes: 4, roads: 2 });
  const ns = corridorAt(net, 0, -30), ew = corridorAt(net, 30, 0);
  expect(ns.id, 'Nord-Süd ist ein Straßenzug').toBe(corridorAt(net, 0, 30).id);
  expect(ew.id, 'Ost-West ist ein Straßenzug').toBe(corridorAt(net, -30, 0).id);
  expect(spans(ew), 'Ost-West ebenerdig').toEqual([]);
  const P = ptsOf(net, ns);
  const L = Math.hypot(P.at(-1)[0] - P[0][0], P.at(-1)[1] - P[0][1]);
  const [st] = ns.structures;
  expect(st.kind === 'bridge' && st.layer === 1 && ns.structures.length === 1, 'eine Brücke Ebene 1').toBeTruthy();
  // Brücke vom Südende bis halbe Breite + 4 m nördlich der Mitte
  const south0 = P[0][1] < P.at(-1)[1];
  const [y0, y1] = south0 ? [P[0][1] + st.from * L, P[0][1] + st.to * L] : [P[0][1] - st.to * L, P[0][1] - st.from * L];
  expect(Math.abs(y0 - -50), `Brücke beginnt am Südende (y = ${y0.toFixed(2)})`).toBeLessThan(0.5);
  expect(Math.abs(y1 - (halfOW + 4)), `Brücke endet bei halbe Breite + 4 m = ${(halfOW + 4).toFixed(2)} (y = ${y1.toFixed(2)})`).toBeLessThan(0.4);
  expect((await rendered(app, ['surfaces-b1'])).deck ?? 0, 'Brücke gezeichnet').toBeGreaterThan(0);
  app.record('lift', { half: halfOW, to: +st.to.toFixed(3) });
  await healthy(app, expect);
});

const inPoly = ([x, y], ring) => {
  let ins = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
};
/** Ebenen der Haltlinien, die auf Flächen der Straße `roadId` liegen (Darstellung wie in der Karte) */
async function stoplinesOn(app, roadId) {
  const { built } = await app.checkRender();
  const mine = built.surfaces.features.filter((f) => f.properties.roadId === roadId && f.geometry.type === 'Polygon');
  return built.markings.features
    .filter((m) => m.properties.kind === 'stopline')
    .filter((m) => {
      const r = m.geometry.coordinates[0];
      const c = [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];
      return mine.some((f) => inPoly(c, f.geometry.coordinates[0]));
    })
    .map((m) => m.properties.lv ?? 0);
}

/** Arm wählen, Brücke setzen und prüfen, dass nichts aufgelöst wird */
async function expectNoLift(app, expect, arm, node, armsBefore, note) {
  await watchToasts(app);
  const id = await pick(app, ...arm);
  expect(id, `${note}: Arm gewählt`).toBeTruthy();
  const before = await getNet(app);
  await press(app, '[data-action=structure] button[data-value=bridge]');
  const net = await getNet(app);
  expect(spans(net.corridors[id]), `${note}: Arm ist Brücke`).toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
  expect(!!net.nodes[node] && armsAt(net, node), `${note}: Knoten bleibt mit ${armsBefore} Armen`).toBe(armsBefore);
  expect(Object.keys(net.corridors).length, `${note}: keine Straßenzüge verbunden`).toBe(Object.keys(before.corridors).length);
  expect((await toasts(app)).filter((t) => t.text === TOAST_LIFT).length, `${note}: kein Hinweis „aufgelöst“`).toBe(0);
  // Haltlinie des Brückenarms muss auf der Brücke liegen, sonst verdeckt sie die Platte
  const stops = await stoplinesOn(app, id);
  expect(stops.length, `${note}: Haltlinie am Brückenarm`).toBeGreaterThan(0);
  expect(stops, `${note}: Ebene der Haltlinie auf dem Brückenarm (1 = sichtbar auf der Platte)`).toEqual(stops.map(() => 1));
  await healthy(app, expect, `${note}: `);
}

test('Kein Auflösen bei T-Kreuzung', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[0, 0], [0, -50]]);
  const net = await getNet(app);
  const [node] = junctionNodes(net);
  expect(armsAt(net, node), 'T-Kreuzung').toBe(3);
  await expectNoLift(app, expect, [0, -30], node, 3, 'T');
});

test('Kein Auflösen bei fünf Armen', async ({ app, expect }) => {
  const { node } = await crossing(app, expect);
  await app.draw([[0, 0], [-40, -40]]);
  const net = await getNet(app);
  expect(armsAt(net, node), 'fünf Arme am Knoten').toBe(5);
  await expectNoLift(app, expect, [0, -30], node, 5, 'fünf Arme');
});

test('Kein Auflösen bei schiefem Winkel (Arme nicht gegenüber)', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[0, 0], [0, -50]]);
  await app.draw([[0, 0], [40, 40]]);
  const net = await getNet(app);
  const j = junctionNodes(net, 4);
  expect(j.length, 'vier Arme: West, Ost, Süd, Nordost').toBe(1);
  await expectNoLift(app, expect, [0, -30], j[0], 4, 'schief');
});

test('Kein Auflösen, wenn die gekreuzte Straße auf gleicher Ebene liegt (Abschnitt ziehen)', async ({ app, expect }) => {
  await setDrawLevel(app, 'bridge');
  await app.draw([[-60, 0], [60, 0]]);
  await app.draw([[0, -50], [0, 50]]);
  await setDrawLevel(app, 'ground');
  let net = await getNet(app);
  const [node] = junctionNodes(net, 4);
  expect(!!node, 'Brücken gleicher Ebene kreuzen mit Knoten').toBeTruthy();
  await watchToasts(app);
  await setBrushTarget(app, 'bridge');
  const label = await brush(app, [[0, -45], [0, -20], [0, -2]]);
  expect(label, 'Beschriftung beim Ziehen').toMatch(/^\d+ m · Brücke/);
  await app.key('Escape');
  net = await getNet(app);
  expect(armsAt(net, node), 'Knoten bleibt mit vier Armen').toBe(4);
  expect(Object.keys(net.corridors).length, 'vier Straßenzüge').toBe(4);
  expect((await toasts(app)).filter((t) => t.text === TOAST_LIFT).length, 'kein Hinweis').toBe(0);
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Abschnitte

test('Teilbauwerk: Knopf „auf den ganzen Abschnitt“, „für die ganze Straße“, Zusammenfassung „Brücke 20–70 m · Ebene 1“', async ({ app, page, expect }) => {
  await app.draw([[-50, 0], [50, 0]]);
  await setBrushTarget(app, 'bridge');
  await brush(app, [[-30, 0], [0, 0], [20, 0]]);
  await app.key('Escape');
  const id = await pick(app, -40, 0);
  let c = (await getNet(app)).corridors[id];
  expect(spans(c).length === 1 && Math.abs(c.structures[0].from - 0.2) < 0.005 && Math.abs(c.structures[0].to - 0.7) < 0.005, `Brücke 0,2…0,7 ${JSON.stringify(spans(c))}`).toBeTruthy();
  expect(await page.textContent('[data-info=structures]'), 'Zusammenfassung').toBe('Brücke 20–70 m · Ebene 1');
  expect(await segValue(app, 'structure'), 'Umschalter zeigt Brücke').toBe('bridge');
  expect(await page.textContent('[data-action=structure-section]'), 'Knopf für Teilbauwerk').toBe('Brücke auf den ganzen Abschnitt');
  expect(await page.locator('[data-action=structure-all]').count(), 'ein Abschnitt: kein Knopf für die ganze Straße').toBe(0);
  await press(app, '[data-action=structure-section]');
  c = (await getNet(app)).corridors[id];
  expect(spans(c), 'Brücke auf dem ganzen Abschnitt').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
  expect(await page.textContent('[data-info=structures]'), 'Zusammenfassung ganz').toBe('Brücke 0–100 m · Ebene 1');
  expect(await page.locator('[data-action=structure-section]').count(), 'Knopf verschwindet').toBe(0);

  // zwei Abschnitte: zweiter ebenerdig, erster Brücke → „für die ganze Straße“
  await page.keyboard.press('s');
  await app.click(0, 0);
  await app.settled();
  expect(await segValue(app, 'sections'), 'zweiter Abschnitt gewählt').toBe('1');
  await press(app, '[data-action=structure] button[data-value=ground]');
  c = (await getNet(app)).corridors[id];
  const cut = +c.cross[1].at.toFixed(3);
  expect(spans(c), 'Brücke nur im ersten Abschnitt').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: cut }]);
  expect(await page.textContent('[data-action=structure-all]'), 'Knopf im ebenerdigen Abschnitt').toBe('Gelände für die ganze Straße');
  await press(app, '[data-action=sections] button[data-value="0"]');
  expect(await page.textContent('[data-action=structure-all]'), 'Knopf im Brücken-Abschnitt').toBe('Brücke für die ganze Straße');
  await press(app, '[data-action=structure-all]');
  c = (await getNet(app)).corridors[id];
  expect(spans(c), 'Brücke auf der ganzen Straße').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
  await healthy(app, expect);
});

test('Abschnitt ziehen mit Ziel Gelände entfernt das Bauwerk im Bereich', async ({ app, expect }) => {
  await setDrawLevel(app, 'bridge');
  await app.draw([[-50, 0], [50, 0]]);
  await setDrawLevel(app, 'ground');
  let net = await getNet(app);
  const id = Object.keys(net.corridors)[0];
  expect(spans(net.corridors[id]), 'Brücke über die ganze Länge').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
  const abut0 = (await sourceFeatures(app, 'surfaces-b1')).filter((f) => f.kind === 'deck').length;
  await setBrushTarget(app, 'ground');
  const label = await brush(app, [[-20, 0], [0, 0], [20, 0]]);
  expect(label, 'Beschriftung beim Ziehen').toMatch(/^40 m · ebenerdig/);
  await app.key('Escape');
  net = await getNet(app);
  const s = net.corridors[id].structures ?? [];
  expect(s.length, `zwei Brückenteile ${JSON.stringify(spans(net.corridors[id]))}`).toBe(2);
  expect(s[0].from === 0 && Math.abs(s[0].to - 0.3) < 0.005 && Math.abs(s[1].from - 0.7) < 0.005 && s[1].to === 1, 'Lücke 0,3…0,7').toBeTruthy();
  expect(s.every((x) => x.kind === 'bridge' && x.layer === 1), 'beide Teile Brücke Ebene 1').toBeTruthy();
  expect(await app.counts(), 'Topologie unverändert').toEqual({ corridors: 1, nodes: 2, roads: 1 });
  // Mitte im Gelände, Rand weiter auf der Brücke
  const ground = await groundSurfaceLayers(app);
  expect((await featuresAt(app, 0, 0, ground)).some((f) => f.roadId === id), 'Mitte ebenerdig gezeichnet').toBeTruthy();
  expect((await featuresAt(app, 0, 0, ['surfaces-b1'])).length, 'Mitte nicht in Ebene 1').toBe(0);
  expect((await featuresAt(app, -40, 0, ['surfaces-b1'])).some((f) => f.roadId === id), 'Rand auf der Brücke').toBeTruthy();
  expect((await sourceFeatures(app, 'surfaces-b1')).filter((f) => f.kind === 'deck').length, 'Platte in zwei Teilen').toBeGreaterThan(abut0);
  app.record('gap', spans(net.corridors[id]));
  await healthy(app, expect);
});

test('Teilen bei 50 % einer Brücke: beide Teile Brücke; Umdrehen spiegelt; Zusammenfügen rechnet um', async ({ app, expect }) => {
  await app.draw([[-50, 0], [50, 0]]);
  await setBrushTarget(app, 'bridge');
  await brush(app, [[10, 0], [25, 0], [40, 0]]);
  await app.key('Escape');
  let net = await getNet(app);
  const main = Object.keys(net.corridors)[0];
  const s0 = net.corridors[main].structures[0];
  expect(Math.abs(s0.from - 0.6) < 0.005 && Math.abs(s0.to - 0.9) < 0.005, `Brücke 0,6…0,9 ${JSON.stringify(spans(net.corridors[main]))}`).toBeTruthy();

  // Einmündung bei x = −20 teilt die Straße: Teil mit Brücke rechnet um
  await app.draw([[-20, 0], [-20, -40]]);
  net = await getNet(app);
  const east = corridorAt(net, 30, 0), west = corridorAt(net, -35, 0), side = corridorAt(net, -20, -20);
  expect(spans(west), 'westlicher Teil ohne Bauwerk').toEqual([]);
  const se = east.structures[0], L = 70;
  expect(Math.abs(se.from - (s0.from * 100 - 30) / L) < 0.01 && Math.abs(se.to - (s0.to * 100 - 30) / L) < 0.01, `östlicher Teil: Brücke umgerechnet ${JSON.stringify(spans(east))}`).toBeTruthy();
  // Einmündung löschen: Teile werden zusammengefügt, Brücke wieder 0,6…0,9
  expect(await pick(app, -20, -25), 'Einmündung gewählt').toBe(side.id);
  await app.key('Delete');
  net = await getNet(app);
  expect(Object.keys(net.corridors).length, 'wieder ein Straßenzug').toBe(1);
  const joined = Object.values(net.corridors)[0];
  expect(spans(joined), 'Zusammenfügen rechnet zurück').toEqual(spans({ structures: [s0] }));

  // Netz-Operationen ohne eigenen Knopf: Teilen in der Brückenmitte, Umdrehen, Zusammenfügen
  const cid = joined.id;
  const mid = (s0.from + s0.to) / 2;
  const abutments = async () => (await sourceFeatures(app, 'surfaces-b1')).filter((f) => f.kind === 'abutment').length;
  const ab0 = await abutments();
  const cutNode = await app.ev(([cid, at]) => window.__streetlab.store.edit((n) => window.__streetlab.net.splitCorridor(n, cid, at), { reason: 'structure' }), [cid, mid]);
  await app.settled();
  net = await getNet(app);
  const a = net.corridors[cid], b = Object.values(net.corridors).find((c) => c.id !== cid);
  const fa = (s0.from) / mid, fb = (s0.to - mid) / (1 - mid);
  expect(spans(a), 'erster Teil: Brücke bis ans Ende').toEqual([{ kind: 'bridge', layer: 1, from: +fa.toFixed(3), to: 1 }]);
  expect(spans(b), 'zweiter Teil: Brücke ab dem Anfang').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: +fb.toFixed(3) }]);
  expect(a.b === cutNode && b.a === cutNode, 'gemeinsamer Teilungsknoten').toBeTruthy();
  expect(await abutments(), 'kein Widerlager an der Teilungsstelle').toBe(ab0);
  await app.ev((id) => window.__streetlab.store.edit((n) => window.__streetlab.net.reverseCorridor(n, id), { reason: 'structure' }), b.id);
  await app.settled();
  net = await getNet(app);
  expect(spans(net.corridors[b.id]), 'Umdrehen spiegelt from/to').toEqual([{ kind: 'bridge', layer: 1, from: +(1 - fb).toFixed(3), to: 1 }]);
  expect(net.corridors[b.id].b, 'Umdrehen tauscht die Enden').toBe(cutNode);
  await app.ev(([n, x, y]) => window.__streetlab.store.edit((net) => window.__streetlab.net.joinAt(net, n, x, y, true), { reason: 'structure' }), [cutNode, cid, b.id]);
  await app.settled();
  net = await getNet(app);
  expect(Object.keys(net.corridors), 'zusammengefügt').toEqual([cid]);
  expect(spans(net.corridors[cid]), 'Zusammenfügen rechnet auf die ganze Länge um').toEqual(spans({ structures: [s0] }));
  expect(await abutments(), 'Widerlager wie vorher').toBe(ab0);
  // Rückgängig über alle drei Schritte
  await app.undo();
  await app.undo();
  net = await getNet(app);
  expect(spans(net.corridors[b.id]), 'Rückgängig: zweiter Teil ungedreht').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: +fb.toFixed(3) }]);
  await app.undo();
  net = await getNet(app);
  expect(spans(net.corridors[cid]), 'Rückgängig: wieder ungeteilt').toEqual(spans({ structures: [s0] }));
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Seitenleiste, Ansicht, Export

test('Projektliste zeigt „Straße 1 · Brücke“ und „Straße 2 · Tunnel“', async ({ app, page, expect }) => {
  await setDrawLevel(app, 'bridge');
  await app.draw([[-40, 0], [40, 0]]);
  await setDrawLevel(app, 'tunnel');
  await app.draw([[-40, -30], [40, -30]]);
  await setDrawLevel(app, 'ground');
  await app.draw([[-40, 30], [40, 30]]);
  await app.key('Escape');
  await app.key('Escape');
  const list = page.locator('#panel .group', { has: page.locator('h3', { hasText: /^Straßen · / }) }).locator('ul.list li');
  const items = await list.locator('> span:first-child').allTextContents();
  expect(items, 'Einträge der Projektliste').toEqual(['Straße 1 · Brücke', 'Straße 2 · Tunnel', 'Straße 3']);
  expect(await list.locator('.muted.small').allTextContents(), 'Bauwerk gedämpft angehängt').toEqual([' · Brücke', ' · Tunnel']);
  await healthy(app, expect);
});

test('„Tunnel zeigen“ aus: Tunnel und Fahrzeuge darin unsichtbar, gespeichert, Palette gleich, SVG ohne Tunnel', { project: scene('tunnel'), timeout: 150000 }, async ({ app, page, expect }) => {
  const TL = ['surfaces-t', 'markings-t', 'decor-t'];
  const toggle = page.locator('[data-action=tunnels] input');
  expect(await toggle.isChecked(), 'Schalter an').toBe(true);
  expect((await rendered(app, ['surfaces-t'])).drive ?? 0, 'Tunnel sichtbar').toBeGreaterThan(0);
  const svgOn = await svgExport(app);
  expect(svgOn.includes('fill-opacity="0.45"'), 'SVG mit Tunnel (gedämpft)').toBeTruthy();

  await page.click('[data-action=tunnels]');
  await app.settled();
  for (const id of TL) expect(await visibility(app, id), `${id} ausgeblendet`).toBe('none');
  expect(Object.keys(await rendered(app, ['surfaces-t'])).length, 'nichts mehr gezeichnet').toBe(0);
  expect(await app.ev(() => localStorage.getItem('streetlab.tunnels')), 'Wahl gespeichert').toBe('0');
  expect(await toggle.isChecked(), 'Schalter aus').toBe(false);
  const svgOff = await svgExport(app);
  expect(svgOff.includes('fill-opacity="0.45"'), 'SVG ohne Tunnel').toBeFalsy();
  expect(svgOff.length, 'SVG kleiner').toBeLessThan(svgOn.length);

  // Simulation bei ausgeblendeten Tunneln: Fahrzeug-Ebene darunter unsichtbar
  await startSim(app, expect);
  expect(await visibility(app, 'sim-vehicles-down'), 'Fahrzeuge im Tunnel ausgeblendet').toBe('none');
  expect(await visibility(app, 'sim-vehicles'), 'Fahrzeuge im Gelände sichtbar').toBe('visible');
  // Palette: gleicher Schalter
  await palette(app, 'Tunnel zeigen');
  for (const id of TL) expect(await visibility(app, id), `Palette: ${id} sichtbar`).toBe('visible');
  expect(await visibility(app, 'sim-vehicles-down'), 'Palette: Fahrzeuge im Tunnel sichtbar').toBe('visible');
  expect(await app.ev(() => localStorage.getItem('streetlab.tunnels')), 'Palette speichert').toBe('1');
  expect(await toggle.isChecked(), 'Schalter folgt der Palette').toBe(true);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.layerDown.drawn > 0), { timeout: 60000, message: 'Fahrzeuge im Tunnel gezeichnet' });
  await palette(app, 'Tunnel zeigen');
  expect(await visibility(app, 'sim-vehicles-down'), 'Palette aus: Fahrzeuge im Tunnel unsichtbar').toBe('none');
  expect(await visibility(app, 'surfaces-t'), 'Palette aus: Tunnel unsichtbar').toBe('none');
  await stopSim(app);
  await app.settled();
  await app.reload();
  expect(await visibility(app, 'surfaces-t'), 'nach Neuladen weiter ausgeblendet').toBe('none');
  expect(await page.locator('[data-action=tunnels] input').isChecked(), 'Schalter nach Neuladen aus').toBe(false);
  await healthy(app, expect);
});

test('Klick auf die Brücke wählt die Brücke, im Schatten daneben die Straße darunter', { project: scene('bridge') }, async ({ app, expect }) => {
  const net = await getNet(app);
  const nameOf = (id) => net.corridors[id]?.name ?? null;
  expect(nameOf(await pick(app, 0, -15)), 'Platte').toBe('bruecke');
  expect(await segValue(app, 'structure'), 'Inspektor: Brücke').toBe('bridge');
  expect(await segValue(app, 'structure-layer'), 'Inspektor: Ebene 1').toBe('1');
  expect(nameOf(await pick(app, 40, -2)), 'Straße unten neben der Brücke').toBe('unten');
  expect(await segValue(app, 'structure'), 'Inspektor: Gelände').toBe('ground');
  expect(nameOf(await pick(app, 0, -60)), 'Brückenstraße auf dem Gelände').toBe('bruecke');
  // nah heran: Platte bis 8,1 m, Schatten 1,6 m weiter östlich
  await jump(app, 9, -2, 20);
  const here = await featuresAt(app, 9, -2, await app.ev(() => window.__streetlab.map.getStyle().layers.map((l) => l.id).filter((id) => /^(surfaces|bshadow)-/.test(id))));
  expect(here.some((f) => f.kind === 'shadow' && f.pass), `Schatten an der Stelle ${JSON.stringify(here)}`).toBeTruthy();
  expect(here.some((f) => f.roadId && nameOf(f.roadId) === 'unten'), 'darunter die Straße').toBeTruthy();
  expect(here.some((f) => f.roadId && nameOf(f.roadId) === 'bruecke'), 'keine Brückenfläche an der Stelle').toBeFalsy();
  expect(nameOf(await pick(app, 9, -2)), 'Klick in den Schatten').toBe('unten');
  expect(nameOf(await pick(app, 7.9, -2)), 'Klick auf den Plattenrand').toBe('bruecke');
  expect(nameOf(await pick(app, 6, -2)), 'Klick auf den Gehweg der Brücke').toBe('bruecke');
  await healthy(app, expect);
});

test('Zwei Brücken gleicher Ebene kreuzen mit Knoten, Ebene 1 über Ebene 2 ohne Knoten', async ({ app, expect }) => {
  await setDrawLevel(app, 'bridge');
  await app.draw([[-60, 20], [60, 20]]);
  await app.draw([[-30, -10], [-30, 50]]);
  let net = await getNet(app);
  const j = junctionNodes(net, 4);
  expect(j.length === 1 && near(pos(net, j[0]), -30, 20, 0.3), 'Knoten bei (−30, 20)').toBeTruthy();
  expect(Object.values(net.corridors).every((c) => spans(c).length === 1 && c.structures[0].layer === 1), 'alle Teile Ebene 1').toBeTruthy();
  // dritte Brücke auf Ebene 2 heben, vierte auf Ebene 1 kreuzt sie
  await app.draw([[20, -45], [60, -45]]);
  const upper = await pick(app, 30, -45);
  await press(app, '[data-action=structure-layer] button[data-value="2"]');
  net = await getNet(app);
  expect(spans(net.corridors[upper]), 'Ebene 2').toEqual([{ kind: 'bridge', layer: 2, from: 0, to: 1 }]);
  const before = await app.counts();
  await app.draw([[40, -60], [40, -25]]);
  net = await getNet(app);
  expect(await app.counts(), 'kein Knoten zwischen Ebene 1 und 2').toEqual({ corridors: before.corridors + 1, nodes: before.nodes + 2, roads: before.roads + 1 });
  expect(junctionNodes(net, 3).length, 'nur die Kreuzung auf Ebene 1').toBe(1);
  expect((await rendered(app, ['surfaces-b2'])).deck ?? 0, 'Ebene 2 in Quelle b2').toBeGreaterThan(0);
  await healthy(app, expect);
});

test('Brücke an der Mitte anklicken, Ebene 2 wählen, kreuzend weiterzeichnen: neue Straße, Brücke unverändert', async ({ app, expect }) => {
  await setDrawLevel(app, 'bridge');
  await app.draw([[20, -45], [60, -45]]);
  const id = await app.ev(() => window.__streetlab.editor.selectedId);
  expect(id, 'neue Brücke gewählt').toBeTruthy();
  // Klick (ohne Ziehen) auf die Mitte der gewählten Brücke, dort liegt der Griff „Stützpunkt einfügen“
  await app.click(40, -45);
  await app.settled();
  expect(await app.ev(() => !!window.__streetlab.editor.drag), 'nach dem Loslassen wird nichts mehr gezogen').toBe(false);
  await press(app, '[data-action=structure-layer] button[data-value="2"]');
  expect(spans((await getNet(app)).corridors[id]), 'Ebene 2').toEqual([{ kind: 'bridge', layer: 2, from: 0, to: 1 }]);
  await app.draw([[40, -60], [40, -25]]);
  const net = await getNet(app);
  const ys = ptsOf(net, net.corridors[id]).map((p) => +p[1].toFixed(1));
  expect(ys.every((y) => Math.abs(y + 45) < 0.5), `Brücke bleibt gerade auf y = −45 (${JSON.stringify(ys)})`).toBeTruthy();
  expect(Object.keys(net.corridors).length, 'zweite Brücke gezeichnet').toBe(2);
  expect(junctionNodes(net), 'Ebene 1 kreuzt Ebene 2 ohne Knoten').toEqual([]);
  await healthy(app, expect);
});

// ---------------------------------------------------------------- Simulation, SUMO, Import

test('Simulation: Fahrzeuge auf Brücken oben, im Tunnel unten, keine Verbindung an der Überführung', { project: scene('bridge'), timeout: 150000 }, async ({ app, expect }) => {
  await startSim(app, expect);
  const order = await layerOrder(app);
  const at = (id) => order.indexOf(id);
  expect(at('sim-vehicles-down') < at('shadow-0') && at('sim-vehicles') < at('bshadow-b1') && at('decor-b2') < at('sim-vehicles-up'), 'Fahrzeug-Ebenen: Tunnel unter, Brücke über dem Gelände').toBeTruthy();
  await expect.poll(() => app.ev(() => window.__streetlab.sim.layerUp.drawn > 0 && window.__streetlab.sim.layer.drawn > 0), { timeout: 60000, message: 'Fahrzeuge auf Brücke und Gelände' });
  let nw = await simNet(app);
  expect(nw.edges.some((e) => e.road === 'bruecke' && e.level === 1) && nw.edges.some((e) => e.road === 'unten' && e.level === 0), 'Kanten je Ebene').toBeTruthy();
  expect(nw.crossLevel, 'keine Verbindung zwischen Ebenen an Kreuzungen').toBe(0);
  const unten = nw.edges.filter((e) => e.road === 'unten');
  const kinds = new Set(unten.flatMap((e) => [e.from, e.to]).map((id) => nw.nodes.find((n) => n.id === id).kind));
  expect([...kinds], 'Straße unten ohne Kreuzungsknoten (keine Konfliktpunkte an der Überführung)').toEqual(['end']);
  const nearCross = nw.nodes.filter((n) => near(xy(n.ll), 0, 0, 8));
  expect(nearCross.length, 'kein Knoten an der Überführung').toBe(0);
  await app.screenshot('sim-bruecke');
  await stopSim(app);
  expect(await app.ev(() => ['sim-vehicles', 'sim-vehicles-up', 'sim-vehicles-down'].some((id) => window.__streetlab.map.getLayer(id))), 'Simulation beendet: Fahrzeug-Ebenen entfernt').toBe(false);

  // Tunnel unter einer Ampelkreuzung
  await app.setProject(scene('tunnel'));
  await startSim(app, expect);
  await expect.poll(() => app.ev(() => window.__streetlab.sim.layerDown.drawn > 0), { timeout: 60000, message: 'Fahrzeuge im Tunnel' });
  nw = await simNet(app);
  expect(nw.edges.some((e) => e.road === 'tunnel' && e.level === -1), 'Tunnelkanten Ebene −1').toBeTruthy();
  expect(nw.crossLevel, 'Tunnel: keine Verbindung zwischen Ebenen').toBe(0);
  const tnodes = new Set(nw.edges.filter((e) => e.road === 'tunnel').flatMap((e) => [e.from, e.to]));
  expect(nw.nodes.filter((n) => tnodes.has(n.id) && n.kind === 'junction').length, 'Tunnel ohne Kreuzungsknoten').toBe(0);
  expect(nw.nodes.some((n) => n.kind === 'junction' && near(xy(n.ll), 0, 0, 3)), 'Ampelkreuzung darüber bleibt').toBeTruthy();
  await stopSim(app);
  await healthy(app, expect);
});

test('SUMO-Export: Knoten mit z = Ebene · 6, Kanten mit param layer', { project: scene('bridge') }, async ({ app, page, expect }) => {
  if (!(await page.locator('details[data-fold=export]').getAttribute('open'))) await page.click('details[data-fold=export] summary');
  const files = await downloads(app, 4, () => page.click('[data-action=export-sumo]'));
  const names = Object.keys(files).sort();
  expect(names.map((n) => n.replace(/^.*?\./, '')), 'vier Dateien').toEqual(['con.xml', 'edg.xml', 'netccfg', 'nod.xml']);
  const nod = files[names.find((n) => n.endsWith('.nod.xml'))], edg = files[names.find((n) => n.endsWith('.edg.xml'))];
  const nodes = [...nod.matchAll(/<node id="([^"]+)" x="[^"]+" y="[^"]+"(?: z="([^"]+)")? type="[^"]+"\/>/g)].map((m) => ({ id: m[1], z: m[2] === undefined ? 0 : +m[2] }));
  const edges = [...edg.matchAll(/<edge id="([^"]+)" from="([^"]+)" to="([^"]+)"[^>]*shape="([^"]+)"[^>]*>([\s\S]*?)<\/edge>/g)].map((m) => ({
    id: m[1],
    from: m[2],
    to: m[3],
    shape: m[4].split(' ').map((p) => p.split(',').map(Number)),
    layer: +(m[5].match(/<param key="layer" value="(-?\d+)"\/>/)?.[1] ?? 0),
  }));
  expect(nodes.length > 0 && edges.length > 0, `${nodes.length} Knoten, ${edges.length} Kanten`).toBeTruthy();
  expect(edges.some((e) => e.layer === 1) && edges.some((e) => e.layer === 0), 'Kanten auf Ebene 0 und 1').toBeTruthy();
  // Knoten: z = gemeinsame Ebene ihrer Kanten · 6, sonst ohne z
  const badNodes = nodes.filter((n) => {
    const lv = new Set(edges.filter((e) => e.from === n.id || e.to === n.id).map((e) => e.layer));
    return n.z !== (lv.size === 1 ? [...lv][0] * 6 : 0);
  });
  expect(badNodes.map((n) => n.id), 'z = Ebene · 6').toEqual([]);
  expect(nodes.some((n) => n.z === 6), 'Knoten auf der Brücke mit z = 6').toBeTruthy();
  // Kanten im Bauwerk: Verlauf auf Höhe Ebene · 6, Enden auf Höhe der Knoten
  const zOf = new Map(nodes.map((n) => [n.id, n.z]));
  const badEdges = edges.filter((e) => {
    if (!e.layer) return e.shape.some((p) => p.length !== 2);
    const inner = e.shape.slice(1, -1);
    return e.shape[0][2] !== zOf.get(e.from) || e.shape.at(-1)[2] !== zOf.get(e.to) || !inner.length || inner.some((p) => p[2] !== e.layer * 6);
  });
  expect(badEdges.map((e) => e.id), 'Höhen im Verlauf').toEqual([]);
  app.record('sumo', { nodes: nodes.length, edges: edges.length, layered: edges.filter((e) => e.layer).length });
  await healthy(app, expect);
});

/** Rechner des Imports mit festem Zufall (IDs der Straßen) */
async function seedImportWorker(page, name) {
  let n = 0;
  await page.route(/\/src\/osmworker\.ts/, async (route) => {
    try {
      const res = await route.fetch();
      const body = await res.text();
      const seed = (hashSeed(name) + 7919 * ++n) >>> 0;
      const prelude = `{let a=${seed};Math.random=()=>{a=(a+0x6d2b79f5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}\n`;
      await route.fulfill({ response: res, body: prelude + body });
    } catch {
      /* Seite geschlossen */
    }
  });
}

/**
 * Kacheln einzeln und mit Abstand an den Rechner geben (wie osm-import.test.mjs): sonst hängt die
 * Bündelung der Übernahmen und damit die Vergabe der IDs an der Last
 */
const paceImportWorker = (app) =>
  app.ev((PACE_MS) => {
    const w = window;
    const W = w.Worker;
    w.Worker = class extends W {
      constructor(url, o) {
        super(url, o);
        if (!String(url).includes('osmworker')) return;
        this.__q = Promise.resolve();
        this.__open = 0;
        this.__last = 0;
        this.addEventListener('message', () => {
          this.__open--;
          this.__last = performance.now();
        });
      }
      postMessage(m, t) {
        if (this.__q === undefined || (m?.type !== 'tile' && m?.type !== 'finish')) return super.postMessage(m, t);
        this.__q = this.__q.then(async () => {
          while (m.type === 'tile' && (this.__open > 0 || (this.__last && performance.now() - this.__last < PACE_MS))) await new Promise((r) => setTimeout(r, 25));
          this.__open++;
          super.postMessage(m, t);
        });
      }
    };
  }, 2700);

// vier Kacheln (je 500 m): Südportal des Rosensteintunnels und König-Karls-Brücke
const WILHELMA = { w: 9.204, s: 48.799, e: 9.2135, n: 48.804 };

test('Import osm-wilhelma: Bauwerke übernommen, keine Knoten zwischen Ebenen', { project: { version: 1, name: 'Wilhelma', roads: [], view: { center: [(WILHELMA.w + WILHELMA.e) / 2, (WILHELMA.s + WILHELMA.n) / 2], zoom: 15.5 } }, timeout: 120000 }, async ({ app, page, expect }) => {
  await seedImportWorker(page, 'wilhelma');
  await paceImportWorker(app);
  await app.tool('import');
  // Lasso als Rechteck mit Zwischenpunkten
  const { w, s, e, n } = WILHELMA;
  const ring = [];
  for (let k = 0; k <= 10; k++) ring.push([w + ((e - w) * k) / 10, s]);
  for (let k = 1; k <= 10; k++) ring.push([e, s + ((n - s) * k) / 10]);
  for (let k = 1; k <= 10; k++) ring.push([e - ((e - w) * k) / 10, n]);
  for (let k = 1; k <= 10; k++) ring.push([w, n - ((n - s) * k) / 10]);
  const pts = await app.ev((r) => {
    const m = window.__streetlab.map, b = document.getElementById('map').getBoundingClientRect();
    return r.map((q) => {
      const p = m.project(q);
      return { x: p.x + b.left, y: p.y + b.top };
    });
  }, ring);
  await page.mouse.move(pts[0].x, pts[0].y);
  await page.mouse.down();
  for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 2 });
  await page.mouse.up();
  await page.waitForSelector('[data-dialog="osm-import"]', { timeout: 5000 });
  await page.click('[data-action="osm-run"]');
  await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 90000 });
  await app.settled();
  expect(app.net.overpass.length, 'vier Kacheln abgefragt').toBe(4);
  const net = await getNet(app);
  const cs = Object.values(net.corridors);
  const count = (k) => cs.filter((c) => c.structures?.some((x) => x.kind === k)).length;
  const counts = { bridge: count('bridge'), tunnel: count('tunnel'), covered: count('covered') };
  expect(counts.tunnel, `Rosensteintunnel übernommen ${JSON.stringify(counts)}`).toBeGreaterThan(0);
  expect(counts.bridge, `Brücke übernommen ${JSON.stringify(counts)}`).toBeGreaterThan(0);
  expect(cs.filter((c) => c.structures?.some((x) => x.kind === 'tunnel')).every((c) => c.structures.every((x) => x.kind !== 'tunnel' || x.layer === -2)), 'Tunnel auf Ebene −2 (layer=-2)').toBeTruthy();
  // an keinem Kreuzungsknoten treffen zwei verschiedene Bauwerks-Ebenen zusammen
  const lvEnd = (c, end) => {
    const x = end === 'a' ? c.structures?.[0] : c.structures?.at(-1);
    return x && (end === 'a' ? x.from < 1e-6 : x.to > 1 - 1e-6) ? x.layer : 0;
  };
  const mixed = Object.keys(net.nodes).filter((id) => {
    const lv = cs.flatMap((c) => [...(c.a === id ? [lvEnd(c, 'a')] : []), ...(c.b === id ? [lvEnd(c, 'b')] : [])]);
    if (lv.length < 3) return false;
    return new Set(lv.filter((l) => l !== 0)).size > 1;
  });
  expect(mixed, 'keine Knoten zwischen zwei Bauwerks-Ebenen').toEqual([]);
  // der Tunnel unterquert Straßen auf dem Gelände ohne gemeinsamen Knoten
  const segX = (a, b, c, d) => {
    const cr = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    return cr(c, d, a) * cr(c, d, b) < 0 && cr(a, b, c) * cr(a, b, d) < 0;
  };
  const tunnels = cs.filter((c) => c.structures?.some((x) => x.kind === 'tunnel'));
  const crossings = tunnels.flatMap((t) => {
    const P = ptsOf(net, t);
    return cs.filter((o) => !o.structures && o.id !== t.id && ptsOf(net, o).some((q, i, Q) => i > 0 && P.some((p, j) => j > 0 && segX(P[j - 1], p, Q[i - 1], q)))).map((o) => `${t.id}×${o.id}`);
  });
  expect(crossings.length, 'Tunnel kreuzt Straßen auf dem Gelände ohne Knoten').toBeGreaterThan(0);
  // Darstellung: Tunnel in Quelle t, Brücke in b1
  expect((await rendered(app, ['surfaces-t'])).drive ?? 0, 'Tunnel gezeichnet').toBeGreaterThan(0);
  const b1 = await sourceFeatures(app, 'surfaces-b1');
  expect(b1.length, 'Brücke in Quelle b1').toBeGreaterThan(0);
  app.record('wilhelma', { counts, corridors: cs.length, nodes: Object.keys(net.nodes).length, crossings: crossings.length });
  await app.screenshot('wilhelma');
  await healthy(app, expect, 'Wilhelma-Import: ');
});

// ---------------------------------------------------------------- Rückgängig, Speichern

test('Rückgängig nach dem Auflösen stellt die Kreuzung samt Knoten her; Neuladen behält; Datei mit schema 3', async ({ app, expect }) => {
  const { net: crossed, node } = await crossing(app, expect);
  const south = await pick(app, 0, -30);
  await press(app, '[data-action=structure] button[data-value=bridge]');
  let net = await getNet(app);
  expect(!!net.nodes[node], 'aufgelöst').toBeFalsy();
  await app.key('Escape');
  await app.undo();
  net = await getNet(app);
  expect(sorted(net), 'Rückgängig: Netz wie vor dem Auflösen').toEqual(sorted(crossed));
  expect(armsAt(net, node), 'Knoten mit vier Armen zurück').toBe(4);
  expect(spans(net.corridors[south]), 'Arm wieder ebenerdig').toEqual([]);
  await app.redo();
  net = await getNet(app);
  expect(!!net.nodes[node] || junctionNodes(net).length, 'Wiederholen löst wieder auf').toBe(0);
  const lifted = await app.project();
  await app.reload();
  expect(await app.project(), 'Neuladen behält den Stand').toEqual(lifted);
  expect(await app.saveState(), 'gespeichert').toBe('saved');
  const files = await downloads(app, 1, () => palette(app, 'Projekt herunterladen'));
  const [name] = Object.keys(files);
  expect(name, 'Dateiname').toMatch(/\.streetlab\.json$/);
  const doc = JSON.parse(files[name]);
  expect([doc.format, doc.schema], 'Format und Schema').toEqual(['streetlab', 3]);
  expect(doc.net, 'Datei enthält das Netz mit Bauwerk').toEqual(lifted.net);
  expect(Object.values(doc.net.corridors).filter((c) => c.structures?.length).map((c) => c.structures.map((s) => s.kind)), 'Brücke in der Datei').toEqual([['bridge']]);
  await healthy(app, expect);
});
