# Verkehrssimulation

Mikroskopische Simulation auf dem Spurnetz (`src/network.ts`): jedes Fahrzeug folgt Spuren und
Spurverbindungen durch die Knoten. Läuft im Web Worker, die Karte bleibt auch bei Tausenden
Fahrzeugen bedienbar.

## Aufbau

| Datei | Aufgabe |
| --- | --- |
| `src/sim.ts` | Kern: Fahrverhalten (IDM), Spurwechsel (MOBIL), Wege, Nachfrage, Knotenregeln, Messung |
| `src/simroute.ts` | Kürzeste Wege nach Reisezeit (Dijkstra) auf dem Kantengraph |
| `src/simdemand.ts` | Ganglinien, Zufahrts-IDs, Zählwert-Import, gespeicherte Einstellungen |
| `src/simsignal.ts` | Signalprogramme, Phasen, Grüne Welle |
| `src/simframe.ts` | Bild als `Float32Array` (eine Instanz je Fahrzeug bzw. Bahnwagen und Ampel) |
| `src/simworker.ts` | Worker: rechnet, schickt Bilder (übertragen), Kennzahlen, Verkehrslage |
| `src/simgl.ts` | WebGL-Ebene in MapLibre: je Fahrzeugart ein Dreiecksnetz, instanziert gezeichnet |
| `src/simview.ts` | Hauptthread: Worker steuern, Ebenen (Verkehrslage, Rückstau, Zufahrten, Gebiete) |
| `src/simpanel.ts` | Seitenleiste, Zufahrts-Editor, Signalprogramm im Kreuzungseditor |
| `src/variants.ts` | Messlauf zusammenfassen, zwei Läufe vergleichen (reine Funktionen) |
| `src/variantview.ts` | Messlauf im eigenen Worker, Differenz-Ebene, Schilder der Sperren |
| `src/variantpanel.ts` | Seitenleiste „Varianten vergleichen“ |

## Ablauf

- Schritt 0,1 s (bei Zeitraffer mehrere je Bild). Der Hauptthread fordert je Bild `dt` an; schafft
  der Worker es nicht in 28 ms, wird gedrosselt („erreicht 4×“ an der Uhr).
- Vorspulen (+15 min, +1 h) rechnet ohne Bilder.
- Ändert sich das Netz (Geometrie, Verbindungen), beginnt die Simulation mit dem neuen Netz und
  behält die Uhr. Reine Einstellungen (Mengen, Signalprogramme, Gebiete) wirken sofort, die
  Fahrzeuge bleiben.

## Wege und Spurwahl

- Jede Fahrt hat Quelle und Ziel: offene Straßenenden (Zufahrten) oder Gebiete.
- Ziel nach Gewicht (Zielgewicht je Zufahrt × Fahrstreifen hinaus, Gebiete nach ihren Fahrten).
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
- **Tagesgang**: Werktag (Frühspitze 7–9 Uhr, Abendspitze 16–18 Uhr), Wochenende, gleichmäßig.
  Werte = Anteil an der Spitzenstunde, zwischen den Stundenmitten linear.
- **Je Fahrstreifen**: Vorgabe Kfz/h je Zufahrtsfahrstreifen zur Spitzenstunde (250).
- **Gesamtmenge**: Faktor für alles.
- **Je Zufahrt** (Punkt am Straßenende anklicken): eigene Menge zur Spitzenstunde, Zielgewicht.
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

## Durchfahrtsperre (Modalfilter)

Straße auswählen → Gruppe „Durchfahrt“: „Für Kfz sperren (Poller)“ bzw. bei mehreren Abschnitten
„Abschnitt N für Kfz sperren“ und „Ganze Straße für Kfz sperren“; auch in der Befehlspalette
(„Durchfahrt für Kfz sperren/freigeben“). Rückgängig machbar, wird mit dem Projekt gespeichert.

- Gespeichert als `filters` am Straßenzug: Lagen 0…1 der Poller (aufsteigend). Ein Poller sperrt
  seinen ganzen Abschnitt (Querschnitt) für Kfz; Rad- und Fußverkehr bleiben frei. Teilen,
  Umdrehen und Zusammenfügen rechnen die Lagen um.
- Karte: rot-weiße Schwelle mit Pollern über den Kfz-Streifen, dazu Zeichen 250 mit „Radverkehr
  frei“ (auch bei kleinem Maßstab).
- Simulation: Kanten des Abschnitts tragen `noCar`; ihre Kfz-Spuren entfallen, Wege führen außen
  herum. Radspuren bleiben befahrbar. Auch Anlieger kommen mit dem Kfz nicht hinein.
- SUMO-Export: Kfz-Spuren gesperrter Kanten nur für `emergency`.
- Tempo je Straße („Höchstgeschwindigkeit“) und „Richtung drehen“ (Einbahnstraße umkehren) gibt es
  im Straßen-Inspektor.

## Varianten vergleichen

Seitenleiste → „Varianten vergleichen“ (Befehlspalette: „Messlauf starten …“, „Varianten
vergleichen …“, „Differenz-Karte ein/aus“).

**Messlauf**: eigene Simulation im Worker, unabhängig von der laufenden. Zeitraum Frühspitze
7–9 Uhr, Abendspitze 16–18 Uhr oder Spitzenstunde 7–8 Uhr, Tagesgang aus den Einstellungen. Beginn
30 min vorher mit Verkehr („Einschwingen“), dann wird gemessen. Fester Startwert (`seed` 7) und feste
Reihenfolge der Straßen: gleiche Eingabe, gleiches Ergebnis.

Gespeichert in `project.runs` (gehört nicht zu Rückgängig), je Lauf:

| Feld | Inhalt |
| --- | --- |
| `from`, `to`, `warm`, `profile`, `seed` | Messzeit, Einschwingzeit, Tagesgang, Startwert |
| `netHash`, `demandHash` | Fingerabdruck von Netz und Nachfrage beim Lauf |
| `totals` | Fahrten (angekommen), Durchsatz, ⌀ Reisezeit, ⌀ Verlustzeit je Fahrt, Verlustzeit gesamt (Fz-h), Fahrleistung (Fz-km), ⌀ km/h, wartend an Zufahrten, längster Rückstau |
| `roads[id]` | je Straßenzug: Kfz/h und Rad/h im Querschnitt, ⌀ km/h, Verlust (Fz-min/h), Rückstau (größter, mittlerer), gesperrt |
| `geom[id]` | vereinfachte Linie (zum Zeichnen, auch wenn der Straßenzug später fehlt) |

Kfz im Querschnitt = Fahrzeug-Meter auf dem Straßenzug (beide Richtungen) / seine Länge, je Stunde;
Teilfahrten zählen anteilig. Verlust = Fahrzeit minus Weg bei zulässiger Geschwindigkeit. Fahrten
zählen nur mit geplantem Ziel.

Ein Lauf bleibt nach Netzänderungen als Vergleichsbasis erhalten („anderer Netzstand“).

**Vergleich** (A = Basis, B = Variante): Tabelle der Summen mit Änderung in % (grün = besser),
Kartenebene je Straßenzug (mehr Verkehr rot und dicker, weniger grün und dünner, Skala ≈ 95 % der
Änderungen ohne gesperrte Straßen, gerundet; Beschriftung an den größten Änderungen), Listen
„Größte Zunahme/Abnahme“ (Klick zeigt die Straße). Straßenzüge nur in einem Lauf (neu, entfallen,
geteilt) erscheinen gestrichelt und nicht in den Listen. Hinweis, wenn Nachfrage oder Zeitraum der
Läufe verschieden sind. Im Straßen-Inspektor steht der Wert der Straße im Vergleich.

Die Mengen beruhen auf geschätzter Nachfrage (Tagesgang, Zählwerte, Vorgaben je Zufahrt): der
Vergleich zeigt Richtung und Größenordnung von Verlagerungen, keine Verkehrsprognose.

## Was die Simulation vom Netz braucht

`buildNetwork(project, built.junctions)` → `Network` (Knoten mit `kind`, `control`, `junctionKind`,
`ring`, `key`; Kanten je Richtung mit Spuren (`cls`, `type`, `index` von rechts, `shape`, `length`,
`width`), `speed`, `roadId`, `segId`; Verbindungen mit `pts`, `explicit`, `stop`; `toLocal`/`toLngLat`).
Offene Enden müssen Knotenschlüssel `end:<Straße>#<Stück>:a|b` haben (Zufahrts-ID). Für
Signalprogramme: `store.nodeAt(key)` und `project.net.nodes[id].pos`. Einstellungen liegen in
`project.sim` (wird mit dem Projekt gespeichert).

## Tests

```
node scripts/sim-test.mjs                    # Szenen 15 min: Ankünfte, keine Überlappung
node scripts/sim-diag.mjs                    # Wartegründe, längstes Warten, auch als Kreisverkehr
node scripts/sim-routing.mjs                 # Ziele erreicht, schnellster Weg, Spurwahl, Neuplanung, kein Stillstand
node scripts/sim-demand.mjs                  # Ganglinie, Mengen, Zielgewicht, Gebiete, Zählwert-Import
node scripts/sim-signals.mjs                 # Phasen, kein Rot, geschützt links, Grüne Welle
node scripts/sim-perf.mjs                    # Raster 16×16 mit 5.000 Fahrzeugen: Zeit je Schritt
node scripts/variant-test.mjs                # Sperre, Messlauf deterministisch, Vergleich, Dateiformat
PORT=… node scripts/e2e/run.mjs variants     # Browser: Sperre, Messlauf, Vergleich, alte Projekte
PORT=… node scripts/sim.mjs <ordner>         # Browser: Start, Zeitraffer, Umbau während der Fahrt
PORT=… node scripts/sim-ui.mjs <ordner>      # Browser: alle Bedienelemente der Simulation
PORT=… node scripts/sim-load.mjs <ordner>    # Browser: 5.000 Fahrzeuge, Bildrate, Zeitraffer
```

## Grenzen

- Busse fahren Wege wie Pkw (keine Linien, keine Haltestellen); Bahnen wählen ihr Ziel unter den
  Gleisenden.
- Fußgänger und Radfahrer an Querungen werden nicht simuliert (Radfahrer fahren auf Radspuren).
- Zählstellen mitten im Netz werden nicht kalibriert.
- Messläufe sind Vergleiche auf geschätzter Nachfrage; die Nachfrage reagiert nicht auf den Umbau
  (keine Verkehrsvermeidung oder Verlagerung auf andere Verkehrsmittel).
- Durchfahrtsperren sperren den ganzen Abschnitt für Kfz (kein Anliegerverkehr bis zum Poller).
- PNG-Export enthält die Fahrzeuge nicht (eigene WebGL-Ebene).
- Einstellungen der Simulation haben keine eigenen Rückgängig-Schritte; sie stehen aber im
  Projekt-Schnappschuss und werden beim Rückgängigmachen einer Straßenänderung auf deren Stand
  zurückgesetzt.
