import { createSHA256 } from 'hash-wasm';
import { ApiError, apiErrorStatus, downloadBlob } from './api';
import { abortable, checkAbort, isAbortError, pause } from './abort';
import { bytesToArrayBuffer, bytesToBase64Url, decryptBytes } from './crypto';
import { decryptChunkBytesFast } from './crypto_worker_client';
import { runOrderedChunkPipeline } from './chunk_pipeline';
import { Sha256 } from './sha256';
import { measureTransferPhase, type TransferDiagnostics } from './transfer_diagnostics';
import { createChunkMeter, type TransferProgressListener } from './transfer_progress';
import type { ActiveGroup, ClipEntry } from './types';

export type TransferPolicy = { network: number; prepare: number; budget: number };
export function transferPolicy(): TransferPolicy {
  const mobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/i.test(navigator.platform));
  return mobile ? { network: 2, prepare: 1, budget: 32 * 1024 * 1024 } : { network: 3, prepare: 2, budget: 64 * 1024 * 1024 };
}
export type RetryContext = { network: number; onRetry?: (waiting: boolean) => void; diagnostics?: TransferDiagnostics };
export async function retryChunk<T>(action: () => Promise<T>, signal?: AbortSignal, context?: RetryContext, reset?: () => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    checkAbort(signal);
    try { return await action(); }
    catch (error) {
      checkAbort(signal);
      reset?.();
      const status = apiErrorStatus(error);
      if (isAbortError(error) || signal?.aborted || (status !== undefined && status !== 429 && status < 500) || attempt >= 2) throw error;
      if (status === 429 && context) context.network = 1;
      context?.onRetry?.(true);
      try {
        const delay = (error instanceof ApiError ? error.retryAfter : undefined) ?? 300 * 2 ** attempt;
        await measureTransferPhase(context?.diagnostics, status === 429 ? 'rateLimit' : 'retry', () => pause(delay, signal));
      }
      finally { context?.onRetry?.(false); }
    }
  }
}
export type WritableFile = { write(data: BufferSource | Blob): Promise<void>; close(): Promise<void>; abort(reason?: unknown): Promise<void> };
export type SaveHandle = { createWritable(): Promise<WritableFile> };
export class LocalSaveError extends Error {
  constructor(public phase: 'open' | 'write' | 'close', cause: unknown) {
    const permission = cause instanceof Error && /^(NotAllowedError|SecurityError)$/.test(cause.name);
    super(permission ? '本地保存权限被拒绝，请重新选择或改用浏览器下载' : phase === 'open' ? '无法打开本地文件写入器，请改用浏览器下载' : '写入本地文件失败，请检查存储空间或改用浏览器下载', { cause });
    this.name = 'LocalSaveError';
  }
}
export function pickSaveFile(clip: ClipEntry): Promise<SaveHandle> | undefined {
  const picker = (window as unknown as { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<SaveHandle> }).showSaveFilePicker;
  return typeof picker === 'function' ? picker.call(window, { suggestedName: clip.name || `${clip.id}.bin` }) : undefined;
}
export type DownloadOptions = {
  signal?: AbortSignal;
  taskId?: string;
  progress?: TransferProgressListener;
  onRetry?: (waiting: boolean) => void;
  diagnostics?: TransferDiagnostics;
};
export async function downloadDecryptedClip(
  group: ActiveGroup, clip: ClipEntry, consume: (bytes: Uint8Array, index: number) => Promise<void>,
  options: DownloadOptions = {}
): Promise<void> {
  const policy = transferPolicy();
  const { diagnostics, signal, taskId } = options;
  const retry = { network: policy.network, onRetry: options.onRetry, diagnostics };
  const chunks = clip.encryption === 'aes-gcm-chunked-v1' ? clip.chunks! : [{ blobId: clip.blobId, size: clip.size, encryptedSize: clip.encryptedSize }];
  const hasher = await measureTransferPhase(diagnostics, 'verify', () => createSHA256().then((hasher) => hasher.init()).catch(() => new Sha256()));
  checkAbort(signal);
  const sizes = chunks.map((chunk) => chunk.encryptedSize);
  const meter = createChunkMeter(sizes, options.progress, signal);
  let length = 0;
  const largest = Math.max(...sizes);
  const capacity = Math.max(1, Math.min(policy.network + policy.prepare, Math.floor(policy.budget / Math.max(1, largest * 3))));
  await runOrderedChunkPipeline(chunks.length, policy.network, async (index) => {
    const chunk = chunks[index];
    const measured = meter.chunk(index);
    const encrypted = await retryChunk(
      () => measured.request((progress) => downloadBlob(group, chunk.blobId, progress, signal, diagnostics)),
      signal, retry, measured.reset
    );
    checkAbort(signal);
    if (encrypted.byteLength !== chunk.encryptedSize) throw new Error('密文分片长度不匹配');
    measured.complete();
    return encrypted;
  }, async (encrypted, index) => {
    const chunk = chunks[index];
    const plain = await measureTransferPhase(diagnostics, 'verify', async () => {
      checkAbort(signal);
      const bytes = clip.encryption === 'aes-gcm-chunked-v1'
        ? await decryptChunkBytesFast(group.vaultCryptoKey, encrypted, new TextEncoder().encode(`aes-gcm-chunked-v1\n${clip.chunkSetId}\n${index}\n${chunk.size}`), { transfer: true, signal, taskId })
        : await decryptBytes(group.vaultCryptoKey, encrypted);
      checkAbort(signal);
      if (bytes.byteLength !== chunk.size) throw new Error('明文分片长度不匹配');
      let lastYield = performance.now();
      for (let offset = 0; offset < bytes.byteLength; offset += 256 * 1024) {
        checkAbort(signal);
        hasher.update(bytes.subarray(offset, offset + 256 * 1024));
        if (performance.now() - lastYield >= 16) { await pause(0, signal); lastYield = performance.now(); }
      }
      return bytes;
    });
    length += plain.byteLength;
    await consume(plain, index);
    return undefined;
  }, { capacity, signal, onFailure: meter.stop, preparationConcurrency: () => retry.network });
  checkAbort(signal);
  await measureTransferPhase(diagnostics, 'verify', () => {
    if (length !== clip.size) throw new Error('文件长度不匹配');
    if (clip.contentHash && bytesToBase64Url((hasher instanceof Sha256 ? hasher.digest() : hasher.digest('binary'))) !== clip.contentHash) throw new Error('文件摘要不匹配');
  });
}
export async function saveDecryptedClip(group: ActiveGroup, clip: ClipEntry, handle: SaveHandle | undefined, options: DownloadOptions = {}): Promise<Blob | undefined> {
  const { diagnostics, signal } = options;
  checkAbort(options.signal);
  let writer: WritableFile | undefined;
  if (handle) {
    try {
      writer = await measureTransferPhase(diagnostics, 'write', () => {
        const opening = handle.createWritable();
        // A writer granted after cancellation still needs its transaction discarded.
        void opening.then((value) => { if (signal?.aborted) void value.abort().catch(() => undefined); }, () => undefined);
        return abortable(opening, signal);
      });
    } catch (error) {
      checkAbort(options.signal);
      throw new LocalSaveError('open', error);
    }
  }
  const parts: Blob[] = [];
  let aborting: Promise<void> | undefined;
  const abortWriter = (reason?: unknown) => aborting ??= writer?.abort(reason).catch(() => undefined) ?? Promise.resolve();
  const abort = () => { void abortWriter(); };
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    checkAbort(options.signal);
    await downloadDecryptedClip(group, clip, async (bytes) => {
      if (writer) {
        const target = writer;
        try { await measureTransferPhase(diagnostics, 'write', () => abortable(target.write(bytesToArrayBuffer(bytes)), signal)); }
        catch (error) { checkAbort(options.signal); throw new LocalSaveError('write', error); }
      }
      else await measureTransferPhase(diagnostics, 'verify', () => parts.push(new Blob([bytesToArrayBuffer(bytes)])));
    }, options);
    checkAbort(options.signal);
    if (writer) {
      const target = writer;
      try { await measureTransferPhase(diagnostics, 'write', () => abortable(target.close(), signal)); }
      catch (error) { checkAbort(options.signal); throw new LocalSaveError('close', error); }
      checkAbort(options.signal);
    }
    else return await measureTransferPhase(diagnostics, 'verify', () => new Blob(parts, { type: clip.mime || 'application/octet-stream' }));
  } catch (error) { await abortWriter(error); throw error; }
  finally { options.signal?.removeEventListener('abort', abort); parts.length = 0; }
}
