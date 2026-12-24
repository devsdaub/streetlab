# Verkehrssimulation

Mikroskopische Simulation auf dem Spurnetz (`src/network.ts`): jedes Fahrzeug folgt Spuren und
Spurverbindungen durch die Knoten. Läuft im Web Worker, die Karte bleibt auch bei Tausenden
Fahrzeugen bedienbar.

## Aufbau

| Datei | Aufgabe |
| --- | --- |
| `src/sim.ts` | Kern: Fahrverhalten (IDM), Spurwechsel (MOBIL), Wege, Nachfrage, Knotenregeln, Messung |
| `src/simroute.ts` | Kürzeste Wege nach Reisezeit (Dijkstra) auf dem Kantengraph |
| `src/simdemand.ts` | Ganglinien, Straßenart und Schätzwerte, Rand/Sackgasse, DTV, Zufahrts-IDs, Zählwert-Import |
| `src/svz.ts` | Verkehrszählung BW (SVZ 2024) lesen und den Straßenzügen zuordnen |
| `src/simsignal.ts` | Signalprogramme, Phasen, Grüne Welle |
| `src/simframe.ts` | Bild als `Float32Array` (eine Instanz je Fahrzeug bzw. Bahnwagen und Ampel) |
| `src/simworker.ts` | Worker: rechnet, schickt Bilder (übertragen), Kennzahlen, Verkehrslage |
| `src/simgl.ts` | WebGL-Ebene in MapLibre: je Fahrzeugart ein Dreiecksnetz, instanziert gezeichnet |
| `src/simview.ts` | Hauptthread: Worker steuern, Ebenen (Verkehrslage, Rückstau, Zufahrten, Gebiete) |
| `src/simpanel.ts` | Seitenleiste, Zufahrts-Editor, Signalprogramm im Kreuzungseditor |

## Ablauf

- Schritt 0,1 s (bei Zeitraffer mehrere je Bild). Der Hauptthread fordert je Bild `dt` an; schafft
  der Worker es nicht in 28 ms, wird gedrosselt („erreicht 4×“ an der Uhr).
- Vorspulen (+15 min, +1 h) rechnet ohne Bilder.
- Ändert sich das Netz (Geometrie, Verbindungen), beginnt die Simulation mit dem neuen Netz und
  behält die Uhr. Reine Einstellungen (Mengen, Signalprogramme, Gebiete) wirken sofort, die
  Fahrzeuge bleiben.

## Wege und Spurwahl

- Jede Fahrt hat Quelle und Ziel: offene Straßenenden (Zufahrten, Sackgassen) oder Gebiete.
- Ziel nach Gewicht in Kfz/h: Schätzwert der Straßenart × Fahrstreifen hinaus (bzw. DTV, Sackgasse
  klein) × Zielgewicht je Zufahrt; Gebiete nach ihren Fahrten. Hauptstraßen-Ausfahrten ziehen so
  mehr Ziele an als Wohnstraßen.
- Weg = schnellster Weg auf dem Kantengraph. Kosten je Kante: gemessene Durchfahrzeiten
  (inkl. Wartezeit am Knoten) und aktueller Stau, gleitend; Abbiegen kostet 3 s (rechts) bzw. 6 s (links).
- Vor dem Knoten: Spur, deren Verbindung zur nächsten Kante der Route führt (bei mehreren: die,
  von der es auch danach weitergeht). Liegt das Fahrzeug falsch, wechselt es die Spur
  (Pflichtwechsel, kurz vor der Haltlinie mit kleineren Lücken). Freiwillige Wechsel nach MOBIL
  (Vorteil, Rücksicht 0,3, Rechtsfahrgebot), nur auf Spuren, die ebenfalls auf der Route liegen.
- Schafft es den Wechsel nicht, fährt es die mögliche Ausfahrt und plant ab dort neu.
- Neuplanung im Stau: wer steht, prüft alle 30–60 s einen neuen Weg und nimmt ihn, wenn er
  deutlich (15 %) schneller ist.

## Knoten

- Ampel: Signalprogramm (siehe unten). Linksabbieger warten bei bedingt verträglichem Grün auf
  den Gegenverkehr, in geschützten Phasen nicht.
- Vorfahrt, Stopp, rechts vor links: Konfliktpunkte zwischen den Fahrwegen; eingefahren wird nur,
  wenn kein kreuzendes Fahrzeug den Punkt noch vor sich hat.
- Kreuzung nicht blockieren: Einfahrt nur, wenn hinter dem Knoten Platz ist (auch für Fahrzeuge,
  die schon dorthin unterwegs sind). Wer lange auf Platz wartet, bekommt ihn zuerst (Reißverschluss).
- Im Knoten wird eine Konfliktfläche nicht befahren, solange dort ein anderes Fahrzeug quert.
- Gegenseitige Blockade: steht der Knoten still und das kreuzende Fahrzeug wartet weit vor dem
  Konfliktpunkt, darf gefahren werden, wenn der eigene Weg frei ist (ersetzt das frühere pauschale
  Auflösen nach 10 s).
- Kreisverkehr: Einfahrt bei ausreichender Lücke auf der Kreisfahrbahn.

## Signalprogramme

Je Ampelknoten (Kreuzungseditor → „Signalprogramm“):

- **Zwei Phasen**: je Achse eine Phase, Linksabbieger bedingt verträglich. Vorgabe 25 s Grün.
- **Links geschützt**: je Achse geradeaus/rechts, danach eigene Linksabbiegerphase (20 s / 8 s).
- **Je Zufahrt**: jede Zufahrt einzeln (15 s).
- Nach jeder Phase 3 s Gelb und 2 s Räumzeit. Umlauf = Summe.
- **Versatz**: Lage des Umlaufs zur Simulationsuhr. Ohne Angabe zufällig je Knoten.
- **Grüne Welle**: für eine Zufahrt („Hauptstraße · nach Ost“) werden alle Ampeln geradeaus auf
  diesem Straßenzug (stromauf und stromab) auf einen gemeinsamen Umlauf gebracht (Mehrzeit an die
  Phase der Welle) und so versetzt, dass eine Kolonne mit 50 km/h bei Grünbeginn ankommt.

Gespeichert in `project.sim.signals` je Knoten-ID des Straßennetzes:
`{ mode?: 'zwei'|'geschuetzt'|'arme', greens?: number[], offset?: number }`.

## Nachfrage

- **Uhr**: Beginn einstellbar (Vorgabe 06:00).
- **Tagesgang**: Werktag nach der Dauerzählstelle B 10 Zuffenhausen (Sept. 2026; Frühspitze
  7 Uhr, Abendspitze 16–17 Uhr leicht höher), Wochenende (Tagesmenge 75 % des Werktags: Sa ~85 %,
  So ~65 %), gleichmäßig. Werte = Anteil an der Spitzenstunde, zwischen den Stundenmitten linear.
- **Menge je Zufahrt**: nach Straßenart (Vorgabe, siehe unten) oder pauschal je Fahrstreifen
  (Regler „Je Fahrstreifen“, `project.sim.flow`; für Versuche und ältere Projekte).
- **Gesamtmenge**: Faktor für alles (auch Zählwerte und DTV).
- **Je Zufahrt** (Punkt am Straßenende anklicken): Quelle der Menge, Straßenart, Zufahrt oder
  Sackgasse umschalten, eigene Menge zur Spitzenstunde, Zielgewicht.
- Hinweis in der Seitenleiste: Die Mengen sind Schätzungen nach Straßenart; echte Werte über
  „Zählwerte laden“, je Zufahrt oder „Verkehrszählung übernehmen“.

### Reihenfolge der Quellen

Je Zufahrt gilt die erste vorhandene:

1. **Zählung** (Zählwerte laden, `entries[id].counts`)
2. **eigene Menge** (`entries[id].flow`)
3. **gemessen: DTV** am Straßenzug (`dtv`, z. B. aus der Verkehrszählung BW) → Spitzenstunde je
   Richtung = DTV × Spitzenanteil × 0,55 (Lastrichtung); Spitzenanteil 8 % ab 10.000 Kfz/24 h,
   10 % bis 2.000, dazwischen linear (Dauerzählstellen BW: 7–10 %, Median 8 %). Einbahnstraßen und
   Richtungsfahrbahnen tragen ihren eigenen DTV, ohne Richtungsaufteilung.
4. **Sackgasse**: kleine Anliegermenge nach Straßenart (Tabelle), keine Netz-Zufahrt
5. **pauschal je Fahrstreifen** (falls gewählt)
6. **geschätzt nach Straßenart** × Kfz-Fahrstreifen hinein

### Werte je Straßenart

Kfz/h je Fahrstreifen und Richtung zur Spitzenstunde (`CLASS_FLOW`), Sackgasse je Ende und
Richtung (`DEAD_END_FLOW`). Kalibriert an der SVZ 2024 Region Stuttgart (DTV-Median × 8 % × 0,55 ÷
Streifen je Richtung; in Klammern Median und P25–P75):

| Straßenart (OSM) | Anzeige | Zufahrt je Streifen | Sackgasse | Grundlage |
| --- | --- | --- | --- | --- |
| motorway | Autobahn | 1.400 | 40 | 97.000 Kfz/24 h, 3 Streifen je Richtung |
| trunk | Schnellstraße | 800 | 40 | Bundesstraße vierstreifig (P75 35.000) |
| primary | Hauptverkehrsstraße | 700 | 40 | Bundesstraße 20.400 (12.800–35.000), ~1.600 Kfz/h Querschnitt |
| secondary | Hauptstraße | 370 | 40 | Landesstraße 8.300 (5.400–11.800), ~670 Kfz/h |
| tertiary | Sammelstraße | 180 | 30 | Kreisstraße 4.000 (2.100–6.500), ~320 Kfz/h |
| unclassified | Erschließungsstraße | 100 | 20 | unter Kreisstraße |
| residential | Wohnstraße | 50 | 15 | RASt 06: unter 400 Kfz/h Querschnitt, keine Zählungen |
| living_street | Verkehrsberuhigt | 15 | 5 | Wohnweg unter 150 Kfz/h |
| service | Zufahrtsweg | 8 | 3 | Grundstücke, Parkplätze |

`*_link` gilt wie seine Klasse, `pedestrian` als Zufahrtsweg. Gemeindestraßen haben keine offene
Zählquelle — dort bleibt die Schätzung; echte Werte über „Zählwerte laden“.

### Straßenart

- Beim OSM-Import aus `highway=*` (`cls` am Straßenzug), dazu `ref` (Straßennummer).
- Selbst gezeichnete und ältere Straßen ohne Art: Schätzung aus dem Querschnitt — erkannte
  Vorlage → ihre Kategorie (Wohnen → Wohnstraße, Hauptverkehr → Hauptstraße bzw. bei zwei
  Streifen je Richtung Hauptverkehrsstraße, ÖPNV → Hauptstraße, Außerorts → Hauptstraße bzw.
  Schnellstraße); sonst zwei Streifen je Richtung → Hauptverkehrsstraße (breit mit Mittelstreifen:
  Schnellstraße), Bus/Bahn, Tempo ≥ 70, Streifen ≥ 3,5 m, Mittelinsel oder Radstreifen → Hauptstraße,
  Einbahn mit einem Streifen → Wohnstraße, Streifen ≥ 3,25 m (über Tempo 30) → Sammelstraße, Parken,
  Tempo 30 oder schmal → Wohnstraße, Schrittgeschwindigkeit → Verkehrsberuhigt. Bei Abschnitten gilt
  die wichtigste.
- Straßen-Seitenleiste → „Verkehr“ → Straßenart (rückgängig machbar). Teilen behält sie,
  Zusammenfügen nur bei gleicher Art und gleicher Straßennummer.

### Rand oder Sackgasse

Nur offene Enden am Rand des Ausschnitts und selbst gezeichnete offene Enden sind volle Zufahrten.
Rolle je Ende (erste zutreffende Regel):

1. von Hand (Straßen-Seitenleiste „Verkehr“ bzw. Zufahrts-Editor: Zufahrt / Sackgasse; Knoten
   `role`, rückgängig machbar; „Automatisch“ hebt es auf)
2. beim Import markiert (Knoten `cut`): `true` = am Lasso- bzw. Kachelrand abgeschnitten (auch das
   innere Ende entfallener Randstummel) → Zufahrt; `false` = Weg endet auch in OSM → Sackgasse
3. Straßenzug ohne OSM-Wege → selbst gezeichnet → Zufahrt
4. ältere Importe ohne Markierung (Heuristik): Ende ohne OSM-Knoten (Schnittpunkt am Rand), Straßenart
   ab Sammelstraße oder höchstens 30 m vom Rand des Netzes → Zufahrt, sonst Sackgasse

## Verkehrszählung BW (SVZ 2024)

Simulation → „Verkehrszählung übernehmen“ ordnet die Zählstellen der Straßenverkehrszählung
Baden-Württemberg den Straßenzügen zu (ein Rückgängig-Schritt):

- Datei `public/data/svz-bw-2024.csv` (5.638 Zählstellen an Autobahnen, Bundes-, Landes- und
  Kreisstraßen, davon 10 ohne DTV; siehe `public/data/README.md`; Quelle: MobiData BW, „Karte der Straßenverkehrszählung“, Lizenz dl-de/by-2-0 —
  Namensnennung steht in der Seitenleiste). Kein Abruf aus dem Internet.
- Zählstelle → Straßenzüge im Umkreis von 50 m, deren OSM-`ref` zu Klasse + Nummer passt
  (Leerzeichen egal, Listen wie „B 14;B 27“) → der nächste. Richtungsfahrbahnen: der nächste und die
  gegenläufige daneben je mit dem halben DTV.
- Weitergabe entlang derselben Straßennummer bis zur nächsten Zählstelle (Breitensuche, nächste
  zuerst), bis zu einem großen Knoten (andere Straße ab Hauptstraße kreuzt) oder einem Wechsel der
  Straßenart; Übergang Richtungsfahrbahn ↔ beide Richtungen halbiert bzw. verdoppelt.
- Herkunft im Zufahrts-Editor: „gemessen: SVZ 2024, Zählstelle <svznr>“. Erneutes Übernehmen
  ersetzt frühere SVZ-Werte; eigene DTV-Werte bleiben.
- Gemeindestraßen fehlen; in der Stuttgarter Innenstadt (Fixtures Stuttgart-Mitte, Wilhelma) liegen
  keine Zählstellen.
- Beim OSM-Import wird `ref` gespeichert; die Zuordnung läuft auf Knopfdruck (auch für vorhandene
  Netze), nicht automatisch beim Import.
- **Gebiete**: Kreis mit Fahrten/h zur Spitzenstunde; so viele Fahrten beginnen und enden auf den
  Straßen darin. Anlegen in Kartenmitte, Radius und Fahrten in der Seitenleiste.
- Fahrzeugmix: 80 % Pkw, 10 % Transporter, 6 % Lkw, 4 % Bus; Busspuren 12 Busse/h, Radwege 30 %
  der Kfz-Menge je Spur, Gleise 12 Bahnen/h.
- **Mit Verkehr beginnen**: Fahrzeuge nach der aktuellen Nachfrage gleich auf ihre Wege verteilen.

### Zufahrts-ID

Offenes Ende einer Straße: `<Straßen-ID>:a` (Anfang) bzw. `<Straßen-ID>:b` (Ende). Steht im
Zufahrts-Editor („ID …“).

## Zählwerte importieren

Seitenleiste → Simulation → „Zählwerte laden“. CSV oder JSON, je Zeile eine Stunde einer Zufahrt.
Zählwerte haben Vorrang vor der Menge der Zufahrt; fehlende Stunden werden nach der Ganglinie
ergänzt und auf die Zählung skaliert. Gesamtmenge wirkt weiterhin.

**CSV** (Trenner `;`, `,` oder Tab; Kopfzeile nötig, Groß-/Kleinschreibung egal; `#` = Kommentar):

```
zufahrt;stunde;kfz_h
Hauptstraße;7;820
h2:a;08:00;1.150
Weinsteige;16-17;640,5
```

oder mit Koordinate statt Zufahrt:

```
lon,lat,stunde,kfz_h
9.1706,48.7795,7,500
```

| Spalte | auch erkannt als | Inhalt |
| --- | --- | --- |
| `zufahrt` | `ort`, `name`, `id`, `strasse`, `zaehlstelle` | Zufahrts-ID oder Straßenname |
| `lon`, `lat` | `lng`/`laenge`, `breite` | WGS84, statt `zufahrt` |
| `stunde` | `hour`, `zeit`, `uhrzeit`, `von` | 0–23, `07:00`, `7-8`, `07:00–08:00` (Beginn zählt) |
| `kfz_h` | `kfz`, `kfz/h`, `menge`, `anzahl`, `count`, `q` | Kfz/h; Dezimalkomma und Tausenderpunkt erlaubt |

**JSON**: Liste mit denselben Feldern

```json
[{ "zufahrt": "Hauptstraße", "stunde": 7, "kfz_h": 820 }, { "lon": 9.17, "lat": 48.78, "stunde": 8, "kfz_h": 500 }]
```

oder je Zufahrt die Stundenwerte

```json
{ "Hauptstraße": { "7": 820, "8": 900 }, "h2:a": { "16": 640 } }
```

Zuordnung: erst Zufahrts-ID, dann Straßenname (alle offenen Enden dieser Straße — als „mehrdeutig“
gemeldet; eindeutig wird es mit ID oder Koordinate), dann Koordinate (nächstes offenes Ende im
Umkreis von 150 m). Mehrere Zeilen für dieselbe Zufahrt und Stunde werden addiert. Zählstellen
mitten im Netz werden nicht kalibriert, sondern als „nicht gefunden“ gemeldet.

## Auswertung

- **Verkehrslage** je Straßenabschnitt und Richtung: grün (frei) über gelb, orange bis rot
  (langsam und dicht). Leere Abschnitte blass.
- **Rückstau**: rote Fläche vor der Haltlinie; „Längste Rückstaus“ in der Seitenleiste.
- **Kennzahlen**: Fahrzeuge, ⌀ Geschwindigkeit, Durchsatz (Ankünfte der letzten 15 min, je Stunde),
  Nachfrage, ⌀ Reisezeit, ⌀ Verlustzeit (Reisezeit minus freie Fahrzeit der Route), Warten an
  Zufahrten, längster Rückstau.
- **Verlauf**: je simulierte Minute, als kleine Diagramme (Fahrzeuge, km/h, Durchsatz, Verlustzeit).
- Zufahrtspunkte: violett = Zählung, blau = eigene Menge, roter Rand = Fahrzeuge warten auf Einlass.

## Was die Simulation vom Netz braucht

`buildNetwork(project, built.junctions)` → `Network` (Knoten mit `kind`, `control`, `junctionKind`,
`ring`, `key`; Kanten je Richtung mit Spuren (`cls`, `type`, `index` von rechts, `shape`, `length`,
`width`), `speed`, `roadId`, `segId`; Verbindungen mit `pts`, `explicit`, `stop`; `toLocal`/`toLngLat`).
Offene Enden müssen Knotenschlüssel `end:<Straße>#<Stück>:a|b` haben (Zufahrts-ID). Für
Signalprogramme: `store.nodeAt(key)` und `project.net.nodes[id].pos`. Einstellungen liegen in
`project.sim` (wird mit dem Projekt gespeichert). Für die Nachfrage: Kanten tragen `cls`/`clsEst`
(Straßenart, geschätzt), `dtv`, `svz`; offene Enden `end: { role: 'entry'|'dead', why }`.

## Tests

```
node scripts/sim-test.mjs                    # Szenen 15 min: Ankünfte, keine Überlappung
node scripts/sim-diag.mjs                    # Wartegründe, längstes Warten, auch als Kreisverkehr
node scripts/sim-routing.mjs                 # Ziele erreicht, schnellster Weg, Spurwahl, Neuplanung, kein Stillstand
node scripts/sim-demand.mjs                  # Ganglinie, Mengen, Zielgewicht, Gebiete, Zählwert-Import
node scripts/demand-test.mjs                 # Straßenart, Quellen, DTV, Sackgasse, Import-Marken, SVZ, Stau vorher/nachher
node scripts/sim-signals.mjs                 # Phasen, kein Rot, geschützt links, Grüne Welle
node scripts/sim-perf.mjs                    # Raster 16×16 mit 5.000 Fahrzeugen: Zeit je Schritt
PORT=… node scripts/sim.mjs <ordner>         # Browser: Start, Zeitraffer, Umbau während der Fahrt
PORT=… node scripts/sim-ui.mjs <ordner>      # Browser: alle Bedienelemente der Simulation
PORT=… node scripts/sim-load.mjs <ordner>    # Browser: 5.000 Fahrzeuge, Bildrate, Zeitraffer
```

## Grenzen

- Busse fahren Wege wie Pkw (keine Linien, keine Haltestellen); Bahnen wählen ihr Ziel unter den
  Gleisenden.
- Fußgänger und Radfahrer an Querungen werden nicht simuliert (Radfahrer fahren auf Radspuren).
- Zählstellen mitten im Netz werden nicht kalibriert (Zählwerte-CSV); DTV am Straßenzug wirkt nur
  an offenen Enden als Zufahrtsmenge, nicht als Kalibrierung der Wege.
- Mengen ohne Zählung sind Schätzungen nach Straßenart, keine Messwerte.
- PNG-Export enthält die Fahrzeuge nicht (eigene WebGL-Ebene).
- Einstellungen der Simulation haben keine eigenen Rückgängig-Schritte; sie stehen aber im
  Projekt-Schnappschuss und werden beim Rückgängigmachen einer Straßenänderung auf deren Stand
  zurückgesetzt.
