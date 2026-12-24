/**
 * Fahrzeuge als eigene WebGL-Ebene in MapLibre: je Form ein Dreiecksnetz (aus den Draufsicht-
 * Symbolen), je Fahrzeug eine Instanz — Tausende Fahrzeuge in wenigen Zeichenaufrufen.
 */
import type { CustomLayerInterface, Map as MapLibre } from 'maplibre-gl';
import type { Vec } from './geometry';
import { bus, car, cyclist, tram, truck, van, type Shape } from './glyphs';
import { MESHES, PALETTE, STRIDE, groupSlice, mercator, type Frame, type MeshName } from './simframe';

type GL = WebGLRenderingContext | WebGL2RenderingContext;

const BODY = '#010203';
/** Bremslichter: zwei rote Rechtecke am Heck */
const brakeLights = (len: number, half: number): Shape[] =>
  [1, -1].map((side) => ({
    pts: [
      [-len / 2, side * (half - 0.12)],
      [-len / 2 + 0.22, side * (half - 0.12)],
      [-len / 2 + 0.22, side * (half - 0.5)],
      [-len / 2, side * (half - 0.5)],
    ] as Vec[],
    color: 'brake',
    rank: 9,
  }));

/** Scheinwerferkegel vor dem Fahrzeug (nur nachts sichtbar) */
const beams = (len: number, half: number, reach = 16): Shape[] =>
  [1, -1].map((side) => ({
    pts: [
      [len / 2, side * (half - 0.25)],
      [len / 2 + reach, side * (half + 1.6) - side * 2.2],
      [len / 2 + reach, side * (half + 1.6)],
      [len / 2, side * (half - 0.05)],
    ] as Vec[],
    color: 'beam',
    rank: 0.5,
  }));

const circle = (r: number, color: string, rank: number, n = 14): Shape => ({
  pts: Array.from({ length: n }, (_, i) => [r * Math.cos((i / n) * 2 * Math.PI), r * Math.sin((i / n) * 2 * Math.PI)] as Vec),
  color,
  rank,
});

/** Formen je Netz: Karosserie in der Instanzfarbe (BODY) */
function shapesOf(m: MeshName): Shape[] {
  switch (m) {
    case 'car':
      return [...car(BODY), ...brakeLights(4.5, 0.9), ...beams(4.5, 0.9)];
    case 'van':
      return [...van(BODY), ...brakeLights(5.5, 1.0), ...beams(5.5, 1.0)];
    case 'truck':
      return [...truck(BODY), ...brakeLights(10.2, 1.25), ...beams(10.2, 1.25, 18)];
    case 'bus':
      return [...bus(BODY), ...brakeLights(12, 1.27), ...beams(12, 1.27, 18)];
    case 'bike':
      return [...cyclist(), ...beams(1.8, 0.1, 8).slice(0, 1)];
    case 'tram':
      // ein Wagen (Mitte des Zugs), Wagen werden einzeln gesetzt
      return tram()
        .filter((s) => s.pts.every(([x]) => Math.abs(x) < 5.3))
        .map((s) => (s.color === '#e8e9ea' ? { ...s, color: BODY } : s));
    case 'signal':
      return [circle(0.8, '#1d1f22', 2), circle(0.55, BODY, 3)];
  }
}

function rgba(c: string): [number, number, number, number] {
  if (c.startsWith('#')) {
    const n = parseInt(c.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  const m = c.match(/rgba?\(([^)]+)\)/);
  if (!m) return [1, 1, 1, 1];
  const [r, g, b, a = 1] = m[1].split(',').map(Number);
  return [r / 255, g / 255, b / 255, a];
}

/** Dreiecke (Fächer — alle Formen sind konvex) mit Farbe und Art: 0 fest, 1 Instanzfarbe, 2 Bremslicht, 3 Scheinwerfer */
function meshOf(shapes: Shape[]): { shadow: Float32Array; body: Float32Array } {
  const sh: number[] = [], bd: number[] = [];
  for (const s of shapes.slice().sort((a, b) => (a.rank ?? 2) - (b.rank ?? 2))) {
    const out = (s.rank ?? 2) <= 1 ? sh : bd;
    const mode = s.color === BODY ? 1 : s.color === 'brake' ? 2 : s.color === 'beam' ? 3 : 0;
    const [r, g, b, a] = mode === 3 ? [1, 0.93, 0.72, 0.34] : mode === 2 ? [0.93, 0.13, 0.13, 1] : mode === 1 ? [1, 1, 1, 1] : rgba(s.color);
    let pts = s.pts;
    const f = pts[0], l = pts[pts.length - 1];
    if (pts.length > 3 && f[0] === l[0] && f[1] === l[1]) pts = pts.slice(0, -1);
    for (let i = 1; i < pts.length - 1; i++)
      for (const p of [pts[0], pts[i], pts[i + 1]]) out.push(p[0], p[1], r, g, b, a, mode);
  }
  return { shadow: new Float32Array(sh), body: new Float32Array(bd) };
}

const VS = `
attribute vec2 a_pos;
attribute vec4 a_color;
attribute float a_mode;
attribute vec4 a_inst;
attribute vec3 a_inst2;
uniform mat4 u_matrix;
uniform vec2 u_scale;
uniform float u_grow;
uniform float u_dt;
uniform float u_alpha;
uniform float u_night;
uniform float u_lit;
uniform vec4 u_palette[16];
varying vec4 v_color;
void main() {
  vec2 p = a_pos * u_grow;
  vec2 r = vec2(p.x * a_inst.z - p.y * a_inst.w, p.x * a_inst.w + p.y * a_inst.z);
  // zwischen zwei Simulationsschritten in Fahrtrichtung weiterrücken
  vec2 ahead = a_inst.zw * a_inst2.z * u_dt;
  gl_Position = u_matrix * vec4(a_inst.xy + (r + ahead) * u_scale, 0.0, 1.0);
  vec4 c = a_color;
  if (a_mode > 0.5 && a_mode < 1.5) {
    int k = int(a_inst2.x + 0.5);
    vec4 pc = u_palette[0];
    for (int i = 0; i < 16; i++) if (i == k) pc = u_palette[i];
    c = pc;
  }
  // nachts: Rücklicht schwach an, Scheinwerfer an, Karosserie dunkler
  if (a_mode > 1.5 && a_mode < 2.5) c.a *= max(a_inst2.y, 0.55 * u_night);
  if (a_mode > 2.5) c.a *= u_night;
  if (a_mode < 1.5 && u_lit < 0.5) c.rgb *= 1.0 - 0.5 * u_night;
  v_color = vec4(c.rgb * c.a, c.a) * u_alpha;
}`;
const FS = `
precision mediump float;
varying vec4 v_color;
void main() { gl_FragColor = v_color; }`;

interface Inst {
  divisor(loc: number, d: number): void;
  draw(count: number, instances: number): void;
  unbindVao(): void;
}

function instancing(gl: GL): Inst | null {
  if (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) {
    const g = gl;
    return {
      divisor: (l, d) => g.vertexAttribDivisor(l, d),
      draw: (c, n) => g.drawArraysInstanced(g.TRIANGLES, 0, c, n),
      unbindVao: () => g.bindVertexArray(null),
    };
  }
  const ext = gl.getExtension('ANGLE_instanced_arrays');
  const vao = gl.getExtension('OES_vertex_array_object');
  if (!ext) return null;
  return {
    divisor: (l, d) => ext.vertexAttribDivisorANGLE(l, d),
    draw: (c, n) => ext.drawArraysInstancedANGLE(gl.TRIANGLES, 0, c, n),
    unbindVao: () => vao?.bindVertexArrayOES(null),
  };
}

/**
 * Ebene je Gruppe: Tunnel (unter dem Gelände, gedämpft), Gelände, Brücke (über den Brücken).
 * `group` wie in simframe, `alpha` Deckkraft.
 */
export class VehicleLayer implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  private map: MapLibre | null = null;
  private prog: WebGLProgram | null = null;
  private inst: Inst | null = null;
  private meshes: { shadow: WebGLBuffer; nShadow: number; body: WebGLBuffer; nBody: number }[] = [];
  private instBuf: WebGLBuffer | null = null;
  private frame: Frame | null = null;
  private dirty = false;
  private loc: Record<string, number> = {};
  private uni: Record<string, WebGLUniformLocation | null> = {};
  /** Anzahl gezeichneter Instanzen (für Tests) */
  drawn = 0;
  visible = true;
  /** Dunkelheit 0…1 (Tageszeit) */
  night = 0;

  constructor(
    readonly id = 'sim-vehicles',
    readonly group = 1,
    readonly alpha = 1,
  ) {}

  /** Ankunft des Bilds und Zeitraffer, um zwischen den Schritten weiterzurücken */
  private frameAt = 0;
  rate = 0;

  /** neues Bild übernehmen (wird beim nächsten Zeichnen hochgeladen) */
  setFrame(f: Frame | null) {
    this.frame = f;
    this.frameAt = performance.now();
    this.dirty = true;
    this.map?.triggerRepaint();
  }

  onAdd(map: MapLibre, gl: GL) {
    this.map = map;
    this.inst = instancing(gl);
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'Shader');
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'Programm');
    this.prog = p;
    for (const a of ['a_pos', 'a_color', 'a_mode', 'a_inst', 'a_inst2']) this.loc[a] = gl.getAttribLocation(p, a);
    for (const u of ['u_matrix', 'u_scale', 'u_grow', 'u_palette', 'u_dt', 'u_alpha', 'u_night', 'u_lit']) this.uni[u] = gl.getUniformLocation(p, u);
    this.meshes = MESHES.map((m) => {
      const { shadow, body } = meshOf(shapesOf(m));
      const b1 = gl.createBuffer()!, b2 = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, b1);
      gl.bufferData(gl.ARRAY_BUFFER, shadow, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, b2);
      gl.bufferData(gl.ARRAY_BUFFER, body, gl.STATIC_DRAW);
      return { shadow: b1, nShadow: shadow.length / 7, body: b2, nBody: body.length / 7 };
    });
    this.instBuf = gl.createBuffer();
    this.dirty = true;
  }

  onRemove(_map: MapLibre, gl: GL) {
    for (const m of this.meshes) gl.deleteBuffer(m.shadow), gl.deleteBuffer(m.body);
    if (this.instBuf) gl.deleteBuffer(this.instBuf);
    if (this.prog) gl.deleteProgram(this.prog);
    this.meshes = [];
    this.map = null;
  }

  render(gl: GL, matrix: ArrayLike<number>) {
    const f = this.frame;
    this.drawn = 0;
    if (!f || !this.prog || !this.inst || !this.map || !this.visible) return;
    const total = f.counts.reduce((a, b) => a + b, 0);
    const mine = groupSlice(f, this.group);
    if (!total || !mine.counts.some((n) => n)) return;
    const inst = this.inst;
    inst.unbindVao();
    gl.useProgram(this.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    if (this.dirty) {
      gl.bufferData(gl.ARRAY_BUFFER, f.buf.subarray(0, total * STRIDE), gl.DYNAMIC_DRAW);
      this.dirty = false;
    }
    // Matrix × Verschiebung zum Bezugspunkt, in doppelter Genauigkeit
    const [rx, ry] = f.ref;
    const m = Array.from(matrix);
    for (let r = 0; r < 4; r++) m[12 + r] = matrix[r] * rx + matrix[4 + r] * ry + matrix[12 + r];
    gl.uniformMatrix4fv(this.uni.u_matrix, false, new Float32Array(m));
    // Meter → Mercator am Bezugspunkt
    const lat = 360 * Math.atan(Math.exp(((180 - ry * 360) * Math.PI) / 180)) / Math.PI - 90;
    const lng = rx * 360 - 180;
    const e = mercator(lng + 1 / (111320 * Math.cos((lat * Math.PI) / 180)), lat);
    const n = mercator(lng, lat + 1 / 111320);
    gl.uniform2f(this.uni.u_scale, e[0] - rx, n[1] - ry);
    // weit herausgezoomt: Fahrzeuge vergrößern, damit sie sichtbar bleiben
    const mpp = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** this.map.getZoom());
    gl.uniform1f(this.uni.u_grow, Math.min(4, Math.max(1, (mpp * 5) / 4.5)));
    gl.uniform1f(this.uni.u_dt, Math.min(0.12, Math.max(0, ((performance.now() - this.frameAt) / 1000) * this.rate)));
    gl.uniform4fv(this.uni.u_palette, new Float32Array(PALETTE.flatMap((c) => rgba(c))));
    gl.uniform1f(this.uni.u_alpha, this.alpha);
    gl.uniform1f(this.uni.u_night, this.night);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    const L = this.loc;
    const at = mine.at;
    const enable = (loc: number, div: number) => {
      gl.enableVertexAttribArray(loc);
      inst.divisor(loc, div);
    };
    for (const pass of ['shadow', 'body'] as const)
      this.meshes.forEach((mesh, i) => {
        const nInst = mine.counts[i];
        const nVert = pass === 'shadow' ? mesh.nShadow : mesh.nBody;
        if (!nInst || !nVert) return;
        // Ampeln leuchten auch nachts
        gl.uniform1f(this.uni.u_lit, MESHES[i] === 'signal' ? 1 : 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, pass === 'shadow' ? mesh.shadow : mesh.body);
        enable(L.a_pos, 0);
        gl.vertexAttribPointer(L.a_pos, 2, gl.FLOAT, false, 28, 0);
        enable(L.a_color, 0);
        gl.vertexAttribPointer(L.a_color, 4, gl.FLOAT, false, 28, 8);
        enable(L.a_mode, 0);
        gl.vertexAttribPointer(L.a_mode, 1, gl.FLOAT, false, 28, 24);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
        const off = at[i] * STRIDE * 4;
        enable(L.a_inst, 1);
        gl.vertexAttribPointer(L.a_inst, 4, gl.FLOAT, false, STRIDE * 4, off);
        enable(L.a_inst2, 1);
        gl.vertexAttribPointer(L.a_inst2, 3, gl.FLOAT, false, STRIDE * 4, off + 16);
        inst.draw(nVert, nInst);
        if (pass === 'body') this.drawn += nInst;
      });
    // Zustand für MapLibre zurücksetzen
    for (const l of [L.a_inst, L.a_inst2]) inst.divisor(l, 0);
    for (const l of Object.values(L)) gl.disableVertexAttribArray(l);
  }
}
