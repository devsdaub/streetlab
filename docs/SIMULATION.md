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

- Ampel: Signalprogramm (siehe unten). Linksabbieger bei bedingt verträglichem Grün warten auf eine
  Lücke im Gegenverkehr (siehe Zeitlücken), in geschützten Phasen nicht. Wer lange gewartet hat,
  räumt bei Gelb die Kreuzung.
- Vorfahrt per Schild: Rang nach HBS — Hauptstrom geradeaus/rechts (1), links von der Hauptstraße und
  rechts aus der Nebenstraße (2), Kreuzen (3), links aus der Nebenstraße (4). Rollen je Arm aus dem
  Kreuzungseditor bzw. dem OSM-Import (höhere Straßenart = Vorfahrt). „Vorfahrt achten“: langsam
  (unter 3 m/s) an die Wartelinie, Stopp: anhalten, dann Zeitlücke prüfen.
- Rechts vor links, Haltlinien: gleichrangig — eingefahren wird, wenn kein kreuzendes Fahrzeug den
  Konfliktpunkt noch vor sich hat und niemand zugleich am Einfädelpunkt ankommt.
- **Zeitlücken**: Nachrangige fahren, wenn kein bevorrechtigtes Fahrzeug (im Knoten, auf der Zufahrt
  oder bis zwei Strecken davor) seinen Konflikt- bzw. Einfädelpunkt erreicht, bevor sie selbst dort
  sind plus Sicherheitszeit (Rang 2/3/4: 1/1,5/2 s, Linksabbieger an der Ampel 0 s), und keines näher
  als 15 m ist. Daraus ergeben sich Grenzzeitlücken von etwa 6 s (Vorfahrt) bzw. 4,5–5 s
  (Linksabbieger an der Ampel). Nach 30 s Warten werden die Lücken kleiner, nach 90 s drängt man sich
  hinein (nur noch Konflikte im Knoten). Fahrwege derselben Zufahrt sind Folgefahrt, kein Konflikt.
- Abbiegen mit Kurvengeschwindigkeit aus dem kleinsten Radius des Fahrwegs (Querbeschleunigung
  4 m/s², 4–12 m/s).
- Kreuzung nicht blockieren: Einfahrt nur, wenn direkt hinter dem Knoten kein langsames Fahrzeug steht
  und bis zur nächsten Haltlinie (auch über Übergänge) genug freie Länge für alle bleibt, die schon
  dorthin unterwegs sind. Fahrende Kolonnen zählen nicht als belegt — sie fahren weiter. Ist das leere
  Stück kürzer als nötig, fährt man nur einzeln und nur, wenn der Folgeknoten nicht gesperrt ist (Rot,
  Kreisel, voll). Wer lange auf Platz wartet, bekommt ihn zuerst (Reißverschluss, je Spur).
- Linksabbieger an der Ampel lassen wartenden Gegenverkehr, der fahren darf, zuerst. Vorrang nach
  langem Warten gilt an Ampeln je Fahrweg und nur unter Gleichrangigen (sonst regelt die Zeitlücke).
- Haltlinie: Fahrzeuge halten 1 m davor.
- Im Knoten wird eine Konfliktfläche nicht befahren, solange dort ein anderes Fahrzeug quert. Ein
  Fahrzeug im Knoten, das den Konfliktpunkt sicher räumt, bevor man selbst dort ist (zügig unterwegs,
  1,5 s Abstand), hält bevorrechtigte Fahrzeuge weiter weg nicht auf.
- Kein Platz hinter dem Knoten und schon 15 s gewartet (Stau rund um einen Block): das Fahrzeug
  nimmt eine freie andere Ausfahrt seiner Spur und plant ab dort neu. Wer bei Rot schon hinter der
  Haltlinie steht, lässt kreuzende Fahrwege mit Grün zuerst.
- Gegenseitige Blockade: steht der Knoten still und das kreuzende Fahrzeug wartet weit vor dem
  Konfliktpunkt, darf gefahren werden, wenn der eigene Weg frei ist.
- Kreisverkehr: Einfahrt, wenn das nächste Fahrzeug auf dem Ring die Einfahrt erst erreicht, nachdem
  man selbst auf dem Ring ist (plus 0,5 s), mindestens 8 m entfernt ist und das vorige um eine
  Fahrzeuglänge vorbei ist. Vorausfahrende derselben Spur regelt die Folgefahrt. Ringgeschwindigkeit
  aus dem Radius (Querbeschleunigung 4 m/s²). Einfahrende sind für den Ring schon an der Einfahrt
  sichtbar. Ist der Ring zu 60 % belegt, fährt niemand mehr ein (kein Stillstand im Kreis).
- Spurwechsel: freiwillig nicht in den letzten 40 m vor der Haltlinie und nicht in den ersten 30 m
  einer Spur; innerorts (bis 54 km/h) ohne Rechtsfahrgebot.

## Signalprogramme

Je Ampelknoten (Kreuzungseditor → „Signalprogramm“):

- **Zwei Phasen**: je Achse eine Phase, Linksabbieger bedingt verträglich. Vorgabe 25 s Grün.
- **Links geschützt**: je Achse geradeaus/rechts, danach eigene Linksabbiegerphase (20 s / 8 s).
- **Je Zufahrt**: jede Zufahrt einzeln (15 s).
- Nach jeder Phase 3 s Gelb und 2 s Räumzeit (Zwischenzeit 5 s). Umlauf = Summe.
- **Automatisch** (Vorgabe, solange keine Grünzeiten gesetzt sind): Umlauf und Grünzeiten nach
  Webster aus den Belastungsgraden y = q/s je Phase (maßgebend die stärkste Zufahrt, s = 1.800 Kfz/h
  je Streifen): C = (1,5 · L + 5) / (1 − Y) mit 4 s Verlustzeit je Phase, begrenzt auf 60–90 s,
  Grünzeiten im Verhältnis der y, mindestens 8 s. Anfangs aus der Menge nach Straßenart geschätzt,
  dann alle 5 min zum Umlaufbeginn aus der Messung (bediente Fahrzeuge plus Zuwachs des Rückstaus).
  Im Kreuzungseditor „Grünzeiten: Automatisch | Fest“ (Fest übernimmt die Regler); eigene
  Grünzeiten (Regler, Grüne Welle) schalten auf Fest, „Zurücksetzen“ wieder auf Automatisch.
  Bedientest: `scripts/e2e/signals.test.mjs`.
- **Versatz**: Lage des Umlaufs zur Simulationsuhr. Ohne Angabe zufällig je Knoten.
- **Grüne Welle**: für eine Zufahrt („Hauptstraße · nach Ost“) werden alle Ampeln geradeaus auf
  diesem Straßenzug (stromauf und stromab) auf einen gemeinsamen Umlauf gebracht (Mehrzeit an die
  Phase der Welle) und so versetzt, dass eine Kolonne mit 50 km/h bei Grünbeginn ankommt.

### Kreuzungsanlagen

Große Kreuzungen bestehen oft aus mehreren Kreuzungsbereichen (Verbindungsstücke über 25 m,
Spanne über 35 m). Bereiche, die über kurze Verbindungsstücke zusammenhängen (eine Richtung bis
42 m, beide Richtungen bis 30 m) und auf mindestens einem davon eine OSM-Ampel tragen, bilden
eine **Anlage** (`render.ts`, `updateAnlagen`): ein Signalprogramm am Bereich mit Ampel, Haltlinien
nur an den Außenzufahrten, innen frei (keine Haltlinie, kein Schild — wer bei Grün einfährt,
räumt durch). Eine Zufahrt mit Ampel auf einem Ast dahinter bekommt das Signal der Anlage. Teilt
sich eine Zufahrt ohne Konflikt auf (ein Knoten, nur sie fährt hinein) und stehen auf allen Ästen
Ampeln, liegen die Haltlinien auf den Ästen; die Äste teilen ihre Phasen.

Phasen: bis drei Zufahrten so, dass sich keine Wege durch die Anlage kreuzen (wenigste Phasen,
dann jede Zufahrt in jede verträgliche Phase dazu), sonst nach Achsen wie oben. Inspektor:
„Anlage trennen“ (`anlage: 'solo'` an allen Knoten) bzw. „Zusammenfassen“ (`anlage: 'join'`,
Verbindungen bis 80 m auch ohne Ampel). Haltlinie je Zufahrt: `stopAt` (Abstand vom Knoten, m) aus
der OSM-Ampel bzw. dem Stoppschild oder gezogen; gilt, wenn sie vor der Fläche und höchstens 30 m
davor liegt.

Gespeichert in `project.sim.signals` je Knoten-ID des Straßennetzes:
`{ mode?: 'zwei'|'geschuetzt'|'arme', greens?: number[], offset?: number }` (ohne `greens`:
automatisch).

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

## Leistungsfähigkeit

`node scripts/capacity-test.mjs [a|b|c|d|e|f]` misst mit Übersättigung (deterministisch, Mischverkehr
80 % Pkw, 10 % Transporter, 6 % Lkw, 4 % Bus) und vergleicht mit HBS-Größenordnungen:

- **a)** Ampelzufahrt geradeaus, 1/2/3 Streifen, 120 s Grün nach 70 s Rot: Zeitlücken an der
  Haltlinie ab dem 5. Fahrzeug je Streifen, Anfahrverlust am 10. Fahrzeug.
- **b)** Umlauf 60/90 s mit 50 % Grün: Abfluss über 20 min.
- **c)** Linksabbieger ohne Gegenverkehr (Sättigung) und gegen 300/600 Kfz/h (180 s Grün je 193 s).
  Richtwert: Lückenmodell mit tg 4,5 s, tf 2,5 s und 2 Nachzüglern je Umlauf auf den *gemessenen*
  Lücken des Gegenstroms; die HBS-Formel (Siegloch, zufällige Ankünfte) zur Information.
- **d)** Vorfahrt: Nebenrichtung kreuzt, Hauptstrom je zur Hälfte aus beiden Richtungen. Richtwert
  Siegloch mit tg 6 s, tf 3 s sowie Lückenmodell auf den gemessenen Lücken.
- **e)** Kreisverkehr einstreifig (Ring 11,75 m): Zufahrt über dem gemessenen Kreisstrom an der
  Einfahrt. Richtwert HBS 2015 C = 1.218 − 0,74 · qK sowie Lückenmodell (tg 4,1 s, tf 2,9 s).
- **f)** Netze 30 min ab 8 Uhr, 100 % Nachfrage, mit Verkehr begonnen: Stau-Szenario (Hauptstraße mit
  Wohnstraßen) und Stuttgart-Mitte (wie `demand-test`, Mittel aus drei Importen, weil die IDs beim
  Import die Reihenfolge im Netz und damit den Verlauf ändern).

Grenzwerte im Test: ±15 % (Sättigung, Abfluss, Lückenmodell) bzw. ±20 % (Siegloch, Kreisel-Formel);
Zeilen mit „Info“ werden nur angezeigt. „vorher“ = Stand f0f9100 mit demselben Messstand.

| Messstand | Richtwert | vorher | nachher |
| --- | --- | --- | --- |
| a) Sättigung je Streifen, 1 / 2 / 3 Streifen | 1.900 Kfz/h (1.800–2.000) | 676 / 729 / 695 | 1.748 / 1.771 / 1.759 |
| a) Zeitlücke beim Abfluss (1 Streifen) | 1,8–2,0 s | 5,32 s | 2,06 s |
| a) Anfahrverlust je Grünbeginn | ~2 s | – (kein Abfluss im Takt) | 2,6 s |
| b) Umlauf 60 s / 90 s, 50 % Grün | 950 Kfz/h | 381 / 375 | 843 / 882 |
| c) Linksabbieger ohne Gegenverkehr | 1.615 Kfz/h (HBS-Abminderung 0,85) | 669 | 1.454 |
| c) Linksabbieger gegen 300 Kfz/h | 1.072 (Lückenmodell) · 1.048 (Formel) | 444 | 980 |
| c) Linksabbieger gegen 600 Kfz/h | 820 (Lückenmodell) · 793 (Formel) | 408 | 752 |
| d) Nebenrichtung bei Hauptstrom 0 | 1.200 Kfz/h | 716 | 1.252 |
| d) … bei 300 Kfz/h | 825 (Formel) · 800 (Lückenmodell) | 564 | 776 |
| d) … bei 600 Kfz/h | 567 (Formel) · 524 (Lückenmodell) | 452 | 496 |
| d) … bei 900 Kfz/h (Info) | 390 (Formel) · 320 (Lückenmodell) | 360 | 264 |
| d) Hauptstrom fließt (300/600/900) | = Nachfrage | 296 / 556 / 736 | 316 / 600 / 948 |
| e) Kreisel-Zufahrt bei leerem Kreis | 1.218 Kfz/h (1.200–1.400) | 696 | 1.432 |
| e) … bei Kreisstrom ~400 | 913 (Formel) · 860 (Lückenmodell) | 304 (Kreisstrom 336) | 860 (412) |
| e) … bei Kreisstrom ~800 (Formel: Info) | 614 (Formel) · 452 (Lückenmodell) | 352 (Kreisstrom 312) | 404 (816) |
| e) … bei Kreisstrom ~1.100 (Info) | 380 (Formel) · 188 (Lückenmodell) | 320 (Kreisstrom 336) | 144 (1.132) |
| f) Stau-Szenario: Warten / Verlustzeit / Durchsatz | 0 | 0 / 19 s / 1.336 | 0 / 13 s / 1.252 |
| f) Stuttgart-Mitte: Warten an Zufahrten | klein | 511 (366–707) | 165 (108–216) |
| f) Stuttgart-Mitte: ⌀ Verlustzeit | – | 227 s | 146 s |
| f) Stuttgart-Mitte: Durchsatz (Nachfrage 4.073 Kfz/h) | – | 2.163 Kfz/h | 2.893 Kfz/h |
| f) Stuttgart-Mitte: längster Rückstau | – | 143 m | 136 m |

Lesehilfe: Vorher erreichte der Kreisstrom in e) die eingestellte Menge nicht (vor dem Kreisel
gestaut), daher die kleinen Werte in Klammern. Die HBS-Formeln setzen zufällige Ankünfte voraus; in
der Simulation fahren die bevorrechtigten Ströme dichter in Pulks (Folgefahrt, unterschiedliche
Wunschgeschwindigkeiten), es bleiben weniger große Lücken — das Lückenmodell auf den gemessenen
Lücken prüft daher das Verhalten der Wartepflichtigen (Grenz- und Folgezeitlücke) direkt.

Ursachen des Staus vorher und was geändert wurde:

- „Kreuzung nicht blockieren“ prüfte nur den Abstand zum letzten Fahrzeug hinter dem Knoten (plus
  alle im Knoten). Eine anfahrende Kolonne stoppte so jedes zweite Fahrzeug (Zeitlücke 3/6 s,
  ~680 Kfz/h). Jetzt zählt, ob hinter dem Knoten Platz bleibt; nur langsame Fahrzeuge direkt dahinter
  sperren.
- Einfädeln: Fahrwege auf dieselbe Spur (jede Ausfahrt hat mehrere) warteten auf ~6 s freie Zeit,
  gerechnet aus dem Stand — auch zwischen parallelen Streifen und bei Gleichrangigen. Jetzt regelt die
  Rangfolge; Gleichrangige halten nur bei gleichzeitiger Ankunft (±1,5 s, parallele Streifen ±0,8 s).
- Vorfahrt per Schild wirkte nicht: Rollen kamen nicht im Spurnetz an, Haupt- und Nebenstrom waren
  gleichrangig (Hauptstrom wartete auf die Nebenstraße). Jetzt Rang nach HBS mit Zeitlücken.
- Ein Linksabbieger von der Hauptstraße wartete auf die Geradeausfahrer derselben Spur hinter sich
  (gegenseitige Blockade) — Fahrwege derselben Zufahrt sind keine Konflikte mehr.
- Kreisverkehr: zu vorsichtige Einfahrt (feste Mindestlücke, auch hinter dem eigenen Vordermann).
- Fahrzeuge hielten 2,5 m vor der Haltlinie; Kurven 6 m/s fest; Spurwechsel direkt an der Einfahrt
  und kurz vor der Haltlinie störten den Abfluss.
- Fahrverhalten Pkw: T 1,0 s (vorher 1,2 s), a 2,0 m/s² (vorher 1,6) — ergibt ~1,85 s Zeitlücke
  beim Abfluss (reiner Pkw-Verkehr ~1.950 Kfz/h, Mischverkehr ~1.760 Kfz/h).
- Signalprogramme ohne Bezug zur Nachfrage (25/25 s): jetzt automatisch nach Webster.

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
node scripts/variant-test.mjs                # Sperre, Messlauf deterministisch, Vergleich, Dateiformat
node scripts/capacity-test.mjs               # Leistungsfähigkeit: Ampel, Linksabbieger, Vorfahrt, Kreisel, Netze
PORT=… node scripts/e2e/run.mjs variants     # Browser: Sperre, Messlauf, Vergleich, alte Projekte
PORT=… node scripts/sim.mjs <ordner>         # Browser: Start, Zeitraffer, Umbau während der Fahrt
PORT=… node scripts/sim-ui.mjs <ordner>      # Browser: alle Bedienelemente der Simulation
PORT=… node scripts/sim-load.mjs <ordner>    # Browser: 5.000 Fahrzeuge, Bildrate, Zeitraffer
```

## Grenzen

- Busse fahren Wege wie Pkw (keine Linien, keine Haltestellen); Bahnen wählen ihr Ziel unter den
  Gleisenden.
- Fußgänger und Radfahrer an Querungen werden nicht simuliert (Radfahrer fahren auf Radspuren);
  Rechtsabbieger warten daher nie auf Fußgänger.
- Gabelungen (zwei Arme fast geradeaus) behandelt der Kreuzungseditor beide als „geradeaus“; Pfeile
  wie „rechts“ ordnen dort keine Fahrstreifen zu, alle Streifen führen in beide Arme.
- Automatische Signalpläne sind nicht koordiniert (Versatz zufällig); die Grüne Welle setzt feste
  Zeiten.
- Zählstellen mitten im Netz werden nicht kalibriert (Zählwerte-CSV); DTV am Straßenzug wirkt nur
  an offenen Enden als Zufahrtsmenge, nicht als Kalibrierung der Wege.
- Mengen ohne Zählung sind Schätzungen nach Straßenart, keine Messwerte.
- Messläufe sind Vergleiche auf geschätzter Nachfrage; die Nachfrage reagiert nicht auf den Umbau
  (keine Verkehrsvermeidung oder Verlagerung auf andere Verkehrsmittel).
- Durchfahrtsperren sperren den ganzen Abschnitt für Kfz (kein Anliegerverkehr bis zum Poller).
- PNG-Export enthält die Fahrzeuge nicht (eigene WebGL-Ebene).
- Einstellungen der Simulation haben keine eigenen Rückgängig-Schritte; sie stehen aber im
  Projekt-Schnappschuss und werden beim Rückgängigmachen einer Straßenänderung auf deren Stand
  zurückgesetzt.
