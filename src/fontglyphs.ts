/**
 * Schrift für Kartenbeschriftungen ohne Schriftserver: Glyphen werden im Browser als
 * Distanzfeld gezeichnet und als Glyphen-PBF über ein eigenes Protokoll geliefert.
 */
import maplibregl from 'maplibre-gl';

/** Protokoll und Adresse für `style.glyphs` */
export const GLYPH_PROTOCOL = 'slfont';
export const GLYPHS_URL = `${GLYPH_PROTOCOL}://{fontstack}/{range}`;
/** Schriftnamen für `text-font` */
export const FONT = ['Streetlab Sans'];
export const FONT_BOLD = ['Streetlab Sans Bold'];

const SIZE = 24;
const BUFFER = 3;
const RADIUS = 8;
const CUTOFF = 0.25;
const INF = 1e20;
const FAMILY = 'system-ui, "Segoe UI", Roboto, Arial, sans-serif';

/** Anzahl erzeugter Bereiche (für Tests) */
export const glyphStats = { ranges: 0 };

interface Glyph {
  id: number;
  bitmap: Uint8Array | null;
  width: number;
  height: number;
  left: number;
  top: number;
  advance: number;
}

// eindimensionale Distanztransformation (Felzenszwalb/Huttenlocher)
function edt1d(grid: Float64Array, offset: number, stride: number, length: number, f: Float64Array, v: Uint16Array, z: Float64Array) {
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  f[0] = grid[offset];
  for (let q = 1, k = 0, s = 0; q < length; q++) {
    f[q] = grid[offset + q * stride];
    const q2 = q * q;
    do {
      const r = v[k];
      s = (f[q] - f[r] + q2 - r * r) / (q - r) / 2;
    } while (s <= z[k] && --k > -1);
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  for (let q = 0, k = 0; q < length; q++) {
    while (z[k + 1] < q) k++;
    const r = v[k];
    grid[offset + q * stride] = f[r] + (q - r) * (q - r);
  }
}

function edt(data: Float64Array, x0: number, y0: number, w: number, h: number, grid: number, f: Float64Array, v: Uint16Array, z: Float64Array) {
  for (let x = x0; x < x0 + w; x++) edt1d(data, y0 * grid + x, grid, h, f, v, z);
  for (let y = y0; y < y0 + h; y++) edt1d(data, y * grid + x0, 1, w, f, v, z);
}

/** Zeichner je Schriftschnitt */
class SdfPainter {
  private ctx: CanvasRenderingContext2D;
  private size = SIZE + BUFFER * 4;
  private outer: Float64Array;
  private inner: Float64Array;
  private f: Float64Array;
  private z: Float64Array;
  private v: Uint16Array;

  constructor(weight: string) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = this.size;
    this.ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    this.ctx.font = `${weight} ${SIZE}px ${FAMILY}`;
    this.ctx.textBaseline = 'alphabetic';
    this.ctx.textAlign = 'left';
    this.ctx.fillStyle = 'black';
    const n = this.size * this.size;
    this.outer = new Float64Array(n);
    this.inner = new Float64Array(n);
    this.f = new Float64Array(this.size);
    this.z = new Float64Array(this.size + 1);
    this.v = new Uint16Array(this.size);
  }

  draw(id: number): Glyph {
    const ch = String.fromCodePoint(id);
    const m = this.ctx.measureText(ch);
    const advance = Math.round(m.width);
    const top = Math.ceil(m.actualBoundingBoxAscent);
    const left = Math.floor(-m.actualBoundingBoxLeft);
    const gw = Math.max(0, Math.min(this.size - BUFFER * 2, Math.ceil(m.actualBoundingBoxRight + m.actualBoundingBoxLeft)));
    const gh = Math.max(0, Math.min(this.size - BUFFER * 2, top + Math.ceil(m.actualBoundingBoxDescent)));
    // Grundlinie wie bei Server-Glyphen (MapLibre rechnet mit Abstand über dem Geviert)
    const glyph: Glyph = { id, bitmap: null, width: gw, height: gh, left, top: top - 27, advance };
    if (!gw || !gh) return { ...glyph, width: 0, height: 0 };
    const w = gw + 2 * BUFFER, h = gh + 2 * BUFFER, len = w * h;
    const { ctx, outer, inner } = this;
    ctx.clearRect(0, 0, this.size, this.size);
    ctx.fillText(ch, BUFFER - left, BUFFER + top);
    const img = ctx.getImageData(BUFFER, BUFFER, gw, gh).data;
    outer.fill(INF, 0, len);
    inner.fill(0, 0, len);
    for (let y = 0; y < gh; y++)
      for (let x = 0; x < gw; x++) {
        const a = img[4 * (y * gw + x) + 3] / 255;
        if (!a) continue;
        const j = (y + BUFFER) * w + x + BUFFER;
        if (a === 1) {
          outer[j] = 0;
          inner[j] = INF;
        } else {
          const d = 0.5 - a;
          outer[j] = d > 0 ? d * d : 0;
          inner[j] = d < 0 ? d * d : 0;
        }
      }
    edt(outer, 0, 0, w, h, w, this.f, this.v, this.z);
    edt(inner, BUFFER, BUFFER, gw, gh, w, this.f, this.v, this.z);
    const bmp = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const d = Math.sqrt(outer[i]) - Math.sqrt(inner[i]);
      bmp[i] = Math.max(0, Math.min(255, Math.round(255 - 255 * (d / RADIUS + CUTOFF))));
    }
    return { ...glyph, bitmap: bmp };
  }
}

// ---- Protobuf schreiben -------------------------------------------------------

class PbfWriter {
  private buf: number[] = [];
  varint(n: number) {
    n >>>= 0;
    while (n > 0x7f) {
      this.buf.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    this.buf.push(n);
  }
  tag(field: number, wire: number) {
    this.varint((field << 3) | wire);
  }
  uint(field: number, n: number) {
    this.tag(field, 0);
    this.varint(n);
  }
  sint(field: number, n: number) {
    this.tag(field, 0);
    this.varint((n << 1) ^ (n >> 31));
  }
  bytes(field: number, data: ArrayLike<number>) {
    this.tag(field, 2);
    this.varint(data.length);
    for (let i = 0; i < data.length; i++) this.buf.push(data[i]);
  }
  message(field: number, w: PbfWriter) {
    this.bytes(field, w.buf);
  }
  string(field: number, s: string) {
    this.bytes(field, new TextEncoder().encode(s));
  }
  finish() {
    return new Uint8Array(this.buf);
  }
}

/** Glyphen-PBF für einen Bereich von 256 Zeichen */
export function encodeGlyphs(stack: string, start: number, glyphs: Glyph[]): Uint8Array {
  const fs = new PbfWriter();
  fs.string(1, stack);
  fs.string(2, `${start}-${start + 255}`);
  for (const g of glyphs) {
    const w = new PbfWriter();
    w.uint(1, g.id);
    if (g.bitmap) w.bytes(2, g.bitmap);
    w.uint(3, g.width);
    w.uint(4, g.height);
    w.sint(5, g.left);
    w.sint(6, g.top);
    w.uint(7, g.advance);
    fs.message(3, w);
  }
  const root = new PbfWriter();
  root.message(1, fs);
  return root.finish();
}

const painters = new Map<string, SdfPainter>();
const cache = new Map<string, ArrayBuffer>();

/** Zeichen, die es gibt: Steuerzeichen und Ersatzbereiche überspringen */
const drawable = (id: number) => id >= 32 && !(id >= 0x7f && id < 0xa0) && !(id >= 0xd800 && id < 0xe000);

function rangeBuffer(stack: string, start: number): ArrayBuffer {
  const key = `${stack}|${start}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const weight = /bold/i.test(stack) ? '700' : '600';
  let p = painters.get(weight);
  if (!p) painters.set(weight, (p = new SdfPainter(weight)));
  const glyphs: Glyph[] = [];
  for (let id = start; id < start + 256; id++) if (drawable(id)) glyphs.push(p.draw(id));
  const bytes = encodeGlyphs(stack, start, glyphs);
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  cache.set(key, buf);
  glyphStats.ranges++;
  return buf;
}

let registered = false;

/** Protokoll einmal anmelden (vor dem ersten Kartenstil) */
export function registerGlyphs() {
  if (registered) return;
  registered = true;
  maplibregl.addProtocol(GLYPH_PROTOCOL, async (params) => {
    const m = /^[a-z]+:\/\/(.+)\/(\d+)-\d+/.exec(params.url);
    if (!m) throw new Error(`Glyphen-Adresse unbekannt: ${params.url}`);
    const stack = decodeURIComponent(m[1]).split(',')[0];
    return { data: rangeBuffer(stack, Number(m[2])) };
  });
}
