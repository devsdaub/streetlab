# Kreuzungskonzept — die Kreuzung als eigenes Objekt

Stand 26.12.2026, Ausgang `feat/neubau-anlage` @ 922e0a7. Vorschlag, noch nicht umgesetzt.
Abschnitt 6 beschreibt die Alternative „Fahrweg-Modell“ (Vorschlag des Nutzers) mit Recherche
und Empfehlung; sie ersetzt bei Zustimmung die Abschnitte 3 und 4.

Referenz: B 14 / Burgstallstraße / Viereichenhautunnel (Heslach). In der Realität ist das **eine**
Ampelkreuzung mit drei Zufahrten (Burgstallstraße Nord, B 14 aus dem Tunnel Ost, Burgstallstraße
Süd), einem freien Rechtsabbieger mit „Vorfahrt gewähren“ (Nord → Tunnel West), Dreiecksinseln
an den Ecken und einer langen Mittelinsel auf der B 14. Haltlinien liegen am Mund der Kreuzung
bzw. an der Spitze der Mittelinsel. In OSM sind es rund zehn Kreuzungsknoten, verbunden über
kurze Einbahn-Stücke und `secondary_link`-Rampen, Ampeln auf den Zufahrten
(`traffic_signals:direction=forward`), `give_way` auf den Rampen.

## 1. Heute: drei geratene Schichten

Eine Kreuzung ist heute kein Objekt, sondern entsteht bei jedem Neuaufbau der Darstellung neu:

| Schicht | Was | Wo | Bestimmt durch |
|---|---|---|---|
| Knoten | Netzknoten mit `JunctionSettings` | `Net.nodes[id].junction` | Topologie |
| Bereich | nahe Knoten als eine Fläche | `render.ts` `updateClusters` | Stück ≤ 25 m, Spanne ≤ 35 m, ≤ 8 Knoten, Platzbedarf der Ecken |
| Anlage | Bereiche mit einem Signalprogramm | `render.ts` `updateAnlagen` | Stück ≤ 30/42 m mit OSM-Ampel, Spanne ≤ 130 m, ≤ 10 Teile; `anlage: 'solo'/'join'` |

Daraus folgen die Brüche, die man im Bild sieht und beim Bearbeiten spürt:

1. **Was eine Kreuzung ist, hängt an Schwellen.** Ein Stück von 24 m oder 26 m entscheidet
   über „eine Fläche“ oder „zwei Flächen mit Straße dazwischen“. Heslach zerfällt in mehrere
   Bereiche, die erst die Anlage wieder zusammenhält. Beim Ziehen eines Knotens bildet sich das
   neu; deshalb gibt es `holdClusters` (Zusammensetzung während des Ziehens einfrieren) und
   danach springt es trotzdem.
2. **Einstellungen sind verstreut.** Gemeinsames steht am „führenden Knoten“ (`clusterLead`:
   eingestellt vor Standard, Ampel vor Schild, dann ID) und wird an alle Knoten kopiert; Rollen
   und `stopAt` am Knoten des Arms, Spurverbindungen am Knoten der Zufahrt, das Signalprogramm
   in `project.sim.signals` unter der Knoten-ID des Ampelbereichs. Zerfällt ein Bereich, behält
   jeder Knoten seine Kopie — bildet er sich anders neu, gilt ein anderer Führer.
3. **Haltlinien sind Abstände vom Teilknoten.** `stopAt` zählt vom Knoten des Arms, gilt nur
   „vor der Fläche und höchstens 30 m davor“, in der Anlage nur an Außenzufahrten, mit
   Sonderfall „Aufteilung ohne Konflikt“. Im Heslach-Bild steht die Haltlinie Nord samt Schild
   oben am Fußgängerüberweg statt am Kreuzungsmund; innere Signalköpfe erscheinen auf den Inseln.
4. **Die Fläche ist eine Summe von Teilflächen.** Jeder Bereich baut seine Ecken, dazwischen
   liegen Verbindungsstücke als Straße ohne Markierung. Was zwischen den Teilen übrig bleibt,
   füllt `gaps.ts` per Raster als „Restfläche“ (Insel oder Grün). Inseln sind damit Zufall der
   Lücken — nicht die Dreiecksinseln und Tropfen der Realität. Der freie Rechtsabbieger fehlt
   als Fahrbahn.
5. **Fahrwege sind zusammengestückelt.** `buildJunction` baut Wege je Bereich und hängt
   Mittelteile über die Verbindungsstücke an (`mid`); `network.ts` sucht in der Anlage noch
   einmal kürzeste Wege, nur um sich kreuzende Zufahrten (`clash`) für die Phasen zu finden.
6. **Die Simulation sieht mehrere Knoten.** Je Bereich ein Knoten; die Anlage ist ein Verweis
   (`NodeDef.anlage`) auf den Knoten mit dem Programm. Konflikte werden je Bereich geprüft, innen
   fährt man „frei“ (`ConnDef.free`). Wer im zweiten Teil wartet, ist für den ersten kein Konflikt.
7. **Der Editor bearbeitet Knoten, nicht Kreuzungen.** Man zieht Teilknoten, trennt oder fasst
   Anlagen über Schalter an Knoten zusammen, zieht Haltlinien je Zufahrt. Rand der Fläche,
   Inseln, freie Rechtsabbieger, „diese Rampe gehört dazu“ lassen sich nicht direkt bearbeiten.

Kern des Problems: **Die Frage „was ist eine Kreuzung“ wird bei jedem Bild neu geraten, und
alles andere (Fläche, Regelung, Simulation, Editor) erbt die Unschärfe.**

## 2. Vorbilder

| Vorbild | Modell | Was wir übernehmen | Was wir vermeiden |
|---|---|---|---|
| Cities: Skylines (I/II) | Knoten + Segment; jede Kreuzung ist ein Knoten. Große Kreuzungen = viele Knoten. TM:PE: Spurverbindungen, Vorfahrt, Ampelprogramm über mehrere Knoten; Markierungen und Inseln per Mod (Intersection Marking Tool). | Spurverbindungs-Editor, Regel je Zufahrt, ein Programm für mehrere Knoten. | Große Kreuzungen als Knotenhaufen, Inseln als aufgemalte Füllung, „Move It“-Gefrickel. |
| SUMO netconvert / netedit | Knoten + Kanten. `--junctions.join` fasst nahe Knoten zu einer Kreuzung (feste Form, interne Spuren), `--tls.join` legt Ampeln zu einem Programm zusammen, `--tls.guess-signals` zieht Ampeln vor der Kreuzung an diese. Ergebnis wird **einmal** bestimmt und gespeichert (`--junctions.join-output`), in netedit von Hand verbunden/getrennt, Form und Querungen editierbar. | Einmal bestimmen, dann speichern; Join/Split als ausdrückliche Bedienung; Fahrbeziehungen mit ganzem Weg durch die Kreuzung; Regel je Fahrbeziehung. | Zwei Schichten (joined junction + joined TLS) — genau unser Bereich/Anlage. Die Heuristik stößt laut SUMO-Liste bei komplexen OSM-Kreuzungen an Grenzen und braucht Handarbeit. |
| OSM-Konventionen | Keine Kreuzungs-Entität. Richtungsfahrbahnen getrennt, mehrere Kreuzungsknoten, Rampen als `*_link`. Ampel am Haltpunkt der Zufahrt mit `traffic_signals:direction` oder ein Knoten auf der Kreuzung; `give_way`/`stop` mit `direction`; Inseln als `area:highway=traffic_island`, `crossing:island`; selten `junction=intersection` für innere Wege bzw. Relation `type=junction`. | OSM ist Rohstoff: Import leitet die Kreuzung ab, Ampelposition = Haltlinie, `*_link` mit `give_way` = freier Abbieger. | OSM-Topologie 1:1 als Kreuzungsstruktur zu übernehmen. |
| Streetcraft Studio | Keine verlässliche Quelle gefunden. | — | Bitte Link nachreichen, dann ergänze ich den Vergleich. |

Fazit: Alle Werkzeuge, die große Kreuzungen gut können, haben **ein Kreuzungsobjekt mit
gespeicherter Zugehörigkeit und Form**; Heuristik läuft nur beim Import.

## 3. Zielmodell

### 3.1 Begriff

> **Kreuzung** = gespeichertes Objekt aus einer Menge von Netzknoten und den Straßenzügen
> zwischen ihnen (innen). Sie hat **Zufahrten** und **Ausfahrten** (die äußeren Arme), je
> Zufahrt einen **Rand** (wo die Kreuzung beginnt) und eine **Haltlinie**, dazu
> **Fahrbeziehungen** (Zufahrtsstreifen → Ausfahrtsstreifen mit Weg und Regel), **Inseln** und
> **eine Regelung** (ein Signalprogramm oder Vorfahrt).

Eine einfache Kreuzung hat einen Knoten und keine inneren Straßenzüge — das ist der Normalfall
und bleibt so einfach wie heute. Bereich und Anlage verschwinden als Begriffe.

### 3.2 Daten (im Netz, mit Rückgängig und Dateiformat)

```ts
interface Junction {
  id: string;
  nodes: string[];                       // Netzknoten, jeder in höchstens einer Kreuzung
  kind: JunctionKind;                    // cross | roundabout | mini
  control: Control;                      // signals | priority | allstop | rbl | none
  inner?: Record<string, 'area' | 'road'>; // Straßenzug innen: Fläche (Standard) oder Fahrbahn (Bypass)
  approaches: Record<ArmId, Approach>;   // nur äußere Arme
  connections?: Record<string, string[]>; // Streifen → Streifen, sonst automatisch
  islands?: Island[];                    // gespeichert, editierbar
  signal?: SignalPlan;                   // statt project.sim.signals[knoten]
  radius, radiusByClass, crossing, bikeCrossing, rb*;  // wie heute
}
interface Approach {
  rule?: ArmRole;        // signal | main | yield | stop | rbl | none
  edge?: number;         // Rand: Abstand vom Knoten (m), sonst aus den Ecken
  stop?: number;         // Haltlinie: Abstand vor dem Rand (m), Standard 1 m bzw. vor der Querung
  crossing?: Crossing;
}
interface Island { ring: LngLat[]; kind: 'drop' | 'triangle' | 'median' | 'free'; from?: 'osm' | 'auto' | 'user' }
```

`Net.junctions: Record<string, Junction>` neben `nodes` und `corridors`. Invarianten (wie im
Spurmodell geprüft): Knoten existieren und gehören zu höchstens einer Kreuzung; Zufahrten
verweisen nur auf äußere Arme; innere Straßenzüge haben beide Enden in der Kreuzung. Die
Operationen in `core/net.ts` (Teilen, Zusammenfügen, Umdrehen, Löschen, Einrasten) schlüsseln
Kreuzungen mit um, wie heute Arme.

### 3.3 Aus OSM bilden (nur beim Import)

1. Kandidaten: Knoten mit ≥ 3 Armen.
2. Zusammenfassen, was offensichtlich eine Kreuzung ist: kurze Einbahn-Stücke zwischen
   Kandidaten (Richtungsfahrbahnen), `*_link`-Rampen, deren beide Enden an der Gruppe hängen,
   und Knoten, die eine Ampelgruppe teilen (Ampel einer Zufahrt liegt hinter einem anderen
   Kandidaten). Hinweise: `junction=intersection`, Relation `type=junction`.
3. Innere Straßenzüge einordnen: kurz → `area`; Rampe mit `give_way`/Bogen außen → `road`
   (Bypass, freier Abbieger).
4. Zufahrten: äußere Arme mit Fahrstreifen hinein. Regel aus Ampel/Schild (wie heute
   `controlHits`), Haltlinie aus der Ampelposition, wenn sie vor dem Rand liegt.
5. Inseln: `area:highway=traffic_island`, Flächen zwischen Bypass und Kreuzungsfläche
   (Dreiecksinsel), Mittelinselkopf zwischen den Richtungsfahrbahnen einer Zufahrt.
6. Ergebnis wird gespeichert. Danach entscheidet keine Schwelle mehr.

Schwellen gibt es weiter, aber an genau einer Stelle (Import) und mit Bedienung zum
Korrigieren.

### 3.4 Darstellung

- **Eine Fläche je Kreuzung**: Umlauf am Außenrand über die Ränder der Zufahrten/Ausfahrten und
  die Eckausrundungen (heutiger Cluster-Umlauf in `buildJunction`, aber über alle Knoten der
  Kreuzung). Innere `area`-Stücke werden nicht als Straße gezeichnet.
- **Bypass** (`road`) wird als Fahrbahn mit Markierung gezeichnet; die Fläche zwischen ihm und der
  Kreuzung ist Insel.
- **Inseln** sind Löcher in der Fläche mit Bordstein (Formen: Tropfen, Dreieck, Mittelinselkopf);
  Ampelmasten und Schilder dürfen darauf stehen. `gaps.ts` füllt nur noch Lücken *zwischen*
  Kreuzungen.
- Haltlinien, Pfeile, Schilder, Ampeln nur an Zufahrten; Leitlinien für Linksabbieger über die
  ganze Fläche.

### 3.5 Regelung und Simulation

- **Ein Knoten im Spurnetz je Kreuzung.** Fahrbeziehung = ein Weg vom Haltpunkt der Zufahrt bis
  zur Ausfahrt, auch über innere Stücke und Bypässe (statt Teilwege + `mid` + `free`).
- **Regel je Fahrbeziehung**: aus der Zufahrt (Signalgruppe, Vorfahrt …); Bypass-Fahrbeziehung
  mit „Vorfahrt gewähren“ am Einmündungspunkt in die Ausfahrt.
- **Konflikte über die ganze Kreuzung** aus den vollständigen Wegen (wie heute je Knoten, nur
  größer) — damit auch die Phasen (`clash`) ohne zweite Wegesuche.
- **Ein Signalprogramm je Kreuzung**, Signalgruppen = Zufahrten (bzw. Fahrbeziehungen mit eigenem
  Pfeil). `project.sim.signals` wandert in `Junction.signal`.
- Später, nur wenn nötig: **innere Haltlinie** an einer Fahrbeziehung (zweistufige Kreuzungen mit
  echten Signalköpfen in der Mitte). Nicht automatisch.

### 3.6 Was der Nutzer bearbeitet

Auswahl einer Kreuzung (Klick in die Fläche) zeigt das Objekt, nicht seine Knoten:

| Griff / Befehl | Wirkung |
|---|---|
| Rand je Arm ziehen | wo die Kreuzung beginnt; Fläche und Ecken folgen |
| Haltlinie je Zufahrt ziehen | Abstand vor dem Rand (heute schon, aber vom Rand statt vom Teilknoten) |
| Insel: setzen, ziehen, Form, löschen | Tropfen / Dreieck / Mittelinselkopf, Masten wandern mit |
| „Freier Rechtsabbieger“ an einer Ecke | legt Bypass-Fahrbahn + Dreiecksinsel an, Regel „Vorfahrt gewähren“ |
| Regel je Zufahrt, Regelung der Kreuzung | wie heute im Inspektor |
| Fahrbeziehungen | Spurverbindungs-Editor über die ganze Kreuzung |
| Kreuzung verschieben / drehen | alle Knoten und inneren Stützpunkte |
| Knoten aufnehmen / herausnehmen, Kreuzung teilen | ersetzt „Anlage trennen/zusammenfassen“ und `anlage: solo/join` |
| Knoten ziehen | nur Geometrie — Zugehörigkeit bleibt, nichts springt |
| „Neu aus OSM bilden“ | Import-Erkennung für diese Kreuzung erneut |

## 4. Migration in kleinen Schritten

Jeder Schritt endet mit grünen Prüfständen (`scripts/all.sh`, geometry/control/sim/capacity,
E2E geometry/anlage/control/junction-editor) und eigenem Commit. Referenzstellen für Soll-Prüfungen:
Heslach (B 14 / Burgstallstraße), Böblinger Straße (Bahn), Universitätsstraße / B 14, eine
einfache Kreuzung, eine Richtungsfahrbahn-Kreuzung.

| # | Schritt | Prüfung |
|---|---|---|
| 0 | **Soll festhalten**: Heslach-Erwartungen als Test (1 Kreuzung, 3 Zufahrten, Haltlinien ±3 m an Ampeln bzw. am Mund, Bypass Nord→West mit Vorfahrt gewähren, Inseln an den Ecken). Anfangs als erwartete Fehlschläge in BASELINE. | control-test, geometry-shots |
| 1 | **Datenmodell**: `Net.junctions`, Schema 4, `migrate()` friert heutige Bereiche+Anlagen einmal ein; Operationen und Invarianten. Darstellung liest Zugehörigkeit aus dem Objekt statt `updateClusters`/`updateAnlagen`. Ergebnis bildgleich. | core-test, invariants, geometry/control unverändert |
| 2 | **Einstellungen an die Kreuzung**: `JunctionSettings`, Rollen, `stopAt`, Spurverbindungen, Signalplan ans Objekt; `clusterLead`/`clusterSettings`/`setClusterJunction` entfallen. Ziehen springt nicht mehr (`holdClusters` weg). | core-test, E2E junction-editor, anlage |
| 3 | **Ein Sim-Knoten je Kreuzung**: Fahrbeziehungen mit ganzem Weg, Konflikte über alles, Phasen aus den Wegen; `NodeDef.anlage`, `ConnDef.free`, `anlagen()` entfallen. | sim-test, sim-signals, capacity, control Heslach |
| 4 | **Rand, eine Fläche, Inseln**: Umlauf über alle Knoten, `inner: area/road`, Inseln als gespeicherte Löcher; `gaps.ts` nur zwischen Kreuzungen. | geometry-test (a)–(g), Bilder der Referenzstellen |
| 5 | **Zufahrten und Haltlinien vom Rand**, Bypass-Fahrbeziehung mit Vorfahrt gewähren. | control-test, sim-diag |
| 6 | **Import-Erkennung** (3.3) ersetzt das Einfrieren aus Schritt 1 für neue Übernahmen. | osm-test, control-test, alle Fixtures |
| 7 | **Editor**: Kreuzung wählen, Rand-/Insel-Griffe, freier Rechtsabbieger, Knoten aufnehmen/herausnehmen, teilen. | E2E junction-editor neu |
| 8 | **Aufräumen**: `CLUSTER_*`, `ANLAGE_*`, `anlage`-Schalter, Restheuristik in `render.ts`; Doku (SPURMODELL, SIMULATION) anpassen. | alles |

Schritte 1–3 ändern am Bild fast nichts, machen aber Editor und Simulation stabil. Sichtbar
realistischer wird es ab Schritt 4–5; Schritt 7 nimmt das Gefrickel aus dem Bearbeiten.

## 5. Offene Fragen an den Nutzer

1. Ist „eine Kreuzung = ein Objekt mit einer Regelung“ richtig, auch für sehr große Knoten
   (z. B. Charlottenplatz), oder sollen dort mehrere Kreuzungen mit Koordinierung bleiben?
2. Freie Rechtsabbieger: immer als Teil der Kreuzung (wie oben) oder als eigene kleine Einmündung?
3. Bestehende Projekte: einmal einfrieren (Schritt 1) genügt, oder sollen sie beim Öffnen neu aus
   OSM erkannt werden?
4. „Streetcraft Studio“: Link? Ich habe keine verlässliche Quelle gefunden.

## 6. Variante B: Fahrweg-Modell (Vorschlag des Nutzers)

Idee: Es gibt keine Kreuzungsfläche als Objekt, sondern nur die **Fahrwege**. Spurenden werden
verbunden („oben darf nach links und rechts“ = zwei Fahrwege), Fahrwege dürfen sich kreuzen und
lassen sich verschieben. Jede Spur ist eine eigene Einheit, die nur an der Nachbarspur „klebt“,
weil beide zu einer Fahrbahn gehören.

### 6.1 Wer arbeitet so

| Werkzeug | Modell | Bezug zur Idee |
|---|---|---|
| PTV Vissim (Standard der Mikrosimulation) | **Strecken** (eine Richtung, n Fahrstreifen) und **Verbindungen** (Fahrweg von Spur zu Spur, frei als Kurve gezogen). Kein Kreuzungsobjekt: wo sich Strecken/Verbindungen überlagern, entsteht automatisch eine **Konfliktfläche**, der man Vorrang gibt. Signalköpfe sitzen an einer Stelle auf einer Spur und gehören zu einer Signalgruppe einer Steuerung. Große Knoten werden üblich mit eigener Strecke je Zufahrt und einer Verbindung je Fahrbeziehung gebaut. | genau die Idee (ohne Flächen) |
| ASAM OpenDRIVE (Fahrsimulation) | Kreuzung = Menge von **Verbindungsstraßen** (connecting roads), je eine befahrbare Bahn von einer Zufahrtsspur zur Ausfahrt; fehlt eine Verbindung, gibt es keinen Weg. | Fahrwege sind die Kreuzung |
| MathWorks RoadRunner | Kreuzungen erzeugen **Maneuver Roads** automatisch nach Spurzuordnung; man prüft und korrigiert sie mit dem Maneuver-Werkzeug; Handarbeit bleibt bei Neuberechnung erhalten. Phasen der Ampel zeigen, welche Maneuver Roads fahren. | automatisch + von Hand korrigierbar |
| Lanelet2 (HD-Karten, KIT/FZI) | Jede Spur ist ein **Lanelet** mit linker und rechter Randlinie. Nachbarn **teilen sich eine Randlinie** (verschiebt man sie, ändern sich beide); Spurwechsel nur über gestrichelte Linie. In der Kreuzung liegen eigene Lanelets, Überschneidungen ergeben die Beziehung „conflicting“; Regeln (Ampel, Vorfahrt) hängen als eigene Objekte an Lanelets. | „jede Spur eigene Einheit, die klebt“ |
| SUMO netedit | Interne Spuren je Verbindung; ihre Form ist von Hand setzbar, folgt aber der Kreuzungsform, die auch die Haltlinien bestimmt — die Entwickler raten, eher die Kreuzungsform zu ändern. | Gegenbeispiel: Fläche zuerst, Fahrweg abgeleitet |
| A/B Street / osm2streets | Spuren als eigene Bänder aus OSM; Kreuzungsfläche = Überlappung der Straßen; Doppelfahrbahnen und „Hundebeine“ werden zu einer logischen Kreuzung zusammengelegt. | zeigt die OSM-Hürden |

Ergebnis: Die Idee entspricht dem, womit Fachleute große Kreuzungen simulieren (Vissim) und
HD-Karten bauen (Lanelet2, OpenDRIVE). SUMO geht wie Streetlab heute von der Kreuzungsfläche aus
und leitet die Fahrwege daraus ab.

### 6.2 Was das für Streetlab heißt

- **Simulation passt schon**: Das Spurnetz besteht bereits aus Spuren und Fahrwegen
  (`ConnDef.pts`), Konflikte werden aus sich kreuzenden Fahrwegen bestimmt. Heute werden die
  Fahrwege aber bei jedem Aufbau neu berechnet und sind nicht bearbeitbar. Im Fahrweg-Modell
  werden sie gespeichert und sind das, was man zeichnet.
- **„Was ist eine Kreuzung“ entfällt**: kein Bereich, keine Anlage, keine Schwellen. Es gibt
  Knoten, Spuren, Fahrwege. Als Gruppe bleibt nur die **Signalanlage** (welche Signalköpfe ein
  Programm teilen) — ausdrücklich, beim Import aus nahen OSM-Ampeln vorgeschlagen.
- **Haltlinie = Signalkopf bzw. Wartelinie auf einer Spur** an einer Stelle (aus der
  OSM-Ampel oder dem Schild), nicht Abstand von einem Knoten.
- **Vorrang ohne Ampel** je Konfliktpunkt zweier Fahrwege, vorbelegt aus Schildern und Straßenart.
- **Fläche wird abgeleitet**: Asphalt = Vereinigung der Spurbänder und Fahrwegbänder; kleine
  Zwickel werden zugefüllt, größere umschlossene Lücken werden Inseln (Prinzip von `gaps.ts`).
  Inseln stehen dann dort, wo kein Fahrweg fährt — wie in echt. Bordstein und Gehweg laufen um
  den Außenrand. Weil die Fläche aus denselben Bändern wie die Spuren entsteht, erscheint sie
  auch beim Herauszoomen zusammen mit den Spuren statt später.
- **Verbindungen passen** wird prüfbar und reparierbar: der Import legt Fahrwege einmal an
  (Spurpfeile `turn:lanes` durch die OSM-Maschen bis zur echten Ausfahrt geführt, statt an jedem
  Teilknoten neu gedeutet); falsche zieht man um, die Handarbeit bleibt.
- **Jede Spur frei verschiebbar** (Lanelet2-Stil) ist der teure Teil: Datenmodell, Zeichnen,
  Querschnitt, Gehwege und Import hängen heute am Straßenzug mit Querschnitt. Für die meisten
  Fälle genügt **„Spur lösen“**: ab einer Stelle läuft eine Spur (oder Spurgruppe) als eigene
  Fahrbahn weiter (Abbiegestreifen, freier Rechtsabbieger, getrennte Richtungsfahrbahn) und klebt
  davor an der Nachbarspur.

### 6.3 Empfehlung

**Ja, Fahrweg-Modell** statt Kreuzungsobjekt (Abschnitte 3–4). Es ist einfacher (Heuristik fällt
weg statt formalisiert zu werden), passt zur Simulation und zu dem, was man sehen und anfassen
will. Spuren als völlig freie Einheiten erst, wenn „Spur lösen“ nicht reicht.

Reihenfolge, jeweils mit Prüfstand:

| # | Schritt | Nutzen |
|---|---|---|
| B0 | Soll-Prüfung Heslach (vorhanden, `kreuzung-test`) bleibt Maßstab | — |
| B1 | **Verbindungen richtig**: Spurpfeile durch OSM-Maschen bis zur Ausfahrt führen, keine Kehren | wichtigster Punkt, in jedem Modell nötig |
| B2 | **Prototyp Fläche aus Fahrwegen** für Heslach (Bild, noch ohne Editor) | zeigt früh, ob es realistisch aussieht |
| B3 | Fahrwege speichern (automatisch/von Hand), Editor: Fahrweg ziehen, Spurenden verbinden, löschen | Gefrickel weg |
| B4 | Haltlinien/Signalköpfe und Wartelinien als Objekte auf Spuren, Signalanlage als Gruppe, Vorrang je Konfliktpunkt | Haltepunkte wie in echt |
| B5 | Darstellung: Asphalt aus Bändern, Inseln aus Lücken, Bordstein am Außenrand; Bereiche/Anlagen entfallen | Realismus, Zoom |
| B6 | „Spur lösen“ | einzelne Fahrbahn verschieben |

Schritt 1 aus Abschnitt 4 (Zugehörigkeit festhalten) wäre dann überflüssig.

### 6.4 Prototyp B2 (Heslach)

`node scripts/fahrweg-prototyp.mjs <bild.png>` erzeugt drei Bilder: heute | Fläche aus
Fahrwegen | dieselbe mit Fahrwegen und Konfliktpunkten (ohne Luftbild, Farben wie in der App).
Code: `src/fahrweg.ts` (noch nicht in der App verdrahtet).

- **Fahrwege** (`fahrwegeDurch`): je Zufahrt Tiefensuche über die inneren Kanten zu allen
  Ausfahrten, Kehren (> 150°) verworfen, Spuren nach den Pfeilen der Zufahrt, durchgehend bis zur
  Ausfahrtsspur, an jedem OSM-Knoten mit einem Bogen verbunden. Ergebnis Heslach genau nach Soll:
  N `W|O|O`, O `N|W|W`, W `O|O|N`, keine Kehre.
- **Fläche** (`bandRaster`): Spur- und Fahrwegbänder auf 6 cm gerastert und vereinigt, Kerben
  bis 1,2 m geschlossen (runde Inselköpfe mit Abstand zur Spitze), umschlossene Lücken unter 8 m²
  oder schmaler als 1,2 m werden Asphalt, größere Inseln (ab 40 m² grün). Heslach: fünf Inseln —
  die drei Eckdreiecke, Mittelinsel der B 14, Kopf der Burgstallstraßen-Mittelinsel.
- **Haltlinien** an den OSM-Ampeln auf dem jeweiligen Fahrweg (Nord jetzt hinter der Aufteilung),
  Wartelinien an Schildern, außer am Mast einer Ampel (bis 5 m). Abbiegepfeile aus den Fahrwegen.
- **Konfliktpunkte**: Kreuzen bzw. Zusammenführen von Fahrwegen verschiedener Zufahrten.
- **Linienführung** (zweite Runde): Rampen hängen in OSM in der Mitte der Hauptfahrbahn; der
  Fahrweg setzt erst an, wo die Rampe neben der anderen Fahrbahn liegt, und biegt in einem weiten
  Bogen ab (vorher zog der Rechtsabbieger Ost → Nord erst zur Mitte und kam der Geradeausspur bis
  0,4 m nahe). Geradeaus nimmt jede Spur die seitlich nächste der Folgekante; ein Versatz wird als
  S über das Achtfache gezogen; zuletzt gleitend geglättet (8 m).
- **Prüfung im Skript** vor jedem Bild: keine Kreuzung zwischen Fahrwegen derselben Zufahrt, keine
  Knicke (über 40° auf 4 m), Abstand der Fahrwege einer Zufahrt, Schlangenlinien. Stand: 0
  Kreuzungen, 0 Knicke; zwei Spuren derselben Fahrbeziehung auf schmaleren Rampen 2,4–2,6 m.
- **Dritte Runde** (Rückmeldung mit Markierungen im Bild):
  - *Gegenfahrbahn*: Der Import legt das Ende der Doppelfahrbahn Burgstallstraße mit dem
    Rampenknoten zusammen (osmdual) und D/H an der B 14 (< 8 m); Süd- und Nordrichtung laufen dort
    aufeinander zu. Prototyp: Fahrwege im Gegenverkehr weichen nach rechts aus, bis 3 m
    Mittelstreifen bleiben (so läuft die Mittelinsel bis zum Inselkopf). Eigentliche Lösung im
    Import (B1): Richtungsfahrbahnen nicht in einem Knoten enden lassen.
  - *Einfädeln am Treffpunkt*: Laufen zwei Fahrwege auf dieselbe Ausfahrtsspur, schwenkt der
    kurvigere am ersten Punkt ein, ab dem sie beisammen bleiben (West → Nord in Ost → Nord), statt
    eine Zusatzspur daneben zu bilden.
  - *Parallele Spuren*: mehrspurige Fahrbeziehungen werden in der Kreuzung aus einer Leitspur
    (Innenseite der Kurve) parallel versetzt — sie „kleben“ aneinander.
  - *Verziehungen*: Fahrwege reichen bis 45 m vor die Zufahrt (über Durchgangsknoten, nicht ins
    Bauwerk); an Querschnittswechseln wird von Spur zu Spur übergeblendet (1:8, 6–40 m), vor der
    Grenze, wenn Spuren dazukommen. Tunnel Ost: eine Spur weitet sich ohne Knick auf drei.
  - *Kurze Ausfahrt* (Westportal 3 m hinter dem Einfädeln): Spur gerade verlängert, Bogen
    gerechnet, am Portal abgeschnitten — kein Haken mehr.
  - Unter den Fahrwegen (2 m breiter) zeichnet die alte Darstellung ebenerdig nichts mehr; Spurlinien
    entstehen zwischen nebeneinander fahrenden Fahrwegen (vor der Haltlinie durchgezogen).
  - Prüfungen zusätzlich: Fahrweg auf der Gegenfahrbahn (nahezu entgegengesetzt, über 0,5 m
    Überdeckung) — 0; Abstand der Fahrwege einer Zufahrt ab dem Ende der Zufahrtsspur.
- Ein Versuch, Spuren über Querschnittswechsel automatisch am Rand auszurichten (Verziehung „neue
  Spur löst sich ab“), hat an der Zufahrt Ost einen Knick in die ganze Straße gebracht, weil OSM
  die Mittellinie beim Wechsel 1 → 2 → 3 Spuren nicht versetzt; verworfen. Die Aufweitung weitet
  sich daher beidseitig (wie OSM es hergibt), aber glatt.

Offen bzw. bewusst weggelassen: Fußgängerfurten, Ampelmasten, Sperrflächen an den Gabelungen,
Gehwege um die Ecken, Luftbild; die Mittelinsel der Burgstallstraße endet zu früh, weil die beiden
OSM-Richtungsfahrbahnen dort fast aneinanderliegen. Welche Knoten die Fahrwege überspannen, nimmt
der Prototyp noch aus der heutigen Anlage; im Modell entscheidet das der Import einmal (wie weit
die Spurpfeile reichen), danach nur noch der Nutzer.

Quellen: [Vissim-Konfliktflächen](https://cgi.ptvgroup.com/vision-help/VISSIM_2022_ENG/Content/5_Netzbearbeiten/Konfliktflaechen_modellieren.htm),
[TxDOT Vissim-Codierung](https://www.txdot.gov/manuals/des/tsp/chapter-13-microsimulation-analysis/13-4-base-model-development/13-4-5-basic-geometry---arterial-coding.html),
[OpenDRIVE Verbindungsstraßen](https://publications.pages.asam.net/standards/ASAM_OpenDRIVE/ASAM_OpenDRIVE_Specification/1.8.0/specification/12_junctions/12_04_connecting_roads.html),
[RoadRunner addAutomaticManeuvers](https://www.mathworks.com/help/driving/ref/junction.addautomaticmaneuvers.html),
[Lanelet2-Primitive](https://docs.ros.org/en/jazzy/p/lanelet2_core/doc/LaneletPrimitives.html),
[Lanelet2-Routing](https://docs.ros.org/en/jazzy/p/lanelet2_routing/),
[Lanelet2-Paper](https://www.mrt.kit.edu/z/publ/download/2018/Poggenhans2018Lanelet2.pdf),
[A/B Street Kreuzungsgeometrie](https://a-b-street.github.io/docs/tech/map/importing/geometry.html),
[osm2streets](https://github.com/a-b-street/osm2streets),
[SUMO-Liste zu Verbindungsformen](https://www.eclipse.org/lists/sumo-user/msg04000.html).

### 6.5 Editor in der App (Prototyp, Schritte B3/B4 klein)

Im Inspektor einer Kreuzung: Gruppe **„Fahrwege (Prototyp)“**.

- **Fahrwege zeichnen**: die Kreuzung (Anlage bzw. Bereich) wird aus ihren Fahrwegen gezeichnet
  (Fläche, Inseln, Spurlinien, Leitlinien, Pfeile, Halt-/Wartelinien, Schilder, Ampeln); andere
  Kreuzungen bleiben wie bisher. Beim Einschalten wird die Zugehörigkeit der Knoten festgehalten
  (`NetNode.kreuzung`/`flaeche`); Zufahrten werden bis an die Fahrwege zurückgeschnitten, Züge
  innen nicht gezeichnet.
- **Fahrweg wählen**: Klick auf eine Linie wählt die Fahrbeziehung; oben links öffnet sich das
  Fahrweg-Fenster. Darin: **Ziehen** als *Teilstück* (weicher Buckel, **Reichweite** in % der
  Länge) oder *Ganzes Stück* (das Stück in der Kreuzung verschiebt sich parallel, Enden bleiben),
  **Richtung** frei oder nur quer, Regelung, *Eigene Haltlinie*, Liste der Punkte mit Entfernen.
- **Ziehen**: Linie greifen (breite Greiffläche, Hand und oranger Punkt beim Überfahren; liegen
  Linien übereinander, gewinnt die gewählte). Die Linie folgt sofort; die Fläche wird nach kurzer
  Pause bzw. beim Loslassen neu gerechnet (beim Ziehen grob, danach fein), ein Rückgängig-Schritt
  je Zug. Ziehen nahe an einem Punkt ändert diesen (höchstens drei Punkte je Fahrbeziehung).
  **Punkt entfernen**: Rechtsklick, Doppelklick oder Punkt anklicken und Entf.
- **Regelung je Fahrbeziehung** (Inspektor oder Fenster): Ampel, Vorfahrt, Vorfahrt gewähren,
  Stopp, keine; ohne Angabe aus OSM bzw. den Einstellungen der Knoten. **Kreuzung ohne Ampel**:
  Ampeln gelten nicht.
- **Haltlinie je Zufahrt**: Fahrbeziehungen derselben Zufahrt mit derselben Regel teilen eine
  Haltlinie (gerade quer über ihre Spuren) und ein Schild bzw. eine Ampel am rechten Rand der
  Zufahrt (auch auf einer Insel). Schwarzer Punkt: entlang der rechten Spur ziehen. *Eigene
  Haltlinie* trennt eine Fahrbeziehung ab.
- Gespeichert in `JunctionSettings.fahrweg` (gleich an allen Knoten der Kreuzung): `on`,
  `noSignals`, `moves["Zufahrtsarm>Ausfahrtsarm"] = { bends: [{ at, dx, dy, reach, flat? }], rule,
  ownStop, stop }`, `stops["Zufahrtsarm#Regel"]` = Abstand der gemeinsamen Haltlinie vor dem Ende
  der Zufahrt (m).
- Nicht enthalten: Simulation (fährt noch auf dem alten Spurnetz), Fahrwege neu verbinden oder
  löschen, einzelne Spur einer Fahrbeziehung getrennt verschieben, automatische Umstellung aller
  Kreuzungen. Mittelstreifen, die nicht ringsum geschlossen sind, zeigen den Untergrund.
- Prüfungen: `node scripts/fahrweg-test.mjs` (ohne Browser), `PORT=… node scripts/e2e/run.mjs fahrweg`.
