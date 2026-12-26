/**
 * Bedienelemente der Verkehrssimulation: Ablauf und Uhr, Nachfrage mit Tagesgang, Zählwerte,
 * Gebiete, Kennzahlen mit kleinen Diagrammen, Zufahrts-Editor und Signalprogramm im Kreuzungseditor.
 */
import './simpanel.css';
import { buildNetwork, type Network } from './network';
import type { Built } from './render';
import type { SimStats } from './sim';
import { CLASS_FLOW, END_WHY_LABELS, FLAT_DEFAULT, PROFILES, ROAD_CLASS_LABELS, WERKTAG, assignCounts, fmtClock, parseCounts, peakOf, sourceLabel, type EntryRef, type ProfileName } from './simdemand';
import { setEndRole } from './core/net';
import { SVZ_CREDIT, SVZ_FILE, assignSvz, parseSvz } from './svz';
import type { EndRole } from './model';
import { AMBER, ALL_RED, SIGNAL_MODES, buildProgram, greenWave, movements, phaseLabel, type SignalMode, type SignalPlan } from './simsignal';
import { entryId } from './simdemand';
import type { Entry, SimView } from './simview';
import type { Store } from './store';
import { button, field, foldGroup, h, segmented, select, slider, toggle } from './ui';

export const SPEEDS = [1, 2, 5, 10, 30, 60];
const COMPASS = ['Ost', 'Nordost', 'Nord', 'Nordwest', 'West', 'Südwest', 'Süd', 'Südost'];
const PROFILE_LABELS: Record<ProfileName, string> = { werktag: 'Werktag', wochenende: 'Wochenende', konstant: 'Gleichmäßig' };
const kmh = (ms: number) => `${(ms * 3.6).toFixed(0)} km/h`;
const fmtS = (s: number) => (s >= 90 ? `${(s / 60).toFixed(1).replace('.', ',')} min` : `${s.toFixed(0)} s`);

/** Netz für Editoren ohne laufende Simulation (zwischengespeichert je Darstellung) */
let netCache: { built: Built; net: Network } | null = null;
export function networkFor(store: Store, built: Built, sim: SimView | null): Network {
  if (sim?.net && sim.active) return sim.net;
  if (netCache?.built !== built) netCache = { built, net: buildNetwork(store.project, built.junctions) };
  return netCache.net;
}

// ---- Seitenleiste: Simulation ------------------------------------------------------

export function simPanel(sim: SimView, store: Store, getBuilt: () => Built): HTMLElement {
  const st = sim.settings();
  const ffBusy = sim.progress !== null;
  const stats = h('div', { class: 'sim-stats', id: 'sim-stats' }, sim.active ? '' : 'Noch nicht gestartet.');
  const clock = h('div', { class: 'sim-clock', id: 'sim-clock' });
  fillClock(clock, sim);
  const charts = h('div', { class: 'sim-charts', id: 'sim-charts' });
  const queues = h('div', { class: 'sim-list', id: 'sim-queues' });
  const ff = (secs: number) => () => void sim.fastForward(secs);
  const el = foldGroup(
    'sim',
    'Simulation',
    true,
    clock,
    sim.error ? h('div', { class: 'sim-error' }, `Simulation angehalten: ${sim.error.split('\n')[0]}`) : null,
    h(
      'div',
      { class: 'row' },
      button(sim.running ? 'Pause' : sim.active ? 'Weiter' : 'Starten', () => (sim.running ? sim.pause() : sim.start()), {
        icon: sim.running ? 'pause' : 'play',
        kind: sim.running ? undefined : 'primary',
        action: 'sim-toggle',
      }),
      button('', () => sim.restart(), { icon: 'undo', kind: 'ghost', disabled: !sim.active, action: 'sim-restart', title: 'Neu beginnen (Uhr auf Startzeit)' }),
      button('Beenden', () => sim.stop(), { icon: 'stop', kind: 'ghost', disabled: !sim.active, action: 'sim-stop' }),
    ),
    h('div', { class: 'sim-sub' }, 'Zeitraffer'),
    segmented(
      SPEEDS.map((v) => ({ value: v, label: `${v}×` })),
      sim.speed,
      (v) => {
        sim.speed = v;
        sim.onChange();
      },
      'sim-speed',
    ),
    field(
      'Vorspulen',
      h(
        'div',
        { class: 'row' },
        button('+15 min', ff(900), { kind: 'ghost', disabled: ffBusy, action: 'sim-ff15' }),
        button('+1 h', ff(3600), { kind: 'ghost', disabled: ffBusy, action: 'sim-ff60' }),
      ),
      ffBusy ? 'Rechnet ohne Darstellung …' : undefined,
    ),
    ffBusy ? h('div', { class: 'progress' }, h('div', { class: 'progress-fill', id: 'sim-ff', style: `width:${Math.round((sim.progress ?? 0) * 100)}%` })) : null,
    stats,
    charts,
    queues,
  );
  const body = el.querySelector('.fold-body')!;
  const extra: (Node | null)[] = [
    demandGroup(sim, store, getBuilt),
    toggle('Verkehrslage und Rückstau zeigen', sim.overlay, (v) => sim.setOverlay(v), 'sim-overlay'),
    sim.overlay ? h('div', { class: 'sim-legend' }, h('span', {}, 'frei'), h('i', {}), h('span', {}, 'Stau'), h('b', {}), h('span', {}, 'Rückstau')) : null,
    toggle('Mit Verkehr beginnen', st.prefill, (v) => sim.update({ prefill: v }), 'sim-prefill'),
    h(
      'p',
      { class: 'muted small' },
      'Fahrten beginnen an offenen Straßenenden (Punkte, anklickbar) und in Gebieten, folgen dem schnellsten Weg, wechseln die Spur und beachten Ampeln, Vorfahrt und freie Plätze hinter der Kreuzung.',
    ),
  ];
  body.append(...extra.filter((x): x is Node => !!x));
  if (sim.stats) queueMicrotask(() => showSimStats(sim));
  return el;
}

function demandGroup(sim: SimView, store: Store, getBuilt: () => Built): HTMLElement {
  const st = sim.settings();
  const msg = h('div', { class: 'muted small', id: 'sim-import-msg' }, sim.importMsg);
  const file = h('input', { type: 'file', accept: '.csv,.json,.txt', style: 'display:none', 'data-action': 'sim-counts-file' }) as HTMLInputElement;
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    if (!f) return;
    sim.importMsg = importCounts(sim, store, getBuilt, await f.text());
    sim.onChange();
    file.value = '';
  });
  const counted = Object.values(st.entries ?? {}).filter((e) => e.counts?.some((x) => x != null)).length;
  const areas = st.areas ?? [];
  return h(
    'div',
    { class: 'sim-demand' },
    h('div', { class: 'sim-sub' }, 'Nachfrage'),
    field(
      'Tagesgang',
      select(
        (Object.keys(PROFILES) as ProfileName[]).map((p) => ({ value: p, label: PROFILE_LABELS[p] })),
        st.profile,
        (v) => sim.update({ profile: v }),
        'sim-profile',
      ),
    ),
    profileChart(st.profile, sim.stats?.clock ?? st.start),
    field(
      'Beginn',
      select(
        Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, '0')}:00` })),
        String(Math.floor(st.start / 3600)),
        (v) => {
          sim.update({ start: +v * 3600 });
          if (sim.active) sim.restart();
        },
        'sim-start',
      ),
    ),
    field(
      'Gesamtmenge',
      slider(st.demand, 0.1, 3, 0.05, (v) => sim.update({ demand: v }), (v) => `${Math.round(v * 100)} %`),
    ),
    field(
      'Menge je Zufahrt',
      segmented<'class' | 'flat'>(
        [
          { value: 'class', label: 'nach Straßenart', title: 'Schätzung je Fahrstreifen nach Straßenart der Zufahrt' },
          { value: 'flat', label: 'pauschal', title: 'Gleiche Menge je Fahrstreifen an allen Zufahrten' },
        ],
        st.flow === undefined ? 'class' : 'flat',
        (v) => sim.update({ flow: v === 'flat' ? FLAT_DEFAULT : undefined }),
        'sim-flow-mode',
      ),
      st.flow === undefined
        ? `Spitzenstunde je Fahrstreifen: Hauptstraße ${CLASS_FLOW.secondary}, Sammelstraße ${CLASS_FLOW.tertiary}, Wohnstraße ${CLASS_FLOW.residential} Kfz/h; Sackgassen nur Anliegerverkehr`
        : undefined,
    ),
    st.flow !== undefined
      ? field(
          'Je Fahrstreifen',
          slider(st.flow, 50, 1200, 25, (v) => sim.update({ flow: v }), (v) => `${v} Kfz/h`),
          'Pauschal zur Spitzenstunde, je Zufahrt änderbar (Punkt anklicken)',
        )
      : null,
    h(
      'p',
      { class: 'muted small', 'data-note': 'demand' },
      'Die Mengen sind Schätzungen nach Straßenart, keine Messwerte. Echte Werte über „Zählwerte laden“ oder je Zufahrt (Punkt anklicken).',
    ),
    h(
      'div',
      { class: 'row' },
      button('Zählwerte laden', () => file.click(), { kind: 'ghost', icon: 'file', action: 'sim-counts', title: 'CSV oder JSON: Zufahrt bzw. Ort, Stunde, Kfz/h' }),
      button('Entfernen', () => {
        const entries = { ...sim.settings().entries };
        for (const [k, e] of Object.entries(entries)) entries[k] = { ...e, counts: undefined };
        sim.update({ entries });
      }, { kind: 'ghost', disabled: !counted, action: 'sim-counts-clear' }),
    ),
    file,
    counted ? h('div', { class: 'muted small' }, `Zählwerte für ${counted} Zufahrt${counted === 1 ? '' : 'en'} aktiv`) : null,
    msg,
    h(
      'div',
      { class: 'row' },
      button('Verkehrszählung übernehmen', () => void loadSvz(sim, store), {
        kind: 'ghost',
        icon: 'file',
        action: 'sim-svz',
        title: 'DTV der Straßenverkehrszählung Baden-Württemberg 2024 an Bundes-, Landes- und Kreisstraßen (OSM-Straßennummer)',
      }),
    ),
    h('div', { class: 'muted small', 'data-note': 'svz' }, sim.svzMsg ?? '', sim.svzMsg ? h('br') : null, SVZ_CREDIT),
    h('div', { class: 'sim-sub' }, 'Gebiete'),
    ...areas.map((a, i) =>
      h(
        'div',
        { class: 'sim-area', 'data-area': a.id },
        h('div', { class: 'row' }, h('b', {}, a.name ?? `Gebiet ${i + 1}`), button('', () => sim.update({ areas: areas.filter((x) => x !== a) }), { icon: 'trash', kind: 'ghost', title: 'Gebiet entfernen' })),
        field('Fahrten', slider(a.trips, 0, 3000, 50, (v) => sim.update({ areas: areas.map((x) => (x === a ? { ...x, trips: v } : x)) }), (v) => `${v}/h`)),
        field('Radius', slider(a.radius, 50, 800, 10, (v) => sim.update({ areas: areas.map((x) => (x === a ? { ...x, radius: v } : x)) }), (v) => `${v} m`)),
      ),
    ),
    button('Gebiet in Kartenmitte', () => {
      const c = sim.mapCenter();
      sim.update({ areas: [...areas, { id: `a${Date.now().toString(36)}`, name: `Gebiet ${areas.length + 1}`, center: c, radius: 200, trips: 300 }] });
    }, { kind: 'ghost', icon: 'plus', action: 'sim-area-add', title: 'Wohn- oder Gewerbegebiet: Fahrten beginnen und enden auf den Straßen im Umkreis' }),
  );
}

/** Verkehrszählung BW laden und den Straßenzügen zuordnen (ein Rückgängig-Schritt) */
export async function loadSvz(sim: SimView, store: Store, text?: string): Promise<string> {
  let msg: string;
  try {
    const csv = text ?? (await (await fetch(`${import.meta.env.BASE_URL}${SVZ_FILE}`)).text());
    const stations = parseSvz(csv);
    if (!stations.length) throw new Error('Datei ohne Zählstellen');
    const res = store.edit((net) => assignSvz(net, stations));
    msg = res.stations.length
      ? `${res.stations.length} Zählstelle${res.stations.length === 1 ? '' : 'n'}, ${res.corridors} Straßenzüge mit gemessenem DTV`
      : 'Keine passende Zählstelle im Netz (nur Bundes-, Landes- und Kreisstraßen mit OSM-Straßennummer)';
  } catch (e) {
    msg = `Verkehrszählung nicht geladen: ${(e as Error).message}`;
  }
  sim.svzMsg = msg;
  sim.onChange();
  return msg;
}

/** Zählwerte einlesen und den Zufahrten zuordnen; Ergebnis als Text */
export function importCounts(sim: SimView, store: Store, getBuilt: () => Built, text: string): string {
  const { rows, errors } = parseCounts(text);
  if (!rows.length) return `Nichts übernommen. ${errors.slice(0, 3).join(' · ')}`;
  const refs = entryRefs(sim, store, getBuilt);
  const res = assignCounts(rows, refs);
  const entries = { ...sim.settings().entries };
  for (const [id, counts] of Object.entries(res.counts)) entries[id] = { ...entries[id], counts };
  sim.update({ entries });
  const n = Object.keys(res.counts).length;
  const parts = [`${res.matched} Werte für ${n} Zufahrt${n === 1 ? '' : 'en'} übernommen`];
  if (res.unmatched.length) parts.push(`nicht gefunden: ${res.unmatched.slice(0, 4).join(', ')}`);
  if (res.ambiguous.length) parts.push(`mehrdeutig (alle Enden): ${res.ambiguous.slice(0, 3).join(', ')}`);
  if (errors.length) parts.push(`${errors.length} Zeilen fehlerhaft (${errors[0]})`);
  return parts.join(' · ');
}

/** Zufahrten mit ID, Straßenname und Lage — auch ohne laufende Simulation */
export function entryRefs(sim: SimView, store: Store, getBuilt: () => Built): EntryRef[] {
  if (sim.entries.length) return sim.entries.map((e) => ({ id: e.id, name: e.name.split(' · ')[0], lngLat: e.lngLat }));
  const net = networkFor(store, getBuilt(), sim);
  const out: EntryRef[] = [];
  for (const n of net.nodes.values()) {
    if (n.kind !== 'end') continue;
    const e = net.edges.find((x) => x.from === n.id || x.to === n.id);
    const name = store.project.roads.find((r) => r.id === e?.roadId)?.name ?? '';
    out.push({ id: entryId(n.key), name, lngLat: net.toLngLat(n.pos) });
  }
  return out;
}

/** Ganglinie als Balken, aktuelle Stunde hervorgehoben */
function profileChart(profile: ProfileName, clock: number): SVGSVGElement {
  const vals = PROFILES[profile] ?? WERKTAG.map(() => 1);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 240 36');
  svg.setAttribute('class', 'sim-profile');
  const hour = Math.floor((clock % 86400) / 3600);
  vals.forEach((v, i) => {
    const r = document.createElementNS(ns, 'rect');
    const hgt = Math.max(1, v * 30);
    r.setAttribute('x', String(i * 10 + 1));
    r.setAttribute('y', String(32 - hgt));
    r.setAttribute('width', '8');
    r.setAttribute('height', String(hgt));
    r.setAttribute('rx', '1.5');
    r.setAttribute('class', i === hour ? 'now' : '');
    svg.append(r);
  });
  const t = document.createElementNS(ns, 'title');
  t.textContent = 'Anteil an der Spitzenstunde je Stunde (0–23 Uhr)';
  svg.append(t);
  return svg;
}

/** Kleines Liniendiagramm */
function spark(values: number[], color: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 28');
  svg.setAttribute('preserveAspectRatio', 'none');
  const max = Math.max(1e-6, ...values);
  const pts = values.map((v, i) => `${values.length > 1 ? (i / (values.length - 1)) * 100 : 50},${26 - (v / max) * 24}`);
  const area = document.createElementNS(ns, 'path');
  area.setAttribute('d', `M0,27 L${pts.join(' L')} L100,27 Z`);
  area.setAttribute('fill', color + '33');
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', pts.join(' '));
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', color);
  line.setAttribute('stroke-width', '1.5');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(area, line);
  return svg;
}

/** Uhr: Kennzahlen-Zeit, sonst Startzeit */
function fillClock(clock: HTMLElement, sim: SimView) {
  const st = sim.settings();
  const t = sim.stats?.clock ?? st.start;
  clock.replaceChildren(h('b', {}, fmtClock(t)), h('span', { class: 'muted' }, ` ${PROFILE_LABELS[st.profile]}`));
  if (sim.running && sim.speed > 1 && sim.effective < sim.speed * 0.8)
    clock.append(h('span', { class: 'sim-throttle', title: 'Der Rechner schafft den Zeitraffer nicht ganz' }, ` erreicht ${sim.effective.toFixed(0)}×`));
}

/** Kennzahlen, Diagramme und Rückstaus aktualisieren, ohne die Seitenleiste neu aufzubauen */
export function showSimStats(sim: SimView) {
  const s = sim.stats;
  const clock = document.getElementById('sim-clock');
  if (clock) fillClock(clock, sim);
  const ffBar = document.getElementById('sim-ff');
  if (ffBar) ffBar.style.width = `${Math.round((sim.progress ?? 0) * 100)}%`;
  const el = document.getElementById('sim-stats');
  if (!el || !s) return;
  el.replaceChildren(
    ...[
      ['Fahrzeuge im Netz', String(s.vehicles)],
      ['⌀ Geschwindigkeit', kmh(s.meanSpeed)],
      ['Durchsatz', `${Math.round(s.throughput)} Kfz/h`],
      ['Nachfrage', `${Math.round(s.demand)} Kfz/h`],
      ['⌀ Reisezeit', s.arrived ? fmtS(s.meanTravel) : '–'],
      ['⌀ Verlustzeit', s.arrived ? fmtS(s.meanDelay) : '–'],
      ['Angekommen', String(s.arrived)],
      ['Warten an Zufahrt', String(s.backlog)],
      ['Längster Rückstau', `${Math.round(s.maxQueue)} m`],
      ['Simulierte Zeit', fmtS(s.time)],
    ].map(([k, v]) => h('div', {}, h('span', { class: 'muted' }, k), h('b', {}, v))),
  );
  const charts = document.getElementById('sim-charts');
  const ser = sim.series;
  if (charts && ser.length > 1) {
    const from = fmtClock(ser[0].clock), to = fmtClock(ser[ser.length - 1].clock);
    charts.replaceChildren(
      ...(
        [
          ['Fahrzeuge', ser.map((x) => x.vehicles), '#5b8def', (v: number) => v.toFixed(0)],
          ['⌀ km/h', ser.map((x) => x.speed), '#3ecf5a', (v: number) => v.toFixed(0)],
          ['Durchsatz Kfz/h', ser.map((x) => x.throughput), '#f7b32b', (v: number) => v.toFixed(0)],
          ['Verlustzeit s', ser.map((x) => x.delay), '#f26b21', (v: number) => v.toFixed(0)],
        ] as [string, number[], string, (v: number) => string][]
      ).map(([label, vals, color, f]) =>
        h('div', { class: 'sim-chart' }, h('div', { class: 'sim-chart-head' }, h('span', { class: 'muted' }, label), h('b', {}, f(vals[vals.length - 1]))), spark(vals, color)),
      ),
      h('div', { class: 'sim-chart-axis muted' }, h('span', {}, from), h('span', {}, to)),
    );
  }
  const qs = document.getElementById('sim-queues');
  if (qs) {
    const list = sim.queues(5);
    qs.replaceChildren(...(list.length ? [h('div', { class: 'sim-sub' }, 'Längste Rückstaus'), ...list.map((q) => h('div', { class: 'sim-row' }, h('span', {}, q.name), h('b', {}, `${Math.round(q.m)} m`)))] : []));
  }
}

// ---- Zufahrt (Andock-Bereich) ------------------------------------------------------

export function entryEditor(sim: SimView, e: Entry, store?: Store): HTMLElement {
  const st = sim.settings();
  const own = st.entries?.[e.id] ?? {};
  const set = (patch: Partial<typeof own>) => {
    const entries = { ...sim.settings().entries };
    const next = { ...entries[e.id], ...patch };
    for (const k of Object.keys(next) as (keyof typeof next)[]) if (next[k] === undefined) delete next[k];
    if (Object.keys(next).length) entries[e.id] = next;
    else delete entries[e.id];
    sim.update({ entries });
    sim.dock?.show(entryEditor(sim, { ...e, ...sim.entries.find((x) => x.id === e.id) }, store));
  };
  // Zufahrt oder Sackgasse: am Knoten des Netzes (rückgängig machbar)
  const i = e.id.lastIndexOf(':');
  const c = store?.project.net.corridors[e.id.slice(0, i)];
  const nodeId = c?.[e.id.slice(i + 1) as 'a' | 'b'];
  const setRole = (role: EndRole | undefined) => {
    if (!store || !nodeId) return;
    store.edit((net) => setEndRole(net, nodeId, role));
    sim.dock?.show(entryEditor(sim, { ...e, role: role ?? e.role, why: role ? 'user' : e.why }, store));
  };
  const counted = own.counts?.some((x) => x != null);
  const est = peakOf({ dtv: e.dtv, oneway: !e.outLanes, role: e.role, flat: st.flow, cls: e.cls, lanes: e.inLanes });
  const source = counted ? 'count' : own.flow !== undefined ? 'own' : est.source;
  const userRole = nodeId ? store?.project.net.nodes[nodeId]?.role : undefined;
  return h(
    'div',
    { class: 'me sim-entry', 'data-entry': e.id },
    h('div', { class: 'kicker' }, e.role === 'dead' ? 'Sackgasse' : 'Zufahrt'),
    h('div', { class: 'title' }, e.name),
    h('div', { class: 'muted small' }, `${e.inLanes} Fahrstreifen hinein · ${e.outLanes} hinaus · ID ${e.id}`),
    h(
      'div',
      { class: 'sim-stats' },
      h('div', {}, h('span', { class: 'muted' }, 'Jetzt'), h('b', {}, `${Math.round(e.demand)} Kfz/h`)),
      h('div', {}, h('span', { class: 'muted' }, 'Eingefahren'), h('b', {}, String(e.entered))),
      h('div', {}, h('span', { class: 'muted' }, 'Warten'), h('b', {}, String(e.backlog))),
      h('div', {}, h('span', { class: 'muted' }, 'Quelle'), h('b', {}, sourceLabel(source, e.cls, e.dtv, e.svz))),
      h('div', {}, h('span', { class: 'muted' }, 'Straßenart'), h('b', {}, `${ROAD_CLASS_LABELS[e.cls]}${e.clsEst ? ' (geschätzt)' : ''}`)),
    ),
    store && nodeId
      ? field(
          'Ende',
          h(
            'div',
            { class: 'row' },
            segmented<EndRole>(
              [
                { value: 'entry', label: 'Zufahrt' },
                { value: 'dead', label: 'Sackgasse' },
              ],
              e.role,
              (v) => setRole(v),
              'entry-role',
            ),
            userRole ? button('Automatisch', () => setRole(undefined), { kind: 'ghost', action: 'entry-role-auto' }) : null,
          ),
          END_WHY_LABELS[e.why],
        )
      : null,
    field(
      'Spitzenstunde',
      slider(own.flow ?? Math.round(est.peak), 0, 3000, 25, (v) => set({ flow: v }), (v) => `${v} Kfz/h`),
      counted ? 'Zählwerte haben Vorrang' : undefined,
    ),
    field('Als Ziel', slider(own.weight ?? 1, 0, 5, 0.1, (v) => set({ weight: v }), (v) => `${v.toFixed(1).replace('.', ',')}×`), 'Anteil der Fahrten, die hier enden'),
    h(
      'div',
      { class: 'row' },
      button('Vorgabe', () => set({ flow: undefined, weight: undefined }), { kind: 'ghost', disabled: own.flow === undefined && own.weight === undefined, action: 'entry-reset' }),
      counted ? button('Zählung entfernen', () => set({ counts: undefined }), { kind: 'ghost', action: 'entry-counts-clear' }) : null,
    ),
  );
}

// ---- Kreuzungseditor: Signalprogramm -----------------------------------------------

export function signalGroup(sim: SimView, store: Store, getBuilt: () => Built, key: string): HTMLElement | null {
  const net = networkFor(store, getBuilt(), sim);
  const node = [...net.nodes.values()].find((n) => n.key === key);
  if (!node) return null;
  const moves = movements(net).get(node.id) ?? [];
  if (!moves.length) return h('section', { class: 'group' }, h('h3', {}, 'Signalprogramm'), h('p', { class: 'muted small' }, 'Keine Fahrbeziehungen gefunden.'));
  const plan = sim.signalPlan(key);
  const prog = buildProgram(moves, plan, node.clash, node.bundle);
  const nameOf = (edge: string) => store.project.roads.find((r) => r.id === net.edges.find((e) => e.id === edge)?.roadId)?.name || 'Straße';
  const set = (p: SignalPlan | null) => sim.setSignalPlan(key, p);
  // Zufahrten mit Geradeausverkehr: Grüne Welle in dieser Fahrtrichtung
  const approaches = [...new Set(moves.filter((m) => m.turn === 'straight').map((m) => m.edge))].map((edge) => {
    const h = moves.find((m) => m.edge === edge)!.heading;
    return { edge, label: `${nameOf(edge)} · nach ${COMPASS[((Math.round(h / (Math.PI / 4)) % 8) + 8) % 8]}` };
  });
  const wave = (edge: string) => {
    const byKey: Record<string, SignalPlan> = {};
    for (const n of net.nodes.values()) if (n.control === 'signals') byKey[n.key] = sim.signalPlan(n.key);
    const res = greenWave(net, edge, 50, byKey);
    sim.setSignalPlans(res);
    return Object.keys(res).length;
  };
  const waveMsg = h('div', { class: 'muted small', id: 'sim-wave-msg' }, sim.waveMsg);
  // ohne Grünzeiten: automatisch aus der Nachfrage
  const auto = !plan.greens?.length;
  return h(
    'section',
    { class: 'group sim-signal', 'data-signal': key },
    h('h3', {}, 'Signalprogramm'),
    segmented(
      SIGNAL_MODES,
      plan.mode ?? 'zwei',
      (m: SignalMode) => set({ mode: m, offset: plan.offset }),
      'signal-mode',
    ),
    field(
      'Grünzeiten',
      segmented(
        [
          { value: 'auto', label: 'Automatisch', title: 'Umlauf und Grünzeiten nach Webster aus der gemessenen Nachfrage, alle 5 min neu' },
          { value: 'fixed', label: 'Fest', title: 'Grünzeiten wie unten eingestellt' },
        ],
        auto ? 'auto' : 'fixed',
        (v) => {
          const { greens: _, ...rest } = plan;
          set(v === 'auto' ? rest : { ...plan, greens: prog.phases.map((p) => p.green) });
        },
        'signal-auto',
      ),
    ),
    phaseBand(prog),
    ...prog.phases.map((ph, i) =>
      field(
        `Phase ${i + 1}`,
        slider(ph.green, 3, 90, 1, (v) => set({ ...plan, greens: prog.phases.map((p, j) => (j === i ? v : p.green)) }), (v) => `${v} s`),
        phaseLabel(ph, nameOf) + (ph.protectedLeft && ph.moves.some((m) => m.turns.includes('left')) ? ' · geschützt' : ''),
      ),
    ),
    field('Versatz', slider(plan.offset ?? 0, 0, Math.round(prog.cycle), 1, (v) => set({ ...plan, offset: v }), (v) => `${v} s`), plan.offset === undefined ? 'nicht festgelegt: zufällig' : undefined),
    h('div', { class: 'muted small' }, `Umlauf ${prog.cycle.toFixed(0)} s · je Phasenwechsel ${AMBER} s Gelb und ${ALL_RED} s Räumzeit`),
    auto ? h('div', { class: 'muted small sim-signal-auto' }, 'Umlauf und Grünzeiten aus der Nachfrage (Webster, 60–90 s), alle 5 min neu; die Regler zeigen die Vorgabe für „Fest“.') : null,
    h('div', { class: 'sim-sub' }, 'Grüne Welle (50 km/h)'),
    ...approaches.map((a) =>
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'sim-wave-name' }, a.label),
        button('Welle', () => {
          const n = wave(a.edge);
          sim.waveMsg = n ? `Grüne Welle: Versatz an ${n} Ampel${n === 1 ? '' : 'n'} gesetzt` : 'Keine Ampeln in dieser Richtung';
          sim.onChange();
        }, { kind: 'ghost', action: 'green-wave', title: 'Gemeinsamer Umlauf und Versatz für alle Ampeln geradeaus in dieser Richtung' }),
      ),
    ),
    waveMsg,
    button('Zurücksetzen', () => set(null), { kind: 'ghost', disabled: !Object.keys(plan).length, action: 'signal-reset' }),
  );
}

/** Phasenband: Grün, Gelb, Rot je Phase über den Umlauf */
function phaseBand(prog: ReturnType<typeof buildProgram>): HTMLElement {
  return h(
    'div',
    { class: 'sim-band' },
    ...prog.phases.map((ph, i) =>
      h(
        'div',
        { class: 'sim-band-row' },
        h('span', { class: 'muted' }, String(i + 1)),
        h(
          'div',
          { class: 'sim-band-track' },
          h('i', { class: 'g', style: `left:${(ph.start / prog.cycle) * 100}%;width:${(ph.green / prog.cycle) * 100}%` }),
          h('i', { class: 'a', style: `left:${((ph.start + ph.green) / prog.cycle) * 100}%;width:${(AMBER / prog.cycle) * 100}%` }),
        ),
      ),
    ),
  );
}

export type { SimStats };
