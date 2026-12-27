/** Fahrstreifen-Demo: Karte, Startbeispiel, Bedienung. */
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import maplibregl from 'maplibre-gl';
import type { OsmData } from '../../osm';
import { toLL, type P } from './geo';
import { S, clearSaved, loadSaved, pushUndo, save } from './model';
import { importOsm } from './osmlanes';
import { U, initView, render, say } from './view';
import { initEditor, redoStep, statusText, undoStep } from './editor';
import { initPanel, panel } from './panel';

const DOP =
  'https://owsproxy.lgl-bw.de/owsproxy/ows/WMS_LGL-BW_ATKIS_DOP_20_C?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=IMAGES_DOP_20_RGB&STYLES=' +
  '&CRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/jpeg';
const BBOX: [number, number, number, number] = [9.1535, 48.7446, 9.1608, 48.749];
const CENTER: P = [-5, 5];
const RADIUS = 150;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    sources: {
      dop: { type: 'raster', tiles: [DOP], tileSize: 256, maxzoom: 20, attribution: '© LGL Baden-Württemberg, dl-de/by-2-0' },
      osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap-Mitwirkende' },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#24272b' } },
      { id: 'dop', type: 'raster', source: 'dop' },
      { id: 'osm', type: 'raster', source: 'osm', layout: { visibility: 'none' } },
    ],
  },
  center: toLL([-6, 6]),
  zoom: 18.7,
  maxZoom: 21.5,
  dragRotate: false,
  pitchWithRotate: false,
  doubleClickZoom: false,
  attributionControl: { compact: true },
});
map.touchZoomRotate.disableRotation();
map.keyboard.disableRotation();

async function fresh() {
  const res = await fetch('/demo/data/laustrasse.osm.json');
  const data = (await res.json()) as OsmData;
  return importOsm(data, BBOX, CENTER, RADIUS);
}

function refresh() {
  panel();
  render();
}

async function start() {
  const lanes = $<HTMLCanvasElement>('lanes');
  initView(map, lanes, $<HTMLCanvasElement>('ui'), $('status'), statusText);
  initEditor($('stage'), refresh);
  initPanel($('sel'), refresh);
  if (loadSaved()) say('Letzten Stand geladen');
  else {
    const r = await fresh();
    say(`Startbeispiel aus OSM: ${r.lanes} Streifen, ${r.glued} davon geklebt`);
  }
  refresh();

  $<HTMLInputElement>('snapOn').addEventListener('change', (e) => (U.snapOn = (e.target as HTMLInputElement).checked));
  $<HTMLInputElement>('opacity').addEventListener('input', (e) => (lanes.style.opacity = String(+(e.target as HTMLInputElement).value / 100)));
  $<HTMLSelectElement>('basemap').addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value;
    map.setLayoutProperty('dop', 'visibility', v === 'dop' ? 'visible' : 'none');
    map.setLayoutProperty('osm', 'visibility', v === 'osm' ? 'visible' : 'none');
  });
  document.querySelectorAll<HTMLButtonElement>('[data-g]').forEach((b) =>
    b.addEventListener('click', async () => {
      const g = b.dataset.g;
      if (g === 'undo') undoStep();
      else if (g === 'redo') redoStep();
      else if (g === 'reset') {
        pushUndo();
        clearSaved();
        U.sel = [];
        U.selGroup = false;
        const r = await fresh();
        save();
        say(`Neu aus OSM: ${r.lanes} Streifen (Strg+Z holt den alten Stand)`);
        refresh();
      } else if (g === 'home') map.easeTo({ center: toLL([-6, 6]), zoom: 18.7 });
    }),
  );
}

start();
// zum Prüfen im Browser
(window as unknown as { __fs: unknown }).__fs = { S, U, map };
