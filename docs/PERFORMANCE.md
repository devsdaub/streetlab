# Leistung großer Netze

Ziel: große Teile von Stuttgart (zehntausende Straßenzüge) öffnen, bearbeiten und simulieren,
ohne dass es ruckelt.

## Messen

```sh
PORT=5332 node scripts/perf.mjs                       # s2k, s10k, s30k, osm10k und Simulation
PORT=5332 node scripts/perf.mjs --nets s30k --sim ""  # nur ein Netz, ohne Simulation
```

`scripts/perf.mjs` startet einen eigenen Vite auf `PORT` und misst in headless Edge (echte GPU)
über das Gerüst der Bedientests (`scripts/e2e/lib.mjs`). Netze aus `scripts/perfnet.mjs`,
deterministisch:

- **sN**: Stadtraster mit etwa N Straßenzügen — Hauptstraßen (4 Fahrstreifen, Radwege,
  Baumreihe), Sammelstraßen mit Parken, Wohnstraßen (Tempo 30, teils Einbahn), geschwungene
  Züge, fehlende Abschnitte, Querschnittswechsel, Zufahrten am Rand.
- **osmN**: OSM-Ausschnitt Stuttgart-Mitte (`scripts/fixtures/osm-stuttgart.json`, wie beim Import
  umgerechnet und nachgearbeitet), so oft versetzt nebeneinander, bis N erreicht ist.

Gemessen je Netz:

| Wert | Wie |
| --- | --- |
| Öffnen | Seite neu laden, Projekt aus IndexedDB, bis die Ansicht fertig ist (`settled`) |
| längste Sperre | längster Task im Hauptthread beim Öffnen |
| Verschieben/Zoomen | Bildabstände (`requestAnimationFrame`) beim Ziehen der Karte mit der Maus (ein Ereignis je 16 ms) bei Zoom 17, Mausrad heraus, Ziehen, Zoom 13,5, Ziehen, zurück auf 17; lange Tasks > 50 ms |
| Ziehen | Knoten nahe der Mitte ziehen: Zeit vom Mausereignis bis zum Ende des Neuaufbaus |
| Zeichnen, Rückgängig | Straße quer über eine Straße: Enter bzw. Strg+Z bis zum Ende des Neuaufbaus |
| Speichern | `store.flush()` (Datei-Inhalt und IndexedDB) |
| Heap | JS-Heap des Hauptthreads nach Speicherbereinigung (ohne Worker der Karte) |

Simulation auf s2k: Bildabstand bei 1× sowie höchste Schrittzahl je Sekunde (Zeitraffer 100×,
Schritt 0,1 s) bei 1.000, 5.000 und 10.000 Fahrzeugen.

Rechner der Messung: Windows 11, Intel Arc (integriert), Bildschirm 165 Hz (Bildabstände sind
Vielfache von 6,1 ms). Dev-Server (mit den Prüfungen nach jeder Bearbeitung, die es nur im
Dev-Modus gibt).

## Vorher (Stand 6e951b7)

| Netz | Straßenzüge | Öffnen (ms) | längste Sperre (ms) | Verschieben/Zoomen Bild p50 / p95 (ms) | lange Tasks | Ziehen Latenz p50 / p95 (ms) | Zeichnen (ms) | Rückgängig (ms) | Speichern (ms) | Heap (MB) |
|---|---|---|---|---|---|---|---|---|---|---|
| s2k | 2.073 | 6.515 | 4.825 | 6,1 / 18,3 | 2 | 35 / 45 | 107 | 117 | 10 | 308 |
| s10k | 10.023 | nach 300 s nicht fertig | | | | | | | | |
| osm10k | 9.984 | 13.009 | 7.914 | 24,3 / 54,5 | 36 | 46 / 63 | 471 | 793 | 60 | 517 |
| s30k | 29.236 | nach 300 s nicht fertig | | | | | | | | |

Simulation (s2k):

| Fahrzeuge | Bild p50 / p95 bei 1× (ms) | Schritte/s höchstens | lange Tasks |
|---|---|---|---|
| 1.000 | 6,1 / 18,2 | 75 | 0 |
| 4.947 | 6,1 / 24,2 | 15 | 1 |
| 9.927 | 6,1 / 24,4 (nur 0,7× erreicht) | 6 | 5 |

Befund:

- Öffnen baut die ganze Darstellung in einem Zug im Hauptthread (s2k: 4,8 s Sperre). Ein
  Straßenzug des Rasters ergibt rund 140 Flächen (Streifen, Markierungen, Bäume, parkende Autos);
  s10k wären 1,4 Mio. Flächen, die die Karte nicht mehr verarbeitet.
- Bearbeiten ist schon schrittweise (nur Geändertes und direkte Nachbarn), aber jeder Aufbau
  vergleicht die ganze Straßenliste, und der Store baut sie nach jeder Bearbeitung neu.
- Die Simulation rechnet im Worker mit festem Schritt; die Karte bleibt flüssig, die Rechenzeit
  begrenzt den Zeitraffer (10.000 Fahrzeuge schaffen 1× nicht ganz).
