// Adaptive Qualität im Betrieb: bei künstlich schwacher Bildrate (jedes Bild hält 45 ms an) schaltet
// sie Stufe für Stufe herunter, ohne Last kommt nach einer ruhigen Strecke wieder eine Stufe zurück.
import { expect as expectFn, test } from './lib.mjs';
import { synthDoc } from '../perfnet.mjs';

/** Stufe, Bildzeit p95 und Hinweis im Seitenfeld */
const state = (app) => app.ev(() => ({ level: window.__streetlab.quality.level, p95: window.__streetlab.quality.p95, notice: !!document.querySelector('#panel [data-notice=quality]') }));

test('Qualität schaltet bei schwacher Bildrate herunter und danach wieder hoch', { timeout: 150000 }, async ({ app, expect }) => {
  await app.setProject({ ...synthDoc(60), basemap: 'none', sim: { flow: 200, profile: 'konstant', prefill: false } });
  await app.ev(() => {
    const S = window.__streetlab;
    S.quality.set(0);
    S.quality.enabled = true;
    S.daylight.setMode('day');
    S.sim.start();
  });
  await expectFn.poll(() => app.ev(() => window.__streetlab.sim.running), { timeout: 20000, message: 'Simulation läuft' });
  // Last: jedes Bild 45 ms (p95 > 33 ms)
  await app.ev(() => {
    window.__slow = true;
    const hog = () => {
      if (!window.__slow) return;
      const t = performance.now();
      while (performance.now() - t < 45);
      requestAnimationFrame(hog);
    };
    requestAnimationFrame(hog);
  });
  // drei langsame Sekunden je Stufe, mindestens 1,5 s Abstand: nach 15 s mindestens zwei Stufen
  await expectFn.poll(() => state(app).then((s) => s.level >= 2), { timeout: 30000, interval: 1000, message: 'schaltet mindestens zwei Stufen herunter' });
  const down = await state(app);
  expect(down.notice, 'Hinweis vereinfachte Darstellung').toBe(true);
  expect(down.p95, 'gemessene Bildzeit unter Last').toBeGreaterThan(33);
  // Last weg: zehn schnelle Sekunden und 10 s seit dem letzten Wechsel, dann eine Stufe zurück
  await app.ev(() => (window.__slow = false));
  await expectFn.poll(() => state(app).then((s) => s.level < down.level), { timeout: 60000, interval: 1000, message: 'kommt eine Stufe zurück' });
  const up = await state(app);
  expect(up.p95, 'Bildzeit ohne Last').toBeLessThan(20);
  await app.ev(() => {
    window.__streetlab.sim.stop?.();
    window.__streetlab.quality.set(0);
  });
});
