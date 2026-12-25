// Bilder der vier Problemstellen (von oben und schräg, mit Simulation):
// PORT=5450 node scripts/geometry-shots.mjs <ordner> <präfix> [stelle…]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { closeBrowser, expect, hashSeed, openApp, startServer, xy } from './e2e/lib.mjs';
import { boxOfQuery, indexData, overpass } from './overpass-emu.mjs';
import { SITES, importBox, setupOverpass, siteData } from './geometry-sites.mjs';

const [out = '.', prefix = 'bild', ...picks] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const server = await startServer();
try {
  for (const name of picks.length ? picks : Object.keys(SITES)) {
    const site = SITES[name];
    const h = await openApp(`shots-${name}`, {});
    try {
      const { app, page } = h;
      await setupOverpass(page, app, indexData(siteData(name)), name, { hashSeed, overpass, boxOfQuery });
      await importBox(app, site.box, xy);
      await app.ev(() => {
        const s = window.__streetlab.sim;
        s.start();
        s.pause();
        s.setOverlay(true);
        window.__streetlab.daylight?.setMode?.('day');
      });
      await app.ev((t) => window.__streetlab.sim.fastForward(t), 150);
      await expect.poll(() => app.ev(() => window.__streetlab.sim.progress === null), { timeout: 60000, message: 'vorgespult' });
      const [lon, lat, zoom, bearing] = site.look;
      for (const [label, pitch, b, dz] of [['oben', 0, 0, 0], ['schraeg', 60, bearing, 0.3]]) {
        await app.ev(([c, z, p, b]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z, pitch: p, bearing: b }), [[lon, lat], zoom + dz, pitch, b]);
        await app.settled();
        await page.waitForTimeout(600);
        const file = join(out, `${prefix}-${name}-${label}.png`);
        await page.screenshot({ path: file });
        console.log('ok', file);
      }
      if (h.errors.length) console.log('Fehler:', h.errors.slice(0, 3).join(' · '));
    } finally {
      await h.close();
    }
  }
} finally {
  await closeBrowser();
  await server.stop();
}
