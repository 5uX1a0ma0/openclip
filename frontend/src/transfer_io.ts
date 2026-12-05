import { createSHA256 } from 'hash-wasm';
import { ApiError, apiErrorStatus, downloadBlob, type TransferProgress } from './api';
import { abortable, checkAbort, isAbortError, pause } from './abort';
import { bytesToArrayBuffer, bytesToBase64Url, decryptBytes } from './crypto';
import { decryptChunkBytesFast } from './crypto_worker_client';
import { runOrderedChunkPipeline } from './chunk_pipeline';
import { Sha256 } from './sha256';
import type { ActiveGroup, ClipEntry } from './types';

export type TransferPolicy = { network: number; prepare: number; budget: number };
export function transferPolicy(): TransferPolicy {
  const mobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/i.test(navigator.platform));
  return mobile ? { network: 2, prepare: 1, budget: 32 * 1024 * 1024 } : { network: 3, prepare: 2, budget: 64 * 1024 * 1024 };
}
export type RetryContext = { network: number; onRetry?: (waiting: boolean) => void };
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
      try { await pause((error instanceof ApiError ? error.retryAfter : undefined) ?? 300 * 2 ** attempt, signal); }
      finally { context?.onRetry?.(false); }
    }
  }
}
export type WritableFile = { write(data: BufferSource | Blob): Promise<void>; close(): Promise<void>; abort(reason?: unknown): Promise<void> };
export type SaveHandle = { createWritable(): Promise<WritableFile> };
export function pickSaveFile(clip: ClipEntry): Promise<SaveHandle> | undefined {
  const picker = (window as unknown as { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<SaveHandle> }).showSaveFilePicker;
  return picker?.call(window, { suggestedName: clip.name || `${clip.id}.bin` });
}
export async function downloadDecryptedClip(
  group: ActiveGroup, clip: ClipEntry, consume: (bytes: Uint8Array, index: number) => Promise<void>,
  options: { signal?: AbortSignal; taskId?: string; progress?: (progress: TransferProgress) => void; onRetry?: (waiting: boolean) => void } = {}
): Promise<void> {
  const policy = transferPolicy();
  const retry = { network: policy.network, onRetry: options.onRetry };
  const chunks = clip.encryption === 'aes-gcm-chunked-v1' ? clip.chunks! : [{ blobId: clip.blobId, size: clip.size, encryptedSize: clip.encryptedSize }];
  const sizes = new Map<number, number>();
  const total = chunks.reduce((n, chunk) => n + chunk.encryptedSize, 0);
  const report = () => options.progress?.({ loaded: [...sizes.values()].reduce((a,b) => a+b, 0), total });
  const hasher = await createSHA256().then((hasher) => hasher.init()).catch(() => new Sha256());
  let length = 0;
  const largest = Math.max(...chunks.map(chunk => chunk.encryptedSize));
  const capacity = Math.max(1, Math.min(policy.network + policy.prepare, Math.floor(policy.budget / Math.max(1, largest * 3))));
  await runOrderedChunkPipeline(chunks.length, policy.network, async (index) => {
    const chunk = chunks[index];
    const encrypted = await retryChunk(() => downloadBlob(group, chunk.blobId, (progress) => { checkAbort(options.signal); sizes.set(index, progress.loaded); report(); }, options.signal), options.signal, retry, () => { sizes.delete(index); report(); });
    checkAbort(options.signal);
    if (encrypted.byteLength !== chunk.encryptedSize) throw new Error('密文分片长度不匹配');
    sizes.set(index, encrypted.byteLength); report();
    return encrypted;
  }, async (encrypted, index) => {
    const chunk = chunks[index];
    checkAbort(options.signal);
    const plain = clip.encryption === 'aes-gcm-chunked-v1'
      ? await decryptChunkBytesFast(group.vaultCryptoKey, encrypted, new TextEncoder().encode(`aes-gcm-chunked-v1\n${clip.chunkSetId}\n${index}\n${chunk.size}`), { transfer: true, signal: options.signal, taskId: options.taskId })
      : await decryptBytes(group.vaultCryptoKey, encrypted);
    checkAbort(options.signal);
    if (plain.byteLength !== chunk.size) throw new Error('明文分片长度不匹配');
    let lastYield = performance.now();
    for (let offset = 0; offset < plain.byteLength; offset += 256 * 1024) {
      checkAbort(options.signal);
      hasher.update(plain.subarray(offset, offset + 256 * 1024));
      if (performance.now() - lastYield >= 16) { await pause(0, options.signal); lastYield = performance.now(); }
    }
    length += plain.byteLength;
    await consume(plain, index);
    return undefined;
  }, { capacity, signal: options.signal, preparationConcurrency: () => retry.network });
  checkAbort(options.signal);
  if (length !== clip.size) throw new Error('文件长度不匹配');
  if (clip.contentHash && bytesToBase64Url((hasher instanceof Sha256 ? hasher.digest() : hasher.digest('binary'))) !== clip.contentHash) throw new Error('文件摘要不匹配');
}
export async function saveDecryptedClip(group: ActiveGroup, clip: ClipEntry, handle: SaveHandle | undefined, options: NonNullable<Parameters<typeof downloadDecryptedClip>[3]> = {}): Promise<Blob | undefined> {
  checkAbort(options.signal);
  const writer = await handle?.createWritable();
  const parts: Blob[] = [];
  const abort = () => { void writer?.abort().catch(() => undefined); };
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    await downloadDecryptedClip(group, clip, async (bytes) => {
      if (writer) await abortable(writer.write(bytesToArrayBuffer(bytes)), options.signal);
      else parts.push(new Blob([bytesToArrayBuffer(bytes)]));
    }, options);
    checkAbort(options.signal);
    if (writer) await abortable(writer.close(), options.signal);
    else return new Blob(parts, { type: clip.mime || 'application/octet-stream' });
  } catch (error) { await writer?.abort(error).catch(() => undefined); throw error; }
  finally { options.signal?.removeEventListener('abort', abort); parts.length = 0; }
}
