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
/** Stelle auf einem Fahrweg (Meter) mit Abstand zu allen Griffen */
async function freeSpot(app, pts) {
  const hs = await app.ev(() => window.__streetlab.map.getSource('fahrweg-handles')._data.features.map((f) => f.geometry.coordinates));
  let best = null, bd = -1;
  for (let i = Math.floor(pts.length * 0.3); i < pts.length * 0.7; i++) {
    const d = Math.min(Infinity, ...hs.map((h) => metres(pts[i], h)));
    if (d > bd) (bd = d), (best = pts[i]);
  }
  return xy(best);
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

  // Klick auf eine Linie wählt die Fahrbeziehung und öffnet das Fahrweg-Fenster
  await pick(app, id);
  const fA = await fw(app);
  const laneA = fA.paths.find((p) => p.move === move);
  const [cx, cy] = await freeSpot(app, laneA.pts);
  await app.click(cx, cy);
  await app.settled();
  expect(await page.locator('[data-info=fahrweg-dock]').count(), 'Fahrweg-Fenster offen').toBe(1);
  expect(await app.ev(() => window.__streetlab.editor.fwSel), 'Fahrbeziehung gewählt').toBe(move);
  // beim Ziehen folgt die Linie sofort (Vorschau), die Fläche wird beim Loslassen übernommen
  const pa = await app.px(cx, cy), pb = await app.px(cx + 3, cy);
  await page.mouse.move(pa.x, pa.y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(pb.x, pb.y, { steps: 6 });
  const live = await app.ev((m) => window.__streetlab.map.getSource('fahrweg-lines')._data.features.filter((f) => f.properties.move === m).map((f) => f.geometry.coordinates), move);
  await page.mouse.up();
  await app.settled();
  const liveShift = shift(live[0], laneA.pts);
  expect(liveShift > 2 && liveShift < 4, `Linie folgt beim Ziehen sofort (${liveShift.toFixed(1)} m)`).toBe(true);
  expect((await settings(app, fA.nodes))?.moves?.[move]?.bends?.length, 'beim Loslassen übernommen').toBe(1);
  // Punkt setzen, per Rechtsklick entfernen
  await app.drag([cx, cy], [cx + 3, cy]);
  await app.settled();
  expect((await settings(app, fA.nodes))?.moves?.[move]?.bends?.length, 'Punkt gesetzt').toBe(1);
  const h2 = await app.ev((m) => window.__streetlab.map.getSource('fahrweg-handles')._data.features.find((f) => f.properties.kind === 'bend' && f.properties.move === m)?.geometry.coordinates, move);
  const hp2 = await app.px(...xy(h2));
  await page.mouse.click(hp2.x, hp2.y, { button: 'right' });
  await app.settled();
  expect((await settings(app, fA.nodes))?.moves?.[move]?.bends, 'Rechtsklick: Punkt entfernt').toBe(undefined);
  // Punkt setzen, wählen (Klick) und mit Entf entfernen
  await app.drag([cx, cy], [cx + 3, cy]);
  await app.settled();
  const h3 = await app.ev((m) => window.__streetlab.map.getSource('fahrweg-handles')._data.features.find((f) => f.properties.kind === 'bend' && f.properties.move === m)?.geometry.coordinates, move);
  const hp3 = await app.px(...xy(h3));
  await page.mouse.click(hp3.x, hp3.y);
  await app.settled();
  await app.key('Delete');
  await app.settled();
  expect((await settings(app, fA.nodes))?.moves?.[move]?.bends, 'Entf: gewählter Punkt entfernt').toBe(undefined);
  // in der Nähe eines Punkts ziehen ändert diesen (keine zweite Welle)
  await app.drag([cx, cy], [cx + 2, cy]);
  await app.settled();
  const fN = await fw(app);
  const bentA = fN.paths.find((p) => p.move === move && p.lane === laneA.lane).pts;
  const hN = await app.ev((m) => window.__streetlab.map.getSource('fahrweg-handles')._data.features.find((f) => f.properties.kind === 'bend' && f.properties.move === m)?.geometry.coordinates, move);
  // 4–6 m entlang der Linie neben dem Punkt
  const nearPt = bentA.find((q) => metres(q, hN) > 4 && metres(q, hN) < 6) ?? bentA[0];
  const [nx, ny] = xy(nearPt);
  await app.drag([nx, ny], [nx + 2, ny]);
  await app.settled();
  const b2 = (await settings(app, fA.nodes))?.moves?.[move]?.bends ?? [];
  expect(b2.length, `nahe Punkte werden zusammengeführt (${b2.length} Punkt)`).toBe(1);
  // ganzes Stück: Enden bleiben, Mitte verschoben
  await page.click('[data-info=fahrweg-dock] [data-action=fahrweg-mode] [data-value=whole]');
  await page.click('[data-info=fahrweg-dock] [data-action=fahrweg-points-clear]').catch(() => {});
  await app.ev((args) => window.__streetlab.editor.editFahrwegMove(args.nodes, args.move, (x) => delete x.bends), { nodes: fA.nodes, move });
  await app.settled();
  const fB = await fw(app);
  const laneB = fB.paths.find((p) => p.move === move);
  const [wx, wy] = xy(laneB.pts[Math.floor(laneB.pts.length * 0.5)]);
  await app.drag([wx, wy], [wx + 3, wy]);
  await app.settled();
  const fC = await fw(app);
  const laneC = fC.paths.find((p) => p.move === move && p.lane === laneB.lane);
  const endShift = Math.max(metres(laneC.pts[0], laneB.pts[0]), metres(laneC.pts.at(-1), laneB.pts.at(-1)));
  expect(endShift < 0.05 && shift(laneC.pts, laneB.pts) > 2.5, `ganzes Stück: Mitte verschoben (${shift(laneC.pts, laneB.pts).toFixed(1)} m), Enden fest (${endShift.toFixed(2)} m)`).toBe(true);
  await app.screenshot('ganzes-stueck');
  await app.ev((args) => window.__streetlab.editor.editFahrwegMove(args.nodes, args.move, (x) => delete x.bends), { nodes: fA.nodes, move });
  await app.settled();

  // Regel einer Fahrbeziehung im Inspektor: Stopp
  await pick(app, id);
  const sigMove = (await fw(app)).moves.find((m) => m.rule === 'signal').key;
  await page.locator(`#panel [data-move="${sigMove}"] select`).selectOption('stop');
  await app.settled();
  expect((await fw(app)).moves.find((m) => m.key === sigMove).rule, 'Regel auf Stopp gesetzt').toBe('stop');

  // gemeinsame Haltlinie einer Zufahrt (schwarzer Punkt) 5 m entlang des Fahrwegs ziehen
  const f2 = await fw(app);
  const sm = f2.moves.find((m) => m.rule === 'signal');
  const stopMove = sm.key, group = sm.group;
  expect(f2.stops.filter((x) => x.group === group).length, 'eine Haltlinie für die Zufahrt').toBe(1);
  const sh = await app.ev((g) => window.__streetlab.map.getSource('fahrweg-handles')._data.features.find((f) => f.properties.kind === 'stop' && f.properties.group === g)?.geometry.coordinates, group);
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
  const d1 = (await settings(app, f2.nodes))?.stops?.[group];
  const f2b = await fw(app);
  const after = f2b.moves.find((m) => m.key === stopMove).stop;
  expect(d1 !== undefined && after > before, `Haltlinie nach vorn verschoben (${before.toFixed(3)} → ${after.toFixed(3)}, ${d1} m vor dem Ende der Zufahrt)`).toBe(true);
  const sameGroup = f2b.moves.filter((m) => m.group === group);
  const stopsNow = f2b.stops.filter((x) => x.group === group);
  expect(sameGroup.length >= 1 && stopsNow.length === 1, `alle Fahrbeziehungen der Zufahrt mit dieser Regel teilen die Haltlinie (${sameGroup.length})`).toBe(true);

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
