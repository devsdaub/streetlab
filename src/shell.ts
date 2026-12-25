/**
 * Rahmen um Karte und Seitenleiste: Statusleiste, Befehlspalette, Einführung, Thema,
 * einklappbare Seitenleiste. Wird einmal nach dem Laden der Karte eingehängt.
 */
import type { Map as MapLibre } from 'maplibre-gl';
import { LngLatBounds } from 'maplibre-gl';
import type { Editor } from './editor';
import { exportSvg } from './export';
import { setTunnelsVisible, tunnelsVisible } from './map';
import { icon, logo, toolIcon } from './icons';
import { ACCENT, applyLook, applyMapAccent, getTheme, loadLook, setTheme } from './mapstyle';
import { PRESETS } from './model';
import { Palette } from './palette';
import { downloadProject, projectAction, saveStatusText, uploadProject } from './projects';
import type { Panel } from './panel';
import type { Built } from './render';
import { SPEEDS } from './simpanel';
import type { SimView } from './simview';
import { setCorridorFilter } from './core/net';
import { PERIODS } from './variants';
import type { VariantView } from './variantview';
import { Statusbar } from './statusbar';
import type { Store } from './store';
import { toast } from './toast';
import { TOOLS, type Toolbar } from './toolbar';
import { h } from './ui';

export interface ShellContext {
  map: MapLibre;
  store: Store;
  editor: Editor;
  toolbar: Toolbar;
  panel: Panel;
  sim: SimView;
  variants?: VariantView;
  getBuilt: () => Built;
}

const PANEL_KEY = 'streetlab.panel';
const INTRO_KEY = 'streetlab.intro';

const stored = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const remember = (key: string, v: string) => {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* egal */
  }
};

export function mountShell(ctx: ShellContext) {
  const { map, store, editor, toolbar, panel, sim, variants, getBuilt } = ctx;

  // ---- Statusleiste ----------------------------------------------------------
  const statusbar = new Statusbar(document.getElementById('statusbar')!, map);
  statusbar.setTheme(getTheme());
  const toggleTheme = () => {
    const next = getTheme() === 'dark' ? 'light' : 'dark';
    setTheme(next);
    statusbar.setTheme(next);
  };
  statusbar.onToggleTheme = toggleTheme;

  // ---- Seitenleiste ein/aus ---------------------------------------------------
  const tab = h(
    'button',
    { type: 'button', class: 'panel-tab', 'data-action': 'panel-tab', title: 'Seitenleiste ein/aus (P)', 'aria-label': 'Seitenleiste ein/aus', onclick: () => togglePanel() },
    icon('right', 14),
  );
  document.getElementById('stage')!.append(tab);
  const setPanel = (open: boolean) => {
    document.documentElement.classList.toggle('panel-hidden', !open);
    document.getElementById('panel')!.setAttribute('aria-hidden', String(!open));
    tab.setAttribute('aria-expanded', String(open));
    remember(PANEL_KEY, open ? '1' : '0');
  };
  const togglePanel = () => setPanel(document.documentElement.classList.contains('panel-hidden'));
  setPanel(stored(PANEL_KEY) !== '0');
  statusbar.onTogglePanel = togglePanel;
  // Karte passt sich jeder Größenänderung an (Seitenleiste, Fenster)
  new ResizeObserver(() => map.resize()).observe(document.getElementById('map')!);

  // ---- Karten-Optik ------------------------------------------------------------
  applyMapAccent(map);
  applyLook(map, loadLook());

  // ---- Befehlspalette ---------------------------------------------------------
  const palette = new Palette(map);
  toolbar.onSearch = () => palette.open();
  statusbar.onPalette = () => palette.open();
  const fitAll = () => {
    const roads = store.project.roads;
    if (!roads.length) return toast('Noch keine Straßen im Projekt.');
    const b = new LngLatBounds();
    for (const r of roads) for (const p of r.points) b.extend(p);
    map.fitBounds(b, { padding: 80, maxZoom: 19, duration: 900 });
  };
  const openFold = (id: string) => {
    editor.select(null);
    setPanel(true);
    requestAnimationFrame(() => {
      const d = document.querySelector<HTMLDetailsElement>(`#panel details[data-fold=${id}]`);
      if (!d) return;
      d.open = true;
      d.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  };
  palette.add(
    ...TOOLS.map((t) => ({
      id: `tool-${t.mode}`,
      label: t.label,
      group: 'Werkzeuge',
      icon: t.mode,
      keys: t.key,
      keywords: t.hint,
      when: t.mode === 'split' ? () => !!editor.selectedId : undefined,
      run: () => editor.setMode(t.mode),
    })),
    { id: 'undo', label: 'Rückgängig', group: 'Bearbeiten', icon: 'undo', keys: 'Strg+Z', run: () => store.undo() },
    { id: 'redo', label: 'Wiederholen', group: 'Bearbeiten', icon: 'redo', keys: 'Strg+Y', run: () => store.redo() },
    { id: 'snapping', label: 'Fang an/aus', group: 'Bearbeiten', icon: 'magnet', keys: 'G', keywords: 'einrasten raster', run: () => toolbar.toggleSnapping() },
    {
      id: 'delete-road',
      label: 'Ausgewählte Straße löschen',
      group: 'Bearbeiten',
      icon: 'trash',
      keys: 'Entf',
      when: () => !!store.road(editor.selectedId),
      run: () => {
        const r = store.road(editor.selectedId);
        if (r) panel.deleteRoad(r);
      },
    },
    { id: 'deselect', label: 'Auswahl aufheben', group: 'Bearbeiten', icon: 'close', keys: 'Esc', when: () => !!(editor.selectedId || editor.selectedNode), run: () => editor.select(null) },
    { id: 'presets', label: 'Vorlagen-Bibliothek öffnen', group: 'Querschnitt', icon: 'layers', keywords: 'profil querschnitt', run: () => toolbar.openPicker() },
    ...PRESETS.map((p, i) => ({
      id: `preset-${i}`,
      label: `Vorlage: ${p.name}`,
      group: 'Querschnitt',
      icon: 'road',
      keywords: p.category,
      run: () => {
        toolbar.setPreset(i);
        toast(`Neue Straßen bekommen: ${p.name}`, { kind: 'success' });
      },
    })),
    { id: 'fit', label: 'Ganzes Netz zeigen', group: 'Ansicht', icon: 'focus', keywords: 'zoom alles', run: () => void fitAll() },
    { id: 'panel', label: 'Seitenleiste ein/aus', group: 'Ansicht', icon: 'sidebar', keys: 'P', run: togglePanel },
    { id: 'theme', label: 'Helles/dunkles Design', group: 'Ansicht', icon: 'sun', keywords: 'thema farbe hell dunkel', run: toggleTheme },
    { id: 'look', label: 'Luftbild abdunkeln …', group: 'Ansicht', icon: 'eye', keywords: 'hintergrund entsättigen grau', run: () => openFold('look') },
    {
      id: 'tunnels',
      label: 'Tunnel zeigen/ausblenden',
      group: 'Ansicht',
      icon: 'eye',
      keywords: 'tunnel unterführung ebene unterirdisch',
      run: () => {
        setTunnelsVisible(map, !tunnelsVisible(map));
        panel.render();
      },
    },
    ...([null, 'bridge', 'tunnel'] as const).map((k) => ({
      id: `draw-level-${k ?? 'ground'}`,
      label: k === 'bridge' ? 'Neue Straßen als Brücke' : k === 'tunnel' ? 'Neue Straßen als Tunnel' : 'Neue Straßen ebenerdig',
      group: 'Bauwerk',
      icon: 'road',
      keywords: 'brücke tunnel ebene layer zeichnen',
      run: () => toolbar.setDrawStructure(k),
    })),
    {
      id: 'sim-toggle',
      label: 'Simulation starten/anhalten',
      group: 'Simulation',
      icon: 'play',
      keys: 'Leertaste',
      run: () => (sim.running ? sim.pause() : sim.start()),
    },
    { id: 'sim-stop', label: 'Simulation beenden', group: 'Simulation', icon: 'stop', when: () => !!sim.sim, run: () => sim.stop() },
    ...SPEEDS.map((v) => ({
      id: `sim-speed-${v}`,
      label: `Zeitraffer ${v}×`,
      group: 'Simulation',
      icon: 'clock',
      run: () => {
        sim.speed = v;
        sim.onChange();
      },
    })),
    {
      id: 'filter-toggle',
      label: 'Durchfahrt für Kfz sperren/freigeben',
      group: 'Varianten',
      icon: 'close',
      keywords: 'poller modalfilter superblock sperre durchfahrt verkehrsberuhigung',
      when: () => !!store.road(editor.selectedId),
      run: () => {
        const id = editor.selectedId!;
        const c = store.project.net.corridors[id];
        const on = !c.filters?.length;
        store.edit((net) => setCorridorFilter(net, id, on));
        toast(on ? `${c.name || 'Straße'}: für Kfz gesperrt` : `${c.name || 'Straße'}: wieder frei`, { kind: 'success' });
      },
    },
    ...(variants
      ? [
          ...PERIODS.map((p) => ({
            id: `run-measure-${p.id}`,
            label: `Messlauf starten: ${p.label}`,
            group: 'Varianten',
            icon: 'play',
            keywords: 'messen vergleich variante ist zustand simulation',
            when: () => !variants.busy,
            run: () => {
              openFold('variants');
              void variants.measure(undefined, p.id);
            },
          })),
          { id: 'variants', label: 'Varianten vergleichen …', group: 'Varianten', icon: 'layers', keywords: 'messlauf vergleich differenz superblock', run: () => openFold('variants') },
          {
            id: 'cmp-map',
            label: 'Differenz-Karte ein/aus',
            group: 'Varianten',
            icon: 'eye',
            keywords: 'vergleich verlagerung mehr weniger verkehr',
            when: () => !!variants.comparison(),
            run: () => variants.setShow(!variants.show),
          },
        ]
      : []),
    {
      id: 'export-svg',
      label: 'Netz als SVG exportieren',
      group: 'Export',
      icon: 'layers',
      run: () => {
        const b = getBuilt();
        const name = store.project.name.replace(/[^\wäöüÄÖÜß -]/g, '').trim() || 'projekt';
        if (!exportSvg(b.surfaces, b.markings, b.decor, `${name}.svg`, { tunnels: tunnelsVisible(map) })) toast('Noch keine Straßen vorhanden.', { kind: 'warn' });
      },
    },
    { id: 'export', label: 'Export (PNG, SUMO) …', group: 'Export', icon: 'image', run: () => openFold('export') },
    { id: 'file', label: 'Projekte verwalten …', group: 'Projekt', icon: 'folder', keywords: 'datei json speichern öffnen umbenennen löschen', run: () => openFold('file') },
    { id: 'project-new', label: 'Neues Projekt', group: 'Projekt', icon: 'plus', when: () => store.canManage, run: () => projectAction('Anlegen', () => (editor.select(null), store.newProject())) },
    { id: 'project-download', label: 'Projekt herunterladen (.streetlab.json)', group: 'Projekt', icon: 'file', keywords: 'speichern datei export', run: () => downloadProject(store) },
    { id: 'project-upload', label: 'Projektdatei hochladen …', group: 'Projekt', icon: 'folder', keywords: 'öffnen datei import json', run: () => uploadProject(store, editor) },
    {
      id: 'project-link',
      label: 'Mit Projektdatei verknüpfen …',
      group: 'Projekt',
      icon: 'file',
      keywords: 'automatisch speichern datei',
      when: () => store.fileSupported && !store.file && store.canManage && !store.readonly,
      run: () => projectAction('Verknüpfen', () => store.linkFile()),
    },
    {
      id: 'intro',
      label: 'Einführung zeigen',
      group: 'Hilfe',
      icon: 'sparkle',
      run: () => {
        // nur in Auswählen, nicht über Werkzeugen
        if (editor.mode === 'select') showIntro(true);
      },
    },
    { id: 'keys', label: 'Tastenkürzel', group: 'Hilfe', icon: 'keyboard', run: () => openFold('keys') },
  );

  // andere Projekte direkt öffnen
  palette.provide(() =>
    store.projects()
      .filter((m) => m.id !== store.projectId)
      .map((m) => ({ id: `project-open-${m.id}`, label: `Projekt öffnen: ${m.name}`, group: 'Projekt', icon: 'folder', run: () => projectAction('Öffnen', () => (editor.select(null), store.openProject(m.id))) })),
  );

  // ---- Speicherzustand ----------------------------------------------------------
  const syncSave = () => {
    const st = store.saveState;
    const short = st === 'saved' ? (store.file && store.file.state === 'ok' ? `Gespeichert · ${store.file.name}` : 'Im Browser gespeichert') : undefined;
    statusbar.setSaveState(st, short, saveStatusText(store));
  };
  store.onSaveState(syncSave);
  store.on((reason) => reason === 'load' && syncSave());
  statusbar.onSave = () => openFold('file');
  syncSave();

  // ---- Einführung (Leerzustand) ----------------------------------------------
  const introHost = document.getElementById('intro')!;
  let forced = false;
  const step = (n: number, ic: string, title: string, text: string, key: string, run: () => void, action: string) =>
    h(
      'button',
      { type: 'button', class: 'intro-step', 'data-action': action, onclick: () => (hideIntro(), run()) },
      h('span', { class: 'intro-num' }, String(n)),
      h('span', { class: 'intro-ico' }, toolIcon(ic, 22)),
      h('span', { class: 'intro-body' }, h('b', {}, title), h('span', {}, text)),
      h('kbd', {}, key),
    );
  const hideIntro = () => {
    forced = false;
    introHost.replaceChildren();
    introHost.classList.remove('show');
  };
  const showIntro = (force = false) => {
    forced = force || forced;
    if (introHost.childElementCount) return;
    introHost.replaceChildren(
      h(
        'div',
        { class: 'intro', role: 'dialog', 'aria-label': 'Erste Schritte', 'data-dialog': 'intro' },
        h('button', { type: 'button', class: 'dock-close', title: 'Ausblenden', 'aria-label': 'Einführung ausblenden', onclick: () => (remember(INTRO_KEY, 'off'), hideIntro()) }, icon('close', 14)),
        h('div', { class: 'intro-head' }, logo(40), h('div', {}, h('h2', {}, 'Willkommen bei Streetlab'), h('p', {}, 'Echte Straßen übernehmen, umbauen und den Verkehr darauf fahren lassen.'))),
        h(
          'div',
          { class: 'intro-steps' },
          step(1, 'search', 'Ort suchen', 'Stadt, Straße oder Platz anspringen', 'Strg K', () => palette.open(), 'intro-search'),
          step(2, 'import', 'Bestand übernehmen', 'Bereich umfahren, Straßen aus OpenStreetMap nachbauen', 'B', () => editor.setMode('import'), 'intro-import'),
          step(3, 'draw', 'Zeichnen und umbauen', 'Neue Straßen, Kurven, Kreisverkehre, Querschnitte', 'D', () => editor.setMode('draw'), 'intro-draw'),
          step(4, 'play', 'Simulieren', 'Fahrzeuge fahren über dein Netz', 'Leertaste', () => sim.start(), 'intro-sim'),
        ),
        h('p', { class: 'intro-foot' }, 'Alle Befehle findest du jederzeit mit ', h('kbd', {}, 'Strg K'), '.'),
      ),
    );
    introHost.classList.add('show');
  };
  const updateIntro = () => {
    const empty = !store.project.roads.length && editor.mode === 'select' && !sim.running && stored(INTRO_KEY) !== 'off';
    if (empty || (forced && editor.mode === 'select')) showIntro();
    else hideIntro();
  };

  // ---- Zahlen, Uhr, Zustände ---------------------------------------------------
  let countPending = false;
  const updateCounts = () => {
    if (countPending) return;
    countPending = true;
    // nach dem Neuberechnen (ein Bild später) zählen
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        countPending = false;
        // Kreuzungsbereiche einmal zählen
        const b = getBuilt();
        const junctions = b.renderer?.junctionCount() ?? [...(b.junctions ?? new Map())].filter(([k, j]) => k === j.key && j.arms.length >= 3).length;
        statusbar.setCounts(store.project.roads.length, junctions);
      }),
    );
  };
  store.on(() => {
    updateCounts();
    updateIntro();
  });
  const prevRender = panel.onRender;
  panel.onRender = () => {
    prevRender();
    updateIntro();
  };
  const prevStats = sim.onStats;
  sim.onStats = (s) => {
    prevStats(s);
    statusbar.setClock(s.clock, sim.speed);
  };
  const prevSim = sim.onChange;
  sim.onChange = () => {
    prevSim();
    statusbar.setClock(sim.sim ? (sim.stats?.clock ?? null) : null, sim.speed);
  };
  updateCounts();
  updateIntro();

  // ---- Ziehen in der Karte: Bedienfelder lassen die Maus durch ----------
  const mapEl = document.getElementById('map')!;
  const endDrag = () => document.documentElement.classList.remove('map-dragging');
  mapEl.addEventListener('mousedown', () => document.documentElement.classList.add('map-dragging'));
  window.addEventListener('mouseup', endDrag);
  window.addEventListener('blur', endDrag);

  // ---- Tasten: P Seitenleiste, ? Palette ---------------------------------------
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (e.ctrlKey || e.metaKey || e.altKey || (t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)))) return;
    if (e.key === 'p' || e.key === 'P') togglePanel();
    else if (e.key === '?') {
      // Zeichen nicht ins Suchfeld tippen
      e.preventDefault();
      palette.open();
    }
  });

  // Seitenleiste: Leertaste/Enter auf Knöpfen nicht als Kartenkürzel deuten
  for (const id of ['panel', 'statusbar', 'intro', 'dock']) {
    document.getElementById(id)?.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      if ((e.key === ' ' || e.key === 'Enter') && (t.tagName === 'BUTTON' || t.tagName === 'SUMMARY')) e.stopPropagation();
    });
  }

  document.documentElement.style.setProperty('--map-accent', ACCENT);
  return { statusbar, palette, setSaveState: statusbar.setSaveState.bind(statusbar) };
}
