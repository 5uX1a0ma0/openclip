import { abortError, checkAbort } from './abort';
import type { BlobResponse, GroupAuth, GroupMetadata, IndexEvent, IndexResponse, RuntimeConfig } from './types';
import { bytesToArrayBuffer, bytesToBase64Url } from './crypto';
import { measureTransferPhase, type GatewayTiming, type TransferDiagnostics } from './transfer_diagnostics';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const remoteClipboardUnavailableMessage = '远端剪贴板不存在或密钥已失效，请重新打开、切换或忘记本机记录后重新加入。';

export type TransferProgress = { loaded: number; total?: number };

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;
  retryAfter?: number;

  constructor(status: number, message: string, detail = '') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError || (err instanceof Error && typeof (err as { status?: unknown }).status === 'number');
}

export function apiErrorStatus(err: unknown): number | undefined {
  return isApiError(err) ? err.status : undefined;
}

export function isFatalAuthOrGroupError(err: unknown): boolean {
  if (!isApiError(err)) {
    return false;
  }
  if (err.status === 401 || err.status === 403) {
    return true;
  }
  return err.status === 404 && /group|clipboard|剪贴板/i.test(`${err.message} ${err.detail}`);
}

export async function createRemoteGroup(
  groupId: string,
  name: string,
  keyHash: string,
  publicKeyJwk: JsonWebKey,
  createPassword: string
): Promise<GroupMetadata> {
  return apiFetch<GroupMetadata>('/api/v1/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ groupId, name, keyHash, publicKeyJwk, createPassword })
  });
}

export async function joinRemoteGroup(groupId: string, keyHash: string, publicKeyJwk: JsonWebKey): Promise<GroupMetadata> {
  return apiFetch<GroupMetadata>(`/api/v1/groups/${encodeURIComponent(groupId)}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyHash, publicKeyJwk })
  });
}

export async function fetchRuntimeConfig(): Promise<RuntimeConfig> {
  return apiFetch<RuntimeConfig>('/api/v1/runtime-config');
}

export async function fetchIndex(auth: GroupAuth, signal?: AbortSignal): Promise<IndexResponse> {
  return signedJSON(auth, `/api/v1/groups/${encodeURIComponent(auth.id)}/index`, 'GET', undefined, signal);
}

export async function saveIndex(auth: GroupAuth, baseHash: string, blob: string, clientId = '', signal?: AbortSignal): Promise<{ hash: string }> {
  return signedJSON(auth, `/api/v1/groups/${encodeURIComponent(auth.id)}/index`, 'PUT', { baseHash, blob, clientId }, signal);
}

export type UploadSession = {
  id: string; groupId: string; state: 'uploading' | 'committing' | 'committed' | 'cancelling' | 'cancelled';
  chunks: { blobId: string; size: number; hash?: string; complete: boolean }[];
  targetHash?: string; cleanupPending?: boolean;
};
const transferPath = (auth: GroupAuth, id = '') => `/api/v1/groups/${encodeURIComponent(auth.id)}/transfers${id ? `/${encodeURIComponent(id)}` : ''}`;
export function createTransfer(auth: GroupAuth, id: string, sizes: number[], signal?: AbortSignal, diagnostics?: TransferDiagnostics): Promise<UploadSession> {
  return signedJSON(auth, transferPath(auth), 'POST', { id, sizes }, signal, { kind: 'session', diagnostics });
}
export function getTransfer(auth: GroupAuth, id: string, signal?: AbortSignal, diagnostics?: TransferDiagnostics): Promise<UploadSession> {
  return signedJSON(auth, transferPath(auth, id), 'GET', undefined, signal, { kind: 'commit', diagnostics });
}
export function commitTransfer(auth: GroupAuth, id: string, baseHash: string, blob: string, clientId = '', signal?: AbortSignal, diagnostics?: TransferDiagnostics): Promise<UploadSession> {
  return signedJSON(auth, `${transferPath(auth, id)}/commit`, 'POST', { baseHash, blob, clientId }, signal, { kind: 'commit', diagnostics });
}
export function cancelTransfer(auth: GroupAuth, id: string, signal?: AbortSignal): Promise<UploadSession> {
  return signedJSON(auth, transferPath(auth, id), 'DELETE', undefined, signal);
}
export function uploadTransferChunk(auth: GroupAuth, id: string, index: number, blob: Uint8Array, onProgress?: (progress: TransferProgress) => void, signal?: AbortSignal, diagnostics?: TransferDiagnostics): Promise<BlobResponse> {
  const path = `${transferPath(auth, id)}/chunks/${index}`;
  return uploadRequest(auth, diagnostics ? path + '?timing=1' : path, 'PUT', blob, onProgress, signal, diagnostics);
}
export function uploadBlob(auth: GroupAuth, blob: Uint8Array, onProgress?: (progress: TransferProgress) => void, signal?: AbortSignal): Promise<BlobResponse> {
  return uploadRequest(auth, `/api/v1/groups/${encodeURIComponent(auth.id)}/blobs`, 'POST', blob, onProgress, signal);
}
async function uploadRequest(auth: GroupAuth, path: string, method: string, blob: Uint8Array, onProgress?: (progress: TransferProgress) => void, signal?: AbortSignal, diagnostics?: TransferDiagnostics): Promise<BlobResponse> {
  const { headers, body } = await measureTransferPhase(diagnostics, 'prepare', async () => {
    checkAbort(signal);
    const headers = await signedHeaders(auth, method, path, blob);
    headers.set('Content-Type', 'application/octet-stream');
    return { headers, body: bytesToArrayBuffer(blob) };
  });
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    let endSend: (() => void) | undefined;
    let endResponse: (() => void) | undefined;
    let started = 0;
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      request.upload.onload = null;
      request.upload.onprogress = null;
      endSend?.();
      endResponse?.();
    };
    request.open(method, path);
    request.withCredentials = true;
    headers.forEach((value, key) => request.setRequestHeader(key, value));
    if (diagnostics) request.upload.onload = () => {
      endSend?.();
      endResponse = diagnostics.start('response');
    };
    request.upload.onprogress = (event) => { if (!signal?.aborted) onProgress?.({ loaded: event.loaded, ...(event.lengthComputable ? { total: event.total } : {}) }); };
    request.onerror = () => { cleanup(); reject(new Error('网络请求失败')); };
    request.onabort = () => { cleanup(); reject(abortError()); };
    request.onload = () => {
      const duration = performance.now() - started;
      cleanup();
      if (!signal?.aborted) diagnostics?.request({
        kind: 'chunk', duration,
        server: readServerTiming(request.getResponseHeader('Server-Timing'))
      });
      if (request.status < 200 || request.status >= 300) {
        const error = apiErrorFromPayload(request.status, request.statusText, request.responseText);
        error.retryAfter = retryAfterMilliseconds(request.getResponseHeader('Retry-After'));
        reject(error); return;
      }
      try { resolve(JSON.parse(request.responseText) as BlobResponse); }
      catch { reject(new Error('服务器返回了无效的上传结果')); }
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { cleanup(); reject(abortError()); return; }
    started = performance.now();
    endSend = diagnostics?.start('send');
    try { request.send(body); }
    catch (error) { cleanup(); reject(error); }
  });
}

export async function downloadBlob(
  auth: GroupAuth,
  clipId: string,
  onProgress?: (progress: TransferProgress) => void,
  signal?: AbortSignal,
  diagnostics?: TransferDiagnostics
): Promise<Uint8Array> {
  const path = `/api/v1/groups/${encodeURIComponent(auth.id)}/blobs/${encodeURIComponent(clipId)}`;
  const endSigning = diagnostics?.start('prepare');
  let endResponse: (() => void) | undefined;
  let started = 0;
  const response = await signedFetch(auth, diagnostics ? path + '?timing=1' : path, { method: 'GET', signal }, diagnostics && {
    onSend() {
      endSigning?.();
      started = performance.now();
      endResponse = diagnostics.start('response');
    },
    onResponse(response) {
      if (!response.ok && !signal?.aborted) diagnostics.request({
        kind: 'chunk', duration: performance.now() - started, server: readServerTiming(response.headers.get('Server-Timing'))
      });
    }
  }).finally(() => { endSigning?.(); endResponse?.(); });
  const server = readServerTiming(response.headers.get('Server-Timing'));
  const timed = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'application/vnd.openclip.timed-blob';
  const footerSize = timed ? 12 : 0;
  const contentLength = response.headers.get('Content-Length');
  const declaredLength = contentLength === null ? undefined : Number(contentLength);
  const total = declaredLength !== undefined && Number.isFinite(declaredLength) && declaredLength >= footerSize ? declaredLength - footerSize : undefined;
  const chunks: Uint8Array[] = [];
  let received = 0;
  const endReceive = diagnostics?.start('receive');
  try {
    await readBlobBody(response, signal, (chunk) => {
      chunks.push(chunk);
      received += chunk.byteLength;
      const loaded = timed ? (total === undefined ? Math.max(0, received - footerSize) : Math.min(received, total)) : received;
      onProgress?.({ loaded, ...(total === undefined ? {} : { total }) });
    });
  } finally { endReceive?.(); }
  const duration = performance.now() - started;
  const endAssembly = diagnostics?.start('verify');
  try {
    const size = received - footerSize;
    if (size < 0) throw new Error('网关返回的分片不完整');
    const bytes = new Uint8Array(size);
    const footer = new Uint8Array(footerSize);
    let offset = 0;
    for (const chunk of chunks) {
      const length = Math.max(0, Math.min(chunk.byteLength, size - offset));
      if (length) bytes.set(chunk.subarray(0, length), offset);
      if (length < chunk.byteLength) footer.set(chunk.subarray(length), Math.max(0, offset - size));
      offset += chunk.byteLength;
    }
    if (timed) {
      if (textDecoder.decode(footer.subarray(0, 4)) !== 'OCT1') throw new Error('网关返回的分片计量数据无效');
      const view = new DataView(footer.buffer);
      server.upstreamRead = view.getUint32(4) / 1000;
      server.egress = view.getUint32(8) / 1000;
    }
    diagnostics?.request({ kind: 'chunk', duration, server });
    return bytes;
  } finally { endAssembly?.(); }
}

function readServerTiming(header: string | null): GatewayTiming {
  const result: GatewayTiming = {};
  for (const item of header?.split(',') ?? []) {
    const metric = /^\s*oc-(receive|gateway|openlist)\s*;\s*dur=(\d+(?:\.\d+)?)\s*$/.exec(item);
    if (!metric) continue;
    const duration = Number(metric[2]);
    if (!Number.isFinite(duration)) continue;
    if (metric[1] === 'receive') result.ingress = duration;
    if (metric[1] === 'gateway') result.gateway = duration;
    if (metric[1] === 'openlist') result.upstream = duration;
  }
  return result;
}

async function readBlobBody(response: Response, signal: AbortSignal | undefined, append: (chunk: Uint8Array) => void) {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    checkAbort(signal);
    append(bytes);
    return;
  }
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      checkAbort(signal);
      const { value, done } = await reader.read();
      checkAbort(signal);
      if (done) break;
      append(value);
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function deleteBlob(auth: GroupAuth, clipId: string): Promise<void> {
  await signedFetch(auth, `/api/v1/groups/${encodeURIComponent(auth.id)}/blobs/${encodeURIComponent(clipId)}`, {
    method: 'DELETE'
  });
}

export async function savePushSubscription(
  auth: GroupAuth,
  clientId: string,
  subscription: PushSubscriptionJSON
): Promise<void> {
  await signedJSON(auth, `/api/v1/groups/${encodeURIComponent(auth.id)}/push-subscriptions`, 'POST', {
    clientId,
    endpoint: subscription.endpoint,
    keys: subscription.keys
  });
}

export async function deletePushSubscription(auth: GroupAuth, clientId: string, endpoint: string): Promise<void> {
  await signedJSON(auth, `/api/v1/groups/${encodeURIComponent(auth.id)}/push-subscriptions`, 'DELETE', {
    clientId,
    endpoint
  });
}

export function openIndexEvents(
  auth: GroupAuth,
  onIndex: (event: IndexEvent) => void,
  onState: (state: 'connecting' | 'live' | 'offline') => void,
  onError: (message: string, terminal: boolean, error?: unknown) => void
): { close: () => void } {
  const controller = new AbortController();
  void (async () => {
    let retry = 0;
    while (!controller.signal.aborted) {
      onState('connecting');
      try {
        const response = await signedFetch(auth, `/api/v1/groups/${encodeURIComponent(auth.id)}/events`, {
          method: 'GET',
          signal: controller.signal
        });
        if (!response.body) {
          throw new Error('实时连接不可用');
        }
        retry = 0;
        onState('live');
        await readEventStream(response.body, onIndex, controller.signal);
        if (!controller.signal.aborted) {
          onState('offline');
          onError('实时连接已断开，正在重连', false);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          onState('offline');
          if (isFatalIndexEventError(err)) {
            onError(remoteClipboardUnavailableMessage, true, err);
            return;
          }
          onError(`${errorMessage(err)}，正在重连`, false, err);
        }
      }
      if (!controller.signal.aborted) {
        retry += 1;
        await delay(reconnectDelay(retry), controller.signal);
      }
    }
  })();
  return {
    close() {
      controller.abort();
      onState('offline');
    }
  };
}

function isFatalIndexEventError(err: unknown): boolean {
  if (!isApiError(err)) {
    return false;
  }
  return err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404;
}

function reconnectDelay(retry: number) {
  const base = Math.min(30_000, 1_000 * 2 ** Math.min(retry - 1, 5));
  return base + Math.floor(Math.random() * 400);
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timeout = window.setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        window.clearTimeout(timeout);
        resolve();
      },
      { once: true }
    );
  });
}

async function signedJSON<T>(
  auth: GroupAuth, path: string, method: string, payload?: unknown, signal?: AbortSignal,
  timing?: { kind: 'session' | 'commit'; diagnostics?: TransferDiagnostics }
): Promise<T> {
  const diagnostics = timing?.diagnostics;
  const endPreparation = diagnostics?.start('prepare');
  let endRequest: (() => void) | undefined;
  let started = 0;
  const report = (response: Response) => {
    if (!signal?.aborted && timing) diagnostics?.request({
      kind: timing.kind, duration: performance.now() - started, server: readServerTiming(response.headers.get('Server-Timing'))
    });
  };
  try {
    const bodyText = payload === undefined ? undefined : JSON.stringify(payload);
    const bodyBytes = bodyText === undefined ? undefined : textEncoder.encode(bodyText);
    const response = await signedFetch(auth, diagnostics ? path + '?timing=1' : path, {
      method,
      headers: bodyText === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: bodyText,
      bodyBytes,
      signal
    }, diagnostics && timing && {
      onSend() {
        endPreparation?.();
        started = performance.now();
        endRequest = diagnostics.start(timing.kind);
      },
      onResponse(response) { if (!response.ok) report(response); }
    });
    const result = await response.json() as T;
    report(response);
    return result;
  } finally {
    endPreparation?.();
    endRequest?.();
  }
}

async function signedFetch(
  auth: GroupAuth,
  path: string,
  init: RequestInit & { bodyBytes?: Uint8Array } = {},
  hooks?: { onSend: () => void; onResponse?: (response: Response) => void }
): Promise<Response> {
  checkAbort(init.signal || undefined);
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  const bodyBytes = init.bodyBytes || new Uint8Array();
  const signed = await signedHeaders(auth, method, path, bodyBytes);
  signed.forEach((value, key) => headers.set(key, value));
  checkAbort(init.signal || undefined);
  hooks?.onSend();
  const response = await fetch(path, {
    ...init,
    method,
    headers,
    credentials: 'same-origin'
  });
  hooks?.onResponse?.(response);
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  return response;
}

async function signedHeaders(auth: GroupAuth, method: string, path: string, bodyBytes: Uint8Array): Promise<Headers> {
  const url = new URL(path, window.location.origin);
  const timestamp = `${Date.now()}`;
  const nonce = randomNonce();
  const bodyHash = await sha256Hex(bodyBytes);
  const canonical = [method, url.pathname, url.search.slice(1), bodyHash, timestamp, nonce].join('\n');
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      auth.signingKey,
      textEncoder.encode(canonical)
    )
  );
  return new Headers({
    'X-Group-ID': auth.id,
    'X-Request-Timestamp': timestamp,
    'X-Request-Nonce': nonce,
    'X-Request-Signature': bytesToBase64Url(signature)
  });
}

async function readEventStream(
  stream: ReadableStream<Uint8Array>,
  onIndex: (event: IndexEvent) => void,
  signal: AbortSignal
) {
  const reader = stream.getReader();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      buffer += textDecoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        handleRawEvent(rawEvent, onIndex);
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function handleRawEvent(rawEvent: string, onIndex: (event: IndexEvent) => void) {
  const lines = rawEvent.split(/\r?\n/);
  let event = 'message';
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    }
    if (line.startsWith('data:')) {
      data.push(line.slice(5).trimStart());
    }
  }
  if (event !== 'index' || data.length === 0) {
    return;
  }
  try {
    const parsed = JSON.parse(data.join('\n')) as IndexEvent;
    if (typeof parsed.hash === 'string') {
      onIndex(parsed);
    }
  } catch {
    // Ignore malformed stream events.
  }
}

function randomNonce(): string {
  const raw = new Uint8Array(18);
  crypto.getRandomValues(raw);
  return bytesToBase64Url(raw);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytesToArrayBuffer(bytes)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin'
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return response.json() as Promise<T>;
}

async function apiErrorFromResponse(response: Response): Promise<ApiError> {
  const detail = await responseText(response);
  const error = apiErrorFromPayload(response.status, response.statusText, detail);
  error.retryAfter = retryAfterMilliseconds(response.headers.get('Retry-After'));
  return error;
}

function apiErrorFromPayload(status: number, statusText: string, payload: string): ApiError {
  let detail = payload;
  try {
    const data = JSON.parse(payload);
    if (typeof data?.error === 'string') detail = data.error;
    else if (typeof data?.message === 'string') detail = data.message;
  } catch {
    // Keep plain text error responses as their own detail.
  }
  return new ApiError(status, detail || statusText || `HTTP ${status}`, detail);
}

async function responseText(response: Response): Promise<string> {
  try {
    const data = await response.json();
    if (typeof data?.error === 'string') {
      return data.error;
    }
    if (typeof data?.message === 'string') {
      return data.message;
    }
    return JSON.stringify(data);
  } catch {
    return response.statusText;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function retryAfterMilliseconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(value) - Date.now()) || undefined;
}
