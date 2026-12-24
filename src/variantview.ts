/** Varianten im Browser: Messlauf, Vergleich, Kartenebenen. */
import type { Feature, FeatureCollection, LineString, Point } from 'geojson';
import type { GeoJSONSource, Map as MapLibre } from 'maplibre-gl';
import { LngLatBounds } from 'maplibre-gl';
import { FONT_BOLD } from './fontglyphs';
import { LABEL_LAYER } from './labels';
import type { LngLat } from './model';
import { buildNetwork } from './network';
import type { Built } from './render';
import type { SimView } from './simview';
import type { FromWorker, ToWorker } from './simworker';
import type { Store } from './store';
import { PERIODS, RUN_SEED, WARM_UP, aggregateRun, compareRuns, demandHash, netHash, type Comparison, type MeasureRun } from './variants';

const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };
const DIFF_LAYERS = ['cmp-casing', 'cmp-diff', 'cmp-only', 'cmp-label'];

export class VariantView {
  /** Basis (A) und Variante (B) des Vergleichs */
  a: string | null = null;
  b: string | null = null;
  /** Differenz in der Karte zeigen */
  show = true;
  period: string = PERIODS[0].id;
  /** getippter Name für den nächsten Lauf */
  draftName: string | null = null;
  /** laufender Messlauf */
  busy: { name: string; progress: number } | null = null;
  error: string | null = null;
  /** wird bei jeder Zustandsänderung gerufen (Seitenleiste) */
  onChange = () => {};
  /** Straßenzug anspringen (gesetzt von main) */
  onFocus: (id: string) => void = () => {};

  private worker: Worker | null = null;
  private hash: string | null = null;
  private cmp: { key: string; res: Comparison | null } | null = null;
  private filterTimer = 0;

  constructor(
    private map: MapLibre,
    private store: Store,
    private sim: SimView,
    private getBuilt: () => Built,
  ) {
    store.on((reason, source) => {
      this.hash = null;
      if (reason === 'load' && source !== 'undo' && source !== 'redo') {
        this.a = this.b = null;
        this.cmp = null;
        this.cancel();
      }
      this.scheduleFilters();
      if (reason === 'load') this.refreshMap();
    });
    this.ensureLayers();
    this.drawFilters();
    this.refreshMap();
  }

  get runs(): MeasureRun[] {
    return this.store.project.runs ?? [];
  }

  run(id: string | null): MeasureRun | undefined {
    return this.runs.find((r) => r.id === id);
  }

  /** Fingerabdruck des aktuellen Netzes */
  currentHash(): string {
    return (this.hash ??= netHash(this.store.project.net));
  }

  /** gewählte Läufe, sonst erster und letzter */
  pair(): [MeasureRun, MeasureRun] | null {
    const runs = this.runs;
    if (runs.length < 2) return null;
    const a = this.run(this.a) ?? runs[0];
    let b = this.run(this.b) ?? runs[runs.length - 1];
    if (b === a) b = runs.find((r) => r !== a)!;
    return [a, b];
  }

  comparison(): Comparison | null {
    const p = this.pair();
    if (!p) return null;
    const key = `${p[0].id}|${p[1].id}|${p[0].created}|${p[1].created}`;
    if (this.cmp?.key !== key) this.cmp = { key, res: compareRuns(p[0], p[1]) };
    return this.cmp.res;
  }

  select(a: string | null, b: string | null) {
    this.a = a;
    this.b = b;
    this.refreshMap();
    this.onChange();
  }

  setShow(v: boolean) {
    this.show = v;
    this.refreshMap();
    this.onChange();
  }

  /** nächster freier Name: „Ist“, dann „Variante 2“ … */
  suggestName(): string {
    const names = new Set(this.runs.map((r) => r.name));
    if (!names.has('Ist')) return 'Ist';
    for (let i = 2; ; i++) if (!names.has(`Variante ${i}`)) return `Variante ${i}`;
  }

  // ---- Messlauf -----------------------------------------------------------------

  /** Messlauf rechnen und speichern */
  measure(name = this.suggestName(), periodId = this.period): Promise<MeasureRun | null> {
    this.cancel();
    const period = PERIODS.find((p) => p.id === periodId) ?? PERIODS[0];
    const project = this.store.project;
    // feste Reihenfolge: gleiche Straßen, gleiches Ergebnis
    const roads = [...project.roads].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    const net = buildNetwork({ ...project, roads }, this.getBuilt().junctions);
    if (!net.edges.length) {
      this.error = 'Noch keine befahrbaren Straßen.';
      this.onChange();
      return Promise.resolve(null);
    }
    const st = this.sim.settings();
    const cfg = { ...this.sim.configFor(net), seed: RUN_SEED, startClock: period.from - WARM_UP };
    const meta = {
      id: this.newId(),
      name: name.trim() || this.suggestName(),
      // auf die Minute (wie angezeigt)
      created: Math.floor(Date.now() / 60000) * 60000,
      from: period.from,
      to: period.to,
      warm: WARM_UP,
      profile: st.profile,
      seed: RUN_SEED,
      netHash: this.currentHash(),
      demandHash: demandHash(project.sim),
    };
    this.busy = { name: meta.name, progress: 0 };
    this.error = null;
    this.onChange();
    const w = new Worker(new URL('./simworker.ts', import.meta.url), { type: 'module' });
    this.worker = w;
    return new Promise((res) => {
      const done = (r: MeasureRun | null) => {
        w.terminate();
        if (this.worker === w) this.worker = null;
        this.busy = null;
        this.onChange();
        res(r);
      };
      this.resolve = () => done(null);
      w.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        if (m.t === 'ff') {
          if (this.busy) this.busy.progress = m.done / m.of;
          const bar = document.getElementById('var-progress');
          if (bar) bar.style.width = `${Math.round((this.busy?.progress ?? 0) * 100)}%`;
        } else if (m.t === 'measured') {
          const run = aggregateRun(net, m.raw, roads, meta);
          this.store.project.runs = [...this.runs, run];
          this.store.scheduleSave();
          // neuer Lauf wird Variante, der vorige bleibt Basis
          if (this.runs.length >= 2) {
            this.a = this.run(this.a)?.id ?? this.runs[this.runs.length - 2].id;
            this.b = run.id;
          }
          this.cmp = null;
          this.refreshMap();
          done(run);
        } else if (m.t === 'error') {
          this.error = m.message.split('\n')[0];
          done(null);
        }
      };
      w.onerror = (e) => {
        this.error = e.message;
        done(null);
      };
      const msg: ToWorker = { t: 'measure', net: { nodes: net.nodes, edges: net.edges, conns: net.conns }, origin: net.toLngLat([0, 0]), cfg, warm: WARM_UP, secs: period.to - period.from };
      w.postMessage(msg);
    });
  }
  private resolve: (() => void) | null = null;

  private newId(): string {
    for (;;) {
      const id = `run${Math.floor(Math.random() * 36 ** 6).toString(36)}`;
      if (!this.run(id)) return id;
    }
  }

  cancel() {
    if (!this.worker) return;
    this.worker.terminate();
    this.worker = null;
    const r = this.resolve;
    this.resolve = null;
    r?.();
  }

  rename(id: string, name: string) {
    const runs = this.runs.map((r) => (r.id === id ? { ...r, name: name.trim() || r.name } : r));
    this.store.project.runs = runs;
    this.store.scheduleSave();
    this.cmp = null;
    this.refreshMap();
    this.onChange();
  }

  remove(id: string) {
    const runs = this.runs.filter((r) => r.id !== id);
    if (runs.length) this.store.project.runs = runs;
    else delete this.store.project.runs;
    if (this.a === id) this.a = null;
    if (this.b === id) this.b = null;
    this.store.scheduleSave();
    this.cmp = null;
    this.refreshMap();
    this.onChange();
  }

  /** Straßenzug in der Karte zeigen */
  focus(id: string) {
    const geom = this.comparison()?.roads.find((r) => r.id === id)?.geom ?? this.store.road(id)?.points;
    if (geom?.length) {
      const b = new LngLatBounds();
      for (const p of geom) b.extend(p as [number, number]);
      this.map.fitBounds(b, { padding: 120, maxZoom: 18, duration: 0 });
    }
    this.onFocus(id);
  }

  // ---- Karte ----------------------------------------------------------------------

  private ensureLayers() {
    const map = this.map;
    const before = map.getLayer(LABEL_LAYER) ? LABEL_LAYER : map.getLayer('draft-surfaces') ? 'draft-surfaces' : undefined;
    for (const id of ['cmp-diff', 'filter-signs']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: EMPTY });
    // Breite je Zoom und Änderung
    const w = (base: number, k = 0): any =>
      ['interpolate', ['exponential', 1.6], ['zoom'], ...[[13, 0.35], [16, 1], [19, 2.2]].flatMap(([z, f]) => [z, k ? ['+', base * f, ['*', ['get', 'w'], k * f]] : base * f])];
    if (!map.getLayer('cmp-casing'))
      map.addLayer(
        {
          id: 'cmp-casing',
          type: 'line',
          source: 'cmp-diff',
          filter: ['==', ['get', 'status'], 'both'],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': '#0f1115', 'line-opacity': 0.55, 'line-width': w(4, 9) },
        },
        before,
      );
    if (!map.getLayer('cmp-diff'))
      map.addLayer(
        {
          id: 'cmp-diff',
          type: 'line',
          source: 'cmp-diff',
          filter: ['==', ['get', 'status'], 'both'],
          layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'w'] },
          paint: { 'line-color': ['get', 'color'], 'line-opacity': 0.95, 'line-width': w(1.6, 9) },
        },
        before,
      );
    if (!map.getLayer('cmp-only'))
      map.addLayer(
        {
          id: 'cmp-only',
          type: 'line',
          source: 'cmp-diff',
          filter: ['!=', ['get', 'status'], 'both'],
          layout: { 'line-cap': 'butt', 'line-join': 'round' },
          paint: { 'line-color': '#a3a9b3', 'line-opacity': 0.9, 'line-width': w(2), 'line-dasharray': [1.5, 1.2] },
        },
        before,
      );
    if (!map.hasImage('filter-sign')) map.addImage('filter-sign', filterIcon(), { pixelRatio: 2 });
    if (!map.getLayer('filter-signs'))
      map.addLayer(
        {
          id: 'filter-signs',
          type: 'symbol',
          source: 'filter-signs',
          layout: { 'icon-image': 'filter-sign', 'icon-anchor': 'bottom', 'icon-offset': [0, -4], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-size': ['interpolate', ['linear'], ['zoom'], 13, 0.55, 17, 0.9, 20, 1.1] },
          paint: { 'icon-opacity': ['interpolate', ['linear'], ['zoom'], 18.5, 1, 19.5, 0] },
        },
        before,
      );
    // Beschriftung über den Schildern
    if (!map.getLayer('cmp-label'))
      map.addLayer(
        {
          id: 'cmp-label',
          type: 'symbol',
          source: 'cmp-diff',
          filter: ['has', 'label'],
          layout: {
            'symbol-placement': 'line-center',
            'text-field': ['get', 'label'],
            'text-font': FONT_BOLD,
            'text-size': ['interpolate', ['linear'], ['zoom'], 14, 11, 18, 14],
            'text-allow-overlap': false,
            'text-padding': 4,
          },
          paint: { 'text-color': '#ffffff', 'text-halo-color': ['get', 'color'], 'text-halo-width': 2.2 },
        },
        // über den Straßennamen: wird zuerst platziert
        map.getLayer('draft-surfaces') ? 'draft-surfaces' : undefined,
      );
  }

  private scheduleFilters() {
    clearTimeout(this.filterTimer);
    this.filterTimer = window.setTimeout(() => this.drawFilters(), 60);
  }

  /** Schilder an den Pollern */
  drawFilters() {
    const feats: Feature<Point>[] = [];
    for (const r of this.store.project.roads) for (const f of r.filters ?? []) feats.push({ type: 'Feature', properties: { id: r.id }, geometry: { type: 'Point', coordinates: f.p } });
    (this.map.getSource('filter-signs') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: feats });
  }

  /** Differenz-Ebene nachführen */
  refreshMap() {
    const c = this.show ? this.comparison() : null;
    for (const id of DIFF_LAYERS) if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', c ? 'visible' : 'none');
    const src = this.map.getSource('cmp-diff') as GeoJSONSource | undefined;
    if (!src) return;
    if (!c) return void src.setData(EMPTY);
    const labelled = new Set([...c.up, ...c.down].map((r) => r.id));
    const feats: Feature<LineString>[] = c.roads
      .filter((r) => r.geom.length >= 2)
      .map((r) => {
        const t = Math.max(-1, Math.min(1, r.d / c.scale));
        return {
          type: 'Feature',
          properties: {
            id: r.id,
            status: r.status,
            d: r.d,
            w: Math.round(Math.abs(t) * 100) / 100,
            color: diffColor(t),
            ...(labelled.has(r.id) ? { label: `${r.d > 0 ? '+' : '−'}${Math.round(Math.abs(r.d)).toLocaleString('de-DE')}` } : {}),
          },
          geometry: { type: 'LineString', coordinates: r.geom as LngLat[] },
        };
      });
    src.setData({ type: 'FeatureCollection', features: feats });
  }
}

/** Farbe für Änderung t (−1…1) */
export function diffColor(t: number): string {
  const stops: [number, [number, number, number]][] = [
    [-1, [21, 128, 61]],
    [-0.35, [74, 222, 128]],
    [0, [148, 155, 166]],
    [0.35, [251, 146, 60]],
    [1, [200, 30, 37]],
  ];
  let i = 1;
  while (i < stops.length - 1 && t > stops[i][0]) i++;
  const [t0, c0] = stops[i - 1], [t1, c1] = stops[i];
  const u = Math.max(0, Math.min(1, (t - t0) / (t1 - t0)));
  const c = c0.map((x, k) => Math.round(x + (c1[k] - x) * u));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

/** Zeichen 250 mit „Rad frei“ */
function filterIcon(): ImageData {
  const W = 52, H = 74;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d')!;
  g.shadowColor = 'rgba(0,0,0,0.45)';
  g.shadowBlur = 4;
  // Rundschild: weiß mit rotem Rand
  g.beginPath();
  g.arc(26, 25, 22, 0, Math.PI * 2);
  g.fillStyle = '#ffffff';
  g.fill();
  g.shadowBlur = 0;
  g.lineWidth = 7;
  g.strokeStyle = '#d32f2f';
  g.beginPath();
  g.arc(26, 25, 18.5, 0, Math.PI * 2);
  g.stroke();
  // Zusatzzeichen mit Fahrrad
  g.fillStyle = '#ffffff';
  g.strokeStyle = '#1d1f22';
  g.lineWidth = 2;
  g.beginPath();
  g.rect(8, 50, 36, 21);
  g.fill();
  g.stroke();
  g.lineWidth = 2.2;
  g.beginPath();
  g.arc(18, 64, 5, 0, Math.PI * 2);
  g.moveTo(39, 64);
  g.arc(34, 64, 5, 0, Math.PI * 2);
  g.moveTo(18, 64);
  g.lineTo(24, 56);
  g.lineTo(31, 56);
  g.lineTo(34, 64);
  g.moveTo(24, 56);
  g.lineTo(27, 64);
  g.lineTo(31, 56);
  g.moveTo(22, 54);
  g.lineTo(26, 54);
  g.stroke();
  return g.getImageData(0, 0, W, H);
}
