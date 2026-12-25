/**
 * Ansichts-Extras: Tageszeit, Straßennamen, 3D-Gebäude und Videoaufnahme — Schalter in der
 * Seitenleiste, Befehle in der Palette, Aufnahme-Anzeige in der Statusleiste.
 */
import type { Map as MapLibre } from 'maplibre-gl';
import { Buildings } from './buildings';
import { Quality, QUALITY_STEPS } from './quality';
import { DAY_LABELS, Daylight, type DayMode } from './daylight';
import type { StreetLabels } from './labels';
import type { Palette } from './palette';
import type { Panel } from './panel';
import { Recorder } from './recorder';
import type { SimView } from './simview';
import type { Store } from './store';
import { toast } from './toast';
import { button, field, h, segmented, toggle } from './ui';

export interface ViewContext {
  map: MapLibre;
  store: Store;
  panel: Panel;
  palette: Palette;
  sim: SimView;
  labels: StreetLabels;
}

export function mountViewOptions(ctx: ViewContext) {
  const { map, store, panel, palette, sim, labels } = ctx;
  const daylight = new Daylight(map, store);
  const buildings = new Buildings(map);
  const recorder = new Recorder(map);
  recorder.fileName = () => store.fileBase();
  // adaptive Qualität während der Simulation
  const quality = new Quality(map, sim, buildings);
  quality.onChange = () => panel.render();

  // Dunkelheit an Fahrzeuge und Gebäude weitergeben
  const shareDark = (d: number) => {
    for (const l of [sim.layerDown, sim.layer, sim.layerUp]) l.night = d;
    map.triggerRepaint();
    buildings.setDarkness(d);
  };
  daylight.listeners.push(shareDark);
  shareDark(daylight.darkness);

  // Uhr der Simulation steuert „Automatisch“
  const prevStats = sim.onStats;
  sim.onStats = (s) => {
    prevStats(s);
    daylight.setClock(s.clock);
  };
  const prevChange = sim.onChange;
  sim.onChange = () => {
    prevChange();
    daylight.setClock(sim.sim ? (sim.stats?.clock ?? null) : null);
  };

  buildings.onFail = () => toast('3D-Gebäude: Der Kartenserver (OpenFreeMap) antwortet nicht.', { kind: 'warn' });

  const setDay = (m: DayMode) => {
    daylight.setMode(m);
    panel.render();
  };
  const setLabels = (v: boolean) => {
    labels.setVisible(v);
    panel.render();
  };
  const setBuildings = (v: boolean) => {
    buildings.setVisible(v);
    panel.render();
  };
  const setBuildingsMode = (m: 'on' | 'auto') => {
    buildings.setMode(m);
    panel.render();
  };

  // ---- Aufnahme --------------------------------------------------------------
  const rec = h('button', { type: 'button', class: 'sb-rec', 'data-status': 'rec', hidden: true, title: 'Aufnahme beenden und speichern', onclick: () => void stopRec() });
  document.querySelector('#statusbar .sb-mid')?.append(rec);
  recorder.onTick = (s) => {
    rec.hidden = s === null;
    if (s === null) return;
    const t = `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
    rec.replaceChildren(h('i', { class: 'rec-dot' }), h('b', {}, 'Aufnahme'), h('span', {}, t), h('span', { class: 'muted' }, 'Klick beendet'));
  };
  const startRec = () => {
    if (!Recorder.supported) return void toast('Dieser Browser kann die Karte nicht als Video aufnehmen.', { kind: 'warn' });
    if (recorder.start()) toast('Aufnahme läuft. Beenden über die Statusleiste.', { kind: 'success' });
    panel.render();
  };
  const stopRec = async () => {
    const blob = await recorder.stop();
    panel.render();
    if (blob) toast(`Video gespeichert (${(blob.size / 1e6).toFixed(1).replace('.', ',')} MB).`, { kind: 'success' });
    else toast('Die Aufnahme war leer.', { kind: 'warn' });
  };

  // ---- Seitenleiste ------------------------------------------------------------
  panel.extraLook = () => [
    field(
      'Tageszeit',
      segmented(
        (Object.keys(DAY_LABELS) as DayMode[]).map((m) => ({ value: m, label: m === 'auto' ? 'Auto' : DAY_LABELS[m], title: m === 'auto' ? 'Automatisch: folgt der Uhr der Simulation' : undefined })),
        daylight.mode,
        setDay,
        'daylight',
      ),
    ),
    toggle('Straßennamen', labels.visible, setLabels, 'labels'),
    toggle('3D-Gebäude', buildings.visible, setBuildings, 'buildings'),
    buildings.visible
      ? segmented<'on' | 'auto'>(
          [
            { value: 'on', label: 'Immer', title: '3D-Gebäude immer zeigen' },
            { value: 'auto', label: 'Automatisch', title: 'Bei schwacher Bildrate während der Simulation ausblenden' },
          ],
          buildings.mode === 'auto' ? 'auto' : 'on',
          setBuildingsMode,
          'buildings-mode',
        )
      : null,
    buildings.visible ? h('p', { class: 'muted small', 'data-notice': 'buildings' }, 'Gebäude von OpenFreeMap. Rechte Maustaste oder Strg + Ziehen dreht und kippt die Ansicht.') : null,
    quality.level > 0
      ? h('p', { class: 'muted small', 'data-notice': 'quality' }, `Bildrate schwach: Darstellung vereinfacht (${QUALITY_STEPS.slice(1, quality.level + 1).join(', ')}).`)
      : null,
  ];
  panel.extraExport = () => [
    recorder.recording
      ? button('Aufnahme beenden', () => void stopRec(), { icon: 'stop', action: 'record', kind: 'danger' })
      : button('Video aufnehmen', startRec, { icon: 'video', action: 'record', title: 'Karte als WebM-Video aufnehmen, z. B. die Simulation im Zeitraffer' }),
  ];
  panel.render();

  // ---- Befehle -----------------------------------------------------------------
  palette.add(
    ...(Object.keys(DAY_LABELS) as DayMode[]).map((m) => ({
      id: `daylight-${m}`,
      label: `Tageszeit: ${DAY_LABELS[m]}`,
      group: 'Ansicht',
      icon: m === 'night' || m === 'dusk' ? 'moon' : 'sun',
      keywords: 'nacht tag abend licht laternen stimmung',
      when: () => daylight.mode !== m,
      run: () => setDay(m),
    })),
    { id: 'labels', label: 'Straßennamen ein/aus', group: 'Ansicht', icon: 'label', keywords: 'beschriftung namen', run: () => setLabels(!labels.visible) },
    { id: 'buildings', label: '3D-Gebäude ein/aus', group: 'Ansicht', icon: 'building', keywords: 'häuser 3d schräg kippen', run: () => setBuildings(!buildings.visible) },
    { id: 'record', label: 'Video aufnehmen', group: 'Export', icon: 'video', keywords: 'zeitraffer film webm', when: () => !recorder.recording, run: startRec },
    { id: 'record-stop', label: 'Aufnahme beenden und speichern', group: 'Export', icon: 'stop', when: () => recorder.recording, run: () => void stopRec() },
  );

  return { daylight, buildings, recorder, quality };
}
