/** Hintergrund-Rechner für den Kachel-Import */
import type { Grid, TileId } from './osm';
import type { LngLat } from './model';
import { TileAssembler } from './osmtiles';

export type WorkerIn =
  | { type: 'start'; ring: LngLat[]; grid: Grid; tiles: TileId[]; clip?: LngLat[] | null }
  | { type: 'tile'; tile: TileId; text: string }
  | { type: 'finish' };

const ctx = self as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<WorkerIn>) => void) | null };
let asm: TileAssembler | null = null;

ctx.onmessage = (e) => {
  const m = e.data;
  const t0 = performance.now();
  try {
    if (m.type === 'start') asm = new TileAssembler(m.ring, m.grid, m.tiles, 2, m.clip ?? null);
    else if (m.type === 'tile') ctx.postMessage({ type: 'result', tile: m.tile, res: asm!.add(m.tile, JSON.parse(m.text)), ms: performance.now() - t0 });
    else if (m.type === 'finish') ctx.postMessage({ type: 'result', final: true, res: asm!.finish(), ms: performance.now() - t0 });
  } catch (err) {
    ctx.postMessage({ type: 'error', tile: m.type === 'tile' ? m.tile : null, message: (err as Error).message });
  }
};
