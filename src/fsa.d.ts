// File System Access API (Chromium) — nicht in lib.dom enthalten
interface FilePickerType {
  description?: string;
  accept: Record<string, string[]>;
}
interface Window {
  showSaveFilePicker?: (opts?: { suggestedName?: string; types?: FilePickerType[] }) => Promise<FileSystemFileHandle>;
  showOpenFilePicker?: (opts?: { multiple?: boolean; types?: FilePickerType[] }) => Promise<FileSystemFileHandle[]>;
}
interface FileSystemHandle {
  queryPermission?: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
}
