// Brücken und Tunnel beim Ziehen und direkten Bearbeiten in der Karte: Stützpunkte, Mittelgriff,
// Rechtsklick, Straße verschieben, Enden einrasten, Breiten-Griffe, Alt-Lösen, „Tunnel zeigen“,
// Dach, Vorher/Nachher 0 %, Rückgängig/Wiederholen/Neuladen.
import { ll, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- Szenen (feste IDs)

const S = (id, type, width, dir = 1) => ({ id, type, width, dir, lineRight: 'auto' });
/** Wohnstraße, 15 m: Kanten links +7,5 · +5 · +3 · 0 · −3 · −5 · −7,5 */
const wohn = (p) => [S(`${p}gl`, 'sidewalk', 2.5), S(`${p}pl`, 'parking', 2), S(`${p}fl`, 'drive', 3, -1), S(`${p}fr`, 'drive', 3, 1), S(`${p}pr`, 'parking', 2), S(`${p}gr`, 'sidewalk', 2.5)];
const road = (id, pts, extra = {}) => ({ id, name: id, points: pts.map(([x, y]) => ll(x, y)), profile: wohn(id), smooth: false, ...extra });
/** Bauwerk zwischen Punkt-Indizes (altes Format) */
const st = (kind, layer, from, to) => ({ structures: [{ kind, layer, from, to }] });
const scene = (roads) => ({ version: 1, name: 'E2E', basemap: 'none', view: { center: ll(0, 0), zoom: 17.6 }, roads });

// ---------------------------------------------------------------- Hilfen

/** Meter → ganze Seitenpixel (deterministisch) */
const P = async (app, x, y) => {
  const p = await app.px(x, y);
  return { x: Math.round(p.x), y: Math.round(p.y) };
};
/** Seitenpixel → Meter */
const M = (app, p) =>
  app
    .ev((q) => {
      const r = document.getElementById('map').getBoundingClientRect();
      return window.__streetlab.map.unproject([q.x - r.left, q.y - r.top]).toArray();
    }, p)
    .then(xy);

/** Zug in Seitenpixeln, optional mit Tasten (Alt) */
async function dragPx(app, a, b, { steps = 12, mods = [], button = 'left' } = {}) {
  const { page } = app;
  await page.mouse.move(a.x, a.y, { steps: 4 });
  for (const m of mods) await page.keyboard.down(m);
  await page.mouse.down({ button });
  await page.mouse.move(b.x, b.y, { steps });
  await page.mouse.up({ button });
  for (const m of mods) await page.keyboard.up(m);
  await app.settled();
}
/** Zug in Metern; gibt das Ziel in Metern (an ganzen Pixeln) zurück */
async function dragM(app, a, b, o) {
  const q = await P(app, ...b);
  await dragPx(app, await P(app, ...a), q, o);
  return M(app, q);
}
/** Klick an ganzen Pixeln */
async function clickM(app, x, y, { button = 'left' } = {}) {
  const p = await P(app, x, y);
  await app.page.mouse.move(p.x, p.y, { steps: 4 });
  await app.page.mouse.down({ button });
  await app.page.mouse.up({ button });
  await app.settled();
}
/** im Auswahlmodus klicken; gibt die gewählte Straße zurück */
async function pick(app, x, y) {
  if ((await app.mode()) !== 'select') await app.key('Escape');
  await clickM(app, x, y);
  return app.ev(() => window.__streetlab.editor.selectedId);
}

const depth = (app) => app.ev(() => window.__streetlab.store.undoStack.length);
const getNet = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.net)));
const armsAt = (net, id) => Object.values(net.corridors).reduce((k, c) => k + (c.a === id) + (c.b === id), 0);
const junctionNodes = (net, min = 3) => Object.keys(net.nodes).filter((id) => armsAt(net, id) >= min);
/** Eckpunkte eines Straßenzugs in Metern */
const ptsOf = (net, c) => [net.nodes[c.a].pos, ...c.shape, net.nodes[c.b].pos].map(xy);
const pos = (net, id) => xy(net.nodes[id].pos);
const near = (p, q, tol) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol;
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const fmt = (p) => `(${p[0].toFixed(2)}, ${p[1].toFixed(2)})`;
const r2 = (v) => Math.round(v * 100) / 100;
const spans = (c) => (c?.structures ?? []).map((s) => ({ kind: s.kind, layer: s.layer, from: +s.from.toFixed(3), to: +s.to.toFixed(3) }));
/** Objekt mit sortierten Schlüsseln */
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

/** Länge entlang der Eckpunkte: kumuliert und Punkt bei Anteil */
function along(P) {
  const cum = [0];
  for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + dist(P[i - 1], P[i]));
  const L = cum.at(-1);
  const at = (f) => {
    const s = f * L;
    let i = 1;
    while (i < P.length - 1 && cum[i] < s) i++;
    const t = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    return [P[i - 1][0] + (P[i][0] - P[i - 1][0]) * t, P[i - 1][1] + (P[i][1] - P[i - 1][1]) * t];
  };
  return { cum, L, at };
}

/** Netz, Darstellungsregeln, keine Fehler bisher */
async function healthy(app, expect, note = '') {
  expect((await app.checkNet()).slice(0, 5), `${note}Netz-Invarianten`).toEqual([]);
  const r = await app.checkRender();
  expect((r.errs ?? r).slice(0, 5), `${note}Darstellungsregeln`).toEqual([]);
  expect(app.errors.slice(0, 5), `${note}Fehler im Browser`).toEqual([]);
}

/**
 * Features der Entwurfsquellen (Spiegel der Karte, unabhängig vom Ausschnitt) in Metern:
 * Art, Straße, Ebene, Umriss. sources: z. B. ['surfaces-b1'] oder 'ground:decor' (alle Pakete).
 */
const features = (app, sources) =>
  app
    .ev(async (sources) => {
      const M = await import('/src/map.ts');
      const chunks = [...Array.from({ length: M.CHUNKS }, (_, i) => String(i)), 'active'];
      const ids = sources.flatMap((s) => (s.startsWith('ground:') ? chunks.map((c) => `${s.slice(7)}-${c}`) : [s]));
      return ids.flatMap((id) =>
        (M.sourceData(id)?.features ?? []).map((f) => {
          const flat = JSON.stringify(f.geometry.coordinates).match(/-?\d+\.\d+(e-?\d+)?,-?\d+\.\d+(e-?\d+)?/g) ?? [];
          return { src: id, kind: f.properties?.kind ?? null, type: f.properties?.type ?? null, roadId: f.properties?.roadId ?? null, node: f.properties?.node ?? null, lv: f.properties?.lv ?? 0, pts: flat.map((s) => s.split(',').map(Number)) };
        }),
      );
    }, sources)
    .then((fs) => fs.map((f) => ({ ...f, pts: f.pts.map(xy) })));
/** Umriss mehrerer Features in Metern */
function bbox(fs) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const f of fs) for (const [x, y] of f.pts) (b[0] = Math.min(b[0], x)), (b[1] = Math.min(b[1], y)), (b[2] = Math.max(b[2], x)), (b[3] = Math.max(b[3], y));
  return b;
}
const centre = (b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
const ofKind = (fs, kind) => fs.filter((f) => f.kind === kind);

/** gerenderte Features an einer Stelle (Meter) */
const featuresAt = async (app, x, y, layers) => {
  const p = await P(app, x, y);
  return app.ev(
    ([p, ls]) => {
      const m = window.__streetlab.map;
      const r = document.getElementById('map').getBoundingClientRect();
      return m.queryRenderedFeatures([p.x - r.left, p.y - r.top], { layers: ls.filter((l) => m.getLayer(l)) }).map((f) => ({ layer: f.layer.id, kind: f.properties.kind ?? null, roadId: f.properties.roadId ?? null }));
    },
    [p, layers],
  );
};
/** gezeichnete Griffe einer Ebene in Metern */
const handles = (app, layer) =>
  app
    .ev((l) => window.__streetlab.map.queryRenderedFeatures({ layers: [l] }).map((f) => ({ p: f.geometry.coordinates, props: f.properties })), layer)
    .then((fs) => fs.map((f) => ({ ...f.props, m: xy(f.p) })));

/** Zusammenfassung „Brücke a–b m · Ebene n“ im Inspektor */
const summary = (app) => app.ev(() => document.querySelector('#panel [data-info=structures]')?.textContent ?? null);
const tunnelsShown = (app) => app.ev(() => window.__streetlab.map.getLayoutProperty('surfaces-t', 'visibility') !== 'none');
/** Feld im Inspektor nach Beschriftung */
const fieldOf = (page, label) => page.locator('#panel .field', { has: page.locator(':scope > label', { hasText: new RegExp(`^${label}$`) }) });
const setRange = (loc, v) =>
  loc.evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);

/** Karte auf Meter-Punkt und Zoom setzen (ohne die Karte als Rückgabewert) */
async function jump(app, x, y, zoom) {
  await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [ll(x, y), zoom]);
  await app.settled();
}

// ---------------------------------------------------------------- 1. Stützpunkt auf einer Brücke

test(
  'Stützpunkt mitten auf einer Brücke ziehen: bleibt Brücke über die ganze Strecke, kein Knoten mit der Straße darunter, Fang nur an Brückenenden',
  {
    project: scene([
      road('unten', [[-70, 0], [70, 0]]),
      road('A', [[0, -60], [0, -20], [0, 20], [0, 60]], st('bridge', 1, 0, 3)),
      road('B', [[20, 45], [50, 45], [80, 45]], st('bridge', 1, 0, 2)),
    ]),
  },
  async ({ app, expect }) => {
    let net = await getNet(app);
    const start = { counts: await app.counts(), unten: ptsOf(net, net.corridors.unten), B: ptsOf(net, net.corridors.B) };
    expect(start.counts, 'Ausgangslage').toEqual({ corridors: 3, nodes: 6, roads: 3 });
    expect(await pick(app, 0, 40), 'Brücke A gewählt').toBe('A');
    const ends = [pos(net, net.corridors.A.a), pos(net, net.corridors.A.b)];

    // 1) Stützpunkt (0, 20) quer ziehen: A kreuzt die Straße unten weiter
    let d0 = await depth(app);
    let drop = await dragM(app, [0, 20], [10, 12]);
    net = await getNet(app);
    const A = net.corridors.A;
    expect(near(xy(A.shape[1]), drop, 0.05), `Stützpunkt an der Maus ${fmt(xy(A.shape[1]))} statt ${fmt(drop)}`).toBeTruthy();
    expect(spans(A), 'A bleibt Brücke über die ganze Länge').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    expect(await app.counts(), 'kein Knoten, keine Teilung').toEqual(start.counts);
    expect(junctionNodes(net, 2), 'keine Knoten mit zwei und mehr Armen').toEqual([]);
    expect(ptsOf(net, net.corridors.unten), 'Straße unten unverändert').toEqual(start.unten);
    expect([pos(net, A.a), pos(net, A.b)], 'Brückenenden unverändert').toEqual(ends);
    expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);
    // Darstellung: Brücke in b1 folgt dem Knick, Straße unten bleibt im Gelände
    const b1 = await features(app, ['surfaces-b1']);
    expect(b1.filter((f) => f.roadId && f.roadId !== 'A' && f.roadId !== 'B').length, 'nur Brücken in b1').toBe(0);
    expect(bbox(ofKind(b1, 'deck').filter((f) => f.roadId === 'A'))[2], 'Platte reicht bis zum Knick (x ≈ 10 + halbe Breite)').toBeGreaterThan(15);

    // 2) Stützpunkt nahe den inneren Punkt einer anderen Brücke (1,8 m, ~7 px): rastet nicht ein
    d0 = await depth(app);
    drop = await dragM(app, [10, 12], [48.5, 44]);
    net = await getNet(app);
    const q = xy(net.corridors.A.shape[1]);
    expect(near(q, drop, 0.05), `kein Fang im Inneren von B: Stützpunkt an der Maus ${fmt(q)} statt ${fmt(drop)}`).toBeTruthy();
    expect(dist(q, [50, 45]), 'nicht auf dem inneren Punkt von B').toBeGreaterThan(1);
    expect(Math.abs(q[1] - 45), 'nicht auf der Mittellinie von B').toBeGreaterThan(0.5);
    expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);

    // 3) Gegenprobe: nahe dem Ende von B rastet er genau ein
    drop = await dragM(app, [48.5, 44], [21.2, 44.2]);
    net = await getNet(app);
    const e = xy(net.corridors.A.shape[1]);
    expect(near(e, pos(net, net.corridors.B.a), 1e-6), `Brückenende fängt: ${fmt(e)} (Maus ${fmt(drop)})`).toBeTruthy();
    expect(await app.counts(), 'auch dort kein Knoten (Stützpunkt bleibt Stützpunkt)').toEqual(start.counts);
    expect(ptsOf(net, net.corridors.B), 'B unverändert').toEqual(start.B);
    expect(spans(net.corridors.A), 'A weiter ganz Brücke').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    expect(spans(net.corridors.B), 'B weiter ganz Brücke').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    app.record('A', ptsOf(net, net.corridors.A).map((p) => p.map(r2)));
    await healthy(app, expect);
  },
);

// ---------------------------------------------------------------- 2. Mittelgriff, Rechtsklick

/** Lage der Bauwerksgrenzen eines Straßenzugs: entlang (m) und in der Ebene */
function spanPlaces(net, c) {
  const a = along(ptsOf(net, c));
  return (c.structures ?? []).map((s) => ({ from: { s: s.from * a.L, p: a.at(s.from) }, to: { s: s.to * a.L, p: a.at(s.to) }, L: a.L, cum: a.cum }));
}

test(
  'Mittelgriff auf einer Brücke ziehen (Stützpunkt einfügen): Bauwerksgrenzen bleiben an ihren Stützpunkten (±1 m), Zusammenfassung stimmt',
  {
    project: scene([road('quer', [[0, -40], [0, 40]]), road('BR', [[-50, 0], [-30, 0], [20, 0], [50, 0]], st('bridge', 1, 1, 2))]),
  },
  async ({ app, expect }) => {
    expect(await pick(app, -15, 3), 'Brücke gewählt').toBe('BR');
    expect(await summary(app), 'Zusammenfassung vorher').toBe('Brücke 20–70 m · Ebene 1');
    const mids = await handles(app, 'edit-midpoints');
    expect(mids.some((h) => near(h.m, [-5, 0], 0.3)), `Mittelgriff auf der Brücke bei (−5, 0): ${JSON.stringify(mids.map((h) => h.m.map(r2)))}`).toBeTruthy();
    const d0 = await depth(app);
    const drop = await dragM(app, [-5, 0], [-5, 15]);
    const net = await getNet(app);
    const c = net.corridors.BR;
    expect(c.shape.length, 'ein Stützpunkt eingefügt').toBe(3);
    expect(near(xy(c.shape[1]), drop, 0.05), `eingefügter Punkt an der Maus ${fmt(xy(c.shape[1]))}`).toBeTruthy();
    expect(c.structures?.length === 1 && c.structures[0].kind === 'bridge' && c.structures[0].layer === 1, 'weiter eine Brücke Ebene 1').toBeTruthy();
    expect(junctionNodes(net, 2), 'kein Knoten mit der Straße quer').toEqual([]);
    expect(await app.counts(), 'Topologie unverändert').toEqual({ corridors: 2, nodes: 4, roads: 2 });
    expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);
    // Grenzen an den Stützpunkten (−30, 0) und (20, 0) — die äußeren Stücke sind unverändert
    const [sp] = spanPlaces(net, c);
    const v1 = sp.cum[1], v3 = sp.cum[3];
    app.record('mittelgriff', { from: r2(sp.from.s), to: r2(sp.to.s), v1: r2(v1), v3: r2(v3) });
    const note = `Brücke ${sp.from.s.toFixed(2)}–${sp.to.s.toFixed(2)} m, Stützpunkte bei ${v1.toFixed(2)} und ${v3.toFixed(2)} m (Länge ${sp.L.toFixed(2)} m)`;
    expect(dist(sp.from.p, [-30, 0]), `Anfang der Brücke bleibt bei (−30, 0): ${fmt(sp.from.p)} · ${note}`).toBeLessThanOrEqual(1);
    expect(dist(sp.to.p, [20, 0]), `Ende der Brücke bleibt bei (20, 0): ${fmt(sp.to.p)} · ${note}`).toBeLessThanOrEqual(1);
    expect(await summary(app), 'Zusammenfassung nach dem Einfügen').toBe(`Brücke ${Math.round(v1)}–${Math.round(v3)} m · Ebene 1`);
    await healthy(app, expect);
  },
);

test(
  'Rechtsklick auf einen Stützpunkt mitten auf einer Brücke: Punkt entfernt, Bauwerksgrenzen bleiben an ihren Stützpunkten (±1 m), Zusammenfassung „Brücke 20–70 m“',
  {
    project: scene([road('quer', [[0, -40], [0, 40]]), road('BR', [[-50, 0], [-30, 0], [-5, 15], [20, 0], [50, 0]], st('bridge', 1, 1, 3))]),
  },
  async ({ app, expect }) => {
    expect(await pick(app, -40, 2), 'Straße gewählt').toBe('BR');
    let net = await getNet(app);
    const L0 = along(ptsOf(net, net.corridors.BR)).L;
    expect(await summary(app), 'Zusammenfassung vorher').toBe(`Brücke 20–${Math.round(L0 - 30)} m · Ebene 1`);
    const d0 = await depth(app);
    await clickM(app, -5, 15, { button: 'right' });
    net = await getNet(app);
    const c = net.corridors.BR;
    expect(c.shape.map((q) => xy(q).map(Math.round)), 'Stützpunkt (−5, 15) entfernt').toEqual([[-30, 0], [20, 0]]);
    expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);
    expect(c.structures?.length === 1 && c.structures[0].kind === 'bridge' && c.structures[0].layer === 1, 'weiter eine Brücke Ebene 1').toBeTruthy();
    expect(junctionNodes(net, 2), 'kein Knoten mit der Straße quer').toEqual([]);
    const [sp] = spanPlaces(net, c);
    app.record('rechtsklick', { from: r2(sp.from.s), to: r2(sp.to.s) });
    const note = `Brücke ${sp.from.s.toFixed(2)}–${sp.to.s.toFixed(2)} m auf ${sp.L.toFixed(2)} m (vorher ${L0.toFixed(2)} m)`;
    expect(dist(sp.from.p, [-30, 0]), `Anfang der Brücke bleibt bei (−30, 0): ${fmt(sp.from.p)} · ${note}`).toBeLessThanOrEqual(1);
    expect(dist(sp.to.p, [20, 0]), `Ende der Brücke bleibt bei (20, 0): ${fmt(sp.to.p)} · ${note}`).toBeLessThanOrEqual(1);
    expect(await summary(app), 'Zusammenfassung nach dem Entfernen').toBe('Brücke 20–70 m · Ebene 1');
    await healthy(app, expect);
  },
);

// ---------------------------------------------------------------- 3. Ganze Brückenstraße verschieben

test(
  'Ganze Brückenstraße verschieben: weg von der Straße darunter und über eine andere — kein Knoten, Platte, Schatten und Widerlager folgen',
  {
    project: scene([road('unten', [[-80, 0], [-15, 0]]), road('andere', [[25, 0], [90, 0]]), road('BR', [[-40, -30], [-40, 30]], st('bridge', 1, 0, 1))]),
  },
  async ({ app, expect }) => {
    expect(await pick(app, -40, 15), 'Brücke gewählt').toBe('BR');
    const before = await getNet(app);
    const counts = await app.counts();
    const look = async () => {
      const b1 = (await features(app, ['surfaces-b1'])).filter((f) => f.lv === 1);
      return { deck: bbox(ofKind(b1, 'deck')), shadow: bbox(ofKind(b1, 'shadow')), abut: bbox(ofKind(b1, 'abutment')), nAbut: ofKind(b1, 'abutment').length, nDeck: ofKind(b1, 'deck').length, rail: bbox(ofKind(await features(app, ['decor-b1']), 'railing')) };
    };
    const L0 = await look();
    expect(L0.nDeck > 0 && L0.nAbut > 0, `Platte und Widerlager vorher ${JSON.stringify(L0)}`).toBeTruthy();
    expect(Math.abs(centre(L0.deck)[0] + 40), 'Platte bei x = −40').toBeLessThan(0.1);

    let prev = before;
    for (const [x0, x1, note] of [[-40, 0, 'weg von der Straße unten'], [0, 60, 'über die andere Straße']]) {
      const d0 = await depth(app);
      const grab = await M(app, await P(app, x0, 15));
      const drop = await dragM(app, [x0, 15], [x1, 15], { steps: 20 });
      const net = await getNet(app);
      const c = net.corridors.BR;
      for (const k of ['a', 'b']) {
        const was = pos(prev, prev.corridors.BR[k]);
        const want = [was[0] + drop[0] - grab[0], was[1] + drop[1] - grab[1]];
        expect(near(pos(net, c[k]), want, 0.05), `${note}: Ende ${k} um den Mausweg verschoben ${fmt(pos(net, c[k]))} statt ${fmt(want)}`).toBeTruthy();
      }
      prev = net;
      expect(await app.counts(), `${note}: kein Knoten`).toEqual(counts);
      expect(junctionNodes(net, 2), `${note}: keine Verbindung`).toEqual([]);
      expect(spans(c), `${note}: Brücke bleibt`).toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
      expect(await depth(app), `${note}: ein Rückgängig-Schritt`).toBe(d0 + 1);
      const L = await look();
      const mx = centre(L.deck)[0] - centre(L0.deck)[0];
      expect(Math.abs(mx - (x1 + 40)), `${note}: Platte um ${x1 + 40} m verschoben (${mx.toFixed(2)})`).toBeLessThan(0.3);
      for (const k of ['shadow', 'abut', 'rail']) {
        const s = centre(L[k])[0] - centre(L0[k])[0];
        expect(Math.abs(s - mx), `${note}: ${k} folgt der Platte (${s.toFixed(2)} statt ${mx.toFixed(2)})`).toBeLessThan(0.05);
      }
      expect([L.nDeck, L.nAbut], `${note}: gleich viele Platten und Widerlager`).toEqual([L0.nDeck, L0.nAbut]);
      expect((await featuresAt(app, x1, 15, ['surfaces-b1'])).some((f) => f.kind === 'deck' && f.roadId === 'BR'), `${note}: Platte an der neuen Stelle gezeichnet`).toBeTruthy();
      expect((await featuresAt(app, x0, 15, ['surfaces-b1'])).length, `${note}: alte Stelle leer`).toBe(0);
    }
    // die überquerte Straße bleibt ein Straßenzug, im Gelände gezeichnet
    const net = await getNet(app);
    expect(ptsOf(net, net.corridors.andere), 'andere Straße unverändert').toEqual(ptsOf(before, before.corridors.andere));
    expect((await featuresAt(app, 60, 0, ['surfaces-b1'])).some((f) => f.roadId === 'BR'), 'über der anderen Straße liegt die Brücke').toBeTruthy();
    app.record('BR', ptsOf(net, net.corridors.BR).map((p) => p.map(r2)));
    await healthy(app, expect);
  },
);

// ---------------------------------------------------------------- 4. Ende auf die Brücke ziehen

test(
  'Ende einer Bodenstraße auf die Mitte einer Brücke ziehen: kein T-Knoten; auf das Brückenende (Gelände) gezogen verschmilzt es',
  { project: scene([road('BR', [[-50, 0], [50, 0]], st('bridge', 1, 0, 1)), road('Z', [[10, -45], [10, -18]])]) },
  async ({ app, expect }) => {
    expect(await pick(app, 10, -35), 'Bodenstraße gewählt').toBe('Z');
    let d0 = await depth(app);
    let drop = await dragM(app, [10, -18], [10, 0]);
    let net = await getNet(app);
    const z = net.corridors.Z;
    expect(near(pos(net, z.b), drop, 0.05), `Ende an der Maus, nicht eingerastet ${fmt(pos(net, z.b))}`).toBeTruthy();
    expect(await app.counts(), 'kein Knoten, Brücke nicht geteilt').toEqual({ corridors: 2, nodes: 4, roads: 2 });
    expect(junctionNodes(net, 2), 'kein T-Knoten').toEqual([]);
    expect(spans(net.corridors.BR), 'Brücke ganz').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);
    expect((await features(app, ['ground:surfaces'])).filter((f) => f.node).length, 'keine Kreuzungsfläche').toBe(0);
    await healthy(app, expect, 'Mitte: ');

    // aufs Brückenende (Gelände): rastet ein und verschmilzt mit dem Knoten der Brücke
    d0 = await depth(app);
    drop = await dragM(app, [10, 0], [48.8, 1.2]);
    net = await getNet(app);
    const end = net.corridors.BR.b;
    expect(near(pos(net, end), [50, 0], 1e-6), 'Brückenende bleibt bei (50, 0)').toBeTruthy();
    expect(net.corridors.Z.b, `Ende verschmolzen mit dem Brückenende (Maus ${fmt(drop)})`).toBe(end);
    expect(armsAt(net, end), 'Brückenende mit zwei Armen').toBe(2);
    expect(await app.counts(), 'ein Knoten weniger').toEqual({ corridors: 2, nodes: 3, roads: 2 });
    expect(spans(net.corridors.BR), 'Brücke ganz').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    expect(spans(net.corridors.Z), 'Zufahrt ebenerdig').toEqual([]);
    expect(await depth(app), 'Ziehen und Einrasten: ein Rückgängig-Schritt').toBe(d0 + 1);
    app.record('Z', ptsOf(net, net.corridors.Z).map((p) => p.map(r2)));
    await healthy(app, expect, 'Ende: ');
  },
);

// ---------------------------------------------------------------- 5. Breiten-Griffe

/** linken Breiten-Griff (Außenkante, k = −1) um dy Meter nach außen ziehen */
async function widen(app, expect, dy) {
  const hs = await handles(app, 'width-handles');
  const h = hs.find((x) => x.k === -1);
  expect(!!h && near(h.m, [0, 7.5], 0.3), `Griff der linken Außenkante bei (0, 7,5): ${JSON.stringify(hs.map((x) => [x.k, x.m.map(r2)]))}`).toBeTruthy();
  const d0 = await depth(app);
  await dragM(app, h.m, [h.m[0], h.m[1] + dy]);
  expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);
}
const yExt = (fs) => {
  const b = bbox(fs);
  return b[3] - b[1];
};

test('Breiten-Griff auf einer Brücke: Gehweg breiter, Platte, Brüstung und Widerlager folgen', { project: scene([road('BR', [[-50, 0], [50, 0]], st('bridge', 1, 0, 1))]) }, async ({ app, expect }) => {
  expect(await pick(app, -25, 3), 'Brücke gewählt').toBe('BR');
  const look = async () => {
    const s = (await features(app, ['surfaces-b1'])).filter((f) => f.roadId === 'BR');
    const rail = ofKind(await features(app, ['decor-b1']), 'railing');
    return { strips: yExt(s.filter((f) => f.type && !f.kind)), deck: yExt(ofKind(s, 'deck')), rail: yExt(rail), abut: yExt(ofKind(s, 'abutment')), top: bbox(ofKind(s, 'deck'))[3] };
  };
  const a = await look();
  expect(Math.abs(a.strips - 15), `Streifen 15 m breit (${a.strips.toFixed(2)})`).toBeLessThan(0.05);
  await widen(app, expect, 2);
  const net = await getNet(app);
  const w = net.corridors.BR.cross[0].profile.map((s) => s.width);
  expect(Math.abs(w[0] - 4.5), `Gehweg links 2,5 → ~4,5 m (${w})`).toBeLessThan(0.3);
  expect(w.slice(1), 'übrige Streifen unverändert').toEqual([2, 3, 3, 2, 2.5]);
  expect(spans(net.corridors.BR), 'Brücke bleibt').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
  const total = w.reduce((s, x) => s + x, 0);
  const b = await look();
  expect(Math.abs(b.strips - total), `Streifen ${b.strips.toFixed(2)} m = Breite ${total}`).toBeLessThan(0.05);
  for (const k of ['deck', 'rail', 'abut']) expect(Math.abs(b[k] - a[k] - (total - 15)), `${k} wächst um ${(total - 15).toFixed(2)} m (${a[k].toFixed(2)} → ${b[k].toFixed(2)})`).toBeLessThan(0.05);
  expect(Math.abs(b.top - a.top - (total - 15)), 'Platte wächst nach links (Norden)').toBeLessThan(0.05);
  expect((await featuresAt(app, 25, 7.5 + (total - 15) / 2 + 0.5, ['surfaces-b1'])).some((f) => f.roadId === 'BR'), 'neuer Gehweg in Ebene b1 gezeichnet').toBeTruthy();
  app.record('breite', w);
  await healthy(app, expect);
});

test('Breiten-Griff in einem Tunnel: Gehweg breiter, Tunnelwände und Portale folgen', { project: scene([road('TU', [[-50, 0], [50, 0]], st('tunnel', -1, 0, 1))]) }, async ({ app, expect }) => {
  expect(await tunnelsShown(app), 'Tunnel sichtbar').toBe(true);
  expect(await pick(app, -25, 3), 'Tunnel gewählt').toBe('TU');
  const look = async () => {
    const s = (await features(app, ['surfaces-t'])).filter((f) => f.roadId === 'TU');
    const walls = (await features(app, ['markings-t'])).filter((f) => f.roadId === 'TU' && !f.type);
    const portals = ofKind(await features(app, ['ground:surfaces']), 'portal').filter((f) => f.roadId === 'TU');
    return { strips: yExt(s), walls: yExt(walls), portal: yExt(portals), nPortal: portals.length };
  };
  const a = await look();
  expect(Math.abs(a.strips - 15), `Streifen 15 m breit (${a.strips.toFixed(2)})`).toBeLessThan(0.05);
  expect(a.nPortal, 'Portale an beiden Enden').toBeGreaterThanOrEqual(2);
  await widen(app, expect, 2);
  const net = await getNet(app);
  const w = net.corridors.TU.cross[0].profile.map((s) => s.width);
  expect(Math.abs(w[0] - 4.5), `Gehweg links 2,5 → ~4,5 m (${w})`).toBeLessThan(0.3);
  expect(spans(net.corridors.TU), 'Tunnel bleibt').toEqual([{ kind: 'tunnel', layer: -1, from: 0, to: 1 }]);
  const total = w.reduce((s, x) => s + x, 0);
  const b = await look();
  expect(Math.abs(b.strips - total), `Streifen ${b.strips.toFixed(2)} m = Breite ${total}`).toBeLessThan(0.05);
  for (const k of ['walls', 'portal']) expect(Math.abs(b[k] - a[k] - (total - 15)), `${k} wächst um ${(total - 15).toFixed(2)} m (${a[k].toFixed(2)} → ${b[k].toFixed(2)})`).toBeLessThan(0.05);
  expect(b.nPortal, 'gleich viele Portalteile').toBe(a.nPortal);
  app.record('breite', w);
  await healthy(app, expect);
});

// ---------------------------------------------------------------- 6. Alt: verschieben und lösen

test(
  'Brücken-Straße mit Alt verschieben und Knoten einer Brücke lösen: Bauwerk bleibt erhalten, Nachbarn bleiben liegen',
  {
    project: scene([road('W', [[-80, 0], [-40, 0]]), road('BR', [[-40, 0], [40, 0]], st('bridge', 1, 0, 1)), road('E', [[40, 0], [80, 0]]), road('Q', [[0, -40], [0, 40]])]),
  },
  async ({ app, expect }) => {
    const start = await getNet(app);
    expect(await app.counts(), 'Kette W–Brücke–E, Q darunter').toEqual({ corridors: 4, nodes: 6, roads: 4 });
    expect(armsAt(start, start.corridors.BR.a) === 2 && armsAt(start, start.corridors.BR.b) === 2, 'Brücke an beiden Enden angeschlossen').toBeTruthy();
    const abut = async () => bbox(ofKind((await features(app, ['surfaces-b1'])).filter((f) => f.roadId === 'BR'), 'abutment'));

    // a) Alt + Fläche ziehen: Brücke bekommt eigene Enden, W und E bleiben
    expect(await pick(app, -20, 3), 'Brücke gewählt').toBe('BR');
    let d0 = await depth(app);
    const grab = await M(app, await P(app, -20, 3));
    const drop = await dragM(app, [-20, 3], [-20, 23], { mods: ['Alt'], steps: 20 });
    let net = await getNet(app);
    let c = net.corridors.BR;
    const dy = drop[1] - grab[1];
    expect(c.a !== start.corridors.BR.a && c.b !== start.corridors.BR.b, 'neue Knoten an beiden Enden').toBeTruthy();
    expect(armsAt(net, c.a) === 1 && armsAt(net, c.b) === 1, 'Brückenenden frei').toBeTruthy();
    expect(near(pos(net, c.a), [-40 + drop[0] - grab[0], dy], 0.05) && near(pos(net, c.b), [40 + drop[0] - grab[0], dy], 0.05), `Brücke um ${dy.toFixed(2)} m verschoben ${fmt(pos(net, c.a))} ${fmt(pos(net, c.b))}`).toBeTruthy();
    expect(near(pos(net, net.corridors.W.b), [-40, 0], 1e-6) && near(pos(net, net.corridors.E.a), [40, 0], 1e-6), 'W und E bleiben liegen').toBeTruthy();
    expect(spans(c), 'Brücke bleibt Brücke über die ganze Länge').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    expect(await app.counts(), 'zwei Knoten mehr').toEqual({ corridors: 4, nodes: 8, roads: 4 });
    expect(junctionNodes(net, 2), 'keine Verbindungen mehr').toEqual([]);
    expect(await depth(app), 'Lösen und Verschieben: ein Rückgängig-Schritt').toBe(d0 + 1);
    const ab = await abut();
    expect(Math.abs(centre(ab)[1] - dy) < 0.3 && ab[0] < -39 && ab[2] > 39, `Widerlager an beiden freien Enden der verschobenen Brücke ${JSON.stringify(ab.map(r2))}`).toBeTruthy();
    expect((await featuresAt(app, 0, dy, ['surfaces-b1'])).some((f) => f.kind === 'deck' && f.roadId === 'BR'), 'Platte an der neuen Stelle').toBeTruthy();
    await healthy(app, expect, 'Alt-Verschieben: ');
    await app.undo();
    expect(sorted(await getNet(app)), 'Rückgängig: wieder angeschlossen wie vorher').toEqual(sorted(start));

    // b) Alt + Brückenende ziehen: nur die Brücke löst sich vom Knoten mit E
    expect(await pick(app, -20, 3), 'Brücke wieder gewählt').toBe('BR');
    d0 = await depth(app);
    const drop2 = await dragM(app, [40, 0], [40, 15], { mods: ['Alt'] });
    net = await getNet(app);
    c = net.corridors.BR;
    expect(c.a, 'Anfang bleibt am Knoten mit W').toBe(start.corridors.BR.a);
    expect(armsAt(net, c.a), 'Knoten mit W: zwei Arme').toBe(2);
    expect(c.b !== start.corridors.BR.b && armsAt(net, c.b) === 1, 'Ende gelöst, eigener Knoten').toBeTruthy();
    expect(near(pos(net, c.b), drop2, 0.05), `Ende an der Maus ${fmt(pos(net, c.b))}`).toBeTruthy();
    expect(near(pos(net, net.corridors.E.a), [40, 0], 1e-6) && armsAt(net, net.corridors.E.a) === 1, 'E bleibt liegen, jetzt frei').toBeTruthy();
    expect(spans(c), 'Brücke bleibt').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    expect(await depth(app), 'Lösen und Ziehen: ein Rückgängig-Schritt').toBe(d0 + 1);
    const ab2 = await abut();
    expect(ab2[3] > drop2[1] - 2, `Widerlager am gelösten Ende bei ${fmt(drop2)}: ${JSON.stringify(ab2.map(r2))}`).toBeTruthy();
    app.record('BR', ptsOf(net, c).map((p) => p.map(r2)));
    await healthy(app, expect, 'Alt-Lösen: ');
  },
);

// ---------------------------------------------------------------- 7. „Tunnel zeigen“ aus

test(
  '„Tunnel zeigen“ aus: Klick auf die Stelle des Tunnels wählt die Straße darüber bzw. nichts; Griffe eines gewählten Tunnels bleiben angreifbar',
  { project: scene([road('OB', [[-60, 0], [60, 0]]), road('TU', [[0, -60], [0, 60]], st('tunnel', -1, 0, 1))]) },
  async ({ app, page, expect }) => {
    // Gegenprobe mit sichtbaren Tunneln
    expect(await pick(app, 0, 30), 'sichtbar: Klick wählt den Tunnel').toBe('TU');
    await app.key('Escape');
    await page.click('[data-action=tunnels]');
    await app.settled();
    expect(await tunnelsShown(app), 'Tunnel ausgeblendet').toBe(false);
    expect(await pick(app, 0, 30), 'ausgeblendet: Klick auf den Tunnel wählt nichts').toBe(null);
    expect(await pick(app, 0, -30), 'ausgeblendet: auch südlich nichts').toBe(null);
    expect(await pick(app, 0, 0), 'über dem Tunnel: Straße darüber').toBe('OB');
    expect(await pick(app, 2, 5), 'neben der Mitte: Straße darüber').toBe('OB');
    // das Portal liegt im Gelände und bleibt sichtbar: Klick darauf wählt den Tunnel
    expect(await pick(app, 0, 59.4), 'Portal wählt den Tunnel').toBe('TU');
    await app.key('Escape');

    // gewählter Tunnel bei ausgeblendeten Tunneln: Griffe sichtbar und angreifbar
    await page.locator('#panel ul.list li', { hasText: /^TU/ }).click();
    await jump(app, 0, 0, 17.6);
    expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Tunnel über die Liste gewählt').toBe('TU');
    const vs = await handles(app, 'edit-vertices');
    expect(vs.length, `Griffe gezeichnet ${JSON.stringify(vs.map((v) => v.m.map(r2)))}`).toBe(2);
    let d0 = await depth(app);
    const drop = await dragM(app, [0, 60], [12, 60]);
    let net = await getNet(app);
    expect(near(pos(net, net.corridors.TU.b), drop, 0.05), `Ende des unsichtbaren Tunnels gezogen ${fmt(pos(net, net.corridors.TU.b))}`).toBeTruthy();
    expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);
    expect(spans(net.corridors.TU), 'Tunnel bleibt').toEqual([{ kind: 'tunnel', layer: -1, from: 0, to: 1 }]);
    // Fläche des unsichtbaren Tunnels ist kein Greifbereich: Zug verschiebt nichts
    const before = sorted(await getNet(app));
    d0 = await depth(app);
    const c0 = xy(await app.ev(() => window.__streetlab.map.getCenter().toArray()));
    await dragM(app, [3, 30], [3, 40]);
    expect(sorted(await getNet(app)), 'Zug auf der unsichtbaren Tunnelfläche ändert nichts').toEqual(before);
    expect(await depth(app), 'kein Rückgängig-Schritt').toBe(d0);
    const c1 = xy(await app.ev(() => window.__streetlab.map.getCenter().toArray()));
    expect(Math.abs(c1[1] - c0[1] + 10), `stattdessen wird die Karte verschoben (Mitte ${fmt(c0)} → ${fmt(c1)})`).toBeLessThan(0.5);
    net = await getNet(app);
    expect(junctionNodes(net, 3), 'kein Knoten mit der Straße darüber').toEqual([]);
    app.record('TU', ptsOf(net, net.corridors.TU).map((p) => p.map(r2)));
    await healthy(app, expect);
  },
);

// ---------------------------------------------------------------- 8. Dach

test(
  'Dach (Überdachung): Straße quer darüber zeichnen erzeugt einen ebenerdigen Kreuzungsknoten, Anschluss als T-Knoten; Dach bleibt gezeichnet',
  { project: scene([road('D', [[-50, 0], [50, 0]], st('covered', 0, 0, 1))]) },
  async ({ app, expect }) => {
    const roofs = async () => ofKind(await features(app, ['ground:decor']), 'roof');
    expect((await roofs()).length, 'Dach gezeichnet').toBeGreaterThan(0);
    await app.draw([[0, -40], [0, 40]]);
    let net = await getNet(app);
    const cross = junctionNodes(net, 4);
    expect(cross.length === 1 && near(pos(net, cross[0]), [0, 0], 0.3), `Kreuzung mit vier Armen bei (0, 0) ${JSON.stringify(cross.map((id) => pos(net, id).map(r2)))}`).toBeTruthy();
    expect(await app.counts(), 'beide Straßen geteilt').toEqual({ corridors: 4, nodes: 5, roads: 4 });
    const dParts = Object.values(net.corridors).filter((c) => c.structures);
    expect(dParts.length, 'zwei Teile mit Dach').toBe(2);
    expect(dParts.map(spans), 'jeder Teil ganz überdacht').toEqual([[{ kind: 'covered', layer: 0, from: 0, to: 1 }], [{ kind: 'covered', layer: 0, from: 0, to: 1 }]]);
    expect((await features(app, ['ground:surfaces'])).some((f) => f.node === cross[0]), 'Kreuzungsfläche im Gelände').toBeTruthy();
    let r = await roofs();
    expect(r.some((f) => centre(bbox([f]))[0] < -5) && r.some((f) => centre(bbox([f]))[0] > 5), `Dach auf beiden Seiten der Kreuzung (${r.length} Teile)`).toBeTruthy();

    // Anschluss von Süden auf die Mitte des Dachs: T-Knoten
    await app.draw([[30, -40], [30, 0]]);
    net = await getNet(app);
    const tee = junctionNodes(net, 3).filter((id) => armsAt(net, id) === 3);
    expect(tee.length === 1 && near(pos(net, tee[0]), [30, 0], 0.5), `T-Knoten auf dem Dach bei (30, 0) ${JSON.stringify(tee.map((id) => pos(net, id).map(r2)))}`).toBeTruthy();
    const parts = Object.values(net.corridors).filter((c) => c.structures);
    expect(parts.length, 'drei Teile mit Dach').toBe(3);
    expect(parts.every((c) => spans(c).length === 1 && spans(c)[0].kind === 'covered' && spans(c)[0].from === 0 && spans(c)[0].to === 1), 'alle Teile ganz überdacht').toBeTruthy();
    r = await roofs();
    expect([r.some((f) => centre(bbox([f]))[0] < -5), r.some((f) => { const x = centre(bbox([f]))[0]; return x > 5 && x < 25; }), r.some((f) => centre(bbox([f]))[0] > 35)], 'Dach auf allen drei Teilen').toEqual([true, true, true]);
    app.record('dach', { nodes: Object.keys(net.nodes).length, roofs: r.length });
    await healthy(app, expect);
  },
);

// ---------------------------------------------------------------- 9. Vorher/Nachher 0 %

test(
  'Vorher/Nachher auf 0 %: Klick auf die unsichtbare Straße bzw. Brücke wählt sie weiterhin, Griffe erscheinen, Ziehen wirkt',
  { project: scene([road('G', [[-50, 0], [50, 0]]), road('BR', [[-50, -40], [50, -40]], st('bridge', 1, 0, 1))]) },
  async ({ app, page, expect }) => {
    const slider = fieldOf(page, 'Vorher / Nachher').locator('input[type=range]');
    await setRange(slider, 0);
    await app.settled();
    expect(await app.ev(() => window.__streetlab.map.getPaintProperty('surfaces-b1', 'fill-opacity')), 'Entwurf unsichtbar').toBe(0);
    expect(await pick(app, -20, 2), '0 %: Klick wählt die unsichtbare Straße').toBe('G');
    expect((await handles(app, 'edit-vertices')).length, 'Griffe der Straße sichtbar').toBe(2);
    expect(await pick(app, -20, -38), '0 %: Klick wählt die unsichtbare Brücke').toBe('BR');
    expect(await pick(app, -20, 25), '0 %: Klick ins Leere wählt nichts').toBe(null);
    // Ziehen wirkt auch unsichtbar
    expect(await pick(app, -20, 2), 'Straße wieder gewählt').toBe('G');
    const d0 = await depth(app);
    const drop = await dragM(app, [-20, 2], [-20, 12]);
    const net = await getNet(app);
    const dy = drop[1] - 2;
    expect(near(pos(net, net.corridors.G.a), [-50, dy], 0.1), `Straße verschoben ${fmt(pos(net, net.corridors.G.a))}`).toBeTruthy();
    expect(await depth(app), 'ein Rückgängig-Schritt').toBe(d0 + 1);
    expect(spans(net.corridors.BR), 'Brücke unverändert').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
    // Regler steht in der Projektansicht: Auswahl aufheben, zurück auf 100 %
    await app.key('Escape');
    await setRange(slider, 1);
    await app.settled();
    expect(await app.ev(() => window.__streetlab.map.getPaintProperty('surfaces-b1', 'fill-opacity')), 'wieder sichtbar').toBe(1);
    expect(await pick(app, -20, 12), '100 %: Klick wählt die verschobene Straße').toBe('G');
    app.record('G', ptsOf(net, net.corridors.G).map((p) => p.map(r2)));
    await healthy(app, expect);
  },
);

// ---------------------------------------------------------------- 10. Rückgängig, Wiederholen, Neuladen

test(
  'Jede Operation an Brücke und Tunnel ein Rückgängig-Schritt; Wiederholen und Neuladen behalten Bauwerk und Ebene',
  {
    project: scene([
      road('W', [[-75, 10], [-40, 10]]),
      road('BR', [[-40, 10], [-10, 10], [30, 10], [60, 10]], st('bridge', 2, 0, 3)),
      road('TU', [[-60, -50], [60, -50]], st('tunnel', -2, 0, 1)),
      road('Q', [[0, -80], [0, 60]]),
    ]),
    timeout: 120000,
  },
  async ({ app, expect }) => {
    const initial = await getNet(app);
    const states = [initial];
    const step = async (note, fn) => {
      const d0 = await depth(app);
      await fn();
      expect(await depth(app), `${note}: genau ein Rückgängig-Schritt`).toBe(d0 + 1);
      const net = await getNet(app);
      expect(net.corridors.BR.structures?.map((s) => [s.kind, s.layer]), `${note}: Brücke Ebene 2`).toEqual([['bridge', 2]]);
      expect(net.corridors.TU.structures?.map((s) => [s.kind, s.layer]), `${note}: Tunnel Ebene −2`).toEqual([['tunnel', -2]]);
      expect(junctionNodes(net, 3), `${note}: kein Knoten mit Q`).toEqual([]);
      states.push(net);
    };
    expect(await pick(app, 10, 13), 'Brücke gewählt').toBe('BR');
    await step('Stützpunkt ziehen', () => dragM(app, [-10, 10], [-10, 18]));
    await step('Mittelgriff', () => dragM(app, [45, 10], [45, 16]));
    expect((await getNet(app)).corridors.BR.shape.length, 'Stützpunkt eingefügt').toBe(3);
    await step('Rechtsklick', () => clickM(app, 45, 16, { button: 'right' }));
    expect((await getNet(app)).corridors.BR.shape.length, 'Stützpunkt entfernt').toBe(2);
    await step('Straße verschieben', () => dragM(app, [12, 13], [12, 21], { steps: 16 }));
    expect(await pick(app, -30, -47), 'Tunnel gewählt').toBe('TU');
    await step('Breite im Tunnel', async () => {
      const h = (await handles(app, 'width-handles')).find((x) => x.k === -1);
      await dragM(app, h.m, [h.m[0], h.m[1] + 1.5]);
    });
    expect(await pick(app, 10, 21), 'Brücke wieder gewählt').toBe('BR');
    const net5 = await getNet(app);
    const joint = pos(net5, net5.corridors.BR.a);
    await step('Alt-Lösen am Ende', () => dragM(app, joint, [joint[0] - 5, joint[1] + 8], { mods: ['Alt'] }));
    const final = await getNet(app);
    expect(armsAt(final, final.corridors.W.b), 'W gelöst').toBe(1);
    expect(final.corridors.TU.cross[0].profile[0].width, 'Tunnel-Gehweg breiter').toBeGreaterThan(3.5);

    await app.key('Escape');
    for (let k = states.length - 2; k >= 0; k--) {
      await app.undo();
      expect(sorted(await getNet(app)), `Rückgängig bis Schritt ${k}`).toEqual(sorted(states[k]));
    }
    expect(await depth(app), 'alles rückgängig').toBe(0);
    for (let k = 1; k < states.length; k++) {
      await app.redo();
      expect(sorted(await getNet(app)), `Wiederholen Schritt ${k}`).toEqual(sorted(states[k]));
    }
    const doc = await app.project();
    await app.reload();
    expect(await app.project(), 'Neuladen behält den Stand').toEqual(doc);
    const net = await getNet(app);
    expect(spans(net.corridors.BR).map((s) => [s.kind, s.layer]), 'nach Neuladen: Brücke Ebene 2').toEqual([['bridge', 2]]);
    expect(spans(net.corridors.TU).map((s) => [s.kind, s.layer]), 'nach Neuladen: Tunnel Ebene −2').toEqual([['tunnel', -2]]);
    const b2 = (await features(app, ['surfaces-b2'])).filter((f) => f.roadId === 'BR');
    expect(ofKind(b2, 'deck').length > 0 && b2.every((f) => f.lv === 2), 'Brücke in Quelle b2 mit Ebene 2').toBeTruthy();
    const t = (await features(app, ['surfaces-t'])).filter((f) => f.roadId === 'TU');
    expect(t.length > 0 && t.every((f) => f.lv === -2), 'Tunnel in Quelle t mit Ebene −2').toBeTruthy();
    expect((await features(app, ['surfaces-b1'])).length, 'nichts in b1').toBe(0);
    app.record('final', { BR: ptsOf(net, net.corridors.BR).map((p) => p.map(r2)), TU: net.corridors.TU.cross[0].profile.map((s) => s.width) });
    await healthy(app, expect);
  },
);
