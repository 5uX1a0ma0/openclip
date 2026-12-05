import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appClipboardPayloadClipboardType as custom,
  appClipboardPayloadBlobMime,
  buildAppClipboardPayload,
  clipboardFilesFromPaste,
  readAppClipboardPayload,
  readSystemClipboardInput,
  tryReadAppClipboardInput,
  writeBinaryClipToClipboard,
  writeTextClipToClipboard, clipboardCapabilities, imageToPNG, writePNGToClipboard, clipboardWriteFailureMessage, ClipboardWriteError
} from './clipboard';
import type { ClipEntry } from './types';

class Item {
  static supports = vi.fn(() => true);
  types: string[];
  constructor(private data: Record<string, Blob | Promise<Blob>>) { this.types = Object.keys(data); }
  async getType(type: string) { return this.data[type]; }
}
const bytes = new Uint8Array([0, 255, 1, 2, 3]);
const file: ClipEntry = {
  id: 'clip', blobId: 'blob', kind: 'file', name: '原始文件.zip', mime: 'application/zip', preview: '文件',
  size: bytes.length, encryptedSize: 40, createdAt: 1, updatedAt: 1, expiresAt: null, pinned: true
};
const image: ClipEntry = { ...file, kind: 'image', name: 'photo.png', mime: 'image/png' };
const item = (data: Record<string, Blob | Promise<Blob>>) => new Item(data) as unknown as ClipboardItem;

beforeEach(() => { Item.supports.mockReturnValue(true); vi.stubGlobal('ClipboardItem', Item); });
afterEach(() => vi.unstubAllGlobals());

describe('text clipboard', () => {
  it('reserves user activation before a delayed text download completes', async () => {
    let resolve!: (text: string) => void;
    const loaded = new Promise<string>((done) => { resolve = done; });
    const write = vi.fn(async (items: ClipboardItem[]) => { expect(await (await items[0].getType('text/plain')).text()).toBe('complete text'); });
    const pending = writeTextClipToClipboard({ write }, () => loaded);
    expect(write).toHaveBeenCalledOnce();
    resolve('complete text');
    await pending;
  });

  it('supports writeText-only browsers and reports permission and decryption failures', async () => {
    const writeText = vi.fn(async () => {});
    await writeTextClipToClipboard({ writeText }, async () => 'text');
    expect(writeText).toHaveBeenCalledWith('text');
    await expect(writeTextClipToClipboard({ writeText: async () => { throw new Error('denied'); } }, async () => 'text')).rejects.toThrow('重试');
    await expect(writeTextClipToClipboard({ write: async () => { throw new Error('denied'); } }, async () => { throw new Error('decrypt failed'); })).rejects.toThrow('decrypt failed');
  });
  it('retains prepared text and writes it synchronously on a new writeText-only click', async () => {
    let prepared: string | undefined;
    const writeText = vi.fn().mockRejectedValueOnce(new DOMException('', 'NotAllowedError')).mockResolvedValue(undefined);
    await expect(writeTextClipToClipboard({ writeText }, async () => '', { onPrepared: text => { prepared = text; } })).rejects.toBeInstanceOf(ClipboardWriteError);
    expect(prepared).toBe('');
    const retry = writeTextClipToClipboard({ writeText }, prepared!);
    expect(writeText).toHaveBeenCalledTimes(2); expect(writeText).toHaveBeenLastCalledWith('');
    await retry;
  });
  it.each(['Firefox/150', 'Version/26 Safari/605', 'FxiOS/150'])('gives foreground/retry guidance without unavailable permission settings on %s', userAgent => {
    const message = clipboardWriteFailureMessage('text', new DOMException('', 'NotAllowedError'), userAgent);
    expect(message).toContain('前台'); expect(message).toContain('重试'); expect(message).not.toContain('站点');
  });
});

describe('standard PNG clipboard', () => {
  beforeEach(() => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1, height: 1, close: vi.fn() })));
    vi.stubGlobal('OffscreenCanvas', class { getContext() { return { drawImage: vi.fn() }; } async convertToBlob() { return new Blob([new Uint8Array([137,80,78,71,13,10,26,10])], { type: 'image/png' }); } });
  });
  it.each(['image/png','image/jpeg','image/webp','image/gif'])('writes one standard PNG for %s', async (mime) => {
    const write = vi.fn(async (items: ClipboardItem[]) => {
      expect(items).toHaveLength(1); expect(items[0].types).toEqual(['image/png']);
      expect((await items[0].getType('image/png')).type).toBe('image/png');
    });
    await expect(writeBinaryClipToClipboard({ write }, { ...image, mime }, async () => bytes)).resolves.toBe('native');
    expect(write).toHaveBeenCalledOnce();
  });
  it('starts the write before asynchronous preparation resolves', async () => {
    let resolve!: (value: Uint8Array) => void;
    const write = vi.fn(async (items: ClipboardItem[]) => { await items[0].getType('image/png'); });
    const result = writeBinaryClipToClipboard({ write }, image, () => new Promise(done => { resolve = done; }));
    expect(write).toHaveBeenCalledOnce(); resolve(bytes); await result;
  });
  it('retains prepared PNG after permission rejection and never writes custom formats', async () => {
    let prepared: Blob | undefined;
    const write = vi.fn(async () => { throw new DOMException('denied', 'NotAllowedError'); });
    await expect(writeBinaryClipToClipboard({ write }, image, async () => bytes, { onPrepared: png => { prepared = png; } })).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(prepared?.type).toBe('image/png'); expect(write).toHaveBeenCalledOnce();
  });
  it('retries a direct PNG Blob when the host rejects promise-valued clipboard items', async () => {
    vi.stubGlobal('ClipboardItem', class extends Item {
      constructor(data: Record<string, Blob | Promise<Blob>>) {
        if (data['image/png'] instanceof Promise) throw new DOMException('promise rejected', 'NotSupportedError');
        super(data);
      }
    });
    const write = vi.fn(async () => {}); let prepared: Blob | undefined;
    await expect(writeBinaryClipToClipboard({ write }, image, async () => bytes, { onPrepared: png => { prepared = png; } })).rejects.toBeInstanceOf(ClipboardWriteError);
    expect(prepared?.type).toBe('image/png'); expect(write).not.toHaveBeenCalled();
    const retry = writePNGToClipboard({ write }, prepared!);
    expect(write).toHaveBeenCalledOnce(); await retry;
  });
  it('distinguishes preparation errors from clipboard write rejection', async () => {
    vi.stubGlobal('createImageBitmap', async () => { throw new Error('bad'); });
    await expect(writeBinaryClipToClipboard({ write: vi.fn().mockRejectedValue(new DOMException('', 'NotAllowedError')) }, image, async () => bytes)).rejects.toThrow('图片准备失败');
  });
  it('preserves loading errors and rejects decode failures', async () => {
    const write = vi.fn(async (items: ClipboardItem[]) => { await items[0].getType('image/png'); });
    await expect(writeBinaryClipToClipboard({ write }, image, async () => { throw new Error('decrypt failed'); })).rejects.toThrow('decrypt failed');
    vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('bad image'); }));
    await expect(imageToPNG(new Blob(['bad']))).rejects.toThrow('图片解码');
  });
  it('stops aborted preparation and does not load files', async () => {
    const controller = new AbortController(); controller.abort();
    await expect(imageToPNG(new Blob([bytes]), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const load = vi.fn(async () => bytes);
    await expect(writeBinaryClipToClipboard({ write: vi.fn() }, file, load)).rejects.toThrow('下载');
    expect(load).not.toHaveBeenCalled();
  });
  it('detects explicit and unknown capability', () => {
    expect(clipboardCapabilities({}, true)).toEqual({ text: 'unsupported', image: 'unsupported', file: 'unsupported' });
    expect(clipboardCapabilities({ writeText: vi.fn() }, true).text).toBe('supported');
    const write = vi.fn();
    expect(clipboardCapabilities({ write }, false).image).toBe('unsupported');
    Item.supports.mockReturnValue(false); expect(clipboardCapabilities({ write }, true).image).toBe('unsupported');
    vi.stubGlobal('ClipboardItem', class {}); expect(clipboardCapabilities({ write }, true).image).toBe('unknown');
  });
});

describe('manual reading and pasting', () => {
  it.each(['image/png', 'application/pdf', 'text/csv'])('reads ordinary %s data', async (mime) => {
    const result = await readSystemClipboardInput({ read: async () => [item({ [mime]: new Blob([bytes], { type: mime }) })] });
    expect(result?.mime).toBe(mime);
    expect(result?.kind).toBe(mime.startsWith('image/') ? 'image' : 'file');
    expect(result?.source.bytes).toEqual(bytes);
  });

  it('prefers plain text to HTML representations and supports readText-only browsers', async () => {
    const result = await readSystemClipboardInput({ read: async () => [item({ 'text/plain': new Blob(['hello']), 'text/html': new Blob(['<b>hello</b>']) })] });
    expect(result).toMatchObject({ kind: 'text', preview: 'hello' });
    expect(await readSystemClipboardInput({ readText: async () => 'hello' })).toMatchObject({ preview: 'hello' });
    expect(await readSystemClipboardInput({ readText: async () => '' })).toBeNull();
  });

  it('surfaces denied binary reads instead of falsely reporting an empty clipboard', async () => {
    await expect(readSystemClipboardInput({ read: async () => { throw new Error('denied'); }, readText: async () => '' })).rejects.toThrow('denied');
  });

  it('extracts non-image file items when the browser files list is empty', () => {
    const pdf = new File([bytes], 'report.pdf', { type: 'application/pdf' });
    const event = { clipboardData: { files: [], items: [{ kind: 'file', type: pdf.type, getAsFile: () => pdf }] } } as unknown as ClipboardEvent;
    expect(clipboardFilesFromPaste(event)).toEqual([pdf]);
  });

  it('reads custom paste file data without requiring clipboard read permission', async () => {
    const payload = new File([buildAppClipboardPayload(file, bytes)], 'payload', { type: appClipboardPayloadBlobMime });
    const read = vi.fn(async () => { throw new Error('denied'); });
    vi.stubGlobal('navigator', { clipboard: { read } });
    const input = await tryReadAppClipboardInput([payload]);
    expect(input?.source.bytes).toEqual(bytes);
    expect(input?.name).toBe(file.name);
    expect(read).not.toHaveBeenCalled();
  });

  it('ignores malformed payloads and falls back to native data', async () => {
    const bad = new Blob(['not a payload']);
    await expect(readAppClipboardPayload(bad)).resolves.toBeNull();
    const framed = buildAppClipboardPayload(file, bytes);
    await expect(readAppClipboardPayload(framed.slice(0, framed.size - 1))).resolves.toBeNull();
    const result = await readSystemClipboardInput({ read: async () => [item({ [custom]: bad, 'image/png': new Blob([bytes]) })] });
    expect(result?.kind).toBe('image');
  });
});
