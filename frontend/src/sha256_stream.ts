import { checkAbort, pause } from './abort';
import { Sha256 } from './sha256';

const defaultReadChunkBytes = 256 * 1024;

type IncrementalSha256 = {
  update(data: Uint8Array): unknown;
};

export async function updateSha256FromBlob(
  blob: Blob,
  hasher: IncrementalSha256,
  chunkSize = defaultReadChunkBytes,
  signal?: AbortSignal
): Promise<void> {
  if (typeof blob.stream === 'function') {
    checkAbort(signal);
    const reader = blob.stream().getReader();
    const abort = () => { void reader.cancel().catch(() => undefined); };
    signal?.addEventListener('abort', abort, { once: true });
    let lastYield = performance.now();
    try {
      for (;;) {
        checkAbort(signal);
        const { value, done } = await reader.read();
        checkAbort(signal);
        if (done) {
          return;
        }
        if (value?.byteLength) {
          for (let offset = 0; offset < value.byteLength; offset += defaultReadChunkBytes) {
            checkAbort(signal);
            hasher.update(value.subarray(offset, offset + defaultReadChunkBytes));
            if (performance.now() - lastYield >= 16) { await pause(0, signal); lastYield = performance.now(); }
          }
        }
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    checkAbort(signal);
    const chunk = await blob.slice(offset, offset + chunkSize).arrayBuffer();
    checkAbort(signal);
    hasher.update(new Uint8Array(chunk));
    await pause(0, signal);
  }
}

export async function sha256BlobFallback(blob: Blob, signal?: AbortSignal): Promise<Uint8Array> {
  const hasher = new Sha256();
  await updateSha256FromBlob(blob, hasher, defaultReadChunkBytes, signal);
  return hasher.digest();
}
