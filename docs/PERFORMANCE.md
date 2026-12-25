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

# Runde 2: Simulation mit Zeitraffer, Schrägansicht, 3D-Gebäude

Anlass: „Die Performance ist mega krass schlecht. Manchmal stürzt sogar fast mein PC ab.“ Typisch:
mehrere importierte Stuttgarter Stadtteile, Simulation im Zeitraffer, geneigte Karte mit
3D-Gebäuden und 3D-Fahrzeugen, Luftbild.

## Messen

```sh
PORT=5460 node scripts/perf.mjs --scenario sim3d --nets osm3k,osm10k     # Ansichten × Zeitraffer
PORT=5460 node scripts/perf.mjs --scenario sim3d --nets osm10k --views tilt-b --speeds 10 --soak 600
node scripts/sim-start-bench.mjs s3k,osm10k,s10k                          # Start ohne Browser
```

Szenario `sim3d`: OSM-Ausschnitt Stuttgart-Mitte vervielfacht (`osm3k` ≈ 3.000, `osm10k` ≈ 10.000
Straßenzüge), Luftbild und 3D-Gebäude mit echten Kacheln (beim ersten Lauf geladen, dann aus
`scripts/.build/tilecache`, damit jeder Lauf dieselben Daten zeichnet), 3.000 Fahrzeuge verteilt,
Zufluss 120 Kfz/h je Fahrstreifen (die Zahl steigt im Lauf auf rund 4.000). Je Ansicht — flach
(`flat`), geneigt 60° (`tilt`), geneigt mit Gebäuden (`tilt-b`), Zoom 16,5 — und Zeitraffer 1×, 10×,
60× je 8 s:

| Wert | Wie |
| --- | --- |
| Bild p50 / p95 / max | Abstände von `requestAnimationFrame` |
| lange Tasks | PerformanceObserver `longtask` (> 50 ms) im Hauptthread |
| erreicht | simulierte Sekunden je Sekunde (Uhr der Simulation), daneben die Anzeige in der App |
| Aufrufe/Bild | WebGL-Zeichenaufrufe je gezeichnetem Bild (umwickelte `drawArrays`/`drawElements`, inkl. instanziert) |
| Puffer, Texturen | lebende WebGL-Puffer (Bytes aus `bufferData`) und Texturen |
| Worker | Nachrichten des Simulations-Workers je Sekunde, davon Bilder, übertragene KB/s; Rechenzeit je Schritt |
| Heap | `usedJSHeapSize` des Hauptthreads; nach Speicherbereinigung über CDP |

Dauerlauf (`--soak`): 10× geneigt mit Gebäuden, je ~20 s Bildzeiten, danach Speicherbereinigung und
Heap. Der Heap des Simulations-Workers ist so nicht messbar (`performance.memory` fehlt im Worker).

Rechner wie oben (Intel Arc, Bildwiederholrate 165 Hz: ein Bild = 6,1 ms, zwei = 12 ms); Dev-Server;
parallel liefen andere Prozesse, Einzelwerte schwanken. „Vorher“ = Stand 1cff788 (Code wie 135866f)
aus einer eigenen Kopie gemessen, „nachher“ = Ende dieser Runde, gleiches Messskript.

## Befund (vorher)

- **Keine Spirale des Todes, kein Speicherleck**: Die Simulation rechnet schon im Worker mit
  festem Schritt (0,1 s) und Rechenbudget je Auftrag (28 ms); der Zeitraffer drosselte sich also
  bereits selbst. Heap des Hauptthreads nach Speicherbereinigung im 10-Minuten-Lauf flach
  (osm10k: 351–362 MB), WebGL-Puffer und Texturen konstant.
- **Hauptthread-Blockaden im Takt der Kennzahlen** (alle 0,4 s, osm10k: 47–51 lange Tasks je 20 s,
  bis 190 ms): Jede Kennzahl-Nachricht baute die Verkehrslage als GeoJSON aller Kanten neu
  (`setData` mit ~10.000 Linien → MapLibre zerlegt neu in Kacheln, lädt die Puffer neu hoch) und
  suchte für jede Zufahrt Name und Netzmitte über alle Knoten und Straßen (O(Zufahrten × Knoten)).
  CPU-Profil 10× geneigt mit Gebäuden: `named` 11 %, `setData`/Kachel-Rückgabe 24 % der
  Hauptthread-Zeit. Folge: Bild p95 115–180 ms, und weil die Bilder des Workers erst nach diesen
  Blockaden abgeholt werden, schaffte die Simulation geneigt nicht einmal 1×.
- **Tausende Zeichenaufrufe je Bild in MapLibre**: Die Kachelmasken (Stencil) werden bei jedem
  Wechsel der Quelle zwischen zwei Ebenen für alle Kacheln dieser Quelle gezeichnet — bei den
  16 Paketen wechselt die Quelle mit jeder Ebene, und auch im Durchgang für deckende Flächen, in
  dem unsere Flächen gar nicht zeichnen. osm3k: 2.880 Aufrufe je Bild flach, 6.300 geneigt; davon
  waren nur rund 300 echte Zeichnungen. Allein dafür ~9 ms Hauptthread je Bild auf diesem Rechner.
- **Fahrzeuge**: geneigt alle als 3D-Körper (bis ~300 Dreiecke), auch weit hinten am Horizont
  und außerhalb der Ansicht; jede der drei Ebenen lud je Bild den ganzen Instanzpuffer neu hoch.
- **3D-Gebäude** ab Zoom 14 und in der Schrägansicht aus allen Kacheln bis zum Horizont.
- **Simulationsstart** großer Netze: Kreuzungsdaten und Spurnetz in einem Zug im Hauptthread
  (osm10k ~2,4 s Sperre), im Worker die Konfliktpunkte aller Fahrwegpaare Punkt für Punkt
  (s10k 5,2 s).
- **Rechenleistung der Simulation** (nicht behoben, siehe Grenzen): ein Schritt mit 3.000–4.000
  Fahrzeugen im 10k-Netz kostet 22–27 ms (ein Kern); mehr als etwa 4× ist damit nicht möglich.

## Umgesetzt (Runde 2)

| Technik | Wo | Wirkung |
| --- | --- | --- |
| Kachelmasken bei Bedarf | `src/map.ts` (`lazyClipMasks`) | Masken einer Quelle erst, wenn eine Ebene wirklich in eine Kachel zeichnet; dieselben Masken, gleiches Bild (Bildvergleich pixelgleich, Bedientest). Zeichenaufrufe osm3k 2.880 → 1.130 flach, 6.300 → 1.540 geneigt |
| Verkehrslage als Feature-Zustand | `src/simview.ts` (`updateLevels`) | Linien einmal je Netz; je Kennzahl nur `setFeatureState` für Kanten in der Ansicht (mit Rand), deren gezeigte Stufe sich ändert; Verschieben holt den Rest nach |
| Zufahrtsnamen, Rückstau-Namen | `src/simview.ts` (`named`, `queues`) | Netzmitte und Himmelsrichtung einmal je Netz, Straßenname über `store.road` statt Suche in der Liste |
| Verlauf als Zuwachs | `src/simworker.ts`, `src/simview.ts` | Kennzahlen-Verlauf nur neue Einträge statt bis 1.440 je 0,4 s |
| Aufträge an den Worker | `src/simview.ts` (`kick`) | nur wenn ein ganzer Schritt fällig ist (vorher ~120 „idle“-Antworten/s), der nächste gleich bei Ankunft des Bilds statt im nächsten Bild |
| Sichtbarkeits-Culling, Detailstufen | `src/simgl.ts` (`sortLod`) | je Ebene: außerhalb der Ansicht (mit Rand für den Weg bis zum nächsten Bild) weg; nach Länge auf dem Schirm (Maßstab aus der Tiefe) Körper ab 14 px, Symbol ab 5 px, sonst Kasten — alle Kästen in einem instanzierten Aufruf. Höchstens 15 Aufrufe je Stufe und Ebene |
| Instanzpuffer | `src/simgl.ts` | einmal angelegt (wächst bei Bedarf), dann `bufferSubData`; neu sortiert nur bei neuem Bild oder anderer Kamera; Farbtafel direkt indiziert statt Schleife im Shader |
| 3D-Gebäude | `src/buildings.ts`, `src/viewopts.ts` | erst ab Zoom 15 (Höhe wächst bis 16), Filter auf Kachelstufe ≥ 15 (in der Schrägansicht nicht bis zum Horizont); Modus „Immer“ / „Automatisch“ (Standard) unter dem Schalter |
| Adaptive Qualität | `src/quality.ts` | während der Simulation: Bild p95 > 33 ms zwei Sekunden in Folge → eine Stufe ab: Dekor (Bäume, parkende Autos, Ausstattung), Schatten (auch der Fahrzeuge), Kantenglättung samt Pixeldichte 1 auf hochauflösenden Schirmen, 3D-Gebäude (nur „Automatisch“), Fahrzeugkörper; p95 < 20 ms zehn Sekunden → eine Stufe zurück. Hinweis in „Darstellung“ |
| Hintergrund-Tab | `src/simview.ts` | `visibilitychange`: Simulation pausiert und läuft beim Zurückkehren weiter |
| Start großer Netze | `src/simview.ts` (`ensureLaunched`) | ab 1.500 Straßenzügen Kreuzungsdaten Knoten für Knoten in Häppchen (~8 ms je Bild), danach das Spurnetz; Nachrichten bis dahin gepuffert |
| Konfliktpunkte | `src/sim.ts` (`findConflicts`) | statt aller Punktpaare zweier Fahrwege nur Nachbarzellen eines 4-m-Rasters plus Hüllkörper-Vorprüfung; Ergebnis identisch (verglichen an s3k, osm3k, s10k, osm10k). s10k 5,2 → 3,4 s, osm10k 2,2 → 0,9 s |

Simulationsergebnis unverändert: `sim-test`, `capacity-test`, `demand-test` und
`invariants 20` liefern dieselbe Ausgabe wie 135866f (bis auf Laufzeiten; dieselben bekannten
Abweichungen: capacity 1, invariants 18/20).

## Vorher / nachher (Runde 2)

Gleiches Skript, feste Qualitätsstufe (adaptive Qualität in der Messung aus), Werte je 8 s.
Bildzeiten in ms (6,1 = ein Bild bei 165 Hz). Fahrzeuge: am Ende der Messung im Netz (vorher /
nachher; die Zahl wächst im Lauf, nachher wegen höherer Rate stärker).

| Netz | Ansicht | Zeitraffer | Bild p50 / p95 | lange Tasks (max ms) | erreicht | Aufrufe/Bild | Fahrzeuge |
|---|---|---|---|---|---|---|---|
| osm3k | flach | 1× | 6,1 / 12 → **6,1 / 12** | 0 → **0** | 1× → **1×** | 2.879 → **1.128** | 2.591 / 2.593 |
| osm3k | flach | 10× | 6,1 / 12 → **6,1 / 12** | 0 → **0** | 8,1× → **9,5×** | 2.881 → **1.129** | 1.722 / 1.721 |
| osm3k | flach | 60× | 6,1 / 12 → **6,1 / 12** | 0 → **0** | 8,9× → **12×** | – → **1.129** | 1.658 / 1.576 |
| osm3k | geneigt | 1× | 12 / 24 → **12 / 30** | 0 → **0** | 1× → **1×** | 6.288 → **3.071** | 1.686 / 1.674 |
| osm3k | geneigt | 10× | 18 / 36 → **12 / 18** | 0 → **0** | 6,6× → **10×** | – → **3.072** | 1.678 / 1.710 |
| osm3k | geneigt + Gebäude | 10× | 18 / 36 → **12 / 24** | 0 → **0** | 7,7× → **8,6×** | – → **3.088** | 1.618 / 1.704 |
| osm3k | geneigt + Gebäude | 60× | 18 / 36 → **12 / 24** | 0 → **0** | 8,1× → **9,5×** | 6.306 → **3.088** | 1.632 / 1.709 |
| osm10k | flach | 1× | 6,1 / 18 → **6,1 / 6,2** | 21 (134) → **0** | 1× → **1×** | 1.981 → **806** | 2.766 / 2.798 |
| osm10k | flach | 10× | 6,1 / 12 → **6,1 / 6,2** | 19 (130) → **0** | 2,7× → **3,9×** | 1.982 → **809** | 2.721 / 2.898 |
| osm10k | geneigt | 1× | 42 / 182 → **12 / 30** | 21 (161) → **0** | 0,8× → **1×** | 6.062 → **2.985** | 3.382 / 3.848 |
| osm10k | geneigt | 10× | 18 / 121 → **12 / 24** | 19 (129) → **0** | 1,7× → **2,6×** | 6.064 → **2.987** | 3.550 / 4.116 |
| osm10k | geneigt + Gebäude | 1× | 18 / 115 → **12 / 24** | 20 (134) → **0** | 1× → **1×** | 6.058 → **3.000** | 3.882 / 4.383 |
| osm10k | geneigt + Gebäude | 10× | 18 / 127 → **12 / 24** | 21 (163) → **0** | 1,2× → **2,5×** | 6.059 → **3.009** | 3.978 / 4.492 |
| osm10k | geneigt + Gebäude | 60× | 18 / 121 → **12 / 24** | 19 (140) → **0** | 1,3× → **2,4×** | 6.059 → **3.003** | 4.164 / 4.620 |

(„–“: Zähler in der Vorher-Messung durch einen Fehler im Messskript verloren, inzwischen behoben.)
Weitere Werte nachher (osm10k geneigt mit Gebäuden, 10×): Worker 12 Bilder/s, ~4,3 MB/s als
übertragene Float32Array (keine Objekte je Fahrzeug), 78 % ausgelastet, 32 ms je Schritt bei
4.500 Fahrzeugen; 20 statt bis zu 127 Nachrichten/s; gezeichnet 336 der 4.492 Fahrzeuge
(Rest außerhalb der Ansicht); WebGL-Puffer 3.950 → 2.840, Texturen 2.040 → 1.530.

Dauerlauf 10 Minuten, osm10k geneigt mit Gebäuden, 10× (Fahrzeuge steigen auf ~5.000–5.300):

| | Heap nach GC (MB) | Bild p95 (ms) | lange Tasks in 10 min | längster Task | Puffer / Texturen |
|---|---|---|---|---|---|
| vorher | 360 → 353 (351–362) | Median 66, bis 133 | 1.435 | 193 ms | 3.977 / 2.064, konstant |
| nachher | 351 → 353 (351–354) | Median 24, bis 30 | 30 | 80 ms | 3.982 / 2.064, konstant |

Simulationsstart (Klick bis erstes Bild):

| Netz | vorher | nachher |
|---|---|---|
| osm3k | 1,2 s, Hauptthread ~0,6 s am Stück | 1,2 s, längster Task 0,2 s |
| osm10k | 4,8 s, Hauptthread 2,4 s am Stück | 3,8 s, längster Task 0,7 s |
| s10k (Raster, 20.000 Kanten) | 11,9 s, Hauptthread 6,0 s am Stück | 9,7 s, längster Task 2,8 s (Spurnetz) |

## Ziele (Runde 2)

| Ziel | Ergebnis |
| --- | --- |
| 10k + 3.000 Fahrzeuge, 10×, geneigt mit Gebäuden: Bild p95 ≤ 33 ms | erreicht: 24 ms (osm10k, 4.500 Fahrzeuge; vorher 127 ms); im 10-Minuten-Lauf höchstens 30 ms |
| kein Heap-Wachstum über 10 min (± 10 %) | erreicht: 351 → 353 MB (war auch vorher flach) |
| keine Tasks > 200 ms während der Simulation | erreicht: längster 80 ms (vorher 190 ms, 1.435 lange Tasks) |
| Simulationsstart 10k < 10 s | osm10k 3,8 s, s10k 9,7 s — knapp; beim s10k blockiert das Spurnetz den Hauptthread noch 2,8 s am Stück |
| 10× Zeitraffer | **nicht erreicht** im 10k-Netz: 2,5× (vorher 1,2×). osm3k schafft 10× (8,6–10×) |

## Grenzen und offene Punkte (Runde 2)

- **Rechenleistung der Simulation**: Ein Schritt mit 4.000–4.500 Fahrzeugen im 10k-Netz kostet
  ~30 ms auf einem Kern; der Worker ist zu ~80 % ausgelastet, mehr als ~3× geht so nicht. Der
  Zeitraffer drosselt sich und zeigt die erreichte Rate („erreicht 2×“). Schneller nur mit
  Arbeit am Simulationskern (Profil verteilt, kein einzelner Engpass: `accel` 19 %, Sortieren und
  Schleifen in `step` 10 %, `pose` 7 %, `record` 6 %) oder Aufteilung auf mehrere Worker.
- **MapLibre-Grundlast**: Auch ohne Masken bleiben geneigt ~3.000 Zeichenaufrufe je Bild — 17
  Quellen (16 Pakete + aktiv) × 6 Ebenen × Kacheln. Weniger Pakete würden die Reihenfolge
  überlappender Flächen ändern (siehe oben) und sind nicht angefasst.
- **Spurnetz großer Netze** (`buildNetwork`) läuft weiter am Stück im Hauptthread (s10k 2,8 s,
  osm10k 0,7 s), ebenso der Neuaufbau nach einer Bearbeitung bei laufender Simulation.
- **Adaptive Qualität** greift nur während der Simulation und nicht beim Bewegen der Karte oder
  solange Kacheln laden; Dekor wird als Ganzes ausgeblendet (Bäume und parkende Autos tragen keine
  eigene Kennung in den Flächen). In den Messungen oben war sie aus. Eine frühere Fassung stufte beim
  Umschalten der Ansicht (Kacheln laden) bis auf Stufe 5 ab; seitdem zählen Bilder beim Bewegen und
  Laden nicht mehr und es braucht drei langsame Sekunden in Folge.
- Heap des Simulations-Workers nicht gemessen (`performance.memory` fehlt im Worker).
