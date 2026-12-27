import maplibregl, { type GeoJSONSource, type LayerSpecification, type LineLayerSpecification, type StyleSpecification } from 'maplibre-gl';
import type { Feature, FeatureCollection } from 'geojson';
import { RENDER_CHUNKS } from './render';
import { GLYPHS_URL, registerGlyphs } from './fontglyphs';
import { STRIP_TYPES, type Project } from './model';

export const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };

const wms = (url: string, layer: string) =>
  `${url}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${layer}&STYLES=&CRS=EPSG:3857` +
  '&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg';

/** Hintergründe — die Landes-Orthofotos (DOP) sind deutlich schärfer als das weltweite Luftbild. */
export const BASEMAPS = {
  sat: {
    label: 'Luftbild weltweit',
    tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
    maxzoom: 19,
    attribution: 'Luftbild © Esri, Maxar, Earthstar Geographics',
  },
  'dop-bw': {
    label: 'Orthofoto BW · 20 cm',
    tiles: [wms('https://owsproxy.lgl-bw.de/owsproxy/ows/WMS_LGL-BW_ATKIS_DOP_20_C', 'IMAGES_DOP_20_RGB')],
    maxzoom: 20,
    attribution: '© LGL Baden-Württemberg, dl-de/by-2-0',
  },
  'dop-nw': {
    label: 'Orthofoto NRW · 10 cm',
    tiles: [wms('https://www.wms.nrw.de/geobasis/wms_nw_dop', 'nw_dop_rgb')],
    maxzoom: 21,
    attribution: '© Geobasis NRW, dl-de/zero-2-0',
  },
  'dop-by': {
    label: 'Orthofoto Bayern · 40 cm',
    tiles: [wms('https://geoservices.bayern.de/od/wms/dop/v1/dop40', 'by_dop40c')],
    maxzoom: 19,
    attribution: '© Bayerische Vermessungsverwaltung, CC BY 4.0',
  },
  osm: {
    label: 'Stadtplan (OSM)',
    tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
    maxzoom: 19,
    attribution: '© OpenStreetMap-Mitwirkende',
  },
} as const;

export type Basemap = keyof typeof BASEMAPS | 'none';
const BASEMAP_IDS = Object.keys(BASEMAPS) as (keyof typeof BASEMAPS)[];

/**
 * Der Entwurf liegt auf mehrere Pakete verteilt (je Zug bzw. Kreuzung räumlich fest zugeordnet).
 * Nach einer Änderung werden nur die geänderten Einträge per Differenz übergeben — so bleibt auch
 * ein ganzer Stadtteil flüssig bearbeitbar.
 */
export const CHUNKS = RENDER_CHUNKS;
const CHUNK_IDS = [...Array.from({ length: CHUNKS }, (_, i) => String(i)), 'active'];
/**
 * Ebenen außerhalb des Geländes stehen in eigenen Quellen (wenige Bauwerke, nicht nach Lage
 * verteilt): t = Tunnel (unter allem, gedämpft), b1 = Brücken, b2 = Brücken ab Ebene 2.
 */
export const LEVEL_IDS = ['t', 'b1', 'b2'] as const;
export type LevelId = (typeof LEVEL_IDS)[number];
/** Quelle eines Features nach Ebene (`lv`): Gelände im Paket, sonst die Ebene */
export const levelSource = (lv: number | undefined): LevelId | null => (!lv ? null : lv < 0 ? 't' : lv === 1 ? 'b1' : 'b2');
/** alle Flächen-Ebenen (für Klicks und Hervorhebung), oberste zuletzt */
export const SURFACE_LAYERS = [...LEVEL_IDS.map((l) => `surfaces-${l}`), ...CHUNK_IDS.map((c) => `surfaces-${c}`)];
const SOURCE_IDS = [...CHUNK_IDS, ...LEVEL_IDS];
const DESIGN_LAYERS = [...SOURCE_IDS.filter((c) => c !== 't').flatMap((c) => [`surfaces-${c}`, `markings-${c}`, `decor-${c}`]), 'bshadow-b1', 'bshadow-b2'];
const TUNNEL_LAYERS = ['surfaces-t', 'markings-t', 'decor-t'];
const SHADOW_LAYERS = CHUNK_IDS.map((c) => `shadow-${c}`);
/** Kantenglättung der Geländeflächen als Linie darunter */
const AA_LAYERS = CHUNK_IDS.map((c) => `aa-${c}`);
const SHADOW_OPACITY = 1;
/** alle Ebenen des Entwurfs (Übersicht weit draußen: erst ab einem Zoom sichtbar) */
const DETAIL_LAYERS = [...TUNNEL_LAYERS, ...SHADOW_LAYERS, ...DESIGN_LAYERS, ...SOURCE_IDS.map((c) => `strip-select-${c}`)];
/** Ebenen der Übersicht (Mittellinien in Straßenbreite) */
export const OVERVIEW_LAYERS = ['overview-edge', 'overview-road'];

/** Linienbreite in Pixeln aus Metern (`prop`) für die Breite `lat` */
const metres = (prop: string, lat: number): any => {
  const k = 512 / (40075016.686 * Math.cos((lat * Math.PI) / 180));
  return ['interpolate', ['exponential', 2], ['zoom'], 10, ['max', 0.5, ['*', ['get', prop], k * 2 ** 10]], 18, ['max', 0.5, ['*', ['get', prop], k * 2 ** 18]]];
};

/**
 * Großes Netz: Einzelheiten erst ab `minzoom` (darunter die Übersicht), sonst immer.
 * `lat` = Breite für die Umrechnung der Straßenbreite.
 */
export function setDetailZoom(map: maplibregl.Map, minzoom: number, lat: number) {
  for (const id of DETAIL_LAYERS) if (map.getLayer(id)) map.setLayerZoomRange(id, minzoom, 24);
  for (const id of OVERVIEW_LAYERS) map.setLayerZoomRange(id, 0, Math.max(minzoom, 0.01));
  map.setPaintProperty('overview-edge', 'line-width', metres('w', lat));
  map.setPaintProperty('overview-road', 'line-width', metres('d', lat));
}

/** Tunnel liegen gedämpft unter dem Gelände */
export const TUNNEL_OPACITY = 0.45;
/** erste Ebene des Geländes bzw. der Brücken (Einfügepunkt für Fahrzeuge) */
export const GROUND_FIRST = 'shadow-0';
export const BRIDGE_FIRST = 'bshadow-b1';
/** Flächen-Ebenen der Brücken (Farbe aus `color`) */
export const BRIDGE_FILL_LAYERS = (['b1', 'b2'] as const).flatMap((c) => [`bshadow-${c}`, `surfaces-${c}`, `markings-${c}`, `decor-${c}`]);
let designOpacity = 1;

const shadowPaint: LineLayerSpecification['paint'] = {
  'line-color': 'rgba(0,0,0,0.55)',
  'line-width': ['interpolate', ['exponential', 2], ['zoom'], 14, 1, 18, 8, 22, 60],
  'line-blur': ['interpolate', ['exponential', 2], ['zoom'], 14, 1, 18, 8, 22, 60],
  'line-translate': [2, 3],
};

/** Ebenen eines Pakets: Schatten, Flächen, Markierungen, Dekor */
function designLayers(): LayerSpecification[] {
  const fill = (id: string, sorted: boolean): LayerSpecification => ({
    id,
    type: 'fill',
    source: id,
    ...(sorted ? { layout: { 'fill-sort-key': ['get', 'rank'] } } : {}),
    paint: { 'fill-color': ['get', 'color'] },
  });
  const select = (c: string) =>
    ({
      id: `strip-select-${c}`,
      type: 'line',
      source: `surfaces-${c}`,
      filter: ['==', ['get', 'stripId'], '__none__'],
      paint: { 'line-color': '#5b8def', 'line-width': 2.5 },
    }) as LayerSpecification;
  const tunnel = (l: LayerSpecification): LayerSpecification => ({ ...l, paint: { ...(l as any).paint, 'fill-opacity': TUNNEL_OPACITY } }) as LayerSpecification;
  return [
    // Tunnel: unter dem Gelände, gedämpft
    tunnel(fill('surfaces-t', true)),
    tunnel(fill('markings-t', false)),
    tunnel(fill('decor-t', true)),
    // weicher Schlagschatten unter dem Entwurf (nur die Außenkanten bleiben sichtbar)
    ...CHUNK_IDS.map((c) => ({ id: `shadow-${c}`, type: 'line', source: `surfaces-${c}`, paint: shadowPaint }) as LayerSpecification),
    // Kantenglättung unter allen Flächen: verdeckte Umrisse scheinen nicht durch
    ...CHUNK_IDS.map(
      (c) =>
        ({
          id: `aa-${c}`,
          type: 'line',
          source: `surfaces-${c}`,
          filter: ['!', ['has', 'pass']],
          layout: { 'line-sort-key': ['get', 'rank'] },
          paint: { 'line-color': ['get', 'color'], 'line-width': 1 },
        }) as LayerSpecification,
    ),
    ...CHUNK_IDS.map((c) => ({ ...fill(`surfaces-${c}`, true), paint: { 'fill-color': ['get', 'color'], 'fill-antialias': false } }) as LayerSpecification),
    ...CHUNK_IDS.map((c) => fill(`markings-${c}`, false)),
    ...CHUNK_IDS.map((c) => fill(`decor-${c}`, true)),
    // gewählter Streifen: Umriss in Akzentfarbe
    ...CHUNK_IDS.map(select),
    select('t'),
    // Brücken über allem: Schatten (eigene Ebene, ohne Kantenglättung — deren Linien lägen sonst
    // über der Platte), Platte, Fahrbahn, Markierung, Brüstung — je Ebene
    ...(['b1', 'b2'] as const).flatMap((c) => [
      { id: `bshadow-${c}`, type: 'fill', source: `surfaces-${c}`, filter: ['==', ['get', 'kind'], 'shadow'], paint: { 'fill-color': ['get', 'color'], 'fill-antialias': false } } as LayerSpecification,
      { ...fill(`surfaces-${c}`, true), filter: ['!=', ['get', 'kind'], 'shadow'] } as LayerSpecification,
      fill(`markings-${c}`, false),
      fill(`decor-${c}`, true),
      select(c),
    ]),
  ];
}

/** Inhalt der per Differenz geführten Quellen (die Karte behält ihn nur im Worker) */
const mirror = new Map<string, Map<string | number, Feature>>();

/** Kartenquelle per Differenz nachführen (Features tragen eindeutige IDs) */
export function updateSource(map: maplibregl.Map, source: string, add: Feature[], remove: (string | number)[]) {
  const src = map.getSource(source) as GeoJSONSource | undefined;
  if (!src || (!add.length && !remove.length)) return;
  let m = mirror.get(source);
  if (!m) mirror.set(source, (m = new Map()));
  const before = m.size;
  for (const id of remove) m.delete(id);
  for (const f of add) m.set(f.id!, f);
  // erster Aufbau oder große Änderung: ganz übergeben ist schneller als die Differenz
  if (!before || add.length + remove.length > Math.max(2000, before / 2)) src.setData({ type: 'FeatureCollection', features: [...m.values()] });
  else src.updateData({ add, remove });
}

/** Kartenquelle ganz ersetzen (danach wieder per Differenz) */
export function replaceSource(map: maplibregl.Map, source: string, features: Feature[]) {
  mirror.set(source, new Map(features.map((f) => [f.id!, f])));
  (map.getSource(source) as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features });
}

/** aktueller Inhalt einer per Differenz geführten Quelle */
export function sourceData(source: string): FeatureCollection | undefined {
  const m = mirror.get(source);
  return m && { type: 'FeatureCollection', features: [...m.values()] };
}

/** Hervorhebung des gewählten Streifens in allen Paketen */
export function setStripHighlight(map: maplibregl.Map, stripId: string | null) {
  for (const c of SOURCE_IDS) map.setFilter(`strip-select-${c}`, ['==', ['get', 'stripId'], stripId ?? '__none__']);
}

export function createMap(container: HTMLElement, view: Project['view'], basemap: Basemap) {
  const geo = () => ({ type: 'geojson' as const, data: EMPTY });
  const rasterSources = Object.fromEntries(
    BASEMAP_IDS.map((id) => {
      const b = BASEMAPS[id];
      return [id, { type: 'raster' as const, tiles: [...b.tiles], tileSize: 256, maxzoom: b.maxzoom, attribution: b.attribution }];
    }),
  );
  const rasterLayers: LayerSpecification[] = BASEMAP_IDS.map((id) => ({
    id,
    type: 'raster',
    source: id,
    layout: { visibility: visibleBasemaps(basemap).has(id) ? 'visible' : 'none' },
  }));

  registerGlyphs();
  const style: StyleSpecification = {
    version: 8,
    glyphs: GLYPHS_URL,
    sources: {
      ...rasterSources,
      ...Object.fromEntries(SOURCE_IDS.flatMap((c) => [`surfaces-${c}`, `markings-${c}`, `decor-${c}`].map((id) => [id, geo()]))),
      overview: geo(),
      'draft-surfaces': geo(),
      'draft-markings': geo(),
      'edit-line': geo(),
      'edit-vertices': geo(),
      'edit-midpoints': geo(),
      draft: geo(),
      'lane-links': geo(),
      'lane-ends': geo(),
      'width-handles': geo(),
      'stop-handles': geo(),
      'fahrweg-lines': geo(),
      'fahrweg-handles': geo(),
      'fahrweg-hover': geo(),
      sim: geo(),
      'import-box': geo(),
      'import-tiles': geo(),
      brush: geo(),
      'rb-preview': geo(),
      affected: geo(),
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#26282b' } },
      ...rasterLayers,
      // Übersicht großer Netze weit draußen: Gesamtbreite und Fahrbahn
      {
        id: 'overview-edge',
        type: 'line',
        source: 'overview',
        maxzoom: 0.01,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': STRIP_TYPES.sidewalk.color, 'line-width': metres('w', 48.78) },
      },
      {
        id: 'overview-road',
        type: 'line',
        source: 'overview',
        maxzoom: 0.01,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': STRIP_TYPES.drive.color, 'line-width': metres('d', 48.78) },
      },
      ...designLayers(),
      {
        id: 'sim',
        type: 'fill',
        source: 'sim',
        layout: { 'fill-sort-key': ['get', 'rank'] },
        paint: { 'fill-color': ['get', 'color'] },
      },
      {
        id: 'draft-surfaces',
        type: 'fill',
        source: 'draft-surfaces',
        layout: { 'fill-sort-key': ['get', 'rank'] },
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.75 },
      },
      { id: 'draft-markings', type: 'fill', source: 'draft-markings', paint: { 'fill-color': ['get', 'color'] } },
      // Lasso für „Bestand übernehmen“ (draft-*: wird beim Export ausgeblendet)
      { id: 'draft-import-fill', type: 'fill', source: 'import-box', paint: { 'fill-color': '#38bdf8', 'fill-opacity': 0.12 } },
      { id: 'draft-import-line', type: 'line', source: 'import-box', paint: { 'line-color': '#38bdf8', 'line-width': 2, 'line-dasharray': [2, 1.5] } },
      // Kachel-Fortschritt beim Import
      {
        id: 'draft-import-tiles-fill',
        type: 'fill',
        source: 'import-tiles',
        paint: {
          'fill-color': ['match', ['get', 'state'], 'done', '#22c55e', 'error', '#ef4444', 'wait', '#94a3b8', '#38bdf8'],
          'fill-opacity': ['match', ['get', 'state'], 'done', 0.05, 'wait', 0.1, 'error', 0.25, 0.22],
        },
      },
      {
        id: 'draft-import-tiles-line',
        type: 'line',
        source: 'import-tiles',
        paint: {
          'line-color': ['match', ['get', 'state'], 'done', '#22c55e', 'error', '#ef4444', 'wait', '#94a3b8', '#38bdf8'],
          'line-width': ['match', ['get', 'state'], 'load', 2, 1],
          'line-opacity': 0.7,
        },
      },
      // Abschnitt, der beim Ziehen entlang der Straße den neuen Querschnitt bekommt
      { id: 'draft-brush-fill', type: 'fill', source: 'brush', paint: { 'fill-color': '#38bdf8', 'fill-opacity': 0.18 } },
      { id: 'draft-brush-line', type: 'line', source: 'brush', paint: { 'line-color': '#38bdf8', 'line-width': 2 } },
      // Kreisverkehr aufziehen: Kreisfahrbahn blau, künftige Mittelinsel rot
      {
        id: 'draft-rb-fill',
        type: 'fill',
        source: 'rb-preview',
        paint: { 'fill-color': ['match', ['get', 'part'], 'island', '#ef4444', '#38bdf8'], 'fill-opacity': ['match', ['get', 'part'], 'island', 0.3, 0.22] },
      },
      { id: 'draft-rb-line', type: 'line', source: 'rb-preview', paint: { 'line-color': '#38bdf8', 'line-width': 1.5 } },
      // Straße, an die beim Zeichnen angeschlossen wird
      { id: 'draft-affected-fill', type: 'fill', source: 'affected', paint: { 'fill-color': '#38bdf8', 'fill-opacity': 0.12 } },
      { id: 'draft-affected-line', type: 'line', source: 'affected', paint: { 'line-color': '#38bdf8', 'line-width': 1.5 } },
      {
        id: 'edit-line',
        type: 'line',
        source: 'edit-line',
        paint: { 'line-color': '#38bdf8', 'line-width': 2, 'line-dasharray': [2, 1.5] },
      },
      {
        id: 'draft-line',
        type: 'line',
        source: 'draft',
        filter: ['all', ['==', '$type', 'LineString'], ['!has', 'guide']],
        paint: { 'line-color': '#facc15', 'line-width': 2, 'line-dasharray': [2, 1.5] },
      },
      {
        // Hilfslinie des Richtungsfangs (geradeaus, 90°, parallel …)
        id: 'draft-guide',
        type: 'line',
        source: 'draft',
        filter: ['has', 'guide'],
        paint: { 'line-color': '#38bdf8', 'line-width': 1.5, 'line-dasharray': [4, 3], 'line-opacity': 0.9 },
      },
      {
        id: 'draft-points',
        type: 'circle',
        source: 'draft',
        filter: ['==', '$type', 'Point'],
        paint: {
          'circle-radius': ['case', ['==', ['get', 'snap'], true], 9, 4],
          'circle-color': ['case', ['==', ['get', 'snap'], true], 'rgba(56,189,248,0.25)', '#facc15'],
          'circle-stroke-color': ['case', ['==', ['get', 'snap'], true], '#38bdf8', '#000'],
          'circle-stroke-width': ['case', ['==', ['get', 'snap'], true], 2.5, 1],
        },
      },
      {
        id: 'edit-midpoints',
        type: 'circle',
        source: 'edit-midpoints',
        paint: {
          'circle-radius': 4,
          'circle-color': '#ffffff',
          'circle-opacity': 0.7,
          'circle-stroke-color': '#38bdf8',
          'circle-stroke-width': 1.5,
        },
      },
      {
        id: 'lane-links',
        type: 'line',
        source: 'lane-links',
        layout: { 'line-cap': 'round' },
        paint: {
          'line-color': ['match', ['get', 'move'], 'left', '#f59e0b', 'right', '#c084fc', 'bike', '#22c55e', '#38bdf8'],
          'line-width': ['case', ['==', ['get', 'active'], true], 5, 2.5],
          'line-opacity': ['case', ['==', ['get', 'dim'], true], 0.25, 0.95],
        },
      },
      {
        id: 'lane-ends',
        type: 'circle',
        source: 'lane-ends',
        paint: {
          'circle-radius': ['case', ['==', ['get', 'selected'], true], 9, ['==', ['get', 'bike'], true], 5, 7],
          'circle-color': ['case', ['==', ['get', 'kind'], 'in'], '#22c55e', '#ef4444'],
          'circle-stroke-color': ['case', ['==', ['get', 'selected'], true], '#ffffff', '#111111'],
          'circle-stroke-width': ['case', ['==', ['get', 'selected'], true], 3, 1.5],
        },
      },
      {
        // Griffe an den Streifenkanten der gewählten Straße: ziehen ändert die Breite
        id: 'width-handles',
        type: 'circle',
        source: 'width-handles',
        paint: {
          'circle-radius': 5,
          'circle-color': '#ffffff',
          'circle-stroke-color': '#5b8def',
          'circle-stroke-width': 2,
        },
      },
      {
        // breite, unsichtbare Greiffläche der Fahrwege
        id: 'fahrweg-hit',
        type: 'line',
        source: 'fahrweg-lines',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#000000', 'line-width': 18, 'line-opacity': 0.01 },
      },
      {
        // Fahrwege der gewählten Fahrweg-Kreuzung: greifen und ziehen verschiebt ein Teilstück
        id: 'fahrweg-lines',
        type: 'line',
        source: 'fahrweg-lines',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['case', ['==', ['get', 'active'], true], '#f59e0b', ['==', ['get', 'edited'], true], '#c084fc', '#38bdf8'],
          'line-width': ['interpolate', ['exponential', 2], ['zoom'], 16, ['case', ['==', ['get', 'active'], true], 3, 2], 21, ['case', ['==', ['get', 'active'], true], 9, 6]],
          'line-opacity': ['case', ['==', ['get', 'dim'], true], 0.35, 0.9],
        },
      },
      {
        // Verschiebungen (weiß) und Haltlinien (schwarz) der Fahrwege
        id: 'fahrweg-handles',
        type: 'circle',
        source: 'fahrweg-handles',
        paint: {
          'circle-radius': ['case', ['==', ['get', 'kind'], 'stop'], 6, ['==', ['get', 'selected'], true], 7, 5],
          'circle-color': ['case', ['==', ['get', 'kind'], 'stop'], '#111111', ['==', ['get', 'selected'], true], '#c084fc', '#ffffff'],
          'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'stop'], '#ffffff', ['==', ['get', 'selected'], true], '#ffffff', '#c084fc'],
          'circle-stroke-width': 2,
        },
      },
      {
        // größere, unsichtbare Greiffläche der Punkte
        id: 'fahrweg-handles-hit',
        type: 'circle',
        source: 'fahrweg-handles',
        paint: { 'circle-radius': 13, 'circle-color': '#000000', 'circle-opacity': 0.01 },
      },
      {
        // Greif-Symbol: Stelle auf dem Fahrweg unter der Maus
        id: 'fahrweg-hover',
        type: 'circle',
        source: 'fahrweg-hover',
        paint: { 'circle-radius': 8, 'circle-color': 'rgba(245,158,11,0.35)', 'circle-stroke-color': '#f59e0b', 'circle-stroke-width': 2 },
      },
      {
        // Haltlinien der Zufahrten am gewählten Knoten: ziehen verschiebt die Haltlinie
        id: 'stop-handles',
        type: 'circle',
        source: 'stop-handles',
        paint: {
          'circle-radius': 6,
          'circle-color': '#ffffff',
          'circle-stroke-color': '#111111',
          'circle-stroke-width': 2,
        },
      },
      {
        id: 'edit-vertices',
        type: 'circle',
        source: 'edit-vertices',
        paint: {
          'circle-radius': ['case', ['==', ['get', 'section'], true], 8, 6],
          'circle-color': ['case', ['==', ['get', 'section'], true], '#f59e0b', '#38bdf8'],
          'circle-stroke-color': '#fff',
          'circle-stroke-width': 2,
        },
      },
    ],
  };

  const map = new maplibregl.Map({
    container,
    style,
    center: view?.center ?? [9.177, 48.7758],
    zoom: view?.zoom ?? 16,
    maxZoom: 22,
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 160 }), 'bottom-right');
  map.dragRotate.disable();
  map.touchZoomRotate.disableRotation();
  lazyClipMasks(map);
  return map;
}

/**
 * Kachelmasken (Stencil) erst zeichnen, wenn eine Ebene wirklich in eine Kachel zeichnet.
 * MapLibre zeichnet sie bei jedem Quellenwechsel zwischen zwei Ebenen für alle Kacheln der Quelle —
 * bei den Paketen (Quellen wechseln von Ebene zu Ebene) und im Durchgang für Deckendes, in dem
 * unsere Flächen gar nicht zeichnen, Tausende Aufrufe je Bild. Bild bleibt gleich: dieselben
 * Masken, nur ohne die nie benutzten.
 */
function lazyClipMasks(map: maplibregl.Map) {
  type Layer = { source: string; isTileClipped(): boolean };
  const P = (map as unknown as { painter?: Record<string, any> }).painter;
  if (!P || typeof P._renderTileClippingMasks !== 'function' || typeof P.stencilModeForClipping !== 'function') return;
  const masks = P._renderTileClippingMasks.bind(P) as (l: Layer, ids: unknown[]) => void;
  const clip = P.stencilModeForClipping.bind(P) as (id: unknown) => unknown;
  let pending: [Layer, unknown[]] | null = null;
  const lazy = (layer: Layer, ids: unknown[]) => {
    if (!layer.isTileClipped() || !ids?.length) return;
    // Masken dieser Quelle liegen schon: nichts nachzuholen
    if (P.currentStencilSource === layer.source) pending = null;
    else pending = [layer, ids];
  };
  const lazyClip = (id: unknown) => {
    if (pending) {
      const [layer, ids] = pending;
      pending = null;
      masks(layer, ids);
    }
    return clip(id);
  };
  P._renderTileClippingMasks = lazy;
  P.stencilModeForClipping = lazyClip;
  // Tests: Bild mit und ohne Aufschub vergleichen
  P.lazyMasks = (on: boolean) => {
    P._renderTileClippingMasks = on ? lazy : masks;
    P.stencilModeForClipping = on ? lazyClip : clip;
    pending = null;
  };
}

export function setData(map: maplibregl.Map, source: string, data: FeatureCollection) {
  (map.getSource(source) as GeoJSONSource | undefined)?.setData(data);
}

/**
 * Landes-Orthofotos decken nur ihr Bundesland ab und hängen an einzelnen Servern — darunter liegt
 * immer das weltweite Luftbild, damit außerhalb oder bei Ausfall nicht alles grau bleibt.
 */
const visibleBasemaps = (which: Basemap): Set<string> => new Set(which.startsWith('dop-') ? ['sat', which] : [which]);

export function setBasemap(map: maplibregl.Map, which: Basemap) {
  const on = visibleBasemaps(which);
  for (const id of BASEMAP_IDS) map.setLayoutProperty(id, 'visibility', on.has(id) ? 'visible' : 'none');
}

/**
 * Meldet einmal je Hintergrund, wenn dessen Kacheln nicht geladen werden können (Server aus,
 * gesperrt, keine Daten). Der Aufrufer zeigt den Hinweis an.
 */
export function watchBasemapErrors(map: maplibregl.Map, onFail: (id: keyof typeof BASEMAPS) => void) {
  const failures = new Map<string, number>();
  const reported = new Set<string>();
  map.on('error', (e: any) => {
    const id = e?.sourceId as keyof typeof BASEMAPS | undefined;
    if (!id || !(id in BASEMAPS) || reported.has(id)) return;
    // einzelne Fehlkacheln sind normal (Rand des Bundeslands) — erst gehäuft melden
    const n = (failures.get(id) ?? 0) + 1;
    failures.set(id, n);
    if (n >= 4) {
      reported.add(id);
      onFail(id);
    }
  });
}

export function setDesignOpacity(map: maplibregl.Map, opacity: number) {
  designOpacity = opacity;
  for (const id of DESIGN_LAYERS) map.setPaintProperty(id, 'fill-opacity', opacity);
  for (const id of TUNNEL_LAYERS) map.setPaintProperty(id, 'fill-opacity', opacity * TUNNEL_OPACITY);
  for (const id of SHADOW_LAYERS) map.setPaintProperty(id, 'line-opacity', opacity * SHADOW_OPACITY);
  for (const id of AA_LAYERS) map.setPaintProperty(id, 'line-opacity', opacity);
}

/**
 * Adaptive Qualität: Dekor (Bäume, parkende Autos, Ausstattung), weiche Schatten und
 * Kantenglättung der Pakete ein- oder ausblenden; Tunnel bleiben unberührt.
 */
export function setQualityLayers(map: maplibregl.Map, on: { decor: boolean; shadows: boolean; aa: boolean }) {
  const vis = (ids: string[], v: boolean) => {
    for (const id of ids) if (map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== (v ? 'visible' : 'none')) map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none');
  };
  vis([...CHUNK_IDS, 'b1', 'b2'].map((c) => `decor-${c}`), on.decor);
  vis([...SHADOW_LAYERS, 'bshadow-b1', 'bshadow-b2'], on.shadows);
  vis(AA_LAYERS, on.aa);
}

/** Deckkraft des Entwurfs (Vorher/Nachher) */
export const designOpacityOf = () => designOpacity;

/** Tunnel zeigen oder ausblenden (samt Fahrzeugen darin) — bleibt für diesen Browser gespeichert */
export function setTunnelsVisible(map: maplibregl.Map, on: boolean, remember = true) {
  for (const id of [...TUNNEL_LAYERS, 'strip-select-t', 'sim-vehicles-down']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  if (remember)
    try {
      localStorage.setItem('streetlab.tunnels', on ? '1' : '0');
    } catch {
      /* kein localStorage */
    }
}

export const tunnelsVisible = (map: maplibregl.Map) => map.getLayoutProperty('surfaces-t', 'visibility') !== 'none';

/** gespeicherte Wahl „Tunnel zeigen“ (Standard: an) */
export function tunnelPref(): boolean {
  try {
    return localStorage.getItem('streetlab.tunnels') !== '0';
  } catch {
    return true;
  }
}

/** Größte Bildfläche (Pixel) — darüber wird es für den Browser-Speicher eng. */
export const MAX_EXPORT_PIXELS = 100e6;
const TILE = 1024;

/** Bildgröße, die ein Export mit diesem Faktor ergibt (ggf. auf MAX_EXPORT_PIXELS begrenzt). */
export function exportSize(map: maplibregl.Map, scale: number) {
  const c = map.getContainer();
  const shrink = Math.min(1, Math.sqrt(MAX_EXPORT_PIXELS / (c.clientWidth * c.clientHeight * scale * scale)));
  const effective = scale * shrink;
  return { width: Math.floor(c.clientWidth * effective), height: Math.floor(c.clientHeight * effective), effective };
}

/**
 * Exportiert den aktuellen Ausschnitt mit `scale`-facher Auflösung. Eine unsichtbare Karte rendert
 * Kachel für Kachel (1024 px) mit entsprechend höherem Zoom — so lädt auch das Luftbild feinere
 * Kacheln, statt hochskaliert zu werden — und die Kacheln werden zu einem Bild zusammengesetzt.
 */
/** `skip`: Hintergründe, deren Server ausgefallen ist — ihre Kacheln kämen nie, der Export hinge */
export async function exportPng(map: maplibregl.Map, filename: string, scale: number, onProgress?: (p: number) => void, skip: Set<string> = new Set()) {
  const { width: w, height: h, effective } = exportSize(map, scale);

  const host = document.createElement('div');
  host.style.cssText = `position:fixed;left:-${TILE + 50}px;top:0;width:${TILE}px;height:${TILE}px;`;
  document.body.append(host);
  const style = map.getStyle();
  // ohne 3D-Gebäude: Export ist eine Draufsicht
  style.layers = style.layers.filter((l) => !l.id.startsWith('edit-') && !l.id.startsWith('draft') && !skip.has(l.id) && l.type !== 'fill-extrusion');
  for (const [id, src] of Object.entries(style.sources)) if (src.type === 'vector') delete style.sources[id];
  // per Differenz geführte Quellen mit ihrem aktuellen Inhalt übergeben
  for (const [id, src] of Object.entries(style.sources)) {
    const data = sourceData(id);
    if (data && src.type === 'geojson') src.data = data;
  }

  const off = new maplibregl.Map({
    container: host,
    style,
    center: map.getCenter(),
    zoom: map.getZoom() + Math.log2(effective),
    interactive: false,
    attributionControl: false,
    fadeDuration: 0,
    pixelRatio: 1,
    preserveDrawingBuffer: true,
    maxZoom: 24,
  });
  const waitIdle = (ms: number) =>
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      off.once('idle', () => {
        clearTimeout(timer);
        resolve(true);
      });
      off.triggerRepaint();
    });
  // Hängt ein Hintergrund-Server, wird ohne ihn weitergerendert statt abzubrechen
  let basemapDropped = false;
  const idle = async () => {
    if (await waitIdle(basemapDropped ? 120_000 : 30_000)) return;
    if (basemapDropped) throw new Error('Zeitüberschreitung beim Laden der Kacheln');
    basemapDropped = true;
    for (const id of BASEMAP_IDS) if (off.getLayer(id)) off.setLayoutProperty(id, 'visibility', 'none');
    if (!(await waitIdle(120_000))) throw new Error('Zeitüberschreitung beim Laden der Kacheln');
  };

  try {
    await idle();
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    // Großes Bild-Pixel (bx, by) liegt in der Hilfskarte bei (bx − w/2 + TILE/2, by − h/2 + TILE/2)
    const tiles: { x: number; y: number; center: maplibregl.LngLat }[] = [];
    for (let y = 0; y < h; y += TILE)
      for (let x = 0; x < w; x += TILE)
        tiles.push({ x, y, center: off.unproject([x - w / 2 + TILE, y - h / 2 + TILE]) });
    for (const [i, t] of tiles.entries()) {
      off.jumpTo({ center: t.center });
      await idle();
      ctx.drawImage(off.getCanvas(), t.x, t.y);
      onProgress?.((i + 1) / tiles.length);
    }
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('Bild konnte nicht erzeugt werden');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return { width: w, height: h };
  } finally {
    off.remove();
    host.remove();
  }
}
