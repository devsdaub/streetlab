// Kurven-Werkzeug (K): Bögen tangential, Richtung, Fang, Ende, Vorlage, Ebene, Rückgängig.
import { test } from './lib.mjs';

// ---------------------------------------------------------------- Hilfen

const DEG = 180 / Math.PI;
const ang = (p, q) => Math.atan2(q[1] - p[1], q[0] - p[0]) * DEG;
/** Winkel auf −180…180° */
const wrap = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
const angDiff = (a, b) => Math.abs(wrap(a - b));
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const near = (p, q, tol) => dist(p, q) <= tol;

/** Tangente am Anfang: gleichmäßige Bogenteilung, Sehne um halben Schritt verdreht */
function startTangent(pts) {
  const a0 = ang(pts[0], pts[1]);
  if (pts.length < 3) return a0;
  return wrap(a0 - wrap(ang(pts[1], pts[2]) - a0) / 2);
}
/** Tangente am Ende (in Fahrtrichtung) */
const endTangent = (pts) => wrap(startTangent([...pts].reverse()) + 180);

/** Umkreisradius durch drei Punkte */
function circumR(a, b, c) {
  const ab = dist(a, b), bc = dist(b, c), ca = dist(c, a);
  const area2 = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  return area2 < 1e-9 ? Infinity : (ab * bc * ca) / (2 * area2);
}
/** Radius und Bogenlänge eines Kreisbogen-Linienzugs */
function arcOf(pts) {
  const R = circumR(pts[0], pts[Math.floor(pts.length / 2)], pts.at(-1));
  const sweep = angDiff(endTangent(pts), startTangent(pts)) / DEG;
  return { R, length: Number.isFinite(R) ? R * sweep : dist(pts[0], pts.at(-1)), sweep: sweep * DEG };
}
/** größte Abweichung von der Geraden Anfang–Ende */
function maxOffLine(pts) {
  const [a, b] = [pts[0], pts.at(-1)];
  const l = dist(a, b);
  return Math.max(...pts.map((p) => Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / l));
}

/** Beschriftung am Cursor: Text und ob sichtbar */
const labelOf = (app) =>
  app.ev(() => {
    const l = window.__streetlab.editor.label;
    const r = l.getBoundingClientRect();
    return { text: l.textContent, shown: getComputedStyle(l).display !== 'none' && r.width > 0 };
  });
/** „N m · r R m · ∠ x°“ zerlegen */
function parseLabel(text) {
  const m = /^(\d+) m · (?:r (\d+) m|(gerade))(?: · ∠ (\d+)°)?$/.exec(text);
  if (!m) return null;
  return { length: +m[1], radius: m[2] ? +m[2] : null, straight: !!m[3], angle: m[4] !== undefined ? +m[4] : null };
}
/** Vorschau-Straße (Punkte in Metern, Bauwerke, Querschnitt) */
const draft = (app) =>
  app
    .ev(() => {
      const r = window.__streetlab.editor.draftRoad();
      return r ? JSON.parse(JSON.stringify(r)) : null;
    })
    .then((r) => (r ? { ...r, points: r.points.map(app.xy) } : null));
/** sichtbare Vorschau-Elemente in der Karte */
const drawnDraft = (app) =>
  app.ev(() => {
    const map = window.__streetlab.map;
    const surf = map.queryRenderedFeatures({ layers: ['draft-surfaces'] });
    return { surfaces: surf.length, line: map.queryRenderedFeatures({ layers: ['draft-line'] }).length, lv: [...new Set(surf.map((f) => f.properties.lv ?? 0))].sort() };
  });
/** blau umrandete Zielstraße */
const outlined = (app) => app.ev(() => window.__streetlab.map.queryRenderedFeatures({ layers: ['draft-affected-line'] }).length);
/** Netz in Metern: Straßenzüge mit Knoten-IDs und Punkten */
const netState = (app) =>
  app
    .ev(() => {
      const S = window.__streetlab;
      const net = S.store.project.net;
      return {
        corridors: Object.values(net.corridors).map((c) => ({ id: c.id, a: c.a, b: c.b, pts: S.net.corridorPoints(net, c), profile: c.cross[0].profile.map((s) => [s.type, s.width]), structures: c.structures ?? null })),
        nodes: Object.values(net.nodes).map((n) => ({ id: n.id, pos: n.pos, arms: S.net.armsAt(net, n.id).length })),
      };
    })
    .then((s) => ({ corridors: s.corridors.map((c) => ({ ...c, pts: c.pts.map(app.xy) })), nodes: s.nodes.map((n) => ({ ...n, pos: app.xy(n.pos) })) }));
const nodeNear = (s, p, tol = 0.5) => s.nodes.filter((n) => near(n.pos, p, tol));
/** Abstand eines Punkts zur Geraden durch a und b */
const offLine = (p, a, b) => Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / dist(a, b);
/** neuer Straßenzug gegenüber einem früheren Stand */
const added = (before, after) => after.corridors.filter((c) => !before.corridors.some((b) => b.id === c.id));

/** Werkzeug K, freier Anfang, Richtung per 2. Klick */
async function startFree(app, a, b) {
  await app.tool('curve');
  await app.click(...a);
  await app.click(...b);
  await app.settled();
}
/** zum Ziel fahren, warten, Beschriftung lesen */
async function hover(app, p) {
  await app.move(...p);
  await app.settled();
  return labelOf(app);
}
/** Bogen bis p setzen, Beschriftung davor zurückgeben */
async function arcTo(app, p) {
  const label = await hover(app, p);
  await app.click(...p);
  await app.settled();
  return label;
}

// ---------------------------------------------------------------- Tests

test('Kurve: K schaltet ein, Hinweis mit Vorlage und Ebene, kein Doppelklick-Zoom', async ({ page, app, expect }) => {
  await app.key('k');
  expect(await app.mode(), 'nach K').toBe('curve');
  const btn = page.locator('[data-tool="curve"]');
  expect(await btn.getAttribute('aria-pressed'), 'Dock-Knopf gedrückt').toBe('true');
  const hint = page.locator('.mode-hint');
  expect(await hint.evaluate((e) => e.classList.contains('show')), 'Hinweis sichtbar').toBe(true);
  expect(await hint.getAttribute('data-mode')).toBe('curve');
  expect(await hint.locator('.mh-text b').innerText(), 'Werkzeugname').toBe('Kurve');
  expect(await hint.locator('.mh-text span').innerText(), 'Kurzbeschreibung').toContain('tangential');
  const preset = hint.locator('[data-action="draw-preset"]');
  expect(await preset.isVisible(), 'Vorlagen-Knopf').toBe(true);
  expect(await preset.innerText(), 'Vorlage voreingestellt').toContain('Wohnstraße, beidseitig Parken');
  const level = hint.locator('select[data-action="draw-level"]');
  expect(await level.isVisible(), 'Ebenen-Auswahl').toBe(true);
  expect(await level.inputValue(), 'Ebene voreingestellt').toBe('ground');
  expect(await level.locator('option').evaluateAll((os) => os.map((o) => o.value)), 'Ebenen').toEqual(['ground', 'bridge', 'tunnel']);
  expect(await app.ev(() => window.__streetlab.map.doubleClickZoom.isEnabled()), 'Doppelklick-Zoom').toBe(false);
  expect(await app.ev(() => window.__streetlab.map.getCanvas().style.cursor), 'Fadenkreuz').toBe('crosshair');
  await app.screenshot('hinweis');

  // Doppelklick in der Karte zoomt nicht, beendet nur
  const zoom = await app.ev(() => window.__streetlab.map.getZoom());
  const p = await app.px(20, 20);
  await page.mouse.dblclick(p.x, p.y);
  await app.settled();
  expect(await app.ev(() => window.__streetlab.map.getZoom()), 'Zoom nach Doppelklick').toBe(zoom);
  expect(await app.mode(), 'Doppelklick beendet').toBe('select');
  expect((await app.counts()).corridors, 'keine Straße').toBe(0);

  // K erneut schaltet aus, Dock-Knopf schaltet ein
  await app.key('k');
  expect(await app.mode()).toBe('curve');
  await app.key('k');
  expect(await app.mode(), 'K schaltet aus').toBe('select');
  expect(await app.ev(() => window.__streetlab.map.doubleClickZoom.isEnabled()), 'Doppelklick-Zoom wieder an').toBe(true);
  expect(await hint.evaluate((e) => e.classList.contains('show')), 'Hinweis weg').toBe(false);
  await app.tool('curve', { via: 'click' });
  expect(await btn.getAttribute('aria-pressed'), 'per Dock').toBe('true');
  await hint.locator('[data-action="exit-tool"]').click();
  await app.settled();
  expect(await app.mode(), 'Beenden-Knopf').toBe('select');
  await app.expectHealthy();
});

test('Kurve: Start am freien Straßenende läuft tangential heraus', async ({ app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  const before = await netState(app);
  const endNode = nodeNear(before, [0, 0])[0];
  expect(endNode?.arms, 'freies Ende').toBe(1);
  await app.tool('curve');
  await app.click(0, 0);
  await app.settled();
  expect((await app.counts()).corridors, '1. Klick legt nichts an').toBe(1);

  // Maus seitlich: Bogen-Vorschau mit Länge und Radius
  const label = await hover(app, [40, 20]);
  expect(label.shown, 'Beschriftung sichtbar').toBe(true);
  const L = parseLabel(label.text);
  expect(L, `Beschriftung „${label.text}“`).toBeTruthy();
  expect(L.radius, 'Radius in der Beschriftung').toBeTruthy();
  expect(L.angle, 'kein Winkel im Freien').toBe(null);
  const prev = await draft(app);
  expect(prev?.points.length, 'Vorschau ist ein Bogen').toBeGreaterThanOrEqual(3);
  expect(angDiff(startTangent(prev.points), 0), 'Vorschau tangential').toBeLessThan(2);
  const shown = await drawnDraft(app);
  expect(shown.surfaces, 'Vorschau-Flächen gezeichnet').toBeGreaterThan(0);
  expect(shown.line, 'Vorschau-Linie gezeichnet').toBeGreaterThan(0);
  await app.screenshot('vorschau');

  await app.click(40, 20);
  await app.settled();
  const after = await netState(app);
  const [arc] = added(before, after);
  expect(after.corridors, 'eine neue Straße').toHaveLength(2);
  expect(arc.pts.length, 'Punkte im Bogen').toBeGreaterThanOrEqual(3);
  expect(arc.a, 'Start = Endknoten der Bestandsstraße').toBe(endNode.id);
  expect(after.nodes.find((n) => n.id === endNode.id).arms, 'Knoten jetzt mit 2 Armen').toBe(2);
  expect(angDiff(startTangent(arc.pts), 0), 'Anfangsrichtung zur Bestandsstraße (°)').toBeLessThan(2);
  expect(near(arc.pts.at(-1), [40, 20], 0.6), `Ende am Klick ${JSON.stringify(arc.pts.at(-1))}`).toBeTruthy();
  // Beschriftung passt zum entstandenen Bogen
  const g = arcOf(arc.pts);
  expect(Math.abs(L.radius - g.R), `Radius ${L.radius} ~ ${g.R.toFixed(1)}`).toBeLessThanOrEqual(1);
  expect(Math.abs(L.length - g.length), `Länge ${L.length} ~ ${g.length.toFixed(1)}`).toBeLessThanOrEqual(1);
  // Vorschau = Ergebnis
  expect(prev.points.length, 'Vorschau-Punkte = Bogen-Punkte').toBe(arc.pts.length);
  expect(Math.max(...prev.points.map((p, i) => dist(p, arc.pts[i]))), 'Vorschau deckt sich mit dem Bogen').toBeLessThan(0.05);
  // nach dem Klick: Vorschau leer, Werkzeug bleibt
  expect(await app.mode()).toBe('curve');
  expect(await draft(app), 'Vorschau nach dem Klick').toBe(null);
  expect((await labelOf(app)).shown, 'Beschriftung nach dem Klick').toBe(false);
  app.record('label', label.text);
  await app.expectHealthy();
});

test('Kurve: Start im Freien – Anfang, Richtung, Bogen', async ({ app, expect }) => {
  await app.tool('curve');
  expect((await hover(app, [0, 0])).shown, 'vor dem 1. Klick keine Beschriftung').toBe(false);
  await app.click(0, 0);
  await app.settled();
  expect((await app.counts()).corridors, 'nach 1. Klick').toBe(0);
  const l1 = await hover(app, [20, -10]);
  expect(l1, 'Hinweis zur Richtung').toEqual({ text: 'Klick legt die Anfangsrichtung fest', shown: true });
  const d1 = await draft(app);
  expect(d1?.points.length, 'Richtungs-Vorschau gerade').toBe(2);
  expect(near(d1.points[0], [0, 0], 0.6), 'Vorschau ab dem Anfang').toBeTruthy();

  await app.click(20, -10);
  await app.settled();
  expect((await app.counts()).corridors, 'nach 2. Klick noch keine Straße').toBe(0);
  const l2 = await hover(app, [50, 10]);
  expect(parseLabel(l2.text)?.radius, `Bogen-Beschriftung „${l2.text}“`).toBeTruthy();
  await app.click(50, 10);
  await app.settled();
  const s = await netState(app);
  expect(s.corridors, '3. Klick erzeugt den Bogen').toHaveLength(1);
  const [arc] = s.corridors;
  expect(arc.pts.length).toBeGreaterThanOrEqual(3);
  expect(near(arc.pts[0], [0, 0], 0.6), `Anfang ${JSON.stringify(arc.pts[0])}`).toBeTruthy();
  expect(near(arc.pts.at(-1), [50, 10], 0.6), `Ende ${JSON.stringify(arc.pts.at(-1))}`).toBeTruthy();
  expect(angDiff(startTangent(arc.pts), ang([0, 0], [20, -10])), 'Anfangsrichtung = 2. Klick').toBeLessThan(2);
  expect(s.nodes.map((n) => n.arms).sort(), 'zwei freie Enden').toEqual([1, 1]);
  app.record('label', l2.text);
  await app.expectHealthy();
});

test('Kurve: 2. Klick unter 1 m vom Anfang wird ignoriert', async ({ app, expect }) => {
  await app.tool('curve');
  await app.click(0, 0);
  await app.click(0, 0.6);
  await app.settled();
  expect((await app.counts()).corridors).toBe(0);
  // Richtung noch offen: Hinweis statt Bogen (Norden würde hier keinen Bogen erlauben)
  expect(await hover(app, [30, 5]), 'Richtung weiter offen').toEqual({ text: 'Klick legt die Anfangsrichtung fest', shown: true });
  await app.click(30, 5);
  await arcTo(app, [60, 20]);
  const [arc] = (await netState(app)).corridors;
  expect(arc, 'Bogen entstanden').toBeTruthy();
  expect(near(arc.pts[0], [0, 0], 0.6), 'Anfang unverändert').toBeTruthy();
  expect(angDiff(startTangent(arc.pts), ang([0, 0], [30, 5])), 'Richtung aus dem gültigen Klick').toBeLessThan(2);
  await app.expectHealthy();
});

test('Kurve: weiterbauen – drei Bögen stetig über Knoten mit 2 Armen', async ({ app, expect }) => {
  await startFree(app, [-60, -20], [-40, -20]);
  const targets = [[-20, -10], [20, 20], [60, 40]];
  const labels = [];
  for (const p of targets) labels.push((await arcTo(app, p)).text);
  const s = await netState(app);
  expect(s.corridors, 'drei Straßenzüge').toHaveLength(3);
  // in Reihenfolge verketten
  const chain = [s.corridors.find((c) => near(c.pts[0], [-60, -20], 0.6))];
  for (let i = 1; i < 3; i++) chain.push(s.corridors.find((c) => c.a === chain[i - 1]?.b));
  expect(chain.every(Boolean), 'Bögen hängen aneinander').toBe(true);
  chain.forEach((c, i) => expect(near(c.pts.at(-1), targets[i], 0.6), `Ende Bogen ${i + 1}`).toBeTruthy());
  for (let i = 0; i < 2; i++) {
    const node = s.nodes.find((n) => n.id === chain[i].b);
    expect(node.arms, `Knoten ${i + 1} mit 2 Armen`).toBe(2);
    const jump = angDiff(endTangent(chain[i].pts), startTangent(chain[i + 1].pts));
    expect(jump, `Knick am Knoten ${i + 1} (°)`).toBeLessThan(2);
  }
  expect(angDiff(startTangent(chain[0].pts), 0), 'erster Bogen in Klickrichtung').toBeLessThan(2);
  expect(s.nodes.filter((n) => n.arms === 1), 'zwei freie Enden').toHaveLength(2);
  // S-Kurve: dritter Bogen biegt anders herum
  const turn = (c) => wrap(endTangent(c.pts) - startTangent(c.pts));
  expect(turn(chain[0]) > 0 && turn(chain[1]) > 0 && turn(chain[2]) < 0, `Drehsinn ${chain.map(turn).map((x) => x.toFixed(1))}`).toBe(true);
  labels.forEach((l, i) => app.record(`label${i}`, l));
  await app.expectHealthy();
});

test('Kurve: Ziel genau geradeaus ergibt eine gerade Straße', async ({ app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.tool('curve');
  await app.click(0, 0);
  const label = await arcTo(app, [40, 0]);
  const L = parseLabel(label.text);
  expect(L?.straight, `Beschriftung „${label.text}“`).toBe(true);
  expect(L.length, 'Länge').toBe(40);
  const s = await netState(app);
  const arc = s.corridors.find((c) => near(c.pts[0], [0, 0], 0.6));
  expect(arc.pts, 'gerade Straße ohne Zwischenpunkte').toHaveLength(2);
  expect(maxOffLine([[-60, 0], ...arc.pts]), 'in Verlängerung der Bestandsstraße').toBeLessThan(0.05);
  expect(nodeNear(s, [0, 0])[0].arms, 'Übergang mit 2 Armen').toBe(2);
  app.record('label', label.text);
  await app.expectHealthy();
});

test('Kurve: Ende auf bestehender Straße zeigt Winkel und ergibt T-Knoten', async ({ app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.draw([[40, -40], [40, 50]]);
  const before = await netState(app);
  await app.tool('curve');
  await app.click(0, 0);
  const label = await hover(app, [40, 15]);
  const L = parseLabel(label.text);
  expect(L?.angle, `Winkel in „${label.text}“`).not.toBe(null);
  expect(await outlined(app), 'Zielstraße blau umrandet').toBeGreaterThan(0);
  await app.screenshot('winkel');
  await app.click(40, 15);
  await app.settled();
  const s = await netState(app);
  const t = s.nodes.filter((n) => n.arms === 3);
  expect(t, 'ein T-Knoten').toHaveLength(1);
  const q = before.corridors.find((c) => near(c.pts[0], [40, -40], 0.6)).pts;
  expect(offLine(t[0].pos, q[0], q.at(-1)), 'T-Knoten auf der Querstraße').toBeLessThan(0.05);
  expect(Math.abs(t[0].pos[1] - 15), 'T-Knoten am Klick').toBeLessThan(0.6);
  expect(s.corridors, 'Querstraße geteilt').toHaveLength(before.corridors.length + 2);
  const arc = s.corridors.find((c) => near(c.pts[0], [0, 0], 0.6) && c.b === t[0].id);
  expect(arc, 'Bogen endet im T-Knoten').toBeTruthy();
  const real = 90 - angDiff(endTangent(arc.pts), 0) ;
  expect(Math.abs(L.angle - Math.abs(real)), `Winkel ${L.angle}° ~ ${real.toFixed(1)}°`).toBeLessThanOrEqual(1);
  app.record('label', label.text);
  await app.expectHealthy();
});

test('Kurve: Start an Knoten mit 2 oder mehr Armen ohne Tangente', async ({ app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.draw([[0, 0], [0, 40]]);
  expect(nodeNear(await netState(app), [0, 0])[0].arms, 'Knoten mit 2 Armen').toBe(2);
  await app.tool('curve');
  await app.click(0, 0);
  expect(await hover(app, [30, -20]), 'Richtung wird abgefragt').toEqual({ text: 'Klick legt die Anfangsrichtung fest', shown: true });
  await app.click(30, -20);
  await arcTo(app, [60, -30]);
  let s = await netState(app);
  let arc = s.corridors.find((c) => near(c.pts.at(-1), [60, -30], 0.6));
  expect(arc, 'Bogen entstanden').toBeTruthy();
  expect(angDiff(startTangent(arc.pts), ang([0, 0], [30, -20])), 'Richtung aus dem 2. Klick').toBeLessThan(2);
  expect(nodeNear(s, [0, 0])[0].arms, 'Knoten jetzt mit 3 Armen').toBe(3);

  // Kreuzung mit 4 Armen
  await app.key('Escape');
  await app.draw([[-90, 50], [-10, 50]]);
  await app.draw([[-50, 20], [-50, 80]]);
  expect(nodeNear(await netState(app), [-50, 50])[0]?.arms, 'Kreuzung mit 4 Armen').toBe(4);
  await app.tool('curve');
  await app.click(-50, 50);
  expect(await hover(app, [-30, 70]), 'auch an der Kreuzung').toEqual({ text: 'Klick legt die Anfangsrichtung fest', shown: true });
  await app.click(-30, 70);
  await arcTo(app, [-25, 78]);
  s = await netState(app);
  arc = s.corridors.find((c) => near(c.pts.at(-1), [-25, 78], 0.6));
  expect(arc, 'Bogen an der Kreuzung').toBeTruthy();
  expect(angDiff(startTangent(arc.pts), 45), 'Richtung 45°').toBeLessThan(2);
  expect(nodeNear(s, [-50, 50])[0].arms, 'Kreuzung jetzt mit 5 Armen').toBe(5);
  await app.expectHealthy();
});

test('Kurve: Enter beendet ohne zusätzliche Straße', async ({ page, app, expect }) => {
  await startFree(app, [-40, 0], [-20, 0]);
  await arcTo(app, [10, 15]);
  await hover(app, [40, 40]);
  expect(await draft(app), 'Vorschau des nächsten Bogens').toBeTruthy();
  await page.keyboard.press('Enter');
  await app.settled();
  expect(await app.mode(), 'nach Enter').toBe('select');
  expect((await app.counts()).corridors, 'nur der gesetzte Bogen').toBe(1);
  expect(await draft(app), 'Vorschau weg').toBe(null);
  expect((await drawnDraft(app)).surfaces, 'keine Vorschau-Flächen').toBe(0);
  expect((await labelOf(app)).shown, 'Beschriftung weg').toBe(false);
  expect(await app.ev(() => window.__streetlab.map.doubleClickZoom.isEnabled()), 'Doppelklick-Zoom wieder an').toBe(true);
  await app.expectHealthy();
});

test('Kurve: Doppelklick beendet ohne zusätzliche Straße', async ({ page, app, expect }) => {
  await startFree(app, [-40, 0], [-20, 0]);
  await arcTo(app, [10, 15]);
  // Doppelklick auf dem Ende des letzten Bogens: kein weiterer Straßenzug
  let p = await app.px(10, 15);
  await page.mouse.dblclick(p.x, p.y);
  await app.settled();
  expect(await app.mode(), 'nach Doppelklick').toBe('select');
  expect((await app.counts()).corridors, 'kein Bogen der Länge 0').toBe(1);

  // Doppelklick auf ein neues Ziel: wie beim Zeichnen genau ein letzter Bogen, kein zweiter
  await startFree(app, [-40, -40], [-20, -40]);
  await app.move(10, -25);
  p = await app.px(10, -25);
  await page.mouse.dblclick(p.x, p.y);
  await app.settled();
  expect(await app.mode()).toBe('select');
  const s = await netState(app);
  expect(s.corridors, 'genau ein weiterer Bogen').toHaveLength(2);
  expect(s.corridors.every((c) => dist(c.pts[0], c.pts.at(-1)) > 1), 'keine entartete Straße').toBe(true);
  await app.expectHealthy();
});

test('Kurve: Esc verwirft den angefangenen Bogen', async ({ page, app, expect }) => {
  await startFree(app, [-40, 0], [-20, 0]);
  await arcTo(app, [10, 15]);
  await hover(app, [40, 40]);
  expect((await drawnDraft(app)).surfaces, 'Vorschau sichtbar').toBeGreaterThan(0);
  expect((await labelOf(app)).shown).toBe(true);
  await page.keyboard.press('Escape');
  await app.settled();
  expect(await app.mode(), 'nach Esc').toBe('select');
  expect((await app.counts()).corridors, 'gesetzter Bogen bleibt, angefangener verworfen').toBe(1);
  expect(await draft(app)).toBe(null);
  expect((await drawnDraft(app)).surfaces, 'Vorschau-Flächen weg').toBe(0);
  expect((await labelOf(app)).shown, 'Beschriftung weg').toBe(false);
  // neu ansetzen: kein Weiterbauen vom alten Ende
  await app.tool('curve');
  expect((await hover(app, [40, 40])).shown, 'ohne Anfang keine Beschriftung').toBe(false);
  await app.click(40, 40);
  expect(await hover(app, [60, 40]), 'neuer Anfang fragt Richtung ab').toEqual({ text: 'Klick legt die Anfangsrichtung fest', shown: true });
  await page.keyboard.press('Escape');
  await app.settled();
  expect((await app.counts()).corridors, 'Esc ohne Bogen').toBe(1);
  await app.expectHealthy();
});

test('Kurve: Fang am Straßenende, Alt und G wie beim Zeichnen', async ({ page, app, expect }) => {
  await app.draw([[30, -40], [30, -10]]);
  await app.draw([[30, 40], [30, 10]]);
  await app.draw([[30, 75], [30, 50]]);
  const s0 = await netState(app);
  const endA = nodeNear(s0, [30, -10])[0], endB = nodeNear(s0, [30, 10])[0], endC = nodeNear(s0, [30, 50])[0];

  // Ziele kurz vor den Enden: der Bogen kreuzt die Straßen nicht
  // Fang: neben dem Ende → rastet auf den Knoten ein, Zielstraße umrandet
  await startFree(app, [-40, 0], [-20, 0]);
  await hover(app, [28.5, -8.5]);
  expect(await outlined(app), 'Zielstraße umrandet').toBeGreaterThan(0);
  const pv = await draft(app);
  expect(near(pv.points.at(-1), endA.pos, 0.05), `Vorschau rastet ein ${JSON.stringify(pv.points.at(-1))}`).toBeTruthy();
  await app.click(28.5, -8.5);
  await app.settled();
  let s = await netState(app);
  expect(s.nodes.find((n) => n.id === endA.id).arms, 'am Ende angeschlossen').toBe(2);
  expect(s.nodes, 'kein neuer Endknoten').toHaveLength(s0.nodes.length + 1);
  await app.key('Escape');

  // Alt: frei, kein Anschluss
  await startFree(app, [-40, 20], [-20, 20]);
  await page.keyboard.down('Alt');
  await hover(app, [28.5, 8.5]);
  expect(await outlined(app), 'mit Alt keine Umrandung').toBe(0);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await app.settled();
  s = await netState(app);
  expect(s.nodes.find((n) => n.id === endB.id).arms, 'mit Alt nicht angeschlossen').toBe(1);
  const free = s.corridors.find((c) => near(c.pts[0], [-40, 20], 0.6));
  expect(near(free.pts.at(-1), [28.5, 8.5], 0.6), `Ende an der Maus ${JSON.stringify(free.pts.at(-1))}`).toBeTruthy();
  expect(dist(free.pts.at(-1), endB.pos), 'nicht aufs Ende gezogen').toBeGreaterThan(1);
  expect(s.nodes.find((n) => n.id === free.b).arms, 'eigener freier Endknoten').toBe(1);
  await app.key('Escape');

  // G: Fang aus; Alt fängt dann
  await app.key('g');
  expect(await page.locator('[data-action="snapping"]').getAttribute('aria-pressed'), 'Fang aus').toBe('false');
  await startFree(app, [-40, 60], [-20, 60]);
  await hover(app, [28.5, 48.5]);
  expect(await outlined(app), 'Fang aus: keine Umrandung').toBe(0);
  await page.keyboard.down('Alt');
  await hover(app, [28.5, 48.4]);
  expect(await outlined(app), 'Fang aus + Alt: Umrandung').toBeGreaterThan(0);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await app.settled();
  s = await netState(app);
  expect(s.nodes.find((n) => n.id === endC.id).arms, 'Fang aus + Alt: angeschlossen').toBe(2);
  await app.key('g');
  await app.expectHealthy();
});

test('Kurve: Bogen über eine Straße erzeugt eine Kreuzung', async ({ app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.draw([[30, -50], [30, 50]]);
  const q = (await netState(app)).corridors.find((c) => near(c.pts[0], [30, -50], 0.6)).pts;
  await app.tool('curve');
  await app.click(0, 0);
  const label = await hover(app, [60, 30]);
  const pv = await draft(app);
  await app.click(60, 30);
  await app.settled();
  const s = await netState(app);
  const cross = s.nodes.filter((n) => n.arms === 4);
  expect(cross, 'eine Kreuzung').toHaveLength(1);
  expect(offLine(cross[0].pos, q[0], q.at(-1)), 'auf der Querstraße').toBeLessThan(0.05);
  // Kreuzung liegt auf dem Bogen der Vorschau
  const onArc = Math.min(...pv.points.slice(1).map((p, i) => offLine(cross[0].pos, pv.points[i], p) + (dist(cross[0].pos, p) + dist(cross[0].pos, pv.points[i]) > dist(p, pv.points[i]) + 0.1 ? 99 : 0)));
  expect(onArc, 'Kreuzung auf dem Bogen').toBeLessThan(0.05);
  app.record('label', label.text);
  const parts = s.corridors.filter((c) => c.a === cross[0].id || c.b === cross[0].id);
  expect(parts, 'vier Arme').toHaveLength(4);
  expect(s.corridors, 'Bestand 1 + Querstraße 2 + Bogen 2').toHaveLength(5);
  const first = s.corridors.find((c) => near(c.pts[0], [0, 0], 0.6) && c.b === cross[0].id);
  const second = s.corridors.find((c) => c.a === cross[0].id && near(c.pts.at(-1), [60, 30], 0.6));
  expect(!!first && !!second, 'Bogen an der Kreuzung geteilt').toBe(true);
  // geteiltes Bogenstück: beide Teile liegen auf derselben Sehne
  expect(angDiff(ang(first.pts.at(-2), first.pts.at(-1)), ang(second.pts[0], second.pts[1])), 'Bogen läuft ohne Knick durch').toBeLessThan(0.1);
  await app.expectHealthy();
});

test('Kurve: unmögliches Ziel legt nichts an', async ({ page, app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.tool('curve');
  await app.click(0, 0);
  const n0 = await app.counts();
  const tries = [
    ['hinter dem Anfang', [-30, 25], false],
    ['quer (90°)', [0, 30], false],
    ['schräg zurück', [-1, 30], false],
    ['auf dem Anfang', [0, 0], false],
    ['zu kurz (Alt)', [0.5, 0], true],
  ];
  for (const [what, p, alt] of tries) {
    if (alt) await page.keyboard.down('Alt');
    const l = await hover(app, p);
    expect(l.shown && /m · /.test(l.text), `${what}: keine Bogen-Beschriftung (${l.text})`).toBe(false);
    await app.click(...p);
    if (alt) await page.keyboard.up('Alt');
    await app.settled();
    expect(await app.counts(), `${what}: keine Straße`).toEqual(n0);
    expect(await app.mode(), `${what}: Werkzeug bleibt`).toBe('curve');
  }
  // danach geht es normal weiter, Anfang unverändert
  await arcTo(app, [40, 20]);
  const s = await netState(app);
  expect(s.corridors, 'gültiger Bogen danach').toHaveLength(2);
  const arc = s.corridors.find((c) => near(c.pts.at(-1), [40, 20], 0.6));
  expect(near(arc.pts[0], [0, 0], 0.05) && angDiff(startTangent(arc.pts), 0) < 2, 'vom alten Anfang tangential').toBe(true);
  await app.expectHealthy();
});

test('Kurve: unmögliches Ziel zeigt keine Straßen-Vorschau', async ({ app, expect }) => {
  await app.draw([[-60, 0], [0, 0]]);
  await app.tool('curve');
  await app.click(0, 0);
  await hover(app, [-1, 30]);
  // Klick legt hier nichts an – die Vorschau darf keine Straße versprechen
  expect(await draft(app), 'Vorschau-Straße zum unerreichbaren Ziel').toBe(null);
  expect((await drawnDraft(app)).surfaces, 'gezeichnete Vorschau-Flächen').toBe(0);
});

test('Kurve: Vorlage und Ebene (Brücke, Tunnel) gelten für den Bogen', async ({ page, app, expect }) => {
  await app.draw([[30, -50], [30, 50]]);
  await app.tool('curve');
  // Vorlage über die Galerie
  await page.locator('.mode-hint [data-action="draw-preset"]').click();
  const picker = page.locator('[data-dialog="presets"]');
  await picker.waitFor({ state: 'visible' });
  await picker.locator('[role="tab"]', { hasText: 'Hauptverkehr' }).click();
  await picker.locator('[data-preset="1"]').click();
  await app.settled();
  expect(await page.locator('.mode-hint [data-action="draw-preset"]').innerText(), 'Vorlage im Hinweis').toContain('Hauptstraße 2+2');
  expect(await picker.isVisible(), 'Galerie geschlossen').toBe(false);
  expect(await app.mode(), 'Werkzeug bleibt').toBe('curve');
  await page.locator('.mode-hint select[data-action="draw-level"]').selectOption('bridge');
  await app.settled();
  expect(await page.locator('.mode-hint select[data-action="draw-level"]').inputValue()).toBe('bridge');

  await app.click(-30, 0);
  await app.click(-10, 0);
  await hover(app, [60, 20]);
  const pv = await draft(app);
  const main22 = [['sidewalk', 3], ['drive', 3.25], ['drive', 3.25], ['drive', 3.25], ['drive', 3.25], ['sidewalk', 3]];
  expect(pv.profile.map((x) => [x.type, x.width]), 'Vorschau mit Vorlage').toEqual(main22);
  expect(pv.structures?.map((x) => x.kind), 'Vorschau als Brücke').toEqual(['bridge']);
  expect((await drawnDraft(app)).lv, 'Vorschau auf Ebene 1').toContain(1);
  await app.screenshot('bruecke-vorschau');
  await app.click(60, 20);
  await app.settled();

  // Tunnel für den nächsten Bogen
  await page.locator('.mode-hint select[data-action="draw-level"]').selectOption('tunnel');
  await app.settled();
  await arcTo(app, [90, 50]);
  const s = await netState(app);
  const bridge = s.corridors.find((c) => near(c.pts[0], [-30, 0], 0.6));
  const tunnel = s.corridors.find((c) => near(c.pts.at(-1), [90, 50], 0.6));
  expect(!!bridge && !!tunnel, 'beide Bögen da').toBe(true);
  expect(bridge.profile, 'Brücken-Bogen mit Vorlage').toEqual(main22);
  expect(bridge.structures, 'Brücke über die ganze Länge').toEqual([{ kind: 'bridge', layer: 1, from: 0, to: 1 }]);
  expect(tunnel.profile, 'Tunnel-Bogen mit Vorlage').toEqual(main22);
  expect(tunnel.structures, 'Tunnel über die ganze Länge').toEqual([{ kind: 'tunnel', layer: -1, from: 0, to: 1 }]);
  expect(tunnel.a, 'Tunnel schließt an die Brücke an').toBe(bridge.b);
  // Brücke kreuzt die Straße am Boden ohne Knoten
  expect(s.nodes.filter((n) => n.arms > 2), 'keine Kreuzung unter der Brücke').toHaveLength(0);
  expect(s.corridors.filter((c) => c.structures === null), 'Bodenstraße ungeteilt').toHaveLength(1);
  const roads = (await app.view()).roads;
  expect(roads.find((r) => r.id === bridge.id).structures?.[0]?.layer, 'Darstellung: Brücke').toBe(1);
  expect(roads.find((r) => r.id === tunnel.id).structures?.[0]?.layer, 'Darstellung: Tunnel').toBe(-1);
  await app.screenshot('bruecke-tunnel');
  await app.expectHealthy();
});

test('Kurve: jeder Bogen ein Rückgängig-Schritt, Neuladen behält alle', async ({ app, expect }) => {
  await startFree(app, [-60, -20], [-40, -20]);
  const states = [await app.project()];
  for (const p of [[-20, -10], [20, 20], [60, 40]]) {
    await arcTo(app, p);
    states.push(await app.project());
  }
  await app.key('Escape');
  const count = async () => (await app.counts()).corridors;
  expect(await count()).toBe(3);
  for (let k = 2; k >= 0; k--) {
    await app.undo();
    expect(await count(), `nach Rückgängig → ${k} Bögen`).toBe(k);
    expect((await app.project()).net, `Stand ${k}`).toEqual(states[k].net);
  }
  await app.undo();
  expect(await count(), 'Rückgängig ohne weiteren Schritt').toBe(0);
  for (let k = 1; k <= 3; k++) {
    await app.redo();
    expect((await app.project()).net, `Wiederholen → ${k}`).toEqual(states[k].net);
  }
  const before = await app.project();
  await app.reload();
  expect(await app.project(), 'Stand nach Neuladen').toEqual(before);
  expect(await count(), 'alle Bögen nach Neuladen').toBe(3);
  expect(await app.saveState()).toBe('saved');
  await app.expectHealthy('nach Neuladen: ');
});
