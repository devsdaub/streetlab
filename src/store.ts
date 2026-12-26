import { tidyImport } from './core/tidy';
import { NetIndex } from './core/index';
import { FormatError, emptyDoc, migrate, serialize, toDoc, type ProjectDoc } from './core/format';
import {
  absorbRoads,
  attachLookup,
  beginChange,
  checkChange,
  checkNet,
  deriveNode,
  deriveRoad,
  endChange,
  touchCorridor,
  touchNode,
  type Corridor,
  type Net,
  type NetChange,
  type NetNode,
  type PointRef,
} from './core/net';
import { LEGACY_KEY, Library, type ProjectMeta } from './library';
import type { JunctionSettings, Project, Road } from './model';

/** geometry = nur Lage geändert, props = Eigenschaften, structure = Straßen/Knoten hinzu/weg, load = alles neu */
export type Reason = 'geometry' | 'props' | 'structure' | 'load';
export type SaveState = 'saved' | 'saving' | 'dirty' | 'error' | 'readonly';
type Listener = (reason: Reason, source?: unknown) => void;

export interface EditOptions {
  reason?: Reason;
  /** Auslöser (Listener können eigene Änderungen übergehen) */
  source?: unknown;
  /** gleiche Kennung wie der letzte Schritt: zu einem Rückgängig-Schritt zusammenfassen (Ziehen, Tippen) */
  merge?: string;
  /** false: keinen Rückgängig-Schritt anlegen */
  undo?: boolean;
  /** gezogener Knoten, der auf einem anderen einrasten darf (Verschmelzen beim Loslassen) */
  onTop?: string;
}

/** Projektfelder, die Rückgängig kennt */
export type Field = 'name' | 'markingStyle' | 'traffic';

interface UndoEntry {
  corridors: Map<string, Corridor | undefined>;
  nodes: Map<string, NetNode | undefined>;
  fields: Map<Field, unknown>;
  merge?: string;
  /** ganzer Stand (Projekt ersetzt) */
  full?: string;
  /** Schlüsselreihenfolge vorher (nur bei Anlegen/Löschen) */
  order?: KeyOrder;
}

interface KeyOrder {
  corridors: string[];
  nodes: string[];
}

const keyOrder = (net: Net): KeyOrder => ({ corridors: Object.keys(net.corridors), nodes: Object.keys(net.nodes) });

/** legt die Änderung Objekte an oder entfernt sie? */
function structural(net: Net, ch: { corridors: Map<string, unknown>; nodes: Map<string, unknown> }) {
  for (const [id, before] of ch.corridors) if (!before !== !net.corridors[id]) return true;
  for (const [id, before] of ch.nodes) if (!before !== !net.nodes[id]) return true;
  return false;
}

/** Schlüssel in alte Reihenfolge bringen (Neues ans Ende) */
function reorder<T>(obj: Record<string, T>, order: string[]) {
  const keys = Object.keys(obj);
  const want = order.filter((k) => k in obj);
  const known = new Set(want);
  for (const k of keys) if (!known.has(k)) want.push(k);
  if (want.every((k, i) => k === keys[i])) return;
  const vals = { ...obj };
  for (const k of keys) delete obj[k];
  for (const k of want) obj[k] = vals[k];
}

/** verknüpfte Projektdatei (File System Access API) */
export interface FileLink {
  name: string;
  /** permission = nach Neuladen muss der Zugriff per Klick erneuert werden */
  state: 'ok' | 'permission' | 'error' | 'writing';
  error?: string;
}

const DEV = !!(import.meta as any).env?.DEV;
const UNDO_LIMIT = 200;
const SAVE_DELAY = 400;
/** Notkopie beim Verlassen der Seite (localStorage) */
const PENDING_KEY = 'streetlab.pending';

/**
 * Projekt mit dem Straßennetz (`project.net`) als einziger Wahrheit. Straßen, Knoteneinstellungen
 * und Streifen-Zuordnungen (`roads`, `junctions`, `stripLinks`, Schlüssel = Knoten-ID bzw. Grenze)
 * sind eine nur-lesende Sicht, die nach jeder Bearbeitung für die geänderten Objekte neu
 * abgeleitet wird.
 *
 * Bearbeiten nur über `edit()`: darin Netz-Operationen aufrufen (sie melden ihre Änderungen) bzw.
 * vor direktem Ändern `touchCorridor()` / `touchNode()`. Rückgängig speichert je Schritt nur den
 * Vorzustand der geänderten Objekte.
 */
export class Store {
  project!: Project & { net: Net };
  readonly index = new NetIndex();
  /** je abgeleiteter Straße: was jeder ihrer Punkte im Netz ist (Knoten, Stützpunkt, Hilfspunkt) */
  refs: Record<string, PointRef[]> = {};
  /** Größe des zuletzt gespeicherten Stands (Bytes) */
  savedBytes = 0;
  saveState: SaveState = 'saved';
  saveError: string | null = null;
  /** gesetzt, wenn der gespeicherte Stand nicht lesbar war — dann wird nie gespeichert */
  readonlyReason: string | null = null;
  /** Projekt, dessen gespeicherter Stand nicht lesbar war (zum Sichern der Rohdaten) */
  brokenId: string | null = null;
  /** Hinweise beim Laden (Umrechnung, Reparaturen) */
  loadNotes: string[] = [];
  projectId: string | null = null;
  file: FileLink | null = null;
  /** zuletzt geänderte Straßenzüge und Knoten (null = alles) */
  lastChange: { corridors: Set<string>; nodes: Set<string> } | null = null;

  private lib: Library | null = null;
  private handle: FileSystemFileHandle | null = null;
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  private listeners = new Set<Listener>();
  private saveListeners = new Set<(s: SaveState) => void>();
  private libListeners = new Set<() => void>();
  private roadById = new Map<string, Road>();
  /** je Objekt: seine Einträge in project.stripLinks */
  private linkKeys = new Map<string, string[]>();
  private fieldsBefore: Map<Field, unknown> | null = null;
  /** Schlüsselreihenfolge des Netzes (verworfen bei Anlegen/Löschen) */
  private keys: KeyOrder | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private rev = 0;
  private savedRev = 0;
  private saving: Promise<void> | null = null;

  private constructor(doc: ProjectDoc) {
    this.setDoc(doc);
  }

  /** Projekt nur im Speicher (Tests, Messungen) — speichert nie */
  static memory(raw: unknown = emptyDoc()): Store {
    return new Store(migrate(raw).doc);
  }

  get readonly() {
    return this.readonlyReason !== null;
  }

  // ---- Laden ---------------------------------------------------------------------

  /**
   * Aktuelles Projekt aus dem Browser laden. Ältere Einzelstände (localStorage bzw. IndexedDB
   * unter `streetlab.project.v1`) werden einmalig als Projekt übernommen. Ist der Speicher nicht
   * lesbar, startet ein leeres Projekt schreibgeschützt — der Bestand wird nie überschrieben.
   */
  static async load(): Promise<Store> {
    let lib: Library | null = null;
    let doc: ProjectDoc | null = null;
    let id: string | null = null;
    let problem: string | null = null;
    const notes: string[] = [];
    try {
      lib = await Library.open();
    } catch (e) {
      problem = `Der Browser-Speicher ist nicht lesbar (${(e as Error)?.message ?? e}).`;
    }
    if (lib) {
      // früherer Einzelstand in localStorage (auch Testszenen) — wird zum aktuellen Projekt
      let legacy: string | null = null;
      try {
        legacy = localStorage.getItem(LEGACY_KEY);
      } catch {
        /* kein localStorage */
      }
      if (legacy) {
        try {
          const m = migrate(legacy);
          const meta = await lib.create(m.doc.name, serialize(m.doc));
          await lib.setCurrent(meta.id);
          if (!lib.legacyDone) await lib.markLegacyDone();
          localStorage.removeItem(LEGACY_KEY);
          notes.push(...m.warnings);
        } catch (e) {
          problem = `Das gespeicherte Projekt ließ sich nicht übernehmen: ${(e as Error).message}`;
        }
      }
      if (!problem && !lib.legacyDone) {
        try {
          const old = await lib.readLegacy();
          if (old) {
            const m = migrate(old);
            const meta = await lib.create(m.doc.name, serialize(m.doc));
            await lib.setCurrent(meta.id);
            notes.push(`Projekt „${m.doc.name}“ aus dem früheren Speicher übernommen (${m.from})`, ...m.warnings);
          }
          await lib.markLegacyDone();
        } catch (e) {
          problem = `Das frühere Projekt ließ sich nicht lesen: ${(e as Error).message}`;
        }
      }
      // Notkopie vom letzten Verlassen der Seite (Speichern war nicht mehr fertig geworden)
      if (!problem) {
        try {
          const raw = localStorage.getItem(PENDING_KEY);
          const p = raw ? (JSON.parse(raw) as { id: string; json: string }) : null;
          if (p && lib.meta(p.id)) {
            const m = migrate(p.json);
            await lib.writeDoc(p.id, serialize(m.doc), m.doc.name);
          }
          if (raw) localStorage.removeItem(PENDING_KEY);
        } catch (e) {
          console.error('Notkopie nicht übernommen', e);
        }
      }
      if (!problem && lib.current) {
        try {
          const raw = await lib.readDoc(lib.current);
          if (raw === undefined) throw new FormatError('Projektstand fehlt');
          const m = migrate(raw);
          doc = m.doc;
          id = lib.current;
          notes.push(...m.warnings);
        } catch (e) {
          problem = `Das Projekt „${lib.meta(lib.current)?.name ?? lib.current}“ ließ sich nicht lesen: ${(e as Error).message}`;
        }
      }
    }
    const store = new Store(doc ?? emptyDoc((lib?.current && lib.meta(lib.current)?.name) || undefined));
    store.lib = lib;
    store.loadNotes = notes;
    if (problem) {
      store.readonlyReason = problem;
      store.brokenId = lib?.current ?? null;
      store.saveState = 'readonly';
      console.error(problem);
    } else if (lib && !id) {
      // erstes Projekt anlegen
      const meta = await lib.create(store.project.name, serialize(store.doc()));
      await lib.setCurrent(meta.id);
      id = meta.id;
    }
    store.projectId = id;
    if (DEV && notes.length) console.warn('Beim Laden:', notes);
    if (id && lib) await store.restoreFileLink();
    store.watchPage();
    return store;
  }

  /**
   * Beim Verlassen oder Verstecken der Seite sofort speichern. Ein laufendes Speichern in
   * IndexedDB bricht der Browser beim Schließen ab — daher zusätzlich eine Notkopie im
   * (synchronen) localStorage, die beim nächsten Start übernommen wird.
   */
  private watchPage() {
    if (typeof window === 'undefined') return;
    const now = () => {
      this.emergencyCopy();
      void this.flush();
    };
    window.addEventListener('pagehide', now);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && now());
  }

  private emergencyCopy() {
    if (!this.lib || this.readonly || !this.projectId || this.savedRev === this.rev) return;
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify({ id: this.projectId, json: this.json() }));
    } catch {
      /* zu groß für localStorage: bleibt beim Speichern in IndexedDB */
    }
  }

  private setDoc(doc: ProjectDoc) {
    const { net, name, view, basemap, markingStyle, traffic, sim, runs } = doc;
    this.project = { name, net, roads: [], junctions: {}, stripLinks: {}, ...(view ? { view } : {}), ...(basemap ? { basemap } : {}), ...(markingStyle ? { markingStyle } : {}), ...(traffic ? { traffic } : {}), ...(sim ? { sim } : {}), ...(runs?.length ? { runs } : {}) };
    this.rebuildAll();
  }

  /** gespeicherter Stand (ohne abgeleitete Straßen) */
  doc(): ProjectDoc {
    return toDoc(this.project);
  }

  /** Text je Knoten bzw. Straßenzug, bis er sich ändert (Speichern großer Netze) */
  private jsonOf = { nodes: new Map<string, string>(), corridors: new Map<string, string>() };

  /** Datei-Inhalt wie serialize(doc()), unveränderte Objekte aus dem Zwischenspeicher */
  json(): string {
    const doc = this.doc();
    const net = doc.net;
    const keys = Object.keys(net);
    if (keys.length !== 2 || keys[0] !== 'nodes' || keys[1] !== 'corridors') return serialize(doc);
    const part = (kind: 'nodes' | 'corridors') => {
      const all = net[kind] as Record<string, object>;
      const cache = this.jsonOf[kind];
      const out: string[] = [];
      for (const id of Object.keys(all)) {
        let t = cache.get(id);
        if (t === undefined) cache.set(id, (t = `${JSON.stringify(id)}:${JSON.stringify(all[id])}`));
        out.push(t);
      }
      return out.join(',');
    };
    const head = JSON.stringify({ ...doc, net: undefined });
    return `${head.slice(0, -1)}${head.length > 2 ? ',' : ''}"net":{"nodes":{${part('nodes')}},"corridors":{${part('corridors')}}}}`;
  }

  on(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(reason: Reason, source?: unknown) {
    for (const fn of this.listeners) fn(reason, source);
  }

  // ---- Sicht ---------------------------------------------------------------------

  road(id: string | null | undefined): Road | undefined {
    return id ? this.roadById.get(id) : undefined;
  }

  /** Netz-Bezug eines Punkts einer abgeleiteten Straße */
  pointRef(roadId: string, index: number): PointRef | undefined {
    return this.refs[roadId]?.[index];
  }

  /** Querschnitts-Ereignis zu Abschnitt `section` (0 = Anfang) einer abgeleiteten Straße */
  eventOf(roadId: string, section: number): number {
    if (section <= 0) return 0;
    return this.road(roadId)?.sections?.[section - 1]?.event ?? section;
  }

  /** Abschnitt (0 = Anfang) der abgeleiteten Straße zu Ereignis k */
  sectionOf(roadId: string, k: number): number {
    if (k <= 0) return 0;
    const i = this.road(roadId)?.sections?.findIndex((s) => s.event === k) ?? -1;
    return i >= 0 ? i + 1 : 0;
  }

  /** Kreuzungseinstellungen eines Knotens (abgeleitet) */
  junction(nodeId: string): JunctionSettings | undefined {
    return this.project.junctions?.[nodeId];
  }

  private rebuildAll() {
    const net = this.project.net;
    this.jsonOf.nodes.clear();
    this.jsonOf.corridors.clear();
    this.keys = null;
    this.index.build(net);
    attachLookup(net, this.index);
    this.roadById.clear();
    this.linkKeys.clear();
    this.refs = {};
    this.project.junctions = {};
    this.project.groups = {};
    this.project.stripLinks = {};
    for (const c of Object.values(net.corridors)) this.deriveCorridor(c.id);
    for (const n of Object.values(net.nodes)) this.deriveNodeView(n.id);
    this.lastChange = null;
    this.collectRoads();
  }

  private setLinks(key: string, links: Record<string, string>) {
    const all = (this.project.stripLinks ??= {});
    for (const k of this.linkKeys.get(key) ?? []) delete all[k];
    const keys = Object.keys(links);
    if (keys.length) {
      Object.assign(all, links);
      this.linkKeys.set(key, keys);
    } else this.linkKeys.delete(key);
  }

  private deriveCorridor(id: string) {
    const c = this.project.net.corridors[id];
    if (!c) {
      this.roadById.delete(id);
      delete this.refs[id];
      this.setLinks(`c:${id}`, {});
      return;
    }
    const d = deriveRoad(this.project.net, c);
    this.roadById.set(id, d.road);
    this.refs[id] = d.refs;
    this.setLinks(`c:${id}`, d.links);
  }

  private deriveNodeView(id: string) {
    const n = this.project.net.nodes[id];
    const junctions = (this.project.junctions ??= {});
    if (!n) {
      delete junctions[id];
      if (this.project.groups) delete this.project.groups[id];
      this.setLinks(`n:${id}`, {});
      return;
    }
    const d = deriveNode(n);
    if (d.junction) junctions[id] = d.junction;
    else delete junctions[id];
    const groups = (this.project.groups ??= {});
    if (d.group) groups[id] = d.group;
    else delete groups[id];
    this.setLinks(`n:${id}`, d.links);
  }

  /** Stelle jeder Straße in project.roads */
  private roadPos = new Map<string, number>();

  /**
   * Straßenliste in der Reihenfolge des Netzes (immer eine neue Liste). Nur geänderte Straßen:
   * an ihrer Stelle ersetzen; kommen Straßen hinzu oder fallen weg, ganz neu.
   */
  private collectRoads(changed?: Iterable<string>) {
    if (changed) {
      const roads = this.project.roads.slice();
      let same = true;
      for (const id of changed) {
        const i = this.roadPos.get(id), r = this.roadById.get(id);
        if (i !== undefined && r) roads[i] = r;
        else if (i !== undefined || r) {
          same = false;
          break;
        }
      }
      if (same) {
        this.project.roads = roads;
        return;
      }
    }
    const roads: Road[] = [];
    this.roadPos.clear();
    for (const id of Object.keys(this.project.net.corridors)) {
      const r = this.roadById.get(id);
      if (r) {
        this.roadPos.set(id, roads.length);
        roads.push(r);
      }
    }
    this.project.roads = roads;
  }

  /** Sicht für geänderte Straßenzüge und Knoten nachführen */
  private refresh(corridors: Iterable<string>, nodes: Iterable<string>) {
    const nodeSet = new Set(nodes);
    const affected = this.index.update(this.project.net, corridors, nodeSet);
    for (const id of affected) this.jsonOf.corridors.delete(id);
    for (const id of nodeSet) this.jsonOf.nodes.delete(id);
    for (const id of affected) this.deriveCorridor(id);
    for (const id of nodeSet) this.deriveNodeView(id);
    this.lastChange = { corridors: affected, nodes: nodeSet };
    this.collectRoads(affected);
  }

  // ---- Bearbeiten ------------------------------------------------------------------

  /**
   * Bearbeitung ausführen: `fn` ändert das Netz über Operationen (oder nach touch… direkt).
   * Danach werden nur die geänderten Objekte neu abgeleitet, ein Rückgängig-Schritt angelegt
   * (bzw. mit dem letzten zusammengefasst) und gespeichert.
   */
  edit<T>(fn: (net: Net) => T, opts: EditOptions = {}): T {
    const net = this.project.net;
    const outer = !this.fieldsBefore;
    if (outer) this.fieldsBefore = new Map();
    // Reihenfolge vorher, für Rückgängig von Anlegen/Löschen
    const order = outer ? (this.keys ??= keyOrder(net)) : undefined;
    const finish = () => {
      const change = endChange(net);
      const fields = outer ? this.fieldsBefore : null;
      if (outer) this.fieldsBefore = null;
      return { change, fields };
    };
    beginChange(net);
    let result: T;
    try {
      result = fn(net);
    } catch (e) {
      // halbe Änderung zurücknehmen — das Netz bleibt in sich stimmig
      const { change, fields } = finish();
      if (change) this.rollback(change, fields ?? new Map(), order);
      throw e;
    }
    const { change, fields } = finish();
    if (!change || (!change.corridors.size && !change.nodes.size && !fields?.size)) return result;
    const moved = structural(net, change);
    if (moved) this.keys = null;
    if (opts.undo !== false) this.record(change, fields ?? new Map(), opts.merge, moved ? order : undefined);
    this.refresh(change.corridors.keys(), change.nodes.keys());
    // erst nach dem Nachführen der Indizes prüfen (neue Straßenzüge sonst unsichtbar)
    if (DEV) {
      const errs = checkChange(net, change, opts.onTop);
      if (errs.length) console.error('Netz-Invarianten verletzt:', errs);
    }
    this.scheduleSave();
    this.emit(opts.reason ?? 'structure', opts.source);
    return result;
  }

  private rollback(change: NetChange, fields: Map<Field, unknown>, order?: KeyOrder) {
    this.apply({ corridors: change.corridors, nodes: change.nodes, fields, order });
  }

  /** Projektfeld ändern (Name, Markierungsstil, Verkehr) — rückgängig machbar */
  setField<K extends Field>(field: K, value: Project[K]): void {
    if (!this.fieldsBefore) return this.edit(() => this.setField(field, value), { reason: field === 'name' ? 'props' : 'structure' });
    if (!this.fieldsBefore.has(field)) this.fieldsBefore.set(field, this.project[field]);
    if (value === undefined) delete this.project[field];
    else (this.project as any)[field] = value;
  }

  /** vor direktem Ändern eines Straßenzugs (innerhalb von edit) */
  touchCorridor(id: string) {
    touchCorridor(this.project.net, id);
  }

  /** vor direktem Ändern eines Knotens (innerhalb von edit) */
  touchNode(id: string) {
    touchNode(this.project.net, id);
  }

  /** Straßenzug direkt ändern (z. B. Querschnitt im Inspektor) */
  editCorridor(id: string, fn: (c: Corridor) => void, opts: EditOptions = {}) {
    this.edit((net) => {
      touchCorridor(net, id);
      fn(net.corridors[id]);
    }, opts);
  }

  /** Knoten direkt ändern (z. B. Kreuzungseinstellungen) */
  editNode(id: string, fn: (n: NetNode) => void, opts: EditOptions = {}) {
    this.edit((net) => {
      touchNode(net, id);
      fn(net.nodes[id]);
    }, opts);
  }

  private record(change: NetChange, fields: Map<Field, unknown>, merge?: string, order?: KeyOrder) {
    const top = this.undoStack[this.undoStack.length - 1];
    let entry: UndoEntry;
    if (merge && top && top.merge === merge && !top.full) entry = top;
    else {
      entry = { corridors: new Map(), nodes: new Map(), fields: new Map(), merge };
      this.undoStack.push(entry);
      if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    }
    for (const [k, v] of change.corridors) if (!entry.corridors.has(k)) entry.corridors.set(k, v);
    for (const [k, v] of change.nodes) if (!entry.nodes.has(k)) entry.nodes.set(k, v);
    for (const [k, v] of fields) if (!entry.fields.has(k)) entry.fields.set(k, v);
    // erste Anlage/Löschung im Schritt: Reihenfolge davor
    if (order && !entry.order) entry.order = order;
    this.redoStack = [];
  }

  /** Schritt anwenden; liefert den Gegenschritt (für Wiederholen bzw. Rückgängig) */
  private apply(entry: UndoEntry): UndoEntry {
    if (entry.full) {
      const back: UndoEntry = { corridors: new Map(), nodes: new Map(), fields: new Map(), full: this.json() };
      // Ansicht, Simulationseinstellungen und Messläufe bleiben (kein Teil von Rückgängig)
      const { view, basemap, sim, runs } = this.project;
      const doc = migrate(entry.full).doc;
      delete doc.sim;
      delete doc.runs;
      this.setDoc({ ...doc, ...(view ? { view } : {}), ...(basemap ? { basemap } : {}), ...(sim ? { sim } : {}), ...(runs ? { runs } : {}) });
      return back;
    }
    const net = this.project.net;
    const back: UndoEntry = { corridors: new Map(), nodes: new Map(), fields: new Map() };
    if (structural(net, entry)) {
      back.order = this.keys ?? keyOrder(net);
      this.keys = null;
    }
    for (const [id, before] of entry.corridors) {
      back.corridors.set(id, net.corridors[id] && structuredClone(net.corridors[id]));
      if (before) net.corridors[id] = structuredClone(before);
      else delete net.corridors[id];
    }
    for (const [id, before] of entry.nodes) {
      back.nodes.set(id, net.nodes[id] && structuredClone(net.nodes[id]));
      if (before) net.nodes[id] = structuredClone(before);
      else delete net.nodes[id];
    }
    for (const [k, v] of entry.fields) {
      back.fields.set(k, this.project[k]);
      if (v === undefined) delete this.project[k];
      else (this.project as any)[k] = v;
    }
    if (entry.order) {
      reorder(net.corridors, entry.order.corridors);
      reorder(net.nodes, entry.order.nodes);
    }
    this.refresh(entry.corridors.keys(), entry.nodes.keys());
    if (DEV) {
      const errs = checkChange(net, { corridors: entry.corridors, nodes: entry.nodes });
      if (errs.length) console.error('Netz-Invarianten nach Rückgängig verletzt:', errs);
    }
    return back;
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  undo() {
    const e = this.undoStack.pop();
    if (!e) return;
    this.redoStack.push(this.apply(e));
    this.scheduleSave();
    this.emit(e.full ? 'load' : 'structure', 'undo');
  }

  redo() {
    const e = this.redoStack.pop();
    if (!e) return;
    this.undoStack.push(this.apply(e));
    this.scheduleSave();
    this.emit(e.full ? 'load' : 'structure', 'redo');
  }

  /** ganzes Projekt ersetzen (Öffnen einer Datei, Tests); rückgängig machbar */
  replace(raw: unknown) {
    const m = migrate(raw);
    this.undoStack.push({ corridors: new Map(), nodes: new Map(), fields: new Map(), full: this.json() });
    this.redoStack = [];
    this.setDoc(m.doc);
    this.loadNotes = m.warnings;
    this.scheduleSave();
    this.emit('load', 'replace');
  }

  /**
   * Importierte Straßen (altes Format, Kreuzungen über gleiche Koordinaten bzw. OSM-Knoten-IDs)
   * direkt ins Netz übernehmen. Doppelte OSM-Wege entfallen. Gibt die neuen Straßenzug-IDs zurück.
   */
  addImported(roads: Road[], junctions: Record<string, JunctionSettings> = {}): string[] {
    return this.edit(
      (net) => {
        const ids = absorbRoads(net, { roads, junctions });
        // Nacharbeit: offene Enden, dichte Knoten, kurze Querschnitte
        tidyImport(net, ids);
        return ids.filter((id) => net.corridors[id]);
      },
      { reason: 'structure', source: 'import' },
    );
  }

  /** Altweg: ganzen Stand als Rückgängig-Punkt merken (vor direkten Änderungen ohne edit) */
  checkpoint() {
    this.undoStack.push({ corridors: new Map(), nodes: new Map(), fields: new Map(), full: this.json() });
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Altweg: nach direkten Änderungen am Netz ohne edit — leitet (die genannten oder) alles neu ab */
  netChanged(reason: Reason, source?: unknown, only?: Iterable<string>) {
    if (only) {
      const ids = [...only];
      const nodes = new Set<string>();
      for (const id of ids) {
        const c = this.project.net.corridors[id];
        if (c) nodes.add(c.a).add(c.b);
      }
      this.keys = null;
      this.refresh(ids, nodes);
    } else this.rebuildAll();
    if (DEV) {
      const errs = checkNet(this.project.net);
      if (errs.length) console.error('Netz-Invarianten verletzt:', errs);
    }
    this.scheduleSave();
    this.emit(reason, source);
  }

  // ---- Speichern -------------------------------------------------------------------

  onSaveState(fn: (s: SaveState) => void) {
    this.saveListeners.add(fn);
    return () => this.saveListeners.delete(fn);
  }

  /** Projektliste oder Datei-Verknüpfung geändert */
  onLibrary(fn: () => void) {
    this.libListeners.add(fn);
    return () => this.libListeners.delete(fn);
  }

  private libraryChanged() {
    for (const fn of this.libListeners) fn();
  }

  private setSaveState(s: SaveState) {
    if (this.readonly) s = 'readonly';
    if (s === this.saveState) return;
    this.saveState = s;
    for (const fn of this.saveListeners) fn(s);
  }

  /** nach jeder Änderung: in Kürze speichern */
  scheduleSave() {
    this.rev++;
    if (!this.lib || this.readonly || !this.projectId) return;
    this.setSaveState('dirty');
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flush(), SAVE_DELAY);
  }

  /** sofort speichern (Browser und verknüpfte Datei) */
  async flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (this.saving) await this.saving;
    if (!this.lib || this.readonly || !this.projectId || this.savedRev === this.rev) return;
    const rev = this.rev;
    const id = this.projectId;
    this.setSaveState('saving');
    this.saving = (async () => {
      try {
        const json = this.json();
        await this.lib!.writeDoc(id, json, this.project.name);
        this.savedBytes = json.length;
        await this.writeFile(json);
        this.savedRev = rev;
        this.saveError = null;
        if (this.rev === rev) this.clearEmergency();
        this.setSaveState(this.rev === rev ? 'saved' : 'dirty');
      } catch (e) {
        this.saveError = (e as Error)?.message ?? String(e);
        console.error('Speichern fehlgeschlagen', e);
        this.setSaveState('error');
      }
    })();
    await this.saving;
    this.saving = null;
    if (this.saveState === 'dirty') this.saveTimer = setTimeout(() => void this.flush(), SAVE_DELAY);
  }

  private clearEmergency() {
    try {
      if (localStorage.getItem(PENDING_KEY)) localStorage.removeItem(PENDING_KEY);
    } catch {
      /* kein localStorage */
    }
  }

  // ---- Projekte --------------------------------------------------------------------

  projects(): ProjectMeta[] {
    return this.lib?.list() ?? [];
  }

  get canManage() {
    return !!this.lib;
  }

  private async switchTo(id: string, doc: ProjectDoc, notes: string[] = []) {
    this.projectId = id;
    this.readonlyReason = null;
    this.brokenId = null;
    this.saveError = null;
    this.undoStack = [];
    this.redoStack = [];
    this.handle = null;
    this.file = null;
    this.setDoc(doc);
    this.loadNotes = notes;
    this.rev = this.savedRev = 0;
    this.saveState = 'saved';
    for (const fn of this.saveListeners) fn('saved');
    await this.lib!.setCurrent(id);
    await this.restoreFileLink();
    this.emit('load', 'project');
  }

  /** anderes Projekt öffnen; ein unlesbares Projekt öffnet schreibgeschützt */
  async openProject(id: string) {
    if (!this.lib) return;
    await this.flush();
    try {
      const raw = await this.lib.readDoc(id);
      if (raw === undefined) throw new FormatError('Projektstand fehlt');
      const m = migrate(raw);
      await this.switchTo(id, m.doc, m.warnings);
    } catch (e) {
      await this.switchTo(id, emptyDoc(this.lib.meta(id)?.name));
      this.readonlyReason = `Das Projekt „${this.lib.meta(id)?.name ?? id}“ ließ sich nicht lesen: ${(e as Error).message}`;
      this.brokenId = id;
      this.setSaveState('readonly');
      this.emit('load', 'project');
    }
  }

  /** neues Projekt anlegen und öffnen (aus einem Stand, sonst leer) */
  async newProject(name = 'Neues Projekt', from?: ProjectDoc) {
    if (!this.lib) return;
    await this.flush();
    const doc = from ?? emptyDoc(name);
    if (this.project.view && !from) doc.view = this.project.view;
    const meta = await this.lib.create(doc.name, serialize(doc));
    await this.switchTo(meta.id, doc);
  }

  async renameProject(id: string, name: string) {
    if (!this.lib || !name.trim()) return;
    if (id === this.projectId) {
      await this.lib.rename(id, name.trim());
      return this.setField('name', name.trim());
    }
    try {
      const m = migrate(await this.lib.readDoc(id));
      m.doc.name = name.trim();
      await this.lib.writeDoc(id, serialize(m.doc), m.doc.name);
    } catch {
      await this.lib.rename(id, name.trim());
    }
    this.libraryChanged();
  }

  /** Projekt endgültig aus dem Browser löschen; beim aktuellen wird ein anderes geöffnet */
  async deleteProject(id: string) {
    if (!this.lib) return;
    const current = id === this.projectId;
    if (current) {
      // laufendes Speichern abwarten, danach nichts mehr in das gelöschte Projekt schreiben
      clearTimeout(this.saveTimer);
      if (this.saving) await this.saving;
      this.projectId = null;
    }
    await this.lib.remove(id);
    if (!current) return this.libraryChanged();
    const next = this.lib.list()[0];
    if (next) await this.openProject(next.id);
    else await this.newProject('Mein Stadtteil');
  }

  /** Datei (beliebige Streetlab-Version) als neues Projekt übernehmen */
  async importDoc(raw: unknown, fallbackName = 'Importiertes Projekt') {
    const m = migrate(raw);
    if (m.unnamed || !m.doc.name) m.doc.name = fallbackName;
    if (!this.lib) {
      this.replace(m.doc);
      return;
    }
    await this.newProject(m.doc.name, m.doc);
    this.loadNotes = m.warnings;
  }

  /** Rohinhalt eines unlesbaren Projekts (zum Sichern, unverändert) */
  async brokenRaw(): Promise<string | null> {
    if (!this.lib || !this.brokenId) return null;
    const raw = await this.lib.readDoc(this.brokenId);
    return raw === undefined ? null : typeof raw === 'string' ? raw : JSON.stringify(raw);
  }

  /** Inhalt für „Speichern unter“ (Download) */
  exportJson(): string {
    return JSON.stringify(this.doc(), null, 1);
  }

  // ---- Verknüpfte Datei --------------------------------------------------------------

  get fileSupported() {
    return typeof window !== 'undefined' && !!window.showSaveFilePicker;
  }

  private setFile(f: FileLink | null) {
    const before = this.file;
    this.file = f;
    for (const fn of this.saveListeners) fn(this.saveState);
    if (before?.name !== f?.name || (before?.state === 'permission') !== (f?.state === 'permission')) this.libraryChanged();
  }

  private async restoreFileLink() {
    if (!this.lib || !this.projectId) return;
    const h = await this.lib.getHandle(this.projectId);
    if (!h) return;
    this.handle = h;
    const perm = (await h.queryPermission?.({ mode: 'readwrite' })) ?? 'granted';
    this.setFile({ name: h.name, state: perm === 'granted' ? 'ok' : 'permission' });
  }

  /** Projekt mit einer Datei verknüpfen („Speichern unter“): danach wird dorthin mitgespeichert */
  async linkFile() {
    if (!window.showSaveFilePicker || !this.lib || !this.projectId) return;
    const h = await window.showSaveFilePicker({ suggestedName: `${this.fileBase()}.streetlab.json`, types: [{ description: 'Streetlab-Projekt', accept: { 'application/json': ['.json'] } }] });
    this.handle = h;
    await this.lib.setHandle(this.projectId, h);
    this.setFile({ name: h.name, state: 'ok' });
    await this.writeFile(this.json(), true);
  }

  /** Projektdatei öffnen und verknüpfen (neues Projekt im Browser) */
  async openLinkedFile() {
    if (!window.showOpenFilePicker || !this.lib) return;
    const [h] = await window.showOpenFilePicker({ types: [{ description: 'Streetlab-Projekt', accept: { 'application/json': ['.json'] } }] });
    if (!h) return;
    const text = await (await h.getFile()).text();
    const m = migrate(text);
    await this.newProject(m.doc.name, m.doc);
    this.loadNotes = m.warnings;
    this.handle = h;
    await this.lib.setHandle(this.projectId!, h);
    const perm = (await h.queryPermission?.({ mode: 'readwrite' })) ?? 'granted';
    this.setFile({ name: h.name, state: perm === 'granted' ? 'ok' : 'permission' });
  }

  async unlinkFile() {
    if (!this.lib || !this.projectId) return;
    this.handle = null;
    await this.lib.setHandle(this.projectId, null);
    this.setFile(null);
  }

  /** nach Neuladen: Schreibzugriff auf die verknüpfte Datei per Klick erneuern */
  async renewFilePermission() {
    if (!this.handle) return;
    const perm = (await this.handle.requestPermission?.({ mode: 'readwrite' })) ?? 'granted';
    if (perm !== 'granted') return this.setFile({ name: this.handle.name, state: 'permission' });
    this.setFile({ name: this.handle.name, state: 'ok' });
    await this.writeFile(this.json(), true);
  }

  private async writeFile(json: string, force = false) {
    const h = this.handle;
    if (!h || (this.file?.state === 'permission' && !force)) return;
    try {
      const perm = (await h.queryPermission?.({ mode: 'readwrite' })) ?? 'granted';
      if (perm !== 'granted') return this.setFile({ name: h.name, state: 'permission' });
      this.setFile({ name: h.name, state: 'writing' });
      const w = await h.createWritable();
      await w.write(json);
      await w.close();
      this.setFile({ name: h.name, state: 'ok' });
    } catch (e) {
      this.setFile({ name: h.name, state: 'error', error: (e as Error)?.message ?? String(e) });
      throw e;
    }
  }

  fileBase() {
    return this.project.name.replace(/[^\wäöüÄÖÜß -]/g, '').trim() || 'projekt';
  }
}
