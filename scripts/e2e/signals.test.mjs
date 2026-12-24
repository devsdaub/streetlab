// Signalprogramm: Grünzeiten automatisch aus der Nachfrage oder fest, Umschalten im Kreuzungseditor.
import { expect, ll, test } from './lib.mjs';

const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
const SIG = { kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: false, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 };

/** Hauptstraße mit zwei Ampelkreuzungen */
function mainStreet(sim) {
  let n = 0;
  const S = (type, width, dir = 1) => ({ id: `g${n++}`, type, width, dir, lineRight: 'auto' });
  const prof = () => [S('sidewalk', 2.5), S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2.5)];
  const xs = [0, 200];
  return {
    version: 1,
    name: 'Signale',
    view: { center: ll(100, 0), zoom: 16.8 },
    roads: [
      { id: 'haupt', name: 'Hauptstraße', profile: prof(), points: [[-200, 0], ...xs.map((x) => [x, 0]), [400, 0]].map(([x, y]) => ll(x, y)) },
      ...xs.map((x, i) => ({ id: 'q' + i, name: 'Querstraße ' + (i + 1), profile: prof(), points: [ll(x, -150), ll(x, 0), ll(x, 150)] })),
    ],
    junctions: Object.fromEntries(xs.map((x) => [key(ll(x, 0)), SIG])),
    ...(sim ? { sim } : {}),
  };
}

const settings = (app) => app.ev(() => JSON.parse(JSON.stringify(window.__streetlab.store.project.sim ?? {})));
const nodeAt = (app, x, y) => app.ev((k) => Object.values(window.__streetlab.store.project.net.nodes).find((n) => `${n.pos[0].toFixed(8)},${n.pos[1].toFixed(8)}` === k)?.id, key(ll(x, y)));
const on = (loc) => loc.evaluate((el) => el.classList.contains('on'));
const setRange = (loc, v) =>
  loc.evaluate((el, x) => {
    el.value = String(x);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, v);

async function openSignal(page, app, x) {
  const id = await nodeAt(app, x, 0);
  await app.ev((k) => window.__streetlab.editor.selectNode(k), id);
  const sig = page.locator('#panel [data-signal]');
  await sig.waitFor();
  return { sig, key: await sig.getAttribute('data-signal') };
}

test('Grünzeiten automatisch: Vorgabe, Fest, Regler, zurück auf automatisch', { project: mainStreet() }, async ({ page, app }) => {
  const { sig, key: k } = await openSignal(page, app, 0);
  const plan = async () => (await settings(app)).signals?.[k];
  const auto = sig.locator('[data-action=signal-auto]');
  expect(await auto.locator('button').allInnerTexts()).toEqual(['Automatisch', 'Fest']);
  expect(await on(auto.locator('button[data-value=auto]')), 'Vorgabe automatisch').toBe(true);
  expect(await sig.locator('.sim-signal-auto').innerText()).toMatch(/aus der Nachfrage/);
  expect(await plan(), 'kein Plan gespeichert').toBe(undefined);

  // Fest: aktuelle Grünzeiten werden gespeichert
  await auto.locator('button[data-value=fixed]').click();
  expect((await plan()).greens, 'feste Grünzeiten').toEqual([25, 25]);
  expect(await on(sig.locator('[data-action=signal-auto] button[data-value=fixed]'))).toBe(true);
  expect(await sig.locator('.sim-signal-auto').count(), 'Hinweis weg').toBe(0);

  // zurück auf automatisch: Grünzeiten entfernt, Versatz bleibt
  await setRange(sig.locator('.field:has(> label:text-is("Versatz")) input[type=range]'), 12);
  await sig.locator('[data-action=signal-auto] button[data-value=auto]').click();
  const p = await plan();
  expect(p.greens, 'keine Grünzeiten').toBe(undefined);
  expect(p.offset, 'Versatz bleibt').toBe(12);

  // Regler setzt feste Zeiten
  await setRange(sig.locator('.field:has(> label:text-is("Phase 1")) input[type=range]'), 40);
  expect((await plan()).greens).toEqual([40, 25]);
  expect(await on(sig.locator('[data-action=signal-auto] button[data-value=fixed]')), 'Regler schaltet auf Fest').toBe(true);

  // Zurücksetzen: wieder automatisch
  await sig.locator('[data-action=signal-reset]').click();
  expect(await plan()).toBe(undefined);
  expect(await on(sig.locator('[data-action=signal-auto] button[data-value=auto]'))).toBe(true);
});

test('Grünzeiten fest aus dem Projekt, andere Kreuzung bleibt automatisch', { project: mainStreet() }, async ({ page, app }) => {
  const a = await openSignal(page, app, 0);
  await a.sig.locator('[data-action=signal-auto] button[data-value=fixed]').click();
  const b = await openSignal(page, app, 200);
  expect(b.key !== a.key, 'andere Kreuzung').toBe(true);
  expect(await on(b.sig.locator('[data-action=signal-auto] button[data-value=auto]')), 'zweite Kreuzung automatisch').toBe(true);
  const s = await settings(app);
  expect(Object.keys(s.signals ?? {}), 'nur eine feste Kreuzung').toEqual([a.key]);
  // nach dem Wechsel zurück: Fest bleibt
  const c = await openSignal(page, app, 0);
  expect(await on(c.sig.locator('[data-action=signal-auto] button[data-value=fixed]'))).toBe(true);
});
