/** Overpass-Abfragen: nacheinander, bei Überlast warten, sonst Spiegel-Server */
import { overpassQuery, type BBox, type OsmData } from './osm';

const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
/** Mindestabstand zwischen zwei Abfragen (ms) */
const GAP = 1000;
const MAX_TRIES = 6;

let nextAt = 0;
/** Wartezeiten verkürzt (nur Bedientests) */
const scale = () => ((globalThis as { __streetlab?: { fastOverpass?: boolean } }).__streetlab?.fastOverpass ? 0.02 : 1);
/** zuletzt funktionierender Server */
let preferred = 0;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('abgebrochen', 'AbortError'));
    const t = setTimeout(() => (signal?.removeEventListener('abort', stop), resolve()), ms);
    const stop = () => (clearTimeout(t), reject(new DOMException('abgebrochen', 'AbortError')));
    signal?.addEventListener('abort', stop, { once: true });
  });

export interface FetchStatus {
  /** Hinweis für die Anzeige */
  note: string;
}

/** Rohdaten (JSON-Text) für ein Rechteck holen */
export async function fetchOverpass(bbox: BBox, signal?: AbortSignal, onStatus?: (s: FetchStatus) => void): Promise<string> {
  let last: unknown = new Error('kein Overpass-Server erreichbar');
  let server = preferred;
  const hostOf = (i: number) => new URL(SERVERS[i % SERVERS.length]).host;
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const wait = nextAt - Date.now();
    if (wait > 0) await sleep(wait, signal);
    const host = hostOf(server);
    let retryIn = 0;
    try {
      const res = await fetch(SERVERS[server], { method: 'POST', body: new URLSearchParams({ data: overpassQuery(bbox) }), signal });
      nextAt = Date.now() + GAP * scale();
      if (res.ok) {
        const text = await res.text();
        // abgebrochene Abfrage: Status 200 mit Hinweis
        const remark = /"remark"\s*:\s*"([^"]*)"/.exec(text.slice(-2000))?.[1];
        if (remark && /runtime error|timed out|out of memory/i.test(remark)) throw new Error(`${host}: ${remark}`);
        JSON.parse(text) as OsmData;
        preferred = server;
        return text;
      }
      if (res.status === 429) {
        // zu viele Abfragen: warten wie verlangt
        retryIn = (Number(res.headers.get('Retry-After')) || 5 * 2 ** Math.min(attempt, 3)) * 1000;
        onStatus?.({ note: `Server ausgelastet, neuer Versuch in ${Math.round(retryIn / 1000)} s` });
      } else {
        // Zeitüberschreitung oder Ausfall: nächster Spiegel
        server = (server + 1) % SERVERS.length;
        retryIn = 2000 * (attempt + 1);
        onStatus?.({ note: `${host} antwortet nicht (HTTP ${res.status}), versuche ${hostOf(server)}` });
      }
      last = new Error(`${host}: HTTP ${res.status}`);
    } catch (e) {
      if (signal?.aborted) throw e;
      nextAt = Date.now() + GAP * scale();
      last = e;
      server = (server + 1) % SERVERS.length;
      retryIn = 2000 * (attempt + 1);
      onStatus?.({ note: `${host} nicht erreichbar, versuche ${hostOf(server)}` });
    }
    await sleep(retryIn * scale(), signal);
  }
  throw last;
}
