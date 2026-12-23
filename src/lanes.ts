import { armKey, armsAt, corridorLength, corridorPoints, eventAt, setCross, type End, type Net } from './core/net';
import { makeStrip } from './model';

/** Zufahrt zu einem Knoten: ein Straßenzug-Ende am Knoten */
export interface Approach {
  cid: string;
  end: End;
  /** Arm-ID (`Straßenzug:a|b`) */
  armId: string;
  name: string;
  label: string;
}

const COMPASS = ['Osten', 'Nordosten', 'Norden', 'Nordwesten', 'Westen', 'Südwesten', 'Süden', 'Südosten'];

/** Zufahrten am Knoten mit Himmelsrichtung, aus der sie kommen */
export function approachesAt(net: Net, nodeId: string): Approach[] {
  const n = net.nodes[nodeId];
  if (!n) return [];
  return armsAt(net, nodeId).map(({ c, end }) => {
    const pts = corridorPoints(net, c);
    const q = end === 'a' ? pts[1] : pts[pts.length - 2];
    const p = n.pos;
    const k = Math.cos((p[1] * Math.PI) / 180);
    const ang = Math.atan2(q[1] - p[1], (q[0] - p[0]) * k);
    const dir = COMPASS[(Math.round(ang / (Math.PI / 4)) + 8) % 8];
    return { cid: c.id, end, armId: armKey(c.id, end), name: c.name, label: `${c.name} aus ${dir}` };
  });
}

/**
 * Fügt vor dem Knoten eine Abbiegespur ein: Auf den letzten `length` Metern vor dem Knoten
 * bekommt der Straßenzug einen Querschnitt mit zusätzlichem Fahrstreifen samt Abbiegepfeil.
 * Die Verziehung entsteht automatisch an der neuen Querschnittsgrenze.
 */
export function addTurnLane(net: Net, a: Approach, turn: 'left' | 'right', length = 50): boolean {
  const c = net.corridors[a.cid];
  if (!c) return false;
  const L = corridorLength(net, c);
  const target = Math.min(length, L * 0.6);
  if (target < 3) return false;
  const [at0, at1] = a.end === 'a' ? [0, target / L] : [1 - target / L, 1];
  // Querschnitt am Knotenende; Zufahrt fährt am Ende „b“ in Zeichenrichtung auf den Knoten zu
  const profile = structuredClone(c.cross[a.end === 'a' ? 0 : eventAt(c, 1)].profile);
  const dir: 1 | -1 = a.end === 'b' ? 1 : -1;
  const lanes = profile.map((s, i) => (s.type === 'drive' && s.dir === dir ? i : -1)).filter((i) => i >= 0);
  if (!lanes.length) return false;
  // in Fahrtrichtung links = im Profil links bei dir +1, rechts bei dir −1
  const towardLeft = (turn === 'left') === (dir === 1);
  const at = towardLeft ? lanes[0] : lanes[lanes.length - 1] + 1;
  for (const i of lanes) profile[i].turn ??= 'straight';
  const lane = makeStrip('drive', 3.0, dir);
  lane.turn = turn;
  profile.splice(at, 0, lane);
  setCross(net, c.id, at0, at1, profile);
  return true;
}
