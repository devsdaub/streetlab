import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { Editor } from './editor';
import { EMPTY, createMap, levelSource, setBasemap, setData, setTunnelsVisible, tunnelPref, updateSource, watchBasemapErrors, type Basemap } from './map';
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
import { FEATURE_KINDS, RoadRenderer, type Built, type FeatureKind } from './render';
import type { Feature } from 'geojson';
import { Store } from './store';
import { mountSaveBanner } from './projects';
import * as netOps from './core/net';

const store = await Store.load();
const map = createMap(document.getElementById('map')!, store.project.view, (store.project.basemap as Basemap) ?? 'sat');
const roads = new RoadRenderer();
const draft = new RoadRenderer();
let built: Built = roads.build([], {}, true);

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
    if (props?.transition) mapEditor.open({ kind: 'transition', key: props.transition as string, at });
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
  simView.entryEditor = (e) => entryEditor(simView, e);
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
  const opts = () => ({ style: store.project.markingStyle ?? 'de', traffic: !!store.project.traffic, links: store.project.stripLinks });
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

  const renderRoads = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const t0 = performance.now();
      // nur Geändertes und seine direkten Nachbarn werden neu berechnet
      built = roads.build(store.project.roads, store.project.junctions, true, opts());
      const changed = built.changed ?? new Set<string>();
      const t1 = performance.now();
      if (active) {
        // beim Ziehen geänderte Einträge wandern in die Ebene „active“ (Brücken, Tunnel bleiben in ihrer)
        for (const k of changed) active.add(k);
        sync(changed);
        showActive();
      } else {
        sync(changed);
        // Netz geändert: laufende Simulation übernimmt den neuen Stand
        if (simView.sim && changed.size) simView.rebuild();
      }
      if (import.meta.env.DEV) Object.assign((window as any).__streetlab, { lastBuildMs: performance.now() - t0, lastSyncMs: performance.now() - t1 });
      editor.refreshOverlays();
      mapEditor.refresh();
    });
  };

  editor.onDragStart = (ids) => {
    // gezogene Straßen samt der Kreuzungen an ihren Enden
    const nodes = new Set<string>();
    for (const id of ids) {
      const c = store.project.net.corridors[id];
      if (c) nodes.add(c.a).add(c.b);
    }
    active = new Set(roads.itemsOf(ids, nodes));
    sync(active);
    showActive();
  };
  editor.onDragEnd = () => {
    const keys = active ?? new Set<string>();
    active = null;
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
        if (!pending && store.saveState !== 'dirty' && store.saveState !== 'saving') break;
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
