import { abortError, checkAbort, abortable } from './abort';
import { sha256BlobFallback } from './sha256_stream';

type Sha256WorkerResponse =
  | { id: number; ok: true; digest: ArrayBuffer }
  | { id: number; ok: false; error: string };

type PendingRequest = {
  blob: Blob;
  signal?: AbortSignal;
  resolve: (digest: Uint8Array) => void;
  reject: (err: Error) => void;
};

let worker: Worker | null = null;
let workerDisabled = false;
let nextRequestId = 1;
const pending = new Map<number, PendingRequest>();

export async function sha256BlobFast(blob: Blob, signal?: AbortSignal, taskId?: string): Promise<Uint8Array> {
  checkAbort(signal);
  const instance = ensureWorker();
  if (!instance) {
    return sha256BlobFallback(blob, signal);
  }

  const id = nextRequestId;
  nextRequestId += 1;
  const result = new Promise<Uint8Array>((resolve, reject) => {
    pending.set(id, { blob, signal, resolve, reject });
    try {
      instance.postMessage({ id, blob, taskId });
    } catch {
      pending.delete(id);
      disableWorker();
      void sha256BlobFallback(blob, signal).then(resolve, reject);
    }
  });
  const abort = () => { pending.delete(id); instance.postMessage({ id, action: 'cancel', taskId }); };
  signal?.addEventListener('abort', abort, { once: true });
  try { return await abortable(result, signal); } finally { signal?.removeEventListener('abort', abort); }
}

export function closeSha256Worker() {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  for (const request of pending.values()) {
    request.reject(abortError());
  }
  pending.clear();
}

function ensureWorker(): Worker | null {
  if (workerDisabled || typeof Worker === 'undefined') {
    return null;
  }
  if (worker) {
    return worker;
  }
  try {
    worker = new Worker(new URL('./sha256_worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', handleWorkerMessage);
    worker.addEventListener('error', handleWorkerFailure);
    worker.addEventListener('messageerror', handleWorkerFailure);
    return worker;
  } catch {
    workerDisabled = true;
    worker = null;
    return null;
  }
}

function handleWorkerMessage(event: MessageEvent<Sha256WorkerResponse>) {
  const response = event.data;
  const request = pending.get(response.id);
  if (!request) {
    return;
  }
  pending.delete(response.id);
  if (response.ok) {
    request.resolve(new Uint8Array(response.digest));
    return;
  }

  if (/WebAssembly|wasm|worker|unsupported|not supported|CSP/i.test(response.error)) {
    disableWorker();
    void sha256BlobFallback(request.blob, request.signal).then(request.resolve, request.reject);
  } else request.reject(new Error(response.error));
}

function handleWorkerFailure() {
  disableWorker();
}

function disableWorker() {
  workerDisabled = true;
  if (worker) {
    worker.terminate();
    worker = null;
  }
  const requests = [...pending.values()];
  pending.clear();
  for (const request of requests) {
    void sha256BlobFallback(request.blob, request.signal).then(request.resolve, request.reject);
  }
}
