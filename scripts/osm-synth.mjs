// Synthetische Großfläche: die Stuttgarter Testdaten k×k-mal versetzt aneinandergelegt (neue IDs).
// Aufruf als Modul: synthArea(k) → { data, bbox }
import { readFileSync } from 'node:fs';
export function synthArea(k = 3, file = new URL('fixtures/osm-stuttgart.json', import.meta.url)) {
  const src = JSON.parse(readFileSync(file, 'utf8'));
  let w = 180, s = 90, e = -180, n = -90;
  for (const el of src.elements) if (el.type === 'node') (w = Math.min(w, el.lon)), (e = Math.max(e, el.lon)), (s = Math.min(s, el.lat)), (n = Math.max(n, el.lat));
  const [dx, dy] = [e - w, n - s];
  const elements = [];
  for (let i = 0; i < k; i++)
    for (let j = 0; j < k; j++) {
      const off = (i * k + j) * 1e11;
      for (const el of src.elements) {
        if (el.type === 'node') elements.push({ ...el, id: el.id + off, lon: el.lon + i * dx, lat: el.lat + j * dy });
        else if (el.type === 'way') elements.push({ ...el, id: el.id + off, nodes: el.nodes.map((x) => x + off) });
      }
    }
  return { data: { elements }, bbox: [w, s, w + k * dx, s + k * dy] };
}
