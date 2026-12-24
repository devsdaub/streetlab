// Videoaufnahme: Start über Seitenleiste und Palette, Anzeige in der Statusleiste, WebM-Datei mit
// Simulation im Zeitraffer, Beenden per Klick, Browser ohne Aufnahme-Funktion.
// Aufruf: PORT=5180 node scripts/recorder.mjs <ausgabeordner>
import { readFileSync } from 'node:fs';
import { kit, ev } from './pagekit.mjs';
import { scenes, ll } from './scenes.mjs';
const out = process.argv[2] ?? '.';
const { check, open, done, browser } = await kit();

// Videokodierer einmal anwerfen: die allererste Aufnahme im Browser bleibt sonst ~2 s leer
{
  const warm = await browser.newPage();
  const n = await warm.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    document.body.append(c);
    const g = c.getContext('2d');
    const rec = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm' });
    let size = 0;
    rec.ondataavailable = (e) => (size += e.data.size);
    rec.start(250);
    for (let i = 0; i < 40 && !size; i++) {
      g.fillStyle = `hsl(${i * 9},70%,50%)`;
      g.fillRect(0, 0, 64, 64);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => ((rec.onstop = r), rec.stop()));
    return size;
  });
  console.log(`     Kodierer bereit (${n} Byte Probe)`);
  await warm.close();
}

const st = structuredClone(scenes.stress);
st.name = 'Aufnahme';
st.basemap = 'none';
st.view = { center: ll(120, -10), zoom: 17.8 };

// ---- 1. Browser ohne MediaRecorder: Hinweis statt Fehler -----------------------------------------------
let { page } = await open(st, { before: (p) => p.addInitScript(() => delete window.MediaRecorder) });
await page.click('#panel details[data-fold=export] summary');
await page.click('#panel [data-action=record]');
await page.waitForTimeout(200);
const warn = (await page.locator('.toast').allTextContents()).join(' | ');
check(/kann die Karte nicht als Video aufnehmen/.test(warn) && !(await ev(page, () => window.__streetlab.recorder.recording)), `ohne Aufnahme-Funktion: Hinweis (${warn})`);
await page.close();

// ---- 2. Aufnahme mit laufender Simulation ------------------------------------------------------------
({ page } = await open(st));
const rec = () => ev(page, () => window.__streetlab.recorder.recording);
await page.click('[data-action=sim-play]');
await page.click('[data-action=sim-speed] button[data-value="10"]');
await page.click('#panel details[data-fold=export] summary');
check((await page.locator('#panel [data-action=record]').textContent()) === 'Video aufnehmen', 'Knopf „Video aufnehmen“ unter Export');
await page.click('#panel [data-action=record]');
await page.waitForTimeout(300);
check(await rec(), 'Aufnahme läuft');
check(await page.locator('[data-status=rec]').isVisible(), 'Statusleiste zeigt die Aufnahme');
check((await page.locator('#panel [data-action=record]').textContent()) === 'Aufnahme beenden', 'Knopf wechselt zu „Aufnahme beenden“');
// Palette bietet nur Passendes an
await page.keyboard.press('Control+k');
await page.keyboard.type('aufnahme');
await page.waitForTimeout(100);
const offered = await page.locator('.pal-list [role=option], .pal-list .pal-item, .pal-list button').allTextContents();
await page.keyboard.press('Escape');
check(offered.some((t) => t.includes('Aufnahme beenden')) && !offered.some((t) => t.includes('Video aufnehmen')), `Palette während der Aufnahme: ${offered.filter((t) => /Aufnahme|Video/.test(t)).join(', ')}`);
// Karte bewegt sich, Fahrzeuge fahren
const t0 = Date.now();
for (let i = 0; i < 8; i++) {
  await ev(page, () => void window.__streetlab.map.panBy([12, 0], { duration: 0 }));
  await page.waitForTimeout(250);
}
console.log(`     Schwenken während der Aufnahme: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
const clockText = await page.locator('[data-status=rec]').textContent();
check(/Aufnahme0:0[1-9]/.test(clockText.replace(/\s/g, '')), `Laufzeit in der Statusleiste (${clockText})`);
const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.click('[data-status=rec]')]);
const file = `${out}/aufnahme.webm`;
await dl.saveAs(file);
const buf = readFileSync(file);
check(/^Aufnahme-\d{4}-\d{2}-\d{2}-\d{4}\.webm$/.test(dl.suggestedFilename()), `Dateiname ${dl.suggestedFilename()}`);
check(buf.length > 5000 && buf.readUInt32BE(0) === 0x1a45dfa3, `WebM-Datei (${(buf.length / 1024).toFixed(0)} KB, EBML-Kopf)`);
await page.waitForTimeout(300);
check(!(await rec()) && !(await page.locator('[data-status=rec]').isVisible()), 'beendet: Anzeige weg');
const toast = (await page.locator('.toast').allTextContents()).join(' | ');
check(/Video gespeichert/.test(toast), `Bestätigung (${toast.slice(0, 80)})`);
check((await page.locator('#panel [data-action=record]').textContent()) === 'Video aufnehmen', 'Knopf wieder „Video aufnehmen“');
// zweite Aufnahme über die Palette
await page.keyboard.press('Control+k');
await page.keyboard.type('video aufnehmen');
await page.keyboard.press('Enter');
await page.waitForTimeout(300);
check(await rec(), 'Palette startet die Aufnahme');
await ev(page, () => void window.__streetlab.map.panBy([20, 0], { duration: 0 }));
await page.waitForTimeout(1200);
const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), ev(page, () => window.__streetlab.recorder.stop())]);
check(/\.webm$/.test(dl2.suggestedFilename()), 'zweite Aufnahme gespeichert');
await done();
