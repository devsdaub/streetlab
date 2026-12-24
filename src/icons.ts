/** Eigene Icons: Linien-Icons (16 px) und Werkzeug-Icons (24 px, zweifarbig). */

const NS = 'http://www.w3.org/2000/svg';

// Linien-Icons, 16er-Raster, 1,6 px Linie
const LINE: Record<string, string> = {
  select: 'M4 3l11 5-4.5 1.5L9 14z',
  draw: 'M3 13.5l1-4L11.5 2a1.4 1.4 0 012 2L6 11.5zM9.5 4l2.5 2.5',
  split: 'M5 4.5a1.5 1.5 0 110 .01M5 11.5a1.5 1.5 0 110 .01M6.3 5.5L13 12M6.3 10.5L13 4',
  roundabout: 'M8 4.5a3.5 3.5 0 110 7 3.5 3.5 0 010-7zM8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3',
  magnet: 'M4 2.5v5.5a4 4 0 008 0V2.5M4 5.5h2.5M9.5 5.5H12M6.5 2.5v5.5a1.5 1.5 0 003 0V2.5',
  curve: 'M3 13.5C3 7 7 3 13.5 3M3 13.5a1 1 0 110 .01M13.5 3a1 1 0 110 .01',
  section: 'M2.5 6.5h11v3h-11zM5 6.5v3M11 6.5v3M2.5 3.5h11M2.5 12.5h11',
  import: 'M2.5 5V2.5H5M11 2.5h2.5V5M13.5 11v2.5H11M5 13.5H2.5V11M8 5v6M5.5 8.5L8 11l2.5-2.5',
  undo: 'M5.5 3.5L2.5 6.5l3 3M2.5 6.5H10a3.5 3.5 0 010 7H7',
  redo: 'M10.5 3.5l3 3-3 3M13.5 6.5H6a3.5 3.5 0 000 7h3',
  search: 'M7 2.5a4.5 4.5 0 110 9 4.5 4.5 0 010-9zM10.5 10.5L14 14',
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  left: 'M10 3.5L5.5 8l4.5 4.5',
  right: 'M6 3.5L10.5 8 6 12.5',
  plus: 'M8 3v10M3 8h10',
  minus: 'M3 8h10',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5',
  close: 'M4 4l8 8M12 4l-8 8',
  focus: 'M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3',
  swap: 'M5 2.5v11M2.5 5L5 2.5 7.5 5M11 13.5v-11M8.5 11l2.5 2.5 2.5-2.5',
  lanes: 'M4 13.5c0-4 8-4 8-11M4 2.5v11M12 13.5',
  chevron: 'M4 6l4 4 4-4',
  file: 'M4 2.5h5l3 3v8H4zM9 2.5v3h3',
  folder: 'M2.5 4.5h4l1.5 1.5h5.5v7.5h-11z',
  image: 'M2.5 3.5h11v9h-11zM2.5 10.5l3-3 3 3 2-2 2.5 2.5M10.5 6a.5.5 0 110 .01',
  layers: 'M8 2.5l5.5 3L8 8.5l-5.5-3zM2.5 8L8 11l5.5-3M2.5 10.5L8 13.5l5.5-3',
  play: 'M5 3.5v9l7.5-4.5z',
  pause: 'M5.5 3.5v9M10.5 3.5v9',
  stop: 'M4.5 4.5h7v7h-7z',
  sun: 'M8 5.5a2.5 2.5 0 110 5 2.5 2.5 0 010-5zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1',
  moon: 'M13 9.5A5.5 5.5 0 016.5 3a5.5 5.5 0 106.5 6.5z',
  sidebar: 'M2.5 3.5h11v9h-11zM10 3.5v9',
  command: 'M5.5 5.5h5v5h-5zM5.5 5.5H4a1.5 1.5 0 111.5-1.5zM10.5 5.5V4A1.5 1.5 0 1112 5.5zM10.5 10.5H12a1.5 1.5 0 11-1.5 1.5zM5.5 10.5V12A1.5 1.5 0 114 10.5z',
  check: 'M3 8.5l3 3 7-7',
  info: 'M8 2.5a5.5 5.5 0 110 11 5.5 5.5 0 010-11zM8 7.5v3.5M8 5a.4.4 0 110 .01',
  alert: 'M8 2.5l6 10.5H2zM8 6.5v3M8 11.3a.4.4 0 110 .01',
  clock: 'M8 2.5a5.5 5.5 0 110 11 5.5 5.5 0 010-11zM8 5v3l2 1.5',
  pin: 'M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 00-9 0C3.5 9.8 8 14 8 14zM8 5a1.5 1.5 0 110 3 1.5 1.5 0 010-3z',
  sparkle: 'M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z',
  keyboard: 'M2 4.5h12v7H2zM4.5 7h.01M7 7h.01M9.5 7h.01M12 7h.01M5 9.5h6',
  eye: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6a2 2 0 110 4 2 2 0 010-4z',
  grid: 'M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z',
  car: 'M3 10.5V8l1.5-3.5h7L13 8v2.5zM3 10.5v2h2v-2M11 10.5v2h2v-2M5.5 8.2h.01M10.5 8.2h.01',
  bus: 'M3.5 2.5h9v9h-9zM3.5 8h9M5.5 11.5v2M10.5 11.5v2M5.5 10h.01M10.5 10h.01',
  bike: 'M4 11.5a2 2 0 110-.01M12 11.5a2 2 0 110-.01M4 11.5l2.5-5H10l2 5M6.5 6.5L8 11.5h-4M9 4.5h2',
  walk: 'M8.5 3a1 1 0 110-.01M6 14l1.5-4.5L9.5 11v3M7.5 9.5L8 6l2.5 2.5h2M8 6L5.5 7.5v2',
  tree: 'M8 14V9.5M8 2.5c2.5 0 4 1.8 4 3.8 0 2-1.8 3.4-4 3.4s-4-1.4-4-3.4c0-2 1.5-3.8 4-3.8z',
  road: 'M5 14L6.5 2M11 14L9.5 2M8 3v1.5M8 7v2M8 11.5V13',
  measure: 'M2 10.5L10.5 2 14 5.5 5.5 14zM5 7.5l1.5 1.5M7 5.5l1.5 1.5M9 3.5l1.5 1.5',
  building: 'M2.5 14V6l4-2.5V14M6.5 14V2.5h7V14M2 14h12M9 5h2M9 8h2M9 11h2',
  video: 'M2 4.5h8.5v7H2zM10.5 7l3.5-2v6l-3.5-2',
  label: 'M2.5 5.5h7l4 2.5-4 2.5h-7zM5 8h3',
};

/**
 * Werkzeug-Icons, 24er-Raster. Klassen: s = Linie, d = gestrichelt,
 * f/f2 = Fläche (halb-/stärker transparent), a = Akzent (voll).
 */
const TOOL: Record<string, string> = {
  select: '<path class="f" d="M5.5 3v15l4-3.6 2.8 6.1 2.6-1.2-2.8-6h5.4z"/><path class="s" d="M5.5 3v15l4-3.6 2.8 6.1 2.6-1.2-2.8-6h5.4z"/>',
  draw: '<path class="f" d="M2.5 17.5L12 8l4 4-9.5 9.5z"/><path class="s" d="M2.5 17.5L12 8M6.5 21.5L16 12"/><path class="s d" d="M4.5 19.5L14 10"/><circle class="a" cx="14" cy="10" r="2.4"/><path class="s" d="M19.5 2v5M17 4.5h5"/>',
  curve: '<path class="f" d="M4 21A17 17 0 0121 4v6A11 11 0 0010 21z"/><path class="s" d="M4 21A17 17 0 0121 4M10 21A11 11 0 0121 10"/><path class="s d" d="M7 21A14 14 0 0121 7"/><path class="s" d="M21 21l-6.6-6.6" stroke-dasharray="1.4 1.8"/><circle class="a" cx="21" cy="21" r="1.9"/>',
  split: '<path class="f" d="M2 8h8v8H2zM14 8h8v8h-8z"/><path class="s" d="M2 8h8M2 16h8M14 8h8M14 16h8"/><path class="s d" d="M2 12h7M15 12h7"/><path class="s" d="M12 3.5v17M9.8 5.7L12 3.5l2.2 2.2M9.8 18.3l2.2 2.2 2.2-2.2"/>',
  roundabout: '<circle class="f" cx="12" cy="12" r="6.5"/><path class="s" d="M10 2v4.1M14 2v4.1M10 17.9V22M14 17.9V22M2 10h4.1M2 14h4.1M17.9 10H22M17.9 14H22"/><circle class="s" cx="12" cy="12" r="6.5"/><circle class="a" cx="12" cy="12" r="2.6"/>',
  section: '<path class="f" d="M2 8h20v8H2z"/><path class="f2" d="M8 8h8v8H8z"/><path class="s" d="M2 8h20M2 16h20M8 4.5v15M16 4.5v15"/><path class="s d" d="M2 12h5M17 12h5"/>',
  import: '<path class="f" d="M5 9.5C5 6 8.6 3.5 13 3.8s7.7 3 7.3 6.4S16.5 16 12 15.7 5 13 5 9.5z"/><path class="s d" d="M5 9.5C5 6 8.6 3.5 13 3.8s7.7 3 7.3 6.4S16.5 16 12 15.7 5 13 5 9.5z"/><path class="s" d="M10.5 6.5v6.5M7.5 10h10"/><path class="s" d="M8 15.5c-1.5 1.5-2 3.5-1 5.5"/><circle class="a" cx="7" cy="21" r="1.4"/>',
  undo: '<path class="s" d="M9 4.5L4.5 9 9 13.5"/><path class="s" d="M4.5 9H15a5 5 0 010 10h-4.5"/>',
  redo: '<path class="s" d="M15 4.5L19.5 9 15 13.5"/><path class="s" d="M19.5 9H9a5 5 0 000 10h4.5"/>',
  magnet: '<path class="f" d="M5 3.5h4.5V12a2.5 2.5 0 005 0V3.5H19V12a7 7 0 01-14 0z"/><path class="s" d="M5 3.5h4.5V12a2.5 2.5 0 005 0V3.5H19V12a7 7 0 01-14 0zM5 7.5h4.5M14.5 7.5H19"/>',
  play: '<path class="f" d="M7.5 4.5l12 7.5-12 7.5z"/><path class="s" d="M7.5 4.5l12 7.5-12 7.5z"/>',
  measure: '<path class="f" d="M2.5 15.5L15.5 2.5l6 6-13 13z"/><path class="s" d="M2.5 15.5L15.5 2.5l6 6-13 13zM6 12l2 2M9 9l2.5 2.5M12 6l2 2"/><circle class="a" cx="18.5" cy="5.5" r="1.6"/>',
  pause: '<rect class="f" x="6" y="4.5" width="4" height="15" rx="1"/><rect class="f" x="14" y="4.5" width="4" height="15" rx="1"/><rect class="s" x="6" y="4.5" width="4" height="15" rx="1"/><rect class="s" x="14" y="4.5" width="4" height="15" rx="1"/>',
};

function svg(viewBox: string, size: number, cls: string) {
  const el = document.createElementNS(NS, 'svg');
  el.setAttribute('viewBox', viewBox);
  el.setAttribute('width', String(size));
  el.setAttribute('height', String(size));
  el.setAttribute('class', cls);
  el.setAttribute('aria-hidden', 'true');
  return el;
}

/** Linien-Icon (16er-Raster, beliebig skaliert) */
export function icon(name: string, size = 16): SVGSVGElement {
  const el = svg('0 0 16 16', size, 'ico');
  const p = document.createElementNS(NS, 'path');
  p.setAttribute('d', LINE[name] ?? '');
  el.append(p);
  return el;
}

/** Werkzeug-Icon für das Dock; ohne eigenes Motiv das Linien-Icon */
export function toolIcon(name: string, size = 24): SVGSVGElement {
  if (!TOOL[name]) return icon(name, size);
  const el = svg('0 0 24 24', size, 'ico tool-ico');
  el.innerHTML = TOOL[name];
  return el;
}

/** Bildmarke: S-förmige Straße mit Mittellinie */
export function logo(size = 28): SVGSVGElement {
  const el = svg('0 0 32 32', size, 'logo');
  el.innerHTML =
    '<defs><linearGradient id="sl-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffc75a"/><stop offset="1" stop-color="#f07a2a"/></linearGradient></defs>' +
    '<rect width="32" height="32" rx="9" fill="url(#sl-g)"/>' +
    '<path d="M8.5 25.5c0-6 15-4 15-10S17 9 12 9.5" fill="none" stroke="#1d150c" stroke-width="5.2" stroke-linecap="round"/>' +
    '<path d="M8.5 25.5c0-6 15-4 15-10S17 9 12 9.5" fill="none" stroke="#ffe7b0" stroke-width="1" stroke-dasharray="1.8 2" stroke-linecap="round"/>' +
    '<circle cx="12" cy="9.5" r="2.4" fill="#fff4dc"/>';
  return el;
}
