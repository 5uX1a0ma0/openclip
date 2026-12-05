import type { ClipEntry } from './types';

export type DownloadMode = 'browser' | 'local';
export const downloadModeStorageKey = 'openlist-clipboard.download-mode.v1';
export const preparedFileTTL = 60_000;

export function loadDownloadMode(): DownloadMode {
  try { return localStorage.getItem(downloadModeStorageKey) === 'local' ? 'local' : 'browser'; }
  catch { return 'browser'; }
}

export function storeDownloadMode(mode: DownloadMode) {
  try { localStorage.setItem(downloadModeStorageKey, mode); }
  catch { /* Keep the preference for this page when storage is unavailable. */ }
}

export type FileShareNavigator = Partial<Pick<Navigator, 'canShare' | 'share'>>;

export function fileShareAvailable(nav: FileShareNavigator = navigator): boolean {
  return globalThis.isSecureContext !== false && typeof nav.canShare === 'function' && typeof nav.share === 'function';
}

export function canShareFile(file: File, nav: FileShareNavigator = navigator): boolean {
  if (!fileShareAvailable(nav)) return false;
  try { return nav.canShare!({ files: [file] }); }
  catch { return false; }
}

export type PreparedDownload = {
  file: File;
  url: string;
  start: () => void;
  release: () => void;
};

// The same verified file backs the automatic download, real retry link and share.
export function prepareDownload(clip: ClipEntry, blob: Blob, onReleased: () => void): PreparedDownload {
  const file = new File([blob], clip.name || `${clip.id}.bin`, { type: clip.mime || 'application/octet-stream' });
  const url = URL.createObjectURL(file);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    URL.revokeObjectURL(url);
    onReleased();
  };
  const timer = setTimeout(release, preparedFileTTL);
  return {
    file, url, release,
    start() {
      if (released) return;
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = file.name;
      document.body.append(anchor);
      try { anchor.click(); }
      finally { anchor.remove(); }
    }
  };
}

export function savePickerFailure(error?: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (!error) return '当前浏览器不支持选择本地保存位置';
  if (name === 'AbortError') return '已取消选择保存位置';
  if (name === 'NotAllowedError' || name === 'SecurityError') return '浏览器拒绝本次保存权限，请重新选择或改用浏览器下载';
  return '无法打开本地保存位置，请改用浏览器下载';
}
