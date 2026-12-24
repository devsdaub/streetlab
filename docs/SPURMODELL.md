# Spurmodell — Neubau des Kerns

Warum: Bisher entstehen Kreuzungen dadurch, dass zwei Straßen zufällig dieselbe Koordinate haben
(`nodeKey`), und Querschnitte hängen an Stützpunkt-Nummern. Verschieben, Ersetzen oder Importieren
erzeugt dadurch ungewollt Knoten, fügt Punkte in fremde Straßen ein und zerlegt Straßen in viele
kurze Stücke mit eigenen Verziehungen. Das Ergebnis: ausgefranste Kanten, Splitter, „Chaos“ beim
Nachbearbeiten.

## Grundsätze

1. **Graph mit Identitäten.** Knoten und Straßenzüge haben feste IDs. Ein Straßenzug verbindet
   Knoten A mit Knoten B; seine Enden liegen *immer* auf der Position dieser Knoten. Topologie
   ändert sich nur durch ausdrückliche Operationen (anhängen, teilen, lösen) — nie durch Zufall.
2. **Querschnitt entlang der Lage.** Ein Straßenzug hat Querschnitts-Ereignisse an einer Lage
   (Anteil 0…1 der Länge), nicht an Stützpunkten. Geometrie ändern verschiebt keine Ereignisse
   ins Leere; Querschnitt ändern fügt keine Stützpunkte ein.
3. **Operationen statt Mutationen.** Jede Bearbeitung ist eine Funktion `Netz → Netz` mit
   geprüften Invarianten (siehe unten). Rückgängig = vorheriges Netz.
4. **Ableitung.** Aus dem Netz werden nur-lesende `Road`-Objekte berechnet (mit Knoten-IDs an
   den Enden); Darstellung, Kreuzungsbau, Spurnetz, Simulation und SUMO-Export lesen nur diese.
5. **Import formt ein Netz.** OSM wird zu Straßenzügen verdichtet (gleiche Straße durchgehend),
   Knoten-Cluster werden zusammengefasst, Querschnittswechsel bekommen Mindestlängen.

## Invarianten (werden nach jeder Operation geprüft)

- Jeder Straßenzug verweist auf zwei existierende Knoten; seine Endpunkte = Knotenpositionen.
- Kein Knoten ohne Straßenzug.
- Ereignisse aufsteigend, das erste bei 0, alle in [0, 1].
- Keine zwei Knoten an derselben Position.
- Rollen und Querungen je Arm verweisen nur auf Arme, die am Knoten hängen.

In der Entwicklungsumgebung prüft der Store nach jeder Bearbeitung die geänderten Objekte
(`checkChange`) und meldet Verstöße in der Konsole.

## Wo was hängt

| Einstellung | Ort | Schlüssel |
| --- | --- | --- |
| Bauform, Regelung, Radien, Querung (alle) | `NetNode.junction` | Knoten-ID |
| Rolle und Querung je Arm | `junction.roles`, `junction.armCrossing` | Arm-ID `Straßenzug:a` (beginnt am Knoten) bzw. `Straßenzug:b` (endet dort) |
| Spurverbindungen | `junction.connections` | Streifen-IDs (Zufahrt → Ausfahrten) |
| Streifen-Zuordnung an einer Verziehung | `NetNode.links` (Durchgangsknoten) bzw. `CrossEvent.links` | Streifen-IDs |
| Länge einer Verziehung | `junction.transition` bzw. `CrossEvent.transition` | |

Umschlüsselung durch die Operationen in `src/core/net.ts`: Teilen gibt den Arm am fernen Ende an
den neuen Teil weiter, Zusammenfügen nimmt ihn zurück und benennt Streifen-IDs am fernen Knoten
um, Umdrehen tauscht `a`/`b`, Einrasten führt Einstellungen zweier Knoten zusammen, Lösen und
Löschen entfernen den Arm. In der abgeleiteten Sicht heißen Grenzen `Knoten-ID` bzw.
`ev:Straßenzug:k` (Ereignis k), Zuordnungen `Grenze|Streifen-ID`.

## Store, Rückgängig, Speichern

- Bearbeiten nur über `store.edit(net => …, { reason, merge })`: Netz-Operationen melden jede
  Änderung (`touchCorridor`/`touchNode`), der Store leitet danach nur die geänderten Straßenzüge
  und Knoten neu ab (Adjazenz- und Rasterindex `src/core/index.ts`) und legt einen
  Rückgängig-Schritt mit den Vorzuständen dieser Objekte an. Gleiche `merge`-Kennung fasst
  Schritte zusammen (Ziehen, Tippen).
- Dateiformat `src/core/format.ts`: `{ format: 'streetlab', schema: 3, name, view, basemap,
  markingStyle, traffic, net }`, ohne abgeleitete Straßen. `migrate()` liest alle älteren Stände
  (Schema 2 ohne Bauwerke unverändert, beschädigte Bauwerke werden repariert).
- Projekte im Browser (`src/library.ts`), verknüpfte Datei, Speicherzustand `store.saveState` /
  `store.onSaveState()`, Lesefehler → schreibgeschützt (`store.readonlyReason`).

## Darstellung

`RoadRenderer` (`src/render.ts`) führt Segmente, Züge, Kreuzungen und Schilder über Aufrufe hinweg
nach. Geändert ist, was ein neues Objekt ist (abgeleitete Straße, Knoteneinstellung); neu gebaut
werden dessen Züge, die Kreuzungen an deren Enden und Züge mit geändertem Rückschnitt. Ergebnis je
Eintrag (`c:Zug`, `j:Knoten`, `s:Schilder`) mit räumlich festem Paket; die Karte bekommt nur
Differenzen. `core-test.mjs` prüft an zufälligen Bearbeitungen, dass das Ergebnis dem
vollständigen Neubau gleicht.

## Stufen

1. **Kern** (`src/core/`): Datentypen, Operationen, Invarianten, Umrechnung altes Projekt → Netz
   und Netz → `Road[]`. Eigene Tests ohne Browser.
2. **Speicher und Editor** auf das Netz umstellen: Zeichnen hängt an Knoten an oder teilt
   Straßen ausdrücklich; Punkt- und Straßenziehen, Teilen, Abschnitt ziehen, Kurve, Kreisverkehr.
3. **Import** erzeugt das Netz direkt: Straßenzüge verdichten, Richtungsfahrbahn-Paare zu einer
   Straße mit Mittelstreifen, Spurwechsel als Ereignisse mit Mindestlänge.
4. **Kreuzungsbereiche** (erledigt): nahe Knoten werden als eine Kreuzung gebaut — siehe unten.
5. **Aufräumen** (erledigt): `topology.ts` und die `nodeKey`-Logik in Editor, Darstellung, Spurnetz
   und Werkzeugen sind entfernt; Koordinaten-Schlüssel gibt es nur noch beim Einlesen alter
   Stände und des OSM-Imports (`src/core/legacy.ts`).

Jede Stufe endet mit grüner Testsuite (`scripts/all.sh`) und den Qualitätsregeln aus
`scripts/checks.mjs` an den OSM-Testdaten.

## Kreuzungsbereiche (Stufe 4)

Nahe Kreuzungsknoten gleicher Bauform bilden einen **Bereich** (`RoadRenderer.updateClusters` in
`src/render.ts`): Zwei Knoten mit mindestens drei Armen gehören zusammen, wenn der Zug zwischen
ihnen kürzer ist als der Platzbedarf beider Knoten (Länge der Ausrundung zu den Querstraßen:
halbe Fahrbahnbreite plus Eckradius, an spitzen Ecken länger; beim Kreisverkehr Radius plus
Einfahrt; höchstens 40 m). Die kürzesten Verbindungen werden zuerst zusammengefasst, solange der
Bereich höchstens 50 m groß bleibt und höchstens acht Knoten hat. Bestimmt wird je zusammenhängender Knotengruppe — so ist der schrittweise Aufbau gleich
dem vollständigen.

- **Schlüssel** des Bereichs ist der führende Knoten (`clusterLead`: eingestellt vor Standard, Ampel
  vor Schild, dann ID); der Eintrag heißt `j:<Schlüssel>`, `Built.junctions` liefert für jeden Knoten
  des Bereichs dieselben `JunctionInfo` (`key`, `nodes`, `center`, `inner`, Arme mit `node`).
- **Fläche** (`buildJunction` mit Armen mehrerer Knoten): Ecken je Knoten, die Kreuzungsfläche als
  Umlauf am Außenrand — Arm, Ecke, nächster Arm; ein Verbindungsstück wird entlang seiner Kante
  durchlaufen. Seitenstreifen nur an Außenecken. Verbindungsstücke werden weiter als Zug gezeichnet
  (ohne Markierung), liegen aber in der Fläche. Kreisverkehr aus mehreren Knoten: Ring um die Mitte,
  Verbindungsstücke ganz darunter.
- **Regelung**: Haltlinien, Querungen, Pfeile, Schilder, Ampeln und Spurverbindungen nur an den
  äußeren Armen; Spurverbindungen führen über den ganzen Bereich.
- **Spurnetz** (`buildNetwork`): ein Knoten in der Mitte je Bereich, Verbindungsstücke sind keine
  Kanten — die Simulation sieht eine Kreuzung mit einer Signalgruppe.
- **Einstellungen** (`src/core/cluster.ts`): Gemeinsames (Bauform, Regelung, Radien, Querung) gilt
  vom führenden Knoten und wird beim Bearbeiten (`setClusterJunction`) an alle Knoten geschrieben;
  Rollen und Querungen je Arm stehen am Knoten des Arms, Spurverbindungen am Knoten der Zufahrt.
  Zerfällt der Bereich (Knoten weggezogen), behalten alle Knoten ihre Einstellungen; bildet er sich
  neu, gilt alles wieder gemeinsam. Inspektor, Kartenfenster, Spurverbindungs-Editor und
  Kreisverkehr-Werkzeug arbeiten auf dem ganzen Bereich (`areaOf`).
- **Anteil am Zug**: Zwei getrennte Knoten an einem kurzen Zug teilen ihn nach Bedarf statt je zur
  Hälfte (`shareOf`), z. B. ein Kreisverkehr neben einer Kreuzung.

## Nacharbeit nach dem Import

`tidyImport(net, ids)` (`src/core/tidy.ts`, aufgerufen in `Store.addImported` und in
`scripts/osm-test.mjs`) behebt an den neu übernommenen Straßenzügen, was die Regeln in
`scripts/checks.mjs` als Lücke im Netz werten: Ein offenes Ende, das auf eine Straße zeigt, wird
angeschlossen; ein kurzer Stummel an einer Kreuzung entfällt; sonst wird das Ende zurückgenommen,
wenn das Abstand bringt; liegt es auf einer anderen Straße und läuft daneben her (Rampe im
Mittelstreifen, abgeschnittene Richtungsfahrbahn), entfällt der Straßenzug. Kreuzungsknoten unter
8 m werden ein Knoten. Ein Querschnitt, der nur kurz (unter 30 m) zwischen zwei anderen gilt,
übernimmt den ähnlicheren Nachbarn.

## Bauwerke: Brücken und Tunnel

Ein Straßenzug trägt Bauwerke als Lage-Bereiche (`Corridor.structures`: `{ from, to, kind, layer }`,
Anteil 0…1 wie bei den Querschnitts-Ereignissen, aufsteigend, ohne Überlappung). Art `bridge`
(Ebene 1…5), `tunnel` (−1…−5) oder `covered` (Überdachung, Ebene 0). Außerhalb eines Bauwerks
liegt die Straße auf dem Gelände (Ebene 0). Ein Bauwerk ist unabhängig vom Querschnitt: Abschnitt
ziehen setzt entweder einen Querschnitt oder ein Bauwerk.

- **Operationen** (`src/core/net.ts`): `setStructure` (null = ebenerdig), Teilen und Zusammenfügen
  rechnen die Bereiche um (`joinAt` verbindet zwei Straßenzüge auch mit verschiedenem Querschnitt),
  Umdrehen spiegelt sie. `levelAt(c, at)` liefert die Ebene an einer Stelle.
- **Kreuzen ohne Knoten**: `connectCrossings` und `anchorAt` (Fang, Einrasten beim Zeichnen) verbinden
  nur Stellen derselben Ebene; der Fang im Editor rastet nicht im Inneren von Brücken und Tunneln
  ein. `liftCrossings` löst eine Kreuzung auf, an der ein Bauwerk endet (vier Arme, je zwei
  gegenüber): beide Straßen laufen durch, das Bauwerk reicht um die halbe Breite der gekreuzten
  Straße plus 4 m darüber hinaus. Inspektor und Abschnitt-Ziehen rufen es nach dem Setzen auf.
- **Import**: `bridge=*`, `tunnel=*` (`building_passage` = Überdachung), `covered=*` und `layer`
  (allein: > 0 Brücke, < 0 Tunnel) werden zum Bauwerk der Straße (`structureFromTags` in
  `src/osm.ts`); Wegstücke mit verschiedenem Bauwerk werden nicht verbunden. Beim Umrechnen in
  Knoten (`fromProject`) verbinden sich Punkte im Inneren eines Bauwerks nur mit derselben Ebene —
  oder mit dem Ende einer anderen Straße (Rampe). Die Nacharbeit (`tidyImport`) schließt offene
  Enden nur an Straßen derselben Ebene an.
- **Darstellung** (`src/render.ts`): Segmente werden an Bauwerksgrenzen geteilt (`st:Straße:i`),
  jede Fläche trägt ihre Ebene (`lv`). Die Karte führt eigene Quellen je Ebene (`t`, `b1`, `b2` in
  `src/map.ts`): Tunnel unter dem Gelände gedämpft (ein/aus: „Tunnel zeigen“), Brücken darüber mit
  eigener Schattenebene. Brücke: Platte, Brüstung, Schlagschatten (wächst von den Widerlagern auf
  volle Höhe), Widerlager-Flügel und Fuge an jedem Übergang ins Gelände. Tunnel: gestrichelte Wände,
  Portale (ebenerdig) mit Kopf, Flügelmauern und dunkler Öffnung. Kreuzungen bekommen die Ebene,
  wenn alle Arme darauf liegen. SVG-Export zeichnet in derselben Reihenfolge.
- **Spurnetz und Simulation**: Kanten tragen ihre Ebene, Knoten die gemeinsame Ebene ihrer Kanten.
  Zwischen Ebenen gibt es keine Verbindungen und damit keine Konflikte; Fahrzeuge werden je Ebene
  gezeichnet (Tunnel gedämpft unter dem Gelände, Brücken obenauf). SUMO-Export: Knoten mit `z`,
  Kanten im Inneren auf der Höhe der Ebene (6 m je Ebene) und `param layer`.
