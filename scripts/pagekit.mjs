// Gemeinsame Helfer für Bedientests: Browser, Prüfzähler, Seite mit Projekt öffnen, Kartenpunkte.
import { chromium } from 'playwright-core';
import { offline } from './offline.mjs';

export const URL_ = `http://localhost:${process.env.PORT ?? 5180}/`;

export async function kit() {
  const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'msedge', headless: true });
  let failed = 0;
  const errors = [];
  const check = (ok, what) => (ok ? console.log(`ok   ${what}`) : (failed++, console.log(`FEHLER ${what}`)));

  /** Seite mit Projekt öffnen; Speicher nur beim ersten Laden leeren. `storage`: weitere localStorage-Werte */
  async function open(project, { viewport = { width: 1440, height: 900 }, storage = {}, places = [], before } = {}) {
    const page = await browser.newPage({ viewport, acceptDownloads: true });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(`Konsole: ${m.text()}`));
    page.on('dialog', (d) => {
      errors.push(`Dialog: ${d.message()}`);
      d.dismiss();
    });
    const searches = await offline(page, { places });
    if (before) await before(page);
    await page.addInitScript(
      ([p, st]) => {
        if (sessionStorage.getItem('init')) return;
        sessionStorage.setItem('init', '1');
        localStorage.clear();
        indexedDB.deleteDatabase('streetlab');
        localStorage.setItem('streetlab.project.v1', JSON.stringify(p));
        localStorage.setItem('streetlab.intro', 'off');
        for (const [k, v] of Object.entries(st)) localStorage.setItem(k, v);
      },
      [project, storage],
    );
    await page.goto(URL_);
    await page.waitForFunction(() => window.__streetlab?.daylight);
    await page.waitForTimeout(700);
    return { page, searches };
  }

  async function done() {
    check(!errors.length, `keine Fehler im Browser${errors.length ? ': ' + errors.join(' · ') : ''}`);
    // nach einem Download meldet Playwright beim Schließen einen verwaisten Seitenzustand
    process.on('unhandledRejection', (e) => {
      if (e?.name !== 'TargetClosedError') throw e;
    });
    await browser.close();
    console.log(failed ? `${failed} Prüfungen fehlgeschlagen` : 'alle Prüfungen ok');
    process.exit(failed ? 1 : 0);
  }

  return { browser, check, open, done, errors };
}

export const ev = (page, fn, arg) => page.evaluate(fn, arg);

/** Bildschirmpunkt (Seite) eines Kartenpunkts */
export const px = (page, q) =>
  ev(page, (q) => {
    const s = window.__streetlab.map.project(q);
    const r = document.getElementById('map').getBoundingClientRect();
    return { x: s.x + r.left, y: s.y + r.top };
  }, q);

/** Karte ruht (alle Kacheln und Quellen geladen) */
export const idle = (page, ms = 8000) =>
  ev(page, (ms) => new Promise((res) => {
    const m = window.__streetlab.map;
    const t = setTimeout(() => res(false), ms);
    if (m.loaded() && !m.isMoving()) {
      m.once('idle', () => (clearTimeout(t), res(true)));
      m.triggerRepaint();
    } else m.once('idle', () => (clearTimeout(t), res(true)));
  }), ms);

/** mittlere Helligkeit (0…255) eines Bildausschnitts der Karte */
export const brightness = (page, x, y, w = 40, h = 40) =>
  ev(page, ([x, y, w, h]) => new Promise((res) => {
    const m = window.__streetlab.map;
    m.once('render', () => {
      const c = m.getCanvas();
      const k = c.width / c.clientWidth;
      const tmp = document.createElement('canvas');
      tmp.width = w;
      tmp.height = h;
      const g = tmp.getContext('2d');
      g.drawImage(c, x * k, y * k, w * k, h * k, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let s = 0;
      for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
      res(s / (d.length / 4));
    });
    m.triggerRepaint();
  }), [x, y, w, h]);
