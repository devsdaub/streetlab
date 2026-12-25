// Regelung je Zufahrt über die Oberfläche: Auswahl je Arm im Inspektor → Schild bzw. Signal am
// richtigen Arm, Rückgängig/Wiederholen, Neuladen; Simulation eines teilweise signalisierten
// Knotens (Ampelarme nach Plan, Vorfahrt-gewähren-Arm wartet auf Lücken).
// Mit CONTROL_SHOTS=<ordner> [CONTROL_LABEL=vorher|nachher]: Bilder der vier Problemstellen.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExpectError, ROOT, hashSeed, ll, test, xy } from './lib.mjs';
import { boxOfQuery, indexData, overpass } from '../overpass-emu.mjs';

// ---------------------------------------------------------------- Szene

const strips = (pre, spec) => spec.map(([type, width, dir = 1], i) => ({ id: `${pre}${i}`, type, width, dir, lineRight: 'auto' }));
const PROF = [['sidewalk', 2.5], ['drive', 3.25, -1], ['drive', 3.25, 1], ['sidewalk', 2.5]];
const road = (id, name, pts) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile: strips(`${id}.`, PROF), smooth: true });
const jkey = (x, y) => ll(x, y).map((v) => v.toFixed(8)).join(',');
/** Vier Straßen enden im Knoten (0, 0): Arme „w:b“, „o:b“, „n:b“, „s:b“ */
const STAR = (extra = {}) => ({
  version: 1,
  name: 'Regelung',
  basemap: 'none',
  view: { center: ll(0, 0), zoom: 18.6 },
  roads: [
    road('w', 'Weststraße', [[-150, 0], [0, 0]]),
    road('o', 'Oststraße', [[150, 0], [0, 0]]),
    road('n', 'Nordstraße', [[0, 150], [0, 0]]),
    road('s', 'Südstraße', [[0, -150], [0, 0]]),
  ],
  ...extra,
});

// ---------------------------------------------------------------- Hilfen

const M = 111320;
const meters = (o, [lng, lat]) => [(lng - o[0]) * M * Math.cos((o[1] * Math.PI) / 180), (lat - o[1]) * M];
const centroid = (f) => {
  const r = f.geometry.coordinates[0].slice(0, -1);
  return [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];
};
const polyDist = (p, pts) => {
  const q = pts.map((x) => meters(p, x));
  let best = Infinity;
  for (let i = 1; i < q.length; i++) {
    const [a, b] = [q[i - 1], q[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const t = Math.max(0, Math.min(1, -(a[0] * dx + a[1] * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(a[0] + t * dx, a[1] + t * dy));
  }
  return best;
};
const SIGN_OF = (parts) => {
  const colors = new Set(parts.map((p) => p.color));
  if (colors.has('#2fbf71')) return 'signal';
  if (colors.has('#f2c230')) return 'main';
  if (colors.has('#1f5fbf')) return 'zebra';
  const red = parts.find((p) => p.color === '#c8262c');
  if (red) return red.rank === 7 ? 'stop' : 'yield';
  return 'other';
};

/** Schilder/Signale je Arm des Knotens (Zuordnung über den nächsten Straßenzug) */
async function signsByArm(app, key) {
  const r = await app.checkRender();
  const built = Array.isArray(r) ? null : r.built;
  if (!built) throw new ExpectError('keine Darstellung');
  const { roads } = await app.view();
  const info = built.junctions.get(key);
  const byId = new Map(roads.map((x) => [x.id, x]));
  const sids = new Map();
  for (const f of built.decor.features) if (f.properties.node === info.key && f.properties.kind === 'sign') (sids.get(f.properties.sid) ?? sids.set(f.properties.sid, []).get(f.properties.sid)).push(f);
  const out = {};
  for (const parts of sids.values()) {
    const c = centroid(parts[0]);
    let best = null, d = Infinity;
    for (const a of info.arms) {
      const rd = byId.get(a.roadId);
      const dd = rd ? polyDist(c, rd.points) : Infinity;
      if (dd < d) [d, best] = [dd, a.armId];
    }
    (out[best] ??= []).push(SIGN_OF(parts.map((p) => p.properties)));
  }
  return Object.fromEntries(Object.keys(out).sort().map((k) => [k, out[k].sort()]));
}
const sorted = (o) => o && Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
const settingsOf = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes[id]?.junction ?? null)), id);
async function pickNode(app, x, y) {
  await app.ev(() => document.activeElement?.blur());
  await app.key('Escape');
  await app.click(x, y);
  await app.settled();
  const id = await app.ev(() => window.__streetlab.editor.selectedNode);
  if (!id) throw new ExpectError(`Klick ${x}/${y} wählt keinen Knoten`);
  return id;
}
/** Arm-ID je Zeile „Zufahrten“ */
async function armRows(app) {
  const order = await app.ev(() => {
    const S = window.__streetlab;
    const net = S.store.project.net;
    const i = S.editor.getInfo(S.editor.selectedNode);
    const outer = new Set(i.arms.map((a) => a.armId));
    return i.nodes.filter((m) => net.nodes[m]).flatMap((m) => S.net.armsAt(net, m).map(({ c, end }) => `${c.id}:${end}`)).filter((a) => outer.has(a));
  });
  const labels = await app.page.locator('#panel .arm').evaluateAll((els) => els.map((e) => e.dataset.arm));
  if (labels.length !== order.length) throw new ExpectError(`Zufahrten im Inspektor: ${labels.length}, Arme: ${order.length}`);
  return Object.fromEntries(order.map((a, i) => [a, i]));
}
async function chooseRole(app, row, value) {
  await app.page.locator('#panel .arm').nth(row).locator('select[data-action=role]').selectOption(value);
  await app.settled();
}
async function healthy(app, note) {
  const n = await app.checkNet();
  if (n.length) throw new ExpectError(`${note}Netz ungültig: ${n.slice(0, 3).join(' · ')}`);
  const r = await app.checkRender();
  const errs = Array.isArray(r) ? r : r.errs;
  if (errs.length) throw new ExpectError(`${note}Darstellung: ${errs.slice(0, 3).join(' · ')}`);
}

// ---------------------------------------------------------------- Editor

test('Regelung je Arm: Ampel/Vorfahrt gewähren/Stopp am richtigen Arm, Rückgängig, Wiederholen, Neuladen', { project: STAR(), timeout: 120000 }, async ({ app, expect }) => {
  const id = await pickNode(app, 0, 0);
  await app.page.locator('#panel select[data-action=control]').selectOption('signals');
  await app.settled();
  const rows = await armRows(app);
  expect(Object.keys(rows).sort(), 'Arme').toEqual(['n:b', 'o:b', 's:b', 'w:b']);
  let s = await signsByArm(app, id);
  expect(s, 'Ampel an allen vier Zufahrten').toEqual({ 'n:b': ['signal'], 'o:b': ['signal'], 's:b': ['signal'], 'w:b': ['signal'] });
  await chooseRole(app, rows['s:b'], 'yield');
  await chooseRole(app, rows['n:b'], 'stop');
  const want = { 'n:b': ['stop'], 'o:b': ['signal'], 's:b': ['yield'], 'w:b': ['signal'] };
  expect(sorted((await settingsOf(app, id)).roles), 'Regelung je Arm gespeichert').toEqual({ 'n:b': 'stop', 's:b': 'yield' });
  expect(await signsByArm(app, id), 'Schilder und Signale je Arm').toEqual(want);
  await healthy(app, 'eingestellt: ');
  // Rückgängig: Norden wieder Ampel
  await app.ev(() => document.activeElement?.blur());
  await app.undo();
  expect(sorted((await settingsOf(app, id)).roles), 'Strg+Z').toEqual({ 's:b': 'yield' });
  expect((await signsByArm(app, id))['n:b'], 'Strg+Z: Norden Ampel').toEqual(['signal']);
  await app.redo();
  expect(await signsByArm(app, id), 'Strg+Y').toEqual(want);
  await app.reload();
  const st = (await settingsOf(app, id)).roles;
  expect([st['n:b'], st['s:b'], Object.keys(st).length], 'Neuladen: Regelung').toEqual(['stop', 'yield', 2]);
  expect(await signsByArm(app, id), 'Neuladen: Schilder').toEqual(want);
  // Inspektor zeigt den Stand
  await pickNode(app, 0, 0);
  const r2 = await armRows(app);
  expect(await app.page.locator('#panel .arm').nth(r2['s:b']).locator('select[data-action=role]').inputValue(), 'Inspektor Süden').toBe('yield');
  await healthy(app, 'nach Neuladen: ');
});

// ---------------------------------------------------------------- Simulation

const SIM = { start: 8 * 3600, profile: 'konstant', flow: 300, prefill: true };
const MIXED = () => STAR({ sim: SIM, junctions: { [jkey(0, 0)]: { kind: 'cross', radius: 8, crossing: 'none', bikeCrossing: false, stopLines: true, control: 'signals', roles: { 's:b': 'yield' }, rbRadius: 15, rbLane: 6.5, rbLanes: 1 } } });

test('Simulation: Ampelarme fahren nach Plan, Vorfahrt-gewähren-Arm wartet auf Lücken', { project: MIXED(), timeout: 180000 }, async ({ app, expect }) => {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
  });
  await expect.poll(() => app.ev(() => !!window.__streetlab.sim.net), { message: 'Simulation gestartet', timeout: 30000 });
  const r = await app.ev(async () => {
    const S = window.__streetlab;
    const Mod = await import('/src/sim.ts');
    const Sig = await import('/src/simsignal.ts');
    const net = S.sim.net;
    const plain = structuredClone({ nodes: net.nodes, edges: net.edges, conns: net.conns });
    const sim = new Mod.Simulation({ ...plain, toLocal: net.toLocal, toLngLat: net.toLngLat }, S.sim.config());
    sim.populate(sim.autoCount());
    const node = [...sim.net.nodes.values()].find((n) => n.kind === 'junction');
    const armOf = (e) => {
      const sh = e.lanes.find((l) => l.cls === 'car').shape;
      const q = sh[0];
      const a = Math.atan2(q[1] - node.pos[1], q[0] - node.pos[0]);
      return ['O', 'N', 'W', 'S'][((Math.round(a / (Math.PI / 2)) % 4) + 4) % 4];
    };
    const edgeById = new Map(sim.net.edges.map((e) => [e.id, e]));
    const unsig = sim.net.conns.filter((c) => armOf(edgeById.get(c.from)) === 'S').map((c) => !!c.unsignalled);
    const moves = Sig.movements(sim.net).get(node.id) ?? [];
    const pass = { O: 0, N: 0, W: 0, S: 0 }, red = { O: 0, N: 0, W: 0, S: 0 }, why = new Set();
    const crossed = new Map();
    for (let i = 0; i < 6000; i++) {
      sim.step(0.1);
      for (const v of sim.vehicles) {
        const t = v.track;
        if (t.lane && v.exit && armOf(t.lane.edge) === 'S' && v.why) why.add(v.why);
        let ex = null;
        if (t.lane && v.exit && v.s >= v.exit.stop) ex = v.exit;
        else if (t.conn && v.prev?.lane) ex = v.prev.lane.outs.find((o) => o.conn === t);
        if (!ex || crossed.get(v) === ex || ex.conn.conn.node.kind !== 'junction') continue;
        crossed.set(v, ex);
        const arm = armOf(ex.conn.conn.from);
        pass[arm]++;
        if (sim.signalFor(node.id, ex.conn.conn.from.id) === 'red') red[arm]++;
      }
    }
    return { control: node.control, unsig, sMoves: moves.filter((m) => armOf(edgeById.get(m.edge)) === 'S').length, pass, red, why: [...why], heads: sim.signalHeads().length };
  });
  expect(r.control, 'Knoten mit Ampel').toBe('signals');
  expect(r.unsig.length > 0 && r.unsig.every(Boolean), 'Süden ohne Ampel').toBe(true);
  expect(r.sMoves, 'Süden nicht im Signalplan').toBe(0);
  for (const a of ['O', 'N', 'W', 'S']) expect(r.pass[a], `Durchfahrten aus ${a}`).toBeGreaterThan(15);
  expect(r.why.includes('yield'), `Süden wartet auf Lücken (${r.why.join(', ')})`).toBe(true);
  expect(r.why.includes('red'), 'Süden hat kein Rot').toBe(false);
  for (const a of ['O', 'N', 'W']) expect(r.red[a], `${a}: Durchfahrten bei Rot`).toBeLessThan(Math.ceil(r.pass[a] * 0.15) + 1);
  app.record('teilsignal', { pass: r.pass, red: r.red });
});

// ---------------------------------------------------------------- Bilder der Problemstellen

const SPOTS = [
  { name: 'vaihingen-universitaetsstrasse', file: 'osm-vaihingen-universitaetsstrasse.json', box: [9.1100, 48.7450, 9.1165, 48.7482], view: [9.1131, 48.7465, 18.2] },
  { name: 'heslach-burgstallstrasse', file: 'osm-heslach-burgstallstrasse.json', box: [9.1415, 48.7530, 9.1485, 48.7562], view: [9.1452, 48.7546, 18.2] },
  { name: 'boeblinger-strasse', file: 'osm-boeblinger-strasse.json', box: [9.1283, 48.7390, 9.1323, 48.7413], view: [9.1303, 48.7401, 18.8] },
  { name: 'schattenring-gaeubahntunnel', file: 'osm-schattenring-gaeubahntunnel.json', box: [9.1155, 48.7560, 9.1245, 48.7600], view: [9.1200, 48.7581, 17.6] },
];

if (process.env.CONTROL_SHOTS)
  for (const spot of SPOTS)
    test(`Bild: ${spot.name}`, { timeout: 240000 }, async ({ page, app }) => {
      const idx = indexData(JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', spot.file), 'utf8')));
      let n = 0;
      await page.route(/\/src\/osmworker\.ts/, async (route) => {
        try {
          const res = await route.fetch();
          const body = await res.text();
          const seed = (hashSeed(spot.name) + 7919 * ++n) >>> 0;
          const prelude = `{let a=${seed};Math.random=()=>{a=(a+0x6d2b79f5)|0;let t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};}\n`;
          await route.fulfill({ response: res, body: prelude + body });
        } catch {
          /* Seite geschlossen */
        }
      });
      app.net.onOverpass = (route) => {
        const box = boxOfQuery(route.request().postData());
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(box ? overpass(idx, box) : { elements: [] }) });
      };
      await app.ev(() => (window.__streetlab.fastOverpass = true));
      const [w, s, e, nn] = spot.box;
      const [x0, y0] = xy([w, s]), [x1, y1] = xy([e, nn]);
      await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: c, zoom: z }), [[(w + e) / 2, (s + nn) / 2], 15.6]);
      await app.settled();
      await app.tool('import');
      const ring = [];
      const edge = (p, q) => {
        for (let k = 0; k < 12; k++) ring.push([p[0] + ((q[0] - p[0]) * k) / 12, p[1] + ((q[1] - p[1]) * k) / 12]);
      };
      edge([x0, y0], [x1, y0]);
      edge([x1, y0], [x1, y1]);
      edge([x1, y1], [x0, y1]);
      edge([x0, y1], [x0, y0]);
      ring.push([x0, y0]);
      const pts = [];
      for (const [x, y] of ring) pts.push(await app.px(x, y));
      await page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
      await page.mouse.down();
      for (const q of pts.slice(1)) await page.mouse.move(q.x, q.y, { steps: 2 });
      await page.mouse.up();
      await page.waitForSelector('[data-dialog="osm-import"]', { timeout: 5000 });
      await page.click('[data-action="osm-run"]');
      await page.waitForSelector('[data-dialog="osm-done"]', { timeout: 180000 });
      await page.waitForFunction(() => !window.__streetlab.importer.busy, null, { timeout: 60000, polling: 50 });
      await app.key('Escape');
      await app.ev(() => window.__streetlab.editor.setMode('select'));
      await app.ev(([c, z]) => void window.__streetlab.map.jumpTo({ center: [c[0], c[1]], zoom: z }), [[spot.view[0], spot.view[1]], spot.view[2]]);
      await app.settled();
      await page.waitForTimeout(500);
      await page.locator('#map').screenshot({ path: join(process.env.CONTROL_SHOTS, `${spot.name}-${process.env.CONTROL_LABEL ?? 'nachher'}.png`) });
    });
