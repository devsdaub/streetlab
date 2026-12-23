/**
 * Nachschlagen im Netz: Adjazenz (Knoten → Straßenzüge) und ein räumliches Raster für
 * Trefferprüfung und Fang. Wird nach jeder Bearbeitung nur für geänderte Objekte nachgeführt.
 */
import type { LngLat } from '../model';
import type { Net, NetLookup } from './net';

const M = 111320;

export class NetIndex implements NetLookup {
  private adj = new Map<string, Set<string>>();
  private ends = new Map<string, [string, string]>();
  private seq = new Map<string, number>();
  private nextSeq = 0;
  private cellsOfC = new Map<string, string[]>();
  private cellOfN = new Map<string, string>();
  private grid = new Map<string, { c: Set<string>; n: Set<string> }>();
  private kx = 1 / (M * Math.cos((48.78 * Math.PI) / 180));
  private ky = 1 / M;

  /** Rastergröße in Metern */
  constructor(private cell = 50) {}

  build(net: Net) {
    this.adj.clear();
    this.ends.clear();
    this.seq.clear();
    this.cellsOfC.clear();
    this.cellOfN.clear();
    this.grid.clear();
    this.nextSeq = 0;
    const any = Object.values(net.nodes)[0];
    if (any) this.kx = 1 / (M * Math.cos((any.pos[1] * Math.PI) / 180));
    for (const n of Object.values(net.nodes)) this.placeNode(n.id, n.pos);
    for (const c of Object.values(net.corridors)) this.placeCorridor(net, c.id);
  }

  /**
   * Geänderte Objekte nachführen. Straßenzüge an geänderten Knoten werden mit erfasst (ihre Lage
   * hängt am Knoten). Gibt alle betroffenen Straßenzüge zurück.
   */
  update(net: Net, corridors: Iterable<string>, nodes: Iterable<string>): Set<string> {
    const affected = new Set(corridors);
    const nodeList = [...nodes];
    for (const id of nodeList) for (const c of this.adj.get(id) ?? []) affected.add(c);
    for (const id of nodeList) {
      this.removeNode(id);
      if (net.nodes[id]) this.placeNode(id, net.nodes[id].pos);
    }
    for (const id of affected) {
      this.removeCorridor(id);
      if (net.corridors[id]) this.placeCorridor(net, id);
    }
    for (const id of nodeList) for (const c of this.adj.get(id) ?? []) affected.add(c);
    return affected;
  }

  corridorsAt(nodeId: string): Iterable<string> {
    return this.adj.get(nodeId) ?? [];
  }

  /** Zahl der Straßenzug-Enden am Knoten */
  degree(nodeId: string): number {
    let d = 0;
    for (const c of this.adj.get(nodeId) ?? []) {
      const e = this.ends.get(c);
      if (e) d += (e[0] === nodeId ? 1 : 0) + (e[1] === nodeId ? 1 : 0);
    }
    return d;
  }

  order(cid: string): number {
    return this.seq.get(cid) ?? Infinity;
  }

  near(p: LngLat, metres: number): { nodes: Set<string>; corridors: Set<string> } {
    const nodes = new Set<string>(), corridors = new Set<string>();
    const [i0, j0] = this.cellXY([p[0] - metres * this.kx, p[1] - metres * this.ky]);
    const [i1, j1] = this.cellXY([p[0] + metres * this.kx, p[1] + metres * this.ky]);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const g = this.grid.get(`${i},${j}`);
        if (!g) continue;
        for (const id of g.n) nodes.add(id);
        for (const id of g.c) corridors.add(id);
      }
    return { nodes, corridors };
  }

  private cellXY(p: LngLat): [number, number] {
    return [Math.floor(p[0] / (this.cell * this.kx)), Math.floor(p[1] / (this.cell * this.ky))];
  }

  private cellAt(key: string) {
    let g = this.grid.get(key);
    if (!g) this.grid.set(key, (g = { c: new Set(), n: new Set() }));
    return g;
  }

  private placeNode(id: string, pos: LngLat) {
    const [i, j] = this.cellXY(pos);
    const key = `${i},${j}`;
    this.cellOfN.set(id, key);
    this.cellAt(key).n.add(id);
  }

  private removeNode(id: string) {
    const key = this.cellOfN.get(id);
    if (key === undefined) return;
    this.cellOfN.delete(id);
    const g = this.grid.get(key);
    g?.n.delete(id);
    if (g && !g.n.size && !g.c.size) this.grid.delete(key);
  }

  private placeCorridor(net: Net, id: string) {
    const c = net.corridors[id];
    const a = net.nodes[c.a], b = net.nodes[c.b];
    if (!this.seq.has(id)) this.seq.set(id, this.nextSeq++);
    this.ends.set(id, [c.a, c.b]);
    for (const k of [c.a, c.b]) {
      let s = this.adj.get(k);
      if (!s) this.adj.set(k, (s = new Set()));
      s.add(id);
    }
    if (!a || !b) return;
    const pts = [a.pos, ...c.shape, b.pos];
    const cells = new Set<string>();
    // je Stück die Zellen seines Rahmens
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k], q = pts[Math.min(k + 1, pts.length - 1)];
      const [i0, j0] = this.cellXY([Math.min(p[0], q[0]), Math.min(p[1], q[1])]);
      const [i1, j1] = this.cellXY([Math.max(p[0], q[0]), Math.max(p[1], q[1])]);
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) cells.add(`${i},${j}`);
    }
    const list = [...cells];
    this.cellsOfC.set(id, list);
    for (const key of list) this.cellAt(key).c.add(id);
  }

  private removeCorridor(id: string) {
    const e = this.ends.get(id);
    if (e) {
      for (const k of e) {
        const s = this.adj.get(k);
        s?.delete(id);
        if (s && !s.size) this.adj.delete(k);
      }
      this.ends.delete(id);
    }
    for (const key of this.cellsOfC.get(id) ?? []) {
      const g = this.grid.get(key);
      g?.c.delete(id);
      if (g && !g.n.size && !g.c.size) this.grid.delete(key);
    }
    this.cellsOfC.delete(id);
  }
}
