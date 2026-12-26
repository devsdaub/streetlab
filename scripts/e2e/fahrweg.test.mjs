// Fahrweg-Kreuzung (Prototyp, docs/KREUZUNGSKONZEPT.md Abschnitt 6) an B 14 / Burgstallstraße:
// einschalten, Teilstück ziehen (nur diese Fahrbeziehung), Rückgängig/Wiederholen, Doppelklick
// setzt zurück, Regel je Fahrbeziehung, Haltlinie ziehen, ohne Ampel, aus/an, Neuladen.
import { ExpectError, hashSeed, test, xy } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';
import { SITES, importBox, setupOverpass, siteData } from '../geometry-sites.mjs';

const metres = (a, b) => Math.hypot(...xy(a).map((v, i) => v - xy(b)[i]));
const MITTE = [9.144845, 48.754551];
/** Fahrweg-Daten der gewählten Kreuzung */
const fw = (app) =>
  app.ev(() => {
    const S = window.__streetlab;
    const f = S.editor.getInfo(S.editor.selectedNode)?.fahrweg;
    return f ? JSON.parse(JSON.stringify(f)) : null;
  });
/** Einstellungen am ersten Knoten der Kreuzung */
const settings = (app, nodes) => app.ev((ns) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes[ns[0]]?.junction?.fahrweg ?? null)), nodes);
const nodeNear = (app, at) =>
  app.ev((t) => {
    const net = window.__streetlab.store.project.net;
    const kx = 111320 * Math.cos((t[1] * Math.PI) / 180);
    let best = null, bd = Infinity;
    for (const n of Object.values(net.nodes)) {
      const d = Math.hypot((n.pos[0] - t[0]) * kx, (n.pos[1] - t[1]) * 111320);
      if (d < bd) (bd = d), (best = n.id);
    }
    return best;
  }, at);
async function pick(app, id) {
  await app.ev(() => document.activeElement?.blur());
  await app.key('Escape');
  const pos = await app.ev((id) => window.__streetlab.store.project.net.nodes[id].pos, id);
  await app.click(...xy(pos));
  await app.settled();
  const got = await app.ev(() => window.__streetlab.editor.selectedNode);
  if (!got) throw new ExpectError(`Klick wählt keine Kreuzung`);
}
/** größte Abweichung eines Fahrwegs von einem früheren Stand (m) */
const shift = (a, b) => Math.max(...a.map((p) => Math.min(...b.map((q) => metres(p, q)))));

test('Fahrweg-Kreuzung Heslach: einschalten, Teilstück ziehen, Regel, Haltlinie, ohne Ampel', { timeout: 300000 }, async ({ page, app, expect }) => {
  await setupOverpass(page, app, indexData(siteData('heslach')), 'heslach', { hashSeed, overpass, boxOfQuery });
  await importBox(app, SITES.heslach.box, xy);
  await app.ev(([c]) => void window.__streetlab.map.jumpTo({ center: c, zoom: 18.8, pitch: 0, bearing: 0 }), [MITTE]);
  await app.settled();
  const id = await nodeNear(app, MITTE);
  await pick(app, id);
  expect(await fw(app), 'zunächst ohne Fahrwege').toBe(null);

  // einschalten
  await page.click('#panel [data-action=fahrweg-on]');
  await app.settled();
  const f0 = await fw(app);
  expect(f0?.moves.length, 'sechs Fahrbeziehungen').toBe(6);
  expect(await page.locator('#panel [data-move]').count(), 'Inspektor listet die Fahrbeziehungen').toBe(6);
  const lines = await app.ev(() => window.__streetlab.map.getSource('fahrweg-lines')._data.features.length);
  expect(lines, 'Fahrwege als Linien in der Karte').toBeGreaterThan(8);
  await app.screenshot('fahrwege-an');

  // Teilstück einer zweispurigen Fahrbeziehung 4 m nach Osten ziehen
  const move = f0.moves.find((m) => m.lanes === 2).key;
  const lane = f0.paths.find((p) => p.move === move);
  const grab = lane.pts[Math.floor(lane.pts.length / 2)];
  const [gx, gy] = xy(grab);
  await app.drag([gx, gy], [gx + 4, gy]);
  await app.settled();
  const f1 = await fw(app);
  const st1 = await settings(app, f1.nodes);
  expect(st1?.moves?.[move]?.bends?.length, 'Verschiebung gespeichert').toBe(1);
  const own = f1.paths.filter((p) => p.move === move).map((p) => shift(p.pts, f0.paths.find((q) => q.move === p.move && q.lane === p.lane).pts));
  const others = f1.paths.filter((p) => p.move !== move).map((p) => shift(p.pts, f0.paths.find((q) => q.move === p.move && q.lane === p.lane).pts));
  expect(own.every((d) => d > 3 && d < 5), `beide Spuren der Fahrbeziehung um 4 m verschoben (${own.map((d) => d.toFixed(1)).join(', ')} m)`).toBe(true);
  expect(Math.max(...others) < 0.05, `andere Fahrwege bleiben (größte Abweichung ${Math.max(...others).toFixed(2)} m)`).toBe(true);
  await app.screenshot('teilstueck-verschoben');

  // Rückgängig und Wiederholen
  await app.ev(() => document.activeElement?.blur());
  await app.undo();
  expect((await settings(app, f1.nodes))?.moves?.[move]?.bends, 'Strg+Z: Verschiebung weg').toBe(undefined);
  await app.redo();
  expect((await settings(app, f1.nodes))?.moves?.[move]?.bends?.length, 'Strg+Y: Verschiebung wieder da').toBe(1);

  // Doppelklick auf den weißen Punkt setzt das Teilstück zurück
  await pick(app, id);
  const handle = await app.ev((m) => window.__streetlab.map.getSource('fahrweg-handles')._data.features.find((f) => f.properties.kind === 'bend' && f.properties.move === m)?.geometry.coordinates, move);
  expect(!!handle, 'weißer Punkt an der Verschiebung').toBe(true);
  const hp = await app.px(...xy(handle));
  await page.mouse.dblclick(hp.x, hp.y);
  await app.settled();
  expect((await settings(app, f1.nodes))?.moves?.[move]?.bends, 'Doppelklick: Teilstück zurückgesetzt').toBe(undefined);

  // Regel einer Fahrbeziehung im Inspektor: Stopp
  await pick(app, id);
  const sigMove = (await fw(app)).moves.find((m) => m.rule === 'signal').key;
  await page.locator(`#panel [data-move="${sigMove}"] select`).selectOption('stop');
  await app.settled();
  expect((await fw(app)).moves.find((m) => m.key === sigMove).rule, 'Regel auf Stopp gesetzt').toBe('stop');

  // Haltlinie (schwarzer Punkt) 5 m entlang des Fahrwegs ziehen
  const f2 = await fw(app);
  const stopMove = f2.moves.find((m) => m.rule === 'signal').key;
  const sh = await app.ev((m) => window.__streetlab.map.getSource('fahrweg-handles')._data.features.find((f) => f.properties.kind === 'stop' && f.properties.move === m)?.geometry.coordinates, stopMove);
  expect(!!sh, 'schwarzer Punkt an der Haltlinie').toBe(true);
  const sl = f2.paths.find((p) => p.move === stopMove).pts;
  // Richtung: zum Ende des Fahrwegs hin
  const k = sl.reduce((b, p, i) => (metres(p, sh) < metres(sl[b], sh) ? i : b), 0);
  const ahead = sl[Math.min(sl.length - 1, k + 5)];
  const d = metres(ahead, sh) || 1;
  const [sx, sy] = xy(sh), [ax, ay] = xy(ahead);
  await app.drag([sx, sy], [sx + ((ax - sx) / d) * 5, sy + ((ay - sy) / d) * 5]);
  await app.settled();
  const before = f2.moves.find((m) => m.key === stopMove).stop;
  const after = (await settings(app, f2.nodes))?.moves?.[stopMove]?.stop;
  expect(after !== undefined && after > before, `Haltlinie nach vorn verschoben (${before.toFixed(3)} → ${after})`).toBe(true);

  // Kreuzung ohne Ampel
  await pick(app, id);
  await page.click('#panel [data-action=fahrweg-nosignals]');
  await app.settled();
  expect((await fw(app)).moves.some((m) => m.rule === 'signal'), 'ohne Ampel: keine Fahrbeziehung mit Ampel').toBe(false);

  // aus und wieder an: Einstellungen bleiben
  await page.click('#panel [data-action=fahrweg-on]');
  await app.settled();
  expect(await fw(app), 'ausgeschaltet').toBe(null);
  await page.click('#panel [data-action=fahrweg-on]');
  await app.settled();
  expect((await fw(app)).moves.find((m) => m.key === sigMove).rule, 'wieder an: Regel bleibt').toBe('stop');

  // Neuladen
  await app.reload();
  await pick(app, id);
  const f3 = await fw(app);
  expect(f3?.moves.find((m) => m.key === sigMove).rule, 'Neuladen: Fahrweg-Kreuzung und Regel bleiben').toBe('stop');
  await app.screenshot('nach-neuladen');
  await app.expectHealthy('nach allen Schritten: ');
});
