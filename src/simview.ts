/**
 * Simulation im Browser: Rechnung im Web Worker, Fahrzeuge als WebGL-Ebene, Verkehrslage und
 * Rückstau als Linien, Zufahrten als anklickbare Punkte. Einstellungen in project.sim.
 */
import type { Feature, FeatureCollection, LineString, Point } from 'geojson';
import type { GeoJSONSource, Map as MapLibre, MapLayerMouseEvent } from 'maplibre-gl';
import type { Vec } from './geometry';
import type { LngLat } from './model';
import { buildNetwork, type Network } from './network';
import type { Built } from './render';
import type { EntryInfo, SimConfig, SimStats } from './sim';
import { PROFILES, SIM_DEFAULTS, type SimSettings } from './simdemand';
import { VehicleLayer } from './simgl';
import { BRIDGE_FIRST, GROUND_FIRST, tunnelsVisible } from './map';
import type { SignalPlan } from './simsignal';
import type { FromWorker, ToWorker } from './simworker';
import type { Store } from './store';

export type Entry = EntryInfo & { name: string; lngLat: LngLat };
const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };
/** Verkehrslage und Rückstau, je unter und über den Brücken */
const OVERLAY_LAYERS = ['sim-traffic-down', 'sim-traffic', 'sim-traffic-up', 'sim-queue', 'sim-queue-up'];
const COMPASS = ['Ost', 'Nordost', 'Nord', 'Nordwest', 'West', 'Südwest', 'Süd', 'Südost'];
/** ab so vielen Straßenzügen: Kreuzungsdaten vor dem Start in Häppchen rechnen */
const PREPARE_MIN = 1500;

export class SimView {
  running = false;
  /** Zeitraffer (gewünscht) */
  speed = 1;
  /** tatsächlich erreichter Zeitraffer (Rechenleistung) */
  effective = 1;
  /** Verkehrslage und Rückstau zeigen */
  overlay = true;
  /** wird bei jeder Zustandsänderung gerufen (Seitenleiste, Werkzeugleiste) */
  onChange = () => {};
  /** wird etwa alle 0,4 s mit Kennzahlen gerufen */
  onStats = (_s: SimStats) => {};
  /** Andock-Bereich für den Zufahrts-Editor (gesetzt von main) */
  dock: { show: (el: HTMLElement) => void; close: () => void } | null = null;
  /** Inhalt des Zufahrts-Editors (gesetzt von simpanel) */
  entryEditor: ((e: Entry) => HTMLElement) | null = null;

  stats: SimStats | null = null;
  series: { clock: number; vehicles: number; speed: number; throughput: number; delay: number }[] = [];
  entries: Entry[] = [];
  /** Ergebnis der letzten Übernahme der Verkehrszählung */
  svzMsg: string | null = null;
  /** Kennzahlen je Kante (Reihenfolge wie net.edges) */
  level: Float32Array | null = null;
  queue: Float32Array | null = null;
  net: Network | null = null;
  /** Fortschritt beim Vorspulen (0…1), sonst null */
  progress: number | null = null;
  /** gezeichnete Bilder (für Tests) */
  frames = 0;
  error: string | null = null;
  /** letzte Meldungen (Zählwert-Import, Grüne Welle) für die Seitenleiste */
  importMsg = '';
  waveMsg = '';

  /** Fahrzeuge im Gelände; im Tunnel (gedämpft, unter dem Gelände, stets flach) und auf Brücken eigene Ebenen */
  readonly layer = new VehicleLayer('sim-vehicles', 1);
  readonly layerDown = new VehicleLayer('sim-vehicles-down', 0, 0.45, false);
  readonly layerUp = new VehicleLayer('sim-vehicles-up', 2);
  private get layers() {
    return [this.layerDown, this.layer, this.layerUp];
  }
  private worker: Worker | null = null;
  private raf = 0;
  private last = 0;
  private owed = 0;
  private inFlight = false;
  private spare: ArrayBuffer | null = null;
  private current: Float32Array | null = null;
  private signature = '';
  private ffDone: (() => void) | null = null;
  private simDone = 0;
  private effAt = 0;
  private edgeLines: { f: Feature<LineString>; shape: Vec[]; box: [number, number, number, number] }[] = [];
  private markerAt = new Map<string, LngLat>();
  /** zuletzt an die Karte gegebener Zustand je Kante (Verkehrslage): Stufe·100, Belegt */
  private shownLevel = new Int16Array(0);
  /** Himmelsrichtung und Lage je Zufahrt (je Netz einmal) */
  private nameOf = new Map<string, { dir: string; lngLat: LngLat }>();
  private center: Vec | null = null;
  /** Rechnung bei verstecktem Tab angehalten */
  private hiddenPause = false;

  constructor(
    private map: MapLibre,
    private store: Store,
    private getBuilt: () => Built,
  ) {
    map.on('click', 'sim-entries', (e: MapLayerMouseEvent) => {
      const id = e.features?.[0]?.properties?.id as string | undefined;
      const entry = this.entries.find((x) => x.id === id);
      if (entry && this.dock && this.entryEditor) this.dock.show(this.entryEditor(entry));
    });
    map.on('mouseenter', 'sim-entries', () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', 'sim-entries', () => (map.getCanvas().style.cursor = ''));
    // Verkehrslage der neu sichtbaren Kanten nachtragen
    map.on('moveend', () => this.overlay && this.level && this.updateLevels());
    // Tab im Hintergrund: nicht rechnen, beim Zurückkehren weiter
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.running) {
        this.hiddenPause = true;
        this.pause();
      } else if (!document.hidden && this.hiddenPause) {
        this.hiddenPause = false;
        this.start();
      }
    });
  }

  /** läuft eine Simulation (auch pausiert)? — Kurzform für ältere Aufrufer */
  get sim(): { stats: () => SimStats | null } | null {
    return this.worker ? { stats: () => this.stats } : null;
  }
  get active() {
    return !!this.worker || this.preparing;
  }

  /** großes Netz: Kreuzungsdaten werden vor dem Start in Häppchen gerechnet */
  preparing = false;
  /** Nachrichten bis zum Start des Workers */
  private queued: [ToWorker, Transferable[]][] = [];

  /**
   * Simulation anlegen. Großes Netz: erst die Kreuzungsdaten Knoten für Knoten (je Bild ~8 ms),
   * dann das Spurnetz — die Seite bleibt bedienbar, das Ergebnis ist dasselbe.
   */
  private ensureLaunched() {
    if (this.worker || this.preparing) return;
    if (this.store.project.roads.length < PREPARE_MIN) return this.launch(buildNetwork(this.store.project, this.getBuilt().junctions), 0);
    this.preparing = true;
    const ids = Object.keys(this.store.project.net.nodes);
    let i = 0;
    const slice = () => {
      if (!this.preparing) return;
      const junctions = this.getBuilt().junctions;
      const end = performance.now() + 8;
      while (i < ids.length && performance.now() < end) junctions?.get(ids[i++]);
      if (i < ids.length) return void setTimeout(slice, 0);
      this.preparing = false;
      this.launch(buildNetwork(this.store.project, this.getBuilt().junctions), 0);
      for (const [m, t] of this.queued.splice(0)) this.post(m, t);
      this.onChange();
    };
    setTimeout(slice, 0);
    this.onChange();
  }

  /** Einstellungen mit Vorgaben */
  settings(): Required<Pick<SimSettings, 'start' | 'profile' | 'demand' | 'prefill'>> & SimSettings {
    return { ...SIM_DEFAULTS, ...this.store.project.sim };
  }

  /** Einstellungen ändern, speichern und an die laufende Simulation geben */
  update(patch: Partial<SimSettings>) {
    this.store.project.sim = { ...this.store.project.sim, ...patch };
    this.store.scheduleSave();
    this.post({ t: 'config', cfg: this.config() });
    if (patch.areas) this.drawAreas();
    this.onChange();
  }

  /** Kartenmitte (für neue Gebiete) */
  mapCenter(): LngLat {
    const c = this.map.getCenter();
    return [c.lng, c.lat];
  }

  /** Gebiete als Kreise */
  private drawAreas() {
    this.ensureLayers();
    const areas = this.settings().areas ?? [];
    this.setSource('sim-areas', {
      type: 'FeatureCollection',
      features: areas.map((a) => {
        const k = Math.cos((a.center[1] * Math.PI) / 180);
        const ring = Array.from({ length: 49 }, (_, i) => {
          const t = (i / 48) * 2 * Math.PI;
          return [a.center[0] + (a.radius * Math.cos(t)) / (111320 * k), a.center[1] + (a.radius * Math.sin(t)) / 111320];
        });
        return { type: 'Feature', properties: { id: a.id }, geometry: { type: 'Polygon', coordinates: [ring] } };
      }),
    });
  }

  /** Signalprogramm eines Knotens (Knoten-ID bzw. führender Knoten eines Bereichs) */
  signalPlan(key: string): SignalPlan {
    return this.settings().signals?.[key] ?? {};
  }
  setSignalPlan(key: string, plan: SignalPlan | null) {
    this.setSignalPlans({ [key]: plan });
  }
  /** mehrere Knoten auf einmal (Grüne Welle) */
  setSignalPlans(plans: Record<string, SignalPlan | null>) {
    const signals = { ...this.settings().signals };
    for (const [key, plan] of Object.entries(plans)) {
      if (plan) signals[key] = plan;
      else delete signals[key];
    }
    this.update({ signals });
  }

  private config(): Partial<SimConfig> {
    return this.configFor(this.net);
  }

  /** Einstellungen für ein Netz */
  configFor(net: Network | null): Partial<SimConfig> {
    const s = this.settings();
    const signals: Record<string, SignalPlan> = { ...s.signals };
    const toLocal = net?.toLocal ?? ((p: LngLat) => p as Vec);
    return {
      startClock: s.start,
      profile: PROFILES[s.profile] ?? null,
      demand: s.demand,
      flow: s.flow,
      entries: s.entries ?? {},
      areas: (s.areas ?? []).map((a) => ({ ...a, center: toLocal(a.center) })),
      signals,
    };
  }

  private post(m: ToWorker, transfer: Transferable[] = []) {
    if (this.preparing && !this.worker) return void this.queued.push([m, transfer]);
    this.worker?.postMessage(m, transfer);
  }

  /** Netz neu aufbauen (nach Änderungen am Entwurf); läuft weiter, wenn es lief */
  rebuild() {
    if (!this.worker) return;
    const net = buildNetwork(this.store.project, this.getBuilt().junctions);
    // gleiches Netz (nur Eigenschaften geändert): Fahrzeuge behalten
    if (signatureOf(net) === this.signature) {
      this.net = net;
      this.post({ t: 'config', cfg: this.config() });
      return;
    }
    this.launch(net, this.stats?.time ?? 0);
  }

  private launch(net: Network, time: number) {
    this.worker?.terminate();
    this.net = net;
    this.signature = signatureOf(net);
    this.inFlight = false;
    this.spare = null;
    this.error = null;
    this.nameOf.clear();
    this.center = null;
    this.series = [];
    const w = new Worker(new URL('./simworker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<FromWorker>) => this.receive(e.data);
    w.onerror = (e) => {
      this.error = e.message;
      console.error('Simulation:', e.message);
    };
    this.worker = w;
    this.buildOverlay(net);
    const cfg = this.config();
    const prefill = this.settings().prefill;
    this.post({ t: 'init', net: { nodes: net.nodes, edges: net.edges, conns: net.conns }, origin: net.toLngLat([0, 0]), cfg, time, populate: prefill && time === 0 ? -1 : 0 });
  }

  start() {
    this.ensureLaunched();
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    // Messung neu beginnen, bis dahin Wunschwert
    this.effective = this.speed;
    this.effAt = this.last;
    this.simDone = 0;
    this.owed = 0;
    this.raf = requestAnimationFrame(this.loop);
    this.onChange();
  }

  pause() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.onChange();
  }

  /** Simulation beenden und Fahrzeuge entfernen */
  stop() {
    this.hiddenPause = false;
    this.preparing = false;
    this.queued = [];
    this.pause();
    this.worker?.terminate();
    this.worker = null;
    this.stats = null;
    this.series = [];
    this.entries = [];
    for (const l of this.layers) l.setFrame(null);
    this.dock?.close();
    for (const id of ['sim-vehicles', 'sim-vehicles-down', 'sim-vehicles-up', ...OVERLAY_LAYERS, 'sim-entries', 'sim-areas']) if (this.map.getLayer(id)) this.map.removeLayer(id);
    for (const id of ['sim-traffic', 'sim-queue', 'sim-entries', 'sim-areas']) if (this.map.getSource(id)) this.map.removeSource(id);
    this.onChange();
  }

  /** Neu beginnen: gleiche Einstellungen, Uhr auf Startzeit */
  restart() {
    const run = this.running;
    this.stop();
    this.start();
    if (!run) this.pause();
  }

  /** pauschale Menge je Zufahrtsfahrstreifen (undefined = nach Straßenart) */
  setFlow(v: number | undefined) {
    this.update({ flow: v });
  }
  get flow() {
    return this.settings().flow;
  }

  /** Simuliert ohne Anzeige (Vorspulen); erfüllt, wenn fertig */
  fastForward(seconds: number): Promise<void> {
    this.ensureLaunched();
    return new Promise((res) => {
      this.ffDone = res;
      this.progress = 0;
      this.inFlight = true;
      this.post({ t: 'ff', seconds });
      this.onChange();
    });
  }

  /** Tests: jeder Schritt im Worker kostet zusätzlich `ms` */
  debugStepCost(ms: number) {
    this.post({ t: 'debug', stepCost: ms });
  }

  /** zusätzliche Fahrzeuge verteilen (Lasttest) */
  populate(n: number) {
    this.post({ t: 'populate', n });
  }

  private loop = (now: number) => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);
    this.kick(now);
  };

  /** fällige Zeit anrechnen und, wenn kein Auftrag läuft, den nächsten an den Worker geben */
  private kick(now: number) {
    const wall = Math.min(0.25, Math.max(0, now - this.last) / 1000);
    this.last = Math.max(this.last, now);
    // Rückstand begrenzen: lieber langsamer als ruckartig nachholen
    this.owed = Math.min(this.owed + wall * this.speed, this.speed * 0.5 + 0.1);
    // erst wenn ein ganzer Schritt (0,1 s) fällig ist — sonst antwortet der Worker nur „idle“
    if (this.inFlight || !this.worker || this.owed < 0.1 - 1e-9) return;
    const dt = this.owed;
    this.owed = 0;
    this.inFlight = true;
    const buf = this.spare;
    this.spare = null;
    for (const l of this.layers) l.rate = this.speed;
    this.post({ t: 'advance', dt, budget: 50, buf: buf ?? undefined }, buf ? [buf] : []);
  }

  private receive(m: FromWorker) {
    if (m.t === 'frame') {
      this.inFlight = !!this.ffDone;
      // gedrosselt: nicht alles geschafft — Rest verfällt, erreichter Zeitraffer wird angezeigt
      this.simDone += m.done;
      const now = performance.now();
      if (now - this.effAt > 1000) {
        if (this.running) this.effective = this.simDone / ((now - this.effAt) / 1000);
        this.effAt = now;
        this.simDone = 0;
      }
      const prev = this.current;
      this.current = new Float32Array(m.buf);
      for (const l of this.layers) l.setFrame({ buf: this.current, counts: m.counts, ref: m.ref });
      if (prev && prev.buffer.byteLength) this.spare = prev.buffer as ArrayBuffer;
      this.frames++;
      // gleich weiterrechnen lassen, nicht erst im nächsten Bild
      if (this.running && !this.ffDone) this.kick(performance.now());
    } else if (m.t === 'idle') {
      this.inFlight = !!this.ffDone;
    } else if (m.t === 'stats') {
      this.stats = m.stats;
      // Verlauf kommt als Zuwachs
      this.series = m.seriesReset ? m.series : [...this.series, ...m.series].slice(-24 * 60);
      this.level = m.level;
      this.queue = m.queue;
      this.lastCount = m.count;
      this.entries = m.entries.map((e) => this.named(e));
      this.updateOverlay();
      this.onStats(m.stats);
    } else if (m.t === 'ff') {
      this.progress = m.done / m.of;
      if (m.done >= m.of) {
        this.progress = null;
        this.inFlight = false;
        const done = this.ffDone;
        this.ffDone = null;
        done?.();
        this.onChange();
      } else this.onStats(this.stats!);
    } else if (m.t === 'error') {
      this.error = m.message;
      console.error('Simulation:', m.message);
      this.inFlight = false;
      this.pause();
    }
  }

  /** Name einer Zufahrt: Straße und Himmelsrichtung vom Netz aus */
  private named(e: EntryInfo): Entry {
    // Richtung und Lage je Zufahrt einmal je Netz, Straßenname immer aktuell
    const k = `${e.id}|${e.key}`;
    let hit = this.nameOf.get(k);
    if (!hit) {
      if (!this.center) {
        let cx = 0, cy = 0, n = 0;
        for (const x of this.net?.nodes.values() ?? []) if (x.kind !== 'end') (cx += x.pos[0]), (cy += x.pos[1]), n++;
        this.center = [cx / Math.max(n, 1), cy / Math.max(n, 1)];
      }
      const a = Math.atan2(e.pos[1] - this.center[1], e.pos[0] - this.center[0]);
      hit = { dir: COMPASS[((Math.round(a / (Math.PI / 4)) % 8) + 8) % 8], lngLat: this.markerAt.get(e.key) ?? this.net!.toLngLat(e.pos) };
      this.nameOf.set(k, hit);
    }
    return { ...e, name: `${this.store.road(e.roadId)?.name || 'Straße'} · ${hit.dir}`, lngLat: hit.lngLat };
  }

  // ---- Ebenen ------------------------------------------------------------------

  private ensureLayers() {
    const map = this.map;
    const before = map.getLayer('draft-surfaces') ? 'draft-surfaces' : undefined;
    const src = (id: string) => !map.getSource(id) && map.addSource(id, { type: 'geojson', data: EMPTY });
    src('sim-traffic');
    src('sim-queue');
    src('sim-entries');
    src('sim-areas');
    if (!map.getLayer('sim-areas'))
      map.addLayer({ id: 'sim-areas', type: 'fill', source: 'sim-areas', paint: { 'fill-color': '#a78bfa', 'fill-opacity': 0.12, 'fill-outline-color': '#a78bfa' } }, before);
    // Verkehrslage je Ebene: Tunnel (gedämpft) unter dem Gelände, Gelände unter den Brücken, Brücken darüber
    const bridges = map.getLayer(BRIDGE_FIRST) ? BRIDGE_FIRST : before;
    const ground = map.getLayer(GROUND_FIRST) ? GROUND_FIRST : bridges;
    for (const [id, filter, at] of [
      ['sim-traffic-down', ['<', ['get', 'lv'], 0], ground],
      ['sim-traffic', ['==', ['get', 'lv'], 0], bridges],
      ['sim-traffic-up', ['>', ['get', 'lv'], 0], before],
    ] as const)
      if (!map.getLayer(id))
        map.addLayer(
          {
            id,
            type: 'line',
            source: 'sim-traffic',
            filter: filter as any,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              // Lage je Kante als Feature-Zustand: kein Neuaufbau der Quelle je Kennzahl
              'line-color': ['interpolate', ['linear'], ['coalesce', ['feature-state', 'level'], 1], 0, '#c81d25', 0.3, '#f26b21', 0.55, '#f7b32b', 0.8, '#3ecf5a'],
              'line-opacity': ['case', ['<', ['get', 'lv'], 0], 0.3, ['>', ['coalesce', ['feature-state', 'count'], 0], 0], 0.75, 0.25],
              'line-width': ['interpolate', ['exponential', 2], ['zoom'], 13, 1.5, 17, 3, 20, 14],
            },
          },
          at,
        );
    for (const [id, filter, at] of [
      ['sim-queue', ['<=', ['get', 'lv'], 0], bridges],
      ['sim-queue-up', ['>', ['get', 'lv'], 0], before],
    ] as const)
      if (!map.getLayer(id))
        map.addLayer(
          {
            id,
            type: 'line',
            source: 'sim-queue',
            filter: filter as any,
            layout: { 'line-cap': 'round' },
            paint: { 'line-color': '#ff2d55', 'line-opacity': 0.55, 'line-width': ['interpolate', ['exponential', 2], ['zoom'], 13, 3, 17, 6, 20, 26] },
          },
          at,
        );
    if (!map.getLayer('sim-vehicles')) map.addLayer(this.layer, map.getLayer(BRIDGE_FIRST) ? BRIDGE_FIRST : before);
    if (!map.getLayer('sim-vehicles-up')) map.addLayer(this.layerUp, before);
    if (!map.getLayer('sim-vehicles-down')) {
      map.addLayer(this.layerDown, map.getLayer(GROUND_FIRST) ? GROUND_FIRST : before);
      map.setLayoutProperty('sim-vehicles-down', 'visibility', tunnelsVisible(map) ? 'visible' : 'none');
    }
    if (!map.getLayer('sim-entries'))
      map.addLayer(
        {
          id: 'sim-entries',
          type: 'circle',
          source: 'sim-entries',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 4, 18, 9],
            'circle-color': ['case', ['get', 'counted'], '#a78bfa', ['get', 'custom'], '#38bdf8', '#e6e7ea'],
            'circle-stroke-color': ['case', ['>', ['get', 'backlog'], 5], '#ff2d55', '#16171a'],
            'circle-stroke-width': ['case', ['>', ['get', 'backlog'], 5], 3, 2],
          },
        },
        before,
      );
    for (const id of OVERLAY_LAYERS) map.setLayoutProperty(id, 'visibility', this.overlay ? 'visible' : 'none');
  }

  setOverlay(on: boolean) {
    this.overlay = on;
    for (const id of OVERLAY_LAYERS) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    this.onChange();
  }

  /** Linien je Kante (mittlere Kfz-Spur) und Lage der Zufahrtspunkte (etwas vor dem Straßenende) */
  private buildOverlay(net: Network) {
    this.ensureLayers();
    const nodeById = new Map([...net.nodes.values()].map((n) => [n.id, n]));
    // nicht in die Kreuzungsfläche hinein zeichnen
    const cut = (id: string) => {
      const n = nodeById.get(id);
      return n?.kind === 'junction' ? { c: n.pos, r: n.ring ? n.ring + 7 : 9 } : null;
    };
    // Spur nur so weit zeichnen, wie Fahrzeuge darauf fahren: bis zum letzten Abzweig, ab dem ersten Zulauf
    const span = new Map<string, [number, number]>();
    const edgeOf = new Map(net.edges.map((x) => [x.id, x]));
    for (const c of net.conns) {
      if (!c.explicit || !c.pts || c.pts.length < 2) continue;
      for (const [edge, lane, p, end] of [[c.from, c.fromLane, c.pts[0], true], [c.to, c.toLane, c.pts[c.pts.length - 1], false]] as const) {
        const sh = edgeOf.get(edge)?.lanes.find((l) => l.index === lane)?.shape;
        if (!sh) continue;
        const k = `${edge}|${lane}`, f = along(sh, p) / Math.max(lenOf(sh), 0.01);
        const cur = span.get(k) ?? [0, 1];
        span.set(k, end ? [cur[0], cur[1] === 1 ? f : Math.max(cur[1], f)] : [cur[0] === 0 ? f : Math.min(cur[0], f), cur[1]]);
      }
    }
    this.edgeLines = net.edges.map((e, i) => {
      const car = e.lanes.filter((l) => l.cls === 'car');
      const lane = car[Math.floor(car.length / 2)] ?? e.lanes.find((l) => l.cls !== 'ped') ?? e.lanes[0];
      const [f0, f1] = (lane && span.get(`${e.id}|${lane.index}`)) || [0, 1];
      const L = lenOf(lane?.shape ?? []);
      const shape = trim(f0 > 0 || f1 < 1 ? slice(lane!.shape, f0 * L, f1 * L) : lane?.shape ?? [], cut(e.from), cut(e.to));
      const coordinates = shape.map(net.toLngLat);
      const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of coordinates) (box[0] = Math.min(box[0], x)), (box[1] = Math.min(box[1], y)), (box[2] = Math.max(box[2], x)), (box[3] = Math.max(box[3], y));
      return { f: { type: 'Feature', id: i, properties: { i, lv: e.level ?? 0 }, geometry: { type: 'LineString', coordinates } }, shape, box };
    });
    this.shownLevel = new Int16Array(net.edges.length).fill(-1);
    this.markerAt.clear();
    for (const n of net.nodes.values()) {
      if (n.kind !== 'end') continue;
      const e = net.edges.find((x) => x.from === n.id) ?? net.edges.find((x) => x.to === n.id);
      const sh = e?.lanes[0]?.shape;
      if (!e || !sh || sh.length < 2) continue;
      const [a, b] = e.from === n.id ? [sh[0], sh[1]] : [sh[sh.length - 1], sh[sh.length - 2]];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      // vom Straßenende nach außen, auf die Straßenmitte
      const out: Vec = [n.pos[0] - ((b[0] - a[0]) / l) * 8, n.pos[1] - ((b[1] - a[1]) / l) * 8];
      this.markerAt.set(n.key, net.toLngLat(out));
    }
    if (this.map.getSource('sim-traffic')) this.map.removeFeatureState({ source: 'sim-traffic' });
    this.setSource('sim-traffic', { type: 'FeatureCollection', features: this.edgeLines.map((x) => x.f) });
    this.setSource('sim-queue', EMPTY);
    this.drawAreas();
  }

  private setSource(id: string, data: FeatureCollection) {
    (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
  }

  private updateOverlay() {
    const net = this.net;
    if (!net || !this.level || !this.queue) return;
    const queue = this.queue;
    if (this.overlay) {
      this.updateLevels();
      // Rückstau: das letzte Stück der Spur vor der Haltlinie
      const qs: Feature<LineString>[] = [];
      this.edgeLines.forEach(({ shape }, i) => {
        if (queue[i] < 6 || shape.length < 2) return;
        const part = tail(shape, queue[i] + 2);
        qs.push({ type: 'Feature', properties: { i, m: Math.round(queue[i]), lv: net.edges[i]?.level ?? 0 }, geometry: { type: 'LineString', coordinates: part.map(net.toLngLat) } });
      });
      this.setSource('sim-queue', { type: 'FeatureCollection', features: qs });
    }
    const custom = this.settings().entries ?? {};
    const pts: Feature<Point>[] = this.entries.map((e) => ({
      type: 'Feature',
      properties: { id: e.id, name: e.name, backlog: e.backlog, counted: e.counted, custom: custom[e.id]?.flow !== undefined },
      geometry: { type: 'Point', coordinates: e.lngLat },
    }));
    this.setSource('sim-entries', { type: 'FeatureCollection', features: pts });
  }

  private lastCount: Uint16Array | null = null;

  /**
   * Verkehrslage als Feature-Zustand, nur für Kanten in der Ansicht (mit Rand) und nur, wenn sich
   * die gezeigte Stufe ändert — die übrigen holt das Verschieben der Karte nach.
   */
  private updateLevels() {
    const level = this.level, counts = this.lastCount;
    if (!level || !this.map.getSource('sim-traffic')) return;
    const b = this.map.getBounds();
    const w = (b.getEast() - b.getWest()) * 0.25, hgt = (b.getNorth() - b.getSouth()) * 0.25;
    const x0 = b.getWest() - w, x1 = b.getEast() + w, y0 = b.getSouth() - hgt, y1 = b.getNorth() + hgt;
    const shown = this.shownLevel;
    this.edgeLines.forEach(({ box }, i) => {
      if (box[2] < x0 || box[0] > x1 || box[3] < y0 || box[1] > y1) return;
      const lv = Math.round(level[i] * 100);
      const count = counts?.[i] ?? (level[i] < 1 ? 1 : 0);
      const key = count > 0 ? lv + 1000 : lv;
      if (shown[i] === key) return;
      shown[i] = key;
      this.map.setFeatureState({ source: 'sim-traffic', id: i }, { level: lv / 100, count });
    });
  }
  /** längste Rückstaus mit Straßennamen */
  queues(n = 5): { name: string; m: number; i: number }[] {
    if (!this.queue || !this.net) return [];
    const out: { name: string; m: number; i: number }[] = [];
    this.queue.forEach((m, i) => m >= 10 && out.push({ i, m, name: this.store.road(this.net!.edges[i].roadId)?.name || 'Straße' }));
    return out.sort((a, b) => b.m - a.m).slice(0, n);
  }
}

/** Kennung des Netzes: ändert sich bei Geometrie, Verbindungen, Straßenart und Rolle der Enden */
function signatureOf(net: Network): string {
  let h = 0;
  const mix = (s: string) => {
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  };
  for (const e of net.edges) mix(`${e.id}|${e.lanes.length}|${e.lanes.map((l) => l.length.toFixed(1)).join(',')}|${e.speed}|${e.noCar ? 1 : 0}|${e.cls}${e.clsEst ? '~' : ''}|${e.dtv ?? ''}${e.svz ?? ''}`);
  for (const c of net.conns) mix(`${c.from}${c.fromLane}${c.to}${c.toLane}`);
  for (const n of net.nodes.values()) mix(`${n.id}${n.kind}${n.control}${n.junctionKind}${n.ring ?? ''}${n.end ? n.end.role + n.end.why : ''}`);
  return `${net.edges.length}:${net.conns.length}:${h}`;
}

/** Linie ohne die Teile innerhalb der Kreise am Anfang und Ende */
const lenOf = (q: Vec[]) => q.reduce((a, p, i) => (i ? a + Math.hypot(p[0] - q[i - 1][0], p[1] - q[i - 1][1]) : 0), 0);

/** Bogenlänge des nächsten Punkts auf der Linie */
function along(q: Vec[], p: Vec): number {
  let best = 0, bd = Infinity, acc = 0;
  for (let i = 1; i < q.length; i++) {
    const [a, b] = [q[i - 1], q[i]];
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
    if (l > 1e-9) {
      const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (l * l)));
      const d = Math.hypot(a[0] + dx * u - p[0], a[1] + dy * u - p[1]);
      if (d < bd) [bd, best] = [d, acc + u * l];
    }
    acc += l;
  }
  return best;
}

/** Linie zwischen den Bogenlängen s0 und s1 */
function slice(q: Vec[], s0: number, s1: number): Vec[] {
  const out: Vec[] = [];
  let acc = 0;
  for (let i = 1; i < q.length; i++) {
    const [a, b] = [q[i - 1], q[i]];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const at = (s: number): Vec => [a[0] + ((b[0] - a[0]) * (s - acc)) / (l || 1), a[1] + ((b[1] - a[1]) * (s - acc)) / (l || 1)];
    if (!out.length && acc + l >= s0) out.push(at(s0));
    if (out.length && acc + l < s1) out.push(b);
    if (acc + l >= s1) {
      out.push(at(s1));
      break;
    }
    acc += l;
  }
  return out.length >= 2 ? out : q;
}

function trim(shape: Vec[], a: { c: Vec; r: number } | null, b: { c: Vec; r: number } | null): Vec[] {
  const inside = (p: Vec, k: { c: Vec; r: number } | null) => !!k && Math.hypot(p[0] - k.c[0], p[1] - k.c[1]) < k.r;
  const cross = (p: Vec, q: Vec, k: { c: Vec; r: number }): Vec => {
    let lo = 0, hi = 1;
    const at = (u: number): Vec => [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u];
    const pin = inside(p, k);
    for (let i = 0; i < 20; i++) {
      const m = (lo + hi) / 2;
      if (inside(at(m), k) === pin) lo = m;
      else hi = m;
    }
    return at(hi);
  };
  let out = shape.slice();
  if (a && out.length > 1) {
    let i = 0;
    while (i < out.length - 1 && inside(out[i + 1], a)) i++;
    if (inside(out[i], a) && i < out.length - 1) out = [cross(out[i], out[i + 1], a), ...out.slice(i + 1)];
  }
  if (b && out.length > 1) {
    let j = out.length - 1;
    while (j > 0 && inside(out[j - 1], b)) j--;
    if (inside(out[j], b) && j > 0) out = [...out.slice(0, j), cross(out[j - 1], out[j], b)];
  }
  // zu kurz (Arm ganz in der Kreuzung): ungekürzt lassen
  return out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) > 3 ? out : shape;
}

/** letztes Stück einer Linie (Länge d) */
function tail(shape: Vec[], d: number): Vec[] {
  const out: Vec[] = [shape[shape.length - 1]];
  for (let i = shape.length - 1; i > 0 && d > 0; i--) {
    const a = shape[i], b = shape[i - 1];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l >= d) {
      out.push([a[0] + ((b[0] - a[0]) * d) / l, a[1] + ((b[1] - a[1]) * d) / l]);
      break;
    }
    out.push(b);
    d -= l;
  }
  return out.reverse();
}
