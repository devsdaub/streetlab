/**
 * Projekte im Browser (IndexedDB): Verzeichnis, Projektstände als JSON und verknüpfte Dateien.
 * Schlüssel: `lib:index` (Verzeichnis), `doc:<id>` (Projekt), `fh:<id>` (Datei-Handle).
 */
import { idbDelete, idbGet, idbSet } from './idb';
import { uid } from './model';

export interface ProjectMeta {
  id: string;
  name: string;
  /** zuletzt gespeichert (ms seit 1970) */
  updated: number;
  bytes?: number;
  /** Name der verknüpften Datei */
  file?: string;
}

interface Index {
  current: string | null;
  projects: ProjectMeta[];
  /** alter Einzelstand schon übernommen */
  legacyDone?: boolean;
}

/** Schlüssel des früheren Einzelprojekts (IndexedDB und localStorage) */
export const LEGACY_KEY = 'streetlab.project.v1';

export class Library {
  private constructor(private index: Index) {}

  /** Verzeichnis lesen; wirft, wenn der Speicher nicht lesbar ist */
  static async open(): Promise<Library> {
    const idx = await idbGet<Index>('lib:index');
    return new Library(idx && Array.isArray(idx.projects) ? idx : { current: null, projects: [] });
  }

  get current() {
    return this.index.current;
  }

  get legacyDone() {
    return !!this.index.legacyDone;
  }

  list(): ProjectMeta[] {
    return this.index.projects.slice().sort((a, b) => b.updated - a.updated);
  }

  meta(id: string) {
    return this.index.projects.find((p) => p.id === id);
  }

  private save() {
    return idbSet('lib:index', structuredClone(this.index));
  }

  async readDoc(id: string): Promise<unknown> {
    return idbGet<unknown>(`doc:${id}`);
  }

  async readLegacy(): Promise<unknown> {
    return idbGet<unknown>(LEGACY_KEY);
  }

  async markLegacyDone() {
    this.index.legacyDone = true;
    await this.save();
  }

  /** Projektstand schreiben und Verzeichnis nachführen */
  async writeDoc(id: string, json: string, name: string) {
    await idbSet(`doc:${id}`, json);
    const m = this.meta(id);
    if (m) Object.assign(m, { name, updated: Date.now(), bytes: json.length });
    else this.index.projects.push({ id, name, updated: Date.now(), bytes: json.length });
    await this.save();
  }

  async create(name: string, json: string): Promise<ProjectMeta> {
    const id = uid();
    await this.writeDoc(id, json, name);
    return this.meta(id)!;
  }

  async setCurrent(id: string | null) {
    this.index.current = id;
    await this.save();
  }

  async rename(id: string, name: string) {
    const m = this.meta(id);
    if (!m) return;
    m.name = name;
    await this.save();
  }

  async setFileName(id: string, file: string | undefined) {
    const m = this.meta(id);
    if (!m) return;
    if (file) m.file = file;
    else delete m.file;
    await this.save();
  }

  /** endgültig löschen (Projektstand, Datei-Verknüpfung, Eintrag) */
  async remove(id: string) {
    await idbDelete(`doc:${id}`);
    await idbDelete(`fh:${id}`).catch(() => {});
    this.index.projects = this.index.projects.filter((p) => p.id !== id);
    if (this.index.current === id) this.index.current = null;
    await this.save();
  }

  async getHandle(id: string): Promise<FileSystemFileHandle | undefined> {
    try {
      return await idbGet<FileSystemFileHandle>(`fh:${id}`);
    } catch {
      return undefined;
    }
  }

  async setHandle(id: string, handle: FileSystemFileHandle | null) {
    if (handle) await idbSet(`fh:${id}`, handle);
    else await idbDelete(`fh:${id}`);
    await this.setFileName(id, handle?.name);
  }
}
