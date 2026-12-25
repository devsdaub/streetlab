/**
 * „Bestand übernehmen“: Bereich mit dem Lasso frei umfahren, die Straßen darin aus OpenStreetMap
 * laden und als bearbeitbare Straßen ins Projekt übernehmen (in Kacheln, Umrechnung im Worker).
 */
import type { Map as MapLibre, MapMouseEvent } from 'maplibre-gl';
import type { Feature, LineString, Polygon } from 'geojson';
import type { Editor } from './editor';
import { EMPTY, setData } from './map';
import type { LngLat } from './model';
import { gridAt, insidePolygon, tileBox, TILE_MARGIN, type Grid, type OsmImport, type TileId } from './osm';
import { cacheTile, cachedTile } from './osmcache';
import { fetchOverpass } from './osmfetch';
import { mergeTile, newSession, tidyTiles, tilesFor, type ImportSession } from './osmtiles';
import type { Store } from './store';
import { button, h, toggle } from './ui';

/** ab dieser Kachelzahl ein Hinweis auf die Dauer */
const MANY_TILES = 16;
/** Karte höchstens so oft neu aufbauen (ms) */
const COMMIT_EVERY = 2500;
/** Abfrage-Kennung im Zwischenspeicher */
const QUERY_VERSION = `q2-${TILE_MARGIN}`;
/** Stadtgrenze Stuttgart (OSM-Relation 62375) */
const CITY_FILE = 'data/stuttgart-grenze.geojson';
const CITY_SOURCE = 'city-limit';

type TileState = 'wait' | 'load' | 'calc' | 'done' | 'error';

interface Job {
  abort: AbortController;
  worker: Worker;
  grid: Grid;
  tiles: TileId[];
  state: Map<string, TileState>;
  session: ImportSession;
  /** Straßenzüge vor dem Import (für die Bilanz) */
  before: number;
  /** schon etwas übernommen (Undo-Schritt da) */
  committed: boolean;
  /** Straßen aus der Umrechnung (auch schon vorhandene) */
  received: number;
  signals: number;
  roundabouts: number;
  /** Hinweis vom Server (Wartezeit, Spiegel) */
  note: string;
  /** Abfrage läuft gerade */
  fetching: boolean;
  /** fertige Ergebnisse, gesammelt übernommen */
  queue: OsmImport[];
  timer: number;
  lastCommit: number;
  /** Undo-Schritte dieses Imports zusammenfassen */
  key: string;
  /** Rohdaten bis zur gelungenen Umrechnung */
  pending: Map<string, [string, string]>;
  /** Hintergrund-Rechner ausgefallen */
  broken: boolean;
}

const tk = (t: TileId) => `${t[0]},${t[1]}`;

export class OsmImporter {
  dock: { show: (el: HTMLElement) => void; close: () => void } = { show: () => {}, close: () => {} };
  /** Lasso während des Ziehens (Bildschirmpunkte) */
  private trace: { x: number; y: number }[] | null = null;
  /** fertiges Lasso in Längen-/Breitengrad */
  private ring: LngLat[] | null = null;
  /** letzter Bereich (für „Erneut versuchen“) */
  private lastRing: LngLat[] | null = null;
  private job: Job | null = null;
  private progress: { bar: HTMLElement; text: HTMLElement; head: HTMLElement } | null = null;
  /** Stadtgrenze (geladen) und ob der Import darauf begrenzt wird */
  city: LngLat[] | null = null;
  private cityOnly = true;

  constructor(
    private map: MapLibre,
    private store: Store,
    private editor: Editor,
  ) {
    map.on('mousedown', (e) => this.down(e));
    // am ganzen Fenster verfolgen: über Werkzeugleiste oder Panel bekommt die Karte keine Ereignisse
    window.addEventListener('mousemove', (e) => this.move(e));
    window.addEventListener('mouseup', () => this.up());
    void this.loadCity();
  }

  /** Stadtgrenze laden und dezent zeigen */
  private async loadCity() {
    try {
      const gj = await (await fetch(`${import.meta.env.BASE_URL}${CITY_FILE}`)).json();
      const ring = gj?.features?.[0]?.geometry?.coordinates?.[0] as LngLat[] | undefined;
      if (!ring || ring.length < 4) return;
      this.city = ring;
      const show = () => {
        if (this.map.getSource(CITY_SOURCE)) return;
        this.map.addSource(CITY_SOURCE, { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: ring } } });
        const before = this.map.getLayer('draft-import-fill') ? 'draft-import-fill' : undefined;
        this.map.addLayer({ id: 'city-limit', type: 'line', source: CITY_SOURCE, paint: { 'line-color': '#c084fc', 'line-width': 1.5, 'line-opacity': 0.55, 'line-dasharray': [4, 3] } }, before);
      };
      if (this.map.isStyleLoaded()) show();
      else this.map.once('load', show);
      this.map.on('styledata', () => this.map.isStyleLoaded() && show());
    } catch {
      /* ohne Grenze */
    }
  }

  /** Grenze, auf die der Import begrenzt wird (Lasso-Mitte im Stadtgebiet) */
  private clipFor(ring: LngLat[]): LngLat[] | null {
    return this.cityOnly && this.city && insidePolygon(this.city, centerOf(ring)) ? this.city : null;
  }

  /** Fensterkoordinaten → Punkt in der Karte */
  private point(e: MouseEvent) {
    const r = this.map.getCanvas().getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** Werkzeug verlassen: Lasso weg, Import hält an */
  reset() {
    const job = this.job;
    // eigener Dialog offen: mit schließen
    if (this.ring || (job && !job.committed)) this.dock.close();
    if (job) {
      this.flush(job);
      this.stop();
      if (job.committed) this.summary(job, true);
    }
    this.trace = null;
    this.ring = null;
    this.map.dragPan.enable();
    setData(this.map, 'import-box', EMPTY);
    setData(this.map, 'import-tiles', EMPTY);
  }

  /** Läuft gerade ein Import? */
  get busy() {
    return !!this.job;
  }

  private down(e: MapMouseEvent) {
    if (this.editor.mode !== 'import' || e.originalEvent.button !== 0 || this.job) return;
    e.preventDefault();
    this.map.dragPan.disable();
    this.trace = [{ x: e.point.x, y: e.point.y }];
    this.ring = null;
    this.dock.close();
  }

  private move(e: MouseEvent) {
    if (!this.trace) return;
    const q = this.point(e);
    const last = this.trace[this.trace.length - 1];
    if (Math.hypot(q.x - last.x, q.y - last.y) < 4) return;
    this.trace.push(q);
    this.draw(this.trace.map((p) => this.map.unproject([p.x, p.y]).toArray() as LngLat), false);
  }

  private up() {
    if (!this.trace) return;
    const pts = simplify(this.trace, 2);
    this.trace = null;
    this.map.dragPan.enable();
    const ring = pts.map((p) => this.map.unproject([p.x, p.y]).toArray() as LngLat);
    if (ring.length < 3 || areaM2(ring) < 400) return this.reset();
    this.ring = ring;
    this.draw(ring, true);
    this.showDialog();
  }

  /** offener Linienzug beim Ziehen, geschlossene Fläche danach */
  private draw(ring: LngLat[], closed: boolean) {
    const f: Feature<Polygon | LineString> = closed
      ? { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]]] } }
      : { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: ring } };
    setData(this.map, 'import-box', { type: 'FeatureCollection', features: [f] });
  }

  private showDialog(extra: HTMLElement | null = null) {
    const ring = this.ring!;
    const km2 = areaM2(ring) / 1e6;
    const size = km2 >= 0.1 ? `${km2.toFixed(2).replace('.', ',')} km²` : `${Math.round(km2 * 1e6).toLocaleString('de-DE')} m²`;
    const clip = this.city && insidePolygon(this.city, centerOf(ring)) ? this.city : null;
    const n = tilesFor(ring, gridAt(centerOf(ring)[1]), this.clipFor(ring)).length;
    // grob: eine Kachel braucht mit Pause etwa 3–5 s
    const minutes = Math.max(1, Math.round((n * 4) / 60));
    this.progress = null;
    this.dock.show(
      h(
        'div',
        { class: 'me', 'data-dialog': 'osm-import' },
        h('div', { class: 'me-head' }, h('span', { class: 'kicker' }, 'Bestand übernehmen'), h('span', {}, size)),
        h(
          'div',
          { class: 'me-sub' },
          'Straßen aus OpenStreetMap mit Fahrstreifen, Abbiegepfeilen, Parken, Radwegen, Gehwegen und Straßenbäumen nachbauen. Ampeln, Kreisverkehre und Vorfahrt werden übernommen.',
        ),
        n >= MANY_TILES
          ? h('div', { class: 'me-sub', 'data-hint': 'large' }, `Großer Bereich: ${n} Kacheln, das Laden dauert etwa ${minutes} Minuten. Fertige Kacheln erscheinen sofort, Abbrechen ist jederzeit möglich.`)
          : null,
        clip
          ? toggle('Nur Stadtgebiet Stuttgart', this.cityOnly, (v) => {
              this.cityOnly = v;
              this.showDialog(extra);
            }, 'osm-city')
          : null,
        extra,
        h(
          'div',
          { class: 'row' },
          button('Übernehmen', () => this.run(), { kind: 'primary', action: 'osm-run' }),
          button('Abbrechen', () => this.editor.setMode('select'), { kind: 'ghost' }),
        ),
        h('div', { class: 'me-sub' }, 'Daten © OpenStreetMap-Mitwirkende, ODbL'),
      ),
    );
  }

  /** Dialog mit Fortschrittsbalken und Abbrechen */
  private showProgress() {
    const bar = h('div', { class: 'progress-fill' });
    const text = h('div', { class: 'me-sub', 'data-status': 'loading' });
    const head = h('span', {}, 'Bitte warten …');
    this.progress = { bar, text, head };
    const swatch = (color: string, label: string) =>
      h('span', { style: 'display:inline-flex;align-items:center;gap:4px;margin-right:10px' }, h('span', { style: `width:9px;height:9px;border-radius:2px;background:${color}` }), label);
    this.dock.show(
      h(
        'div',
        { class: 'me', 'data-dialog': 'osm-progress' },
        h('div', { class: 'me-head' }, h('span', { class: 'kicker' }, 'Bestand übernehmen'), head),
        h('div', { class: 'progress', role: 'progressbar' }, bar),
        text,
        h('div', { class: 'me-sub' }, swatch('#94a3b8', 'wartet'), swatch('#38bdf8', 'lädt'), swatch('#22c55e', 'fertig'), swatch('#ef4444', 'Fehler')),
        h('div', { class: 'row' }, button('Abbrechen', () => this.cancel(), { kind: 'ghost', action: 'osm-cancel' })),
      ),
    );
  }

  /** Balken, Text und Kachelraster nach dem Stand des Imports */
  private update() {
    const job = this.job;
    if (!job) return;
    const n = job.tiles.length;
    const count = (s: TileState) => [...job.state.values()].filter((x) => x === s).length;
    const done = count('done'), failed = count('error'), calc = count('calc');
    const loading = job.tiles.findIndex((t) => job.state.get(tk(t)) === 'load');
    if (this.progress) {
      const value = 0.03 + 0.94 * ((done + failed + calc * 0.6) / n);
      this.progress.bar.style.width = `${Math.round(value * 100)}%`;
      this.progress.bar.classList.toggle('waiting', job.fetching && done === 0);
      this.progress.head.textContent = `${done} von ${n} Kacheln`;
      const parts = [loading >= 0 ? `Kachel ${done + failed + calc + 1} von ${n} wird geladen …` : done + failed < n ? 'Straßen werden nachgebaut …' : 'Letzte Teile werden übernommen …'];
      if (failed) parts.push(`${failed} fehlgeschlagen`);
      if (job.note) parts.push(job.note);
      this.progress.text.textContent = parts.join(' · ');
    }
    setData(this.map, 'import-tiles', {
      type: 'FeatureCollection',
      features: job.tiles.map((t) => {
        const [w, s, e, nn] = tileBox(job.grid, t);
        return {
          type: 'Feature',
          properties: { tile: tk(t), state: job.state.get(tk(t)) },
          geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, nn], [w, nn], [w, s]]] },
        };
      }),
    });
  }

  private async run(resume?: ImportSession) {
    if (!this.ring || this.job) return;
    const ring = (this.lastRing = this.ring);
    const grid = gridAt(centerOf(ring)[1]);
    const clip = this.clipFor(ring);
    const tiles = tilesFor(ring, grid, clip);
    const worker = new Worker(new URL('./osmworker.ts', import.meta.url), { type: 'module' });
    const job: Job = (this.job = {
      abort: new AbortController(),
      worker,
      grid,
      tiles,
      state: new Map(tiles.map((t) => [tk(t), 'wait' as TileState])),
      session: resume ?? newSession(),
      before: Object.keys(this.store.project.net.corridors).length,
      committed: false,
      received: 0,
      signals: 0,
      roundabouts: 0,
      note: '',
      fetching: false,
      queue: [],
      timer: 0,
      lastCommit: 0,
      key: `import:${performance.now()}`,
      pending: new Map(),
      broken: false,
    });
    let finished: (() => void) | null = null;
    worker.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (this.job !== job) return;
      if (m.type === 'error') {
        console.error('Umrechnung fehlgeschlagen', m.message);
        // ohne Kachel: Rechner unbrauchbar
        if (!m.tile) return this.fail(job, finished);
        job.state.set(tk(m.tile), 'error');
        job.pending.delete(tk(m.tile));
      } else {
        this.enqueue(job, m.res as OsmImport, !!m.final);
        if (m.tile) {
          job.state.set(tk(m.tile), 'done');
          // erst gelungene Kacheln zwischenspeichern
          const raw = job.pending.get(tk(m.tile));
          job.pending.delete(tk(m.tile));
          if (raw) void cacheTile(raw[0], raw[1]);
        }
      }
      if (m.final) finished?.();
      this.update();
    };
    worker.onerror = (e) => {
      console.error('Hintergrund-Rechner', e.message);
      if (this.job === job) this.fail(job, finished);
    };
    worker.postMessage({ type: 'start', ring, grid, tiles, clip });
    this.showProgress();
    this.update();

    for (const t of tiles) {
      if (this.job !== job) return;
      job.state.set(tk(t), 'load');
      this.update();
      const key = `${QUERY_VERSION}|${grid.dLon.toFixed(9)}|${grid.dLat.toFixed(9)}|${tk(t)}`;
      let text = await cachedTile(key);
      if (!text) {
        job.fetching = true;
        this.update();
        try {
          text = await fetchOverpass(tileBox(grid, t, TILE_MARGIN), job.abort.signal, (s) => ((job.note = s.note), this.update()));
          job.pending.set(tk(t), [key, text]);
        } catch (err) {
          if (this.job !== job) return;
          console.error(`Kachel ${tk(t)}`, err);
          job.state.set(tk(t), 'error');
          continue;
        } finally {
          job.fetching = false;
          job.note = '';
        }
      }
      if (this.job !== job) return;
      job.state.set(tk(t), 'calc');
      this.update();
      worker.postMessage({ type: 'tile', tile: t, text });
    }
    // Schlussdurchgang über alle Daten
    await new Promise<void>((resolve) => {
      finished = resolve;
      worker.postMessage({ type: 'finish' });
    });
    if (this.job !== job) return;
    this.flush(job);
    this.tidy(job);
    this.stop();
    this.editor.setMode('select');
    this.summary(job, false);
  }

  /** Rechner ausgefallen: anhalten, Fertiges bleibt */
  private fail(job: Job, finished: (() => void) | null) {
    job.broken = true;
    for (const t of job.tiles) if (job.state.get(tk(t)) !== 'done') job.state.set(tk(t), 'error');
    this.flush(job);
    this.stop();
    this.editor.setMode('select');
    this.summary(job, false);
    finished?.();
  }

  /** Ergebnis vormerken: erstes sofort, dann gesammelt */
  private enqueue(job: Job, res: OsmImport, now: boolean) {
    if (res.roads.length) job.queue.push(res);
    const wait = job.lastCommit + COMMIT_EVERY - performance.now();
    if (now || wait <= 0) this.flush(job);
    else job.timer ||= window.setTimeout(() => this.job === job && this.flush(job), wait);
  }

  /** Vorgemerktes übernehmen */
  private flush(job: Job) {
    clearTimeout(job.timer);
    job.timer = 0;
    job.lastCommit = performance.now();
    const list = job.queue.splice(0);
    if (!list.length) return;
    const res: OsmImport = {
      roads: list.flatMap((r) => r.roads),
      junctions: Object.assign({}, ...list.map((r) => r.junctions)),
      arms: Object.assign({}, ...list.map((r) => r.arms ?? {})),
      seams: list.flatMap((r) => r.seams ?? []),
      stats: { roads: 0, trees: 0, signals: 0, roundabouts: 0 },
    };
    for (const r of list) for (const k of ['roads', 'trees', 'signals', 'roundabouts'] as const) res.stats[k] += r.stats[k];
    this.commit(job, res);
  }

  /** Ergebnis ins Netz (ein Undo-Schritt je Import) */
  private commit(job: Job, res: OsmImport) {
    if (!res.roads.length) return;
    job.received += res.roads.length;
    job.signals += res.stats.signals;
    job.roundabouts += res.stats.roundabouts;
    const did = this.store.edit((net) => mergeTile(net, res, job.session), { reason: 'structure', source: 'import', merge: job.key });
    if (did.ids.length || did.changed) job.committed = true;
  }

  /** Nacharbeit über alles Übernommene (gleicher Undo-Schritt) */
  private tidy(job: Job) {
    if (job.committed) this.store.edit((net) => tidyTiles(net, job.session), { reason: 'structure', source: 'import', merge: job.key });
  }

  /** Abbrechen: anhalten, Übernommenes bleibt */
  private cancel() {
    const job = this.job;
    if (!job) return this.editor.setMode('select');
    // schon Fertiges übernehmen, dann anhalten
    // ohne Nacharbeit: Übernommenes bleibt genau so (Fortsetzen arbeitet nach)
    this.flush(job);
    this.stop();
    this.editor.setMode('select');
    if (job.committed) this.summary(job, true);
    else this.dock.close();
  }

  private stop() {
    const job = this.job;
    if (!job) return;
    this.job = null;
    clearTimeout(job.timer);
    job.abort.abort();
    job.worker.terminate();
    this.progress = null;
    setData(this.map, 'import-tiles', EMPTY);
  }

  /** Bilanz nach dem Import oder dem Abbrechen */
  private summary(job: Job, cancelled: boolean) {
    const roads = Object.keys(this.store.project.net.corridors).length - job.before;
    const done = [...job.state.values()].filter((s) => s === 'done').length;
    const failed = [...job.state.values()].filter((s) => s === 'error').length;
    if (!job.received && !failed && !cancelled && !job.broken) {
      // nichts gefunden: zurück zum Dialog mit Hinweis
      this.editor.setMode('import');
      this.ring = this.lastRing;
      this.draw(this.ring!, true);
      return this.showDialog(h('div', { class: 'me-sub', 'data-status': 'empty' }, 'In diesem Bereich gibt es keine Straßen.'));
    }
    const retry = () => {
      this.editor.setMode('import');
      this.ring = this.lastRing;
      this.draw(this.ring!, true);
      // Fortsetzen: gleicher Import, Nacharbeit am Ende über alles
      void this.run(job.session);
    };
    this.dock.show(
      h(
        'div',
        { class: 'me', 'data-dialog': 'osm-done', 'data-status': cancelled ? 'cancelled' : job.broken ? 'failed' : failed ? 'partial' : 'done' },
        h('div', { class: 'me-head' }, h('span', { class: 'kicker' }, cancelled ? 'Import abgebrochen' : job.broken ? 'Import fehlgeschlagen' : 'Bestand übernommen'), h('span', {}, `${Math.max(0, roads)} Straßen`)),
        h(
          'div',
          { class: 'me-sub' },
          cancelled
            ? `${done} von ${job.tiles.length} Kacheln übernommen. Rückgängig mit Strg+Z.`
            : job.broken
              ? `${done} von ${job.tiles.length} Kacheln übernommen.${job.committed ? ' Rückgängig mit Strg+Z.' : ''}`
              : !job.committed
              ? 'Alle Straßen dieses Bereichs waren schon im Projekt.'
              : `${job.signals} Ampelkreuzungen · ${job.roundabouts} Kreisverkehre. Rückgängig mit Strg+Z.`,
        ),
        job.broken
          ? h('div', { class: 'me-sub', 'data-status': 'error' }, 'Umrechnung fehlgeschlagen: Der Hintergrund-Rechner ist ausgefallen.')
          : failed ? h('div', { class: 'me-sub', 'data-status': 'error' }, `${failed} ${failed === 1 ? 'Kachel konnte' : 'Kacheln konnten'} nicht geladen werden (Server überlastet oder nicht erreichbar).`) : null,
        failed || cancelled ? h('div', { class: 'row' }, button(cancelled ? 'Fortsetzen' : 'Erneut versuchen', retry, { kind: 'primary', action: 'osm-retry' })) : null,
        h('div', { class: 'me-sub' }, 'Daten © OpenStreetMap-Mitwirkende, ODbL'),
      ),
    );
  }
}

/** Mitte des umgrenzenden Rechtecks */
function centerOf(ring: LngLat[]): LngLat {
  const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}

/** Fläche eines Vielecks in m² (Gaußsche Trapezformel, lokal eben) */
function areaM2(ring: LngLat[]): number {
  const k = Math.cos((ring[0][1] * Math.PI) / 180) * 111320;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] - ring[i][0]) * k * (ring[j][1] + ring[i][1]) * 111320;
  return Math.abs(a / 2);
}

/** Linienzug vereinfachen (Douglas-Peucker, Toleranz in Pixeln) */
function simplify(pts: { x: number; y: number }[], tol: number): { x: number; y: number }[] {
  if (pts.length < 3) return pts;
  const keep = new Array(pts.length).fill(false);
  keep[0] = keep[pts.length - 1] = true;
  const dp = (i: number, j: number) => {
    const [a, b] = [pts[i], pts[j]];
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    let worst = -1, at = -1;
    for (let k = i + 1; k < j; k++) {
      // geschlossenes Lasso (Ende am Anfang): Abstand zum Punkt statt zur Geraden
      const d = l < 1 ? Math.hypot(pts[k].x - a.x, pts[k].y - a.y) : Math.abs((b.x - a.x) * (pts[k].y - a.y) - (b.y - a.y) * (pts[k].x - a.x)) / l;
      if (d > worst) (worst = d), (at = k);
    }
    if (worst > tol) {
      keep[at] = true;
      dp(i, at);
      dp(at, j);
    }
  };
  dp(0, pts.length - 1);
  return pts.filter((_, i) => keep[i]);
}
