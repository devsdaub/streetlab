import type { FeatureCollection, Polygon } from 'geojson';

const M = 111320;

/** Gruppe einer Ebene in Zeichenreihenfolge: Tunnel, Gelände, Brücken (1, ab 2) */
const levelGroup = (lv: number | undefined) => (!lv ? 1 : lv < 0 ? 0 : lv === 1 ? 2 : 3);

/**
 * Flächen in Zeichenreihenfolge wie in der Karte: je Ebene (Tunnel, Gelände, Brücken) erst die
 * Flächen nach Rang, dann Markierungen, dann Dekor nach Rang. Ohne `tunnels` entfallen Tunnel.
 */
export function svgOrder(surfaces: FeatureCollection, markings: FeatureCollection, decor: FeatureCollection, tunnels = true) {
  const byRank = (a: { properties: any }, b: { properties: any }) => (a.properties?.rank ?? 0) - (b.properties?.rank ?? 0);
  const out: FeatureCollection['features'] = [];
  for (let g = 0; g < 4; g++) {
    if (g === 0 && !tunnels) continue;
    const of = (fc: FeatureCollection) => fc.features.filter((f) => levelGroup(f.properties?.lv) === g);
    out.push(...of(surfaces).sort(byRank), ...of(markings), ...of(decor).sort(byRank));
  }
  return out.filter((f) => f.geometry.type === 'Polygon');
}

/**
 * Exportiert den Entwurf als SVG — reine Vektoren, beliebig skalierbar.
 * 1 SVG-Einheit = 1 m; die Bildgröße entspricht dem Maßstab 1:250 bei 96 dpi.
 */
export function exportSvg(
  surfaces: FeatureCollection,
  markings: FeatureCollection,
  decor: FeatureCollection,
  filename: string,
  opts: { tunnels?: boolean; tunnelOpacity?: number } = {},
) {
  const polys = svgOrder(surfaces, markings, decor, opts.tunnels ?? true);
  if (!polys.length) return false;

  let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
  for (const f of polys) {
    for (const [lng, lat] of (f.geometry as Polygon).coordinates[0]) {
      minLng = Math.min(minLng, lng); maxLng = Math.max(maxLng, lng);
      minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
    }
  }
  const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const x = (lng: number) => ((lng - minLng) * M * k).toFixed(2);
  const y = (lat: number) => ((maxLat - lat) * M).toFixed(2);
  const w = (maxLng - minLng) * M * k, h = (maxLat - minLat) * M;

  // aufeinanderfolgende Flächen gleicher Farbe (und Ebene) zu einem Pfad zusammenfassen
  const paths: { color: string; tunnel: boolean; d: string[] }[] = [];
  for (const f of polys) {
    const color = f.properties?.color ?? '#888';
    const tunnel = (f.properties?.lv ?? 0) < 0;
    const ring = (f.geometry as Polygon).coordinates[0];
    const d = 'M' + ring.map(([lng, lat]) => `${x(lng)} ${y(lat)}`).join('L') + 'Z';
    const last = paths[paths.length - 1];
    if (last?.color === color && last.tunnel === tunnel) last.d.push(d);
    else paths.push({ color, tunnel, d: [d] });
  }
  const fade = opts.tunnelOpacity ?? 0.45;

  const px = 96 / 0.0254 / 250; // Pixel pro Meter bei 1:250
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.toFixed(2)} ${h.toFixed(2)}" ` +
    `width="${Math.round(w * px)}" height="${Math.round(h * px)}">\n` +
    paths
      .map((p) => {
        // rgba als Farbe + Deckkraft (SVG 1.1 kennt kein rgba)
        const m = p.color.match(/^rgba\(([^)]+)\)$/);
        const [rgb, a] = m ? [`rgb(${m[1].split(',').slice(0, 3).join(',')})`, +m[1].split(',')[3]] : [p.color, 1];
        const op = a * (p.tunnel ? fade : 1);
        return `<path fill="${rgb}"${op < 1 ? ` fill-opacity="${+op.toFixed(3)}"` : ''} d="${p.d.join('')}"/>`;
      })
      .join('\n') +
    '\n</svg>\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return true;
}
