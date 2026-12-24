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

Rechner der Messung: Windows 11, Intel Arc (integriert). Die Bildabstände sind an die
Bildwiederholrate gebunden (je nach Lauf 6,1 bzw. 7,7 ms je Bild) — Vergleiche daher nur innerhalb
einer Tabelle. Dev-Server (mit den Prüfungen nach jeder Bearbeitung, die es nur im Dev-Modus gibt);
parallel liefen teils andere Prozesse auf dem Rechner, Einzelwerte schwanken um etwa ±20 %.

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
- Die Seitenleiste listet jede Straße als Element und baut sich bei jeder Auswahl neu (10.000
  Straßen: rund 300 ms je Neuaufbau); Speichern nach jedem Verschieben der Karte serialisiert das
  ganze Netz.

## Umgesetzt

| Technik | Wo | Wirkung |
| --- | --- | --- |
| Sichtbarkeits-Culling, Streaming | `src/render.ts` (`setView`, `flush`, `makeQueue`), `src/main.ts` | Ab 1.500 Straßenzügen nur Flächen für die Ansicht plus 30 % Rand; Topologie (Segmente, Züge, Kreuzungsbereiche) bleibt für das ganze Netz, damit Rückschnitte an den Rändern stimmen |
| Zeitbudget je Bild | `RoadRenderer.build(…, budget)` | Offenes nach Abstand zur Mitte, 10 ms je Bild (4 ms während die Karte sich bewegt); Folgen einer Bearbeitung sofort und ohne Budget |
| Abhängigkeiten statt Gesamtaufbau | `process`, `needJunctions` | Ein Zug baut zuerst die Kreuzungen an seinen Enden (Rückschnitt); Kreuzungsdaten (`built.junctions`) bei Bedarf, Aufzählen rechnet alle (Simulation, SUMO) |
| Verdrängen (LRU nach Abstand) | `evict` | Über 6.000 Einträgen fallen weit entfernte außerhalb des Haltebereichs weg und werden beim Zurückkehren neu gebaut |
| Detailstufen (LOD) | `src/map.ts` (`setDetailZoom`, Ebenen `overview-*`) | Großes Netz unter Zoom 16: je Straße eine Linie in Gesamt- und Fahrbahnbreite, Einzelheiten werden nicht gebaut |
| Inkrementelle Topologie | `topology(…, hint)` | Statt der ganzen Straßenliste nur die seit dem letzten Bild geänderten Straßen und Knoten (30k: 26 → 1 ms je Bearbeitung) |
| Glättung bei Bedarf | `chainGeometry` | Lange Züge werden erst geglättet, wenn sie gebaut werden; Längenvergleiche zuerst über die Rohlage (nie länger als die geglättete) |
| Straßenliste an Ort und Stelle | `src/store.ts` `collectRoads` | 30k: 13 → 0,7 ms je Bearbeitung |
| Speichern mit Zwischentext | `Store.json()` | Text je Knoten/Straßenzug bis zur nächsten Änderung (30k: 120 → 23 ms, gleicher Inhalt) |
| Kreuzungen zählen | `junctionCount` | Nur geänderte Bereiche neu zählen |
| Seitenleiste, Straßennamen | `src/panel.ts`, `src/labels.ts` | Liste zeigt 200 Straßen (weitere per Knopf); Namen nur für geänderte Straßen neu verketten, Übergabe per Differenz |

Kleine Netze (unter 1.500 Straßenzügen): Ergebnis der Darstellung gleich wie bisher (geprüft:
alter gegen neuen Aufbau an Raster, Fixtures und OSM, voll, schrittweise mit Budget und nach
Bearbeitungen, Rückgängig; kein Unterschied). Nur sehr große Bearbeitungen (über 400 betroffene
Einträge, z. B. Projekt laden) verteilen sich auf mehrere Bilder.

Nicht umgesetzt, weil die Messung es nicht trug oder der Aufwand das Risiko überstieg: Darstellung
im Web Worker (Bauen kostet nach dem Culling 10–20 ms je Bearbeitung, Hauptlast beim Ziehen ist
das Zeichnen der Karte), Änderungen an der Simulation (läuft schon im Worker mit festem Schritt
und Interpolation).

## Nachher

Gleiches Messgerüst. „Vorher“ zum Vergleich im selben Messlauf-Aufbau neu gemessen
(Stand 6e951b7; s10k und s30k aus der ersten Messung):

| Netz | Straßenzüge | | Öffnen (ms) | längste Sperre (ms) | Verschieben/Zoomen Bild p50 / p95 (ms) | lange Tasks | Ziehen Latenz p50 / p95 (ms) | Zeichnen (ms) | Rückgängig (ms) | Speichern (ms) | Heap (MB) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| s2k | 2.073 | vorher | 6.897 | 5.140 | 8,2 / 24,0 | 1 | 42 / 48 | 150 | 214 | 14 | 308 |
| | | nachher | 1.735 | 88 | 7,7 / 16,0 | 2 | 40 / 67 | 124 | 105 | 8 | 30 |
| s10k | 10.023 | vorher | nach 300 s nicht fertig | | | | | | | | |
| | | nachher | 1.923 | 273 | 7,7 / 15,5 | 6 | 42 / 62 | 106 | 112 | 25 | 57 |
| osm10k | 9.984 | vorher | 10.880 | 7.114 | 23,1 / 48,1 | 17 | 35 / 43 | 299 | 469 | 35 | 518 |
| | | nachher | 1.431 | 212 | 7,6 / 14,6 | 3 | 29 / 40 | 58 | 23 | 23 | 58 |
| s30k | 29.236 | vorher | nach 300 s nicht fertig | | | | | | | | |
| | | nachher | 3.138 | 655 | 7,6 / 15,0 | 4 | 30 / 36 | 93 | 85 | 75 | 131 |

Simulation (s2k, Code unverändert; die höhere Schrittzahl gegenüber der ersten Messung ist
Rechnerlast, nicht Optimierung):

| Fahrzeuge | Bild p50 / p95 bei 1× (ms) | Schritte/s höchstens | lange Tasks |
|---|---|---|---|
| 1.006 | 7,7 / 8,3 | 164 | 0 |
| 4.935 | 7,6 / 8,3 | 26 | 0 |
| 9.445 | 7,6 / 8,7 | 12 | 2 |

Ziele:

| Ziel | Ergebnis |
| --- | --- |
| 30k: Verschieben/Zoomen p95 < 25 ms | erreicht (15 ms); einzelne lange Tasks beim Wechsel über Zoom 16 (bis ~100 ms) |
| Ziehen/Zeichnen < 50 ms bis zur Vorschau | 30k und osm10k erreicht (p95 36 bzw. 40 ms); beim schweren Raster (Bäume, parkende Autos je Straße) s2k/s10k Median 40 ms, p95 60–67 ms |
| Öffnen in wenigen Sekunden | 30k: 3,1 s (davon ~0,7 s Sperre beim Einlesen und Ableiten des Netzes) |
| Simulation mit 5.000 Fahrzeugen flüssig | erreicht (Karte p95 8 ms, 1× gehalten, Reserve ~2,6×) |

## Grenzen und offene Punkte

- **Ziehen im dichten Raster**: Je Bild werden die vier Züge am Knoten, fünf Kreuzungen und
  Schilder neu gebaut (10–20 ms), dazu Übergabe an die Karte und Zeichnen. Eine leichtere
  Vorschau beim Ziehen (ohne Bäume, Autos, Markierungen; endgültig beim Loslassen) bräuchte eine
  Option in der Flächenerzeugung (`chainFeatures`) und ist nicht umgesetzt.
- **Simulation sehr großer Netze**: Der Start baut alle Kreuzungsdaten und das ganze Spurnetz;
  bei s30k lief die Simulation nach 14 Minuten noch nicht (s2k: 2,6 s). Für die Simulation
  großer Gebiete fehlen Kreuzungsdaten ohne Flächen und ein schnellerer Netzaufbau
  (`buildNetwork` wächst überlinear). 10.000 Fahrzeuge schaffen auf diesem Rechner etwa 1×.
- **Export als SVG** im großen Netz enthält nur die gebauten Einträge (Umgebung der Ansicht).
- **Weit draußen** (unter Zoom 16) lassen sich Straßen in der Übersicht nicht anklicken.
- **Öffnen**: Einlesen, Umrechnen und Ableiten des Netzes laufen am Stück im Hauptthread
  (30k: ~0,7 s); ließe sich in Häppchen oder einen Worker verlegen.
- **Zahl der Kartenquellen** (16 Pakete × 3 Arten plus Ebenen): MapLibre rechnet je Bild für
  jede Quelle die Kacheln; mit dem Culling wären weniger Pakete möglich, ändert aber die
  Zeichenreihenfolge überlappender Flächen und ist daher nicht angefasst.
