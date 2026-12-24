/** Fahrzeugkörper für die Schrägansicht (Meter, x vorn, z oben) */
import type { Vec } from './geometry';
import type { MeshName } from './simframe';

/** Farbe aus der Instanz (Fahrzeugfarbe) */
const BODY = '#010203';
const GLASS = '#1e2632';
const DARK = '#1c1d20';
/** Art je Ecke (Modus im Shader) */
const MODE: Record<string, number> = { [BODY]: 1, brake: 2, beam: 3, lamp: 4 };
/** Zahlen je Ecke: Lage, Normale, Farbe, Art */
export const SOLID_STRIDE = 11;

/** Scheinwerferkegel vor dem Fahrzeug */
const beams = (len: number, half: number, reach = 16): Vec[][] =>
  [1, -1].map((side) => [
    [len / 2, side * (half - 0.25)],
    [len / 2 + reach, side * (half + 1.6) - side * 2.2],
    [len / 2 + reach, side * (half + 1.6)],
    [len / 2, side * (half - 0.05)],
  ]);

/** Rechteck mit runden Ecken, gegen Uhrzeigersinn */
function rrect(x0: number, y0: number, x1: number, y1: number, r: number, n = 3): Vec[] {
  const pts: Vec[] = [];
  const corner = (cx: number, cy: number, a0: number) => {
    for (let i = 0; i <= n; i++) {
      const a = a0 + (i / n) * (Math.PI / 2);
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
  };
  corner(x1 - r, y0 + r, -Math.PI / 2);
  corner(x1 - r, y1 - r, 0);
  corner(x0 + r, y1 - r, Math.PI / 2);
  corner(x0 + r, y0 + r, Math.PI);
  return pts;
}

const oval = (cx: number, cy: number, rx: number, ry: number, n = 12): Vec[] =>
  Array.from({ length: n }, (_, i) => [cx + rx * Math.cos((i / n) * 2 * Math.PI), cy + ry * Math.sin((i / n) * 2 * Math.PI)] as Vec);

/** Prisma, oben optional schmaler */
interface Block {
  pts: Vec[];
  top?: Vec[];
  z0: number;
  z1: number;
  side: string;
  roof?: string;
}

/** Licht an Front oder Heck */
interface Lamp {
  x: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
  kind: 'brake' | 'lamp';
}

interface Body {
  blocks: Block[];
  lamps: Lamp[];
  /** flach auf der Fahrbahn */
  flat: { pts: Vec[]; color: string; z: number }[];
}

const SHADOW = 'rgba(0,0,0,0.30)';
const shadowOf = (pts: Vec[], d = 0.3) => ({ pts: pts.map(([x, y]) => [x + d, y - d] as Vec), color: SHADOW, z: 0.02 });
const beamsOf = (len: number, half: number, reach?: number) => beams(len, half, reach).map((pts) => ({ pts, color: 'beam', z: 0.025 }));
/** Lichterpaar links und rechts */
const pair = (x: number, a: number, b: number, z0: number, z1: number, kind: Lamp['kind']): Lamp[] => [
  { x, y0: a, y1: b, z0, z1, kind },
  { x, y0: -b, y1: -a, z0, z1, kind },
];

function bodyOf(m: MeshName): Body {
  switch (m) {
    case 'car':
      return {
        blocks: [
          { pts: rrect(-1.95, -0.8, 1.95, 0.8, 0.3), z0: 0, z1: 0.32, side: DARK },
          { pts: rrect(-2.25, -0.9, 2.25, 0.9, 0.32), z0: 0.28, z1: 0.86, side: BODY },
          { pts: rrect(-1.45, -0.82, 0.95, 0.82, 0.3), top: rrect(-1.15, -0.7, 0.4, 0.7, 0.26), z0: 0.86, z1: 1.45, side: GLASS, roof: BODY },
        ],
        lamps: [...pair(-2.27, 0.3, 0.6, 0.6, 0.76, 'brake'), ...pair(2.27, 0.3, 0.64, 0.54, 0.72, 'lamp')],
        flat: [shadowOf(rrect(-2.3, -0.95, 2.3, 0.95, 0.4)), ...beamsOf(4.5, 0.9)],
      };
    case 'van':
      return {
        blocks: [
          { pts: rrect(-2.45, -0.9, 2.45, 0.9, 0.3), z0: 0, z1: 0.32, side: DARK },
          { pts: rrect(-2.75, -1.0, 2.75, 1.0, 0.3), z0: 0.28, z1: 1.05, side: BODY },
          { pts: rrect(-2.75, -1.0, 1.4, 1.0, 0.2), z0: 1.05, z1: 2.1, side: BODY },
          { pts: rrect(1.3, -0.96, 2.5, 0.96, 0.2), top: rrect(1.3, -0.9, 1.65, 0.9, 0.12), z0: 1.05, z1: 2.0, side: GLASS, roof: GLASS },
        ],
        lamps: [...pair(-2.77, 0.55, 0.88, 0.62, 0.95, 'brake'), ...pair(2.77, 0.45, 0.8, 0.6, 0.76, 'lamp')],
        flat: [shadowOf(rrect(-2.8, -1.05, 2.8, 1.05, 0.35)), ...beamsOf(5.5, 1.0)],
      };
    case 'truck':
      return {
        blocks: [
          { pts: rrect(-5.0, -1.1, 4.8, 1.1, 0.1), z0: 0, z1: 0.95, side: '#2a2c30' },
          { pts: rrect(-5.2, -1.25, 2.6, 1.25, 0.12), z0: 0.95, z1: 3.5, side: BODY },
          { pts: rrect(2.8, -1.2, 5.0, 1.2, 0.28), z0: 0.5, z1: 1.75, side: '#2c4a7a' },
          { pts: rrect(2.8, -1.2, 4.97, 1.2, 0.28), top: rrect(2.8, -1.12, 4.6, 1.12, 0.24), z0: 1.75, z1: 3.0, side: GLASS, roof: '#2c4a7a' },
        ],
        lamps: [...pair(-5.03, 0.6, 1.0, 0.55, 0.85, 'brake'), ...pair(5.03, 0.6, 0.98, 0.7, 0.9, 'lamp')],
        flat: [shadowOf(rrect(-5.25, -1.3, 5.05, 1.3, 0.3), 0.4), ...beamsOf(10.2, 1.25, 18)],
      };
    case 'bus':
      return {
        blocks: [
          { pts: rrect(-5.8, -1.15, 5.8, 1.15, 0.3), z0: 0, z1: 0.36, side: DARK },
          { pts: rrect(-6, -1.27, 6, 1.27, 0.35), z0: 0.33, z1: 1.15, side: BODY },
          { pts: rrect(-5.97, -1.24, 5.97, 1.24, 0.33), z0: 1.15, z1: 2.55, side: GLASS },
          { pts: rrect(-6, -1.27, 6, 1.27, 0.35), z0: 2.55, z1: 3.0, side: BODY },
          { pts: rrect(-5.4, -0.9, 5.2, 0.9, 0.2), z0: 3.0, z1: 3.06, side: '#cfd2d6' },
          ...[-3.5, 0, 3.5].map((x) => ({ pts: rrect(x - 0.6, -0.5, x + 0.6, 0.5, 0.1), z0: 3.06, z1: 3.32, side: '#b5b9be' })),
        ],
        lamps: [...pair(-6.03, 0.75, 1.1, 0.55, 0.85, 'brake'), ...pair(6.03, 0.7, 1.05, 0.5, 0.7, 'lamp')],
        flat: [shadowOf(rrect(-6.05, -1.32, 6.05, 1.32, 0.4), 0.4), ...beamsOf(12, 1.27, 18)],
      };
    case 'tram':
      return {
        blocks: [
          { pts: rrect(-4.6, -1.1, 4.6, 1.1, 0.3), z0: 0, z1: 0.36, side: DARK },
          { pts: rrect(-4.9, -1.32, 4.9, 1.32, 0.4), z0: 0.33, z1: 1.1, side: BODY },
          { pts: rrect(-4.87, -1.29, 4.87, 1.29, 0.38), z0: 1.1, z1: 2.5, side: GLASS },
          { pts: rrect(-4.9, -1.32, 4.9, 1.32, 0.4), z0: 2.5, z1: 3.0, side: BODY },
          { pts: rrect(-4.5, -0.55, 4.5, 0.55, 0.15), z0: 3.0, z1: 3.15, side: '#c3c7cc' },
        ],
        lamps: [],
        flat: [shadowOf(rrect(-4.95, -1.37, 4.95, 1.37, 0.4), 0.4)],
      };
    case 'bike':
      return {
        blocks: [
          // zwei Räder, Rahmen darüber
          ...[-0.52, 0.52].map((x) => ({ pts: rrect(x - 0.33, -0.025, x + 0.33, 0.025, 0.01, 1), z0: 0, z1: 0.66, side: '#2b2c2e' })),
          { pts: rrect(-0.45, -0.03, 0.55, 0.03, 0.01, 1), z0: 0.5, z1: 0.7, side: '#2b2c2e' },
          { pts: rrect(0.5, -0.3, 0.6, 0.3, 0.03, 1), z0: 0.92, z1: 1.0, side: '#2b2c2e' },
          { pts: oval(-0.1, 0, 0.3, 0.22), top: oval(0, 0, 0.2, 0.19), z0: 0.7, z1: 1.42, side: '#3d6fb6' },
          { pts: oval(0.04, 0, 0.13, 0.13, 10), z0: 1.44, z1: 1.7, side: '#6b4a32' },
        ],
        lamps: [],
        flat: [shadowOf(oval(0, 0, 0.9, 0.3), 0.35), ...beamsOf(1.8, 0.1, 8).slice(0, 1)],
      };
    case 'signal':
      return {
        blocks: [],
        lamps: [],
        flat: [
          { pts: oval(0, 0, 0.8, 0.8, 14), color: '#1d1f22', z: 0.04 },
          { pts: oval(0, 0, 0.55, 0.55, 14), color: BODY, z: 0.05 },
        ],
      };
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

/** Eckfarbe; Instanzfarbe und Lichter im Shader */
const colorOf = (c: string): [number, number, number, number] => (c in MODE ? [1, 1, 1, 1] : rgba(c));

type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** Dreiecke je Form: Körper und Fahrbahn */
export function solidMesh(m: MeshName): { body: Float32Array; flat: Float32Array } {
  const b = bodyOf(m);
  const body: number[] = [], flat: number[] = [];
  const vert = (out: number[], p: V3, n: V3, c: string) => out.push(...p, ...n, ...colorOf(c), MODE[c] ?? 0);
  const tri = (out: number[], a: V3, b2: V3, c3: V3, n: V3, col: string) => {
    vert(out, a, n, col);
    vert(out, b2, n, col);
    vert(out, c3, n, col);
  };
  const fan = (out: number[], pts: Vec[], z: number, col: string) => {
    for (let i = 1; i < pts.length - 1; i++) tri(out, [...pts[0], z], [...pts[i], z], [...pts[i + 1], z], [0, 0, 1], col);
  };
  for (const k of b.blocks) {
    const top = k.top ?? k.pts;
    const n = k.pts.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const p0: V3 = [...k.pts[i], k.z0], p1: V3 = [...k.pts[j], k.z0];
      const q0: V3 = [...top[i], k.z1], q1: V3 = [...top[j], k.z1];
      const nn = unit(cross(sub(p1, p0), sub(q0, p0)));
      tri(body, p0, p1, q1, nn, k.side);
      tri(body, p0, q1, q0, nn, k.side);
    }
    fan(body, top, k.z1, k.roof ?? k.side);
  }
  // Lichter knapp vor der Fläche
  for (const l of b.lamps) {
    const nx = Math.sign(l.x);
    const a: V3 = [l.x, l.y0, l.z0], c: V3 = [l.x, l.y1, l.z1];
    tri(body, a, [l.x, l.y1, l.z0], c, [nx, 0, 0], l.kind);
    tri(body, a, c, [l.x, l.y0, l.z1], [nx, 0, 0], l.kind);
  }
  for (const f of b.flat) fan(flat, f.pts, f.z, f.color);
  return { body: new Float32Array(body), flat: new Float32Array(flat) };
}
