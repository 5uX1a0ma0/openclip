// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canShareFile, downloadModeStorageKey, fileShareAvailable, loadDownloadMode, prepareDownload, preparedFileTTL, savePickerFailure, storeDownloadMode } from './file_delivery';
import type { ClipEntry } from './types';

const clip = { id: 'file', name: '原始文件.zip', mime: 'application/zip' } as ClipEntry;
beforeEach(() => localStorage.clear());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

describe('download preferences', () => {
  it.each([null, '', 'invalid', 'browser'])('defaults to browser for %s', value => {
    if (value !== null) localStorage.setItem(downloadModeStorageKey, value);
    expect(loadDownloadMode()).toBe('browser');
  });
  it('stores either mode and tolerates blocked storage', () => {
    storeDownloadMode('local'); expect(loadDownloadMode()).toBe('local');
    storeDownloadMode('browser'); expect(loadDownloadMode()).toBe('browser');
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    expect(loadDownloadMode()).toBe('browser'); expect(() => storeDownloadMode('local')).not.toThrow();
  });
});

describe('verified download resources', () => {
  it.each([new Uint8Array([0, 255, 3]), new Uint8Array()])('preserves bytes, original filename and MIME for %j', async bytes => {
    const urls = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:verified');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe(clip.name); expect(this.href).toBe('blob:verified');
      expect(this.isConnected).toBe(true);
    });
    const release = vi.fn();
    const resource = prepareDownload(clip, new Blob([bytes]), release);
    expect(resource.file.name).toBe(clip.name); expect(resource.file.type).toBe(clip.mime);
    expect(new Uint8Array(await resource.file.arrayBuffer())).toEqual(bytes);
    expect(urls).toHaveBeenCalledWith(resource.file);
    resource.start(); resource.start();
    expect(click).toHaveBeenCalledTimes(2); expect(document.querySelector('a')).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
    resource.release(); resource.release(); resource.start();
    expect(revoke).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce(); expect(click).toHaveBeenCalledTimes(2);
  });
  it('expires retry links after a minute and cancels expiration on early release', () => {
    vi.useFakeTimers();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:verified');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const release = vi.fn();
    prepareDownload(clip, new Blob(), release);
    vi.advanceTimersByTime(preparedFileTTL - 1); expect(release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(release).toHaveBeenCalledOnce();
    const early = prepareDownload(clip, new Blob(), release); early.release();
    vi.advanceTimersByTime(preparedFileTTL); expect(release).toHaveBeenCalledTimes(2); expect(revoke).toHaveBeenCalledTimes(2);
  });
});

describe('actual file sharing support', () => {
  it('checks the prepared File without calling share', () => {
    const file = new File(['content'], 'report.txt', { type: 'text/plain' });
    const nav = { canShare: vi.fn(() => true), share: vi.fn() };
    expect(canShareFile(file, nav)).toBe(true); expect(nav.canShare).toHaveBeenCalledWith({ files: [file] });
    expect(nav.share).not.toHaveBeenCalled();
  });
  it('rejects text-only sharing, missing interfaces, thrown probes and insecure contexts', () => {
    const file = new File([], 'report.txt');
    expect(fileShareAvailable({ share: vi.fn() })).toBe(false);
    expect(canShareFile(file, { share: vi.fn(), canShare: () => false })).toBe(false);
    expect(canShareFile(file, { share: vi.fn(), canShare: () => { throw new Error('unsupported'); } })).toBe(false);
    vi.stubGlobal('isSecureContext', false);
    expect(canShareFile(file, { share: vi.fn(), canShare: () => true })).toBe(false);
  });
});

describe('save picker failures', () => {
  it('distinguishes unavailable picker, cancellation, permission and host failure', () => {
    expect(savePickerFailure()).toContain('不支持');
    expect(savePickerFailure(new DOMException('', 'AbortError'))).toContain('取消选择');
    expect(savePickerFailure(new DOMException('', 'NotAllowedError'))).toContain('保存权限');
    expect(savePickerFailure(new DOMException('', 'SecurityError'))).toContain('保存权限');
    expect(savePickerFailure(new Error('host failure'))).toContain('无法打开');
  });
});
