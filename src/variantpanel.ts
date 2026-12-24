/** Seitenleiste „Varianten vergleichen“. */
import './variants.css';
import { fmtClock } from './simdemand';
import { button, field, foldGroup, h, select, toggle } from './ui';
import { PERIODS, fmtDelta, fmtNum, fmtPct, type Comparison, type MeasureRun, type RoadDiff, type TotalRow } from './variants';
import type { VariantView } from './variantview';
import { diffColor } from './variantview';

const PROFILE_LABELS: Record<string, string> = { werktag: 'Werktag', wochenende: 'Wochenende', konstant: 'gleichmäßig' };
const NOTE =
  'Mengen beruhen auf geschätzter Nachfrage (Tagesgang, Zählwerte, Vorgaben je Zufahrt). Der Vergleich zeigt Richtung und Größenordnung von Verlagerungen — relativ, keine Verkehrsprognose.';

const when = (ms: number) => new Date(ms).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const period = (r: MeasureRun) => `${fmtClock(r.from)}–${fmtClock(r.to)} · ${PROFILE_LABELS[r.profile] ?? r.profile}`;
const fmtVal = (t: TotalRow, v: number) => (t.key === 'meanTravel' || t.key === 'meanDelay' || t.key === 'delayH' || t.key === 'meanSpeed' ? fmtNum(v, 1) : fmtNum(v));

export function variantsPanel(vv: VariantView): HTMLElement {
  const runs = vv.runs;
  const name = h('input', { class: 'var-name', type: 'text', value: vv.draftName ?? vv.suggestName(), 'data-action': 'run-name', 'aria-label': 'Name des Messlaufs', placeholder: 'Name', oninput: (e) => (vv.draftName = (e.target as HTMLInputElement).value) }) as HTMLInputElement;
  const start = () => {
    vv.draftName = null;
    void vv.measure(name.value);
  };
  name.addEventListener('keydown', (e) => e.key === 'Enter' && start());
  const cmp = vv.comparison();
  const pair = vv.pair();
  return foldGroup(
    'variants',
    'Varianten vergleichen',
    true,
    h('p', { class: 'var-note', 'data-note': 'variants' }, NOTE),
    h('div', { class: 'sim-sub' }, 'Messlauf'),
    field(
      'Zeitraum',
      select(
        PERIODS.map((p) => ({ value: p.id, label: p.label })),
        vv.period,
        (v) => {
          vv.period = v;
          vv.onChange();
        },
        'run-period',
      ),
    ),
    field('Name', name),
    vv.busy
      ? h(
          'div',
          { class: 'var-busy' },
          h('div', { class: 'row' }, h('span', { class: 'muted small grow' }, `„${vv.busy.name}“ wird gerechnet …`), button('Abbrechen', () => vv.cancel(), { kind: 'ghost', action: 'run-cancel' })),
          h('div', { class: 'progress' }, h('div', { class: 'progress-fill', id: 'var-progress', style: `width:${Math.round(vv.busy.progress * 100)}%` })),
        )
      : button('Messlauf starten', start, { icon: 'play', kind: 'primary', action: 'run-measure', title: 'Simuliert den Zeitraum ohne Darstellung (30 min Einschwingen vorab) und speichert das Ergebnis im Projekt' }),
    h('div', { class: 'hint muted small' }, 'Fester Startwert: gleiche Eingabe, gleiches Ergebnis. Der Lauf gehört zum Netzstand, auf dem er lief.'),
    vv.error ? h('div', { class: 'sim-error' }, `Messlauf fehlgeschlagen: ${vv.error}`) : null,
    runs.length ? h('div', { class: 'var-runs' }, ...runs.map((r) => runRow(vv, r, pair))) : h('p', { class: 'muted small' }, 'Noch keine Messläufe. Erst den Ist-Zustand messen, dann umbauen (z. B. Durchfahrt sperren) und erneut messen.'),
    pair && cmp ? compareBlock(vv, pair, cmp) : runs.length === 1 ? h('p', { class: 'muted small' }, 'Für den Vergleich einen zweiten Messlauf anlegen.') : null,
  );
}

function runRow(vv: VariantView, r: MeasureRun, pair: [MeasureRun, MeasureRun] | null): HTMLElement {
  const same = r.netHash === vv.currentHash();
  const role = pair?.[0] === r ? 'A' : pair?.[1] === r ? 'B' : null;
  const t = r.totals;
  return h(
    'div',
    { class: `var-run${role ? ' on' : ''}`, 'data-run': r.id },
    h(
      'div',
      { class: 'row' },
      role ? h('span', { class: `var-role ${role.toLowerCase()}` }, role) : null,
      h('input', { class: 'var-run-name', type: 'text', value: r.name, 'aria-label': 'Name', onchange: (e) => vv.rename(r.id, (e.target as HTMLInputElement).value) }),
      button('', () => vv.remove(r.id), { icon: 'trash', kind: 'ghost', title: 'Messlauf löschen', action: 'run-delete' }),
    ),
    h(
      'div',
      { class: 'muted small' },
      `${period(r)} · ${when(r.created)}${r.closed ? ` · ${r.closed} gesperrt` : ''} `,
      h('span', { class: `var-badge ${same ? 'ok' : ''}`, title: same ? 'Lief auf dem aktuellen Netz' : 'Das Netz wurde seither geändert — der Lauf bleibt als Vergleichsbasis' }, same ? 'aktuelles Netz' : 'anderer Netzstand'),
    ),
    h('div', { class: 'var-figs small' }, `${fmtNum(t.trips)} Fahrten · ⌀ ${fmtNum(t.meanTravel)} s · ${fmtNum(t.delayH, 1)} Fz-h Verlust`),
  );
}

function compareBlock(vv: VariantView, [a, b]: [MeasureRun, MeasureRun], c: Comparison): Node {
  const opts = vv.runs.map((r) => ({ value: r.id, label: r.name }));
  const roadItem = (r: RoadDiff) =>
    h(
      'li',
      { 'data-road': r.id, title: 'Zur Straße springen', onclick: () => vv.focus(r.id) },
      h('span', { class: 'var-dot', style: `background:${diffColor(Math.max(-1, Math.min(1, r.d / c.scale)))}` }),
      h('span', { class: 'grow' }, r.name || 'Straße', r.b?.closed ? h('span', { class: 'var-closed', title: 'In B für Kfz gesperrt' }, ' gesperrt') : null),
      h('span', { class: 'muted' }, `${fmtNum(r.a?.veh ?? 0)} → ${fmtNum(r.b?.veh ?? 0)}`),
      h('b', { class: r.d > 0 ? 'up' : 'down' }, fmtDelta(r.d)),
    );
  return h(
    'div',
    { class: 'var-compare', 'data-compare': `${a.id}|${b.id}` },
    h('div', { class: 'sim-sub' }, 'Vergleich'),
    h(
      'div',
      { class: 'var-pick' },
      h('span', { class: 'var-role a' }, 'A'),
      select(opts, a.id, (v) => vv.select(v, v === b.id ? a.id : b.id), 'cmp-a'),
      h('span', { class: 'var-role b' }, 'B'),
      select(opts, b.id, (v) => vv.select(v === a.id ? b.id : a.id, v), 'cmp-b'),
    ),
    !c.sameDemand ? h('div', { class: 'var-warn' }, 'Die Nachfrage-Einstellungen unterscheiden sich: Unterschiede kommen dann nicht nur vom Umbau.') : null,
    !c.samePeriod ? h('div', { class: 'var-warn' }, 'Die Läufe decken verschiedene Zeiträume ab.') : null,
    h(
      'table',
      { class: 'var-table', 'data-table': 'totals' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Kennzahl'), h('th', {}, 'A'), h('th', {}, 'B'), h('th', {}, 'Änderung'))),
      h(
        'tbody',
        {},
        ...c.totals.map((t) => {
          const good = t.better === 0 || Math.abs(t.d) < 1e-9 ? '' : (t.d > 0) === (t.better > 0) ? 'good' : 'bad';
          return h(
            'tr',
            { 'data-key': t.key },
            h('td', {}, t.label, t.unit ? h('span', { class: 'muted' }, ` ${t.unit}`) : null),
            h('td', {}, fmtVal(t, t.a)),
            h('td', {}, fmtVal(t, t.b)),
            h('td', { class: good }, fmtPct(t.pct)),
          );
        }),
      ),
    ),
    toggle('Differenz in der Karte', vv.show, (v) => vv.setShow(v), 'cmp-map'),
    h(
      'div',
      { class: 'var-legend', 'data-legend': 'diff' },
      h('div', { class: 'var-legend-bar' }),
      h('div', { class: 'var-legend-axis' }, h('span', {}, `−${fmtNum(c.scale)}`), h('span', {}, 'Kfz/h B − A'), h('span', {}, `+${fmtNum(c.scale)}`)),
      h('div', { class: 'var-legend-keys muted' }, h('span', {}, h('i', { class: 'less' }), 'weniger, dünner'), h('span', {}, h('i', { class: 'more' }), 'mehr, dicker'), c.only ? h('span', {}, h('i', { class: 'only' }), 'nur in einer Variante') : null),
    ),
    h('div', { class: 'muted small' }, 'Relativer Vergleich auf geschätzter Nachfrage, keine Prognose. Gesperrte Straßen zählen nicht zur Skala.'),
    h('div', { class: 'sim-sub' }, 'Größte Zunahme'),
    c.up.length ? h('ul', { class: 'list var-list', 'data-list': 'up' }, ...c.up.map(roadItem)) : h('p', { class: 'muted small', 'data-list': 'up' }, 'Keine Straße mit mehr Verkehr.'),
    h('div', { class: 'sim-sub' }, 'Größte Abnahme'),
    c.down.length ? h('ul', { class: 'list var-list', 'data-list': 'down' }, ...c.down.map(roadItem)) : h('p', { class: 'muted small', 'data-list': 'down' }, 'Keine Straße mit weniger Verkehr.'),
    c.only ? h('p', { class: 'muted small' }, `${c.only} Straßenzug${c.only === 1 ? '' : 'züge'} nur in einer Variante (gestrichelt, nicht in den Listen).`) : null,
  );
}

/** Zeile im Straßen-Inspektor: Werte der Straße im Vergleich */
export function roadCompareLine(vv: VariantView, id: string): HTMLElement | null {
  const c = vv.comparison();
  const pair = vv.pair();
  const r = c?.roads.find((x) => x.id === id);
  if (!c || !pair || !r) return null;
  return h(
    'div',
    { class: 'var-roadline small', 'data-road-compare': id },
    h('span', { class: 'muted' }, `${pair[0].name} → ${pair[1].name}: `),
    h('b', {}, `${fmtNum(r.a?.veh ?? 0)} → ${fmtNum(r.b?.veh ?? 0)} Kfz/h`),
    h('span', { class: r.d > 0 ? 'up' : r.d < 0 ? 'down' : 'muted' }, ` (${r.rel === null ? fmtDelta(r.d) : fmtPct(r.rel * 100)})`),
  );
}
