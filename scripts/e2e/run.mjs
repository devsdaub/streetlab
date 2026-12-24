// Bedientests ausführen: node scripts/e2e/run.mjs [auswahl…] [--repeat N] [--grep muster] [--out ordner] [--timeout ms]
// Auswahl = Teil eines Dateinamens (smoke) oder Testnamens. PORT wählt den Dev-Server (Standard 5180).
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, PORT, _registry, _setFile, closeBrowser, defaultOut, expect, fingerprint, loadChecks, openApp, slug, startServer } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  if (i < 0) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const repeat = Math.max(1, +opt('--repeat', 1));
const grep = opt('--grep', null);
const out = opt('--out', defaultOut());
const timeout = +opt('--timeout', 90000);
const picks = args.filter((a) => !a.startsWith('--'));

const dir = join(ROOT, 'scripts', 'e2e');
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort();

const fmt = (ms) => `${(ms / 1000).toFixed(1)} s`;
const msg = (e) => (e?.message ?? String(e)).split('\n')[0];

/** Zeitlimit; bei Ablauf wird die Seite geschlossen */
const limit = (p, ms, what, onTimeout) => {
  let timer;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise((_, rej) => {
      timer = setTimeout(() => {
        onTimeout?.();
        rej(new Error(`${what}: Zeitlimit ${fmt(ms)} überschritten`));
      }, ms);
    }),
  ]);
};

let server = null;
const stopAll = async () => {
  await closeBrowser().catch(() => {});
  await server?.stop();
};
process.on('SIGINT', async () => {
  await stopAll();
  process.exit(130);
});

async function runOne(tc) {
  const t0 = Date.now();
  let h = null;
  let error = null;
  let fp = null;
  let shot = null;
  let state = null;
  try {
    h = await limit(openApp(tc.name, tc.opts, out), 45000, 'Seite öffnen');
    const t = { page: h.page, app: h.app, expect, name: tc.name, out };
    await limit(Promise.resolve().then(() => tc.fn(t)), tc.opts.timeout ?? timeout, 'Test', () => h.close());
    await h.app.settled();
    if (h.net.unexpected.length) throw new Error(`unerwartete Netzanfragen: ${h.net.unexpected.slice(0, 3).join(' · ')}`);
    if (h.errors.length) throw new Error(h.errors.slice(0, 5).join(' · '));
    ({ hash: fp, state } = await fingerprint(h.app));
  } catch (e) {
    error = e;
    if (h) shot = await h.app.screenshot('fehler').catch(() => null);
  } finally {
    await h?.close();
  }
  return { ok: !error, error, fp, state, ms: Date.now() - t0, shot };
}

try {
  server = await startServer();
  console.log(`Server: ${server.started ? 'gestartet' : 'vorhanden'} auf Port ${PORT} · Ausgabe: ${out}`);
  await loadChecks();
  for (const f of files) {
    _setFile(f);
    await import(pathToFileURL(join(dir, f)).href);
  }
  let tests = _registry();
  if (picks.length) tests = tests.filter((t) => picks.some((p) => t.file.includes(p) || t.name.includes(p)));
  if (grep) tests = tests.filter((t) => new RegExp(grep, 'i').test(t.name));
  if (!tests.length) throw new Error('keine Tests ausgewählt');

  // Aufwärmen: Vite bündelt Abhängigkeiten beim ersten Laden (danach kein Neuladen mehr)
  for (let i = 0; i < 3; i++) {
    const before = server.log().length;
    const w = await openApp('aufwärmen', {}, out);
    const reloaded = w.errors.some((e) => e.includes('neu geladen'));
    await w.close();
    if (!reloaded && !/reloading|optimized dependencies changed/i.test(server.log().slice(before))) break;
  }

  /** je Test: Ergebnisse aller Durchläufe */
  const results = new Map(tests.map((t) => [t.name, []]));
  for (let r = 1; r <= repeat; r++) {
    for (const tc of tests) {
      const tag = repeat > 1 ? `[${r}/${repeat}] ` : '';
      if (tc.skip) {
        console.log(`--   ${tag}${tc.name} (übersprungen)`);
        continue;
      }
      const res = await runOne(tc);
      results.get(tc.name).push(res);
      if (res.ok) console.log(`ok   ${tag}${tc.name} (${fmt(res.ms)}) ${repeat > 1 ? res.fp : ''}`);
      else console.log(`FEHLER ${tag}${tc.name} (${fmt(res.ms)}): ${msg(res.error)}${res.shot ? `\n       Bild: ${res.shot}` : ''}`);
    }
  }

  let passed = 0;
  const failed = [];
  for (const tc of tests) {
    if (tc.skip) continue;
    const rs = results.get(tc.name);
    const bad = rs.find((x) => !x.ok);
    const fps = new Set(rs.map((x) => x.fp));
    if (bad) failed.push(`${tc.name}: ${msg(bad.error)}`);
    else if (fps.size > 1) {
      // Endstände zum Vergleichen ablegen
      mkdirSync(out, { recursive: true });
      rs.forEach((x, i) => writeFileSync(join(out, `${slug(tc.name)}-lauf${i + 1}.json`), x.state));
      failed.push(`${tc.name}: nicht deterministisch (${[...fps].join(', ')}), Endstände in ${out}`);
    }
    else passed++;
  }
  const skipped = tests.filter((t) => t.skip).length;
  console.log(`\n${passed} bestanden, ${failed.length} fehlgeschlagen${skipped ? `, ${skipped} übersprungen` : ''}${repeat > 1 ? ` (je ${repeat} Durchläufe)` : ''}`);
  for (const f of failed) console.log(`  ✗ ${f}`);
  await stopAll();
  process.exit(failed.length ? 1 : 0);
} catch (e) {
  console.error(`Abbruch: ${e?.stack ?? e}`);
  await stopAll();
  process.exit(2);
}
