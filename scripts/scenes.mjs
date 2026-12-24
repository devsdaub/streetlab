// Testszenen für Kreuzungen — Koordinaten in Metern um einen Ursprung in Stuttgart.
const O = [9.1706, 48.7795];
const k = Math.cos((O[1] * Math.PI) / 180);
const ll = (x, y) => [O[0] + x / (111320 * k), O[1] + y / 111320];
let n = 0;
const S = (type, width, dir = 1) => ({ id: 's' + n++, type, width, dir, lineRight: 'auto' });

const wohn = () => [S('sidewalk', 2.5), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('parking', 2), S('sidewalk', 2.5)];
const haupt = () => [S('sidewalk', 2.5), S('bike', 2, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 2, 1), S('sidewalk', 2.5)];
const allee = () => [S('sidewalk', 3), S('green', 2.5), S('drive', 3.25, -1), S('median', 3), S('drive', 3.25, 1), S('green', 2.5), S('sidewalk', 3)];
const road = (id, pts, profile) => ({ id, name: id, points: pts.map(([x, y]) => ll(x, y)), profile, smooth: true });
const pol = (cx, cy, r, deg) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)];

export const scenes = {
  // Kreuzung (4 Arme), T-Einmündung, schiefe Einmündung (3 Arme), Knick mit Profilwechsel
  all: {
    version: 1, name: 'Testszenen',
    view: { center: ll(75, -50), zoom: 17.3 },
    roads: [
      road('kreuz-ow', [[-60, 0], [0, 0], [60, 0]], haupt()),
      road('kreuz-ns', [[0, -60], [0, 0], [0, 60]], wohn()),
      road('t-ow', [[90, 0], [150, 0], [210, 0]], allee()),
      road('t-s', [[150, 0], [150, -60]], wohn()),
      road('y-1', [[0, -140], pol(0, -140, 60, 200)], haupt()),
      road('y-2', [[0, -140], pol(0, -140, 60, 330)], wohn()),
      road('y-3', [[0, -140], pol(0, -140, 60, 95)], wohn()),
      road('knick-1', [[150, -120], [90, -150]], haupt()),
      road('knick-2', [[150, -120], [200, -80]], wohn()),
    ],
  },
};
const key = (p) => p[0].toFixed(8) + ',' + p[1].toFixed(8);
const T = (type, width, dir = 1, planting) => ({ ...S(type, width, dir), ...(planting ? { planting } : {}) });
const rbProf = () => [S('sidewalk', 2.5), S('drive', 3.5, -1), S('drive', 3.5, 1), S('sidewalk', 2.5)];
scenes.style = {
  version: 1, name: 'Stiltest', view: { center: ll(75, -35), zoom: 17.4 },
  junctions: {
    [key(ll(0, 0))]: { kind: 'cross', radius: 6, crossing: 'zebra', bikeCrossing: true, stopLines: true, rbRadius: 15, rbLane: 6.5 },
    [key(ll(160, 0))]: { kind: 'roundabout', radius: 8, crossing: 'zebra', bikeCrossing: false, stopLines: false, rbRadius: 16, rbLane: 6.5 },
  },
  roads: [
    road('haupt', [[-70, 0], [0, 0], [70, 0]], haupt()),
    road('wohn', [[0, -55], [0, 0], [0, 60]], wohn()),
    road('rb-w', [[90, 0], [160, 0]], rbProf()),
    road('rb-e', [[160, 0], [230, 0]], rbProf()),
    road('rb-n', [[160, 0], [160, 60]], rbProf()),
    road('rb-s', [[160, 0], [160, -55]], rbProf()),
    road('allee', [[-70, -95], [80, -100], [230, -95]], [S('sidewalk', 3), T('green', 3, 1, 'trees'), S('drive', 3.25, -1), S('tram', 3.2, -1), S('tram', 3.2, 1), S('drive', 3.25, 1), T('green', 2.5, 1, 'flowers'), S('sidewalk', 3)]),
  ],
};
scenes.trans = {
  version: 1, name: 'Verziehung', view: { center: ll(20, 0), zoom: 18.1 },
  roads: [
    road('A', [[-90, 0], [-20, 0]], [S('sidewalk', 2.5), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('bike', 2, 1), S('sidewalk', 2.5)]),
    road('B', [[-20, 0], [40, 6]], [S('sidewalk', 2.5), T('green', 2.5, 1, 'trees'), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 2, 1), S('sidewalk', 2.5)]),
    road('C', [[40, 6], [120, 0]], [S('sidewalk', 2.5), S('drive', 3.25, -1), S('drive', 3.25, -1), S('drive', 3.25, 1), S('drive', 3.25, 1), S('sidewalk', 2.5)]),
  ],
};
scenes.user = {
  version: 1, name: 'Wie im Screenshot', view: { center: ll(0, 0), zoom: 18.6 },
  roads: [
    road('vorher', [[-80, -4], [0, 0]], [S('sidewalk', 2.5), S('parking', 2), S('drive', 3, -1), S('drive', 3, 1), S('sidewalk', 2.5), S('bike', 2, 1)]),
    road('nachher', [[0, 0], [80, 6]], [S('sidewalk', 2.5), T('green', 2.5, 1, 'trees'), S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 2, 1), S('sidewalk', 2.5)]),
  ],
};
// Härtetest für Kreuzungen: versetzte Einmündungen, verschiedene Arme, Kurve, Abbiegespuren
scenes.stress = {
  version: 1, name: 'Kreuzungs-Härtetest', view: { center: ll(60, -40), zoom: 17.6 },
  junctions: {
    [key(ll(150, 0))]: { kind: 'cross', radius: 8, crossing: 'zebra', bikeCrossing: true, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 },
  },
  roads: [
    // Hauptachse mit zwei versetzten Einmündungen 18 m auseinander
    road('achse', [[-60, 0], [0, 0], [18, 0], [150, 0], [230, 0]], haupt()),
    road('nord', [[0, 0], [0, 60]], wohn()),
    road('sued', [[18, 0], [18, -60]], wohn()),
    // Kreuzung mit Mittelinsel-Arm, Stadtbahn-Arm und gekrümmtem Arm
    road('allee-n', [[150, 0], [150, 70]], allee()),
    road('bahn-s', [[150, 0], [160, -40], [190, -80]], [S('sidewalk', 3), S('drive', 3.25, -1), S('tram', 3.2, -1), S('tram', 3.2, 1), S('drive', 3.25, 1), S('sidewalk', 3)]),
  ],
};
// Streetcraft-Elemente: Parkwinkel, Schrift, Tempo, Insel an Querung, Gleise durch Kreuzung
const P = (a) => ({ ...S('parking', a === 90 ? 5 : a === 45 ? 4.6 : 2), ...(a ? { parkAngle: a } : {}) });
scenes.assets = {
  version: 1, name: 'Elemente', traffic: true, view: { center: ll(60, -10), zoom: 18.3 },
  junctions: { [key(ll(120, 0))]: { kind: 'cross', radius: 8, crossing: 'zebra', bikeCrossing: true, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 } },
  roads: [
    { ...road('parken', [[-40, 0], [120, 0]], [S('sidewalk', 2.5), P(90), { ...S('drive', 3.25, -1), text: '30' }, { ...S('drive', 3.25, 1), text: '30' }, P(45), S('sidewalk', 2.5)]), speed: 30 },
    road('ost', [[120, 0], [200, 0]], [S('sidewalk', 3), S('drive', 3.25, -1), S('tram', 3.2, -1), S('tram', 3.2, 1), S('drive', 3.25, 1), S('sidewalk', 3)]),
    road('nord', [[120, 0], [120, 60]], [S('sidewalk', 3), S('drive', 3.25, -1), S('median', 2.5), S('drive', 3.25, 1), S('sidewalk', 3)]),
    road('sued', [[120, 0], [125, -40], [150, -70]], [S('sidewalk', 3), S('drive', 3.25, -1), S('tram', 3.2, -1), S('tram', 3.2, 1), S('drive', 3.25, 1), S('sidewalk', 3)]),
  ],
};
// Schiefe Ampelkreuzung wie im Nutzer-Screenshot: Radwege außen, Grünstreifen, Abbiegespur
scenes.skew = {
  version: 1, name: 'Schiefe Kreuzung', view: { center: ll(0, 0), zoom: 19.2 },
  junctions: { [key(ll(0, 0))]: { kind: 'cross', radius: 8, crossing: 'zebra', bikeCrossing: true, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 } },
  roads: [
    road('nw', [[0, 0], pol(0, 0, 70, 145)], [S('bike', 2, 1), S('sidewalk', 2.5), S('drive', 3.25, 1), S('drive', 3.25, -1), S('sidewalk', 2.5)]),
    road('ne', [[0, 0], pol(0, 0, 70, 42)], [S('drive', 3.25, -1), S('drive', 3.25, 1), T('green', 2.5, 1, 'trees'), S('bike', 2, 1)]),
    road('se', [[0, 0], pol(0, 0, 70, -32)], [S('bike', 2, 1), { ...S('drive', 3.25, -1), turn: 'left' }, S('drive', 3.25, -1), S('drive', 3.25, 1), S('sidewalk', 2.5)]),
    road('s', [[0, 0], pol(0, 0, 70, -112)], [S('drive', 3.25, -1), S('drive', 3.25, 1), S('bike', 2, 1)]),
  ],
};
export { ll };
// Kreuzungsbereiche aus mehreren Knoten: Richtungsfahrbahn × Richtungsfahrbahn, versetzte
// T-Einmündung, Kreuzung mit fünf Armen, Kreisverkehr nahe einer Kreuzung
const einbahn = () => [S('drive', 3.25, 1), S('drive', 3.25, 1), S('sidewalk', 2.5)];
const sig = { kind: 'cross', radius: 6, crossing: 'furt', bikeCrossing: true, stopLines: true, control: 'signals', rbRadius: 15, rbLane: 6.5 };
scenes.cluster = {
  version: 1, name: 'Kreuzungsbereiche', view: { center: ll(380, 0), zoom: 16.4 },
  junctions: {
    [key(ll(8, 8))]: sig,
    [key(ll(516, 0))]: { ...sig, crossing: 'zebra', control: 'priority' },
    [key(ll(750, 0))]: { kind: 'roundabout', radius: 6, crossing: 'zebra', bikeCrossing: false, stopLines: false, rbRadius: 15, rbLane: 6.5 },
    [key(ll(782, 0))]: { ...sig, crossing: 'zebra' },
  },
  roads: [
    // Richtungsfahrbahnen: Nord/Süd bei x = ±8, Ost/West bei y = ±8
    road('dd-nord', [[8, -70], [8, -8], [8, 8], [8, 70]], einbahn()),
    road('dd-sued', [[-8, 70], [-8, 8], [-8, -8], [-8, -70]], einbahn()),
    road('dd-ost', [[-70, -8], [-8, -8], [8, -8], [70, -8]], einbahn()),
    road('dd-west', [[70, 8], [8, 8], [-8, 8], [-70, 8]], einbahn()),
    // versetzte T-Einmündung (18 m)
    road('vt-achse', [[160, 0], [240, 0], [258, 0], [340, 0]], wohn()),
    road('vt-nord', [[240, 0], [240, 60]], wohn()),
    road('vt-sued', [[258, 0], [258, -60]], wohn()),
    // fünf Arme an zwei Knoten (16 m)
    road('f-achse', [[420, 0], [500, 0], [516, 0], [600, 0]], haupt()),
    road('f-nord', [[500, 0], [495, 60]], wohn()),
    road('f-nordost', [[516, 0], [560, 45]], wohn()),
    road('f-sued', [[516, 0], [520, -60]], wohn()),
    // Kreisverkehr und Kreuzung 32 m daneben
    road('rk-west', [[680, 0], [750, 0]], rbProf()),
    road('rk-nord', [[750, 0], [750, 60]], rbProf()),
    road('rk-sued', [[750, 0], [750, -60]], rbProf()),
    road('rk-ost', [[750, 0], [782, 0], [860, 0]], rbProf()),
    road('rk-quer', [[782, 60], [782, 0], [782, -60]], wohn()),
  ],
};
// Brücke über eine Straße: Nord-Süd-Straße steigt als Brücke über die Hauptstraße (ohne Knoten),
// dazu eine Einmündung auf der Brücke (Kreuzung auf Ebene 1)
const bridgeAt = (from, to, layer = 1) => [{ kind: 'bridge', layer, from, to }];
scenes.bridge = {
  version: 1, name: 'Brücke über Straße', view: { center: ll(0, 0), zoom: 17.6 },
  roads: [
    road('unten', [[-90, 0], [90, 0]], haupt()),
    { ...road('bruecke', [[0, -90], [0, -30], [0, 12], [0, 30], [0, 90]], wohn()), structures: bridgeAt(1, 3) },
    { ...road('rampe', [[0, 12], [35, 40], [80, 55]], wohn()), structures: bridgeAt(0, 1) },
  ],
};
// Tunnel unter einer Kreuzung: Ampelkreuzung, darunter quer ein Tunnel mit Portalen
scenes.tunnel = {
  version: 1, name: 'Tunnel unter Kreuzung', view: { center: ll(0, 0), zoom: 17.4 },
  junctions: { [key(ll(0, 0))]: { ...sig, crossing: 'zebra' } },
  roads: [
    road('ow', [[-90, 0], [0, 0], [90, 0]], haupt()),
    road('ns', [[0, -90], [0, 0], [0, 90]], wohn()),
    { ...road('tunnel', [[-90, -75], [-40, -33], [40, 33], [90, 75]], [S('sidewalk', 1), S('drive', 3.5, -1), S('drive', 3.5, 1), S('sidewalk', 1)]), structures: [{ kind: 'tunnel', layer: -1, from: 1, to: 2 }] },
  ],
};
