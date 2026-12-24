// Kachel-Import prüfen (ohne Browser, ohne Netz): Testdaten wie von Overpass je Kachel
// zuschneiden, Kacheln in verschiedenen Reihenfolgen übernehmen und vergleichen —
// gleiches Netz wie am Stück, keine Dubletten, keine offenen Nähte, nicht mehr Regelverstöße,
// zweiter Import ändert nichts. Dazu ein Zeitmaß an einer synthetischen 10-km²-Fläche.
// Aufruf: node scripts/osm-tiles-test.mjs [nur-benchmark]
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
mkdirSync('scripts/.build', { recursive: true });
execSync('npx --yes esbuild src/osmtiles.ts src/osm.ts src/core/net.ts src/render.ts src/network.ts src/sim.ts --bundle --format=esm --platform=node --outdir=scripts/.build --log-level=error', { stdio: 'inherit' });
const { osmToRoads, gridAt, tileBox, TILE_MARGIN } = await import('./.build/osm.js');
const { tilesFor, mergeTile, tidyTiles, newSession, withoutWays, TileAssembler } = await import('./.build/osmtiles.js');
const { emptyNet, toRoads, checkNet, absorbRoads, corridorsAt, corridorPoints, healNode } = await import('./.build/core/net.js');
const { checkRender, checkQuality } = await import('./checks.mjs');
const { synthArea } = await import('./osm-synth.mjs');

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));

const { indexData, overpass } = await import('./overpass-emu.mjs');

// ---- Netz vergleichen: Straßenzüge als Text, Richtung egal ----
const r7 = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;
const profSig = (prof, rev) => (rev ? prof.slice().reverse().map((s) => ({ ...s, dir: -s.dir })) : prof).map((s) => `${s.type}${s.dir}/${s.width.toFixed(2)}${s.planting ? '/' + s.planting : ''}${s.turn ? '/' + s.turn : ''}${s.lineRight ? '/' + s.lineRight : ''}${s.parkAngle ? '/' + s.parkAngle : ''}`).join(' ');
function canon(net) {
  const out = [];
  for (const c of Object.values(net.corridors)) {
    const pts = corridorPoints(net, c).map(r7);
    const rev = pts.join(';') > pts.slice().reverse().join(';');
    const line = (rev ? pts.slice().reverse() : pts).join(';');
    const cross = rev ? c.cross.slice().reverse() : c.cross;
    out.push(`${c.name}|${line}|${cross.map((e) => profSig(e.profile, rev)).join(' > ')}`);
  }
  const junctions = Object.values(net.nodes).filter((n) => n.junction).map((n) => `${r7(n.pos)}:${n.junction.kind}/${n.junction.control}/${Object.values(n.junction.roles ?? {}).sort().join(',')}`);
  return { corridors: out.sort(), junctions: junctions.sort() };
}
function diff(a, b) {
  const A = new Set(a), B = new Set(b);
  return { onlyA: a.filter((x) => !B.has(x)), onlyB: b.filter((x) => !A.has(x)) };
}

/** Regelverstöße der abgeleiteten Straßen */
function violations(net) {
  const d = toRoads(net);
  const p = { roads: d.roads, junctions: d.junctions, stripLinks: d.stripLinks };
  const r = checkRender(p);
  return [...r.errs, ...checkQuality(p, r.built, true)];
}

/** offene Nähte: Knoten mit zwei Straßenzügen, die sich zusammenfügen ließen; lose Enden auf Kachelgrenzen */
function seamFaults(net, grid, ring) {
  const clone = structuredClone(net);
  let healable = 0, loose = 0;
  const onLine = (v, step) => Math.abs(v / step - Math.round(v / step)) < 1e-7;
  const [w, s, e, n] = [Math.min(...ring.map((p) => p[0])), Math.min(...ring.map((p) => p[1])), Math.max(...ring.map((p) => p[0])), Math.max(...ring.map((p) => p[1]))];
  for (const node of Object.values(clone.nodes)) {
    const list = corridorsAt(clone, node.id);
    const p = node.pos;
    const seam = onLine(p[0], grid.dLon) || onLine(p[1], grid.dLat);
    if (seam && list.length === 2 && !node.junction && healNode(clone, node.id)) healable++;
    const inner = p[0] > w + 1e-6 && p[0] < e - 1e-6 && p[1] > s + 1e-6 && p[1] < n - 1e-6;
    if (list.length === 1 && inner && seam) loose++;
  }
  return { healable, loose };
}

/** Überlappungen gleichnamiger Straßenzüge (≤ 1 m) und lose Enden neben Straßen (< 3 m) */
function overlaps(net) {
  const M = 111320;
  const p0 = Object.values(net.nodes)[0]?.pos ?? [0, 0];
  const kx = Math.cos((p0[1] * Math.PI) / 180);
  const loc = (p) => [p[0] * M * kx, p[1] * M];
  const lines = Object.values(net.corridors).map((c) => ({ c, q: corridorPoints(net, c).map(loc) }));
  const dist = (p, q) => {
    let b = Infinity;
    for (let i = 1; i < q.length; i++) {
      const [a, c] = [q[i - 1], q[i]];
      const dx = c[0] - a[0], dy = c[1] - a[1], l2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
      b = Math.min(b, Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]));
    }
    return b;
  };
  let overlap = 0, loose = 0;
  for (const A of lines)
    for (const B of lines) {
      if (A === B || A.c.name !== B.c.name) continue;
      if (A.q.slice(1).some((p, i) => dist([(p[0] + A.q[i][0]) / 2, (p[1] + A.q[i][1]) / 2], B.q) < 1)) overlap++;
    }
  for (const nd of Object.values(net.nodes)) {
    if (corridorsAt(net, nd.id).length !== 1) continue;
    const p = loc(nd.pos);
    if (lines.some((L) => L.c.a !== nd.id && L.c.b !== nd.id && dist(p, L.q) < 3)) loose++;
  }
  return { overlap: overlap / 2, loose };
}

/** deterministischer Zufall für Reihenfolgen */
const shuffle = (a, seed) => {
  const out = a.slice();
  let x = seed;
  for (let i = out.length - 1; i > 0; i--) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const j = x % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const areas = [
  ['osm-stuttgart.json', [9.165, 48.776, 9.176, 48.783]],
  ['osm-echterdingen.json', [9.009, 48.641, 9.023, 48.649]],
  ['osm-wilhelma.json', [9.199, 48.8, 9.212, 48.808]],
];
const onlyBench = process.argv[2] === 'nur-benchmark';
for (const [file, [w, s, e, n]] of onlyBench ? [] : areas) {
  console.log(`== ${file}`);
  const data = JSON.parse(readFileSync(`scripts/fixtures/${file}`, 'utf8'));
  const idx = indexData(data);
  // Lasso: unregelmäßiges Vieleck im Rechteck (Ecken abgeschnitten, eine Delle)
  const lx = (f) => w + (e - w) * f, ly = (f) => s + (n - s) * f;
  const ring = [[lx(0.08), ly(0)], [lx(0.6), ly(0.02)], [lx(1), ly(0.1)], [lx(0.97), ly(0.85)], [lx(0.8), ly(1)], [lx(0.45), ly(0.75)], [lx(0.15), ly(0.98)], [lx(0), ly(0.6)], [lx(0.02), ly(0.2)]];
  const grid = gridAt((s + n) / 2);
  const tiles = tilesFor(ring, grid);
  const center = [(w + e) / 2, (s + n) / 2];

  // am Stück, ohne Raster (bisheriger Weg) und mit Raster
  const legacy = emptyNet();
  const L = osmToRoads(data, ring);
  absorbRoads(legacy, { roads: withoutWays(L.roads), junctions: L.junctions });
  const whole = emptyNet();
  const W = osmToRoads(data, ring, { grid });
  const wholeSession = newSession();
  mergeTile(whole, W, wholeSession);
  const ref = canon(whole);
  check(!checkNet(whole).length, `am Stück: ${Object.keys(whole.corridors).length} Straßenzüge, Netz in Ordnung ${checkNet(whole).slice(0, 2).join(' · ')}`);

  // Kacheln: Daten wie von Overpass für Kachel + Rand, Übernahme in wechselnder Reihenfolge
  const tileData = new Map(tiles.map((t) => [t.join(','), overpass(idx, tileBox(grid, t, TILE_MARGIN))]));
  /** Import über die Kacheln `order`; `finish` = Schlussdurchgang (fehlt beim Abbrechen) */
  const importTiles = (net, order, finish = true) => {
    const asm = new TileAssembler(ring, grid, tiles);
    const session = newSession();
    let early = 0, late = 0, ms = 0;
    for (const t of order) {
      const t0 = performance.now();
      const res = asm.add(t, tileData.get(t.join(',')));
      ms += performance.now() - t0;
      early += res.roads.length;
      mergeTile(net, res, session);
    }
    if (finish) {
      const res = asm.finish();
      late = res.roads.length;
      mergeTile(net, res, session);
    }
    return { early, late, ms, session };
  };
  const orders = [['von innen', tiles], ['umgekehrt', tiles.slice().reverse()], ['zufällig 1', shuffle(tiles, 7)], ['zufällig 2', shuffle(tiles, 1234)]];
  let first = null;
  for (const [label, order] of orders) {
    const net = emptyNet();
    const run = importTiles(net, order);
    if (!first) {
      first = { net, session: run.session };
      console.log(`     ${tiles.length} Kacheln: ${run.early} Teile sofort, ${run.late} im Schlussdurchgang, Umrechnung ${run.ms.toFixed(0)} ms`);
    }
    check(run.early + run.late === W.roads.length, `${label}: jedes Teil genau einmal (${run.early} + ${run.late} = ${W.roads.length})`);
    const c = canon(net);
    const dc = diff(ref.corridors, c.corridors), dj = diff(ref.junctions, c.junctions);
    check(!dc.onlyA.length && !dc.onlyB.length && !dj.onlyA.length && !dj.onlyB.length, `${label}: gleiches Netz wie am Stück (${c.corridors.length} Straßenzüge${dc.onlyA.length + dc.onlyB.length ? `, ${dc.onlyA.length} fehlen, ${dc.onlyB.length} anders` : ''}${dj.onlyA.length + dj.onlyB.length ? `, Knoten ${dj.onlyA.length}/${dj.onlyB.length} anders` : ''})`);
    if (process.env.DIFF && (dc.onlyA.length || dc.onlyB.length)) {
      for (const x of dc.onlyA.slice(0, 4)) console.log('   - ' + x.slice(0, 220));
      for (const x of dc.onlyB.slice(0, 4)) console.log('   + ' + x.slice(0, 220));
    }
    if (process.env.DIFF && (dj.onlyA.length || dj.onlyB.length)) console.log('   Knoten', dj.onlyA.slice(0, 3), dj.onlyB.slice(0, 3));
    check(!checkNet(net).length, `${label}: Netz in Ordnung ${checkNet(net).slice(0, 2).join(' · ')}`);
    const dup = c.corridors.length - new Set(c.corridors.map((x) => x.split('|')[1])).size;
    check(!dup, `${label}: keine Dubletten${dup ? ` (${dup})` : ''}`);
    const sf = seamFaults(net, grid, ring);
    check(!sf.healable && !sf.loose, `${label}: keine offenen Nähte${sf.healable + sf.loose ? ` (${sf.healable} zusammenfügbar, ${sf.loose} lose Enden)` : ''}`);
  }

  // Nacharbeit wie in der App (nach dem Schlussdurchgang): Kacheln = am Stück
  {
    const wt = structuredClone(whole), ft = structuredClone(first.net);
    tidyTiles(wt, wholeSession);
    tidyTiles(ft, first.session);
    const [a, b] = [canon(wt), canon(ft)];
    const dc = diff(a.corridors, b.corridors);
    check(!dc.onlyA.length && !dc.onlyB.length && !checkNet(ft).length, `Nacharbeit: Kacheln gleich am Stück (${b.corridors.length} Straßenzüge${dc.onlyA.length + dc.onlyB.length ? `, ${dc.onlyA.length} fehlen, ${dc.onlyB.length} anders` : ''})`);
    const [vt, vw] = [violations(ft), violations(wt)];
    check(vt.length <= vw.length, `Nacharbeit: Regelverstöße Kacheln ${vt.length}, am Stück ${vw.length}`);
    // derselbe Bereich noch einmal (wie in der App: neuer Import, danach Nacharbeit): nichts ändert sich
    const asm = new TileAssembler(ring, grid, tiles), session = newSession();
    let fresh = 0, changed = 0;
    for (const t of tiles) {
      const r = mergeTile(ft, asm.add(t, tileData.get(t.join(','))), session);
      fresh += r.ids.length, changed += r.changed;
    }
    const last = mergeTile(ft, asm.finish(), session);
    fresh += last.ids.length, changed += last.changed;
    const tidied = tidyTiles(ft, session).length;
    const d3 = diff(b.corridors, canon(ft).corridors);
    check(!fresh && !changed && !tidied && !d3.onlyA.length && !d3.onlyB.length, `nach der Nacharbeit: zweiter Import ändert nichts (${fresh} neu, ${changed} geändert, ${tidied} nachgearbeitet)`);
  }

  // abgebrochen nach der Hälfte (ohne Schlussdurchgang), später derselbe Bereich noch einmal ganz
  {
    const net = emptyNet();
    importTiles(net, shuffle(tiles, 99).slice(0, Math.ceil(tiles.length / 2)), false);
    const part = Object.keys(net.corridors).length;
    check(!checkNet(net).length, `abgebrochen: ${part} Straßenzüge, Netz in Ordnung`);
    importTiles(net, tiles);
    const c = canon(net);
    const dc = diff(ref.corridors, c.corridors);
    check(!dc.onlyA.length && !dc.onlyB.length, `danach ganz importiert: gleiches Netz wie am Stück${dc.onlyA.length + dc.onlyB.length ? ` (${dc.onlyA.length} fehlen, ${dc.onlyB.length} anders)` : ''}`);
  }

  // eine Kachel scheitert (fehlt bis zum Schluss), später erneut versucht
  {
    const net = emptyNet();
    const lost = tiles[0];
    importTiles(net, tiles.filter((t) => t !== lost));
    const part = Object.keys(net.corridors).length;
    check(!checkNet(net).length && part < ref.corridors.length, `Kachel fehlt: ${part} Straßenzüge, Netz in Ordnung`);
    importTiles(net, tiles);
    const dc = diff(ref.corridors, canon(net).corridors);
    check(!dc.onlyA.length && !dc.onlyB.length, `erneut versucht: gleiches Netz wie am Stück${dc.onlyA.length + dc.onlyB.length ? ` (${dc.onlyA.length} fehlen, ${dc.onlyB.length} anders)` : ''}`);
  }

  // zweiter, versetzter Bereich (überlappt den ersten zur Hälfte): dockt an, keine losen Enden
  {
    const net = emptyNet();
    const left = [[w, s], [w + 0.65 * (e - w), s], [w + 0.65 * (e - w), n], [w, n]];
    const right = [[w + 0.35 * (e - w), s], [e, s], [e, n], [w + 0.35 * (e - w), n]];
    for (const r of [left, right]) {
      const tl = tilesFor(r, grid);
      const asm = new TileAssembler(r, grid, tl);
      const session = newSession();
      for (const t of tl) mergeTile(net, asm.add(t, overpass(idx, tileBox(grid, t, TILE_MARGIN))), session);
      mergeTile(net, asm.finish(), session);
    }
    const o = overlaps(net);
    // Vergleich: beide Bereiche zusammen am Stück
    const both = emptyNet();
    mergeTile(both, osmToRoads(data, [[w, s], [e, s], [e, n], [w, n]], { grid }), newSession());
    const ob = overlaps(both);
    check(!checkNet(net).length && o.loose <= ob.loose, `versetzter zweiter Bereich: ${Object.keys(net.corridors).length} Straßenzüge (am Stück ${Object.keys(both.corridors).length}), lose Enden ${o.loose} (am Stück ${ob.loose}), ${o.overlap} überlappende Teile ${checkNet(net).slice(0, 3).join(' · ')}`);
  }

  // Regelverstöße: Kacheln gegen am Stück (beide übers Netz)
  const vt = violations(first.net), vw = violations(whole), vl = violations(legacy);
  check(vt.length <= vw.length && vt.length <= vl.length, `Regelverstöße Kacheln ${vt.length}, am Stück mit Raster ${vw.length}, am Stück ohne Raster ${vl.length}`);
  if (process.env.DIFF) {
    const tally = (list) => {
      const m = new Map();
      for (const x of list) {
        const k = x.replace(/\(.*\)|t=\d+ s|\d+(\.\d+)? m/g, '').trim();
        m.set(k, (m.get(k) ?? 0) + 1);
      }
      return [...m].map(([k, v]) => `${v}× ${k}`).join(', ');
    };
    console.log('   Kacheln:', tally(vt));
    console.log('   ohne Raster:', tally(vl));
  }

  // zweiter Import derselben Fläche: nichts kommt hinzu
  const before = canon(first.net);
  importTiles(first.net, tiles);
  const again = canon(first.net);
  const d2 = diff(before.corridors, again.corridors);
  check(!d2.onlyA.length && !d2.onlyB.length, `zweiter Import ändert nichts${d2.onlyB.length ? ` (${d2.onlyB.length} neu, ${d2.onlyA.length} weg)` : ''}`);

  void center;
}

// ---- Zeitmaß: synthetische Großfläche (Stuttgarter Daten 3×3 aneinandergelegt) ----
{
  console.log('== Zeitmaß');
  const { data, bbox } = synthArea(3);
  const [w, s, e, n] = bbox;
  const km2 = ((e - w) * 111320 * Math.cos((s * Math.PI) / 180) * (n - s) * 111320) / 1e6;
  const grid = gridAt((s + n) / 2);
  const ring = [[w, s], [e, s], [e, n], [w, n]];
  let t0 = performance.now();
  const all = osmToRoads(data, ring, { grid });
  const whole = performance.now() - t0;
  check(whole < 2000, `${km2.toFixed(1)} km² am Stück: ${all.roads.length} Straßen in ${whole.toFixed(0)} ms (Ziel < 2 s)`);
  const idx = indexData(data);
  const tiles = tilesFor(ring, grid);
  const parts = tiles.map((t) => [t, overpass(idx, tileBox(grid, t, TILE_MARGIN))]);
  const asm = new TileAssembler(ring, grid, tiles);
  const res = [];
  t0 = performance.now();
  let slowest = 0;
  for (const [t, d] of parts) {
    const t1 = performance.now();
    res.push(asm.add(t, d));
    slowest = Math.max(slowest, performance.now() - t1);
  }
  const t2 = performance.now();
  res.push(asm.finish());
  const tiled = performance.now() - t0;
  check(tiled < 10000, `${tiles.length} Kacheln: ${(tiled / tiles.length).toFixed(0)} ms je Kachel (langsamste ${slowest.toFixed(0)} ms, Schluss ${(performance.now() - t2).toFixed(0)} ms), zusammen ${tiled.toFixed(0)} ms im Hintergrund`);
  t0 = performance.now();
  const net = emptyNet();
  const session = newSession();
  for (const r of res) mergeTile(net, r, session);
  check(true, `Übernahme ins Netz: ${Object.keys(net.corridors).length} Straßenzüge in ${(performance.now() - t0).toFixed(0)} ms`);
  const emitted = res.reduce((n, r) => n + r.roads.length, 0);
  const ref = emptyNet();
  mergeTile(ref, all, newSession());
  const [a, b] = [canon(ref), canon(net)];
  const dc = diff(a.corridors, b.corridors);
  check(emitted === all.roads.length && !dc.onlyA.length && !dc.onlyB.length, `Großfläche: gleiches Netz wie am Stück (${emitted} von ${all.roads.length} Teilen${dc.onlyA.length + dc.onlyB.length ? `, ${dc.onlyA.length} fehlen, ${dc.onlyB.length} anders` : ''})`);
  check(!checkNet(net).length, 'Großfläche: Netz in Ordnung');
}

process.exit(failed ? 1 : 0);
