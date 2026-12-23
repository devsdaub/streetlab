/** Kürzeste Wege nach Reisezeit auf dem Kantengraph (Dijkstra mit Binärheap). */

export class RouteGraph {
  /** Nachfolger je Kante: [Kante, Zuschlag (s)] */
  private next: { to: number; extra: number }[][];

  constructor(public readonly n: number) {
    this.next = Array.from({ length: n }, () => []);
  }

  add(from: number, to: number, extra: number) {
    const list = this.next[from];
    const old = list.find((x) => x.to === to);
    if (old) old.extra = Math.min(old.extra, extra);
    else list.push({ to, extra });
  }

  successors(e: number) {
    return this.next[e];
  }

  /**
   * Kürzeste Wege ab Kante `from` (ihre Fahrzeit zählt mit). `cost[e]` = Fahrzeit über Kante e.
   * Ergebnis: Ankunftszeit am Ende jeder Kante und Vorgänger.
   */
  tree(from: number, cost: Float64Array): { dist: Float64Array; prev: Int32Array } {
    const dist = new Float64Array(this.n).fill(Infinity);
    const prev = new Int32Array(this.n).fill(-1);
    const heap = new Heap();
    dist[from] = cost[from];
    heap.push(from, dist[from]);
    while (heap.size) {
      const [e, d] = heap.pop();
      if (d > dist[e]) continue;
      for (const { to, extra } of this.next[e]) {
        const nd = d + extra + cost[to];
        if (nd < dist[to]) {
          dist[to] = nd;
          prev[to] = e;
          heap.push(to, nd);
        }
      }
    }
    return { dist, prev };
  }
}

/** Weg aus dem Vorgängerfeld (Anfang … Ziel), null = nicht erreichbar */
export function pathTo(prev: Int32Array, from: number, to: number): Int32Array | null {
  const out: number[] = [];
  for (let e = to, guard = 0; e !== -1 && guard < prev.length + 1; e = prev[e], guard++) {
    out.push(e);
    if (e === from) return Int32Array.from(out.reverse());
  }
  return null;
}

class Heap {
  private ids: number[] = [];
  private keys: number[] = [];
  get size() {
    return this.ids.length;
  }
  push(id: number, key: number) {
    const ids = this.ids, keys = this.keys;
    let i = ids.length;
    ids.push(id);
    keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p];
      keys[i] = keys[p];
      i = p;
    }
    ids[i] = id;
    keys[i] = key;
  }
  pop(): [number, number] {
    const ids = this.ids, keys = this.keys;
    const top: [number, number] = [ids[0], keys[0]];
    const id = ids.pop()!, key = keys.pop()!;
    const n = ids.length;
    if (n) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mk = key;
        if (l < n && keys[l] < mk) (m = l), (mk = keys[l]);
        if (r < n && keys[r] < mk) m = r;
        if (m === i) break;
        ids[i] = ids[m];
        keys[i] = keys[m];
        i = m;
      }
      ids[i] = id;
      keys[i] = key;
    }
    return top;
  }
}
