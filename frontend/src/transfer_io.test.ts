import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, downloadBlob } from './api';
import { bytesToBase64Url, encryptBytes, encryptChunkBytes, generateVaultKey, importVaultKey } from './crypto';
import { downloadDecryptedClip, LocalSaveError, retryChunk, saveDecryptedClip, type WritableFile } from './transfer_io';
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
    const context={network:3,onRetry:vi.fn()};const pending=retryChunk(action,undefined,context);
    await vi.advanceTimersByTimeAsync(1999);expect(action).toHaveBeenCalledOnce();expect(context.network).toBe(1);
    await vi.advanceTimersByTimeAsync(1);await expect(pending).resolves.toBe('ok');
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
