/**
 * Übergang vom alten Format: Straßen, die sich über gleiche Koordinaten verbinden. Nur noch für
 * Eingaben im alten Format (OSM-Import, alte Dateien, Testszenen) — Topologie im Programm kommt
 * ausschließlich aus dem Netz.
 */
import type { LngLat } from '../model';
import { fromProject, toRoads, type LegacyRoads } from './net';

/** Koordinaten-Schlüssel (auf ~1 mm) für Eingaben im alten Format */
export const nodeKey = (p: LngLat) => `${p[0].toFixed(8)},${p[1].toFixed(8)}`;

/** Altes Projekt → Netz und abgeleitete Sicht (Straßen mit Knoten-IDs, Einstellungen je Knoten-ID) */
export function legacyView(p: LegacyRoads) {
  const net = fromProject(p);
  return { net, ...toRoads(net) };
}
