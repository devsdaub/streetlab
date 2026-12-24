/** Video der Karte aufnehmen (WebM), z. B. die Simulation im Zeitraffer. */
import type { Map as MapLibre } from 'maplibre-gl';

// VP8 zuerst: VP9 belastet den Rechner beim Aufnehmen spürbar
const TYPES = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
/** längste Aufnahme */
const MAX_MS = 10 * 60 * 1000;

export class Recorder {
  private rec: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private tick = 0;
  private limit = 0;
  private done: ((b: Blob | null) => void) | null = null;
  /** Dateiname ohne Endung (gesetzt vom Aufrufer) */
  fileName = () => 'streetlab';
  /** Sekunden seit Start, null = keine Aufnahme */
  onTick: (seconds: number | null) => void = () => {};
  /** fertige Datei (Standard: herunterladen) */
  onSave = (blob: Blob, name: string) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };

  constructor(private map: MapLibre) {}

  static get supported() {
    return typeof MediaRecorder !== 'undefined' && typeof HTMLCanvasElement.prototype.captureStream === 'function';
  }

  get recording() {
    return !!this.rec;
  }

  start(): boolean {
    if (this.rec || !Recorder.supported) return false;
    const type = TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const stream = this.map.getCanvas().captureStream(30);
    const rec = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: 6_000_000 });
    this.chunks = [];
    rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    rec.onstop = () => {
      for (const t of stream.getTracks()) t.stop();
      const blob = this.chunks.length ? new Blob(this.chunks, { type: 'video/webm' }) : null;
      this.chunks = [];
      if (blob) this.onSave(blob, `${this.fileName()}-${stamp()}.webm`);
      this.done?.(blob);
      this.done = null;
    };
    rec.start(1000);
    this.rec = rec;
    this.startedAt = performance.now();
    // ruhende Karte zeichnet nicht: ein Bild anstoßen
    this.map.triggerRepaint();
    this.tick = window.setInterval(() => this.onTick((performance.now() - this.startedAt) / 1000), 500);
    this.limit = window.setTimeout(() => void this.stop(), MAX_MS);
    this.onTick(0);
    return true;
  }

  /** beenden und speichern; liefert die Datei */
  stop(): Promise<Blob | null> {
    const rec = this.rec;
    if (!rec) return Promise.resolve(null);
    this.rec = null;
    clearInterval(this.tick);
    clearTimeout(this.limit);
    this.onTick(null);
    return new Promise((resolve) => {
      this.done = resolve;
      rec.stop();
    });
  }
}

const stamp = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
};
