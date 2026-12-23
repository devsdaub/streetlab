// Nachfrage ohne Browser: Tagesganglinie, Mengen je Zufahrt, Gesamtfaktor, Gebiete,
// Zählwert-Import (CSV/JSON) und Zuordnung zu Zufahrten. Aufruf: node scripts/sim-demand.mjs
import { grid, networkOf, S, Dem } from './simlib.mjs';

let failed = 0;
const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// ---- 1. Ganglinie ----
const W = Dem.WERKTAG;
check(W.length === 24 && Math.max(...W) === 1, 'Werktag: 24 Stundenwerte, Spitze = 1');
const peakAm = W.indexOf(Math.max(...W.slice(5, 11))), peakPm = 12 + W.slice(12, 20).indexOf(Math.max(...W.slice(12, 20)));
check(peakAm >= 7 && peakAm <= 8 && peakPm >= 16 && peakPm <= 18, `Früh- und Abendspitze (${peakAm} Uhr, ${peakPm} Uhr)`);
check(W[3] < 0.1 && W[12] < W[8], 'Nacht ruhig, Mittag unter der Spitze');
check(near(Dem.hourly(W, 8.5 * 3600), W[8], 1e-9) && near(Dem.hourly(W, 9 * 3600), (W[8] + W[9]) / 2, 1e-9), 'Stundenmitte = Stundenwert, dazwischen linear');
check(near(Dem.hourly(W, 0), (W[23] + W[0]) / 2, 1e-9) && near(Dem.hourly(W, 86400), Dem.hourly(W, 0), 1e-9), "über Mitternacht stetig");
check(Dem.fmtClock(6 * 3600 + 5 * 60 + 30) === '06:05' && Dem.fmtClock(86400 + 3600) === '01:00', 'Uhrzeit-Anzeige');

// ---- 2. Nachfrage in der Simulation folgt der Ganglinie ----
const net = networkOf(grid(4, 120));
const entered = (cfg, secs) => {
  const sim = new S.Simulation(net, cfg);
  for (let i = 0; i < secs * 10; i++) sim.step(0.1);
  return { n: sim.entries().reduce((s, e) => s + e.entered + e.backlog, 0), sim };
};
const night = entered({ profile: W, startClock: 3 * 3600, flow: 200 }, 900).n;
const peak = entered({ profile: W, startClock: 7.5 * 3600, flow: 200 }, 900).n;
const ratio = night / Math.max(1, peak);
check(peak > 300 && ratio < 0.1, `15 min um 3 Uhr: ${night} Fahrzeuge, um 7:30: ${peak} (Verhältnis ${ratio.toFixed(2)}, Ganglinie ${(W[3] / ((W[7] + W[8]) / 2)).toFixed(2)})`);
const half = entered({ profile: W, startClock: 7.5 * 3600, flow: 200, demand: 0.5 }, 900).n;
check(near(half / peak, 0.5, 0.12), `Gesamtmenge 50 %: ${half} statt ${peak} (${((half / peak) * 100).toFixed(0)} %)`);

// ---- 3. Menge je Zufahrt ----
{
  const probe = new S.Simulation(net, {});
  const id = probe.entries()[0].id;
  const { sim } = entered({ profile: null, flow: 100, entries: { [id]: { flow: 900 } } }, 1800);
  const e = sim.entries().find((x) => x.id === id);
  const others = sim.entries().filter((x) => x.id !== id);
  const avg = others.reduce((s, x) => s + x.entered + x.backlog, 0) / others.length;
  check(near((e.entered + e.backlog) / 450, 1, 0.15), `Zufahrt ${id} mit 900 Kfz/h: ${e.entered + e.backlog} in 30 min (erwartet 450)`);
  check(avg < 120, `übrige Zufahrten bei 100 Kfz/h je Fahrstreifen: ⌀ ${avg.toFixed(0)} in 30 min`);
  check(near(e.demand, 900, 1), `angezeigte Nachfrage ${e.demand.toFixed(0)} Kfz/h`);
}

// ---- 4. Zielgewicht 0: dort endet nichts ----
{
  const probe = new S.Simulation(net, {});
  const id = probe.entries()[1].id;
  const sim = new S.Simulation(net, { flow: 200, entries: { [id]: { weight: 0 } } });
  const ends = new Map();
  const orig = sim.remove.bind(sim);
  sim.remove = (v, arrived) => {
    if (arrived && v.dest >= 0) {
      const to = sim.net.edges[v.dest].to;
      const key = [...sim.net.nodes.values()].find((n) => n.id === to)?.key;
      ends.set(key, (ends.get(key) ?? 0) + 1);
    }
    return orig(v, arrived);
  };
  for (let i = 0; i < 9000; i++) sim.step(0.1);
  const key = [...sim.net.nodes.values()].find((n) => n.kind === 'end' && Dem.entryId(n.key) === id).key;
  check(!ends.get(key) && ends.size > 5, `Zielgewicht 0: keine Fahrt endet an ${id} (${ends.size} andere Ziele)`);
}

// ---- 5. Gebiete: Fahrten beginnen und enden mitten im Netz ----
{
  const sim = new S.Simulation(net, { flow: 50, profile: null, areas: [{ id: 'wohn', center: [180, 180], radius: 150, trips: 600 }] });
  for (let i = 0; i < 9000; i++) sim.step(0.1);
  const st = sim.stats();
  const fromEnds = sim.entries().reduce((s, e) => s + e.entered, 0);
  check(st.arrived + st.vehicles - fromEnds > 80, `Gebiet mit 600 Fahrten/h: ${st.arrived + st.vehicles - fromEnds} Fahrten aus dem Gebiet in 15 min`);
  check(sim.counters.atDest / Math.max(1, sim.counters.atDest + sim.counters.offDest) > 0.95, 'Fahrten ins Gebiet enden dort');
}

// ---- 6. Zählwerte lesen ----
const csv = `zufahrt;stunde;kfz_h
Ost-West 1;7;820
Ost-West 1;08:00;1.150
h2:a;17-18;640,5
;9;100
Hauptstraße;x;5`;
let r = Dem.parseCounts(csv);
check(r.rows.length === 3 && r.rows[1].kfz === 1150 && r.rows[1].stunde === 8 && r.rows[2].kfz === 640.5 && r.rows[2].stunde === 17, `CSV mit Semikolon, Tausenderpunkt, Dezimalkomma, Zeitspannen (${r.rows.length} Zeilen)`);
check(r.errors.length === 2, `fehlerhafte Zeilen gemeldet: ${r.errors.join(' | ')}`);
r = Dem.parseCounts('lon,lat,hour,count\n9.1706,48.7795,7,500\n9.18,48.78,8,600\n');
check(r.rows.length === 2 && r.rows[0].lon === 9.1706 && r.rows[0].lat === 48.7795 && r.rows[1].kfz === 600, 'CSV mit Komma und Koordinaten');
r = Dem.parseCounts('[{"zufahrt":"A","stunde":7,"kfz_h":300},{"Ort":"B","Stunde":"16:00","Kfz":250}]');
check(r.rows.length === 2 && r.rows[1].zufahrt === 'B' && r.rows[1].stunde === 16, 'JSON als Liste');
r = Dem.parseCounts('{"Ost-West 1":{"7":800,"8":900}}');
check(r.rows.length === 2 && r.rows[0].zufahrt === 'Ost-West 1', 'JSON je Zufahrt mit Stundenwerten');
check(Dem.parseCounts('foo;bar\n1;2').errors.length === 1, 'fehlende Spalten erkannt');
check(Dem.parseCounts('[{').errors[0].startsWith('JSON'), 'kaputtes JSON erkannt');

// ---- 7. Zuordnung zu Zufahrten ----
const refs = [
  { id: 'h1:a', name: 'Ost-West 1', lngLat: [9.1, 48.7] },
  { id: 'h1:b', name: 'Ost-West 1', lngLat: [9.12, 48.7] },
  { id: 'h2:a', name: 'Ost-West 2', lngLat: [9.1, 48.701] },
];
const a = Dem.assignCounts(
  [
    { zufahrt: 'h2:a', stunde: 7, kfz: 300 },
    { zufahrt: 'ost-west 1', stunde: 8, kfz: 500 },
    { lon: 9.1201, lat: 48.7001, stunde: 9, kfz: 50 },
    { zufahrt: 'Gibtsnicht', stunde: 7, kfz: 1 },
    { lon: 10, lat: 50, stunde: 7, kfz: 1 },
  ],
  refs,
);
check(a.counts['h2:a'][7] === 300, 'über Zufahrts-ID');
check(a.counts['h1:a'][8] === 500 && a.counts['h1:b'][8] === 500 && a.ambiguous.includes('ost-west 1'), 'über Straßennamen (beide Enden, als mehrdeutig gemeldet)');
check(a.counts['h1:b'][9] === 50 && a.counts['h1:a'][9] === null, 'über Koordinate (nächstes Ende < 150 m)');
check(a.unmatched.length === 2, `nicht zugeordnet: ${a.unmatched.join(', ')}`);
const filled = Dem.fillCounts([null, null, null, null, null, null, null, 800, null, null, null, null, null, null, null, null, null, 900]);
check(filled[7] === 800 && filled[17] === 900 && filled[3] > 0 && filled[3] < 100 && near(filled[8], W[8] * (1700 / (W[7] + W[17])), 1e-6), 'fehlende Stunden nach Ganglinie ergänzt');

// ---- 8. Zählwerte steuern die Simulation ----
{
  const probe = new S.Simulation(net, {});
  const id = probe.entries()[2].id;
  const counts = Array(24).fill(null);
  counts[7] = 1200;
  counts[8] = 1200;
  const { sim } = entered({ profile: W, startClock: 7.5 * 3600, flow: 50, entries: { [id]: { counts } } }, 1200);
  const e = sim.entries().find((x) => x.id === id);
  check(e.counted && near((e.entered + e.backlog) / 400, 1, 0.2), `Zählung 1200 Kfz/h: ${e.entered + e.backlog} in 20 min (erwartet 400)`);
}
process.exit(failed ? 1 : 0);
