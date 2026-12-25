# Daten

## svz-bw-2024.csv

Straßenverkehrszählung Baden-Württemberg 2024 (SVZ): Zählstellen der Autobahnen, Bundes-,
Landes- und Kreisstraßen mit DTV 2024 und Schwerverkehr (DTVSV).

- Quelle: MobiData BW, „Karte der Straßenverkehrszählung“,
  https://mobidata-bw.de/vm/Karte_Strassenverkehrszaehlung_BW/SVZ-Zaehlstellen_2026-06-26_augmented_SVZ2024.csv
- Lizenz: Datenlizenz Deutschland – Namensnennung – Version 2.0 (dl-de/by-2-0),
  https://www.govdata.de/dl-de/by-2-0
- Stand: 26.06.2026, unverändert übernommen (UTF-8, Komma, Anführungszeichen mit Zeilenumbrüchen).
- Spalten: svznr, zstart (TM/MZ/DZ), klasse (A/B/L/K), nummer, gpsx1, gpsy1 (WGS84), RI, RII
  (Abschnitt von/nach), DTV2024, DTVSV.

Gemeindestraßen und Ortsdurchfahrten in Stadtkreisen (z. B. Stuttgart) sind nicht enthalten.

## stuttgart-grenze.geojson

Stadtgrenze Stuttgart (Stadtkreis) als Polygon: OSM-Relation 62375 (`boundary=administrative`,
`admin_level=6`), ein Ring, mit Douglas-Peucker (20 m) auf 481 Punkte vereinfacht.

- Quelle: © OpenStreetMap-Mitwirkende, https://www.openstreetmap.org/relation/62375
- Lizenz: Open Database License (ODbL), https://opendatacommons.org/licenses/odbl/
- Stand: 25.12.2026 (Overpass-Abruf). Begrenzt den OSM-Import auf das Stadtgebiet.
