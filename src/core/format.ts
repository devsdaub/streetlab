/**
 * Dateiformat eines Projekts und Migrationskette. Gespeichert wird nur das Netz und die
 * Projekteinstellungen — abgeleitete Straßen nie.
 *
 *   { format: 'streetlab', schema: 3, name, view, basemap, markingStyle, traffic, sim, runs, net }
 *
 * Ohne Schemawechsel ergänzt: `filters`, `runs`.
 *
 * Optional (ohne Schemawechsel, ältere Versionen übergehen sie): Straßenart `cls` und `dtv` am
 * Straßenzug, `cut` (beim Import abgeschnitten) und `role` (Zufahrt/Sackgasse) am Knoten.
 *
 * Schema 3: Straßenzüge können Bauwerke tragen (`structures`: Brücke, Tunnel, Überdachung je
 * Lage-Bereich, mit Ebene). Ältere Stände: Schema 2 (ohne Bauwerke, wird unverändert gelesen),
 * Version 1 mit `roads` (Kreuzungen über gleiche Koordinaten, Bauwerke je Stützpunkt) und Version
 * 1 mit `net` (Arme noch `Straßenzug:f|b`). Alle werden beim Laden umgerechnet.
 */
import type { LngLat, MarkingStyle } from '../model';
import { isRoadClass, type SimSettings } from '../simdemand';
import type { MeasureRun } from '../variants';
import { checkNet, cleanSpans, emptyNet, fromProject, upgradeArms, type Net } from './net';

export const SCHEMA = 3;

export interface ProjectDoc {
  format: 'streetlab';
  schema: number;
  name: string;
  view?: { center: LngLat; zoom: number };
  basemap?: string;
  markingStyle?: MarkingStyle;
  traffic?: boolean;
  /** Simulation: Nachfrage, Zufahrten, Gebiete, Signalprogramme */
  sim?: SimSettings;
  /** gespeicherte Messläufe (Varianten vergleichen) */
  runs?: MeasureRun[];
  net: Net;
}

/** Datei lässt sich nicht lesen; `newer` = aus einer neueren Version von Streetlab */
export class FormatError extends Error {
  constructor(message: string, public newer = false) {
    super(message);
  }
}

export const emptyDoc = (name = 'Mein Stadtteil'): ProjectDoc => ({ format: 'streetlab', schema: SCHEMA, name, net: emptyNet() });

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Nur die gespeicherten Felder, in fester Reihenfolge */
export function toDoc(p: { name: string; view?: ProjectDoc['view']; basemap?: string; markingStyle?: MarkingStyle; traffic?: boolean; sim?: SimSettings; runs?: MeasureRun[]; net: Net }): ProjectDoc {
  return {
    format: 'streetlab',
    schema: SCHEMA,
    name: p.name,
    ...(p.view ? { view: p.view } : {}),
    ...(p.basemap ? { basemap: p.basemap } : {}),
    ...(p.markingStyle ? { markingStyle: p.markingStyle } : {}),
    ...(p.traffic ? { traffic: p.traffic } : {}),
    ...(p.sim ? { sim: p.sim } : {}),
    ...(p.runs?.length ? { runs: p.runs } : {}),
    net: p.net,
  };
}

export const serialize = (doc: ProjectDoc) => JSON.stringify(doc);

/** Grobe Formprüfung des Netzes (sonst scheitert die Ableitung später unverständlich) */
function checkShape(net: unknown): asserts net is Net {
  if (!isObj(net) || !isObj(net.nodes) || !isObj(net.corridors)) throw new FormatError('Netz fehlt oder ist beschädigt');
  for (const n of Object.values(net.nodes)) if (!isObj(n) || !Array.isArray(n.pos) || typeof n.id !== 'string') throw new FormatError('Knoten beschädigt');
  for (const c of Object.values(net.corridors))
    if (!isObj(c) || typeof c.a !== 'string' || typeof c.b !== 'string' || !Array.isArray(c.shape) || !Array.isArray(c.cross)) throw new FormatError('Straßenzug beschädigt');
}

/**
 * Kleine Schäden beheben: Straßenzüge ohne Knoten, Knoten ohne Straßenzug, erstes Ereignis nicht
 * bei 0, Ereignisse unsortiert. Gibt die Zahl der Korrekturen zurück.
 */
export function repairNet(net: Net): number {
  let fixed = 0;
  for (const c of Object.values(net.corridors)) {
    if (!net.nodes[c.a] || !net.nodes[c.b] || !c.cross.length || (c.a === c.b && !c.shape.length)) {
      delete net.corridors[c.id];
      fixed++;
      continue;
    }
    const sorted = c.cross.slice().sort((x, y) => x.at - y.at).filter((e, i, l) => i === 0 || e.at > l[i - 1].at);
    if (sorted.length !== c.cross.length || sorted.some((e, i) => e !== c.cross[i])) (c.cross = sorted), fixed++;
    if (c.cross[0].at !== 0) (c.cross[0] = { ...c.cross[0], at: 0 }), fixed++;
    if (c.cls !== undefined && !isRoadClass(c.cls)) delete c.cls, fixed++;
    if (c.dtv !== undefined && !(Number.isFinite(c.dtv) && c.dtv > 0)) delete c.dtv, fixed++;
    if (c.structures !== undefined) {
      const ok = Array.isArray(c.structures) ? c.structures.filter((x) => isObj(x) && Number.isFinite(x.from) && Number.isFinite(x.to) && typeof x.kind === 'string') : [];
      const next = cleanSpans(ok.filter((x) => ['bridge', 'tunnel', 'covered'].includes(x.kind)));
      const was = Array.isArray(c.structures) ? (c.structures as any[]) : [];
      if ((next?.length ?? 0) !== was.length || next?.some((x, i) => x.from !== was[i].from || x.to !== was[i].to || x.kind !== was[i].kind || x.layer !== was[i].layer)) fixed++;
      if (next) c.structures = next;
      else delete c.structures;
    }
    if (c.islands !== undefined) {
      const ok = Array.isArray(c.islands) ? c.islands.filter((f) => Number.isFinite(f) && f >= 0 && f <= 1).sort((a, b) => a - b) : [];
      if (!Array.isArray(c.islands) || ok.length !== c.islands.length) fixed++;
      if (ok.length) c.islands = ok;
      else delete c.islands;
    }
    if (c.filters !== undefined) {
      const ok = Array.isArray(c.filters) ? c.filters.filter((f) => Number.isFinite(f) && f >= 0 && f <= 1).sort((a, b) => a - b) : [];
      if (!Array.isArray(c.filters) || ok.length !== c.filters.length) fixed++;
      if (ok.length) c.filters = ok;
      else delete c.filters;
    }
  }
  for (const n of Object.values(net.nodes)) {
    if (n.cut !== undefined && typeof n.cut !== 'boolean') delete n.cut, fixed++;
    if (n.role !== undefined && n.role !== 'entry' && n.role !== 'dead') delete n.role, fixed++;
  }
  const used = new Set<string>();
  for (const c of Object.values(net.corridors)) used.add(c.a).add(c.b);
  for (const id of Object.keys(net.nodes))
    if (!used.has(id)) {
      delete net.nodes[id];
      fixed++;
    }
  return fixed;
}

/**
 * Beliebigen gespeicherten Stand in das aktuelle Format bringen. Wirft FormatError, wenn die
 * Datei nicht lesbar ist oder aus einer neueren Version stammt.
 */
export function migrate(raw: unknown): { doc: ProjectDoc; from: string; warnings: string[]; unnamed: boolean } {
  let data = raw;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      throw new FormatError('Keine gültige JSON-Datei');
    }
  }
  if (!isObj(data)) throw new FormatError('Keine Streetlab-Datei');
  const unnamed = typeof data.name !== 'string' || !data.name.trim();
  const warnings: string[] = [];
  let doc: ProjectDoc;
  let from: string;
  if (data.format === 'streetlab') {
    if (typeof data.schema !== 'number') throw new FormatError('Version der Datei fehlt');
    if (data.schema > SCHEMA) throw new FormatError(`Die Datei stammt aus einer neueren Version von Streetlab (Format ${data.schema})`, true);
    from = `schema ${data.schema}`;
    checkShape(data.net);
    doc = { ...(data as ProjectDoc), format: 'streetlab', schema: SCHEMA };
  } else if (Array.isArray(data.roads) || isObj(data.net)) {
    // Version 1: mit Netz (Stufe 2–4) oder nur mit Straßen
    let net: Net;
    if (isObj(data.net) && Object.keys(data.net.corridors ?? {}).length) {
      checkShape(data.net);
      net = data.net as Net;
      upgradeArms(net);
      from = 'v1 mit Netz';
    } else {
      net = fromProject({ roads: data.roads ?? [], junctions: data.junctions, stripLinks: data.stripLinks });
      from = 'v1 mit Straßen';
    }
    doc = toDoc({ name: typeof data.name === 'string' ? data.name : 'Projekt', view: data.view, basemap: data.basemap, markingStyle: data.markingStyle, traffic: data.traffic, sim: isObj(data.sim) ? (data.sim as SimSettings) : undefined, net });
  } else throw new FormatError('Keine Streetlab-Datei');
  if (typeof doc.name !== 'string') doc.name = 'Projekt';
  if (doc.runs !== undefined && (!Array.isArray(doc.runs) || doc.runs.some((r) => !isObj(r) || !isObj(r.roads) || !isObj(r.totals)))) {
    doc.runs = Array.isArray(doc.runs) ? doc.runs.filter((r) => isObj(r) && isObj(r.roads) && isObj(r.totals)) : undefined;
    warnings.push('Beschädigte Messläufe entfernt');
  }
  const fixed = repairNet(doc.net);
  if (fixed) warnings.push(`${fixed} beschädigte Stellen im Netz behoben`);
  const errs = checkNet(doc.net);
  if (errs.length) warnings.push(...errs.slice(0, 5));
  return { doc, from, warnings, unnamed };
}
