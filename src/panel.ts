/** Inspektor (rechte Seitenleiste): zeigt je nach Auswahl Projekt, Straße oder Kreuzung. */
import type { Map as MapLibre } from 'maplibre-gl';
import { LngLatBounds } from 'maplibre-gl';
import { stripColor } from './decor';
import type { Editor } from './editor';
import { exportSvg } from './export';
import { addTurnLane, approachesAt, type Approach } from './lanes';
import { BASEMAPS, exportPng, exportSize, setBasemap, setDesignOpacity, setTunnelsVisible, tunnelsVisible, type Basemap } from './map';
import {
  CONTROL_LABELS,
  CROSSING_LABELS,
  END_CAP_LABELS,
  KIND_LABELS,
  ROLE_LABELS,
  STRIP_TYPES,
  STRUCTURE_LABELS,
  normStructure,
  structureOf,
  armRuleOf,
  controlOf,
  defaultJunction,
  FAHRWEG_RULE_LABELS,
  makeStrip,
  presetProfile,
  reverseProfile,
  type ArmRole,
  type Control,
  type Crossing,
  type EndCap,
  type FahrwegRule,
  type JunctionKind,
  type JunctionSettings,
  type MarkingStyle,
  type EndRole,
  type Road,
  type RoadClass,
  type StripType,
  type StructureKind,
} from './model';
import { buildNetwork } from './network';
import { armsAt, corridorLength, detachEnd, endCapOf, filtersIn, liftCrossings, removeCorridor, removeEvent, setCorridorFilter, setCorridorProps, setEndRole, setEventProfile, setNodeCap, setSectionFilter, setStructure, type End, type Net } from './core/net';
import { CLASS_FLOW, DEAD_END_FLOW, END_WHY_LABELS, ROAD_CLASSES, ROAD_CLASS_LABELS, endRoleOf, estimateRoadClass, nearBoxEdge, peakFromDtv } from './simdemand';
import { areaOf, setClusterJunction } from './core/cluster';
import { projectsGroup } from './projects';
import { lookControls } from './mapstyle';
import { presetPicker } from './presets';
import type { SimStats } from './sim';
import { showSimStats, signalGroup, simPanel } from './simpanel';
import type { SimView } from './simview';
import { roadCompareLine, variantsPanel } from './variantpanel';
import type { VariantView } from './variantview';
import { downloadSumo, sumoFiles } from './sumo';
import type { Built } from './render';
import type { JunctionInfo } from './junction';
import type { Store } from './store';
import { TYPE_OPTIONS, profileBar, stripDetails } from './stripeditor';
import { toast } from './toast';
import { button, chip, field, fmtM, foldGroup, group, h, icon, segmented, select, slider, toggle, val } from './ui';

const totalWidth = (r: Road) => r.profile.reduce((s, x) => s + x.width, 0);
/** Straßenliste: so viele Einträge ohne Aufklappen */
const ROAD_LIST_MAX = 200;

export class Panel {
  private basemap: Basemap;
  private exportScale = 2;
  private updateExportInfo = () => {};
  private opacity = 1;
  /** Straßenliste ungekürzt zeigen */
  private allRoads = false;
  /** Hintergründe, deren Server keine Kacheln liefert (gesetzt von main) */
  basemapFailed = new Set<string>();
  /** Feld, das zuletzt einen Undo-Punkt gesetzt hat — Tippen in dasselbe Feld = ein Schritt */
  private lastEditKey = '';
  /** zählt hoch, sobald etwas anderes geändert wurde: dann beginnt ein neuer Schritt */
  private editSession = 0;
  /** Verkehrssimulation (gesetzt von main) */
  sim: SimView | null = null;
  /** Varianten vergleichen (gesetzt von main) */
  variants: VariantView | null = null;
  /** Andock-Bereich oben links (gesetzt von main) */
  dock: { show: (el: HTMLElement) => void; close: () => void; refresh?: () => void } = { show: () => {}, close: () => {} };
  /** wird nach jedem Neuaufbau aufgerufen (z. B. für die Werkzeugleiste) */
  onRender = () => {};
  /** weitere Bedienelemente unter „Darstellung“ bzw. „Export“ (gesetzt von main) */
  extraLook: () => (Node | null)[] = () => [];
  extraExport: () => (Node | null)[] = () => [];

  constructor(
    private root: HTMLElement,
    private map: MapLibre,
    private store: Store,
    private editor: Editor,
    private getBuilt: () => Built,
  ) {
    this.basemap = (store.project.basemap as Basemap) ?? 'sat';
    map.on('moveend', () => this.updateExportInfo());
    store.on((reason, source) => {
      if (source === this) return;
      this.lastEditKey = '';
      this.editSession++;
      if (source === 'project') (this.basemap = (store.project.basemap as Basemap) ?? 'sat'), (this.allRoads = false);
      if (reason !== 'geometry') this.render();
    });
    store.onLibrary(() => this.render());
    editor.onChange = () => {
      this.lastEditKey = '';
      this.editSession++;
      this.render();
    };
    this.render();
  }

  /** Änderung am Netz; Tippen in dasselbe Feld ergibt einen Rückgängig-Schritt */
  private edit(key: string, fn: (net: Net) => void, reason: 'props' | 'structure' = 'props') {
    if (key !== this.lastEditKey || reason === 'structure') this.editSession++;
    this.lastEditKey = reason === 'structure' ? '' : key;
    this.store.edit(fn, { reason, source: reason === 'structure' ? undefined : this, merge: `panel:${key}#${this.editSession}` });
  }
  private change = (fn: (net: Net) => void) => this.edit('change', fn, 'structure');

  render() {
    const road = this.store.road(this.editor.selectedId);
    const node = this.editor.selectedNode && this.store.project.net.nodes[this.editor.selectedNode] ? this.editor.selectedNode : null;
    const scroll = this.root.scrollTop;
    const parts: (Node | null)[] = road ? this.roadView(road) : node ? this.nodeView(node) : this.projectView();
    this.root.replaceChildren(...parts.filter((x): x is Node => !!x));
    this.root.scrollTop = scroll;
    this.onRender();
  }

  private back() {
    return h('button', { class: 'back', title: 'Zur Projektübersicht', onclick: () => this.editor.select(null) }, icon('left', 14), 'Projekt');
  }

  // ---- Projekt (nichts ausgewählt) -------------------------------------------

  private projectView(): (Node | null)[] {
    const p = this.store.project;
    const style = p.markingStyle ?? 'de';
    return [
      h(
        'header',
        { class: 'inspector-head' },
        h('div', { class: 'kicker' }, 'Projekt'),
        h('input', { class: 'title-input', value: p.name, oninput: (e) => this.edit('project-name', () => this.store.setField('name', val(e))) }),
      ),
      group(
        `Straßen · ${p.roads.length}`,
        p.roads.length
          ? h(
              'ul',
              { class: 'list' },
              ...(this.allRoads ? p.roads : p.roads.slice(0, ROAD_LIST_MAX)).map((r) =>
                h(
                  'li',
                  {
                    onclick: () => {
                      this.editor.select(r.id);
                      this.zoomTo(r);
                    },
                  },
                  h('span', {}, r.name, ...(r.structures?.length ? [h('span', { class: 'muted small' }, ` · ${[...new Set(r.structures.map((x) => STRUCTURE_LABELS[x.kind]))].join(', ')}`)] : [])),
                  h('span', { class: 'muted' }, fmtM(totalWidth(r))),
                ),
              ),
            )
          : h('p', { class: 'muted small' }, 'Noch keine Straßen. Im Dock unten zeichnen (D) oder Bestand übernehmen (B).'),
        !this.allRoads && p.roads.length > ROAD_LIST_MAX
          ? button(`Alle ${p.roads.length.toLocaleString('de-DE')} Straßen anzeigen`, () => ((this.allRoads = true), this.render()), { kind: 'ghost', action: 'roads-all' })
          : null,
      ),
      foldGroup(
        'look',
        'Darstellung',
        true,
        field(
          'Hintergrund',
          select(
            [...Object.entries(BASEMAPS).map(([value, b]) => ({ value, label: b.label })), { value: 'none', label: 'Kein Hintergrund' }],
            this.basemap as string,
            (v) => {
              this.basemap = v as Basemap;
              setBasemap(this.map, this.basemap);
              p.basemap = this.basemap;
              this.store.scheduleSave();
              // Hinweis und Regler neu aufbauen
              this.render();
            },
            'basemap',
          ),
        ),
        this.basemapFailed.has(this.basemap)
          ? h(
              'p',
              { class: 'muted small', 'data-notice': 'basemap' },
              `${BASEMAPS[this.basemap as keyof typeof BASEMAPS].label}: Der Server liefert gerade keine Bilder. Darunter wird das weltweite Luftbild gezeigt.`,
            )
          : null,
        field(
          'Markierung',
          segmented(
            [
              { value: 'de', label: 'Deutschland' },
              { value: 'us', label: 'USA' },
            ],
            style,
            (v) => this.edit('style', () => this.store.setField('markingStyle', v as MarkingStyle), 'structure'),
          ),
        ),
        field(
          'Vorher / Nachher',
          slider(
            this.opacity,
            0,
            1,
            0.05,
            (v) => {
              this.opacity = v;
              setDesignOpacity(this.map, v);
            },
            (v) => `${Math.round(v * 100)} %`,
          ),
        ),
        this.basemap !== 'none' ? lookControls(this.map) : null,
        toggle('Verkehr zeigen', !!p.traffic, (v) => this.edit('traffic', () => this.store.setField('traffic', v || undefined), 'structure'), 'traffic'),
        toggle('Tunnel zeigen', tunnelsVisible(this.map), (v) => setTunnelsVisible(this.map, v), 'tunnels'),
        ...this.extraLook(),
      ),
      this.simGroup(),
      this.variants ? variantsPanel(this.variants) : null,
      this.exportGroup(),
      projectsGroup(this.store, this.map, this.editor),
      foldGroup(
        'keys',
        'Tastenkürzel',
        false,
        h(
          'dl',
          { class: 'keys' },
          ...[
            ['Strg+K', 'Befehle und Ortssuche'],
            ['P', 'Seitenleiste ein/aus'],
            ['V', 'Auswählen'],
            ['D', 'Straße zeichnen'],
            ['S', 'Ausgewählte Straße teilen'],
            ['K', 'Kurve mit festem Radius'],
            ['R', 'Kreisverkehr auf eine Kreuzung aufziehen'],
            ['A', 'Abschnitt entlang einer Straße ziehen'],
            ['B', 'Bestand aus OpenStreetMap übernehmen'],
            ['M', 'Strecke und Fläche messen'],
            ['Mittlere Maustaste', 'Karte verschieben'],
            ['G', 'Fang an/aus'],
            ['Alt', 'Fang für einen Punkt umkehren'],
            ['Rechtsklick', 'Punkt löschen'],
            ['Entf', 'Straße löschen'],
            ['Strg+Z / Strg+Y', 'Rückgängig / Wiederholen'],
          ].flatMap(([k, v]) => [h('dt', {}, h('kbd', {}, k)), h('dd', {}, v)]),
        ),
      ),
    ];
  }

  private simGroup() {
    return this.sim ? simPanel(this.sim, this.store, this.getBuilt) : null;
  }

  /** Kennzahlen aktualisieren, ohne die Seitenleiste neu aufzubauen */
  showStats(_s: SimStats) {
    if (this.sim) showSimStats(this.sim);
  }

  private exportGroup() {
    const name = this.fileName();
    const info = h('p', { class: 'muted small' });
    const update = () => {
      const { width, height, effective } = exportSize(this.map, this.exportScale);
      const lat = (this.map.getCenter().lat * Math.PI) / 180;
      const mpp = (40075016.686 * Math.cos(lat)) / (512 * 2 ** this.map.getZoom()) / effective;
      info.textContent = `${width} × ${height} px · ${(mpp * 100).toFixed(1).replace('.', ',')} cm pro Pixel`;
    };
    update();
    this.updateExportInfo = update;
    const label = h('span', {}, 'Ausschnitt als PNG');
    const png = button(
      label,
      async () => {
        png.disabled = true;
        label.textContent = 'Wird gerendert …';
        try {
          await exportPng(this.map, `${name}.png`, this.exportScale, (p) => (label.textContent = `Wird gerendert … ${Math.round(p * 100)} %`), this.basemapFailed);
        } catch (err) {
          toast(`Export fehlgeschlagen: ${err}`, { kind: 'error' });
        } finally {
          png.disabled = false;
          label.textContent = 'Ausschnitt als PNG';
        }
      },
      { icon: 'image', action: 'export-png' },
    );
    return foldGroup(
      'export',
      'Export',
      false,
      field(
        'Auflösung',
        segmented(
          [1, 2, 4, 8].map((s) => ({ value: s, label: `${s}×` })),
          this.exportScale,
          (v) => {
            this.exportScale = v;
            this.render();
          },
          'export-scale',
        ),
      ),
      info,
      h(
        'div',
        { class: 'row' },
        png,
        button(
          'Netz als SVG',
          () => {
            const b = this.getBuilt();
            if (!exportSvg(b.surfaces, b.markings, b.decor, `${name}.svg`, { tunnels: tunnelsVisible(this.map) })) toast('Noch keine Straßen vorhanden.', { kind: 'warn' });
          },
          { icon: 'layers', action: 'export-svg', title: 'Ganzes Netz als Vektorgrafik (1 Einheit = 1 m)' },
        ),
      ),
      button(
        'Für SUMO exportieren',
        () => {
          const net = buildNetwork(this.store.project, this.getBuilt().junctions);
          if (!net.edges.length) return void toast('Noch keine befahrbaren Straßen vorhanden.', { kind: 'warn' });
          downloadSumo(sumoFiles(net, name), name);
        },
        { icon: 'file', action: 'export-sumo', title: 'Knoten, Kanten, Spurverbindungen und Konfiguration für netconvert (SUMO)' },
      ),
      h('p', { class: 'muted small' }, 'Netz erzeugen mit: netconvert -c ', h('code', {}, `${name}.netccfg`)),
      ...this.extraExport(),
    );
  }

  // ---- Straße ----------------------------------------------------------------

  private roadView(road: Road): Node[] {
    const count = (road.sections?.length ?? 0) + 1;
    const sec = Math.min(this.editor.selectedSection, count - 1);
    const id = road.id;
    const k = this.store.eventOf(id, sec);
    // Querschnitt des Netzes (wird in edit/change direkt bearbeitet)
    const profile = this.store.project.net.corridors[id].cross[k].profile;
    const selected = profile.find((s) => s.id === this.editor.selectedStrip)?.id ?? null;
    const selectStrip = (sid: string | null) => this.editor.selectStrip(sid);
    const touch = (fn: () => void) => this.change(() => (this.store.touchCorridor(id), fn()));

    return [
      h(
        'header',
        { class: 'inspector-head' },
        h('div', { class: 'kicker' }, this.back(), h('span', {}, 'Straße')),
        h('input', { class: 'title-input', value: road.name, oninput: (e) => this.edit(`name-${id}`, (net) => setCorridorProps(net, id, { name: val(e) })) }),
        h(
          'div',
          { class: 'head-actions' },
          button('Zoomen', () => this.zoomTo(road), { icon: 'focus', kind: 'ghost' }),
          button('Richtung drehen', () => this.change((net) => setEventProfile(net, id, k, reverseProfile(profile))), {
            icon: 'swap',
            title: 'Alle Fahrtrichtungen umkehren (spiegelt den Querschnitt)',
            kind: 'ghost',
            action: 'reverse',
          }),
          button(null, () => this.deleteRoad(road), { icon: 'trash', title: 'Straße löschen', kind: 'danger' }),
        ),
      ),
      ...[this.junctionLinks(id)].filter((x): x is HTMLElement => !!x),
      group(
        'Abschnitte',
        h(
          'div',
          { class: 'row' },
          segmented(
            Array.from({ length: count }, (_, k) => ({ value: k, label: String(k + 1), title: `Abschnitt ${k + 1}` })),
            sec,
            (k) => this.editor.select(road.id, k),
            'sections',
          ),
          button('Teilen', () => this.editor.setMode(this.editor.mode === 'split' ? 'select' : 'split'), {
            icon: 'split',
            active: this.editor.mode === 'split',
            title: 'Danach auf die Straße klicken: dort beginnt ein neuer Abschnitt',
            action: 'split',
          }),
          sec > 0
            ? button(
                null,
                () =>
                  this.change((net) => {
                    removeEvent(net, id, k);
                    this.editor.selectedSection = sec - 1;
                  }),
                { icon: 'trash', title: 'Abschnitt entfernen', kind: 'ghost' },
              )
            : null,
        ),
      ),
      this.filterGroup(road, sec, k, count),
      this.structureGroup(road, sec, k, count),
      group(
        'Querschnitt',
        button(
          'Vorlage anwenden …',
          () =>
            this.dock.show(
              presetPicker(
                `Vorlage für ${road.name}${count > 1 ? `, Abschnitt ${sec + 1}` : ''}`,
                null,
                (i) => {
                  this.change((net) => setEventProfile(net, id, k, presetProfile(i)));
                  this.dock.close();
                },
                () => this.dock.close(),
              ),
            ),
          { icon: 'layers', action: 'preset' },
        ),
        profileBar(profile, selected, (id) => selectStrip(id === selected ? null : id)),
        h(
          'ul',
          { class: 'strips' },
          ...profile.map((s, i) =>
            h(
              'li',
              { class: s.id === selected ? 'open' : '' },
              h(
                'button',
                { class: 'strip-head', onclick: () => selectStrip(s.id === selected ? null : s.id) },
                chip(stripColor(s)),
                h('span', { class: 'name' }, STRIP_TYPES[s.type].label),
                STRIP_TYPES[s.type].directional ? icon(s.dir === 1 ? 'up' : 'down', 13) : h('span', {}),
                h('span', { class: 'muted' }, fmtM(s.width)),
              ),
              s.id === selected ? stripDetails({ profile, index: i, change: touch, selectStrip }) : null,
            ),
          ),
        ),
        select(
          [{ value: '', label: 'Streifen hinzufügen …' }, ...TYPE_OPTIONS] as { value: StripType | ''; label: string }[],
          '',
          (t) => {
            if (!t) return;
            const n = makeStrip(t);
            touch(() => profile.splice(Math.floor(profile.length / 2), 0, n));
            selectStrip(n.id);
          },
          'add-strip',
        ),
        toggle('Kurven glätten', road.smooth, (v) => this.change((net) => setCorridorProps(net, id, { smooth: v }))),
        field(
          'Höchstgeschwindigkeit',
          select(
            [{ value: '', label: 'Ohne Schild' }, ...[10, 20, 30, 40, 50, 60, 70, 80, 100].map((v) => ({ value: String(v), label: `${v} km/h` }))],
            road.speed ? String(road.speed) : '',
            (v) => this.change((net) => setCorridorProps(net, id, { speed: v ? +v : undefined })),
            'speed',
          ),
        ),
      ),
      ...this.capGroup(road),
      this.trafficGroup(road),
    ];
  }

  /** Form freier Enden (Sackgasse) */
  private capGroup(road: Road): Node[] {
    const net = this.store.project.net;
    const c = net.corridors[road.id];
    const last = road.points.length - 2;
    const free = (['a', 'b'] as const).filter((e) => c && armsAt(net, c[e]).length === 1 && !structureOf(road, e === 'a' ? 0 : last));
    if (!free.length) return [];
    const opts = (Object.keys(END_CAP_LABELS) as EndCap[]).map((v) => ({ value: v, label: v === 'turn' ? 'Wende' : END_CAP_LABELS[v], title: END_CAP_LABELS[v] }));
    return [
      group(
        'Enden',
        ...free.map((e) =>
          field(e === 'a' ? 'Anfang' : 'Ende', segmented(opts, endCapOf(net, c.id, e), (v) => this.change((n) => setNodeCap(n, c[e], v)), `cap-${e}`)),
        ),
      ),
    ];
  }

  /** Durchfahrtsperre für Kfz (Modalfilter): Abschnitt oder ganze Straße */
  private filterGroup(road: Road, sec: number, k: number, count: number) {
    const id = road.id;
    const c = this.store.project.net.corridors[id];
    const here = filtersIn(c, k).length > 0;
    const all = c.filters?.length ?? 0;
    return group(
      'Durchfahrt',
      toggle(count > 1 ? `Abschnitt ${sec + 1} für Kfz sperren` : 'Für Kfz sperren (Poller)', here, (v) => this.change((net) => setSectionFilter(net, id, k, v)), 'filter-section'),
      count > 1 ? toggle('Ganze Straße für Kfz sperren', all > 0 && c.cross.every((_, j) => filtersIn(c, j).length > 0), (v) => this.change((net) => setCorridorFilter(net, id, v)), 'filter-road') : null,
      h('div', { class: 'hint muted small' }, all ? `Rad- und Fußverkehr frei. Die Simulation leitet Kfz um${count > 1 ? ` · Poller in ${new Set(c.cross.flatMap((_, j) => (filtersIn(c, j).length ? [j] : []))).size} von ${count} Abschnitten` : ''}.` : 'Modalfilter: Kfz kommen nicht durch, Rad- und Fußverkehr schon.'),
      this.variants ? roadCompareLine(this.variants, id) : null,
    );
  }

  /**
   * Verkehr: Straßenart (Grundlage der geschätzten Nachfrage), DTV falls vorhanden, und je offenem
   * Ende Zufahrt oder Sackgasse.
   */
  private trafficGroup(road: Road) {
    const id = road.id;
    const net = this.store.project.net;
    const c = net.corridors[id];
    const est = estimateRoadClass(c.cross.map((e) => e.profile), c.speed);
    const cls = c.cls ?? est;
    const fmt = (n: number) => Math.round(n).toLocaleString('de-DE');
    const oneway = new Set(c.cross[0].profile.filter((x) => x.type === 'drive').map((x) => x.dir)).size === 1;
    const hint = c.dtv
      ? `DTV ${fmt(c.dtv)} → ${fmt(peakFromDtv(c.dtv, oneway))} Kfz/h je Richtung zur Spitzenstunde (gemessen${c.svz ? `: SVZ 2024, Zählstelle ${c.svz}` : ''})`
      : `${CLASS_FLOW[cls]} Kfz/h je Fahrstreifen und Richtung zur Spitzenstunde (${c.cls ? 'festgelegt' : 'geschätzt aus dem Querschnitt'})`;
    // Rand des Netzes für ältere Importe ohne Markierung
    let box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const n of Object.values(net.nodes)) box = [Math.min(box[0], n.pos[0]), Math.min(box[1], n.pos[1]), Math.max(box[2], n.pos[0]), Math.max(box[3], n.pos[1])];
    const k = 111320 * Math.cos((((box[1] + box[3]) / 2) * Math.PI) / 180);
    const local = (q: [number, number]): [number, number] => [(q[0] - box[0]) * k, (q[1] - box[1]) * 111320];
    const mbox: [number, number, number, number] = [0, 0, ...local([box[2], box[3]])];
    const fromOsm = !!c.osm?.length;
    const ends = (['a', 'b'] as End[])
      .filter((end) => armsAt(net, c[end]).length === 1)
      .map((end) => {
        const n = net.nodes[c[end]];
        const r = endRoleOf({ user: n.role, cut: n.cut, osmNode: !!n.osm, fromOsm, cls, nearEdge: nearBoxEdge(local(n.pos), mbox) });
        const flow = r.role === 'dead' ? `${DEAD_END_FLOW[cls]} Kfz/h Anliegerverkehr` : 'volle Zufahrt';
        return field(
          end === 'a' ? 'Anfang' : 'Ende',
          h(
            'div',
            { class: 'row' },
            segmented<EndRole>(
              [
                { value: 'entry', label: 'Zufahrt', title: 'Offenes Netzende: Verkehr fährt hier ein und aus' },
                { value: 'dead', label: 'Sackgasse', title: 'Weg endet: nur wenig Anliegerverkehr' },
              ],
              r.role,
              (v) => this.change((net) => setEndRole(net, c[end], v)),
              `end-role-${end}`,
            ),
            n.role ? button('Automatisch', () => this.change((net) => setEndRole(net, c[end], undefined)), { kind: 'ghost', action: `end-auto-${end}` }) : null,
          ),
          `${END_WHY_LABELS[r.why]} · ${flow}`,
        );
      });
    return group(
      'Verkehr',
      field(
        'Straßenart',
        select<RoadClass | ''>(
          [{ value: '', label: `Automatisch: ${ROAD_CLASS_LABELS[est]}` }, ...ROAD_CLASSES.map((x) => ({ value: x, label: ROAD_CLASS_LABELS[x] }))],
          c.cls ?? '',
          (v) => this.change((net) => setCorridorProps(net, id, { cls: v || undefined })),
          'road-class',
        ),
        hint,
      ),
      ...ends,
    );
  }

  /**
   * Bauwerk des gewählten Abschnitts: ebenerdig, Brücke oder Tunnel samt Ebene. Endet das Bauwerk an
   * einer Kreuzung, wird sie aufgelöst — die Straßen kreuzen dann ohne Knoten.
   */
  private structureGroup(road: Road, sec: number, k: number, count: number) {
    const id = road.id;
    const c = this.store.project.net.corridors[id];
    const at0 = c.cross[k].at, at1 = c.cross[k + 1]?.at ?? 1;
    const L = corridorLength(this.store.project.net, c);
    const inRange = (c.structures ?? []).filter((x) => x.to > at0 + 1e-6 && x.from < at1 - 1e-6);
    // genau ein Bauwerk im Abschnitt (ganz oder teilweise): dessen Art und Ebene
    const one = inRange.length === 1 ? inRange[0] : null;
    const partial = !!one && (one.from > at0 + 1e-6 || one.to < at1 - 1e-6);
    const cur: StructureKind | 'ground' | '' = one ? one.kind : inRange.length ? '' : 'ground';
    const apply = (kind: StructureKind | 'ground', layer?: number, range: [number, number] = [at0, at1]) =>
      this.change((net) => {
        setStructure(net, id, range[0], range[1], kind === 'ground' ? null : normStructure({ kind, layer }));
        if (liftCrossings(net, id).length) toast('Kreuzung aufgelöst: die Straßen kreuzen jetzt ohne Knoten', { kind: 'success' });
      });
    const layers = one && one.kind !== 'covered' ? (one.kind === 'bridge' ? [1, 2, 3] : [-1, -2, -3]) : [];
    const label = (kind: StructureKind | 'ground') => (kind === 'ground' ? 'Gelände' : STRUCTURE_LABELS[kind]);
    const summary = (c.structures ?? []).map((x) => `${STRUCTURE_LABELS[x.kind]} ${Math.round(x.from * L)}–${Math.round(x.to * L)} m${x.layer ? ` · Ebene ${x.layer}` : ''}`);
    return group(
      'Bauwerk',
      segmented<string>(
        [
          { value: 'ground', label: 'Gelände', title: 'Ebenerdig: kreuzende Straßen werden verbunden' },
          { value: 'bridge', label: 'Brücke', title: 'Über anderen Straßen, ohne Knoten' },
          { value: 'tunnel', label: 'Tunnel', title: 'Unter anderen Straßen, ohne Knoten' },
          { value: 'covered', label: 'Dach', title: 'Überdacht: ebenerdig mit Dach (Durchfahrt, Galerie)' },
        ],
        cur,
        (v) => apply(v as StructureKind | 'ground'),
        'structure',
      ),
      layers.length
        ? field(
            'Ebene',
            segmented(
              layers.map((l) => ({ value: l, label: String(l) })),
              one!.layer,
              (l) => apply(one!.kind, l, [one!.from, one!.to]),
              'structure-layer',
            ),
          )
        : null,
      partial
        ? button(`${label(one!.kind)} auf den ganzen Abschnitt`, () => apply(one!.kind, one!.layer), { kind: 'ghost', action: 'structure-section' })
        : null,
      count > 1 && cur !== '' && !partial
        ? button(`${label(cur as StructureKind | 'ground')} für die ganze Straße`, () => apply(cur as StructureKind | 'ground', one?.layer, [0, 1]), { kind: 'ghost', action: 'structure-all' })
        : null,
      summary.length ? h('p', { class: 'muted small', 'data-info': 'structures' }, summary.join(' · ')) : null,
    );
  }

  // ---- Kreuzung --------------------------------------------------------------

  private nodeView(key: string): (Node | null)[] {
    // Kreuzungsbereich aus mehreren Knoten: Einstellungen gelten für alle
    const info = this.getBuilt().junctions?.get(key);
    const net0 = this.store.project.net;
    const { members, settings } = areaOf(net0, key, info);
    const st: JunctionSettings = { ...defaultJunction(), ...structuredClone(settings) };
    const set = (patch: Partial<JunctionSettings>) => this.change((net) => setClusterJunction(net, members, { ...st, ...patch }));
    const rb = st.kind !== 'cross';
    const control = controlOf(st);
    const outer = info ? new Set(info.arms.map((a) => a.armId)) : null;
    // wirksame Regelung je Arm (aus der Darstellung)
    const ruleAt = new Map(info?.arms.map((a) => [a.armId, a.rule ?? 'rbl']) ?? []);
    const anl = info?.anlage;
    const anySignal = !!anl || control === 'signals' || Object.values(st.roles ?? {}).includes('signal');
    const arms = members.flatMap((m) => approachesAt(net0, m)).filter((a) => !outer || outer.has(a.armId));
    const laneEdit = this.editor.laneEdit;
    const crossingOptions = Object.entries(CROSSING_LABELS).map(([value, label]) => ({ value: value as Crossing, label }));

    return [
      h(
        'header',
        { class: 'inspector-head' },
        h('div', { class: 'kicker' }, this.back(), h('span', {}, members.length > 1 ? `Kreuzungsbereich · ${members.length} Knoten` : 'Knotenpunkt')),
        h('div', { class: 'title' }, KIND_LABELS[st.kind]),
        h('div', { class: 'muted small' }, [...new Set(arms.map((a) => a.name))].join(' · ')),
      ),
      group(
        'Bauform',
        segmented(
          (Object.keys(KIND_LABELS) as JunctionKind[]).map((k) => ({ value: k, label: KIND_LABELS[k] })),
          st.kind,
          (k) => set({ kind: k, ...(k === 'mini' ? { rbRadius: 9, rbLane: 6 } : k === 'roundabout' && st.kind === 'mini' ? { rbRadius: 15, rbLane: 6.5 } : {}) }),
          'kind',
        ),
        ...(rb
          ? [
              field('Außenradius', slider(st.rbRadius, st.kind === 'mini' ? 6 : 10, 40, 0.5, (v) => set({ rbRadius: v }))),
              field('Kreisfahrbahn', slider(st.rbLane, 4, 12, 0.25, (v) => set({ rbLane: v }))),
              field('Ein- und Ausfahrt', slider(st.radius, 3, 20, 0.5, (v) => set({ radius: v }))),
              st.kind === 'roundabout'
                ? field(
                    'Fahrstreifen im Kreis',
                    segmented(
                      [
                        { value: 1, label: 'Einer' },
                        { value: 2, label: 'Zwei' },
                      ],
                      st.rbLanes ?? 1,
                      (n) => set({ rbLanes: n as 1 | 2, ...(n === 2 && st.rbLane < 8 ? { rbLane: 9 } : {}) }),
                    ),
                  )
                : null,
            ]
          : [field('Eckradius', slider(st.radius, 1, 20, 0.5, (v) => set({ radius: v, radiusByClass: undefined })))]),
      ),
      rb
        ? null
        : group(
            'Regelung',
            field(
              'Vorbelegung',
              select(
                Object.entries(CONTROL_LABELS).map(([value, label]) => ({ value: value as Control, label })),
                control,
                // Vorbelegung setzt die Arme zurück
                (v) => set({ control: v, stopLines: v !== 'none', roles: undefined }),
                'control',
              ),
              'Gilt für alle Zufahrten; einzelne Zufahrten unten abweichend.',
            ),
          ),
      rb ? null : this.fahrwegGroup(key, info),
      rb ? null : this.anlageGroup(key, info),
      !rb && anySignal && this.sim ? signalGroup(this.sim, this.store, this.getBuilt, anl?.key ?? info?.key ?? key) : null,
      group(
        'Zufahrten',
        field('Querung (alle)', select(crossingOptions, st.crossing, (v) => set({ crossing: v }), 'crossing')),
        h(
          'div',
          { class: 'arms' },
          ...arms.map((x) =>
            h(
              'div',
              { class: 'arm', 'data-arm': x.label },
              h('div', { class: 'arm-name' }, x.label),
              h(
                'div',
                { class: 'arm-controls' },
                !rb
                  ? select(
                      [
                        { value: '', label: `Wie Knoten: ${ROLE_LABELS[ruleAt.get(x.armId) && !st.roles?.[x.armId] ? ruleAt.get(x.armId)! : armRuleOf({ ...st, roles: undefined }, x.armId, false)]}` },
                        ...Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label })),
                      ],
                      st.roles?.[x.armId] ?? '',
                      (v) => {
                        const roles = { ...st.roles };
                        if (v) roles[x.armId] = v as ArmRole;
                        else delete roles[x.armId];
                        set({ roles });
                      },
                      'role',
                    )
                  : null,
                select(
                  [{ value: '', label: 'Querung wie alle' }, ...crossingOptions] as { value: Crossing | ''; label: string }[],
                  st.armCrossing?.[x.armId] ?? '',
                  (v) => {
                    const armCrossing = { ...st.armCrossing };
                    if (v) armCrossing[x.armId] = v;
                    else delete armCrossing[x.armId];
                    set({ armCrossing });
                  },
                  'arm-crossing',
                ),
              ),
              rb
                ? null
                : h(
                    'div',
                    { class: 'arm-controls' },
                    button('Linksabbieger', () => this.turnLane(x, 'left'), { icon: 'plus', kind: 'ghost', action: 'turn-left', title: 'Abbiegespur (50 m) mit Verziehung anlegen' }),
                    button('Rechtsabbieger', () => this.turnLane(x, 'right'), { icon: 'plus', kind: 'ghost', action: 'turn-right' }),
                  ),
            ),
          ),
        ),
        rb ? null : toggle('Radfurt über die Kreuzung', st.bikeCrossing, (v) => set({ bikeCrossing: v })),
        rb ? null : toggle('Abbiegeleitlinien zeichnen', !!st.guides, (v) => set({ guides: v })),
      ),
      rb
        ? null
        : group(
            'Spurverbindungen',
            h(
              'p',
              { class: 'muted small' },
              laneEdit
                ? 'Zufahrt (grün) anklicken, dann Ausfahrten (rot) an- oder abwählen. Orange: links · Blau: geradeaus · Violett: rechts.'
                : 'Werden automatisch aus Spuren und Pfeilen abgeleitet und lassen sich einzeln festlegen.',
            ),
            h(
              'div',
              { class: 'row' },
              button(
                laneEdit ? 'Fertig' : 'Bearbeiten',
                () => {
                  this.editor.laneEdit = !laneEdit;
                  this.editor.selectedLane = null;
                  this.editor.refreshOverlays();
                  this.render();
                  // Kartenfenster zeigt denselben Zustand
                  this.dock.refresh?.();
                },
                { icon: 'lanes', kind: laneEdit ? 'primary' : undefined, action: 'lane-edit' },
              ),
              button('Zurücksetzen', () => set({ connections: undefined }), {
                kind: 'ghost',
                disabled: !st.connections || !Object.keys(st.connections).length,
                title: 'Festgelegte Verbindungen löschen',
              }),
            ),
          ),
      group(
        null,
        h(
          'div',
          { class: 'row' },
          button('Knoten lösen', () => this.detachNode(key), {
            kind: 'ghost',
            title: 'Straßenenden voneinander trennen (Alt beim Ziehen eines Punkts löst nur eine Straße)',
            action: 'detach',
          }),
          button('Standard wiederherstellen', () => this.change((net) => setClusterJunction(net, members, undefined)), { kind: 'ghost' }),
        ),
      ),
    ];
  }

  /**
   * Kreuzungen an den Enden der Straße (Kreuzungsanlage, Bereich oder Fahrweg-Kreuzung): ein Klick
   * in die Kreuzungsfläche trifft oft ein inneres Straßenstück — von hier geht es zur Kreuzung.
   */
  private junctionLinks(id: string): HTMLElement | null {
    const c = this.store.project.net.corridors[id];
    const built = this.getBuilt();
    if (!c) return null;
    const seen = new Set<string>();
    const links: HTMLElement[] = [];
    for (const n of [c.a, c.b]) {
      const info = built.junctions?.get(n);
      if (!info || info.arms.length < 3) continue;
      const key = info.fahrweg?.key ?? info.anlage?.key ?? info.key;
      if (seen.has(key)) continue;
      seen.add(key);
      const names = [...new Set(info.arms.map((a) => this.store.project.roads.find((r) => r.id === a.roadId)?.name).filter((x): x is string => !!x))].slice(0, 3).join(' / ');
      const label = info.fahrweg ? 'Fahrweg-Kreuzung bearbeiten' : info.anlage || info.nodes.length > 1 ? 'Kreuzungsanlage bearbeiten' : 'Kreuzung bearbeiten';
      links.push(button(label, () => this.editor.selectNode(n), { kind: 'ghost', action: 'road-junction', title: names }));
    }
    return links.length ? h('div', { class: 'row', 'data-info': 'road-junctions' }, ...links) : null;
  }

  /**
   * Fahrweg-Kreuzung (Prototyp): Darstellung aus den Fahrwegen ein/aus, Kreuzung ohne Ampel,
   * Regelung je Fahrbeziehung, Zurücksetzen. Ziehen der Fahrwege und Haltlinien in der Karte.
   */
  private fahrwegGroup(key: string, info: JunctionInfo | undefined): HTMLElement | null {
    if (!info) return null;
    const fw = info.fahrweg;
    const nodes = fw?.nodes ?? info.anlage?.nodes ?? info.nodes;
    const fs = this.editor.fahrwegSettings(nodes);
    const ruleOptions = (auto: FahrwegRule) => [
      { value: '', label: `${FAHRWEG_RULE_LABELS[auto]} (automatisch)` },
      ...(Object.entries(FAHRWEG_RULE_LABELS) as [FahrwegRule, string][]).map(([value, label]) => ({ value, label })),
    ];
    return group(
      'Fahrwege (Prototyp)',
      toggle('Fahrwege zeichnen', !!fw, (v) => this.editor.enableFahrweg(key, v), 'fahrweg-on'),
      fw
        ? toggle(
            'Kreuzung ohne Ampel',
            !!fs?.noSignals,
            (v) =>
              this.editor.editFahrweg(fw.nodes, (x) => {
                if (v) x.noSignals = true;
                else delete x.noSignals;
              }),
            'fahrweg-nosignals',
          )
        : null,
      fw ? h('p', { class: 'muted small', 'data-info': 'fahrweg' }, 'Linie greifen und ziehen: Teilstück verschieben (mit Alt weiter auslaufend). Weißer Punkt: weiter ziehen, Doppelklick setzt das Stück zurück. Schwarzer Punkt: Haltlinie ziehen.') : null,
      fw
        ? h(
            'div',
            { class: 'arms' },
            ...fw.moves.map((m) =>
              h(
                'div',
                { class: 'arm', 'data-move': m.key, onmouseenter: () => this.editor.focusFahrweg(m.key), onmouseleave: () => this.editor.focusFahrweg(null) },
                h('div', { class: 'arm-name' }, `${m.label}${m.lanes > 1 ? ` · ${m.lanes} Spuren` : ''}`),
                h(
                  'div',
                  { class: 'arm-controls' },
                  select(
                    ruleOptions(m.auto),
                    (fs?.moves?.[m.key]?.rule ?? '') as FahrwegRule | '',
                    (v) =>
                      this.editor.editFahrwegMove(fw.nodes, m.key, (x) => {
                        if (v) x.rule = v as FahrwegRule;
                        else delete x.rule;
                      }),
                    'fahrweg-rule',
                  ),
                  m.edited
                    ? button(
                        'Zurücksetzen',
                        () =>
                          this.editor.editFahrwegMove(fw.nodes, m.key, (x) => {
                            delete x.bends;
                            delete x.rule;
                            delete x.stop;
                          }),
                        { kind: 'ghost', action: 'fahrweg-reset' },
                      )
                    : null,
                ),
              ),
            ),
          )
        : null,
      fw && fs?.moves ? button('Alle Fahrwege zurücksetzen', () => this.editor.editFahrweg(fw.nodes, (x) => delete x.moves), { kind: 'ghost', action: 'fahrweg-reset-all' }) : null,
    );
  }

  /**
   * Kreuzungsanlage: Teilknoten mit gemeinsamer Regelung. Trennen = jeder Teilknoten regelt für
   * sich; Zusammenfassen = mit den nahen Nachbarn (Verbindung bis 80 m) eine Anlage bilden.
   */
  private anlageGroup(key: string, info: JunctionInfo | undefined): HTMLElement | null {
    const built = this.getBuilt();
    const anl = info?.anlage;
    const near = !anl && built.renderer ? built.renderer.anlageNeighbors(key) : [];
    if (!anl && !near.length) return null;
    const nameOf = (part: string) => {
      const i = built.junctions?.get(part);
      const names = new Set((i?.arms ?? []).map((a) => this.store.project.roads.find((r) => r.id === a.roadId)?.name).filter((x): x is string => !!x));
      return [...names].join(' / ') || 'Knoten';
    };
    /** Anlage-Einstellung an allen Knoten der Bereiche setzen bzw. löschen */
    const mark = (net: Net, part: string, value: 'solo' | 'join' | undefined) => {
      const area = areaOf(net, part, built.junctions?.get(part));
      if (!value && !area.settings?.anlage) return;
      const st: JunctionSettings = { ...defaultJunction(), ...structuredClone(area.settings) };
      if (value) st.anlage = value;
      else delete st.anlage;
      setClusterJunction(net, area.members, st);
    };
    return group(
      'Kreuzungsanlage',
      h(
        'p',
        { class: 'muted small', 'data-info': 'anlage' },
        anl ? `${anl.parts.length} Teilknoten, ein Signalprogramm: ${anl.parts.map(nameOf).join(' · ')}` : `Regelt für sich; ${near.length} Teilknoten in der Nähe.`,
      ),
      h(
        'div',
        { class: 'row' },
        anl
          ? button('Anlage trennen', () => this.change((net) => anl.parts.forEach((p: string) => mark(net, p, 'solo'))), { kind: 'ghost', action: 'anlage-split', title: 'Jeder Teilknoten regelt wieder für sich' })
          : button(
              'Zusammenfassen',
              () =>
                this.change((net) => {
                  mark(net, key, 'join');
                  for (const p of near) if (areaOf(net, p, built.junctions?.get(p)).settings?.anlage === 'solo') mark(net, p, undefined);
                }),
              { kind: 'ghost', action: 'anlage-join', title: 'Mit den nahen Teilknoten eine Anlage bilden (ein Signalprogramm, innen frei)' },
            ),
      ),
      anl ? h('p', { class: 'muted small' }, 'Oranger Punkt: ganze Anlage verschieben · weiße Punkte: Haltlinien der Zufahrten ziehen.') : null,
    );
  }

  /** Straßenenden am Knoten um 1,5 m zurücksetzen — danach sind sie nicht mehr verbunden */
  private detachNode(id: string) {
    const arms = armsAt(this.store.project.net, id);
    if (arms.length < 2) return;
    this.editor.select(null);
    // der erste Arm bleibt am Knoten, alle anderen bekommen eigene Enden
    this.store.edit((net) => {
      for (const { c, end } of arms.slice(1)) detachEnd(net, c.id, end);
    });
  }

  private turnLane(a: Approach, turn: 'left' | 'right') {
    const ok = this.store.edit((net) => addTurnLane(net, a, turn));
    if (!ok) toast('Hier lässt sich keine Abbiegespur anlegen: In dieser Zufahrt gibt es keinen Fahrstreifen.', { kind: 'warn' });
  }

  // ---- Aktionen --------------------------------------------------------------

  private fileName() {
    return this.store.fileBase();
  }

  deleteRoad(road: Road) {
    this.editor.select(null);
    this.store.edit((net) => removeCorridor(net, road.id));
  }

  private zoomTo(road: Road) {
    const b = new LngLatBounds();
    road.points.forEach((p) => b.extend(p));
    this.map.fitBounds(b, { padding: 120, maxZoom: 19 });
  }
}
