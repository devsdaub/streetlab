// Vier Stuttgarter Problemstellen über die Oberfläche übernehmen (Fixtures osm-heslach, -vaihingen,
// -kaltental, -schattenring): Netz und Darstellungsregeln ohne Verstoß, Simulation 5 min auf dem
// übernommenen Netz — Fahrzeuge bleiben auf den Fahrwegen, keine Zusammenstöße; die Simulation
// läuft auch in der Seite ohne Fehler.
import { hashSeed, loadChecks, test, xy } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';
import { SITES, importBox, setupOverpass, siteData } from '../geometry-sites.mjs';

/** fester Zufall für die Simulation im Prüfprozess */
const seeded = (seed) => {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

for (const [name, site] of Object.entries(SITES)) {
  test(`Geometrie ${name}: ${site.label}`, { timeout: 300000 }, async ({ page, app, expect }) => {
    await setupOverpass(page, app, indexData(siteData(name)), name, { hashSeed, overpass, boxOfQuery });
    const net = await importBox(app, site.box, xy);
    expect(Object.keys(net.corridors).length, 'Straßenzüge übernommen').toBeGreaterThan(10);
    expect((await app.checkNet()).slice(0, 5), 'Netz-Invarianten').toEqual([]);
    const view = await app.view();
    const { errs, built } = await app.checkRender();
    expect(errs.slice(0, 5), 'Darstellungsregeln').toEqual([]);

    // Simulation 5 min auf dem übernommenen Netz (fester Zufall)
    const { checkTracks } = await loadChecks();
    const random = Math.random;
    Math.random = seeded(hashSeed(name));
    let r;
    try {
      r = checkTracks(view, built, 3000, 0.5);
    } finally {
      Math.random = random;
    }
    expect(r.devs.slice(0, 3), 'Fahrzeuge weichen höchstens 0,5 m vom Fahrweg ab').toEqual([]);
    expect(r.crashes.slice(0, 3), 'keine Zusammenstöße').toEqual([]);
    expect(r.arrived, 'Verkehr kommt an').toBeGreaterThan(20);

    // in der Seite: Simulation starten, vorspulen, Fahrzeuge gezeichnet
    await app.ev(() => {
      const s = window.__streetlab.sim;
      s.start();
      s.pause();
    });
    await app.ev((t) => window.__streetlab.sim.fastForward(t), 60);
    await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null), { timeout: 60000, message: 'vorgespult' });
    await app.settled();
    app.record(name, { straßenzüge: Object.keys(net.corridors).length, angekommen: r.arrived, abweichung: +r.maxDev.toFixed(2) });
  });
}
