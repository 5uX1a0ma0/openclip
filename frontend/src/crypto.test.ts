import { describe, expect, it } from 'vitest';
import { encryptedCacheKey } from './blob_cache';
import {
  bytesToArrayBuffer,
  bytesToBase64Url,
  decryptBytes,
  decryptChunkBytes,
  encryptBytes,
  encryptChunkBytes,
  generateVaultKey,
  importVaultKey, validateIndex, decryptIndex, encryptIndex
} from './crypto';
import { Sha256 } from './sha256';

const encoder = new TextEncoder();

describe('crypto envelopes', () => {
  it('keeps legacy AES-GCM envelopes readable', async () => {
    const key = await importVaultKey(generateVaultKey());
    const plain = encoder.encode('legacy payload');
    const encrypted = await encryptBytes(key, plain);

    await expect(decryptBytes(key, encrypted)).resolves.toEqual(plain);
  });

  it('round-trips chunked AES-GCM envelopes with AAD', async () => {
    const key = await importVaultKey(generateVaultKey());
    const first = encoder.encode('chunk one');
    const second = encoder.encode('chunk two');
    const aad = (index: number, size: number) => encoder.encode(`aes-gcm-chunked-v1\nset-1\n${index}\n${size}`);

    const encryptedFirst = await encryptChunkBytes(key, first, aad(0, first.byteLength));
    const encryptedSecond = await encryptChunkBytes(key, second, aad(1, second.byteLength));

    await expect(decryptChunkBytes(key, encryptedFirst, aad(0, first.byteLength))).resolves.toEqual(first);
    await expect(decryptChunkBytes(key, encryptedSecond, aad(1, second.byteLength))).resolves.toEqual(second);
  });

  it('rejects chunked envelopes when AAD changes', async () => {
    const key = await importVaultKey(generateVaultKey());
    const plain = encoder.encode('protected chunk');
    const encrypted = await encryptChunkBytes(key, plain, encoder.encode('aad:0'));

    await expect(decryptChunkBytes(key, encrypted, encoder.encode('aad:1'))).rejects.toThrow();
  });
});

describe('encrypted cache keys', () => {
  it('are stable and include group, hash, size, and chunk size', () => {
    const hash = bytesToBase64Url(encoder.encode('hash-value-32-byte-ish'));

    expect(encryptedCacheKey('group-a', hash, 1024, 256)).toBe(encryptedCacheKey('group-a', hash, 1024, 256));
    expect(encryptedCacheKey('group-a', hash, 1024, 256)).not.toBe(encryptedCacheKey('group-a', hash, 2048, 256));
  });
});

describe('byte buffer conversion', () => {
  it('reuses complete ArrayBuffer views', () => {
    const bytes = new Uint8Array([1, 2, 3]);

    expect(bytesToArrayBuffer(bytes)).toBe(bytes.buffer);
  });

  it('copies partial ArrayBuffer views', () => {
    const source = new Uint8Array([1, 2, 3, 4]);
    const partial = source.subarray(1, 3);
    const buffer = bytesToArrayBuffer(partial);

    expect(buffer).not.toBe(source.buffer);
    expect(new Uint8Array(buffer)).toEqual(new Uint8Array([2, 3]));
  });
});

describe('sha256 fallback', () => {
  it('matches Web Crypto for streamed chunks', async () => {
    const input = encoder.encode('streamed content hash without wasm');
    const hasher = new Sha256();
    hasher.update(input.subarray(0, 7));
    hasher.update(input.subarray(7, 19));
    hasher.update(input.subarray(19));

    const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
    expect(hasher.digest()).toEqual(expected);
  });
});

describe('key and authenticated data integrity', () => {
  it('uses the decoded 32-byte invitation key directly', async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const key = await importVaultKey(bytesToBase64Url(raw));
    const reference = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const envelope = await encryptBytes(key, encoder.encode('direct key'));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: envelope.slice(4,16), tagLength: 128 }, reference, envelope.slice(16));
    expect(new TextDecoder().decode(plain)).toBe('direct key');
  });
  it('rejects a wrong key and nonce, ciphertext, tag or version tampering', async () => {
    const key = await importVaultKey(generateVaultKey());
    const envelope = await encryptBytes(key, encoder.encode('authentication'));
    await expect(decryptBytes(await importVaultKey(generateVaultKey()), envelope)).rejects.toThrow();
    for (const offset of [0,4,16,envelope.length-1]) {
      const modified = envelope.slice(); modified[offset] ^= 1;
      await expect(decryptBytes(key, modified)).rejects.toThrow();
    }
    await expect(decryptBytes(key, envelope.slice(0,31))).rejects.toThrow('长度');
    expect(await encryptBytes(key, encoder.encode('authentication'))).not.toEqual(envelope);
  });
});

describe('decrypted index validation', () => {
  const clip = { id: 'old', blobId: 'old', kind: 'text' as const, name: 'text', mime: 'text/plain', preview: 'hello', size: 5, encryptedSize: 37, createdAt: 1, updatedAt: 1, expiresAt: null, pinned: true };
  it('reads historical indexes without the newer optional fields', async () => {
    const key = await importVaultKey(generateVaultKey());
    const index = { version: 1 as const, updatedAt: 1, clips: [clip], deleted: [] };
    expect(await decryptIndex(key, await encryptIndex(key,index))).toEqual(index);
  });
  it.each([{ size: -1 }, { size: Infinity }, { kind: 'script' }, { contentHash: 'bad' }, { encryptedSize: 1 }, { chunks: [] }])('rejects malformed metadata %s', (change) => {
    expect(() => validateIndex({ version: 1, updatedAt: 1, clips: [{ ...clip,...change }], deleted: [] })).toThrow('结构');
  });
  it('rejects malformed chunk manifests', () => {
    expect(() => validateIndex({ version: 1, updatedAt: 1, clips: [{ ...clip,encryption:'aes-gcm-chunked-v1',chunkSize:3,chunkSetId:'set',chunks:[{blobId:'old',size:3,encryptedSize:35}],encryptedSize:35 }], deleted: [] })).toThrow();
  });
});
