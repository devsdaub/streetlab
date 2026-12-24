// Kleine Vektorkacheln (MVT) für Tests: Polygone mit Eigenschaften in einer Ebene, ohne Abhängigkeiten.
const EXTENT = 4096;

class Pbf {
  constructor() {
    this.b = [];
  }
  varint(n) {
    n = Math.floor(n);
    while (n > 0x7f) {
      this.b.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    this.b.push(n);
  }
  tag(f, w) {
    this.varint((f << 3) | w);
  }
  uint(f, n) {
    this.tag(f, 0);
    this.varint(n);
  }
  bytes(f, arr) {
    this.tag(f, 2);
    this.varint(arr.length);
    this.b.push(...arr);
  }
  str(f, s) {
    this.bytes(f, [...Buffer.from(s, 'utf8')]);
  }
  msg(f, p) {
    this.bytes(f, p.b);
  }
  packed(f, list) {
    const p = new Pbf();
    for (const n of list) p.varint(n);
    this.msg(f, p);
  }
  double(f, v) {
    this.tag(f, 1);
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(v);
    this.b.push(...buf);
  }
}

const zig = (n) => (n << 1) ^ (n >> 31);

/** Kachel (z, x, y) eines Punkts */
export function tileOf([lng, lat], z) {
  const n = 2 ** z;
  const x = ((lng + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return { x, y };
}

/**
 * Kachel mit einer Ebene. `features`: [{ ring: [[lng, lat], …] (geschlossen), props: {…} }].
 * Nur Teile in dieser Kachel werden geschrieben (Ringe außerhalb entfallen ganz).
 */
export function encodeTile(z, x, y, layer, features) {
  const keys = [], values = [];
  const keyIdx = (k) => (keys.includes(k) ? keys.indexOf(k) : keys.push(k) - 1);
  const valIdx = (v) => {
    const i = values.findIndex((w) => w === v);
    return i >= 0 ? i : values.push(v) - 1;
  };
  const L = new Pbf();
  L.uint(15, 2);
  L.str(1, layer);
  let id = 1;
  for (const f of features) {
    const pts = f.ring.map((p) => {
      const t = tileOf(p, z);
      return [Math.round((t.x - x) * EXTENT), Math.round((t.y - y) * EXTENT)];
    });
    if (pts.every(([a, b]) => a < 0 || b < 0 || a > EXTENT || b > EXTENT)) continue;
    // Außenring im Uhrzeigersinn (y nach unten)
    let area = 0;
    for (let i = 0; i < pts.length - 1; i++) area += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
    const ring = area < 0 ? pts.slice(0, -1).reverse() : pts.slice(0, -1);
    const geom = [];
    let cx = 0, cy = 0;
    ring.forEach(([a, b], i) => {
      if (i === 0) geom.push((1 & 7) | (1 << 3));
      if (i === 1) geom.push((2 & 7) | ((ring.length - 1) << 3));
      geom.push(zig(a - cx), zig(b - cy));
      cx = a;
      cy = b;
    });
    geom.push(7 | (1 << 3));
    const tags = [];
    for (const [k, v] of Object.entries(f.props)) tags.push(keyIdx(k), valIdx(v));
    const F = new Pbf();
    F.uint(1, id++);
    F.packed(2, tags);
    F.uint(3, 3);
    F.packed(4, geom);
    L.msg(2, F);
  }
  for (const k of keys) L.str(3, k);
  for (const v of values) {
    const V = new Pbf();
    if (typeof v === 'string') V.str(1, v);
    else if (typeof v === 'boolean') V.uint(7, v ? 1 : 0);
    else V.double(3, v);
    L.msg(4, V);
  }
  L.uint(5, EXTENT);
  const T = new Pbf();
  T.msg(3, L);
  return Buffer.from(T.b);
}
