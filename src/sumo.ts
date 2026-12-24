/**
 * Export als SUMO-„plain XML“ (Knoten, Kanten, Verbindungen) samt netconvert-Konfiguration.
 * Erzeugen des Netzes:  netconvert -c <name>.netccfg   →  <name>.net.xml
 */
import type { Vec } from './geometry';
import type { LaneClass, Network } from './network';

const ALLOW: Record<LaneClass, string> = {
  car: 'passenger taxi bus coach delivery truck motorcycle emergency',
  bike: 'bicycle',
  tram: 'tram rail_urban',
  ped: 'pedestrian',
};

const NODE_TYPE = {
  none: 'right_before_left',
  stoplines: 'priority',
  priority: 'priority',
  signals: 'traffic_light',
  allstop: 'allway_stop',
} as const;

const xy = (p: Vec) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`;
/** Höhe je Ebene (m): Brücken oben, Tunnel unten */
export const LEVEL_HEIGHT = 6;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export interface SumoFiles {
  nodes: string;
  edges: string;
  connections: string;
  config: string;
}

export function sumoFiles(net: Network, name: string): SumoFiles {
  const nodes = [...net.nodes.values()]
    .map((n) => {
      const type = n.kind === 'end' ? 'dead_end' : n.kind === 'pass' ? 'priority' : n.junctionKind !== 'cross' ? 'priority' : NODE_TYPE[n.control];
      const z = (n.level ?? 0) * LEVEL_HEIGHT;
      return `  <node id="${n.id}" x="${n.pos[0].toFixed(2)}" y="${n.pos[1].toFixed(2)}"${z ? ` z="${z.toFixed(2)}"` : ''} type="${type}"/>`;
    })
    .join('\n');

  const nodeZ = new Map([...net.nodes.values()].map((n) => [n.id, (n.level ?? 0) * LEVEL_HEIGHT]));
  const edges = net.edges
    .map((e) => {
      // Brücke/Tunnel: Verlauf auf der Höhe der Ebene, Enden auf der Höhe der Knoten
      const z = (e.level ?? 0) * LEVEL_HEIGHT;
      const pts = z && e.shape.length === 2 ? [0, 0.2, 0.8, 1].map((t): Vec => [e.shape[0][0] + (e.shape[1][0] - e.shape[0][0]) * t, e.shape[0][1] + (e.shape[1][1] - e.shape[0][1]) * t]) : e.shape;
      const shape = z
        ? pts.map((p, i, l) => `${xy(p)},${(i === 0 ? nodeZ.get(e.from) ?? 0 : i === l.length - 1 ? nodeZ.get(e.to) ?? 0 : z).toFixed(2)}`).join(' ')
        : pts.map(xy).join(' ');
      const cars = e.lanes.filter((l) => l.cls === 'car').length;
      const lanes = e.lanes
        .map((l) => {
          const speed = l.cls === 'bike' ? 5.5 : l.cls === 'ped' ? 1.4 : e.speed;
          // gesperrt: Kfz-Spur nur für Notdienste
          const allow = e.noCar && l.cls === 'car' ? 'emergency' : ALLOW[l.cls];
          return `    <lane index="${l.index}" width="${l.width.toFixed(2)}" allow="${allow}" speed="${speed.toFixed(2)}"/>`;
        })
        .join('\n');
      return (
        `  <edge id="${e.id}" from="${e.from}" to="${e.to}" priority="${Math.max(1, cars)}" numLanes="${e.lanes.length}" ` +
        `speed="${e.speed.toFixed(2)}" spreadType="right" shape="${shape}" name="${esc(e.roadId)}">\n${lanes}${e.level ? `\n    <param key="layer" value="${e.level}"/>` : ''}\n  </edge>`
      );
    })
    .join('\n');

  const connections = net.conns
    .filter((c) => c.explicit)
    .map((c) => `  <connection from="${c.from}" to="${c.to}" fromLane="${c.fromLane}" toLane="${c.toLane}"/>`)
    .join('\n');

  const config = `<?xml version="1.0" encoding="UTF-8"?>
<configuration>
  <input>
    <node-files value="${name}.nod.xml"/>
    <edge-files value="${name}.edg.xml"/>
    <connection-files value="${name}.con.xml"/>
  </input>
  <output>
    <output-file value="${name}.net.xml"/>
  </output>
  <processing>
    <no-turnarounds value="true"/>
  </processing>
</configuration>
`;
  const wrap = (tag: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<!-- Streetlab-Export -->\n<${tag}>\n${body}\n</${tag}>\n`;
  return { nodes: wrap('nodes', nodes), edges: wrap('edges', edges), connections: wrap('connections', connections), config };
}

/** Alle Dateien nacheinander herunterladen */
export function downloadSumo(files: SumoFiles, name: string) {
  const list: [string, string][] = [
    [`${name}.nod.xml`, files.nodes],
    [`${name}.edg.xml`, files.edges],
    [`${name}.con.xml`, files.connections],
    [`${name}.netccfg`, files.config],
  ];
  list.forEach(([file, text], i) =>
    setTimeout(() => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/xml' }));
      a.download = file;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }, i * 250),
  );
}
