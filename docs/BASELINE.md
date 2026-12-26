# Basislinie: bekannte Fehlschläge der Bedientests

Stand: feat/neubau-integration nach dem Merge von feat/neubau (4d77a23) und der Reparatur von
`scripts/e2e/lib.mjs` (`expectHealthy` prüft die Darstellungsregeln, `jump` gibt nichts zurück,
Seed je Ladevorgang). Lauf: `PORT=5400 node scripts/e2e/run.mjs` (ein Durchlauf, 25.12.2026).

**Ergebnis: 666 bestanden, 58 fehlgeschlagen.**

Vergleich: „neubau“ = derselbe Test auf feat/neubau mit repariertem Gerüst, „Integration“ =
auf 07ba8bf (vor dem Merge) mit den Tests aus feat/neubau. Die r1-Tests stammen aus der
Erkundung (a2e65d0) und halten gefundene App-Fehler fest; sie schlugen schon vor dem Merge fehl.

## 1. Darstellungsregel verletzt (erst durch die Gerüst-Reparatur sichtbar) — 1

| Test | Regel | Fixture |
|---|---|---|
| Kreuzen durch einen vorhandenen Knoten: kein doppelter Knoten (draw-roads) | `stopline auf sidewalk` (2×) | gezeichnete Straße quer durch einen Knoten; auch auf neubau rot |

Sonst keine verdeckten Darstellungsfehler: die übrigen `expectHealthy`-Aufrufe sind grün.

## 2. Zug unterbrechen (drag-interrupt-r1) — 12

- Seitenfehler mitten im Zug (`Cannot set properties of undefined (setting 'pos')` bzw.
  `reading 'shape'`): Strg+Z vor der ersten Bewegung, Entf im Endpunkt-Zug, Entf im
  Stützpunkt-Zug — 3
- R bzw. M im Endpunkt-Zug: Zug läuft weiter, das Ende folgt der Maus aber nicht — 2
- Fokusverlust beendet Knoten-, Straßen- und Breiten-Zug nicht (Cursor bleibt) — 3
- Simulation übernimmt das gezogene Netz nicht (Leertaste im Zug; Knoten, Straße, Breite ziehen
  bei laufender Simulation: kein Neuaufbau binnen 10 s) — 4

## 3. Projektwechsel bei aktivem Werkzeug (project-switch-active-tool-r1) — 9

- Entwurf (Zeichnen/Kurve) bleibt nach Wechsel per Palette oder „Neues Projekt“ — 4
- Entwurf bleibt nach Hochladen bei aktivem Zeichnen/Kurve — 2
- Kartenfenster (Knotenpunkt, Verziehung) bleibt nach dem Wechsel offen — 2
- OSM-Import läuft weiter: Fortschritt, Kachelraster und Lasso im neuen Projekt — 1

## 4. Mehrere Tabs und Notkopie (multi-tab-r1) — 7

Zwei Tabs mit demselben Projekt, Anlegen/Umbenennen/Löschen in Tab A, gelöschtes Projekt in B,
Notkopien aus zwei bzw. veralteten Tabs: Liste, Stand oder Notkopie nicht konsistent.

## 5. Simulation während der Bearbeitung (sim-while-editing-r1) — 7

- Klick auf einen Zufahrtspunkt öffnet bei Zeichnen, Messen, Abschnitt ziehen den
  Zufahrts-Editor — 3
- Mauszeiger über dem Zufahrtspunkt „pointer“ statt Fadenkreuz (Zeichnen, Kurve, Messen) — 3
- Zufahrts-Editor zeigt nach Löschen und Rückgängig die gelöschte Zufahrt — 1

## 6. Kartenbedienung (map-navigation-r1) — 5

Englische Tooltips der Kartenknöpfe; 90°-Fang bei geneigter Karte (88,3°); Kompass setzt die
Neigung nicht zurück; Shift+Klick im Zeichenmodus löst Box-Zoom aus; Mausrad verschiebt
Lassopunkte.

## 7. Simulationsregeln (sim-rules-r1) — 5

- Rechts vor links: nur 5 von 13 Paaren „von rechts zuerst“ (erwartet ≥ 90 %)
- Busstreifen: auch Pkw fahren darauf
- Linksabbiegestreifen: 2 Überlappungen
- Zweistreifiger Kreisel: innerer Kreisstreifen kaum genutzt (6 % statt ≥ 15 %)
- Einbahnstraße: Momentaufnahme nach 120 s zeigt kein Fahrzeug auf dem Abschnitt (im Zwilling
  fahren alle richtig). Auf neubau und Integration grün; bei rund 300 Kfz/h ist ein leerer
  Abschnitt Zufall — Test prüft nur ein einziges Bild.

## 8. Schrägansicht (pitched-view-r1) — 3

90°-Fang in gedrehter 3D-Ansicht (87,3°); Klick wählt den Nachbarstreifen; PNG-Export aus der
Schrägansicht um wenige Pixel verzerrt (auch auf der Integration vor dem Merge, auf neubau grün).

## 9. Kreuzungstopologie und Kreisel (junction-topology-r1, roundabout-combos-r1) — 5

- Arme: verwaiste Spurverbindungen nach Löschen bzw. Alt-Ziehen; Rolle „Stopp“ folgt dem Arm
  nicht, wenn eine neue Straße ihn kreuzt — 3
- Kreisel: Zeichnen endet im Kreisring ohne Anschluss an die Mitte; gerade Straße quert den
  Kreisel ohne Knoten — 2

## 10. Bauwerke bearbeiten (structures-editing-r1) — 2

Stützpunkt einfügen bzw. entfernen auf einer Brücke verschiebt die Bauwerksgrenzen um 1,5–1,7 m.

## 11. Erkundung (explore) — 2, nur nach dem Merge

- Kreisel auf übernommener Doppelkreuzung (Büchsen-/Breitscheidstraße): Lücke in der
  Kreisfahrbahn bei (−30, 82)…(−33, 78). Auf neubau grün, auf der Integration fehlt die
  Funktion. Ursache offen (abweichender Import bzw. Render-Pfad der Integration).
- Stuttgart-Netz nach einer Stunde: Durchsatz und Tempo erfüllt, aber 287 Fahrzeuge warten an
  den Zufahrten (Grenze 100). Vor dem Merge Stillstand (Durchsatz 72 Kfz/h), auf neubau grün;
  die Integration rechnet mit höherer Nachfrage nach Straßenart.

## 12. Kreuzungskonzept: Soll Heslach und Verbindungen (kreuzung-test) — 14 offen

`node scripts/kreuzung-test.mjs` (Schritt 0 aus `docs/KREUZUNGSKONZEPT.md`, 26.12.2026). „ist“ muss
halten, „soll“ ist das Ziel des Umbaus.

- **Verbindungen Heslach** (wichtigster Punkt): Nord erreicht Ost nicht (die Pfeile `left|left`
  der Burgstallstraße werden am Teilknoten als Kehre nach Nord gedeutet), Kehren W→W, E→E, N→N,
  Streifen nicht nach `turn:lanes` (Soll je Zufahrt von rechts: N `W|E|E`, E `N|W|W`, W `E|E|N`).
  In 10 min fährt niemand Nord → Ost oder West → Nord.
- Haltlinie Nord 19,9 m vor der Ampel 1126219027 (an der Aufteilung statt hinter ihr).
- Freie Rechtsabbieger Nord → West und Ost → Nord ohne Wartelinie am Schild.
- Fünf Teilflächen statt einer; Insel Süd (Rampe West → Nord) fehlt.
- Verbindungen an Ausschnitten: Vaihingen 2, Stuttgart Mitte 11 Ausfahrtsspuren ohne Zufahrt,
  Stuttgart Mitte 2 Zufahrtsspuren ohne Verbindung.
