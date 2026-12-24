/** Rohdaten je Kachel zwischenspeichern (IndexedDB, 30 Tage) */
const DB = 'streetlab-osm';
const STORE = 'tiles';
const MAX_AGE = 30 * 24 * 3600 * 1000;

let db: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      // Datenbank wird gelöscht: Verbindung freigeben
      req.result.onversionchange = () => (req.result.close(), (db = null));
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  // fehlgeschlagen: später neu versuchen
  db.catch(() => (db = null));
  return db;
}

type Entry = { at: number; text: string };

export async function cachedTile(key: string): Promise<string | undefined> {
  try {
    const d = await open();
    const e = await new Promise<Entry | undefined>((resolve, reject) => {
      const req = d.transaction(STORE).objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result as Entry | undefined);
      req.onerror = () => reject(req.error);
    });
    return e && Date.now() - e.at < MAX_AGE ? e.text : undefined;
  } catch {
    return undefined;
  }
}

export async function cacheTile(key: string, text: string): Promise<void> {
  try {
    const d = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = d.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ at: Date.now(), text } satisfies Entry, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    // Speicher voll: Import geht weiter
    console.warn('Kachel nicht zwischengespeichert', e);
  }
}
