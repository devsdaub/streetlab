/** Karten-Optik: Luftbild abdunkeln/entsättigen, Akzentfarbe für Auswahl, Hell/Dunkel. */
import type { Map as MapLibre } from 'maplibre-gl';
import { BASEMAPS } from './map';
import { field, h, slider } from './ui';

export const ACCENT = '#f5a524';

export interface BasemapLook {
  /** 0 = unverändert, 1 = stark abgedunkelt */
  dim: number;
  /** 0 = Originalfarben, 1 = grau */
  desat: number;
}

const LOOK_KEY = 'streetlab.basemapLook';
const THEME_KEY = 'streetlab.theme';

export function loadLook(): BasemapLook {
  try {
    const v = JSON.parse(localStorage.getItem(LOOK_KEY) ?? 'null');
    if (v && typeof v.dim === 'number' && typeof v.desat === 'number') return v;
  } catch {
    /* Standard */
  }
  return { dim: 0, desat: 0 };
}

function saveLook(look: BasemapLook) {
  try {
    localStorage.setItem(LOOK_KEY, JSON.stringify(look));
  } catch {
    /* egal */
  }
}

/** Luftbild-Ebenen einfärben (sanfter Übergang über MapLibre) */
export function applyLook(map: MapLibre, look: BasemapLook) {
  for (const id of Object.keys(BASEMAPS)) {
    if (!map.getLayer(id)) continue;
    map.setPaintProperty(id, 'raster-brightness-max', 1 - look.dim * 0.8);
    map.setPaintProperty(id, 'raster-saturation', -look.desat);
    map.setPaintProperty(id, 'raster-contrast', -look.dim * 0.12);
  }
}

/** Regler fürs Luftbild (Seitenleiste, Darstellung) */
export function lookControls(map: MapLibre): HTMLElement {
  const look = loadLook();
  const pct = (v: number) => `${Math.round(v * 100)} %`;
  const set = (patch: Partial<BasemapLook>) => {
    Object.assign(look, patch);
    applyLook(map, look);
    saveLook(look);
  };
  return h(
    'div',
    { class: 'look', 'data-action': 'basemap-look' },
    field('Abdunkeln', slider(look.dim, 0, 0.9, 0.05, (v) => set({ dim: v }), pct, true)),
    field('Entsättigen', slider(look.desat, 0, 1, 0.05, (v) => set({ desat: v }), pct, true)),
  );
}

/** Auswahl und Griffe in der Akzentfarbe zeichnen */
export function applyMapAccent(map: MapLibre) {
  const style = map.getStyle();
  for (const l of style.layers) {
    if (l.id.startsWith('strip-select-')) map.setPaintProperty(l.id, 'line-color', ACCENT);
    if (l.id === 'width-handles') map.setPaintProperty(l.id, 'circle-stroke-color', ACCENT);
  }
}

export type Theme = 'dark' | 'light';

export function getTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function setTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* egal */
  }
}
