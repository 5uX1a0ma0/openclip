import { createSHA256, type IHasher } from 'hash-wasm';
import { updateSha256FromBlob } from './sha256_stream';

type Sha256WorkerRequest = {
  id: number;
  blob: Blob;
  taskId?: string;
  action?: 'cancel';
};

type Sha256WorkerResponse =
  | { id: number; ok: true; digest: ArrayBuffer }
  | { id: number; ok: false; error: string };

const workerScope = globalThis as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<Sha256WorkerRequest>) => void): void;
  postMessage(message: Sha256WorkerResponse, transfer?: Transferable[]): void;
};

let hasherPromise: Promise<IHasher> | null = null;
const controllers = new Map<number, AbortController>();
let queue = Promise.resolve();

workerScope.addEventListener('message', (event) => {
  const request = event.data;
  if (request.action === 'cancel') { controllers.get(request.id)?.abort(); return; }
  controllers.set(request.id, new AbortController());
  queue = queue.then(() => handleRequest(request), () => handleRequest(request));
});

async function handleRequest(request: Sha256WorkerRequest) {
  try {
    const signal = controllers.get(request.id)!.signal;
    if (signal.aborted) return;
    hasherPromise ||= createSHA256();
    const hasher = (await hasherPromise).init();
    await updateSha256FromBlob(request.blob, hasher, undefined, signal);
    const digest = hasher.digest('binary');
    const response: Sha256WorkerResponse = { id: request.id, ok: true, digest: digest.buffer as ArrayBuffer };
    workerScope.postMessage(response, [response.digest]);
  } catch (err) {
    hasherPromise = null;
    const response: Sha256WorkerResponse = { id: request.id, ok: false, error: errorMessage(err) };
    if (!controllers.get(request.id)?.signal.aborted) workerScope.postMessage(response);
  } finally { controllers.delete(request.id); }
}

function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
