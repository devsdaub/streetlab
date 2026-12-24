# Streetlab

Straßen im Browser neu gestalten — Querschnitte, Kreuzungen, Vorher/Nachher über Luftbild.

```
npm install
npm run dev        # http://localhost:5173
```

- Daten: Straßennetz mit Knoten-IDs und Straßenzügen als einzige Wahrheit (`src/core/net.ts`,
  siehe [docs/SPURMODELL.md](docs/SPURMODELL.md)); Straßen für Darstellung und Simulation werden
  daraus abgeleitet (`src/store.ts`)
- Geometrie: Streifen, Markierungen (`src/render.ts`, inkrementell), Knotenpunkte (`src/junction.ts`);
  nahe Knoten (Richtungsfahrbahnen, versetzte Einmündungen) werden ein Kreuzungsbereich mit einer
  Fläche, gemeinsamen Spurverbindungen und Einstellungen (`src/core/cluster.ts`)
- Speichern: mehrere Projekte im Browser, Projektdatei verknüpfen oder herunterladen
  (`.streetlab.json`, Format `src/core/format.ts`), Rückgängig je Objekt
- Export: PNG gekachelt bis 100 MP, SVG (1 Einheit = 1 m)
- Bestand übernehmen (Taste B): Bereich mit dem Lasso umfahren, Straßen aus OpenStreetMap mit Spuren, Abbiegepfeilen, Parken, Radwegen, Gehwegen, Bäumen, Ampeln und Kreisverkehren nachbauen (`src/osm.ts`, Prüfung: `node scripts/osm-test.mjs`). Beliebig große Bereiche: Laden in Kacheln (~500 m) mit Pausen und Spiegel-Servern, Zwischenspeicher je Kachel, Umrechnung im Hintergrund (`src/osmtiles.ts`, `src/osmworker.ts`); fertige Teile erscheinen sofort, Abbrechen behält sie (Prüfung: `node scripts/osm-tiles-test.mjs`)
- Fang beim Zeichnen: Verlängerung, 90°/45°, parallel/rechtwinklig zu Nachbarstraßen, exakter Anschluss am Schnittpunkt, Länge in ganzen Metern; Zielstraße wird blau umrandet; G schaltet an/aus, Alt kehrt um
- Kurve (K): Kreisbogen mit festem Radius, tangential aus dem Straßenende, Anzeige Länge · Radius · Winkel zur Zielstraße
- Abschnitt ziehen (A): entlang einer Straße ziehen, dort gilt der gewählte Querschnitt, Verziehungen entstehen automatisch (`src/brush.ts`)
- Kreisverkehr aufziehen (R): auf eine Kreuzung drücken und den Radius ziehen, unter 10 m Mini-Kreisel (`src/roundabout.ts`)
- Brücken und Tunnel: Bauwerk je Abschnitt mit Ebene (Brücke 1–3, Tunnel −1…−3, Überdachung) im Inspektor, beim Zeichnen (Hinweis: Gelände/Brücke/Tunnel) und beim Abschnitt-Ziehen; Straßen auf verschiedenen Ebenen kreuzen ohne Knoten, endet ein Bauwerk an einer Kreuzung, wird sie aufgelöst. Brücke mit Platte, Brüstung, Schlagschatten und Widerlagern über allem, Tunnel gedämpft darunter mit Portalen („Tunnel zeigen“), Fahrzeuge je Ebene, SUMO mit Höhen; OSM `bridge`, `tunnel`, `covered`, `layer` (siehe [docs/SPURMODELL.md](docs/SPURMODELL.md#bauwerke-brücken-und-tunnel))
- Messen (M): Strecken mit Teillängen, Klick auf den ersten Punkt misst die Fläche, rastet an Straßenenden ein (`src/measure.ts`)
- Straßennamen entlang der Straßen, gleiche Namen zusammengefasst; die Schrift entsteht im Browser (Distanzfeld-Glyphen über ein eigenes Protokoll, kein Schriftserver) (`src/labels.ts`, `src/fontglyphs.ts`)
- Tageszeit (Darstellung): Tag, Abend, Nacht oder automatisch nach der Simulationsuhr — Abdunklung, Straßenlaternen an den Rändern, Scheinwerfer und Rücklichter (`src/daylight.ts`, `src/simgl.ts`)
- 3D-Gebäude (Darstellung, standardmäßig aus): Vektorkacheln von OpenFreeMap mit Höhe, Schrägansicht, Drehen mit rechter Maustaste; ohne Schalter kein Abruf, PNG-Export bleibt Draufsicht (`src/buildings.ts`)
- Video aufnehmen (Export oder Palette): Karte als WebM, z. B. die Simulation im Zeitraffer; Laufzeit und Beenden in der Statusleiste (`src/recorder.ts`)
- Verkehrssimulation (Leertaste): Fahrten mit Ziel auf dem schnellsten Weg, Spurwechsel, Tagesgang mit Uhr, Mengen je Zufahrt, Zählwert-Import, Gebiete, Signalprogramme automatisch nach der Nachfrage oder fest mit Grüner Welle, Vorfahrt nach Rang mit Zeitlücken, Verkehrslage und Rückstau, Tausende Fahrzeuge im Web Worker — siehe [docs/SIMULATION.md](docs/SIMULATION.md)
- Oberfläche: Werkzeug-Dock unten mit Modus-Hinweis (`src/toolbar.ts`), Befehlspalette mit Ortssuche (Strg+K, `src/palette.ts`), Statusleiste mit Speicherzustand (Klick öffnet „Projekte“), Zählern, Zoom und Simulations-Uhrzeit (`src/statusbar.ts`), Projektbefehle in der Palette (Neu, Herunterladen, Hochladen, Verknüpfen, andere Projekte öffnen), Toasts (`src/toast.ts`), Einführung, Hell/Dunkel, einklappbare Seitenleiste (P) (`src/shell.ts`), Luftbild abdunkeln/entsättigen (`src/mapstyle.ts`), eigene Icons (`src/icons.ts`)

Als Container (Docker Desktop):

```
docker compose up -d --build   # http://localhost:8080
docker compose down
```

Jeder Push auf `main` baut per GitHub Action ([docker-publish.yml](.github/workflows/docker-publish.yml)) das Image `ghcr.io/devsdaub/streetlab` (Tags `latest` und Commit-Hash). Statt lokal zu bauen:

```
STREETLAB_IMAGE=ghcr.io/devsdaub/streetlab docker compose pull
STREETLAB_IMAGE=ghcr.io/devsdaub/streetlab docker compose up -d
```

Ohne Browser:

```
node scripts/core-test.mjs                     # Netz, Umschlüsselung, Rückgängig, Migration, Darstellung inkrementell = vollständig
node scripts/bench-net.mjs                     # 5.000 Straßenzüge: Laden < 2 s, Änderungen < 50 ms
node scripts/cluster-test.mjs                  # Kreuzungsbereiche aus mehreren Knoten: Fläche, Spurverbindungen, Spurnetz, Einstellungen
node scripts/levels-test.mjs                   # Brücken und Tunnel: Operationen, Kreuzen ohne Knoten, Format, Darstellung, Simulation, SUMO, OSM
```

Bedientests (deterministisch, `scripts/e2e/`): startet bei Bedarf selbst einen Dev-Server auf `PORT` (Standard 5180), neue Seite je Test (1400×900), fester Zufall, feste Uhrzeit, leerer Speicher, kein Hintergrund; Overpass antwortet aus `scripts/fixtures`, Ortssuche fest, Kacheln leer, jede andere Fremdanfrage und jeder Konsolenfehler lässt den Test scheitern:

```
node scripts/e2e/run.mjs                       # alle scripts/e2e/*.test.mjs
node scripts/e2e/run.mjs smoke --repeat 3      # Auswahl (Datei- oder Testname), dreimal: Endstände müssen gleich sein
PORT=5181 node scripts/e2e/run.mjs --grep kreuz --out <ordner>   # paralleler Lauf, Bilder bei Fehlern in <ordner>
```

Testfall: `test('Name', [{ project, storage, timeout }], async ({ page, app, expect }) => …)`. `app` zeichnet und zieht in Metern um die Mitte (`draw`, `drag`, `click`, `tool`, `undo`, `reload`), liest den Stand (`counts`, `nodes`, `corridors`, `project`), wartet auf Ruhe (`settled`: Bild gerechnet, Speichern fertig) und prüft Netz und Darstellung (`expectHealthy` = `checkNet` + `scripts/checks.mjs`); `expect(…).toBe/toEqual/…`, `expect.poll(fn)`.

Tests mit Edge (Dev-Server auf Port 5180 starten: `npx vite --port 5180`, anderer Port: `PORT=…`; anderer Browser: `BROWSER=chrome`). Kacheln, Schriften und Ortssuche leitet `scripts/offline.mjs` um:

```
node scripts/projects.mjs <ordner>             # Projekte, Speichern, Lesefehler, verknüpfte Datei
node scripts/shot.mjs all out.png [zoom x y]   # Kreuzungs-Testszenen
node scripts/interact.mjs <ordner>             # Bedienung + Export
node scripts/chain.mjs <ordner>                # Straßen aneinanderhängen, Kurven ziehen
node scripts/sections.mjs <ordner>             # Abschnitte + Abbiegespuren
node scripts/junction-editor.mjs <ordner>      # Kreuzungseditor (Spurverbindungen, Vorfahrt, Mini-Kreisel)
node scripts/mapedit.mjs <ordner>              # Bearbeiten direkt in der Karte
node scripts/bike.mjs <ordner>                 # Radwege an Kreuzungen und Übergängen verbinden
node scripts/ui-shots.mjs <ordner>             # Screenshots der Oberfläche
node scripts/ui-shell.mjs <ordner>             # Dock, Palette, Statusleiste, Vorlagen, Thema, Querschnitt, 1280 px
node scripts/snap.mjs <ordner>                 # Fangen an Straßenenden + Verziehung
node scripts/snap-guides.mjs <ordner>          # Richtungsfang beim Zeichnen, Fang-Schalter
node scripts/curve-tool.mjs <ordner>           # Kurven-Werkzeug
node scripts/section-brush.mjs <ordner>        # Abschnitt entlang einer Straße ziehen
node scripts/roundabout-tool.mjs <ordner>      # Kreisverkehr aufziehen
node scripts/cluster-ui.mjs <ordner>           # Kreuzungsbereich: Inspektor, Regelung, Spurverbindungen, Kreisverkehr
node scripts/levels.mjs <ordner>               # Brücken und Tunnel: Darstellung, Inspektor, Zeichnen, Fang, Auflösen, Export, Fahrzeuge
node scripts/osm-import.mjs <ordner>           # Bestand übernehmen (Lasso, Kacheln, Abbrechen, Fortsetzen, Zwischenspeicher)
node scripts/sim.mjs <ordner>                  # Simulation: Start, Zeitraffer, Umbau während der Fahrt
node scripts/sim-ui.mjs <ordner>               # Simulation: Uhr, Nachfrage, Zählwerte, Zufahrten, Signalprogramm, Grüne Welle
node scripts/sim-load.mjs <ordner>             # Simulation: 5.000 Fahrzeuge im Browser
PORT=5332 node scripts/perf.mjs                # Leistung großer Netze (2k–30k Straßenzüge), siehe docs/PERFORMANCE.md
node scripts/measure.mjs <ordner>              # Messen: Strecke, Fläche, Fang, Tasten, kein Eingriff ins Projekt
node scripts/labels.mjs <ordner>               # Straßennamen: Zusammenfassen, eigene Schrift, Schalter, Nachführen
node scripts/daylight.mjs <ordner>             # Tageszeit: Abdunklung, Laternen, Simulationsuhr, Scheinwerfer
node scripts/buildings.mjs <ordner>            # 3D-Gebäude mit erzeugten Vektorkacheln, Serverausfall, Export
node scripts/recorder.mjs <ordner>             # Videoaufnahme als WebM
```

Simulation ohne Browser:

```
node scripts/sim-test.mjs && node scripts/sim-diag.mjs
node scripts/sim-routing.mjs                   # Ziele, schnellster Weg, Spurwahl, Neuplanung
node scripts/sim-demand.mjs                    # Tagesgang, Mengen, Gebiete, Zählwert-Import
node scripts/sim-signals.mjs                   # Signalprogramme, Grüne Welle
node scripts/capacity-test.mjs                 # Leistungsfähigkeit von Ampel, Vorfahrt, Kreisel und Netz (HBS)
node scripts/sim-perf.mjs                      # Raster 16×16 mit 5.000 Fahrzeugen
```
