import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { Editor } from './editor';
import { EMPTY, createMap, levelSource, setBasemap, setData, setDetailZoom, setTunnelsVisible, tunnelPref, updateSource, watchBasemapErrors, type Basemap } from './map';
import { MapEditor } from './mapedit';
import { OsmImporter } from './osmimport';
import { SectionBrush } from './brush';
import { RoundaboutTool } from './roundabout';
import { MeasureTool } from './measure';
import { StreetLabels } from './labels';
import { Panel } from './panel';
import { SimView } from './simview';
import { VariantView } from './variantview';
import { entryEditor } from './simpanel';
import { mountShell } from './shell';
import { mountViewOptions } from './viewopts';
import { Toolbar } from './toolbar';
import { FEATURE_KINDS, RoadRenderer, type Box, type Built, type FeatureKind, type RenderView } from './render';
import type { Feature } from 'geojson';
import { STRIP_TYPES, type Road } from './model';
import { Store } from './store';
import { mountSaveBanner } from './projects';
import * as netOps from './core/net';

const store = await Store.load();
const map = createMap(document.getElementById('map')!, store.project.view, (store.project.basemap as Basemap) ?? 'sat');
const roads = new RoadRenderer();
const draft = new RoadRenderer();
let built: Built = roads.build([], {}, true);
/** ab so vielen Straßenzügen nur die Umgebung der Ansicht bauen */
const STREAM_MIN = 1500;
/** großes Netz: darunter nur die Übersicht */
const LOD_ZOOM = 16;
/** Rechenzeit je Bild für Offenes (ms), weniger während die Karte sich bewegt */
const BUDGET = 10;
const BUDGET_MOVING = 4;

// Kachelfehler kommen teils schon vor 'load' — daher sofort mitzählen, Anzeige folgt mit dem Panel
const basemapFailed = new Set<string>();
let basemapNotice = () => {};
watchBasemapErrors(map, (id) => {
  basemapFailed.add(id);
  basemapNotice();
});

// Tests und Konsole: Store, Karte und die Netz-Operationen
if (import.meta.env.DEV) (window as any).__streetlab = { map, store, net: netOps };
mountSaveBanner(store);

map.on('load', () => {
  setTunnelsVisible(map, tunnelPref(), false);
  const editor = new Editor(map, store);
  editor.getInfo = (key) => built.junctions?.get(key);
  editor.getTransition = (key) => built.transitions?.get(key);
  // Bearbeiten direkt in der Karte
  const mapEditor = new MapEditor(document.getElementById('dock')!, store, editor, () => built);
  editor.onPick = (props, at) => {
    if (props?.fahrweg) mapEditor.open({ kind: 'fahrweg', key: (props.node ?? editor.selectedNode) as string, move: props.fahrweg as string, at });
    else if (props?.transition) mapEditor.open({ kind: 'transition', key: props.transition as string, at });
    else if (props?.node) mapEditor.open({ kind: 'node', key: props.node as string, at });
    else if (props?.stripId) mapEditor.open({ kind: 'strip', roadId: props.roadId as string, stripId: props.stripId as string, at });
    else mapEditor.close();
  };
  // Bestand aus OpenStreetMap übernehmen
  const importer = new OsmImporter(map, store, editor);
  importer.dock = mapEditor;
  if (import.meta.env.DEV) (window as any).__streetlab.importer = importer;
  // Abschnitt entlang einer Straße ziehen
  const brush = new SectionBrush(map, store, editor);
  // Kreisverkehr auf eine Kreuzung aufziehen
  const roundabout = new RoundaboutTool(map, store, editor);
  // Strecken und Flächen messen
  const measure = new MeasureTool(map, store, editor);
  // Straßennamen in der Karte
  const labels = new StreetLabels(map, store);
  editor.onModeChange = (mode) => {
    if (mode !== 'select') mapEditor.close();
    if (mode !== 'import') importer.reset();
    if (mode !== 'section') brush.reset();
    if (mode !== 'roundabout') roundabout.reset();
    if (mode !== 'measure') measure.reset();
    else measure.enter();
  };
  if (import.meta.env.DEV) Object.assign((window as any).__streetlab, { measure, labels });
  if (import.meta.env.DEV) (window as any).__streetlab.editor = editor;
  const panel = new Panel(document.getElementById('panel')!, map, store, editor, () => built);
  const toolbar = new Toolbar(document.getElementById('toolbar')!, map, store, editor);
  panel.onRender = () => toolbar.render();
  brush.profile = () => toolbar.currentPreset();
  brush.target = () => toolbar.brushTarget;
  panel.basemapFailed = basemapFailed;
  basemapNotice = () => panel.render();
  panel.dock = toolbar.dock = mapEditor;
  // Verkehrssimulation
  const simView = new SimView(map, store, () => built);
  panel.sim = toolbar.sim = simView;
  simView.onChange = () => panel.render();
  simView.onStats = (s) => panel.showStats(s);
  simView.dock = mapEditor;
  simView.entryEditor = (e) => entryEditor(simView, e, store);
  if (import.meta.env.DEV) (window as any).__streetlab.sim = simView;
  // Varianten: Messläufe und Vergleich
  const variants = new VariantView(map, store, simView, () => built);
  panel.variants = variants;
  variants.onChange = () => panel.render();
  variants.onFocus = (id) => {
    if (store.road(id)) editor.select(id);
  };
  if (import.meta.env.DEV) (window as any).__streetlab.variants = variants;
  panel.render(); // zeigt Simulationsbereich und Start-Knopf
  // Statusleiste, Befehlspalette, Einführung
  const shell = mountShell({ map, store, editor, toolbar, panel, sim: simView, variants, getBuilt: () => built });
  if (import.meta.env.DEV) (window as any).__streetlab.shell = shell;
  // Tageszeit, 3D-Gebäude, Videoaufnahme
  const view = mountViewOptions({ map, store, panel, palette: shell.palette, sim: simView, labels });
  if (import.meta.env.DEV) Object.assign((window as any).__streetlab, view);

  // höchstens einmal pro Frame neu berechnen — beim Ziehen kommen viele Events
  let pending = false;
  /** Einträge, die gerade gezogen werden: sie stehen nur in der Ebene „active“ (null = keine Bearbeitung) */
  let active: Set<string> | null = null;
  const opts = () => ({ style: store.project.markingStyle ?? 'de', traffic: !!store.project.traffic, links: store.project.stripLinks, groups: store.project.groups });
  /** je Eintrag: Feature-IDs je Kartenquelle, wie sie gerade darin stehen */
  const shown = new Map<string, Map<string, (string | number)[]>>();
  /** Quelle eines Features: Gelände im Paket des Eintrags, Brücken und Tunnel in ihrer Ebene */
  const sourceOf = (kind: FeatureKind, chunk: number | 'active', f: Feature) => `${kind}-${levelSource(f.properties?.lv) ?? chunk}`;

  /**
   * Kartenquellen für diese Einträge per Differenz nachführen. Aktive (gezogene) Einträge stehen
   * nur mit ihren Brücken und Tunneln darin, das Gelände zeigt die Ebene „active“.
   */
  const sync = (keys: Iterable<string>) => {
    const diffs = new Map<string, { add: Feature[]; remove: (string | number)[] }>();
    const diff = (id: string) => {
      let d = diffs.get(id);
      if (!d) diffs.set(id, (d = { add: [], remove: [] }));
      return d;
    };
    for (const key of keys) {
      for (const [id, ids] of shown.get(key) ?? []) diff(id).remove.push(...ids);
      const it = roads.item(key);
      if (!it) {
        shown.delete(key);
        continue;
      }
      const isActive = !!active?.has(key);
      const ids = new Map<string, (string | number)[]>();
      for (const kind of FEATURE_KINDS)
        for (const f of it.feats[kind]) {
          if (isActive && !f.properties?.lv) continue;
          const id = sourceOf(kind, it.chunk, f);
          diff(id).add.push(f);
          (ids.get(id) ?? ids.set(id, []).get(id)!).push(f.id!);
        }
      shown.set(key, ids);
    }
    for (const [id, d] of diffs) updateSource(map, id, d.add, d.remove);
  };

  /** Ebene „active“: Gelände aller gerade gezogenen Einträge */
  const showActive = () => {
    const out: Record<FeatureKind, Feature[]> = { surfaces: [], markings: [], decor: [] };
    for (const key of active ?? []) {
      const it = roads.item(key);
      if (it) for (const kind of FEATURE_KINDS) for (const f of it.feats[kind]) if (!f.properties?.lv) out[kind].push(f);
    }
    for (const kind of FEATURE_KINDS) setData(map, `${kind}-active`, { type: 'FeatureCollection', features: out[kind] });
  };

  // ---- Ausschnitt: großes Netz nur um die Ansicht, weit draußen die Übersicht
  let streaming = false;
  let lastRect: Box | null = null;
  let lastZoom = -1;
  const expand = (b: Box, f: number): Box => {
    const w = (b[2] - b[0]) * f, h = (b[3] - b[1]) * f;
    return [b[0] - w, b[1] - h, b[2] + w, b[3] + h];
  };
  const inside = (a: Box, b: Box) => a[0] >= b[0] && a[1] >= b[1] && a[2] <= b[2] && a[3] <= b[3];
  /** Ausschnitt nachführen (Ansicht plus Rand); neu erst, wenn die Ansicht den Rand anschneidet */
  const updateView = () => {
    const big = store.project.roads.length >= STREAM_MIN;
    if (big !== streaming) {
      streaming = big;
      lastRect = null;
      setDetailZoom(map, big ? LOD_ZOOM : 0, map.getCenter().lat);
      updateOverview(true);
    }
    if (!streaming) return roads.setView(null);
    const z = map.getZoom();
    if (z < LOD_ZOOM) {
      lastRect = null;
      return roads.setView('none');
    }
    const b = map.getBounds();
    const vis: Box = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
    if (lastRect && Math.abs(z - lastZoom) < 0.5 && inside(vis, expand(lastRect, -0.1))) return;
    lastRect = expand(vis, 0.3);
    lastZoom = z;
    const c = map.getCenter();
    const view: RenderView = { rect: lastRect, keep: expand(vis, 1.5), center: [c.lng, c.lat] };
    roads.setView(view);
  };

  /** Übersicht: je Straße eine Linie in Gesamt- und Fahrbahnbreite */
  const overviewIds = new Map<string, number>();
  let overviewNext = 1;
  const overviewFeature = (r: Road): Feature => {
    let w = 0, d = 0;
    for (const st of r.profile) {
      w += st.width;
      if (STRIP_TYPES[st.type]?.carriageway) d += st.width;
    }
    let id = overviewIds.get(r.id);
    if (!id) overviewIds.set(r.id, (id = overviewNext++));
    return { type: 'Feature', id, properties: { w, d, roadId: r.id }, geometry: { type: 'LineString', coordinates: r.points } };
  };
  const updateOverview = (all: boolean) => {
    const remove: number[] = [];
    const add: Feature[] = [];
    const change = store.lastChange;
    if (!streaming || all || !change) {
      remove.push(...overviewIds.values());
      overviewIds.clear();
      if (streaming) for (const r of store.project.roads) if (r.points.length >= 2) add.push(overviewFeature(r));
    } else
      for (const id of change.corridors) {
        const old = overviewIds.get(id);
        if (old) remove.push(old);
        const r = store.road(id);
        if (r && r.points.length >= 2) add.push(overviewFeature(r));
        else overviewIds.delete(id);
      }
    updateSource(map, 'overview', add, remove);
  };

  /** Kreuzungsdaten der gewählten Kreuzung beim letzten Bild */
  let lastSelInfo: unknown;
  /** Netz seit dem letzten Bild geändert (Simulation, Hilfslinien nachführen) */
  let netDirty = false;
  /** seit dem letzten Bild geänderte Straßen und Knoten (null = alles neu vergleichen) */
  let hintRoads: Set<string> | null = null;
  let hintNodes = new Set<string>();
  let overlayDue = false;
  const renderRoads = (explicit = true) => {
    if (explicit) overlayDue = true;
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const t0 = performance.now();
      updateView();
      // nur Geändertes und seine direkten Nachbarn sofort, Offenes nach Abstand mit Budget (nicht beim Ziehen)
      const hint = hintRoads && { roads: hintRoads, nodes: hintNodes, road: (id: string) => store.road(id) };
      const budget = active ? 0 : map.isMoving() ? BUDGET_MOVING : BUDGET;
      built = roads.build(store.project.roads, store.project.junctions, true, opts(), budget, hint ?? undefined);
      hintRoads = new Set();
      hintNodes = new Set();
      const changed = built.changed ?? new Set<string>();
      const t1 = performance.now();
      const dirty = netDirty;
      netDirty = false;
      if (active) {
        // beim Ziehen geänderte Einträge wandern in die Ebene „active“ (Brücken, Tunnel bleiben in ihrer)
        for (const k of changed) active.add(k);
        sync(changed);
        showActive();
      } else {
        sync(changed);
        // Netz geändert: laufende Simulation übernimmt den neuen Stand
        if (simView.sim && dirty && changed.size) simView.rebuild();
      }
      if (import.meta.env.DEV) Object.assign((window as any).__streetlab, { lastBuildMs: performance.now() - t0, lastSyncMs: performance.now() - t1 });
      if (overlayDue) {
        overlayDue = false;
        editor.refreshOverlays();
        mapEditor.refresh();
      }
      // Kreuzungsdaten der Auswahl neu gerechnet (z. B. Fahrwege): Inspektor nachziehen
      const selInfo = editor.selectedNode ? built.junctions?.get(editor.selectedNode) : undefined;
      if (selInfo !== lastSelInfo) {
        lastSelInfo = selInfo;
        if (!active && selInfo) panel.render();
      }
      // Rest im nächsten Bild
      if (!active && roads.backlog) renderRoads(false);
    });
  };
  map.on('move', () => streaming && renderRoads(false));
  if (import.meta.env.DEV)
    (window as any).__streetlab.renderStats = (reset = false) => ({
      ...roads.renderStats(reset),
      streaming,
      lod: streaming && map.getZoom() < LOD_ZOOM,
      overview: overviewIds.size,
    });

  editor.onDragStart = (ids) => {
    // gezogene Straßen samt der Kreuzungen an ihren Enden
    const nodes = new Set<string>();
    for (const id of ids) {
      const c = store.project.net.corridors[id];
      if (c) nodes.add(c.a).add(c.b);
    }
    active = new Set(roads.itemsOf(ids, nodes));
    // Kreuzungsbereiche ordnen sich erst nach dem Loslassen neu
    roads.holdClusters(true);
    sync(active);
    showActive();
  };
  editor.onDragEnd = () => {
    const keys = active ?? new Set<string>();
    active = null;
    roads.holdClusters(false);
    sync(keys);
    for (const kind of FEATURE_KINDS) setData(map, `${kind}-active`, EMPTY);
    renderRoads();
  };

  editor.onDraft = () => {
    const road = editor.draftRoad();
    const fc = road ? draft.build([road], {}, false) : { surfaces: EMPTY, markings: EMPTY };
    setData(map, 'draft-surfaces', fc.surfaces);
    setData(map, 'draft-markings', fc.markings);
  };

  store.on((reason, source) => {
    netDirty = true;
    const ch = store.lastChange;
    if (!ch || !hintRoads) hintRoads = null;
    else {
      for (const id of ch.corridors) hintRoads.add(id);
      for (const id of ch.nodes) hintNodes.add(id);
    }
    if (streaming) updateOverview(reason === 'load');
    if (source === 'project') {
      // anderes Projekt: Ansicht und Hintergrund übernehmen
      if (store.project.view) map.jumpTo(store.project.view);
      setBasemap(map, (store.project.basemap as Basemap) ?? 'sat');
    }
    const lost = (editor.selectedId && !store.road(editor.selectedId)) || (editor.selectedNode && !store.project.net.nodes[editor.selectedNode]);
    if (lost) editor.select(null);
    renderRoads();
  });
  renderRoads();

  // Tests: Bild gerechnet, Speichern fertig, Karte ruht
  if (import.meta.env.DEV)
    (window as any).__streetlab.settled = async (timeout = 10000) => {
      const end = performance.now() + timeout;
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      for (;;) {
        await frame();
        await frame();
        await store.flush();
        if (!pending && !roads.backlog && store.saveState !== 'dirty' && store.saveState !== 'saving') break;
        if (performance.now() > end) return false;
      }
      // laufende Simulation zeichnet ständig
      if (simView.running) return true;
      return new Promise<boolean>((res) => {
        const t = setTimeout(() => res(false), Math.max(0, end - performance.now()));
        map.once('idle', () => (clearTimeout(t), res(true)));
        map.triggerRepaint();
      });
    };

  // Größenänderung (Seitenleiste, Fenster) ist keine Bewegung
  let resized = false;
  map.on('resize', () => (resized = true));
  map.on('moveend', () => {
    const c = map.getCenter();
    const v = store.project.view;
    if (resized) {
      resized = false;
      return;
    }
    if (v && Math.abs(v.center[0] - c.lng) < 1e-7 && Math.abs(v.center[1] - c.lat) < 1e-7 && Math.abs(v.zoom - map.getZoom()) < 1e-4) return;
    store.project.view = { center: [c.lng, c.lat], zoom: map.getZoom() };
    store.scheduleSave();
  });

  window.addEventListener('keydown', (e) => {
    // Esc beendet immer — auch wenn gerade ein Eingabefeld den Fokus hat
    if (e.key === 'Escape') {
      (document.activeElement as HTMLElement | null)?.blur();
      mapEditor.close();
      editor.cancel();
      return;
    }
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) {
      e.preventDefault();
      e.shiftKey ? store.redo() : store.undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !typing) {
      e.preventDefault();
      store.redo();
    } else if (typing) {
      return;
    } else if (e.key === 'Enter' && editor.mode === 'draw') {
      editor.finishDraft();
    } else if (e.key === 'Escape') {
      editor.cancel();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && editor.fwSelPoint) {
      editor.removeSelectedFahrwegPoint();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && editor.selectedId) {
      const road = store.road(editor.selectedId);
      if (road) panel.deleteRoad(road);
    } else if (e.key.toLowerCase() === 'd' && !e.ctrlKey && !e.metaKey) {
      editor.setMode(editor.mode === 'draw' ? 'select' : 'draw');
    } else if (e.key === ' ') {
      e.preventDefault();
      if (simView.running) simView.pause();
      else simView.start();
    } else if (e.key.toLowerCase() === 'v' && !e.ctrlKey && !e.metaKey) {
      editor.setMode('select');
    } else if (e.key === 'Enter' && editor.mode === 'curve') {
      editor.setMode('select');
    } else if (e.key.toLowerCase() === 'r' && !e.ctrlKey && !e.metaKey) {
      editor.setMode(editor.mode === 'roundabout' ? 'select' : 'roundabout');
    } else if (e.key.toLowerCase() === 'g' && !e.ctrlKey && !e.metaKey) {
      toolbar.toggleSnapping();
    } else if (e.key.toLowerCase() === 'k') {
      editor.setMode(editor.mode === 'curve' ? 'select' : 'curve');
    } else if (e.key.toLowerCase() === 'a' && !e.ctrlKey && !e.metaKey) {
      editor.setMode(editor.mode === 'section' ? 'select' : 'section');
    } else if (e.key.toLowerCase() === 'b' && !e.ctrlKey && !e.metaKey) {
      editor.setMode(editor.mode === 'import' ? 'select' : 'import');
    } else if (e.key.toLowerCase() === 'm' && !e.ctrlKey && !e.metaKey) {
      editor.setMode(editor.mode === 'measure' ? 'select' : 'measure');
    } else if (e.key.toLowerCase() === 's' && editor.selectedId && !e.ctrlKey && !e.metaKey) {
      editor.setMode(editor.mode === 'split' ? 'select' : 'split');
    }
  });
});
