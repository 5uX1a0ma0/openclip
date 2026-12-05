import { abortable, checkAbort } from './abort';
import { bytesToArrayBuffer, bytesToBase64Url } from './crypto';
import type { ClipEntry } from './types';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
export const appClipboardPayloadBlobMime = 'application/vnd.openlist-clipboard.clip';
export const appClipboardPayloadClipboardType = `web ${appClipboardPayloadBlobMime}`;
const appClipboardPayloadMagic = 'OLC_CLIP_V1\n';
const appClipboardPayloadMagicBytes = new TextEncoder().encode(appClipboardPayloadMagic);


type PlainSource = {
  bytes?: Uint8Array;
  file?: File;
};
export type PlainClipInput = {
  source: PlainSource;
  size: number;
  kind: ClipEntry['kind'];
  name: string;
  mime: string;
  preview: string;
  contentHash?: string;
};

export type RichClipboard = Partial<Pick<Clipboard, 'read' | 'write' | 'readText' | 'writeText'>>;
type AppClipboardPayloadHeader = {
  app: 'openlist-clipboard';
  version: 1;
  kind: 'image' | 'file';
  name: string;
  mime: string;
  size: number;
  contentHash?: string;
};


export function clipboardFilesFromPaste(event: ClipboardEvent): File[] {
  const data = event.clipboardData;
  if (!data) {
    return [];
  }
  const files = [...data.files].map((file) => normalizePastedFile(file));
  if (files.length > 0) {
    return files;
  }
  return [...data.items]
    .filter((item) => item.kind === 'file')
    .map((item) => {
      const file = item.getAsFile();
      if (!file) {
        return null;
      }
      if (file.name) {
        return file;
      }
      return normalizePastedFile(file, item.type);
    })
    .filter((file): file is File => file !== null);
}


export function clipboardContainsAppPayload(data: DataTransfer | null | undefined) {
  if (!data) {
    return false;
  }
  return [...data.types].some((type) => isAppClipboardPayloadType(type));
}

function isAppClipboardPayloadType(type: string) {
  return type === appClipboardPayloadClipboardType || type === appClipboardPayloadBlobMime;
}

function normalizePastedFile(file: File, itemMime = ''): File {
  if (file.name) {
    return file;
  }
  const mime = file.type || itemMime || 'application/octet-stream';
  const name = mime.startsWith('image/')
    ? `clipboard-${Date.now()}.${imageExtension(mime)}`
    : `clipboard-${Date.now()}.bin`;
  return new File([file], name, {
    type: mime,
    lastModified: file.lastModified || Date.now()
  });
}


export async function tryReadAppClipboardInput(files: File[] = []): Promise<PlainClipInput | null> {
  for (const file of files) {
    if (isAppClipboardPayloadType(file.type)) {
      const input = await readAppClipboardPayload(file);
      if (input) return input;
    }
  }
  const nav = navigator.clipboard as RichClipboard | undefined;
  if (!nav || typeof nav.read !== 'function') {
    return null;
  }
  try {
    return await readAppClipboardInputFromItems(await nav.read());
  } catch {
    return null;
  }
}

export async function readAppClipboardInput(): Promise<PlainClipInput> {
  const input = await tryReadAppClipboardInput();
  if (!input) {
    throw new Error('当前剪贴板不是本应用复制的数据。');
  }
  return input;
}

export async function readAppClipboardInputFromItems(items: ClipboardItem[]): Promise<PlainClipInput | null> {
  for (const item of items) {
    const type = item.types.find((value) => isAppClipboardPayloadType(value));
    if (!type) {
      continue;
    }
    try {
      const payload = await item.getType(type);
      const input = await readAppClipboardPayload(payload);
      if (input) {
        return input;
      }
    } catch {
      // Ignore unreadable custom formats and fall back to the browser-provided data.
    }
  }
  return null;
}

export async function readAppClipboardPayload(payload: Blob): Promise<PlainClipInput | null> {
  const bytes = new Uint8Array(await payload.arrayBuffer());
  const magicLength = appClipboardPayloadMagicBytes.byteLength;
  if (bytes.byteLength < magicLength + 4) {
    return null;
  }
  for (let i = 0; i < magicLength; i += 1) {
    if (bytes[i] !== appClipboardPayloadMagicBytes[i]) {
      return null;
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(magicLength, false);
  const headerStart = magicLength + 4;
  const headerEnd = headerStart + headerLength;
  if (headerEnd > bytes.byteLength) {
    return null;
  }
  let header: Partial<AppClipboardPayloadHeader>;
  try {
    header = JSON.parse(textDecoder.decode(bytes.subarray(headerStart, headerEnd))) as Partial<AppClipboardPayloadHeader>;
  } catch {
    return null;
  }
  if (!header || header.app !== 'openlist-clipboard' || header.version !== 1 || (header.kind !== 'image' && header.kind !== 'file')) {
    return null;
  }
  const plain = bytes.subarray(headerEnd);
  if (header.size !== plain.byteLength) {
    return null;
  }
  const name = typeof header.name === 'string' && header.name ? header.name : header.kind === 'image' ? '图片' : '文件';
  const mime = typeof header.mime === 'string' && header.mime ? header.mime : header.kind === 'image' ? 'image/png' : 'application/octet-stream';
  const contentHash = await sha256Base64Url(plain);
  return {
    source: { bytes: plain.slice() },
    size: plain.byteLength,
    kind: header.kind,
    name,
    mime,
    preview: header.kind === 'image' ? '图片' : '文件',
    contentHash
  };
}

export function buildAppClipboardPayload(clip: ClipEntry, plain: Uint8Array, contentHash = ''): Blob {
  const header: AppClipboardPayloadHeader = {
    app: 'openlist-clipboard',
    version: 1,
    kind: clip.kind === 'image' ? 'image' : 'file',
    name: clip.name || (clip.kind === 'image' ? '图片' : '文件'),
    mime: clip.mime || (clip.kind === 'image' ? 'image/png' : 'application/octet-stream'),
    size: plain.byteLength,
    contentHash
  };
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  const framed = new Uint8Array(appClipboardPayloadMagicBytes.byteLength + 4 + headerBytes.byteLength + plain.byteLength);
  framed.set(appClipboardPayloadMagicBytes, 0);
  new DataView(framed.buffer).setUint32(appClipboardPayloadMagicBytes.byteLength, headerBytes.byteLength, false);
  framed.set(headerBytes, appClipboardPayloadMagicBytes.byteLength + 4);
  framed.set(plain, appClipboardPayloadMagicBytes.byteLength + 4 + headerBytes.byteLength);
  return new Blob([bytesToArrayBuffer(framed)], { type: appClipboardPayloadBlobMime });
}

export async function readSystemClipboardInput(nav: RichClipboard): Promise<PlainClipInput | null> {
  let readError: unknown;
  if (nav.read) {
    try {
      const items = await nav.read();
      const exact = await readAppClipboardInputFromItems(items);
      if (exact) return exact;
      for (const item of items) {
        // HTML/plain text are alternative representations of copied text.
        const mime = item.types.find((type) => type.startsWith('image/')) ||
          item.types.find((type) => !isAppClipboardPayloadType(type) && !type.startsWith('web ') &&
            type !== 'text/plain' && type !== 'text/html');
        if (!mime) continue;
        const blob = await item.getType(mime);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const kind = mime.startsWith('image/') ? 'image' : 'file';
        return {
          source: { bytes }, size: bytes.byteLength, kind, mime,
          name: (blob as File).name || `clipboard-${Date.now()}.${kind === 'image' ? imageExtension(mime) : 'bin'}`,
          preview: kind === 'image' ? '图片' : '文件'
        };
      }
      for (const item of items) {
        if (item.types.includes('text/plain')) {
          return textInput(await (await item.getType('text/plain')).text());
        }
      }
      if (items.length) throw new Error('当前剪贴板格式无法读取，请使用上传文件。');
      return null;
    } catch (err) {
      readError = err;
    }
  }
  if (nav.readText) {
    const input = textInput(await nav.readText());
    if (input || !readError) return input;
  }
  throw readError || new Error('当前浏览器不支持读取剪贴板，请使用粘贴或上传文件。');
}

function textInput(text: string): PlainClipInput | null {
  if (!text.trim()) return null;
  const bytes = textEncoder.encode(text);
  return { source: { bytes }, size: bytes.byteLength, kind: 'text', name: '文本', mime: 'text/plain;charset=utf-8', preview: text.slice(0, 160) };
}

export function clipboardWriteFailureMessage(kind: 'text' | 'image', error: unknown, userAgent = globalThis.navigator?.userAgent || ''): string {
  const target = kind === 'image' ? '图片' : '文本';
  if (error instanceof Error && error.name === 'NotSupportedError') return `浏览器无法写入${target}剪贴板，请再次点击重试${kind === 'image' ? '，或打开大图、下载图片' : ''}。`;
  const chromium = /Chrome|Chromium|Edg\//i.test(userAgent) && !/Firefox|FxiOS/i.test(userAgent);
  return `${target}剪贴板写入失败，请保持页面在前台并再次点击${chromium ? '；若仍被拒绝，请检查站点剪贴板权限' : '重试'}。`;
}

export class ClipboardWriteError extends Error {
  constructor(kind: 'text' | 'image', cause: unknown) {
    super(clipboardWriteFailureMessage(kind, cause), { cause });
    this.name = cause instanceof Error ? cause.name : 'ClipboardWriteError';
  }
}

export async function writeTextClipToClipboard(
  nav: RichClipboard, source: string | (() => Promise<string>),
  options: { signal?: AbortSignal; onPrepared?: (text: string) => void } = {}
): Promise<void> {
  checkAbort(options.signal);
  if (!nav.writeText && (!nav.write || typeof ClipboardItem === 'undefined')) {
    throw new Error('当前浏览器不支持复制文本。');
  }
  // A prepared string can be submitted without awaiting, even with only writeText.
  if (typeof source === 'string') {
    try {
      const writing = nav.writeText ? nav.writeText(source) : nav.write!([new ClipboardItem({ 'text/plain': new Blob([source], { type: 'text/plain' }) })]);
      await abortable(writing, options.signal);
      return;
    } catch (error) { checkAbort(options.signal); throw new ClipboardWriteError('text', error); }
  }
  const pending = source().then((text) => { checkAbort(options.signal); options.onPrepared?.(text); return text; });
  // A permission rejection can arrive before a download/decryption finishes.
  void pending.catch(() => undefined);
  let item: ClipboardItem | undefined;
  if (nav.write && typeof ClipboardItem !== 'undefined') {
    const blob = pending.then((text) => new Blob([text], { type: 'text/plain' }));
    void blob.catch(() => undefined);
    try { item = new ClipboardItem({ 'text/plain': blob }); } catch { /* Use writeText if promise items are unsupported. */ }
  }
  try {
    if (item && nav.write) {
      // Reserve user activation in the click handler, before asynchronous decryption.
      await abortable(nav.write([item]), options.signal);
      await abortable(pending, options.signal);
    } else if (nav.writeText) {
      await abortable(nav.writeText(await abortable(pending, options.signal)), options.signal);
    } else {
      throw new Error('unsupported');
    }
  } catch (error) {
    checkAbort(options.signal);
    await abortable(pending, options.signal); // Retain prepared text for a new click and preserve loading errors.
    throw new ClipboardWriteError('text', error);
  }
}

export type ClipboardSupport = 'supported' | 'unsupported' | 'unknown';
export type ClipboardCapabilities = { text: ClipboardSupport; image: ClipboardSupport; file: 'unsupported' };
// These are API/format declarations. Only a resolved write is recorded as success.
export type ClipboardOutcome = { kind: 'text' | 'image'; result: 'success' | 'permission' | 'format' | 'error'; host: string; time: number };
export const clipboardOutcomes: ClipboardOutcome[] = [];

export function clipboardCapabilities(nav: RichClipboard | undefined = globalThis.navigator?.clipboard, secure = globalThis.isSecureContext): ClipboardCapabilities {
  const caps: ClipboardCapabilities = { text: 'unsupported', image: 'unsupported', file: 'unsupported' };
  if (secure === false || !nav) return caps;
  if (typeof nav.writeText === 'function') caps.text = 'supported';
  if (typeof nav.write !== 'function' || typeof ClipboardItem === 'undefined') return caps;
  const support = (mime: string): ClipboardSupport => {
    if (typeof ClipboardItem.supports !== 'function') return 'unknown';
    try { return ClipboardItem.supports(mime) ? 'supported' : 'unsupported'; } catch { return 'unknown'; }
  };
  if (caps.text !== 'supported') caps.text = support('text/plain');
  caps.image = support('image/png');
  return caps;
}

export function recordClipboardOutcome(kind: 'text' | 'image', error?: unknown) {
  const name = error instanceof Error ? error.name : '';
  const nav = globalThis.navigator as Navigator & { userAgentData?: { platform?: string } };
  clipboardOutcomes.push({ kind, result: !error ? 'success' : name === 'NotSupportedError' ? 'format' : name === 'NotAllowedError' ? 'permission' : 'error',
    host: `${nav?.userAgentData?.platform || nav?.platform || ''} ${nav?.userAgent || ''} touch=${nav?.maxTouchPoints || 0} standalone=${globalThis.matchMedia?.('(display-mode: standalone)').matches || false}`, time: Date.now() });
  if (clipboardOutcomes.length > 50) clipboardOutcomes.shift();
}

export async function imageToPNG(blob: Blob, signal?: AbortSignal): Promise<Blob> {
  checkAbort(signal);
  // Even PNG inputs are decoded, so malformed data never reports a successful copy.
  let bitmap: ImageBitmap | undefined;
  if (typeof createImageBitmap === 'function') {
    try { bitmap = await createImageBitmap(blob); } catch { /* Try the image-element decoder. */ }
  }
  if (signal?.aborted) { bitmap?.close(); checkAbort(signal); }
  let source: CanvasImageSource;
  let width: number;
  let height: number;
  let imageURL: string | undefined;
  try {
    if (bitmap) { source = bitmap; width = bitmap.width; height = bitmap.height; }
    else {
      if (typeof Image === 'undefined' || typeof document === 'undefined') throw new Error('图片解码失败');
      const image = new Image();
      imageURL = URL.createObjectURL(blob);
      await abortable(new Promise<void>((resolve, reject) => {
        image.onload = () => resolve(); image.onerror = () => reject(new Error('图片解码失败')); image.src = imageURL!;
      }), signal);
      source = image; width = image.naturalWidth; height = image.naturalHeight;
    }
    checkAbort(signal);
    if (!width || !height) throw new Error('图片解码失败');
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      if (context) {
        try { context.drawImage(source, 0, 0); return await canvas.convertToBlob({ type: 'image/png' }); }
        catch { checkAbort(signal); /* Try the HTML canvas encoder. */ }
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new DOMException('图片格式不支持', 'NotSupportedError');
    context.drawImage(source, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((png) => png ? resolve(png) : reject(new Error('图片解码失败')), 'image/png'));
  } finally { bitmap?.close(); if (imageURL) URL.revokeObjectURL(imageURL); }
}

export async function writePNGToClipboard(nav: RichClipboard, png: Blob | Promise<Blob>, signal?: AbortSignal): Promise<void> {
  checkAbort(signal);
  if (clipboardCapabilities(nav).image === 'unsupported' || !nav.write) throw new ClipboardWriteError('image', new DOMException('图片格式不支持', 'NotSupportedError'));
  const pending = Promise.resolve(png);
  void pending.catch(() => undefined);
  try {
    // This invocation remains synchronous with the click, including when preparation is pending.
    await abortable(nav.write([new ClipboardItem({ 'image/png': png })]), signal);
    await abortable(pending, signal);
    recordClipboardOutcome('image');
  } catch (error) {
    checkAbort(signal);
    let failure: unknown = new ClipboardWriteError('image', error);
    try { await abortable(pending, signal); } catch (preparationError) { failure = preparationError; }
    recordClipboardOutcome('image', failure);
    throw failure;
  }
}

export async function writeBinaryClipToClipboard(
  nav: RichClipboard,
  clip: ClipEntry,
  loadPlain: () => Promise<Uint8Array>,
  options: { signal?: AbortSignal; onPrepared?: (png: Blob) => void } = {}
): Promise<'native'> {
  if (clip.kind !== 'image') throw new DOMException('请使用下载', 'NotSupportedError');
  if (clipboardCapabilities(nav).image === 'unsupported') throw new DOMException('图片格式不支持，请使用下载', 'NotSupportedError');
  const png = loadPlain().then(async (bytes) => {
    try { return await imageToPNG(new Blob([bytesToArrayBuffer(bytes)], { type: clip.mime || 'image/png' }), options.signal); }
    catch (error) { checkAbort(options.signal); throw new Error(`图片准备失败：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  })
    .then((blob) => { checkAbort(options.signal); options.onPrepared?.(blob); return blob; });
  await writePNGToClipboard(nav, png, options.signal);
  return 'native';
}

export function imageCopyLabel(clip: ClipEntry): string {
  return /image\/(gif|webp|apng|avif)/i.test(clip.mime) ? '复制当前帧' : '复制';
}


function imageExtension(mime: string) {
  const subtype = mime.split('/')[1]?.split('+')[0]?.replace(/[^A-Za-z0-9_-]/g, '');
  return subtype || 'png';
}


async function sha256Base64Url(bytes: Uint8Array) {
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytesToArrayBuffer(bytes))));
}
