// Simulation folgt Inspektor und Kreuzungseditor: Tempo, Regelung, Spurverbindungen, Einbahn, Klassen, Abbiegespur, Kreisel.
import { ExpectError, expect, ll, test, xy } from './lib.mjs';

// ---------------------------------------------------------------- Szenen (altes Format, Meter)

/** Querschnitt mit festen Streifen-IDs */
const strips = (pre, spec) => spec.map(([type, width, dir = 1], i) => ({ id: `${pre}${i}`, type, width, dir, lineRight: 'auto' }));
const EINS = [['sidewalk', 2.5], ['drive', 3.25, -1], ['drive', 3.25, 1], ['sidewalk', 2.5]];
const RAD = [['sidewalk', 2.5], ['bike', 2, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['bike', 2, 1], ['sidewalk', 2.5]];
const ZWEI = [['sidewalk', 3], ['drive', 3.25, -1], ['drive', 3.25, -1], ['drive', 3.25, 1], ['drive', 3.25, 1], ['sidewalk', 3]];
const road = (id, name, pts, spec) => ({ id, name, points: pts.map(([x, y]) => ll(x, y)), profile: strips(`${id}.`, spec), smooth: true });
/** feste Nachfrage: 08:00, gleichmäßig, mit Verkehr beginnen */
const SIM = { start: 8 * 3600, profile: 'konstant', flow: 250, prefill: true };
const jkey = (x, y) => ll(x, y).map((v) => v.toFixed(8)).join(',');
const scene = (roads, { center = [0, 0], zoom = 17.5, junctions, sim = SIM } = {}) => ({
  version: 1,
  name: 'Regeln',
  basemap: 'none',
  view: { center: ll(...center), zoom },
  roads,
  sim,
  ...(junctions ? { junctions } : {}),
});
const CTRL = (control) => ({ kind: 'cross', radius: 6, crossing: 'none', bikeCrossing: true, stopLines: control !== 'none', control, rbRadius: 15, rbLane: 6.5, rbLanes: 1 });

/** Hauptstraße (West→Ost) × Querstraße (Süd→Nord), Knoten in der Mitte */
const cross4 = ({ spec = EINS, ns = spec, len = 150, control, sim } = {}) =>
  scene([road('ow', 'Hauptstraße', [[-len, 0], [0, 0], [len, 0]], spec), road('ns', 'Querstraße', [[0, -len], [0, 0], [0, len]], ns)], {
    zoom: 17.2,
    sim,
    ...(control ? { junctions: { [jkey(0, 0)]: CTRL(control) } } : {}),
  });

/** zwei mal zwei Straßen: Block mit vier Kreuzungen, Umwege möglich */
const GRID = () =>
  scene(
    [
      road('h1', 'Untere Straße', [[-150, 0], [0, 0], [100, 0], [250, 0]], EINS),
      road('h2', 'Obere Straße', [[-150, 100], [0, 100], [100, 100], [250, 100]], EINS),
      road('v1', 'Linke Straße', [[0, -150], [0, 0], [0, 100], [0, 250]], EINS),
      road('v2', 'Rechte Straße', [[100, -150], [100, 0], [100, 100], [100, 250]], EINS),
    ],
    { center: [50, 50], zoom: 16.6, sim: { ...SIM, flow: 150 } },
  );

/** lange Straße (800 m) mit Einmündung bei x = −300 */
const LONG = () =>
  scene([road('lang', 'Lange Straße', [[-400, 0], [-300, 0], [400, 0]], EINS), road('seite', 'Seitenstraße', [[-300, 0], [-300, -120]], EINS)], {
    center: [0, 0],
    zoom: 15.8,
    sim: { ...SIM, flow: 300 },
  });

// ---------------------------------------------------------------- Werkzeug in der Seite

/**
 * Hilfen in der Seite: Zwilling der Simulation (gleiches Netz, gleiche Einstellungen, gleicher
 * Seed wie der Worker), Lage der Arme, Fahrzeugumrisse, Konfliktpunkte, Einfahrten.
 */
function installKit() {
  if (window.__kit) return window.__kit.load();
  const S = window.__streetlab;
  const K = {};
  window.__kit = K;
  K.load = async () => {
    K.N ??= await import('/src/network.ts');
    K.M ??= await import('/src/sim.ts');
  };
  /** Netz der laufenden Simulation (genau das an den Worker gegebene) */
  K.net = () => S.sim.net;
  /** Zwilling: neue Simulation auf einer Kopie des Netzes */
  K.twin = (net = S.sim.net, { prefill } = {}) => {
    const plain = structuredClone({ nodes: net.nodes, edges: net.edges, conns: net.conns });
    const sim = new K.M.Simulation({ ...plain, toLocal: net.toLocal, toLngLat: net.toLngLat }, S.sim.config());
    if (prefill ?? S.sim.settings().prefill) sim.populate(sim.autoCount());
    return sim;
  };
  /** dt-Schritte von 0,1 s; fn alle `every` Schritte */
  K.run = (sim, seconds, every, fn) => {
    const n = Math.round(seconds * 10);
    for (let i = 1; i <= n; i++) {
      sim.step(0.1);
      if (fn && i % every === 0) fn(sim, i);
    }
  };
  K.dirOf = (v) => {
    const a = Math.atan2(v[1], v[0]);
    return ['O', 'N', 'W', 'S'][((Math.round(a / (Math.PI / 2)) % 4) + 4) % 4];
  };
  /** Knoten nahe Länge/Breite */
  K.nodeAt = (net, lngLat) => {
    const p = net.toLocal(lngLat);
    let best = null, bd = Infinity;
    for (const n of net.nodes.values()) {
      const d = Math.hypot(n.pos[0] - p[0], n.pos[1] - p[1]);
      if (d < bd) [best, bd] = [n, d];
    }
    return bd < 3 ? best : null;
  };
  /** Richtung, aus der eine Kante kommt bzw. in die sie führt (vom Knoten aus) */
  K.armDir = (e, node) => {
    const pts = e.lanes.find((l) => l.cls !== 'ped')?.shape ?? e.shape;
    const q = e.to === node.id ? pts[0] : pts[pts.length - 1];
    return K.dirOf([q[0] - node.pos[0], q[1] - node.pos[1]]);
  };
  /** Kante am Knoten: 'in' kommt aus Richtung dir, 'out' führt in Richtung dir */
  K.edge = (net, node, kind, dir) => net.edges.find((e) => (kind === 'in' ? e.to === node.id : e.from === node.id) && K.armDir(e, node) === dir) ?? null;
  // ---- Umrisse
  const W = { car: 1.8, van: 2.0, truck: 2.4, bus: 2.5, bike: 0.7, tram: 2.4 };
  /** Paare sich überlappender Fahrzeuge (Rechtecke, je 0,2 m Spiel) */
  K.overlaps = (sim) => {
    const r = sim.vehicles.map((v) => {
      const { p, h } = sim.vehiclePose(v);
      const L = Math.max(0.2, (v.len - 0.4) / 2), B = Math.max(0.1, (W[v.kind] - 0.2) / 2);
      return { v, p, h, n: [-h[1], h[0]], L, B, R: Math.hypot(L, B), lv: sim.levelOf(v) };
    });
    const out = [];
    const ext = (x, a) => x.L * Math.abs(x.h[0] * a[0] + x.h[1] * a[1]) + x.B * Math.abs(x.n[0] * a[0] + x.n[1] * a[1]);
    for (let i = 0; i < r.length; i++)
      for (let j = i + 1; j < r.length; j++) {
        const a = r[i], b = r[j];
        if (a.lv !== b.lv) continue;
        const d = [b.p[0] - a.p[0], b.p[1] - a.p[1]];
        if (Math.hypot(d[0], d[1]) > a.R + b.R) continue;
        let sep = false;
        for (const ax of [a.h, a.n, b.h, b.n]) if (Math.abs(d[0] * ax[0] + d[1] * ax[1]) > ext(a, ax) + ext(b, ax)) sep = true;
        if (!sep) out.push({ a: a.v.id, b: b.v.id, ta: a.v.track.id, tb: b.v.track.id, at: [+a.p[0].toFixed(1), +a.p[1].toFixed(1)] });
      }
    return out;
  };
  // ---- Konfliktpunkte zweier Fahrwege
  const cache = new Map();
  /** erster Schnittpunkt der Mittellinien: Bogenlängen [hier, dort] oder null */
  K.crossing = (ta, tb) => {
    const key = ta.id + '|' + tb.id;
    if (cache.has(key)) return cache.get(key);
    let hit = null;
    for (let i = 1; i < ta.pts.length && !hit; i++)
      for (let j = 1; j < tb.pts.length; j++) {
        const [p, q] = [ta.pts[i - 1], ta.pts[i]], [u, w] = [tb.pts[j - 1], tb.pts[j]];
        const r = [q[0] - p[0], q[1] - p[1]], s = [w[0] - u[0], w[1] - u[1]];
        const den = r[0] * s[1] - r[1] * s[0];
        if (Math.abs(den) < 1e-9) continue;
        const t = ((u[0] - p[0]) * s[1] - (u[1] - p[1]) * s[0]) / den;
        const k = ((u[0] - p[0]) * r[1] - (u[1] - p[1]) * r[0]) / den;
        if (t < 0 || t > 1 || k < 0 || k > 1) continue;
        hit = [ta.cum[i - 1] + t * Math.hypot(r[0], r[1]), tb.cum[j - 1] + k * Math.hypot(s[0], s[1])];
        break;
      }
    cache.set(key, hit);
    return hit;
  };
  /**
   * Kreuzende Fahrwege im selben Knoten: zwei Fahrzeuge, die den Schnittpunkt beide noch vor sich
   * haben (ahead) bzw. ihn gleichzeitig belegen (zone, ±1 m).
   */
  K.conflicts = (sim) => {
    const byNode = new Map();
    for (const v of sim.vehicles) {
      const c = v.track.conn;
      if (!c || c.node.kind !== 'junction' || c.node.ring) continue;
      (byNode.get(c.node.id) ?? byNode.set(c.node.id, []).get(c.node.id)).push(v);
    }
    const ahead = [], zone = [];
    for (const list of byNode.values())
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          const ca = a.track.conn, cb = b.track.conn;
          if (ca.from.id === cb.from.id || ca.to === cb.to) continue;
          const x = K.crossing(a.track, b.track);
          if (!x) continue;
          const pa = a.s - a.len < x[0] + 1 && a.s < x[0] + 25, pb = b.s - b.len < x[1] + 1 && b.s < x[1] + 25;
          const ia = a.s > x[0] - 1 && a.s - a.len < x[0] + 1, ib = b.s > x[1] - 1 && b.s - b.len < x[1] + 1;
          const rec = { a: a.id, b: b.id, from: [ca.from.id, cb.from.id], t: +sim.time.toFixed(1), s: [+(a.s - x[0]).toFixed(1), +(b.s - x[1]).toFixed(1)] };
          if (pa && pb && a.s <= x[0] + 1 && b.s <= x[1] + 1) ahead.push(rec);
          if (ia && ib) zone.push(rec);
        }
    return { ahead, zone };
  };
  /**
   * Einfahrten in Kreuzungen: je Fahrzeug die kleinste Geschwindigkeit auf den letzten 3 m vor
   * der Haltlinie (min = Infinity: dort nie gesehen).
   */
  K.entries = () => {
    const state = new Map();
    const events = [];
    return {
      events,
      update(sim) {
        for (const v of sim.vehicles) {
          let st = state.get(v.id);
          if (!st) state.set(v.id, (st = { min: Infinity, lane: null, edge: null, route: null }));
          const t = v.track;
          if (t.lane) {
            const ex = v.exit;
            if (ex && ex.conn.conn.node.kind === 'junction') {
              const d = ex.stop - v.s;
              if (d < 3 && d > -2) {
                if (st.min === Infinity) st.flag = v.stopped;
                st.min = Math.min(st.min, v.v);
              }
            }
            st.lane = t.lane.lane.index;
            st.edge = t.lane.edge.id;
            st.next = v.route && v.ri + 1 < v.route.length ? v.route[v.ri + 1] : -1;
            st.on = true;
          } else if (t.conn && st.on) {
            st.on = false;
            if (t.conn.node.kind === 'junction')
              events.push({ id: v.id, kind: v.kind, node: t.conn.node.id, from: t.conn.from.id, to: t.conn.to.lane.edge.id, lane: st.lane, turn: t.conn.turn, min: st.min, flag: !!st.flag, next: st.next, t: +sim.time.toFixed(1) });
            st.min = Infinity;
          }
        }
      },
    };
  };
  /** Bild des Workers lesen: Lage (Länge/Breite), Richtung, Tempo und Form je Fahrzeug */
  K.frame = () => {
    const f = S.sim.layer.frame;
    if (!f) return [];
    const MESH = ['car', 'van', 'truck', 'bus', 'bike', 'tram', 'signal'];
    const out = [];
    let i = 0;
    for (let g = 0; g < 3; g++)
      for (let m = 0; m < MESH.length; m++)
        for (let c = 0; c < (f.counts[g * MESH.length + m] ?? 0); c++, i++) {
          if (MESH[m] === 'signal') continue;
          const o = i * 7;
          const mx = f.buf[o] + f.ref[0], my = f.buf[o + 1] + f.ref[1];
          const lng = mx * 360 - 180;
          const lat = (360 / Math.PI) * Math.atan(Math.exp(((180 - my * 360) * Math.PI) / 180)) - 90;
          out.push({ mesh: MESH[m], lng, lat, hx: f.buf[o + 2], hy: f.buf[o + 3], v: f.buf[o + 6] });
        }
    return out;
  };
  return K.load();
}

const kit = (app) => app.ev(installKit);

// ---------------------------------------------------------------- Bedienung

/** Simulation starten und sofort anhalten (Uhr läuft nur beim Vorspulen: fest) */
async function launchPaused(app) {
  await app.ev(() => {
    const s = window.__streetlab.sim;
    s.start();
    s.pause();
  });
  return expect.poll(() => app.ev(() => window.__streetlab.sim.stats && window.__streetlab.sim.net && { ...window.__streetlab.sim.stats }), { message: 'Simulation gestartet' });
}

/** Vorspulen im Worker; wartet auf die Kennzahlen danach */
async function fastForward(app, seconds) {
  const t0 = await app.ev(() => window.__streetlab.sim.stats?.time ?? 0);
  await app.ev((s) => window.__streetlab.sim.fastForward(s), seconds);
  return expect.poll(
    () => app.ev((t) => {
      const S = window.__streetlab.sim;
      return S.stats && S.stats.time >= t - 1e-6 && S.progress === null && { ...S.stats };
    }, t0 + seconds),
    { timeout: 60000, message: `Vorspulen ${seconds} s` },
  );
}

/**
 * Änderung über die Oberfläche, während die Simulation besteht: danach rechnet der Worker mit dem
 * neuen Netz weiter, die Uhr läuft dort weiter, wo sie war (kein Neustart).
 */
async function liveChange(app, action, note) {
  const before = await app.ev(() => {
    const S = window.__streetlab.sim;
    window.__kitPrev = { stats: S.stats, net: S.net, frames: S.frames };
    return { time: S.stats?.time ?? null, active: S.active, clock: S.stats?.clock ?? null };
  });
  expect(before.active, `${note}: Simulation besteht vor der Änderung`).toBe(true);
  await action();
  await app.settled();
  const after = await expect.poll(
    () =>
      app.ev(() => {
        const S = window.__streetlab.sim, P = window.__kitPrev;
        // neues Netz: Worker neu mit gleicher Uhr; nur Eigenschaften: Einstellungen an den laufenden Worker
        return S.net !== P.net && S.stats !== P.stats && { time: S.stats.time, clock: S.stats.clock, active: S.active, restarted: S.frames > P.frames };
      }),
    { message: `${note}: Simulation übernimmt das neue Netz` },
  );
  expect(after.time, `${note}: Uhr läuft weiter (kein Neustart)`).toBe(before.time);
  expect(after.clock, `${note}: Uhrzeit unverändert`).toBe(before.clock);
  const clockText = await app.page.locator('[data-status=clock] b').first().innerText();
  const hms = (c) => [Math.floor((c % 86400) / 3600), Math.floor((c % 3600) / 60), Math.floor(c % 60)].map((x) => String(x).padStart(2, '0')).join(':');
  expect(clockText, `${note}: Uhr in der Statusleiste`).toBe(hms(before.clock));
  return after;
}

/** Kreuzung anklicken: Knoten gewählt, Inspektor zeigt den Knotenpunkt */
async function pickNode(app, x, y) {
  await app.click(x, y);
  await app.settled();
  const id = await app.ev(() => window.__streetlab.editor.selectedNode);
  if (!id) throw new ExpectError(`Klick ${x}/${y} wählt keinen Knoten`);
  return id;
}

/** Straße anklicken: Straßenzug gewählt */
async function pickRoad(app, x, y) {
  await app.key('Escape');
  await app.click(x, y);
  await app.settled();
  const id = await app.ev(() => window.__streetlab.editor.selectedId);
  if (!id) throw new ExpectError(`Klick ${x}/${y} wählt keine Straße`);
  return id;
}

/** Straßenzug, dessen Punkte alle pred erfüllen */
async function corridorWhere(app, pred, note) {
  const cs = (await app.corridors()).filter((c) => c.points.every(pred));
  if (cs.length !== 1) throw new ExpectError(`${note}: ${cs.length} Straßenzüge gefunden`);
  return cs[0].id;
}

const armSel = (label) => `#panel .arm[data-arm="${label}"]`;
async function chooseControl(app, value) {
  await app.page.locator('#panel select[data-action=control]').selectOption(value);
  await app.settled();
}
async function chooseRole(app, arm, role) {
  await app.page.locator(`${armSel(arm)} select[data-action=role]`).selectOption(role);
  await app.settled();
}
const nodeSettings = (app, id) => app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.nodes[id]?.junction ?? null)), id);
const simNode = (app, x, y) => app.ev((p) => {
  const n = window.__kit.nodeAt(window.__streetlab.sim.net, p);
  return n && { id: n.id, control: n.control, kind: n.kind, junctionKind: n.junctionKind, ring: n.ring ?? null };
}, ll(x, y));

/** Vorlage über den Inspektor anwenden */
async function applyPreset(app, name) {
  await app.page.locator('#panel [data-action=preset]').click();
  const tile = app.page.locator('#dock [data-dialog=presets] .preset', { has: app.page.locator('.preset-name', { hasText: new RegExp(`^${name}$`) }) });
  await tile.click();
  await app.settled();
}

/** Arm-ID je Beschriftung im Inspektor (Reihenfolge wie im Inspektor) */
async function armIds(app) {
  const order = await app.ev(() => {
    const S = window.__streetlab;
    const net = S.store.project.net;
    const i = S.editor.getInfo(S.editor.selectedNode);
    const outer = new Set(i.arms.map((a) => a.armId));
    return i.nodes.filter((m) => net.nodes[m]).flatMap((m) => S.net.armsAt(net, m).map(({ c, end }) => `${c.id}:${end}`)).filter((a) => outer.has(a));
  });
  const labels = await app.page.locator('#panel .arm').evaluateAll((els) => els.map((e) => e.dataset.arm));
  if (labels.length !== order.length) throw new ExpectError(`Zufahrten im Inspektor: ${labels.length}, Arme: ${order.length}`);
  return Object.fromEntries(labels.map((l, i) => [l, order[i]]));
}

/** Spurende in der Karte anklicken (Lage aus den Kreuzungsdaten) */
async function clickLane(app, lane) {
  const p = await app.px(...xy(lane.pos));
  await app.page.mouse.move(p.x, p.y, { steps: 3 });
  await app.page.mouse.down();
  await app.page.mouse.up();
  await app.settled();
}
const junctionInfo = (app) => app.ev(() => {
  const e = window.__streetlab.editor;
  return JSON.parse(JSON.stringify(e.getInfo(e.selectedNode)));
});

/** Zahl aus den Kennzahlen der Seitenleiste */
async function statValue(app, label) {
  const rows = await app.page.locator('#sim-stats > div').evaluateAll((els) => els.map((e) => [e.querySelector('span')?.textContent, e.querySelector('b')?.textContent]));
  const row = rows.find((r) => r[0] === label);
  if (!row) throw new ExpectError(`Kennzahl „${label}“ fehlt (${rows.map((r) => r[0]).join(', ')})`);
  return { text: row[1], value: parseFloat(row[1].replace(',', '.')) };
}

const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

// ================================================================ Tests

test('Höchstgeschwindigkeit 30 statt 50 im Inspektor: Fahrzeuge auf der Straße höchstens 30 km/h, ⌀ Geschwindigkeit sinkt', { project: LONG(), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  const longId = await corridorWhere(app, (p) => p[0] > -305 && Math.abs(p[1]) < 1, 'lange Straße (700 m)');
  await launchPaused(app);
  // Zwilling mit 50 km/h
  const measure = () =>
    app.ev((rid) => {
      const K = window.__kit;
      const sim = K.twin();
      let n = 0, sum = 0, max = 0, kpi = 0, kn = 0, other = 0;
      K.run(sim, 300, 10, (s, i) => {
        for (const v of s.vehicles) {
          const l = v.track.lane;
          if (!l || l.lane.cls !== 'car') continue;
          if (l.edge.roadId !== rid) {
            other = Math.max(other, v.v);
            continue;
          }
          n++;
          sum += v.v;
          if (v.s > 40) max = Math.max(max, v.v);
        }
        if (i % 100 === 0) (kpi += s.stats().meanSpeed), kn++;
      });
      const speeds = [...new Set(sim.net.edges.filter((e) => e.roadId === rid).map((e) => e.speed * 3.6))];
      return { n, mean: (sum / n) * 3.6, max: max * 3.6, kpi: (kpi / kn) * 3.6, other: other * 3.6, speeds, arrived: sim.stats().arrived };
    }, longId);
  const a = await measure();
  expect(a.speeds.map((v) => round(v, 1)), 'Netz vorher: 50 km/h (ohne Schild)').toEqual([50]);
  expect(a.n, 'Fahrzeuge auf der langen Straße (50)').toBeGreaterThan(200);
  expect(a.mean, '⌀ auf der Straße mit 50').toBeGreaterThan(38);
  const ffA = await fastForward(app, 120);
  const uiA = await statValue(app, '⌀ Geschwindigkeit');
  expect(uiA.text, 'Kennzahl in km/h').toMatch(/^\d+ km\/h$/);

  // Inspektor: Straße wählen, 30 km/h
  expect(await pickRoad(app, 150, 0), 'lange Straße gewählt').toBe(longId);
  const sel = page.locator('#panel select[data-action=speed]');
  expect(await sel.inputValue(), 'Höchstgeschwindigkeit vorher').toBe('');
  await liveChange(app, () => sel.selectOption('30'), 'Tempo 30');
  expect(await app.ev((id) => window.__streetlab.store.project.net.corridors[id].speed, longId), 'Straßenzug: speed').toBe(30);
  expect(await sel.inputValue(), 'Auswahl zeigt 30').toBe('30');
  const simSpeeds = await app.ev((rid) => [...new Set(window.__streetlab.sim.net.edges.map((e) => `${e.roadId === rid ? 'lang' : 'andere'}:${Math.round(e.speed * 3.6)}`))].sort(), longId);
  expect(simSpeeds, 'Netz der Simulation: nur die gewählte Straße 30').toEqual(['andere:50', 'lang:30']);

  const b = await measure();
  expect(b.n, 'Fahrzeuge auf der langen Straße (30)').toBeGreaterThan(200);
  expect(b.mean, '⌀ auf der Straße mit 30 (Toleranz 1,5 km/h)').toBeLessThanOrEqual(31.5);
  expect(b.max, 'schnellstes Fahrzeug nach 40 m (Wunschtempo bis +10 %, nähert sich von oben)').toBeLessThanOrEqual(34);
  expect(b.mean, '⌀ auf der Straße sinkt deutlich').toBeLessThan(a.mean - 8);
  expect(b.kpi, 'Kennzahl ⌀ Geschwindigkeit (Zwilling) niedriger als mit 50').toBeLessThan(a.kpi);
  expect(b.other, 'Seitenstraße bleibt schneller als 30').toBeGreaterThan(36);

  // Worker rechnet weiter: Fahrzeuge im Bild auf der langen Straße
  await app.key('Escape');
  const ffB = await fastForward(app, 180);
  expect(ffB.time, 'Uhr nach dem Vorspulen').toBeCloseTo(ffA.time + 180, 1e-6);
  const seen = (await app.ev(() => window.__kit.frame()))
    .map((f) => ({ ...f, p: xy([f.lng, f.lat]) }))
    .filter((f) => f.p[0] > -260 && f.p[0] < 380 && Math.abs(f.p[1]) < 6);
  expect(seen.length, 'Fahrzeuge im Bild auf der langen Straße').toBeGreaterThan(5);
  const fMax = Math.max(...seen.map((f) => f.v * 3.6));
  expect(fMax, 'Bild: schnellstes Fahrzeug auf der Straße').toBeLessThanOrEqual(34);
  const uiB = await statValue(app, '⌀ Geschwindigkeit');
  expect(uiB.value, `Kennzahl in der Seitenleiste (${uiA.text} → ${uiB.text})`).toBeLessThan(uiA.value);
  app.record('tempo', { a: [round(a.mean), round(a.kpi), a.n, a.arrived], b: [round(b.mean), round(b.max), round(b.kpi), b.n, b.arrived], ui: [uiA.text, uiB.text], frame: [seen.length, round(fMax)] });
  await app.expectHealthy();
});

/** Einfahrten und Konflikte im Zwilling über `seconds` Sekunden */
const observeEntries = (app, seconds) =>
  app.ev((sec) => {
    const K = window.__kit;
    const sim = K.twin();
    const tr = K.entries();
    let over = [], ahead = [], zone = [];
    K.run(sim, sec, 1, (s) => {
      tr.update(s);
      const o = K.overlaps(s);
      if (o.length) over.push(...o.map((x) => ({ ...x, t: +s.time.toFixed(1) })));
      const c = K.conflicts(s);
      ahead.push(...c.ahead);
      zone.push(...c.zone);
    });
    const net = sim.net;
    const node = [...net.nodes.values()].find((n) => n.kind === 'junction');
    const dirOf = Object.fromEntries(net.edges.filter((e) => e.to === node.id).map((e) => [e.id, K.armDir(e, node)]));
    const outDir = Object.fromEntries(net.edges.filter((e) => e.from === node.id).map((e) => [e.id, K.armDir(e, node)]));
    const ev = tr.events.map((e) => ({ ...e, dir: dirOf[e.from], out: outDir[e.to], stopped: e.min < 0.3 }));
    return { ev, over: over.slice(0, 5), overN: over.length, ahead: ahead.slice(0, 5), aheadN: ahead.length, zone: zone.slice(0, 5), zoneN: zone.length, arrived: sim.stats().arrived, vehicles: sim.vehicles.length };
  }, seconds);

const byDir = (ev) => Object.fromEntries(['W', 'O', 'S', 'N'].map((d) => [d, ev.filter((e) => e.dir === d)]));

test('Stopp an allen Zufahrten: jedes Fahrzeug hält an der Haltlinie, bevor es einfährt', { project: cross4({ control: 'stoplines', sim: { ...SIM, flow: 150 } }), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 30);
  const id = await pickNode(app, 0, 0);
  expect(await page.locator('#panel select[data-action=control]').inputValue(), 'Regelung vorher').toBe('stoplines');
  await liveChange(app, () => chooseControl(app, 'allstop'), 'Stopp an allen Zufahrten');
  expect((await nodeSettings(app, id)).control, 'Knoten: control').toBe('allstop');
  expect((await simNode(app, 0, 0)).control, 'Netz der Simulation: allstop').toBe('allstop');
  const r = await observeEntries(app, 400);
  const d = byDir(r.ev.filter((e) => e.kind !== 'bike'));
  for (const k of ['W', 'O', 'S', 'N']) expect(d[k].length, `Einfahrten aus ${k}`).toBeGreaterThan(5);
  const rolled = r.ev.filter((e) => !e.stopped);
  expect(r.ev.length, 'Einfahrten insgesamt').toBeGreaterThan(40);
  expect(
    rolled.length,
    `ohne Halt eingefahren (v auf den letzten 3 m nie < 0,3 m/s): ${rolled.slice(0, 4).map((e) => `#${e.id} aus ${e.dir} t=${e.t} vmin=${e.min === Infinity ? '–' : e.min.toFixed(2)}${e.flag ? ' (schon vorher als „gehalten“ markiert)' : ''}`).join(', ')}`,
  ).toBe(0);
  expect(r.overN, `überlappende Fahrzeuge ${JSON.stringify(r.over)}`).toBe(0);
  app.record('allstop', { n: r.ev.length, rolled: rolled.length, arrived: r.arrived, dirs: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.length])) });
  await app.expectHealthy();
});

test('Vorfahrt per Schild: nur Zufahrten mit Stopp halten an der Haltlinie, der Vorfahrt-Arm fährt durch', { project: cross4({ control: 'stoplines', sim: { ...SIM, flow: 150 } }), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 30);
  const id = await pickNode(app, 0, 0);
  await liveChange(app, () => chooseControl(app, 'priority'), 'Vorfahrt per Schild');
  expect(await page.locator('#panel .arm select[data-action=role]').count(), 'Rollen je Zufahrt sichtbar').toBe(4);
  const arms = await armIds(app);
  for (const [label, role] of [['Hauptstraße aus Westen', 'main'], ['Hauptstraße aus Osten', 'main'], ['Querstraße aus Süden', 'stop'], ['Querstraße aus Norden', 'stop']])
    await liveChange(app, () => chooseRole(app, label, role), `Rolle ${label}`);
  const st = await nodeSettings(app, id);
  expect(st.control, 'Knoten: control').toBe('priority');
  expect(st.roles, 'Knoten: Rollen').toEqual({ [arms['Hauptstraße aus Westen']]: 'main', [arms['Hauptstraße aus Osten']]: 'main', [arms['Querstraße aus Süden']]: 'stop', [arms['Querstraße aus Norden']]: 'stop' });
  expect((await simNode(app, 0, 0)).control, 'Netz der Simulation: priority').toBe('priority');
  const r = await observeEntries(app, 400);
  const ev = r.ev.filter((e) => e.kind !== 'bike');
  const stopArm = ev.filter((e) => e.dir === 'S' || e.dir === 'N');
  const mainArm = ev.filter((e) => e.dir === 'W' || e.dir === 'O');
  expect(stopArm.length, 'Einfahrten von den Stopp-Armen').toBeGreaterThan(10);
  expect(mainArm.length, 'Einfahrten vom Vorfahrt-Arm').toBeGreaterThan(10);
  const mainStops = mainArm.filter((e) => e.stopped).length;
  const rolled = stopArm.filter((e) => !e.stopped);
  app.record('priority', { stop: [stopArm.length, rolled.length], main: [mainArm.length, mainStops], arrived: r.arrived });
  expect(
    rolled.length,
    `Stopp-Arme ohne Halt eingefahren (${rolled.length}/${stopArm.length}): ${rolled.slice(0, 4).map((e) => `#${e.id} aus ${e.dir} t=${e.t} vmin=${e.min === Infinity ? '–' : e.min.toFixed(2)}`).join(', ')}`,
  ).toBe(0);
  expect(mainStops / mainArm.length, `Vorfahrt-Arm: Anteil mit Halt an der Haltlinie (${mainStops}/${mainArm.length})`).toBeLessThanOrEqual(0.1);
  expect(r.overN, `überlappende Fahrzeuge ${JSON.stringify(r.over)}`).toBe(0);
  await app.expectHealthy();
});

/** Rechts vor links bzw. Haltlinien: keine gleichzeitige Einfahrt auf kreuzenden Wegen, keine Überlappung */
async function exclusive(app, page, control, label) {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 30);
  const id = await pickNode(app, 0, 0);
  await liveChange(app, () => chooseControl(app, control), label);
  expect(await page.locator('#panel select[data-action=control] option:checked').innerText(), 'Auswahl im Inspektor').toBe(label);
  expect((await nodeSettings(app, id)).control, 'Knoten: control').toBe(control);
  expect((await simNode(app, 0, 0)).control, `Netz der Simulation: ${control}`).toBe(control);
  const r = await observeEntries(app, 400);
  const d = byDir(r.ev);
  for (const k of ['W', 'O', 'S', 'N']) expect(d[k].length, `Einfahrten aus ${k}`).toBeGreaterThan(5);
  expect(r.arrived, 'Verkehr fließt (angekommen)').toBeGreaterThan(60);
  expect(r.zoneN, `zwei Fahrzeuge zugleich im Konfliktpunkt ${JSON.stringify(r.zone)}`).toBe(0);
  expect(r.aheadN, `zwei Fahrzeuge auf kreuzenden Wegen vor demselben Konfliktpunkt ${JSON.stringify(r.ahead)}`).toBe(0);
  expect(r.overN, `überlappende Fahrzeuge ${JSON.stringify(r.over)}`).toBe(0);
  app.record(control, { n: r.ev.length, arrived: r.arrived, dirs: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.length])) });
  await app.expectHealthy();
}

test('Rechts vor links: kein Fahrzeug fährt zugleich mit einem kreuzenden in den Knoten, keine Überlappung', { project: cross4({ control: 'stoplines' }), timeout: 180000 }, async ({ page, app }) => {
  await exclusive(app, page, 'none', 'Rechts vor links');
});

test('Haltlinien: kein Fahrzeug fährt zugleich mit einem kreuzenden in den Knoten, keine Überlappung', { project: cross4({ control: 'none' }), timeout: 180000 }, async ({ page, app }) => {
  await exclusive(app, page, 'stoplines', 'Haltlinien');
});

test('Rechts vor links: warten zwei kreuzende Fahrzeuge zugleich, fährt zuerst das von rechts', { project: cross4({ control: 'none', sim: { ...SIM, flow: 400 } }), timeout: 180000 }, async ({ app, expect }) => {
  await kit(app);
  await launchPaused(app);
  expect((await simNode(app, 0, 0)).control, 'Netz der Simulation: Rechts vor links').toBe('none');
  // Paare wartender Fahrzeuge an kreuzenden Zufahrten: wer fährt zuerst ein?
  const r = await app.ev(() => {
    const K = window.__kit;
    const sim = K.twin();
    const node = [...sim.net.nodes.values()].find((n) => n.kind === 'junction');
    const vec = { O: [1, 0], N: [0, 1], W: [-1, 0], S: [0, -1] };
    const pending = new Map();
    const done = [];
    K.run(sim, 900, 1, (s) => {
      const waiting = s.vehicles.filter((v) => v.track.lane && v.exit && v.exit.conn.conn.node.id === node.id && v.exit.stop - v.s < 4 && v.v < 0.5 && v.track.vehicles[v.i + 1] == null);
      for (let i = 0; i < waiting.length; i++)
        for (let j = i + 1; j < waiting.length; j++) {
          const a = waiting[i], b = waiting[j];
          if (!K.crossing(a.exit.conn, b.exit.conn)) continue;
          const da = K.armDir(a.track.lane.edge, node), db = K.armDir(b.track.lane.edge, node);
          if (da === db) continue;
          const key = Math.min(a.id, b.id) + '-' + Math.max(a.id, b.id);
          if (pending.has(key)) continue;
          // b kommt von rechts, wenn es (vom Knoten aus) rechts der Fahrtrichtung von a liegt
          const ta = vec[da].map((x) => -x), pb = vec[db];
          const bRight = ta[0] * pb[1] - ta[1] * pb[0] < 0;
          pending.set(key, { a: a.id, b: b.id, prio: bRight ? b.id : a.id, t: +s.time.toFixed(1) });
        }
      for (const [key, p] of pending) {
        const va = s.vehicles.find((v) => v.id === p.a), vb = s.vehicles.find((v) => v.id === p.b);
        const inA = !va || !!va.track.conn, inB = !vb || !!vb.track.conn;
        if (!inA && !inB) continue;
        pending.delete(key);
        if (inA && inB) continue;
        done.push({ ...p, first: inA ? p.a : p.b });
      }
    });
    return { done, right: done.filter((d) => d.first === d.prio).length };
  });
  app.record('rvl', { n: r.done.length, right: r.right });
  expect(r.done.length, 'Situationen mit zwei wartenden kreuzenden Fahrzeugen').toBeGreaterThanOrEqual(5);
  const wrong = r.done.filter((d) => d.first !== d.prio);
  expect(
    r.right / r.done.length,
    `Anteil „von rechts zuerst“ (${r.right}/${r.done.length}), z. B. ${wrong.slice(0, 3).map((d) => `t=${d.t}: #${d.first} vor #${d.prio}`).join(', ')}`,
  ).toBeGreaterThanOrEqual(0.9);
  await app.expectHealthy();
});

test('Spurverbindung Süd→West abgewählt: niemand biegt mehr so ab, Routen weichen aus; Zurücksetzen stellt es her', { project: GRID(), timeout: 240000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 20);
  /** Kanten an Kreuzung A (0/0) und Nutzung der Abbiegung im Zwilling */
  const observe = () =>
    app.ev((A) => {
      const K = window.__kit;
      const net = window.__streetlab.sim.net;
      const node = K.nodeAt(net, A);
      const sIn = K.edge(net, node, 'in', 'S'), wOut = K.edge(net, node, 'out', 'W');
      const conn = net.conns.some((c) => c.from === sIn.id && c.to === wOut.id);
      const sim = K.twin();
      const wIdx = sim.net.edges.findIndex((e) => e.id === wOut.id);
      const byId = new Map([...sim.net.nodes.values()].map((n) => [n.id, n]));
      const sEntry = sim.net.edges.find((e) => e.roadId === sIn.roadId && e.forward && byId.get(e.from)?.kind === 'end');
      const sEntryIdx = sim.net.edges.indexOf(sEntry);
      const used = new Set(), trips = new Map();
      K.run(sim, 600, 1, (s) => {
        const alive = new Set();
        for (const v of s.vehicles) {
          alive.add(v.id);
          const c = v.track.conn;
          if (c && c.from.id === sIn.id && c.to.lane.edge.id === wOut.id) used.add(v.id);
          // Fahrten von der Südzufahrt zur Westausfahrt
          if (v.route && v.route[0] === sEntryIdx && v.dest === wIdx && !trips.has(v.id)) trips.set(v.id, { route: Array.from(v.route), arrived: false });
          const tr = trips.get(v.id);
          if (tr) tr.last = v.track.lane ? v.track.lane.ei : tr.last;
        }
        for (const [id, tr] of trips) if (!alive.has(id) && !tr.done) (tr.done = true), (tr.arrived = tr.last === wIdx);
      });
      const list = [...trips.values()];
      return {
        conn,
        used: used.size,
        trips: list.length,
        arrived: list.filter((t) => t.arrived).length,
        direct: list.filter((t) => t.route.some((e, i) => sim.net.edges[e].id === sIn.id && sim.net.edges[t.route[i + 1]]?.id === wOut.id)).length,
        lens: [...new Set(list.map((t) => t.route.length))].sort((a, b) => a - b),
        stats: sim.stats(),
      };
    }, ll(0, 0));
  const base = await observe();
  expect(base.conn, 'vorher: Verbindung Süd→West im Netz').toBe(true);
  expect(base.used, 'vorher: Fahrzeuge biegen Süd→West ab').toBeGreaterThan(0);

  // Kreuzungseditor: Linksabbieger Süd→West abwählen
  const id = await pickNode(app, 0, 0);
  await app.jump(0, 0, 19.4);
  await page.locator('#panel [data-action=lane-edit]').click();
  await app.settled();
  const arms = await armIds(app);
  const info = await junctionInfo(app);
  const sArm = arms['Linke Straße aus Süden'], wArm = arms['Untere Straße aus Westen'];
  const inL = info.lanes.find((l) => l.kind === 'in' && !l.bike && l.armId === sArm);
  const left = info.links.find((l) => l.from === inL.id && l.move === 'left');
  const outW = info.lanes.find((l) => l.kind === 'out' && !l.bike && l.armId === wArm && l.id === left.to);
  expect(!!outW, 'Linksabbieger Süd→West führt auf die Ausfahrt West').toBe(true);
  await clickLane(app, inL);
  expect(await app.ev(() => window.__streetlab.editor.selectedLane), 'Zufahrt Süd gewählt').toBe(inL.id);
  await liveChange(app, () => clickLane(app, outW), 'Linksabbieger abgewählt');
  const conns = (await nodeSettings(app, id)).connections;
  expect(conns[inL.id].slice().sort(), 'festgelegt: geradeaus und rechts').toEqual(info.links.filter((l) => l.from === inL.id && l.move !== 'left').map((l) => l.to).sort());
  const cut = await observe();
  expect(cut.conn, 'Netz der Simulation: keine Verbindung Süd→West').toBe(false);
  expect(cut.used, 'niemand biegt mehr Süd→West ab').toBe(0);
  expect(cut.trips, 'Fahrten Süd → West gibt es weiter').toBeGreaterThan(0);
  expect(cut.direct, 'keine Route über die abgewählte Verbindung').toBe(0);
  expect(cut.arrived, 'Fahrten Süd → West kommen über den Umweg an').toBeGreaterThan(0);
  expect(cut.lens[0], `Umweg länger als direkt (Routenlängen ${cut.lens.join(', ')})`).toBeGreaterThan(Math.min(...base.lens));

  // Zurücksetzen: Verbindung wieder da, Ergebnis wie vorher (gleicher Seed)
  await page.keyboard.press('Escape');
  await app.settled();
  const reset = page.locator('#panel section.group', { has: page.locator('h3', { hasText: /^Spurverbindungen$/ }) }).locator('button', { hasText: 'Zurücksetzen' });
  expect(await reset.isDisabled(), 'Zurücksetzen bedienbar').toBe(false);
  await liveChange(app, () => reset.click(), 'Zurücksetzen');
  expect((await nodeSettings(app, id)).connections, 'Festlegung gelöscht').toBe(undefined);
  const back = await observe();
  expect(back.conn, 'Verbindung Süd→West wieder im Netz').toBe(true);
  expect({ used: back.used, trips: back.trips, arrived: back.arrived, stats: back.stats }, 'gleiches Ergebnis wie vorher').toEqual({ used: base.used, trips: base.trips, arrived: base.arrived, stats: base.stats });
  app.record('verbindung', { base: [base.used, base.trips, base.arrived, base.lens], cut: [cut.used, cut.trips, cut.arrived, cut.lens] });
  await app.expectHealthy();
});

test('Einbahnstraße: alle Fahrstreifen Vorwärts, kein Verkehr in Gegenrichtung; Richtung drehen kehrt ihn um', { project: cross4(), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 20);
  const east = await corridorWhere(app, (p) => p[0] > -1 && Math.abs(p[1]) < 1, 'Hauptstraße Ost');
  /** Fahrzeuge auf dem Straßenzug im Zwilling: Fahrtrichtung in x */
  const observe = () =>
    app.ev((rid) => {
      const K = window.__kit;
      const net = window.__streetlab.sim.net;
      const edges = net.edges.filter((e) => e.roadId === rid && e.lanes.some((l) => l.cls === 'car')).map((e) => (e.forward ? 'vor' : 'zurück'));
      const sim = K.twin();
      let plus = 0, minus = 0;
      const ids = new Set();
      K.run(sim, 300, 5, (s) => {
        for (const v of s.vehicles) {
          const l = v.track.lane;
          if (!l || l.edge.roadId !== rid || v.kind === 'bike') continue;
          ids.add(v.id);
          const { h } = s.vehiclePose(v);
          if (h[0] > 0.5) plus++;
          else if (h[0] < -0.5) minus++;
        }
      });
      return { edges, plus, minus, vehicles: ids.size };
    }, east);
  const base = await observe();
  expect(base.edges.sort(), 'vorher: beide Richtungen').toEqual(['vor', 'zurück']);
  expect(base.plus > 0 && base.minus > 0, `vorher Verkehr in beiden Richtungen (${base.plus}/${base.minus})`).toBe(true);

  // Inspektor: Fahrstreifen „Rückwärts“ auf „Vorwärts“
  expect(await pickRoad(app, 90, 0), 'Hauptstraße Ost gewählt').toBe(east);
  const items = page.locator('#panel ul.strips > li');
  const dirs = await app.ev((id) => window.__streetlab.store.project.net.corridors[id].cross[0].profile.map((s) => (s.type === 'drive' ? s.dir : 0)), east);
  const k = dirs.indexOf(-1);
  expect(k, 'Fahrstreifen Rückwärts vorhanden').toBeGreaterThanOrEqual(0);
  if (!(await items.nth(k).evaluate((e) => e.classList.contains('open')))) await items.nth(k).locator('.strip-head').click();
  await app.settled();
  await liveChange(app, () => page.locator('#panel ul.strips > li.open [data-action=strip-dir] button[data-value="1"]').click(), 'Vorwärts');
  expect(await app.ev((id) => window.__streetlab.store.project.net.corridors[id].cross[0].profile.filter((s) => s.type === 'drive').map((s) => s.dir), east), 'alle Fahrstreifen Vorwärts').toEqual([1, 1]);
  const one = await observe();
  expect(one.edges, 'Netz der Simulation: nur Vorwärts').toEqual(['vor']);
  expect(one.minus, 'keine Fahrzeuge in Gegenrichtung').toBe(0);
  expect(one.plus, 'Verkehr in Fahrtrichtung').toBeGreaterThan(20);

  // Richtung drehen
  await liveChange(app, () => page.locator('#panel [data-action=reverse]').click(), 'Richtung drehen');
  expect(await app.ev((id) => window.__streetlab.store.project.net.corridors[id].cross[0].profile.filter((s) => s.type === 'drive').map((s) => s.dir), east), 'alle Fahrstreifen Rückwärts').toEqual([-1, -1]);
  const rev = await observe();
  expect(rev.edges, 'Netz der Simulation: nur Rückwärts').toEqual(['zurück']);
  expect(rev.plus, 'nach dem Drehen keine Fahrzeuge Richtung Osten').toBe(0);
  expect(rev.minus, 'Verkehr Richtung Westen').toBeGreaterThan(20);
  // Worker: Fahrzeuge im Bild auf der Einbahnstraße fahren nach Westen
  await fastForward(app, 120);
  const seen = (await app.ev(() => window.__kit.frame())).map((f) => ({ ...f, p: xy([f.lng, f.lat]) })).filter((f) => f.p[0] > 15 && f.p[0] < 145 && Math.abs(f.p[1]) < 6);
  expect(seen.length, 'Fahrzeuge im Bild auf der Einbahnstraße').toBeGreaterThan(0);
  expect(seen.filter((f) => f.hx > -0.5).length, 'Bild: alle Richtung Westen').toBe(0);
  app.record('einbahn', { base: [base.plus, base.minus], one: [one.plus, one.minus], rev: [rev.plus, rev.minus], frame: seen.length });
  await app.expectHealthy();
});

test('Straße nur mit Gehweg und Radweg: keine Kfz darauf, Radverkehr schon', { project: cross4({ spec: RAD }), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 20);
  const north = await corridorWhere(app, (p) => Math.abs(p[0]) < 1 && p[1] > -1, 'Querstraße Nord');
  expect(await pickRoad(app, 0, 90), 'Querstraße Nord gewählt').toBe(north);
  await liveChange(app, () => applyPreset(app, 'Gemeinsamer Geh- und Radweg'), 'Vorlage Geh- und Radweg');
  expect(await app.ev((id) => window.__streetlab.store.project.net.corridors[id].cross[0].profile.map((s) => s.type), north), 'Querschnitt').toEqual(['green', 'sidewalk', 'bike', 'bike', 'green']);
  const r = await app.ev((rid) => {
    const K = window.__kit;
    const net = window.__streetlab.sim.net;
    const mine = new Set(net.edges.filter((e) => e.roadId === rid).map((e) => e.id));
    const classes = [...new Set(net.edges.filter((e) => mine.has(e.id)).flatMap((e) => e.lanes.map((l) => l.cls)))].sort();
    const laneCls = (edge, idx) => net.edges.find((e) => e.id === edge).lanes.find((l) => l.index === idx).cls;
    const connCls = [...new Set(net.conns.filter((c) => mine.has(c.from) || mine.has(c.to)).map((c) => `${laneCls(c.from, c.fromLane)}>${laneCls(c.to, c.toLane)}`))].sort();
    const sim = K.twin();
    const kinds = {};
    const ids = new Set();
    K.run(sim, 400, 2, (s) => {
      for (const v of s.vehicles) {
        const t = v.track;
        const on = t.lane ? mine.has(t.lane.edge.id) : mine.has(t.conn.from.id) || mine.has(t.conn.to.lane.edge.id);
        if (!on || ids.has(v.id)) continue;
        ids.add(v.id);
        kinds[v.kind] = (kinds[v.kind] ?? 0) + 1;
      }
    });
    const entry = sim.entries().find((e) => e.roadId === rid);
    return { classes, connCls, kinds, entry: entry && { inLanes: entry.inLanes, outLanes: entry.outLanes } };
  }, north);
  expect(r.classes.filter((c) => c !== 'ped'), `Netz der Simulation: nur Radspuren (${r.classes.join(', ')})`).toEqual(['bike']);
  expect(r.connCls, 'Verbindungen dorthin nur zwischen Radspuren').toEqual(['bike>bike']);
  expect(r.entry, 'Zufahrt Nord ohne Kfz-Fahrstreifen').toEqual({ inLanes: 0, outLanes: 0 });
  expect(Object.keys(r.kinds), `Fahrzeuge auf dem Weg ${JSON.stringify(r.kinds)}`).toEqual(['bike']);
  expect(r.kinds.bike, 'Radfahrer nutzen den Weg').toBeGreaterThan(2);
  await fastForward(app, 120);
  const seen = (await app.ev(() => window.__kit.frame())).map((f) => ({ ...f, p: xy([f.lng, f.lat]) })).filter((f) => Math.abs(f.p[0]) < 6 && f.p[1] > 20 && f.p[1] < 145);
  expect(seen.filter((f) => f.mesh !== 'bike').map((f) => f.mesh), 'Bild: keine Kfz auf dem Weg').toEqual([]);
  app.record('radweg', { kinds: r.kinds, frame: seen.length });
  await app.expectHealthy();
});

test('Busstreifen: im Netz Kfz-Klasse mit Busvorrang, nur Busse fahren darauf', { project: cross4(), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 20);
  const west = await corridorWhere(app, (p) => p[0] < 1 && Math.abs(p[1]) < 1, 'Hauptstraße West');
  expect(await pickRoad(app, -90, 0), 'Hauptstraße West gewählt').toBe(west);
  await liveChange(app, () => applyPreset(app, 'Busstreifen beidseitig'), 'Vorlage Busstreifen beidseitig');
  expect(await app.ev((id) => window.__streetlab.store.project.net.corridors[id].cross[0].profile.map((s) => s.type), west), 'Querschnitt').toEqual(['sidewalk', 'bus', 'drive', 'drive', 'bus', 'sidewalk']);
  const r = await app.ev((rid) => {
    const K = window.__kit;
    const net = window.__streetlab.sim.net;
    const lanes = net.edges.filter((e) => e.roadId === rid).map((e) => e.lanes.filter((l) => l.cls !== 'ped').map((l) => `${l.index}:${l.type}/${l.cls}`).join(' '));
    const sim = K.twin();
    const onBus = {}, onDrive = {};
    const busIds = new Set(), driveIds = new Set(), offenders = [];
    let far = 0;
    K.run(sim, 600, 2, (s) => {
      for (const v of s.vehicles) {
        const l = v.track.lane;
        if (!l || l.edge.roadId !== rid) continue;
        if (l.bus) {
          if (!busIds.has(v.id)) (busIds.add(v.id), (onBus[v.kind] = (onBus[v.kind] ?? 0) + 1));
          if (v.kind !== 'bus') {
            let o = offenders.find((x) => x.id === v.id);
            if (!o && offenders.length < 4) offenders.push((o = { id: v.id, kind: v.kind, track: v.track.id, from: v.prev?.id ?? null, s0: +v.s.toFixed(1) }));
            if (o) o.s1 = +v.s.toFixed(1);
            far = Math.max(far, v.s);
          }
        } else if (!driveIds.has(v.id)) (driveIds.add(v.id), (onDrive[v.kind] = (onDrive[v.kind] ?? 0) + 1));
      }
    });
    return { lanes, onBus, onDrive, offenders, far: +far.toFixed(1), len: +net.edges.find((e) => e.roadId === rid).lanes.find((l) => l.type === 'bus').length.toFixed(1) };
  }, west);
  expect(r.lanes.every((l) => /bus\/car/.test(l) && /drive\/car/.test(l)), `Netz: Busstreifen und Fahrstreifen je Richtung, beide Klasse Kfz (${r.lanes.join(' | ')})`).toBe(true);
  expect(r.onBus.bus ?? 0, 'Busse auf dem Busstreifen').toBeGreaterThan(0);
  expect(Object.values(r.onDrive).reduce((a, b) => a + b, 0), 'Kfz auf den Fahrstreifen').toBeGreaterThan(10);
  app.record('bus', { onBus: r.onBus, onDrive: r.onDrive });
  const others = Object.entries(r.onBus).filter(([k]) => k !== 'bus');
  expect(others, `andere Kfz auf dem Busstreifen (bis ${r.far} m von ${r.len} m), z. B. ${JSON.stringify(r.offenders)}`).toEqual([]);
  await app.expectHealthy();
});

test('Linksabbieger angelegt: Linksabbieger ordnen sich auf dem neuen Streifen ein', { project: cross4({ len: 200, sim: { ...SIM, flow: 200 } }), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 20);
  const conns = () =>
    app.ev((A) => {
      const K = window.__kit;
      const net = window.__streetlab.sim.net;
      const node = K.nodeAt(net, A);
      const wIn = K.edge(net, node, 'in', 'W');
      const to = (dir) => K.edge(net, node, 'out', dir).id;
      const turns = { links: to('N'), geradeaus: to('O'), rechts: to('S') };
      const car = wIn.lanes.filter((l) => l.cls === 'car').map((l) => l.index);
      const of = (idx) => Object.entries(turns).filter(([, e]) => net.conns.some((c) => c.from === wIn.id && c.fromLane === idx && c.to === e)).map(([k]) => k);
      return { wIn: wIn.id, car, lanes: Object.fromEntries(car.map((i) => [i, of(i)])), turns };
    }, ll(0, 0));
  const before = await conns();
  expect(before.car.length, 'vorher ein Fahrstreifen').toBe(1);
  expect(before.lanes[before.car[0]].sort(), 'vorher alle Richtungen').toEqual(['geradeaus', 'links', 'rechts']);

  const id = await pickNode(app, 0, 0);
  await liveChange(app, () => page.locator(`${armSel('Hauptstraße aus Westen')} [data-action=turn-left]`).click(), 'Linksabbieger');
  const west = await corridorWhere(app, (p) => p[0] < 1 && Math.abs(p[1]) < 1, 'Hauptstraße West');
  const cross = await app.ev((id) => JSON.parse(JSON.stringify(window.__streetlab.store.project.net.corridors[id].cross)), west);
  expect(cross.length, 'neuer Abschnitt vor der Kreuzung').toBe(2);
  const turnStrip = cross[1].profile.find((s) => s.turn === 'left');
  expect(!!turnStrip && turnStrip.type === 'drive' && turnStrip.dir === 1, 'Fahrstreifen mit Linkspfeil Richtung Kreuzung').toBe(true);
  void id;
  const after = await conns();
  expect(after.car.length, 'Zufahrt West: zwei Fahrstreifen').toBe(2);
  const turnIdx = Math.max(...after.car);
  expect(after.lanes[turnIdx], 'neuer (linker) Streifen: nur links').toEqual(['links']);

  const r = await app.ev(([wIn, north, turnIdx]) => {
    const K = window.__kit;
    const sim = K.twin();
    const tr = K.entries();
    const nIdx = sim.net.edges.findIndex((e) => e.id === north);
    let over = 0;
    K.run(sim, 500, 1, (s) => {
      tr.update(s);
      if (s.time % 1 < 0.05) over += K.overlaps(s).length;
    });
    const fromW = tr.events.filter((e) => e.from === wIn && e.kind !== 'bike');
    const left = fromW.filter((e) => e.to === north);
    return {
      left: left.length,
      fromTurn: left.filter((e) => e.lane === turnIdx).length,
      missed: fromW.filter((e) => e.next === nIdx && e.to !== north).length,
      wanted: fromW.filter((e) => e.next === nIdx).length,
      others: fromW.filter((e) => e.to !== north && e.lane === turnIdx).length,
      lc: sim.counters.laneChanges,
      over,
    };
  }, [after.wIn, after.turns.links, turnIdx]);
  app.record('abbiegespur', r);
  expect(r.left, 'Linksabbieger aus Westen').toBeGreaterThan(5);
  expect(r.fromTurn, 'alle Linksabbieger vom neuen Streifen').toBe(r.left);
  expect(r.missed, `Linksabbieger, die sich nicht einordnen konnten (${r.missed}/${r.wanted})`).toBe(0);
  expect(r.others, 'kein Geradeaus/Rechts vom Linksabbiegestreifen').toBe(0);
  expect(r.lc, 'Spurwechsel zum Einordnen').toBeGreaterThan(0);
  expect(r.over, 'keine Überlappung').toBe(0);
  // Rechtsabbiegen aus Westen bleibt möglich (der Geradeausstreifen übernimmt rechts)
  const through = after.car.find((i) => i !== turnIdx);
  expect(after.lanes[through].sort(), 'Geradeausstreifen: geradeaus und rechts wie vorher').toEqual(['geradeaus', 'rechts']);
  await app.expectHealthy();
});

test('Kreisverkehr mit zwei Fahrstreifen im Kreis: Fahrzeuge nutzen beide Kreisstreifen, keine Überlappung', { project: cross4({ spec: ZWEI, sim: { ...SIM, flow: 200 } }), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  await fastForward(app, 20);
  const id = await pickNode(app, 0, 0);
  await liveChange(app, () => page.locator('#panel [data-action=kind] button[data-value=roundabout]').click(), 'Kreisverkehr');
  const lanesBtn = page.locator('#panel .field:has(> label:text-is("Fahrstreifen im Kreis")) .segmented button[data-value="2"]');
  await liveChange(app, () => lanesBtn.click(), 'Zwei Fahrstreifen im Kreis');
  const st = await nodeSettings(app, id);
  expect({ kind: st.kind, rbLanes: st.rbLanes, rbLane: st.rbLane, rbRadius: st.rbRadius }, 'Knoten: Kreisverkehr, zwei Streifen').toEqual({ kind: 'roundabout', rbLanes: 2, rbLane: 9, rbRadius: 15 });
  const n = await simNode(app, 0, 0);
  expect(n.junctionKind, 'Netz der Simulation: Kreisverkehr').toBe('roundabout');
  // Kreisfahrbahn 6–15 m vom Mittelpunkt: innerer Streifen um 8,25 m, äußerer um 12,75 m
  const r = await app.ev(() => {
    const K = window.__kit;
    const sim = K.twin();
    const node = [...sim.net.nodes.values()].find((x) => x.ring);
    let inner = 0, outer = 0, all = 0, over = [];
    const radii = new Set();
    K.run(sim, 400, 5, (s) => {
      for (const v of s.vehicles) {
        if (!v.track.conn?.node.ring) continue;
        const p = s.vehiclePose(v).p;
        const d = Math.hypot(p[0] - node.pos[0], p[1] - node.pos[1]);
        if (d < 5 || d > 16) continue;
        all++;
        radii.add(Math.round(d * 2) / 2);
        if (d >= 6.5 && d <= 9.75) inner++;
        else if (d >= 11.25 && d <= 14.5) outer++;
      }
      over.push(...K.overlaps(s));
    });
    return { all, inner, outer, radii: [...radii].sort((a, b) => a - b), over: over.slice(0, 3), overN: over.length, arrived: sim.stats().arrived, ring: node.ring };
  });
  app.record('kreisel2', { all: r.all, inner: r.inner, outer: r.outer, arrived: r.arrived, overN: r.overN });
  expect(r.arrived, 'Verkehr fließt durch den Kreisel').toBeGreaterThan(40);
  expect(r.all, 'Stichproben auf der Kreisfahrbahn').toBeGreaterThan(100);
  expect(r.inner / r.all, `Anteil innerer Kreisstreifen (Abstände ${r.radii.join(', ')} m, Kreisbahn der Simulation ${r.ring} m)`).toBeGreaterThanOrEqual(0.15);
  expect(r.outer / r.all, 'Anteil äußerer Kreisstreifen').toBeGreaterThanOrEqual(0.15);
  expect(r.overN, `überlappende Fahrzeuge (${r.overN}×) ${JSON.stringify(r.over)}`).toBe(0);
  await app.expectHealthy();
});

test('Fester Seed: Zwilling gleicht dem Worker, Änderung während der laufenden Fahrt behält die Uhr', { project: cross4({ len: 200 }), timeout: 180000 }, async ({ page, app, expect }) => {
  await kit(app);
  await launchPaused(app);
  // Zwilling vor dem ersten Schritt, dann beide 60 s
  await app.ev(() => (window.__kitTwin = window.__kit.twin()));
  const ff = await fastForward(app, 60);
  const cmp = await app.ev(() => {
    const K = window.__kit, sim = window.__kitTwin;
    K.run(sim, 60, 0);
    const st = sim.stats();
    const S = window.__streetlab.sim;
    const net = S.net;
    const twinPts = sim.vehicles.map((v) => {
      const p = sim.vehiclePose(v).p;
      return net.toLngLat(p);
    });
    const frame = K.frame();
    // jedem Fahrzeug im Bild das nächste des Zwillings zuordnen
    const k = Math.cos((twinPts[0]?.[1] ?? 48.78) * Math.PI / 180);
    const dist = frame.map((f) => Math.min(...twinPts.map((q) => Math.hypot((q[0] - f.lng) * 111320 * k, (q[1] - f.lat) * 111320))));
    const again = K.twin();
    K.run(again, 60, 0);
    return {
      twin: { time: st.time, vehicles: st.vehicles, arrived: st.arrived, meanSpeed: st.meanSpeed },
      worker: { time: S.stats.time, vehicles: S.stats.vehicles, arrived: S.stats.arrived, meanSpeed: S.stats.meanSpeed },
      frame: frame.length,
      maxDist: Math.max(0, ...dist),
      repeat: JSON.stringify(again.vehicles.map((v) => [v.id, v.track.id, v.s.toFixed(6), v.v.toFixed(6)])) === JSON.stringify(sim.vehicles.map((v) => [v.id, v.track.id, v.s.toFixed(6), v.v.toFixed(6)])),
    };
  });
  expect(cmp.twin, 'Zwilling = Worker (Kennzahlen nach 60 s)').toEqual(cmp.worker);
  expect(cmp.frame, 'Fahrzeuge im Bild = Fahrzeuge im Zwilling').toBe(cmp.twin.vehicles);
  expect(cmp.maxDist, 'Lage im Bild = Lage im Zwilling').toBeLessThan(0.05);
  expect(cmp.repeat, 'zweiter Zwilling mit gleichem Seed: gleiche Fahrzeuge, Lagen, Tempi').toBe(true);
  app.record('seed', cmp.twin);

  // laufende Fahrt (Uhr im Takt der Bilder): Tempo 30 im Inspektor, Uhr springt nicht zurück
  const west = await corridorWhere(app, (p) => p[0] < 1 && Math.abs(p[1]) < 1, 'Hauptstraße West');
  expect(await pickRoad(app, -120, 0), 'Hauptstraße West gewählt').toBe(west);
  await app.ev(() => window.__streetlab.sim.start());
  const t1 = await expect.poll(() => app.ev((t) => window.__streetlab.sim.running && window.__streetlab.sim.stats.time > t + 1 && window.__streetlab.sim.stats.time, ff.time), { message: 'Uhr läuft' });
  await page.locator('#panel select[data-action=speed]').selectOption('30');
  const t2 = await expect.poll(
    () => app.ev((rid) => {
      const S = window.__streetlab.sim;
      return S.net.edges.some((e) => e.roadId === rid && Math.abs(e.speed - 30 / 3.6) < 1e-9) && S.running && S.stats.time;
    }, west),
    { message: 'Simulation übernimmt Tempo 30 im Lauf' },
  );
  expect(t2, 'Uhr nach der Änderung nicht zurückgesetzt').toBeGreaterThanOrEqual(t1);
  await expect.poll(() => app.ev((t) => window.__streetlab.sim.stats.time > t + 1, t2), { message: 'Uhr läuft nach der Änderung weiter' });
  await app.ev(() => window.__streetlab.sim.pause());
  expect(await app.ev(() => window.__streetlab.sim.error), 'kein Fehler im Worker').toBe(null);
  await app.expectHealthy();
});
