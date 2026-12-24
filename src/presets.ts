/** Vorlagen-Bibliothek: Querschnitte als kleine, mit dem echten Renderer erzeugte Vorschaubilder. */
import type { Polygon } from 'geojson';
import { icon } from './icons';
import { PRESETS, PRESET_CATEGORIES, leftEdge, presetProfile, type PresetCategory, type Strip, type StripType } from './model';
import { buildRoad } from './render';
import { fmtM, h } from './ui';

const M = 111320;
const SVG = 'http://www.w3.org/2000/svg';
const BG = '#24262a';
const cache = new Map<string, string>();

/** Schlüssel ohne Streifen-IDs, damit gleiche Querschnitte das Bild teilen */
const keyOf = (profile: Strip[]) => JSON.stringify(profile.map(({ id: _id, ...rest }) => rest));

const byRank = (a: { properties: any }, b: { properties: any }) => (a.properties?.rank ?? 0) - (b.properties?.rank ?? 0);
const path = (poly: Polygon) => 'M' + poly.coordinates[0].map(([x, y]) => `${(x * M).toFixed(2)} ${(-y * M).toFixed(2)}`).join('L') + 'Z';

/** alle Flächen eines Straßenstücks als SVG-Pfade */
function body(profile: Strip[], points: [number, number][]) {
  const f = buildRoad({ id: 'preview', name: '', smooth: false, profile, points });
  const layers = [...f.surfaces].sort(byRank).concat(f.markings, [...f.decor].sort(byRank));
  return layers.map((ft) => `<path fill="${ft.properties?.color}" d="${path(ft.geometry as Polygon)}"/>`).join('');
}

/**
 * Straßenstück als SVG-Markup (Draufsicht, Fahrtrichtung nach rechts). Die Länge richtet sich
 * nach dem Seitenverhältnis `aspect`, damit immer der ganze Querschnitt zu sehen ist.
 */
export function profileSvg(profile: Strip[], aspect = 2.45): string {
  const total = profile.reduce((s, x) => s + x.width, 0);
  const length = Math.max(14, (total + 1.2) * aspect);
  const key = keyOf(profile) + aspect;
  const hit = cache.get(key);
  if (hit) return hit;
  // Straße am Äquator, damit Grad und Meter einfach umrechenbar sind
  const top = -leftEdge(profile);
  const pad = 0.6;
  const svg =
    `<svg xmlns="${SVG}" viewBox="${-length / 2} ${top - pad} ${length} ${total + 2 * pad}" preserveAspectRatio="xMidYMid meet">` +
    `<rect x="${-length / 2}" y="${top - pad}" width="${length}" height="${total + 2 * pad}" fill="${BG}"/>` +
    body(profile, [
      [-length / 2 / M, 0],
      [length / 2 / M, 0],
    ]) +
    '</svg>';
  cache.set(key, svg);
  return svg;
}

/** Rand links und rechts im Querschnitts-Bild (m) */
export const SECTION_PAD = 0.5;

/**
 * Querschnitt von vorn betrachtet: Straße läuft nach oben, linker Rand links. Die Breite füllt
 * das Bild genau aus (slice), damit Streifen und Klickflächen darüber übereinanderliegen.
 */
export function sectionSvg(profile: Strip[]): string {
  const total = profile.reduce((s, x) => s + x.width, 0);
  const w = total + 2 * SECTION_PAD;
  const length = Math.max(8, w * 0.7);
  const key = 'v' + keyOf(profile);
  const hit = cache.get(key);
  if (hit) return hit;
  const left = -leftEdge(profile) - SECTION_PAD;
  const svg =
    `<svg xmlns="${SVG}" viewBox="${left} ${-length / 2} ${w} ${length}" preserveAspectRatio="xMidYMid slice">` +
    `<rect x="${left}" y="${-length / 2}" width="${w}" height="${length}" fill="${BG}"/>` +
    body(profile, [
      [0, -length / 2 / M],
      [0, length / 2 / M],
    ]) +
    '</svg>';
  cache.set(key, svg);
  return svg;
}

/** Verkehrsarten eines Querschnitts als kleine Symbole */
const MODE_ICONS: [StripType[], string, string][] = [
  [['drive'], 'car', 'Kfz'],
  [['bus'], 'bus', 'Bus'],
  [['tram'], 'bus', 'Stadtbahn'],
  [['bike'], 'bike', 'Rad'],
  [['sidewalk'], 'walk', 'Fuß'],
  [['green', 'median'], 'tree', 'Grün'],
];

function modes(profile: Strip[]) {
  const types = new Set(profile.map((s) => s.type));
  return h(
    'span',
    { class: 'preset-modes' },
    ...MODE_ICONS.filter(([t]) => t.some((x) => types.has(x))).map(([, ic, label]) => h('span', { title: label }, icon(ic, 12))),
  );
}

type Tab = PresetCategory | 'Alle';

/** Suche ohne Groß-/Kleinschreibung und Umlaute (Bäume = baume) */
const norm = (t: string) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/**
 * Bibliothek der Vorlagen nach Kategorien, mit Suche. `onPick` erhält den Index in PRESETS.
 * Wird im Andock-Bereich oben links angezeigt.
 */
export function presetPicker(title: string, current: number | null, onPick: (index: number) => void, onClose: () => void): HTMLElement {
  let category: Tab = current !== null ? PRESETS[current].category : 'Alle';
  let query = '';
  const root = h('div', { class: 'picker', 'data-dialog': 'presets' });
  const grid = h('div', { class: 'picker-grid' });
  const tabs = h('div', { class: 'picker-tabs', role: 'tablist' });
  const search = h('input', {
    type: 'search',
    class: 'picker-search',
    placeholder: 'Vorlage suchen …',
    'aria-label': 'Vorlage suchen',
    oninput: () => {
      query = norm(search.value.trim());
      // Suche gilt für alle Kategorien
      if (query) category = 'Alle';
      fill();
    },
  });

  const fill = () => {
    tabs.replaceChildren(
      ...(['Alle', ...PRESET_CATEGORIES] as Tab[]).map((c) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': String(c === category),
            class: c === category ? 'on' : '',
            onclick: () => {
              category = c;
              fill();
            },
          },
          c,
        ),
      ),
    );
    const list = PRESETS.map((p, i) => ({ p, i })).filter(
      ({ p }) => (category === 'Alle' || p.category === category) && (!query || norm(`${p.name} ${p.category}`).includes(query)),
    );
    grid.replaceChildren(
      ...list.map(({ p, i }) => {
        const profile = presetProfile(i);
        const width = profile.reduce((s, x) => s + x.width, 0);
        const thumb = h('div', { class: 'thumb' });
        thumb.innerHTML = profileSvg(profile);
        return h(
          'button',
          { type: 'button', class: 'preset' + (i === current ? ' on' : ''), 'data-preset': i, onclick: () => onPick(i) },
          thumb,
          h('span', { class: 'preset-name' }, p.name),
          h('span', { class: 'preset-meta' }, h('span', {}, `${profile.length} Streifen · ${fmtM(width)}`), modes(profile)),
        );
      }),
    );
    if (!list.length) grid.append(h('p', { class: 'picker-empty' }, 'Keine Vorlage passt zur Suche.'));
  };
  fill();
  root.replaceChildren(
    h(
      'div',
      { class: 'picker-head' },
      h('span', { class: 'picker-title' }, h('span', { class: 'kicker' }, 'Vorlagen'), h('span', {}, title)),
      h('button', { type: 'button', class: 'dock-close', title: 'Schließen (Esc)', onclick: onClose }, icon('close', 14)),
    ),
    h('div', { class: 'picker-searchrow' }, icon('search', 14), search),
    tabs,
    grid,
  );
  return root;
}
