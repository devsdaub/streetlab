/**
 * Kreuzungsbereiche aus mehreren Knoten (siehe docs/SPURMODELL.md, Stufe 4): Einstellungen
 * zusammenführen und beim Bearbeiten wieder auf die Knoten verteilen. Gemeinsames (Bauform,
 * Regelung, Radien, Querung) steht an allen Knoten des Bereichs, Rollen und Querungen je Arm am
 * Knoten des Arms, Spurverbindungen am Knoten der Zufahrt. So überlebt alles, wenn sich der
 * Bereich beim Bearbeiten neu bildet oder zerfällt.
 */
import { controlOf, type JunctionSettings } from '../model';
import { armsAt, parseArm, setJunction, type Net } from './net';

const CONTROL_RANK: Record<string, number> = { signals: 4, allstop: 3, priority: 2, stoplines: 1, none: 0 };

/** Knoten, dessen gemeinsame Einstellungen gelten: eingestellt vor Standard, Ampel vor Schild, dann ID */
export function clusterLead(members: string[], get: (id: string) => JunctionSettings | undefined): string {
  const score = (id: string) => {
    const st = get(id);
    return st ? 10 + CONTROL_RANK[controlOf(st)] : 0;
  };
  return members.slice().sort((a, b) => score(b) - score(a) || (a < b ? -1 : a > b ? 1 : 0))[0];
}

/** Zusammengeführte Einstellungen: Gemeinsames vom führenden Knoten, je Arm vom Knoten des Arms */
export function clusterSettings(members: string[], lead: string, get: (id: string) => JunctionSettings | undefined): JunctionSettings | undefined {
  const base = get(lead);
  if (members.length < 2) return base;
  const others = members.filter((m) => m !== lead);
  if (!base && others.every((m) => !get(m))) return undefined;
  const st = { ...(base ?? get(others.find((m) => get(m))!)!) };
  const lc = controlOf(st);
  for (const field of ['roles', 'armCrossing', 'connections'] as const) {
    const rec: Record<string, any> = {};
    for (const m of [...others, lead]) {
      const own = get(m)?.[field];
      // Ampelbereich: „Vorfahrt“ eines Knotens mit anderer Regelung gilt nicht
      if (field === 'roles' && own && lc === 'signals' && get(m) && controlOf(get(m)!) !== lc) {
        for (const [k, v] of Object.entries(own)) if (v !== 'main') rec[k] = v;
      } else Object.assign(rec, own);
    }
    if (Object.keys(rec).length) (st as any)[field] = rec;
    else delete st[field];
  }
  return st;
}

/**
 * Einstellungen eines Bereichs setzen (undefined = Standard): Gemeinsames an alle Knoten, Rollen
 * und Querungen an den Knoten ihres Arms, Spurverbindungen an den Knoten der Zufahrt.
 */
export function setClusterJunction(net: Net, members: string[], st: JunctionSettings | undefined) {
  const live = members.filter((m) => net.nodes[m]);
  if (live.length < 2 || !st) {
    for (const m of live) setJunction(net, m, st && structuredClone(st));
    return;
  }
  const armNode = (key: string) => {
    const arm = parseArm(key);
    const c = arm && net.corridors[arm.cid];
    const n = c && c[arm.end];
    return n && live.includes(n) ? n : undefined;
  };
  // Streifen am Knotenende jedes Arms → Knoten
  const stripNode = new Map<string, string>();
  for (const m of live)
    for (const { c, end } of armsAt(net, m)) {
      const prof = end === 'a' ? c.cross[0].profile : c.cross[c.cross.length - 1].profile;
      for (const s of prof) if (!stripNode.has(s.id)) stripNode.set(s.id, m);
    }
  for (const m of live) {
    const own: JunctionSettings = structuredClone(st);
    for (const field of ['roles', 'armCrossing'] as const) {
      const rec = st[field] as Record<string, string> | undefined;
      const mine = Object.fromEntries(Object.entries(rec ?? {}).filter(([k]) => armNode(k) === m));
      if (Object.keys(mine).length) (own as any)[field] = mine;
      else delete own[field];
    }
    const conns = Object.fromEntries(Object.entries(st.connections ?? {}).filter(([k]) => (stripNode.get(k) ?? live[0]) === m));
    if (Object.keys(conns).length) own.connections = structuredClone(conns);
    else delete own.connections;
    setJunction(net, m, own);
  }
}

/** Bereich, zu dem ein Knoten gehört (aus den Kreuzungsdaten der Darstellung), und seine Einstellungen */
export function areaOf(net: Net, nodeId: string, info?: { key: string; nodes: string[] }) {
  const members = info?.nodes.filter((m) => net.nodes[m]) ?? [nodeId];
  const lead = info && net.nodes[info.key] ? info.key : nodeId;
  return { members: members.length ? members : [nodeId], lead, settings: clusterSettings(members.length ? members : [nodeId], lead, (id) => net.nodes[id]?.junction) };
}
