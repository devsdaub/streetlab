// Rauchtest: Laden, Zeichnen, Kreuzung, Ziehen, Rückgängig, Speichern über Neuladen.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, test } from './lib.mjs';

const fixture = (f) => JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', f), 'utf8'));

const near = (p, x, y, tol) => Math.hypot(p[0] - x, p[1] - y) <= tol;

test('leeres Projekt lädt ohne Fehler', async ({ page, app, expect }) => {
  expect(await app.counts()).toEqual({ corridors: 0, nodes: 0, roads: 0 });
  expect(await app.mode()).toBe('select');
  expect(await app.saveState()).toBe('saved');
  expect(await page.locator('[data-tool]').count(), 'Werkzeuge im Dock').toBeGreaterThan(3);
  expect(app.net.unexpected).toHaveLength(0);
});

test('Straße zeichnen, zweite kreuzt: Kreuzung mit vier Armen', async ({ app, expect }) => {
  await app.draw([[-60, 0], [60, 0]]);
  expect(await app.counts(), 'erste Straße').toEqual({ corridors: 1, nodes: 2, roads: 1 });
  expect(await app.mode(), 'nach Enter').toBe('select');
  const [r] = await app.corridors();
  expect(near(r.points[0], -60, 0, 0.5) && near(r.points.at(-1), 60, 0, 0.5), `Endpunkte ${JSON.stringify(r.points)}`).toBeTruthy();

  // zweite Straße über das Dock-Werkzeug
  await app.draw([[0, -50], [0, 50]], { via: 'click' });
  const nodes = await app.nodes();
  const cross = nodes.filter((n) => n.arms === 4);
  expect(cross, 'Knoten mit vier Armen').toHaveLength(1);
  expect(near(app.xy(cross[0].pos), 0, 0, 0.5), 'Kreuzung in der Mitte').toBeTruthy();
  expect((await app.counts()).corridors, 'Straßenzüge an der Kreuzung geteilt').toBe(4);
  await app.expectHealthy();
  await app.screenshot('kreuzung');
});

test('Endpunkt ziehen, Rückgängig, Wiederholen, Neuladen behält Stand', async ({ app, expect }) => {
  await app.draw([[-50, -20], [50, -20]]);
  // Straße wählen (nicht auf den Mittelgriff), dann Endpunkt ziehen
  await app.key('Escape');
  await app.click(-25, -20);
  await app.settled();
  expect(await app.ev(() => window.__streetlab.editor.selectedId), 'Straße gewählt').toBeTruthy();
  await app.drag([50, -20], [50, 10]);
  let [r] = await app.corridors();
  expect(near(r.points.at(-1), 50, 10, 0.5), `Ende verschoben ${JSON.stringify(r.points.at(-1))}`).toBeTruthy();
  await app.expectHealthy('nach Ziehen: ');

  await app.undo();
  [r] = await app.corridors();
  expect(near(r.points.at(-1), 50, -20, 0.5), 'Rückgängig: Ende zurück').toBeTruthy();
  await app.undo();
  expect((await app.counts()).corridors, 'Rückgängig: Straße weg').toBe(0);
  await app.redo();
  await app.redo();
  [r] = await app.corridors();
  expect(near(r.points.at(-1), 50, 10, 0.5), 'Wiederholen: Ende wieder verschoben').toBeTruthy();

  const before = await app.project();
  await app.reload();
  expect(await app.project(), 'Stand nach Neuladen').toEqual(before);
  expect(await app.saveState()).toBe('saved');
  await app.expectHealthy('nach Neuladen: ');
});

test('Projekt aus Fixture laden und zur Laufzeit ersetzen', { project: fixture('mein-stadtteil.json') }, async ({ app, expect }) => {
  const first = await app.counts();
  expect(first.corridors, 'Straßenzüge aus mein-stadtteil.json').toBeGreaterThan(0);
  await app.expectHealthy('mein-stadtteil: ');
  await app.setProject(fixture('mein-stadtteil-2.json'));
  expect((await app.project()).name, 'ersetztes Projekt').toBe(fixture('mein-stadtteil-2.json').name);
  await app.expectHealthy('mein-stadtteil-2: ');
  await app.undo();
  expect(await app.counts(), 'Rückgängig stellt erstes Projekt her').toEqual(first);
});
