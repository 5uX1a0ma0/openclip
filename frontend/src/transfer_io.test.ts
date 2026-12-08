import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, downloadBlob } from './api';
import { bytesToBase64Url, encryptBytes, encryptChunkBytes, generateVaultKey, importVaultKey } from './crypto';
import { downloadDecryptedClip, LocalSaveError, retryChunk, saveDecryptedClip, type WritableFile } from './transfer_io';
import { observeTransferDiagnostics, transferDiagnosis, type TransferDiagnostics, type TransferReport } from './transfer_diagnostics';
import type { ActiveGroup, ClipEntry } from './types';

vi.mock('./api', async load => ({ ...await load<typeof import('./api')>(), downloadBlob: vi.fn() }));
let group: ActiveGroup;
let clip: ClipEntry;
let envelopes: Uint8Array[];
const plain = [new Uint8Array([1,2,3]),new Uint8Array([4,5,6]),new Uint8Array([7,8])];
beforeEach(async () => {
  vi.stubGlobal('navigator', { userAgent: 'Desktop', platform: 'Linux', maxTouchPoints: 0 });
  const key = await importVaultKey(generateVaultKey());
  group = { id:'g', vaultCryptoKey:key } as ActiveGroup;
  envelopes=await Promise.all(plain.map((value,index) => encryptChunkBytes(key,value,new TextEncoder().encode(`aes-gcm-chunked-v1\nset\n${index}\n${value.length}`))));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array([1,2,3,4,5,6,7,8])));
  clip={id:'c',blobId:'b0',kind:'file',name:'sample',mime:'application/octet-stream',preview:'',size:8,encryptedSize:104,encryption:'aes-gcm-chunked-v1',chunkSetId:'set',chunkSize:3,chunks:plain.map((value,index)=>({blobId:`b${index}`,size:value.length,encryptedSize:envelopes[index].length})),contentHash:bytesToBase64Url(digest),createdAt:1,updatedAt:1,pinned:true,expiresAt:null};
  vi.mocked(downloadBlob).mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('authenticated streamed downloads', () => {
  it('downloads concurrently and writes authenticated plaintext in order', async () => {
    let active=0;let peak=0;
    vi.mocked(downloadBlob).mockImplementation(async (_group,id) => {active++;peak=Math.max(peak,active);const i=Number(id.slice(1));await new Promise(r=>setTimeout(r,i===0?20:1));active--;return envelopes[i].slice();});
    const written: number[][]=[];
    await downloadDecryptedClip(group,clip,async value=>{written.push([...value]);});
    expect(peak).toBe(3);expect(written).toEqual(plain.map(value=>[...value]));
  });
  it('aborts a writer rather than closing it when the complete digest is wrong', async () => {
    vi.mocked(downloadBlob).mockImplementation(async (_group,id)=>envelopes[Number(id.slice(1))].slice());
    const writer={write:vi.fn(async()=>{}),close:vi.fn(async()=>{}),abort:vi.fn(async()=>{})};
    await expect(saveDecryptedClip(group,{...clip,contentHash:'A'.repeat(43)},{createWritable:async()=>writer},{})).rejects.toThrow('摘要');
    expect(writer.write).toHaveBeenCalledTimes(3);expect(writer.close).not.toHaveBeenCalled();expect(writer.abort).toHaveBeenCalled();
  });
  it('never exposes a fragment that fails GCM authentication or declared length checks', async () => {
    const bad=envelopes[0].slice();bad[bad.length-1]^=1;
    vi.mocked(downloadBlob).mockImplementation(async (_group,id)=>id==='b0'?bad:envelopes[Number(id.slice(1))].slice());
    const consume=vi.fn(async()=>{});
    await expect(downloadDecryptedClip(group,clip,consume)).rejects.toThrow('解密');expect(consume).not.toHaveBeenCalled();
  });
  it('assembles a Blob without a second whole-file Uint8Array', async () => {
    vi.mocked(downloadBlob).mockImplementation(async (_group,id)=>envelopes[Number(id.slice(1))].slice());
    const blob=await saveDecryptedClip(group,clip,undefined,{});
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(new Uint8Array([1,2,3,4,5,6,7,8]));
  });
  it('measures a legacy single blob streamed without Content-Length using its ciphertext size', async () => {
    const payload = plain[0];
    const encrypted = await encryptBytes(group.vaultCryptoKey, payload);
    const legacy = { ...clip, encryption: undefined, chunks: undefined, size: payload.length, encryptedSize: encrypted.length, contentHash: undefined };
    const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const { downloadBlob: readBlob } = await vi.importActual<typeof import('./api')>('./api');
    vi.mocked(downloadBlob).mockImplementation(readBlob);
    vi.stubGlobal('window', { location: new URL('http://localhost') });
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encrypted.subarray(0, 9));
        controller.enqueue(encrypted.subarray(9));
        controller.close();
      }
    }));
    expect(response.headers.has('Content-Length')).toBe(false);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const progress = vi.fn();
    const diagnostics = { start: () => () => {}, request: vi.fn<TransferDiagnostics['request']>() };
    const blob = await saveDecryptedClip({ ...group, signingKey: privateKey }, legacy, undefined, { progress, diagnostics });
    expect(progress.mock.calls.map(([value]) => value)).toEqual([
      { loaded: 0, total: encrypted.length, transferred: 0, networkComplete: false },
      { loaded: 9, total: encrypted.length, transferred: 9, networkComplete: false },
      { loaded: encrypted.length, total: encrypted.length, transferred: encrypted.length, networkComplete: false },
      { loaded: encrypted.length, total: encrypted.length, transferred: encrypted.length, networkComplete: true }
    ]);
    expect(diagnostics.request).toHaveBeenCalledWith({ kind: 'chunk', duration: expect.any(Number), server: {} });
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(payload);
  });
  it.each([true, false])('decodes timed responses across footer boundaries (Content-Length present: %s)', async knownLength => {
    const encrypted = await encryptBytes(group.vaultCryptoKey, plain[0]);
    const legacy = { ...clip, encryption: undefined, chunks: undefined, size: plain[0].length, encryptedSize: encrypted.length, contentHash: undefined };
    const body = new Uint8Array(encrypted.length + 12);
    body.set(encrypted);
    body.set(new TextEncoder().encode('OCT1'), encrypted.length);
    const footer = new DataView(body.buffer, encrypted.length);
    footer.setUint32(4, 850_000);
    footer.setUint32(8, 20_000);
    const headers = new Headers({
      'Content-Type': 'application/vnd.openclip.timed-blob',
      'Server-Timing': 'another;dur=5, oc-receive;dur=0, oc-gateway;dur=15.500, oc-openlist;dur=27.000'
    });
    if (knownLength) headers.set('Content-Length', String(body.length));
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(body.subarray(0, encrypted.length + 2));
        controller.enqueue(body.subarray(encrypted.length + 2, encrypted.length + 7));
        controller.enqueue(body.subarray(encrypted.length + 7));
        controller.close();
      }
    }), { headers });
    const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const { downloadBlob: readBlob } = await vi.importActual<typeof import('./api')>('./api');
    vi.mocked(downloadBlob).mockImplementation(readBlob);
    vi.stubGlobal('window', { location: new URL('http://localhost') });
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    const progress = vi.fn();
    const diagnostics = { start: vi.fn(() => () => {}), request: vi.fn<TransferDiagnostics['request']>() };
    const blob = await saveDecryptedClip({ ...group, signingKey: privateKey }, legacy, undefined, { progress, diagnostics });
    expect(fetch.mock.lastCall?.[0]).toBe(`/api/v1/groups/g/blobs/${clip.blobId}?timing=1`);
    expect(diagnostics.request).toHaveBeenCalledWith({ kind: 'chunk', duration: expect.any(Number), server: { ingress: 0, gateway: 15.5, upstream: 27, upstreamRead: 850, egress: 20 } });
    expect(diagnostics.start).toHaveBeenCalledWith('receive');
    expect(progress.mock.calls.map(([value]) => value.loaded)).toEqual(knownLength
      ? [0, encrypted.length, encrypted.length]
      : [0, encrypted.length - 10, encrypted.length - 5, encrypted.length, encrypted.length]);
    expect(progress).toHaveBeenLastCalledWith({ loaded: encrypted.length, total: encrypted.length, transferred: encrypted.length, networkComplete: true });
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(plain[0]);
  });
  it('stops reporting after a terminal fragment failure while other requests drain', async () => {
    const requests = new Map<string, {
      report: Parameters<typeof downloadBlob>[2];
      resolve: (value: Uint8Array) => void;
      reject: (error: Error) => void;
    }>();
    vi.mocked(downloadBlob).mockImplementation((_group, id, report) => new Promise((resolve, reject) => {
      requests.set(id, { report, resolve, reject });
    }));
    const progress = vi.fn();
    const pending = expect(downloadDecryptedClip(group, clip, vi.fn(), { progress })).rejects.toThrow('denied');
    await vi.waitFor(() => expect(requests.size).toBe(3));
    requests.get('b0')!.reject(new ApiError(403, 'denied'));
    await vi.waitFor(() => expect(progress).toHaveBeenLastCalledWith(null));
    const calls = progress.mock.calls.length;
    for (const index of [1, 2]) {
      const request = requests.get('b' + index)!;
      request.report?.({ loaded: 10 });
      request.resolve(envelopes[index]);
    }
    await pending;
    expect(progress).toHaveBeenCalledTimes(calls);
  });
  it('can cancel during disk writing', async () => {
    vi.mocked(downloadBlob).mockImplementation(async (_group,id)=>envelopes[Number(id.slice(1))].slice());
    const controller=new AbortController();
    const writer: WritableFile={write:vi.fn(async()=>{controller.abort();}),close:vi.fn(async()=>{}),abort:vi.fn(async()=>{})};
    await expect(saveDecryptedClip(group,clip,{createWritable:async()=>writer},{signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});
    expect(writer.abort).toHaveBeenCalled();expect(writer.close).not.toHaveBeenCalled();
  });
  it('preserves an authenticated zero-byte file and its MIME', async () => {
    const encrypted = await encryptBytes(group.vaultCryptoKey, new Uint8Array());
    vi.mocked(downloadBlob).mockResolvedValue(encrypted);
    const empty = { ...clip, encryption: undefined, chunks: undefined, size: 0, encryptedSize: encrypted.length, contentHash: undefined, mime: 'application/zip' };
    const blob = await saveDecryptedClip(group, empty, undefined);
    expect(blob?.size).toBe(0); expect(blob?.type).toBe('application/zip');
  });
  it.each(['open', 'write', 'close'] as const)('distinguishes %s failures from network and authentication errors', async phase => {
    vi.mocked(downloadBlob).mockImplementation(async (_group,id) => envelopes[Number(id.slice(1))].slice());
    const writer = { write: vi.fn(async () => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
    const failure = new DOMException('disk failure', phase === 'open' ? 'NotAllowedError' : 'QuotaExceededError');
    if (phase !== 'open') writer[phase].mockRejectedValue(failure);
    const handle = { createWritable: async () => { if (phase === 'open') throw failure; return writer; } };
    await expect(saveDecryptedClip(group,clip,handle)).rejects.toMatchObject({ name: 'LocalSaveError', phase });
    if (phase === 'open') expect(downloadBlob).not.toHaveBeenCalled();
    else expect(writer.abort).toHaveBeenCalledOnce();
  });
  it('discards a writer granted after an aborted open and never downloads', async () => {
    const controller = new AbortController(); let grant!: (writer: WritableFile) => void;
    const pending = saveDecryptedClip(group,clip,{createWritable: () => new Promise(resolve => { grant = resolve; })},{signal:controller.signal});
    const checked = expect(pending).rejects.toMatchObject({name:'AbortError'});
    controller.abort(); await checked;
    const writer = { write: vi.fn(async () => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
    grant(writer); await Promise.resolve();
    expect(writer.abort).toHaveBeenCalledOnce(); expect(downloadBlob).not.toHaveBeenCalled(); expect(writer.write).not.toHaveBeenCalled();
  });
  it('preserves a network failure and aborts the local transaction', async () => {
    vi.mocked(downloadBlob).mockRejectedValue(new ApiError(403, 'network denied'));
    const writer = { write: vi.fn(async () => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
    try { await saveDecryptedClip(group,clip,{createWritable:async()=>writer}); throw new Error('unexpected success'); }
    catch (error) { expect(error).toBeInstanceOf(ApiError); expect(error).not.toBeInstanceOf(LocalSaveError); }
    expect(writer.close).not.toHaveBeenCalled(); expect(writer.abort).toHaveBeenCalledOnce();
  });
});
describe('fragment retry', () => {
  it('obeys Retry-After and lowers concurrency on 429', async () => {
    vi.useFakeTimers();const limited=new ApiError(429,'limited');limited.retryAfter=2000;
    const action=vi.fn().mockRejectedValueOnce(limited).mockResolvedValue('ok');
    const publish = vi.fn<(report: TransferReport) => void>();
    const diagnostics = observeTransferDiagnostics('upload', publish, new AbortController().signal);
    const context={network:3,onRetry:vi.fn(),diagnostics};const pending=retryChunk(action,undefined,context);
    await vi.advanceTimersByTimeAsync(1999);expect(action).toHaveBeenCalledOnce();expect(context.network).toBe(1);
    expect(transferDiagnosis(publish.mock.lastCall![0])).toBe('HTTP 429 限流，等待重试');
    await vi.advanceTimersByTimeAsync(1);await expect(pending).resolves.toBe('ok');
    diagnostics.finish();
    expect(publish.mock.lastCall![0]).toMatchObject({ durations: { rateLimit: 2000 }, rateLimitOnly: 2000 });
    expect(transferDiagnosis(publish.mock.lastCall![0])).toBe('主要耗在 HTTP 429 限流等待');
  });
  it('only retries failed requests and stops after three attempts', async () => {
    vi.useFakeTimers();const action=vi.fn().mockRejectedValue(new ApiError(503,'unavailable'));
    const pending=retryChunk(action);const checked=expect(pending).rejects.toThrow('unavailable');
    await vi.runAllTimersAsync();await checked;expect(action).toHaveBeenCalledTimes(3);
  });
  it('does not retry authentication failures or an aborted wait', async () => {
    const denied=vi.fn().mockRejectedValue(new ApiError(403,'denied'));
    await expect(retryChunk(denied)).rejects.toThrow('denied');expect(denied).toHaveBeenCalledOnce();
    const controller=new AbortController();const retry=retryChunk(async()=>{throw new Error('network');},controller.signal);
    const checked=expect(retry).rejects.toMatchObject({name:'AbortError'});controller.abort();await checked;
  });
});
