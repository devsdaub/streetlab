import type { Map as MapLibre, MapLayerMouseEvent, MapMouseEvent, PointLike } from 'maplibre-gl';
import type { Feature } from 'geojson';
import { EMPTY, SURFACE_LAYERS, setData, setStripHighlight } from './map';
import type { JunctionInfo } from './junction';
import type { TransitionInfo } from './render';
import { defaultJunction, leftEdge, levelOf, presetProfile, sectionProfile, type FahrwegBend, type FahrwegMove, type FahrwegSettings, type LngLat, type Road, type Strip, type Structure } from './model';
import { bendLine, bendWeight, nearestOn, type FahrwegStop } from './fahrweg';
import { localProjection, tangentArc, type Vec } from './geometry';
import { locateOnCorridor, roadOutline } from './brush';
import type { Store } from './store';
import { areaOf, setClusterJunction } from './core/cluster';
import {
  addBoundary,
  addCorridor,
  addNode,
  anchorAt,
  armsAt,
  connectCrossings,
  corridorPoints,
  corridorsAt,
  detachEnd,
  insertShapePoint,
  mergeNodes,
  moveNode,
  moveShapePoint,
  removeShapePoint,
  resolveAnchor,
  setJunction,
  setKreuzungen,
  setStripLink,
  setStructure,
  shortenFreeEnd,
  splitCorridor,
  touchCorridor,
  type Anchor,
  type Net,
} from './core/net';

/**
 * import: Bereich für „Bestand übernehmen“ umfahren (osmimport.ts), section: Abschnitt entlang einer
 * Straße ziehen (brush.ts) — in beiden gehört die Maus dem jeweiligen Werkzeug. curve: Kreisbogen
 * mit festem Radius, tangential aus einem Straßenende oder einer gewählten Richtung.
 */
export type Mode = 'select' | 'draw' | 'split' | 'import' | 'section' | 'curve' | 'roundabout' | 'measure';
/** Modi, in denen die Maus einem eigenen Werkzeug gehört (osmimport.ts, brush.ts, roundabout.ts) */
const EXTERNAL: Mode[] = ['import', 'section', 'roundabout', 'measure'];

const SNAP_PX = 12;

/** Querversatz der Kante rechts von Streifen k (k = −1: linke Außenkante), + = links */
const edgeOffset = (profile: Strip[], k: number) => leftEdge(profile) - profile.slice(0, k + 1).reduce((s, x) => s + x.width, 0);
const DRAFT_ID = '__draft';
/** Nächste freie Nummer für „Straße N“ */
function nextRoadName(net: Net): string {
  let max = 0;
  for (const c of Object.values(net.corridors)) max = Math.max(max, +(/^Straße (\d+)$/.exec(c.name)?.[1] ?? 0));
  return `Straße ${max + 1}`;
}

type Member = { road: Road; index: number };
/** was gerade gezogen wird: ein Knoten (mit allen Straßenenden) oder ein Stützpunkt einer Straße */
type NetDrag = { kind: 'node'; id: string } | { kind: 'shape'; cid: string; i: number };
/** Hilfslinie des Richtungsfangs: vom letzten Punkt in Fangrichtung, mit Beschriftung */
type Guide = { from: LngLat; to: LngLat; label: string };

export class Editor {
  mode: Mode = 'select';
  selectedId: string | null = null;
  /** ausgewählter Streifen (Querschnitt) */
  selectedStrip: string | null = null;
  /** ausgewählter Abschnitt der Straße (0 = erster) */
  selectedSection = 0;
  /** ausgewählter Knotenpunkt (Kreuzung) */
  selectedNode: string | null = null;
  /** Spurverbindungen des gewählten Knotens bearbeiten (wie im Traffic Manager) */
  laneEdit = false;
  /** gewählte Zufahrtsspur im Spurverbindungs-Modus */
  selectedLane: string | null = null;
  /** Verziehung, deren Streifen gerade in der Karte verbunden werden (Grenz-Schlüssel) */
  transitionEdit: string | null = null;
  /** Verziehungsdaten aus dem letzten Rendern */
  getTransition: (key: string) => TransitionInfo | undefined = () => undefined;
  /** Kreuzungsdaten aus dem letzten Rendern */
  getInfo: (key: string) => JunctionInfo | undefined = () => undefined;
  /** Fang an/aus (Schalter in der Werkzeugleiste); Alt kehrt ihn jeweils um */
  snapping = true;
  /** Querschnitt für neu gezeichnete Straßen */
  drawProfile: Strip[] = presetProfile(0);
  /** Bauwerk für neu gezeichnete Straßen (null = ebenerdig) */
  drawStructure: Structure | null = null;
  /** Selektion oder Modus geändert */
  onChange = () => {};
  /** Klick auf etwas in der Karte (Eigenschaften des getroffenen Elements, oder null) */
  onPick: (props: Record<string, unknown> | null, at: [number, number]) => void = () => {};
  /** Ziehen beginnt (betroffene Straßen) bzw. endet — für schnelles Neuzeichnen */
  onDragStart = (_roadIds: Set<string>) => {};
  onDragEnd = () => {};
  /** Moduswechsel (z. B. um das Kartenfenster zu schließen) */
  onModeChange = (_mode: Mode) => {};
  /** Entwurfsstraße beim Zeichnen geändert */
  onDraft = () => {};

  private draft: LngLat[] = [];
  private hover: LngLat | null = null;
  private hoverSnapped = false;
  private guide: Guide | null = null;
  /** Kurven-Werkzeug: Anfang und Anfangsrichtung (lokal in m, null = per zweitem Klick wählen) */
  private curve: { start: LngLat; dir: Vec | null } | null = null;
  /** Vorschau des Bogens bis zum Cursor */
  private arc: { pts: LngLat[]; label: string; endDir: Vec } | null = null;
  /** Länge und Fangart am Cursor beim Zeichnen */
  private label: HTMLDivElement;
  /** insert: Stützpunkt aus Mittelpunkt-Griff, noch nicht eingefügt */
  private drag: (NetDrag & { start: { x: number; y: number }; moved: boolean; merge: string; insert?: LngLat }) | null = null;
  /** fortlaufende Nummer je Ziehen: ein Rückgängig-Schritt pro Zug */
  private dragSeq = 0;
  /** ganze Straße verschieben: Ausgangspunkt und ursprüngliche Lage aller bewegten Punkte */
  private roadDrag: {
    cid: string;
    origin: LngLat;
    start: { x: number; y: number };
    moved: boolean;
    detach: boolean;
    merge: string;
    /** Ausgangslage der bewegten Stützpunkte und Knoten */
    shape: LngLat[];
    nodes: Map<string, LngLat>;
  } | null = null;
  /** Streifenbreite an einer Kante ziehen */
  private widthDrag: {
    cid: string;
    /** Querschnitts-Ereignis im Straßenzug */
    event: number;
    k: number;
    merge: string;
    origin: Vec;
    n: Vec;
    proj: ReturnType<typeof localProjection>;
    widths: number[];
    boundary: number;
  } | null = null;
  private suppressClickUntil = 0;
  /** ganze Kreuzungsanlage verschieben: Ausgangslage ihrer Knoten und inneren Stützpunkte */
  private groupDrag: { origin: LngLat; start: { x: number; y: number }; moved: boolean; merge: string; nodes: Map<string, LngLat>; shapes: Map<string, LngLat[]> } | null = null;
  /** Fahrweg-Kreuzung: Stück (bend) bzw. Haltlinie (stop) ziehen; Änderungen gehen sofort ins Netz */
  private fwDrag: {
    kind: 'bend' | 'stop';
    move: string;
    nodes: string[];
    /** Verschiebung, die gerade geändert wird (nach dem ersten Schritt immer gesetzt) */
    index?: number;
    bend?: FahrwegBend;
    base: { dx: number; dy: number };
    /** quer zur Fahrtrichtung an der gegriffenen Stelle (lokal) */
    normal?: Vec;
    stop?: FahrwegStop;
    fromHandle: boolean;
    origin: LngLat;
    start: { x: number; y: number };
    moved: boolean;
    merge: string;
    last?: string;
    /** Vorschau beim Ziehen (lokal, m um origin): Spuren ohne Verschiebung, Verschiebungen davor/jetzt */
    proj: ReturnType<typeof localProjection>;
    lanes: { lane: number; auto: Vec[] }[];
    bends0: FahrwegBend[];
    bends: FahrwegBend[];
    /** Haltlinie: Lage auf der gezeichneten Bezugsspur (m) und Wert zum Übernehmen */
    stopS?: number;
    stopValue?: number;
    /** noch nicht übernommen; Übernahme nach kurzer Pause */
    dirty: boolean;
    timer?: ReturnType<typeof setTimeout>;
  } | null = null;
  /** im Inspektor hervorgehobene Fahrbeziehung */
  fahrwegFocus: string | null = null;
  /** gewählte Fahrbeziehung (Kartenfenster) und gewählter Punkt (Entf entfernt ihn) */
  fwSel: string | null = null;
  fwSelPoint: { move: string; index: number } | null = null;
  /** Ziehen: Teilstück oder ganze Fahrbeziehung; Reichweite als Anteil der Länge; Richtung */
  fwMode: 'part' | 'whole' = 'part';
  fwReach = 0.5;
  fwDir: 'free' | 'across' = 'free';
  /** Fahrweg unter der Maus (Greif-Symbol) */
  private fwHover: LngLat | null = null;
  /** Haltlinie einer Zufahrt ziehen: Arm, Mittellinie vom Knoten weg */
  private stopDrag: { node: string; arm: string; line: LngLat[]; merge: string; moved: boolean; start: { x: number; y: number } } | null = null;

  constructor(private map: MapLibre, private store: Store) {
    this.label = document.createElement('div');
    this.label.className = 'snap-label';
    map.getContainer().append(this.label);
    // Reihenfolge = Vorrang bei übereinanderliegenden Griffen
    map.on('mousedown', 'fahrweg-handles-hit', (e) => this.startFahrwegHandle(e));
    map.on('mousedown', 'fahrweg-hit', (e) => this.startFahrwegBend(e));
    map.on('dblclick', 'fahrweg-handles-hit', (e) => this.removeFahrwegHandle(e));
    map.on('contextmenu', 'fahrweg-handles-hit', (e) => this.removeFahrwegHandle(e));
    map.on('mousedown', 'stop-handles', (e) => this.startStopDrag(e));
    map.on('mousedown', 'edit-vertices', (e) => this.startVertexDrag(e));
    map.on('mousedown', 'edit-midpoints', (e) => this.startMidpointDrag(e));
    map.on('mousedown', 'width-handles', (e) => this.startWidthDrag(e));
    map.on('mousedown', (e) => this.startRoadDrag(e));
    map.on('contextmenu', 'edit-vertices', (e) => this.deleteVertex(e));
    map.on('mousemove', (e) => this.onMove(e));
    // auch Loslassen außerhalb der Karte beendet den Zug
    window.addEventListener('mouseup', () => this.endDrag());
    map.on('click', (e) => this.onClick(e));
    map.on('dblclick', (e) => {
      if (this.mode !== 'draw' && this.mode !== 'curve') return;
      e.preventDefault();
      if (this.mode === 'draw') this.finishDraft();
      else this.setMode('select');
    });
    this.enableMiddleButtonPan();
  }

  /** Mittlere Maustaste verschiebt die Karte — auch mitten beim Zeichnen. */
  private enableMiddleButtonPan() {
    const box = this.map.getCanvasContainer();
    box.addEventListener(
      'mousedown',
      (e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        let last = { x: e.clientX, y: e.clientY };
        const move = (ev: MouseEvent) => {
          this.map.panBy([last.x - ev.clientX, last.y - ev.clientY], { duration: 0 });
          last = { x: ev.clientX, y: ev.clientY };
        };
        const up = (ev: MouseEvent) => {
          if (ev.button !== 1) return;
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          box.style.cursor = '';
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
        box.style.cursor = 'grabbing';
      },
      true,
    );
    // kein Auto-Scroll / Einfügen per Mittelklick
    box.addEventListener('auxclick', (e) => e.button === 1 && e.preventDefault());
  }

  setMode(mode: Mode) {
    this.mode = mode;
    this.onModeChange(mode);
    this.draft = [];
    this.hover = null;
    this.guide = null;
    this.curve = null;
    this.arc = null;
    this.showLabel(null);
    if (mode === 'draw' || mode === 'curve') {
      this.selectedId = null;
      this.selectedSection = 0;
      this.selectedNode = null;
      this.map.doubleClickZoom.disable();
    } else if (mode === 'measure') {
      this.selectedId = null;
      this.selectedNode = null;
      this.map.doubleClickZoom.disable();
    } else {
      this.map.doubleClickZoom.enable();
    }
    this.map.getCanvas().style.cursor = mode === 'select' ? '' : 'crosshair';
    this.refreshOverlays();
    this.onDraft();
    this.onChange();
  }

  select(id: string | null, section = 0, strip: string | null = null) {
    this.transitionEdit = null;
    this.selectedStrip = strip;
    this.laneEdit = false;
    this.selectedLane = null;
    this.selectedId = id;
    this.selectedSection = section;
    this.selectedNode = null;
    this.refreshOverlays();
    this.onChange();
  }

  selectNode(key: string | null) {
    this.transitionEdit = null;
    if (key !== this.selectedNode) {
      this.laneEdit = false;
      this.selectedLane = null;
    }
    if (key !== this.selectedNode) {
      this.fwSel = null;
      this.fwSelPoint = null;
    }
    this.selectedNode = key;
    this.selectedId = null;
    this.refreshOverlays();
    this.onChange();
  }

  /** Straße, die gerade gezeichnet wird — als Vorschau mit echtem Querschnitt */
  draftRoad(): Road | null {
    if (this.mode === 'curve') {
      const pts = this.curveLine();
      return pts ? { id: DRAFT_ID, name: '', points: pts, profile: this.drawProfile, smooth: true, ...this.draftStructure(pts.length) } : null;
    }
    if (this.mode !== 'draw' || !this.draft.length) return null;
    const points = this.hover ? [...this.draft, this.hover] : this.draft;
    if (points.length < 2) return null;
    return { id: DRAFT_ID, name: '', points, profile: this.drawProfile, smooth: true, ...this.draftStructure(points.length) };
  }

  /** Vorschau als Brücke bzw. Tunnel */
  private draftStructure(n: number): Partial<Road> {
    return this.drawStructure ? { structures: [{ ...this.drawStructure, from: 0, to: n - 1 }] } : {};
  }

  finishDraft() {
    const pts = this.draft.filter(
      (p, i, a) => i === 0 || Math.abs(p[0] - a[i - 1][0]) + Math.abs(p[1] - a[i - 1][1]) > 1e-8,
    );
    this.draft = [];
    this.hover = null;
    if (pts.length >= 2) this.selectedId = this.store.edit((net) => this.addRoad(net, pts[0], pts.slice(1, -1), pts[pts.length - 1]), { reason: 'structure' });
    this.setMode('select');
  }

  /**
   * Neue Straße ins Netz: Anfang und Ende hängen an Knoten bzw. teilen die Straße, auf der sie
   * liegen (ausdrücklich, statt Punkte in fremde Straßen einzufügen); Kreuzungen mit anderen
   * Straßen werden als Knoten angelegt.
   */
  private addRoad(net: Net, first: LngLat, inner: LngLat[], last: LngLat): string {
    const name = nextRoadName(net);
    const a = resolveAnchor(net, anchorAt(net, first));
    // das Ende erst jetzt suchen — der Anfang kann eine Straße geteilt haben
    const end: Anchor = anchorAt(net, last);
    const ids: string[] = [];
    if ('node' in end && end.node === a && inner.length) {
      // geschlossener Ring: in der Mitte teilen
      const m = Math.floor((inner.length - 1) / 2);
      let mid = resolveAnchor(net, anchorAt(net, inner[m]));
      if (mid === a) mid = addNode(net, inner[m]);
      ids.push(
        addCorridor(net, { node: a }, inner.slice(0, m), { node: mid }, this.drawProfile, name),
        addCorridor(net, { node: mid }, inner.slice(m + 1), { node: a }, this.drawProfile, name),
      );
    } else ids.push(addCorridor(net, { node: a }, inner, 'node' in end && end.node === a ? { pos: last } : end, this.drawProfile, name));
    // Brücke/Tunnel: ganze Länge; Enden schließen ans Gelände an, Kreuzungen dazwischen nicht
    for (const id of ids) if (this.drawStructure) setStructure(net, id, 0, 1, this.drawStructure);
    for (const id of ids) if (net.corridors[id]) connectCrossings(net, id);
    return ids[0];
  }

  /** Esc: erst Werkzeug beenden, dann Spurbearbeitung, dann Auswahl aufheben */
  cancel() {
    if (this.mode !== 'select') this.setMode('select');
    else if (this.laneEdit) {
      this.laneEdit = false;
      this.selectedLane = null;
      this.refreshOverlays();
      this.onChange();
    } else this.select(null);
  }

  /** Lage eines Knotens */
  nodePoint(id: string): LngLat | null {
    return this.store.project.net.nodes[id]?.pos ?? null;
  }

  /** Streifen wählen (Inspektor und Karte bleiben synchron) */
  selectStrip(id: string | null) {
    this.selectedStrip = id;
    this.refreshOverlays();
    this.onChange();
  }

  refreshOverlays() {
    setStripHighlight(this.map, this.selectedStrip);
    const road = this.store.road(this.selectedId);
    const node = this.selectedNode ? this.nodePoint(this.selectedNode) : null;
    if (road) {
      setData(this.map, 'edit-line', {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: road.points } }],
      });
      const starts = new Set((road.sections ?? []).map((x) => x.index));
      // Griffe nur für Knoten und Stützpunkte (Hilfspunkte an Abschnittsgrenzen liegen im Netz nicht vor)
      const refs = this.store.refs[road.id] ?? [];
      setData(this.map, 'edit-vertices', {
        type: 'FeatureCollection',
        features: road.points.map((p, index) => ({ p, index })).filter(({ index }) => refs[index]?.kind !== 'event').map(({ p, index }) => point(p, { index, section: starts.has(index) })),
      });
      const h = this.mode === 'select' && !this.laneEdit ? this.widthHandleFrame(road) : null;
      if (h) {
        let off = leftEdge(h.profile);
        const at = (o: number) => h.proj.inv([h.p[0] + h.n[0] * o, h.p[1] + h.n[1] * o]);
        const handles = [point(at(off), { k: -1 })];
        h.profile.forEach((x, k) => {
          off -= x.width;
          handles.push(point(at(off), { k }));
        });
        setData(this.map, 'width-handles', { type: 'FeatureCollection', features: handles });
      } else setData(this.map, 'width-handles', EMPTY);
      setData(this.map, 'edit-midpoints', {
        type: 'FeatureCollection',
        features: road.points.slice(1).map((p, i) => {
          const a = road.points[i];
          return point([(a[0] + p[0]) / 2, (a[1] + p[1]) / 2], { index: i });
        }),
      });
    } else {
      for (const s of ['edit-line', 'edit-vertices', 'edit-midpoints', 'width-handles']) setData(this.map, s, EMPTY);
      if (node) {
        const whole = this.anlagePoint(this.selectedNode!);
        setData(this.map, 'edit-vertices', { type: 'FeatureCollection', features: [point(node, { index: -1 }), ...(whole ? [point(whole, { index: -2, section: true })] : [])] });
      }
    }
    const fwInfo = !road && this.selectedNode && this.mode === 'select' && !this.laneEdit ? this.getInfo(this.selectedNode)?.fahrweg : undefined;
    setData(this.map, 'stop-handles', { type: 'FeatureCollection', features: !road && this.selectedNode && this.mode === 'select' && !this.laneEdit && !fwInfo ? this.stopHandles(this.selectedNode) : [] });
    this.refreshFahrwegOverlay(fwInfo);

    this.refreshLaneOverlay();

    const curving = this.mode === 'curve';
    const draftPts = curving
      ? [this.curve?.start, this.hover].filter((p): p is LngLat => !!p)
      : this.hover
        ? [...this.draft, this.hover]
        : this.draft;
    const features: Feature[] = draftPts.map((p, i) =>
      point(p, { snap: this.hoverSnapped && i === draftPts.length - 1 && !!this.hover }),
    );
    const line = curving ? this.curveLine() : draftPts.length >= 2 ? draftPts : null;
    if (line) features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: line } });
    // Straße, an die gerade angeschlossen würde, blau umranden
    const target = (this.mode === 'draw' || curving) && this.hover && this.hoverSnapped ? this.roadAt(this.hover)?.road : undefined;
    setData(this.map, 'affected', {
      type: 'FeatureCollection',
      features: target ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [roadOutline(target)] } }] : [],
    });
    if (this.guide && this.hover)
      features.push({ type: 'Feature', properties: { guide: true }, geometry: { type: 'LineString', coordinates: [this.guide.from, this.guide.to] } });
    setData(this.map, 'draft', { type: 'FeatureCollection', features });
  }

  // ---- Fahrweg-Kreuzung (Prototyp) --------------------------------------------

  /** Einstellungen der Fahrweg-Kreuzung (stehen gleich an allen Knoten) */
  fahrwegSettings(nodes: string[]): FahrwegSettings | undefined {
    const net = this.store.project.net;
    return nodes.map((k) => net.nodes[k]?.junction?.fahrweg).find((x) => !!x);
  }

  /** Fahrweg-Einstellungen ändern und an alle Knoten der Kreuzung schreiben */
  editFahrweg(nodes: string[], fn: (fs: FahrwegSettings) => void, merge?: string) {
    this.store.edit(
      (net) => {
        const fs: FahrwegSettings = structuredClone(nodes.map((k) => net.nodes[k]?.junction?.fahrweg).find((x) => !!x) ?? { on: true });
        fn(fs);
        for (const k of nodes) if (net.nodes[k]) setJunction(net, k, { ...defaultJunction(), ...net.nodes[k].junction, fahrweg: structuredClone(fs) });
      },
      { reason: 'structure', ...(merge ? { merge } : {}) },
    );
  }

  /** Einstellungen einer Fahrbeziehung ändern (leere Einträge entfallen) */
  editFahrwegMove(nodes: string[], move: string, fn: (m: FahrwegMove) => void, merge?: string) {
    this.editFahrweg(
      nodes,
      (fs) => {
        const moves = (fs.moves ??= {});
        const m: FahrwegMove = moves[move] ?? {};
        fn(m);
        if (!m.bends?.length) delete m.bends;
        if (m.bends || m.rule !== undefined || m.stop !== undefined) moves[move] = m;
        else delete moves[move];
        if (!Object.keys(moves).length) delete fs.moves;
      },
      merge,
    );
  }

  /**
   * Fahrwege für die Kreuzung des Knotens ein- bzw. ausschalten. Beim Einschalten wird die
   * Zugehörigkeit der Knoten festgehalten (ändert sich danach nicht mehr von selbst).
   */
  enableFahrweg(node: string, on: boolean) {
    const info = this.getInfo(node);
    if (!info) return;
    const parts = info.anlage ? info.anlage.parts.map((p) => this.getInfo(p)?.nodes ?? [p]) : [info.nodes];
    const nodes = parts.flat();
    this.store.edit(
      (net) => {
        if (on) setKreuzungen(net, [parts]);
        const base = nodes.map((k) => net.nodes[k]?.junction?.fahrweg).find((x) => !!x);
        const fs: FahrwegSettings = { ...structuredClone(base ?? { on }), on };
        for (const k of nodes) if (net.nodes[k]) setJunction(net, k, { ...defaultJunction(), ...net.nodes[k].junction, fahrweg: structuredClone(fs) });
      },
      { reason: 'structure' },
    );
  }

  /** Fahrbeziehung im Inspektor hervorheben */
  focusFahrweg(move: string | null) {
    if (this.fahrwegFocus === move) return;
    this.fahrwegFocus = move;
    this.refreshOverlays();
  }

  /** Linien, Verschiebungen und Haltlinien der gewählten Fahrweg-Kreuzung (beim Ziehen: Vorschau) */
  private refreshFahrwegOverlay(info: JunctionInfo['fahrweg'] | undefined) {
    if (!info) {
      setData(this.map, 'fahrweg-lines', EMPTY);
      setData(this.map, 'fahrweg-handles', EMPTY);
      setData(this.map, 'fahrweg-hover', EMPTY);
      return;
    }
    const d = this.fwDrag?.moved ? this.fwDrag : null;
    const focus = this.fwDrag?.kind === 'bend' ? this.fwDrag.move : this.fwSel ?? this.fahrwegFocus;
    const edited = new Set(info.moves.filter((m) => m.edited).map((m) => m.key));
    const fs = this.fahrwegSettings(info.nodes);
    // gezogene Fahrbeziehung: sofort aus den Verschiebungen (ohne Neuberechnung)
    const preview = (move: string, lane: number) => {
      if (d?.kind !== 'bend' || move !== d.move) return null;
      const l = d.lanes.find((x) => x.lane === lane);
      return l ? bendLine(l.auto, d.bends).map(d.proj.inv) : null;
    };
    setData(this.map, 'fahrweg-lines', {
      type: 'FeatureCollection',
      features: info.paths.map((p) => ({
        type: 'Feature',
        properties: { move: p.move, lane: p.lane, edited: edited.has(p.move) || (d?.kind === 'bend' && d.move === p.move), active: p.move === focus, dim: !!focus && p.move !== focus },
        geometry: { type: 'LineString', coordinates: preview(p.move, p.lane) ?? p.pts },
      })),
    });
    const handles: Feature[] = [];
    for (const m of info.moves) {
      const lane = info.paths.find((p) => p.move === m.key);
      if (!lane) continue;
      const bends = d?.kind === 'bend' && d.move === m.key ? d.bends : fs?.moves?.[m.key]?.bends ?? [];
      if (!bends.length) continue;
      // Punkt genau auf der verschobenen Linie (Mitte der Verschiebung)
      const proj = localProjection(lane.auto[0]);
      const loc = lane.auto.map(proj.fwd);
      const L = lengthOf(loc);
      bends.forEach((b, index) => {
        const s = b.at * L;
        const q = pointOn(loc, s);
        let x = q[0], y = q[1];
        for (const c of bends) {
          const w = bendWeight(Math.abs(s - c.at * L), c);
          x += c.dx * w;
          y += c.dy * w;
        }
        const sel = this.fwSelPoint?.move === m.key && this.fwSelPoint.index === index;
        handles.push(point(proj.inv([x, y]), { kind: 'bend', move: m.key, index, selected: sel }));
      });
    }
    for (const st of info.stops) {
      if (st.rule === 'none' || st.rule === 'main') continue;
      let p = st.p;
      if (d?.kind === 'stop' && d.stop?.group === st.group && d.stopS !== undefined) {
        const proj = localProjection(st.ref[0]);
        p = proj.inv(pointOn(st.ref.map(proj.fwd), d.stopS));
      }
      handles.push(point(p, { kind: 'stop', group: st.group }));
    }
    setData(this.map, 'fahrweg-handles', { type: 'FeatureCollection', features: handles });
    setData(this.map, 'fahrweg-hover', { type: 'FeatureCollection', features: this.fwHover && !this.fwDrag ? [point(this.fwHover, {})] : [] });
  }

  /** Maus über einem Fahrweg: Hand und Greif-Symbol an der Stelle */
  private hoverFahrweg(e: MapMouseEvent): boolean {
    const info = this.selectedNode && this.mode === 'select' && !this.laneEdit ? this.getInfo(this.selectedNode)?.fahrweg : undefined;
    if (!info) return false;
    const box: [PointLike, PointLike] = [
      [e.point.x - 2, e.point.y - 2],
      [e.point.x + 2, e.point.y + 2],
    ];
    const onHandle = this.map.queryRenderedFeatures(box, { layers: ['fahrweg-handles-hit'] }).length > 0;
    const hits = onHandle ? [] : this.map.queryRenderedFeatures(box, { layers: ['fahrweg-hit'] });
    const f = hits.find((x) => x.properties?.move === this.fwSel) ?? hits[0];
    let hover: LngLat | null = null;
    if (f) {
      const p = info.paths.find((x) => x.move === f.properties?.move && x.lane === f.properties?.lane);
      if (p) {
        const proj = localProjection(p.pts[0]);
        const loc = p.pts.map(proj.fwd);
        hover = proj.inv(pointOn(loc, nearestOn(loc, proj.fwd(e.lngLat.toArray() as LngLat)).s));
      }
    }
    const changed = !!hover !== !!this.fwHover || (hover && this.fwHover && (hover[0] !== this.fwHover[0] || hover[1] !== this.fwHover[1]));
    this.fwHover = hover;
    if (changed) setData(this.map, 'fahrweg-hover', { type: 'FeatureCollection', features: hover ? [point(hover, {})] : [] });
    if (!onHandle && !hover) return false;
    this.map.getCanvas().style.cursor = 'grab';
    return true;
  }

  /** Linie einer Fahrbeziehung greifen: Teilstück bzw. ganze Fahrbeziehung verschieben */
  private startFahrwegBend(e: MapLayerMouseEvent) {
    if (this.mode !== 'select' || e.originalEvent.button !== 0 || this.dragging() || this.laneEdit || !this.selectedNode) return;
    const info = this.getInfo(this.selectedNode)?.fahrweg;
    const feats = e.features ?? [];
    // übereinander: gewählte Fahrbeziehung zuerst
    const f = feats.find((x) => x.properties?.move === this.fwSel) ?? feats[0];
    const move = f?.properties?.move as string | undefined;
    if (!info || !move) return;
    const lane = info.paths.find((p) => p.move === move && p.lane === f.properties?.lane) ?? info.paths.find((p) => p.move === move)!;
    const proj = localProjection(lane.pts[0]);
    const loc = lane.pts.map(proj.fwd);
    const L = Math.max(1, lengthOf(loc));
    const s = nearestOn(loc, proj.fwd(e.lngLat.toArray() as LngLat)).s;
    const t = tangentOn(loc, s);
    const bends = this.fahrwegSettings(info.nodes)?.moves?.[move]?.bends ?? [];
    let index: number | undefined;
    let bend: FahrwegBend;
    if (this.fwMode === 'whole') {
      // ganzes Stück in der Kreuzung parallel verschieben, Enden bleiben
      const [a, b] = lane.span;
      const s0 = a * L, s1 = Math.max(a * L + 4, b * L), half = (s1 - s0) / 2;
      const ramp = Math.min(25, Math.max(6, half * 0.6));
      const k = bends.findIndex((x) => (x.flat ?? 0) > 0);
      index = k >= 0 ? k : undefined;
      bend = index !== undefined ? bends[index] : { at: (s0 + half) / L, dx: 0, dy: 0, reach: ramp, flat: Math.max(0, half - ramp * 0.5) };
    } else {
      const half = Math.max(8, (this.fwReach * L) / 2);
      // nahe vorhandene Verschiebung ändern statt eine neue setzen (keine Wellen); höchstens drei
      const near = bends.map((x, i) => ({ i, d: Math.abs(x.at * L - s) })).sort((x, y) => x.d - y.d);
      if (near[0] && (near[0].d < Math.max(8, half * 0.6) || bends.length >= 3)) index = near[0].i;
      bend = index !== undefined ? bends[index] : { at: s / L, dx: 0, dy: 0, reach: half };
    }
    e.preventDefault();
    this.fwSel = move;
    const origin = e.lngLat.toArray() as LngLat;
    this.fwDrag = { kind: 'bend', move, nodes: info.nodes, index, bend, base: { dx: bend.dx, dy: bend.dy }, normal: [-t[1], t[0]], fromHandle: false, origin, start: { x: e.point.x, y: e.point.y }, moved: false, merge: `drag:${++this.dragSeq}`, ...this.dragPreview(info, move, origin, bends) };
  }

  /** Vorschau-Daten: Spuren der Fahrbeziehung ohne Verschiebung (lokal um origin) */
  private dragPreview(info: NonNullable<JunctionInfo['fahrweg']>, move: string, origin: LngLat, bends: FahrwegBend[]) {
    const proj = localProjection(origin);
    const lanes = info.paths.filter((p) => p.move === move).map((p) => ({ lane: p.lane, auto: p.auto.map(proj.fwd) }));
    return { proj, lanes, bends0: structuredClone(bends), bends: structuredClone(bends), dirty: false };
  }

  /** Griff: vorhandenen Punkt weiter verschieben bzw. Haltlinie ziehen */
  private startFahrwegHandle(e: MapLayerMouseEvent) {
    const f = e.features?.[0];
    if (this.mode !== 'select' || !f || e.originalEvent.button !== 0 || this.dragging() || !this.selectedNode) return;
    const info = this.getInfo(this.selectedNode)?.fahrweg;
    if (!info) return;
    e.preventDefault();
    const origin = e.lngLat.toArray() as LngLat;
    const base = { origin, start: { x: e.point.x, y: e.point.y }, moved: false, merge: `drag:${++this.dragSeq}`, nodes: info.nodes, fromHandle: true };
    if (f.properties?.kind === 'stop') {
      const stop = info.stops.find((x) => x.group === f.properties?.group);
      if (!stop) return;
      this.fwDrag = { kind: 'stop', move: stop.group, stop, base: { dx: 0, dy: 0 }, ...base, ...this.dragPreview(info, '', origin, []) };
      return;
    }
    const { move, index } = f.properties as { move: string; index: number };
    const bends = this.fahrwegSettings(info.nodes)?.moves?.[move]?.bends ?? [];
    const b = bends[index];
    if (!b) return;
    const lane = info.paths.find((p) => p.move === move)!;
    const proj = localProjection(lane.pts[0]);
    const loc = lane.pts.map(proj.fwd);
    const t = tangentOn(loc, b.at * lengthOf(loc));
    this.fwSel = move;
    this.fwDrag = { kind: 'bend', move, index, bend: b, base: { dx: b.dx, dy: b.dy }, normal: [-t[1], t[0]], ...base, ...this.dragPreview(info, move, origin, bends) };
  }

  /** Doppelklick bzw. Rechtsklick auf einen weißen Punkt: entfernen */
  private removeFahrwegHandle(e: MapLayerMouseEvent) {
    const f = e.features?.[0];
    if (!f || f.properties?.kind !== 'bend' || !this.selectedNode) return;
    e.preventDefault();
    const info = this.getInfo(this.selectedNode)?.fahrweg;
    if (!info) return;
    this.fwDrag = null;
    this.removeFahrwegPoint(info.nodes, f.properties.move as string, f.properties.index as number);
    this.suppressClickUntil = performance.now() + 300;
  }

  /** Punkt einer Fahrbeziehung entfernen (Kartenfenster, Entf, Rechtsklick) */
  removeFahrwegPoint(nodes: string[], move: string, index: number) {
    this.fwSelPoint = null;
    this.editFahrwegMove(nodes, move, (m) => {
      m.bends = (m.bends ?? []).filter((_, i) => i !== index);
    });
  }

  /** Entf: gewählten Punkt entfernen */
  removeSelectedFahrwegPoint(): boolean {
    const sel = this.fwSelPoint;
    const info = sel && this.selectedNode ? this.getInfo(this.selectedNode)?.fahrweg : undefined;
    if (!sel || !info) return false;
    this.removeFahrwegPoint(info.nodes, sel.move, sel.index);
    return true;
  }

  /** Ziehen: Linie bzw. Punkt folgt sofort (Vorschau); Fläche nach kurzer Pause bzw. beim Loslassen */
  private moveFahrweg(e: MapMouseEvent) {
    const d = this.fwDrag!;
    if (!d.moved) {
      if (Math.hypot(e.point.x - d.start.x, e.point.y - d.start.y) < 3) return;
      d.moved = true;
      this.map.getCanvas().style.cursor = 'grabbing';
      this.fwHover = null;
      const net = this.store.project.net;
      const inK = new Set(d.nodes);
      this.onDragStart(new Set(Object.values(net.corridors).filter((c) => inK.has(c.a) || inK.has(c.b)).map((c) => c.id)));
    }
    if (d.kind === 'stop') {
      const st = d.stop!;
      const proj = localProjection(st.ref[0]);
      const s = nearestOn(st.ref.map(proj.fwd), proj.fwd(e.lngLat.toArray() as LngLat)).s;
      // eigene Haltlinie: Anteil der gezeichneten Spur; gemeinsame: Abstand vor dem Ende der Zufahrt
      const value = st.move ? Math.round((s / Math.max(1, st.drawn)) * 1000) / 1000 : Math.round((st.sIn - s) * 10) / 10;
      d.stopS = s;
      if (value !== d.stopValue) {
        d.stopValue = value;
        d.dirty = true;
      }
    } else {
      let m = d.proj.fwd(e.lngLat.toArray() as LngLat);
      if (this.fwDir === 'across' && d.normal) {
        const k = m[0] * d.normal[0] + m[1] * d.normal[1];
        m = [d.normal[0] * k, d.normal[1] * k];
      }
      const bend: FahrwegBend = { ...d.bend!, dx: Math.round((d.base.dx + m[0]) * 20) / 20, dy: Math.round((d.base.dy + m[1]) * 20) / 20 };
      const key = `${bend.dx},${bend.dy}`;
      if (key === d.last) return;
      d.last = key;
      const list = [...d.bends0];
      if (d.index !== undefined && d.index < d.bends0.length) list[d.index] = bend;
      else {
        d.index = d.bends0.length;
        list.push(bend);
      }
      d.bends = list;
      d.dirty = true;
    }
    this.refreshFahrwegOverlay(this.selectedNode ? this.getInfo(this.selectedNode)?.fahrweg : undefined);
    clearTimeout(d.timer);
    d.timer = setTimeout(() => this.fwDrag === d && this.commitFahrweg(d), 400);
  }

  /** gezogenen Stand übernehmen (alle Schritte eines Zugs = ein Rückgängig-Schritt) */
  private commitFahrweg(d: NonNullable<Editor['fwDrag']>) {
    clearTimeout(d.timer);
    d.timer = undefined;
    if (!d.dirty) return;
    d.dirty = false;
    if (d.kind === 'bend') {
      const bends = structuredClone(d.bends);
      this.editFahrwegMove(d.nodes, d.move, (mv) => (mv.bends = bends), d.merge);
      return;
    }
    const st = d.stop!, v = d.stopValue!;
    if (st.move) this.editFahrwegMove(d.nodes, st.move, (m) => (m.stop = v), d.merge);
    else this.editFahrweg(d.nodes, (fs) => ((fs.stops ??= {})[st.group] = v), d.merge);
  }

  /** Loslassen: Zug beenden; nur geklickt = Fahrbeziehung bzw. Punkt wählen */
  private endFahrwegDrag() {
    const d = this.fwDrag!;
    this.commitFahrweg(d);
    this.fwDrag = null;
    this.map.getCanvas().style.cursor = '';
    if (!d.moved) {
      if (d.kind === 'bend') {
        this.fwSel = d.move;
        this.fwSelPoint = d.fromHandle && d.index !== undefined ? { move: d.move, index: d.index } : null;
        this.suppressClickUntil = performance.now() + 300;
        this.onPick({ fahrweg: d.move, node: this.selectedNode }, d.origin);
      }
      return this.refreshOverlays();
    }
    this.onDragEnd();
    this.suppressClickUntil = performance.now() + 150;
    if (d.kind === 'bend' && d.index !== undefined) this.fwSelPoint = { move: d.move, index: d.index };
    this.onPick({ fahrweg: d.kind === 'bend' ? d.move : this.fwSel ?? d.move, node: this.selectedNode }, d.origin);
    this.onChange();
  }

  /** Spurenden und Verbindungskurven des gewählten Knotens bzw. der Verziehung zeigen */
  refreshLaneOverlay() {
    if (this.transitionEdit) return this.refreshTransitionOverlay();
    const info = this.laneEdit && this.selectedNode ? this.getInfo(this.selectedNode) : undefined;
    if (!info) {
      setData(this.map, 'lane-links', EMPTY);
      setData(this.map, 'lane-ends', EMPTY);
      return;
    }
    const sel = this.selectedLane;
    setData(this.map, 'lane-links', {
      type: 'FeatureCollection',
      features: info.links.map((l) => ({
        type: 'Feature',
        properties: { move: l.bike ? 'bike' : l.move, active: l.from === sel, dim: !!sel && l.from !== sel },
        geometry: { type: 'LineString', coordinates: l.pts },
      })),
    });
    setData(this.map, 'lane-ends', {
      type: 'FeatureCollection',
      features: info.lanes.map((l) => point(l.pos, { id: l.id, kind: l.kind, bike: l.bike, selected: l.kind === 'in' && l.id === sel })),
    });
  }

  private refreshTransitionOverlay() {
    const t = this.getTransition(this.transitionEdit!);
    if (!t) {
      setData(this.map, 'lane-links', EMPTY);
      setData(this.map, 'lane-ends', EMPTY);
      return;
    }
    const pos = new Map(t.ends.map((e) => [`${e.side}:${e.id}`, e.pos]));
    const sel = this.selectedLane;
    setData(this.map, 'lane-links', {
      type: 'FeatureCollection',
      features: t.pairs
        .filter((p) => p.a && p.b)
        .map((p) => ({
          type: 'Feature',
          properties: { move: 'straight', active: p.a === sel, dim: !!sel && p.a !== sel },
          geometry: { type: 'LineString', coordinates: [pos.get(`a:${p.a}`)!, pos.get(`b:${p.b}`)!] },
        })),
    });
    setData(this.map, 'lane-ends', {
      type: 'FeatureCollection',
      features: t.ends.map((e) => point(e.pos, { id: e.id, kind: e.side === 'a' ? 'in' : 'out', selected: e.id === sel && e.side === 'a' })),
    });
  }

  /** Klick in der Verziehung: Streifen davor wählen, dann Streifen danach verbinden */
  private transitionClick(id: string, kind: 'in' | 'out') {
    const key = this.transitionEdit!;
    const current = this.store.project.stripLinks?.[`${key}|${id}`];
    if (kind === 'in') {
      this.selectedLane = this.selectedLane === id ? null : id;
      return this.refreshLaneOverlay();
    }
    const a = this.selectedLane;
    // mit gewähltem Streifen davor: verbinden bzw. wieder lösen; sonst „entsteht neu“ umschalten
    const value = a ? (current === a ? undefined : a) : current === '' ? undefined : '';
    this.store.edit((net) => setStripLink(net, key, id, value), { reason: 'structure' });
  }

  /** Klick auf ein Spurende: Zufahrt wählen bzw. Verbindung zur Ausfahrt umschalten */
  private laneClick(e: MapMouseEvent): boolean {
    if (!this.transitionEdit && (!this.laneEdit || !this.selectedNode)) return false;
    const box: [PointLike, PointLike] = [
      [e.point.x - 6, e.point.y - 6],
      [e.point.x + 6, e.point.y + 6],
    ];
    const hit = this.map.queryRenderedFeatures(box, { layers: ['lane-ends'] })[0];
    if (!hit) return false;
    const { id, kind } = hit.properties as { id: string; kind: 'in' | 'out' };
    if (this.transitionEdit) {
      this.transitionClick(id, kind);
      return true;
    }
    if (kind === 'in') {
      this.selectedLane = this.selectedLane === id ? null : id;
      this.refreshLaneOverlay();
      return true;
    }
    if (!this.selectedLane || !this.selectedNode) return true;
    const key = this.selectedNode;
    const lane = this.selectedLane;
    const info = this.getInfo(key);
    this.store.edit(
      (net) => {
        // im Kreuzungsbereich gelten die Einstellungen aller Knoten zusammen
        const area = areaOf(net, key, info);
        const st = structuredClone(area.settings ?? defaultJunction());
        const conns = (st.connections ??= {});
        const current = conns[lane] ?? info?.links.filter((l) => l.from === lane).map((l) => l.to) ?? [];
        conns[lane] = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
        setClusterJunction(net, area.members, st);
      },
      { reason: 'structure' },
    );
    return true;
  }

  // ---- Interaktion ------------------------------------------------------

  /** läuft schon ein Zug (anderer Griff an derselben Stelle)? */
  private dragging() {
    return !!(this.drag || this.roadDrag || this.widthDrag || this.groupDrag || this.stopDrag || this.fwDrag);
  }

  /** Kreuzungsanlage des gewählten Knotens (aus der Darstellung) */
  private anlageOf(id: string | null) {
    return id ? this.getInfo(id)?.anlage : undefined;
  }

  /** Griff der ganzen Anlage: Mitte ihrer Knoten */
  private anlagePoint(id: string): LngLat | null {
    const a = this.anlageOf(id);
    const net = this.store.project.net;
    const pts = a?.nodes.map((n) => net.nodes[n]?.pos).filter((p): p is LngLat => !!p) ?? [];
    if (!pts.length) return null;
    return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
  }

  /** Haltlinien der Zufahrten (Mitte der Zufahrtsstreifen) am gewählten Knoten bzw. seiner Anlage */
  private stopHandles(id: string): Feature[] {
    const info = this.getInfo(id);
    if (!info) return [];
    const parts = info.anlage?.parts ?? [info.key];
    const out: Feature[] = [];
    for (const part of parts) {
      const pi = this.getInfo(part);
      if (!pi) continue;
      const byArm = new Map<string, LngLat[]>();
      for (const l of pi.lanes) if (l.kind === 'in' && !l.bike && l.stop) (byArm.get(l.armId) ?? byArm.set(l.armId, []).get(l.armId)!).push(l.stop);
      for (const [armId, pts] of byArm) {
        const arm = pi.arms.find((a) => a.armId === armId);
        if (!arm || arm.free) continue;
        out.push(point([pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length], { arm: armId, node: arm.node }));
      }
    }
    return out;
  }

  private startStopDrag(e: MapLayerMouseEvent) {
    const f = e.features?.[0];
    if (this.mode !== 'select' || !f || e.originalEvent.button !== 0 || this.dragging() || this.laneEdit) return;
    const { arm, node } = f.properties as { arm: string; node: string };
    const net = this.store.project.net;
    const i = arm.lastIndexOf(':');
    const c = net.corridors[arm.slice(0, i)];
    if (!c || c[arm.slice(i + 1) as 'a' | 'b'] !== node) return;
    e.preventDefault();
    const pts = corridorPoints(net, c);
    this.stopDrag = { node, arm, line: arm.endsWith(':a') ? pts : pts.slice().reverse(), merge: `drag:${++this.dragSeq}`, moved: false, start: { x: e.point.x, y: e.point.y } };
  }

  private startVertexDrag(e: MapLayerMouseEvent) {
    const f = e.features?.[0];
    if (this.mode !== 'select' || !f || e.originalEvent.button !== 0 || this.dragging()) return;
    const index = f.properties!.index as number;
    const net = this.store.project.net;
    let target: NetDrag | null = null;
    if (index === -2) {
      const a = this.anlageOf(this.selectedNode);
      if (!a) return;
      e.preventDefault();
      const nodes = new Map(a.nodes.filter((n) => net.nodes[n]).map((n) => [n, [...net.nodes[n].pos] as LngLat]));
      // Verbindungsstücke zwischen den Knoten der Anlage wandern mit
      const shapes = new Map(Object.values(net.corridors).filter((c) => nodes.has(c.a) && nodes.has(c.b)).map((c) => [c.id, c.shape.map((q) => [q[0], q[1]] as LngLat)]));
      this.groupDrag = { origin: e.lngLat.toArray() as LngLat, start: { x: e.point.x, y: e.point.y }, moved: false, merge: `drag:${++this.dragSeq}`, nodes, shapes };
      return;
    }
    if (index < 0) {
      if (this.selectedNode && net.nodes[this.selectedNode]) target = { kind: 'node', id: this.selectedNode };
    } else if (this.selectedId) {
      const ref = this.store.pointRef(this.selectedId, index);
      const c = net.corridors[this.selectedId];
      if (ref && c && (ref.kind === 'a' || ref.kind === 'b')) target = { kind: 'node', id: c[ref.kind] };
      else if (ref?.kind === 'shape') target = { kind: 'shape', cid: c.id, i: ref.i };
    }
    if (!target) return;
    e.preventDefault();
    const merge = `drag:${++this.dragSeq}`;
    // Alt: nur diese Straße vom Knoten lösen und ihr Ende allein bewegen
    if (e.originalEvent.altKey && target.kind === 'node' && this.selectedId && index >= 0 && corridorsAt(net, target.id).length > 1) {
      const c = net.corridors[this.selectedId];
      const end = c.a === target.id ? 'a' : 'b';
      target = { kind: 'node', id: this.store.edit((n) => detachEnd(n, c.id, end, 0.01), { reason: 'structure', merge }) };
    }
    this.startDrag(target, e.point, merge);
  }

  private startDrag(target: NetDrag, at: { x: number; y: number }, merge: string, insert?: LngLat) {
    // Ebene „active“ erst bei Bewegung (Klick bleibt Klick)
    this.drag = { ...target, start: { x: at.x, y: at.y }, moved: false, merge, insert };
  }

  /** Mittelpunkt einer Strecke ziehen: neuer Stützpunkt der Straße an dieser Stelle */
  private startMidpointDrag(e: MapLayerMouseEvent) {
    const f = e.features?.[0];
    if (this.mode !== 'select' || !f || !this.selectedId || e.originalEvent.button !== 0 || this.dragging()) return;
    const c = this.store.project.net.corridors[this.selectedId];
    const refs = this.store.refs[this.selectedId];
    if (!c || !refs) return;
    e.preventDefault();
    // Stützpunkte vor der Strecke zählen (Hilfspunkte an Abschnittsgrenzen sind keine)
    const index = f.properties!.index as number;
    const pos = refs.slice(0, index + 1).filter((r) => r.kind === 'shape').length;
    // eingefügt wird erst bei der ersten Bewegung
    this.startDrag({ kind: 'shape', cid: c.id, i: pos }, e.point, `drag:${++this.dragSeq}`, e.lngLat.toArray() as LngLat);
  }

  /** Rechtsklick auf einen Punkt: Stützpunkt entfernen bzw. freies Ende auf den nächsten Punkt kürzen */
  private deleteVertex(e: MapLayerMouseEvent) {
    const f = e.features?.[0];
    if (!f || !this.selectedId) return;
    const net = this.store.project.net;
    const c = net.corridors[this.selectedId];
    const ref = this.store.pointRef(this.selectedId, f.properties!.index as number);
    if (!c || !ref) return;
    e.preventDefault();
    if (ref.kind === 'shape') this.store.edit((n) => removeShapePoint(n, c.id, ref.i), { reason: 'structure' });
    else if (ref.kind === 'a' || ref.kind === 'b') {
      const end = ref.kind;
      this.store.edit((n) => shortenFreeEnd(n, c.id, end), { reason: 'structure' });
    }
  }

  /** Klick auf die Fläche der gewählten Straße und ziehen: ganze Straße verschieben */
  private startRoadDrag(e: MapMouseEvent) {
    if (this.mode !== 'select' || !this.selectedId || e.originalEvent.button !== 0 || this.laneEdit || this.dragging()) return;
    const p = e.point;
    const handles = this.map.queryRenderedFeatures([p.x, p.y], { layers: ['edit-vertices', 'edit-midpoints', 'width-handles', 'stop-handles', 'fahrweg-handles-hit', 'fahrweg-hit'] });
    if (handles.length) return;
    const box: [PointLike, PointLike] = [
      [p.x - 2, p.y - 2],
      [p.x + 2, p.y + 2],
    ];
    const road = this.store.road(this.selectedId);
    const c = this.store.project.net.corridors[this.selectedId];
    // auch die Kreuzungsflächen an den Knoten der gewählten Straße gehören zum Greifbereich
    const nodes = new Set(c ? [c.a, c.b] : []);
    const hit = this.map
      .queryRenderedFeatures(box, { layers: SURFACE_LAYERS })
      .find((f) => f.properties?.roadId === this.selectedId || (f.properties?.node && nodes.has(f.properties.node)));
    if (!hit || !road || !c) return;
    e.preventDefault();
    // erst ab 4 px Bewegung wird verschoben — ein einfacher Klick wählt weiter einen Streifen
    this.roadDrag = { cid: c.id, origin: e.lngLat.toArray() as LngLat, start: { x: p.x, y: p.y }, moved: false, detach: e.originalEvent.altKey, merge: `drag:${++this.dragSeq}`, shape: [], nodes: new Map() };
  }

  /** Griff an einer Streifenkante: Breite ändern, die Kante folgt der Maus */
  private startWidthDrag(e: MapLayerMouseEvent) {
    const f = e.features?.[0];
    const road = this.store.road(this.selectedId);
    if (this.mode !== 'select' || !f || !road || e.originalEvent.button !== 0 || this.dragging()) return;
    e.preventDefault();
    const h = this.widthHandleFrame(road);
    if (!h) return;
    const k = f.properties!.k as number;
    const boundary = edgeOffset(h.profile, k);
    const event = this.store.eventOf(road.id, Math.min(this.selectedSection, road.sections?.length ?? 0));
    this.widthDrag = { cid: road.id, event, k, merge: `drag:${++this.dragSeq}`, origin: h.p, n: h.n, proj: h.proj, widths: h.profile.map((x) => x.width), boundary };
    this.onDragStart(new Set([road.id]));
  }

  /** Lage der Breiten-Griffe: Mitte des gewählten Abschnitts, quer zur Straße */
  private widthHandleFrame(road: Road) {
    const k = Math.min(this.selectedSection, road.sections?.length ?? 0);
    const from = k === 0 ? 0 : road.sections![k - 1].index;
    const to = road.sections?.[k]?.index ?? road.points.length - 1;
    const pts = road.points.slice(from, to + 1);
    if (pts.length < 2) return null;
    const proj = localProjection(pts[0]);
    const local = pts.map(proj.fwd);
    const total = local.reduce((s, q, i) => (i ? s + Math.hypot(q[0] - local[i - 1][0], q[1] - local[i - 1][1]) : 0), 0);
    let acc = 0;
    for (let i = 1; i < local.length; i++) {
      const [a, b] = [local[i - 1], local[i]];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (acc + l >= total / 2 && l > 0) {
        const u = (total / 2 - acc) / l;
        const p: Vec = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
        const n: Vec = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
        return { p, n, proj, profile: sectionProfile(road, k) };
      }
      acc += l;
    }
    return null;
  }

  private onMove(e: MapMouseEvent) {
    if (EXTERNAL.includes(this.mode)) return;
    if (this.fwDrag) return this.moveFahrweg(e);
    if (this.mode === 'select' && !this.dragging() && this.hoverFahrweg(e)) return;
    if (this.roadDrag) {
      const rd = this.roadDrag;
      const net = this.store.project.net;
      const c = net.corridors[rd.cid];
      if (!c) return;
      if (!rd.moved) {
        if (Math.hypot(e.point.x - rd.start.x, e.point.y - rd.start.y) < 4) return;
        rd.moved = true;
        // Alt: angeschlossene Straßen bleiben, wo sie sind — diese Straße bekommt eigene Enden
        if (rd.detach)
          this.store.edit((n) => {
            for (const end of ['a', 'b'] as const) if (corridorsAt(n, c[end]).length > 1) detachEnd(n, c.id, end, 0.01);
          }, { reason: 'structure', merge: rd.merge });
        rd.shape = c.shape.map((q) => [q[0], q[1]] as LngLat);
        for (const k of [c.a, c.b]) rd.nodes.set(k, [...net.nodes[k].pos] as LngLat);
        this.map.getCanvas().style.cursor = 'grabbing';
        const touched = new Set([c.id, ...[c.a, c.b].flatMap((k) => corridorsAt(net, k).map((x) => x.id))]);
        this.onDragStart(touched);
      }
      const [lng, lat] = e.lngLat.toArray();
      const [dx, dy] = [lng - rd.origin[0], lat - rd.origin[1]];
      this.store.edit(
        (n) => {
          touchCorridor(n, c.id);
          c.shape = rd.shape.map((q) => [q[0] + dx, q[1] + dy] as LngLat);
          for (const [k, q] of rd.nodes) moveNode(n, k, [q[0] + dx, q[1] + dy]);
        },
        { reason: 'geometry', merge: rd.merge },
      );
      return;
    }
    if (this.groupDrag) {
      const g = this.groupDrag;
      const net = this.store.project.net;
      if (!g.moved) {
        if (Math.hypot(e.point.x - g.start.x, e.point.y - g.start.y) < 3) return;
        g.moved = true;
        this.map.getCanvas().style.cursor = 'grabbing';
        this.onDragStart(new Set([...g.nodes.keys()].flatMap((k) => (net.nodes[k] ? corridorsAt(net, k).map((c) => c.id) : []))));
      }
      const [lng, lat] = e.lngLat.toArray();
      const [dx, dy] = [lng - g.origin[0], lat - g.origin[1]];
      this.store.edit(
        (n) => {
          for (const [id, shape] of g.shapes) {
            if (!n.corridors[id]) continue;
            touchCorridor(n, id);
            n.corridors[id].shape = shape.map((q) => [q[0] + dx, q[1] + dy] as LngLat);
          }
          for (const [k, q] of g.nodes) if (n.nodes[k]) moveNode(n, k, [q[0] + dx, q[1] + dy]);
        },
        { reason: 'geometry', merge: g.merge },
      );
      return;
    }
    if (this.stopDrag) {
      const d = this.stopDrag;
      if (!d.moved) {
        if (Math.hypot(e.point.x - d.start.x, e.point.y - d.start.y) < 2) return;
        d.moved = true;
        this.map.getCanvas().style.cursor = 'grabbing';
      }
      // Abstand vom Knoten entlang der Mittellinie des Arms
      const proj = localProjection(d.line[0]);
      const q = d.line.map(proj.fwd), m = proj.fwd(e.lngLat.toArray() as LngLat);
      let best = { d: Infinity, s: 0 }, acc = 0;
      for (let i = 1; i < q.length; i++) {
        const [a, b] = [q[i - 1], q[i]];
        const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
        if (l < 1e-9) continue;
        const t = Math.max(0, Math.min(1, ((m[0] - a[0]) * dx + (m[1] - a[1]) * dy) / (l * l)));
        const dd = Math.hypot(a[0] + dx * t - m[0], a[1] + dy * t - m[1]);
        if (dd < best.d) best = { d: dd, s: acc + t * l };
        acc += l;
      }
      const s = Math.round(Math.min(best.s, 60) * 2) / 2;
      const info = this.getInfo(d.node);
      this.store.edit(
        (net) => {
          const area = areaOf(net, d.node, info);
          const st = structuredClone(area.settings ?? defaultJunction());
          st.stopAt = { ...st.stopAt, [d.arm]: s };
          setClusterJunction(net, area.members, st);
        },
        { reason: 'structure', merge: d.merge },
      );
      return;
    }
    if (this.widthDrag) {
      const w = this.widthDrag;
      const profile = this.store.project.net.corridors[w.cid]?.cross[w.event]?.profile;
      if (!profile) return;
      const m = w.proj.fwd(e.lngLat.toArray() as LngLat);
      const o = (m[0] - w.origin[0]) * w.n[0] + (m[1] - w.origin[1]) * w.n[1];
      // Kante folgt der Maus. Wie stark sie sich mit der Breite bewegt, hängt davon ab, ob der
      // Streifen zur Fahrbahn gehört (deren Mitte bleibt auf der Linie) — daher ausrechnen
      const i = Math.max(0, w.k);
      const trial = (width: number) => edgeOffset(profile.map((x, j) => ({ ...x, width: j === i ? width : w.widths[j] })), w.k);
      const slope = trial(w.widths[i] + 1) - trial(w.widths[i]) || 1;
      const width = Math.max(0.3, Math.round((w.widths[i] + (o - w.boundary) / slope) * 20) / 20);
      if (profile[i].width === width) return;
      this.store.edit(
        (net) => {
          touchCorridor(net, w.cid);
          net.corridors[w.cid].cross[w.event].profile[i].width = width;
        },
        { reason: 'geometry', merge: w.merge },
      );
      return;
    }
    const noSnap = this.noSnap(e);
    if (this.drag) {
      const d = this.drag;
      if (!d.moved) {
        if (Math.hypot(e.point.x - d.start.x, e.point.y - d.start.y) < 2) return;
        d.moved = true;
        const n = this.store.project.net;
        this.onDragStart(new Set(d.kind === 'node' ? corridorsAt(n, d.id).map((c) => c.id) : [d.cid]));
      }
      if (d.insert && d.kind === 'shape') {
        const { cid, i, insert } = d;
        d.insert = undefined;
        this.store.edit((n) => insertShapePoint(n, cid, i, insert), { reason: 'geometry', merge: d.merge });
      }
      const net = this.store.project.net;
      // nicht auf sich selbst einrasten: Punkte des gezogenen Knotens bzw. Stützpunkts übergehen
      const skip = this.dragMembers();
      // freies Straßenende (nur eine Straße): großzügig einrasten
      const free = d.kind === 'node' && corridorsAt(net, d.id).length === 1;
      const s = noSnap ? null : this.snap(e.point, e.lngLat.toArray() as LngLat, skip, free);
      const p = s ? s.p : (e.lngLat.toArray() as LngLat);
      if (d.kind === 'node') this.dragLabel(e.point, s?.snapped ? p : null, d.id);
      // nur die betroffenen Straßenzüge werden neu abgeleitet — große Netze bleiben flüssig
      this.store.edit((n) => (d.kind === 'node' ? moveNode(n, d.id, p) : moveShapePoint(n, d.cid, d.i, p)), { reason: 'geometry', merge: d.merge, onTop: d.kind === 'node' ? d.id : undefined });
      return;
    }
    if (this.mode === 'curve') {
      const s = noSnap ? { p: e.lngLat.toArray() as LngLat, snapped: false } : this.snap(e.point, e.lngLat.toArray() as LngLat);
      this.hover = s.p;
      this.hoverSnapped = s.snapped;
      this.arc = this.curveArc(s.p);
      this.showLabel(e.point);
      this.refreshOverlays();
      this.onDraft();
      return;
    }
    if (this.mode === 'draw') {
      const s = noSnap ? { p: e.lngLat.toArray() as LngLat, snapped: false, guide: null } : this.snapDraw(e.point, e.lngLat.toArray() as LngLat);
      this.hover = s.p;
      this.hoverSnapped = s.snapped;
      this.guide = s.guide;
      this.showLabel(e.point);
      this.refreshOverlays();
      this.onDraft();
      return;
    }
    const overVertex =
      this.selectedId || this.selectedNode
        ? this.map.queryRenderedFeatures(e.point, { layers: ['edit-vertices', 'edit-midpoints', 'width-handles', 'stop-handles'] }).length > 0
        : false;
    this.map.getCanvas().style.cursor = overVertex ? 'move' : '';
  }

  private endDrag() {
    if (this.fwDrag) return this.endFahrwegDrag();
    if (this.groupDrag || this.stopDrag) {
      const moved = (this.groupDrag ?? this.stopDrag)!.moved;
      const group = !!this.groupDrag;
      this.groupDrag = null;
      this.stopDrag = null;
      if (!moved) return;
      this.map.getCanvas().style.cursor = '';
      if (group) this.onDragEnd();
      this.suppressClickUntil = performance.now() + 100;
      this.onChange();
      return;
    }
    if (this.roadDrag) {
      const { moved } = this.roadDrag;
      this.roadDrag = null;
      if (!moved) return; // nur geklickt: normale Auswahl per click-Ereignis
      this.map.getCanvas().style.cursor = '';
      this.onDragEnd();
      this.suppressClickUntil = performance.now() + 100;
      // Verschieben ändert die Verknüpfung nicht (hin und zurück ergibt wieder denselben Stand)
      this.onChange();
      return;
    }
    if (this.widthDrag) {
      this.widthDrag = null;
      this.onDragEnd();
      this.suppressClickUntil = performance.now() + 100;
      this.onChange();
      return;
    }
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    this.showLabel(null);
    if (!d.moved) return;
    this.onDragEnd();
    this.suppressClickUntil = performance.now() + 100;
    // Knoten auf einen anderen Knoten oder eine Straße gezogen: ausdrücklich verbinden
    // (nur einrasten — neue Kreuzungen entstehen beim Ziehen nicht)
    if (d.kind === 'node' && this.store.project.net.nodes[d.id]) {
      const merged = this.store.edit(
        (net) => {
          const own = new Set(corridorsAt(net, d.id).map((c) => c.id));
          const there = anchorAt(net, net.nodes[d.id].pos, 0.05, d.id, own);
          if ('node' in there) mergeNodes(net, there.node, d.id);
          else if ('corridor' in there) mergeNodes(net, splitCorridor(net, there.corridor, there.at), d.id);
          return !('pos' in there);
        },
        { reason: 'structure', merge: d.merge },
      );
      if (merged && this.selectedNode === d.id) this.selectedNode = null;
    }
    this.onChange();
  }

  /** Punkte der abgeleiteten Straßen, die gerade gezogen werden (für das Einrasten übergehen) */
  private dragMembers(): Member[] {
    const d = this.drag;
    if (!d) return [];
    const net = this.store.project.net;
    const out: Member[] = [];
    const ids = d.kind === 'node' ? corridorsAt(net, d.id).map((c) => c.id) : [d.cid];
    for (const id of ids) {
      const r = this.store.road(id);
      const c = net.corridors[id];
      if (!r || !c) continue;
      (this.store.refs[id] ?? []).forEach((ref, index) => {
        const hit =
          d.kind === 'node'
            ? (ref.kind === 'a' && c.a === d.id) || (ref.kind === 'b' && c.b === d.id)
            : ref.kind === 'shape' && ref.i === d.i;
        if (hit) out.push({ road: r, index });
      });
    }
    return out;
  }

  private onClick(e: MapMouseEvent) {
    if (performance.now() < this.suppressClickUntil || EXTERNAL.includes(this.mode)) return;
    if (this.mode === 'split') return this.splitAt(e);
    if (this.laneClick(e)) return;
    if (this.mode === 'curve') return this.curveClick(e);
    if (this.mode === 'draw') {
      const p = this.noSnap(e) ? (e.lngLat.toArray() as LngLat) : this.snapDraw(e.point, e.lngLat.toArray() as LngLat).p;
      this.draft.push(p);
      this.guide = null;
      this.refreshOverlays();
      this.onDraft();
      return;
    }
    const box: [PointLike, PointLike] = [
      [e.point.x - 3, e.point.y - 3],
      [e.point.x + 3, e.point.y + 3],
    ];
    // Schatten und Tunnelöffnungen lassen Klicks durch
    const hit = this.map.queryRenderedFeatures(box, { layers: SURFACE_LAYERS }).find((f) => !f.properties?.pass);
    if (hit?.properties?.node) this.selectNode(hit.properties.node as string);
    else this.select((hit?.properties?.roadId as string) ?? null, (hit?.properties?.section as number) ?? 0, (hit?.properties?.stripId as string) ?? null);
    this.onPick(hit?.properties ?? null, e.lngLat.toArray() as [number, number]);
  }

  /** Teilt die gewählte Straße an der angeklickten Stelle in einen neuen Abschnitt. */
  private splitAt(e: MapMouseEvent) {
    const road = this.store.road(this.selectedId);
    const net = this.store.project.net;
    const c = road && net.corridors[road.id];
    if (!road || !c) return this.setMode('select');
    const { at, d } = locateOnCorridor(net, c.id, e.lngLat.toArray() as LngLat);
    const mpp = this.mpp(e.lngLat.toArray() as LngLat);
    if (d > Math.max(25, this.halfWidthPx(road, e.lngLat.toArray() as LngLat)) * mpp) return;
    if (at <= 1e-4 || at >= 1 - 1e-4) return this.setMode('select');
    // Abschnittsgrenze an der Lage — es werden keine Stützpunkte eingefügt
    const k = this.store.edit((n) => addBoundary(n, c.id, at), { reason: 'structure' });
    this.selectedSection = this.store.sectionOf(c.id, k);
    this.mode = 'select';
    this.map.getCanvas().style.cursor = '';
    this.refreshOverlays();
    this.onChange();
  }

  /** Meter je Pixel an der Stelle */
  private mpp(at: LngLat) {
    return (40075016.686 * Math.cos((at[1] * Math.PI) / 180)) / (512 * 2 ** this.map.getZoom());
  }

  /** Halbe Straßenbreite in Pixeln — so weit „zieht“ eine Straße an */
  private halfWidthPx(road: Road, at: LngLat) {
    const half = road.profile.reduce((s, x) => s + x.width, 0) / 2;
    return half / this.mpp(at);
  }

  /** Straßen in der Nähe einer Bildschirmstelle (Raster statt aller Straßen) */
  private roadsNear(px: { x: number; y: number }, radiusPx: number): Road[] {
    const at = this.map.unproject([px.x, px.y]).toArray() as LngLat;
    const out: Road[] = [];
    // bis zur halben Breite breiter Straßen
    for (const id of this.store.index.near(at, radiusPx * this.mpp(at) + 25).corridors) {
      const r = this.store.road(id);
      if (r) out.push(r);
    }
    return out;
  }

  /**
   * Fängt an Straßenenden (überall auf der Fahrbahn nahe dem Ende), an Stützpunkten und
   * auf Mittellinien — so entstehen gemeinsame Knoten, aus denen Kreuzungen und
   * nahtlose Übergänge berechnet werden.
   */
  /** Fang: Punkte und Linien nach Abstand */
  private snap(px: { x: number; y: number }, fallback: LngLat, skip: Member[] = [], generous = true): { p: LngLat; snapped: boolean; kind?: 'point' | 'line'; road?: Road } {
    const skipped = (r: Road, i: number) => skip.some((s) => s.road === r && s.index === i);
    const roads = this.roadsNear(px, SNAP_PX + 6);
    let best: { p: LngLat; score: number; kind: 'point' | 'line'; road?: Road } | null = null;
    const offer = (p: LngLat, d: number, radius: number, kind: 'point' | 'line', favor: number, road?: Road) => {
      if (d < radius && (!best || d - favor < best.score)) best = { p, score: d - favor, kind, road };
    };
    const dist = (p: LngLat) => {
      const q = this.map.project(p);
      return Math.hypot(q.x - px.x, q.y - px.y);
    };
    // Brücken und Tunnel liegen nicht auf dem Gelände: nur ihre Enden fangen
    const inside = (r: Road, i: number) => !!r.structures?.some((x) => x.layer !== 0 && x.from < i && i < x.to);
    // Enden großzügig, Stützpunkte knapp; Abstand entscheidet
    for (const road of roads) {
      const last = road.points.length - 1;
      road.points.forEach((p, i) => {
        if (skipped(road, i) || inside(road, i)) return;
        const isEnd = i === 0 || i === last;
        offer(p, dist(p), isEnd && generous ? Math.max(SNAP_PX + 6, this.halfWidthPx(road, p) + 6) : SNAP_PX, 'point', isEnd ? 4 : 2, road);
      });
    }
    for (const p of this.draft) offer(p, dist(p), SNAP_PX, 'point', 2);
    // Mittellinien, Endbereich fängt das Ende
    for (const road of roads) {
      const half = this.halfWidthPx(road, road.points[0]);
      const radius = generous ? Math.max(SNAP_PX, half * 0.8) : SNAP_PX;
      const last = road.points.length - 1;
      const pp = road.points.map((q) => this.map.project(q));
      let total = 0;
      for (let i = 1; i <= last; i++) total += Math.hypot(pp[i].x - pp[i - 1].x, pp[i].y - pp[i - 1].y);
      let acc = 0;
      for (let i = 0; i < last; i++) {
        const [pa, pb] = [pp[i], pp[i + 1]];
        const dx = pb.x - pa.x, dy = pb.y - pa.y;
        const l2 = dx * dx + dy * dy;
        const segLen = Math.sqrt(l2);
        if (l2 < 1 || skipped(road, i) || skipped(road, i + 1) || levelOf(road, i) !== 0) {
          acc += segLen;
          continue;
        }
        const t = Math.max(0, Math.min(1, ((px.x - pa.x) * dx + (px.y - pa.y) * dy) / l2));
        const d = Math.hypot(pa.x + t * dx - px.x, pa.y + t * dy - px.y);
        const along = acc + t * segLen;
        acc += segLen;
        if (d >= radius) continue;
        const [a, b] = [road.points[i], road.points[i + 1]];
        let p: LngLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        let kind: 'point' | 'line' = 'line';
        const zone = generous ? Math.max(SNAP_PX, half) : 0;
        if (along < zone && !skipped(road, 0) && !inside(road, 0)) [p, kind] = [road.points[0], 'point'];
        else if (total - along < zone && !skipped(road, last) && !inside(road, last)) [p, kind] = [road.points[last], 'point'];
        offer(p, d, radius, kind, 0, road);
      }
    }
    const b = best as { p: LngLat; kind: 'point' | 'line'; road?: Road } | null;
    return b ? { p: [b.p[0], b.p[1]], snapped: true, kind: b.kind, road: b.road } : { p: fallback, snapped: false };
  }

  /**
   * Fang beim Zeichnen: zuerst Punkte (Straßenenden, Stützpunkte), dann Richtungen vom letzten
   * Punkt aus — geradeaus, 90° und 45° zum vorigen Stück bzw. zur Straße, an der begonnen wurde,
   * parallel oder rechtwinklig zu Straßen in der Nähe. Trifft die Richtung eine Straße, rastet der
   * Punkt genau auf dem Schnitt ein; sonst wird die Länge auf ganze Meter gerundet.
   */
  private snapDraw(px: { x: number; y: number }, fallback: LngLat): { p: LngLat; snapped: boolean; guide: Guide | null } {
    const base = this.snap(px, fallback);
    const anchor = this.draft[this.draft.length - 1];
    if (!anchor || base.kind === 'point') return { ...base, guide: null };
    const A = this.map.project(anchor);
    const unit = (x: number, y: number): Vec => {
      const l = Math.hypot(x, y) || 1;
      return [x / l, y / l];
    };
    const rot = (d: Vec, deg: number): Vec => {
      const r = (deg * Math.PI) / 180;
      return [d[0] * Math.cos(r) - d[1] * Math.sin(r), d[0] * Math.sin(r) + d[1] * Math.cos(r)];
    };
    const dirs: { d: Vec; label: string }[] = [];
    const family = (d: Vec, straight: string, square: string, diagonal: string) => {
      dirs.push({ d, label: straight });
      for (const s of [90, -90]) dirs.push({ d: rot(d, s), label: square });
      for (const s of [45, -45]) dirs.push({ d: rot(d, s), label: diagonal });
    };
    if (this.draft.length >= 2) {
      const P = this.map.project(this.draft[this.draft.length - 2]);
      family(unit(A.x - P.x, A.y - P.y), 'geradeaus', '90°', '45°');
    } else {
      // begonnen an einer Straße: Verlängerung am Ende, sonst rechtwinklig abzweigen
      const at = this.roadAt(anchor);
      if (at) {
        const { road, i, t } = at;
        const [a, b] = [this.map.project(road.points[i]), this.map.project(road.points[i + 1])];
        const d = unit(b.x - a.x, b.y - a.y);
        const atStart = i === 0 && t < 1e-6, atEnd = i === road.points.length - 2 && t > 1 - 1e-6;
        if (atStart || atEnd) family(atEnd ? d : ([-d[0], -d[1]] as Vec), 'Verlängerung', '90° zur Straße', '45° zur Straße');
        else for (const s of [90, -90, 45, -45, 135, -135]) dirs.push({ d: rot(d, s), label: Math.abs(s) === 90 ? 'rechtwinklig' : '45° zur Straße' });
      }
    }
    // Straßen in Cursornähe: parallel bzw. rechtwinklig dazu
    const close = this.roadsNear(px, 70);
    for (const road of close) {
      for (let i = 0; i < road.points.length - 1; i++) {
        const [a, b] = [this.map.project(road.points[i]), this.map.project(road.points[i + 1])];
        const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
        if (l2 < 100) continue;
        const t = Math.max(0, Math.min(1, ((px.x - a.x) * dx + (px.y - a.y) * dy) / l2));
        if (Math.hypot(a.x + t * dx - px.x, a.y + t * dy - px.y) > 60) continue;
        const d = unit(dx, dy);
        for (const s of [0, 180]) dirs.push({ d: rot(d, s), label: `parallel zu ${road.name}` });
        for (const s of [90, -90]) dirs.push({ d: rot(d, s), label: `rechtwinklig zu ${road.name}` });
      }
    }

    // passendste Richtung: Fangzone wächst mit dem Abstand (etwa 5°), mindestens 6, höchstens 14 px
    let hit: { d: Vec; label: string; along: number; perp: number } | null = null;
    for (const { d, label } of dirs) {
      const vx = px.x - A.x, vy = px.y - A.y;
      const along = vx * d[0] + vy * d[1];
      const perp = Math.abs(vx * d[1] - vy * d[0]);
      if (along < 12 || perp > Math.min(14, Math.max(6, along * 0.09))) continue;
      if (!hit || perp < hit.perp - 0.5) hit = { d, label, along, perp };
    }
    if (!hit) return { ...base, guide: null };

    const mpp = (40075016.686 * Math.cos((anchor[1] * Math.PI) / 180)) / (512 * 2 ** this.map.getZoom());
    const guide = (along: number, label: string): Guide => ({
      from: anchor,
      to: this.map.unproject([A.x + hit!.d[0] * (along + 80), A.y + hit!.d[1] * (along + 80)]).toArray() as LngLat,
      label,
    });
    // Schnitt des Strahls mit einer Straße nahe dem Cursor → exakt auf deren Mittellinie
    let cross: { p: LngLat; dist: number; along: number } | null = null;
    for (const road of close) {
      for (let i = 0; i < road.points.length - 1; i++) {
        if (levelOf(road, i) !== 0) continue;
        const [a, b] = [this.map.project(road.points[i]), this.map.project(road.points[i + 1])];
        const ex = b.x - a.x, ey = b.y - a.y;
        const den = hit.d[0] * ey - hit.d[1] * ex;
        if (Math.abs(den) < 1e-6) continue;
        const wx = a.x - A.x, wy = a.y - A.y;
        const s = (wx * ey - wy * ex) / den; // entlang des Strahls (px)
        const t = (wx * hit.d[1] - wy * hit.d[0]) / den; // auf der Straße (0…1)
        if (s < 12 || t < 0 || t > 1) continue;
        const dist = Math.hypot(A.x + hit.d[0] * s - px.x, A.y + hit.d[1] * s - px.y);
        if (dist > 16 || (cross && dist >= cross.dist)) continue;
        const [p, q] = [road.points[i], road.points[i + 1]];
        cross = { p: [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t], dist, along: s };
      }
    }
    if (cross) return { p: cross.p, snapped: true, guide: guide(cross.along, `${hit.label} · Anschluss`) };

    // sonst Länge auf ganze Meter
    const metres = Math.max(1, Math.round(hit.along * mpp));
    const along = metres / mpp;
    const p = this.map.unproject([A.x + hit.d[0] * along, A.y + hit.d[1] * along]).toArray() as LngLat;
    return { p, snapped: true, guide: guide(along, hit.label) };
  }

  // ---- Kurven-Werkzeug -----------------------------------------------------

  /** Vorschau-Linie: Bogen, oder gerade Linie, solange die Richtung noch gewählt wird */
  private curveLine(): LngLat[] | null {
    if (this.arc) return this.arc.pts;
    return this.curve && !this.curve.dir && this.hover ? [this.curve.start, this.hover] : null;
  }

  /** Bogen vom Anfang bis `end` mit Beschriftung: Länge · Radius · Winkel zur Zielstraße */
  private curveArc(end: LngLat): { pts: LngLat[]; label: string; endDir: Vec } | null {
    if (!this.curve?.dir) return null;
    const proj = localProjection(this.curve.start);
    const r = tangentArc([0, 0], this.curve.dir, proj.fwd(end));
    if (!r || r.length < 1) return null;
    const parts = [`${Math.round(r.length)} m`, Number.isFinite(r.radius) && r.radius < 5000 ? `r ${Math.round(r.radius)} m` : 'gerade'];
    // endet auf einer Straße: Winkel zwischen Bogenende und Straße (flach = sanftes Einfädeln)
    const at = this.roadAt(end);
    if (at) {
      const [a, b] = [proj.fwd(at.road.points[at.i]), proj.fwd(at.road.points[at.i + 1])];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const cos = Math.abs((r.endDir[0] * (b[0] - a[0]) + r.endDir[1] * (b[1] - a[1])) / l);
      parts.push(`∠ ${Math.round((Math.acos(Math.min(1, cos)) * 180) / Math.PI)}°`);
    }
    const pts = r.pts.map(proj.inv);
    pts[0] = this.curve.start;
    pts[pts.length - 1] = end;
    return { pts, label: parts.join(' · '), endDir: r.endDir };
  }

  /** Richtung aus einem Straßenende heraus (nur wenn genau eine Straße dort endet) */
  private endDirAt(p: LngLat): Vec | null {
    const net = this.store.project.net;
    const there = anchorAt(net, p, 0.01);
    if (!('node' in there)) return null;
    const arms = armsAt(net, there.node);
    if (arms.length !== 1) return null;
    const pts = corridorPoints(net, arms[0].c);
    const end: [LngLat, LngLat] = arms[0].end === 'a' ? [pts[1], pts[0]] : [pts[pts.length - 2], pts[pts.length - 1]];
    const proj = localProjection(p);
    const [a, b] = end.map(proj.fwd);
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    return l > 0.01 ? [(b[0] - a[0]) / l, (b[1] - a[1]) / l] : null;
  }

  /** 1. Klick Anfang, (2. Klick Richtung,) dann je Klick ein Bogen — weiter tangential bis Esc */
  private curveClick(e: MapMouseEvent) {
    const p = this.noSnap(e) ? (e.lngLat.toArray() as LngLat) : this.snap(e.point, e.lngLat.toArray() as LngLat).p;
    if (!this.curve) {
      this.curve = { start: p, dir: this.endDirAt(p) };
    } else if (!this.curve.dir) {
      const v = localProjection(this.curve.start).fwd(p);
      const l = Math.hypot(v[0], v[1]);
      if (l < 1) return;
      this.curve.dir = [v[0] / l, v[1] / l];
    } else {
      const arc = this.curveArc(p);
      if (!arc) return;
      this.store.edit((net) => this.addRoad(net, arc.pts[0], arc.pts.slice(1, -1), arc.pts[arc.pts.length - 1]), { reason: 'structure' });
      // tangential weiterbauen
      this.curve = { start: p, dir: arc.endDir };
    }
    this.arc = null;
    this.hover = null;
    this.showLabel(null);
    this.refreshOverlays();
    this.onDraft();
  }

  /** Fang für dieses Mausereignis aus? (Schalter aus, oder Alt gedrückt — Alt kehrt den Schalter um) */
  private noSnap(e: MapMouseEvent) {
    return e.originalEvent.altKey === this.snapping;
  }

  /** Knoten ziehen: Ziel vor dem Loslassen */
  private dragLabel(at: { x: number; y: number }, p: LngLat | null, nodeId: string) {
    let text = '';
    if (p) {
      const net = this.store.project.net;
      const own = new Set(corridorsAt(net, nodeId).map((c) => c.id));
      const there = anchorAt(net, p, 0.05, nodeId, own);
      const name = (cid: string) => net.corridors[cid]?.name || 'Straße';
      if ('node' in there) {
        const names = [...new Set(corridorsAt(net, there.node).map((c) => name(c.id)))];
        text = `verbindet mit Knoten: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ' …' : ''}`;
      } else if ('corridor' in there) text = `verbindet mit ${name(there.corridor)}`;
    }
    if (!text) {
      this.label.style.display = 'none';
      return;
    }
    this.label.textContent = text;
    this.label.dataset.guide = 'on';
    this.label.style.display = 'block';
    this.label.style.transform = `translate(${Math.round(at.x + 16)}px, ${Math.round(at.y + 14)}px)`;
  }

  /** Länge des Stücks vom letzten Punkt bis zum Cursor und die Fangart neben dem Cursor */
  private showLabel(at: { x: number; y: number } | null) {
    if (this.mode === 'curve') {
      const text = this.arc?.label ?? (this.curve && !this.curve.dir ? 'Klick legt die Anfangsrichtung fest' : '');
      if (!at || !text) {
        this.label.style.display = 'none';
        return;
      }
      this.label.textContent = text;
      this.label.dataset.guide = this.arc ? 'on' : '';
      this.label.style.display = 'block';
      this.label.style.transform = `translate(${Math.round(at.x + 16)}px, ${Math.round(at.y + 14)}px)`;
      return;
    }
    const anchor = this.draft[this.draft.length - 1];
    if (!at || !anchor || !this.hover || this.mode !== 'draw') {
      this.label.style.display = 'none';
      return;
    }
    const k = Math.cos((anchor[1] * Math.PI) / 180);
    const m = Math.hypot((this.hover[0] - anchor[0]) * 111320 * k, (this.hover[1] - anchor[1]) * 111320);
    this.label.textContent = `${m.toFixed(m < 10 ? 1 : 0).replace('.', ',')} m${this.guide ? ' · ' + this.guide.label : ''}`;
    this.label.dataset.guide = this.guide ? 'on' : '';
    this.label.style.display = 'block';
    this.label.style.transform = `translate(${Math.round(at.x + 16)}px, ${Math.round(at.y + 14)}px)`;
  }

  /** Straßenstück, auf dem ein Punkt liegt (Stützpunkt oder auf einer Strecke) */
  private roadAt(p: LngLat): { road: Road; i: number; t: number } | null {
    const same = (q: LngLat) => Math.abs(q[0] - p[0]) < 1e-8 && Math.abs(q[1] - p[1]) < 1e-8;
    for (const id of this.store.index.near(p, 1).corridors) {
      const road = this.store.road(id);
      if (!road) continue;
      const n = road.points.length;
      for (let i = 0; i < n - 1; i++) {
        if (same(road.points[i])) return { road, i, t: 0 };
        if (same(road.points[i + 1])) return { road, i, t: 1 };
        const [a, b] = [road.points[i], road.points[i + 1]];
        const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
        if (l2 < 1e-18) continue;
        const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2;
        if (t <= 0 || t >= 1) continue;
        if (Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]) < 1e-7) return { road, i, t };
      }
    }
    return null;
  }
}

/** Länge eines Linienzugs (lokal, m) */
const lengthOf = (pts: Vec[]) => pts.reduce((a, q, i) => (i ? a + Math.hypot(q[0] - pts[i - 1][0], q[1] - pts[i - 1][1]) : 0), 0);

/** Richtung bei Lage s (Sehne über ±2 m) */
function tangentOn(pts: Vec[], s: number): Vec {
  const a = pointOn(pts, Math.max(0, s - 2)), b = pointOn(pts, s + 2);
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
}

/** Punkt bei Lage s auf einem Linienzug (lokal, m) */
function pointOn(pts: Vec[], s: number): Vec {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (acc + l >= s && l > 0) {
      const u = (s - acc) / l;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u];
    }
    acc += l;
  }
  return pts[pts.length - 1];
}

function point(coordinates: LngLat, properties: Record<string, unknown>): Feature {
  return { type: 'Feature', properties, geometry: { type: 'Point', coordinates } };
}
