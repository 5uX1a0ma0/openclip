// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'solid-js/web';
import App from './App';
import { ApiError, downloadBlob, fetchIndex, joinRemoteGroup, openIndexEvents, saveIndex, uploadTransferChunk, createTransfer, commitTransfer, cancelTransfer, getTransfer } from './api';
import { bytesToBase64Url, decryptIndex, encryptBytes, encryptIndex } from './crypto';
import { activeGroupId, loadSavedGroups, saveActiveGroupId, saveSavedGroups } from './groups';
import { sha256BlobFast } from './sha256_worker_client';
import { downloadModeStorageKey } from './file_delivery';
import type { ClipEntry, SavedGroup } from './types';

const fixture = vi.hoisted(() => ({
  group: { id: 'group-a', name: '已有剪贴板', vaultKey: 'key', keyHash: 'hash', publicKeyJwk: {}, invite: 'olckey1.key', createdAt: 1, updatedAt: 1 },
  revision: 1,
  event: (_event: { hash: string }) => {},
  close: vi.fn()
}));

vi.mock('lucide-solid', () => {
  const Icon = () => null;
  return {
    Bell: Icon, Camera: Icon, Clipboard: Icon, Copy: Icon, Download: Icon, ExternalLink: Icon, Eye: Icon,
    EyeOff: Icon, FileIcon: Icon, FileText: Icon, ImageIcon: Icon, Loader2: Icon,
    Maximize2: Icon, Pin: Icon, PinOff: Icon, Plus: Icon, QrCode: Icon, RefreshCw: Icon,
    Send: Icon, Share2: Icon, ToggleLeft: Icon, ToggleRight: Icon, Trash2: Icon, Upload: Icon, X: Icon
  };
});

vi.mock('./groups', async (load) => ({
  ...await load<typeof import('./groups')>(),
  activateGroup: vi.fn(async (group: SavedGroup) => ({ ...group, vaultCryptoKey: {}, signingKey: {} })),
  savedGroupFromInvite: vi.fn(async () => ({ ...fixture.group, updatedAt: 2 }))
}));
vi.mock('./crypto', async (load) => ({
  ...await load<typeof import('./crypto')>(),
  decryptIndex: vi.fn(async () => ({ version: 1, clips: [], deleted: [], updatedAt: 1 })),
  encryptBytes: vi.fn(async (_key, bytes: Uint8Array) => bytes),
  decryptBytes: vi.fn(async (_key, bytes: Uint8Array) => bytes),
  encryptIndex: vi.fn(async (_key, value) => JSON.stringify(value))
}));
vi.mock('./sha256_worker_client', async (load) => ({
  ...await load<typeof import('./sha256_worker_client')>(),
  sha256BlobFast: vi.fn(async () => new Uint8Array(32))
}));
vi.mock('./api', async (load) => ({
  ...await load<typeof import('./api')>(),
  fetchRuntimeConfig: vi.fn(async () => ({ chunkPlainBytes: 1024, maxBlobBytes: 4096, webPushEnabled: false, vapidPublicKey: '' })),
  fetchIndex: vi.fn(async () => ({ hash: String(fixture.revision), blob: '' })),
  createTransfer: vi.fn(async (_group, id, sizes) => ({ id, state: 'uploading', chunks: sizes.map((size: number, index: number) => ({ blobId: `upload-${index}`, size, complete: false })) })),
  uploadTransferChunk: vi.fn(async (_group, _id, index) => ({ clipId: `upload-${index}` })),
  commitTransfer: vi.fn(async () => ({ state: 'committed', targetHash: String(++fixture.revision) })),
  cancelTransfer: vi.fn(async () => ({ state: 'cancelled' })),
  getTransfer: vi.fn(async () => ({ state: 'uploading' })),
  downloadBlob: vi.fn(),
  deleteBlob: vi.fn(async () => {}),
  saveIndex: vi.fn(async () => ({ hash: String(++fixture.revision) })),
  joinRemoteGroup: vi.fn(async () => ({ name: fixture.group.name })),
  openIndexEvents: vi.fn((_group, onIndex, onState) => {
    fixture.event = onIndex;
    onState('live');
    return { close: fixture.close };
  })
}));

let dispose: () => void;
const clipboard = { read: vi.fn(), readText: vi.fn(), write: vi.fn(), writeText: vi.fn(), addEventListener: vi.fn() };
const button = (title: string) => document.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
async function mount() {
  const host = document.createElement('div');
  document.body.append(host);
  dispose = render(() => <App />, host);
  await vi.waitFor(() => expect(button('增加密钥')?.disabled).toBe(false));
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const method of Object.values(clipboard)) method.mockReset();
  fixture.revision = 1;
  vi.mocked(decryptIndex).mockReset().mockResolvedValue({version:1,clips:[],deleted:[],updatedAt:1});
  vi.mocked(downloadBlob).mockReset();
  localStorage.clear();
  saveSavedGroups([fixture.group]);
  saveActiveGroupId(fixture.group.id);
  Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(() => {
  dispose?.(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  delete (navigator as unknown as { share?: unknown }).share;
  delete (navigator as unknown as { canShare?: unknown }).canShare;
});

describe('saved clipboard navigation', () => {
  it('reopens a saved key after adding a key without deleting local records', async () => {
    await mount();
    button('增加密钥').click();
    expect(document.querySelector('.composer')).toBeNull();
    expect(loadSavedGroups()).toEqual([fixture.group]);
    const open = document.querySelector<HTMLButtonElement>('.saved-group button')!;
    expect(open.textContent).toContain('打开');
    open.click();
    await vi.waitFor(() => expect(button('增加密钥')?.disabled).toBe(false));
    expect(document.querySelector<HTMLSelectElement>('.group-select')?.value).toBe(fixture.group.id);
    expect(document.querySelector('.composer')).not.toBeNull();
  });

  it('joining the same key again updates the existing entry', async () => {
    await mount();
    button('增加密钥').click();
    const input = document.querySelector<HTMLTextAreaElement>('.import-form textarea')!;
    input.value = fixture.group.invite;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.import-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(button('增加密钥')?.disabled).toBe(false));
    expect(joinRemoteGroup).toHaveBeenCalledOnce();
    expect(loadSavedGroups()).toHaveLength(1);
  });
});

describe('manual clipboard and live updates', () => {
  it('clears removed settings and never reads or writes the system clipboard on lifecycle or SSE events', async () => {
    localStorage.setItem('openlist-clipboard.sync.enabled.v1', '{"group-a":true}');
    localStorage.setItem('openlist-clipboard.sync.state.v1', '{}');
    localStorage.setItem('openlist-clipboard.clean-before-upload.v1', 'true');
    await mount();
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    fixture.revision = 2;
    fixture.event({ hash: '2' });
    await vi.waitFor(() => expect(fetchIndex).toHaveBeenCalledTimes(2));
    for (const method of Object.values(clipboard)) expect(method).not.toHaveBeenCalled();
    expect(localStorage.getItem('openlist-clipboard.sync.enabled.v1')).toBeNull();
    expect(localStorage.getItem('openlist-clipboard.sync.state.v1')).toBeNull();
    expect(localStorage.getItem('openlist-clipboard.clean-before-upload.v1')).toBeNull();
    expect(button('刷新')).toBeNull();
    const switches = document.querySelectorAll('[role="switch"]');
    expect(switches).toHaveLength(1);
    expect(switches[0].closest('header')).not.toBeNull();
    expect([...document.querySelectorAll('.composer-actions > *')].map((el) => el.textContent?.trim())).toEqual(['上传文件', '直接粘贴剪贴板', '发送']);
  });

  it('only reads the system clipboard after the explicit paste action', async () => {
    clipboard.read.mockResolvedValue([]);
    await mount();
    button('直接粘贴剪贴板').click();
    await vi.waitFor(() => expect(clipboard.read).toHaveBeenCalledOnce());
  });

  it('does not reconnect a fatally unavailable group on focus or network recovery', async () => {
    vi.mocked(fetchIndex).mockRejectedValueOnce(new ApiError(404, 'group not found'));
    await mount();
    expect(fixture.close).toHaveBeenCalled();
    const connections = vi.mocked(openIndexEvents).mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(openIndexEvents).toHaveBeenCalledTimes(connections);
    expect(document.querySelector('.status-strip')?.textContent).toContain('密钥已失效');
    expect(loadSavedGroups()).toHaveLength(1);
  });
});

describe('text links', () => {
  const draft = () => document.querySelector<HTMLTextAreaElement>('#composer-text')!;
  const setDraft = (value: string) => {
    draft().value = value;
    draft().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const lastUploaded = () => new TextDecoder().decode(vi.mocked(encryptBytes).mock.lastCall?.[1]);

  it('uploads text exactly as entered and removes link cleaning controls and settings', async () => {
    await mount();
    const source = '看看 https://example.com/?id=2&utm_source=feed#p';
    setDraft(source);
    button('发送').click();
    await vi.waitFor(() => expect(uploadTransferChunk).toHaveBeenCalledOnce());
    expect(lastUploaded()).toBe(source);
    expect(document.body.textContent).not.toContain('净化复制');
    expect(document.body.textContent).not.toContain('上传前清理链接');
    expect(localStorage.getItem('openlist-clipboard.clean-before-upload.v1')).toBeNull();
  });

  it('renders HTTP and bare-domain links inside the original text', async () => {
    const values = ['  https://example.com/path?q=1  ', '看example.net/路径，联系a@example.org', 'https://a.test www.b.test', 'ftp://example.com README.md'];
    const clips: ClipEntry[] = values.map((value, index) => ({
      id: `text-${index}`, blobId: `text-${index}`, kind: 'text', name: '文本', mime: 'text/plain',
      preview: value, size: new TextEncoder().encode(value).byteLength, encryptedSize: 32,
      createdAt: index + 1, updatedAt: index + 1, expiresAt: null, pinned: false
    }));
    vi.mocked(decryptIndex).mockResolvedValueOnce({ version: 1, clips, deleted: [], updatedAt: 1 });
    await mount();
    const links = [...document.querySelectorAll<HTMLAnchorElement>('.clip-main a.text-link')];
    expect(links).toHaveLength(4);
    expect(links.map(link => link.getAttribute('href'))).toContain('https://example.com/path?q=1');
    expect(links.find(link => link.getAttribute('href') === 'https://example.net/路径')?.textContent).toBe('example.net/路径');
    expect(document.querySelector('.open-link')).toBeNull();
    expect(links[0].target).toBe('_blank');
    expect(links[0].rel).toContain('noopener');
  });
});

describe('dialog keyboard behavior', () => {
  it('traps focus in the QR dialog, closes with Escape and restores the opening control', async () => {
    await mount();
    const opener = button('密钥二维码');
    opener.focus();
    opener.click();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('role')).toBe('dialog'));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const buttons = dialog.querySelectorAll('button');
    buttons[buttons.length - 1].focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons[0]);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
    button('增加密钥').focus();
    expect(document.activeElement).toBe(dialog);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('closes the image dialog and restores the opening button', async () => {
    const clip: ClipEntry = { id: 'image', blobId: 'image', kind: 'image', name: '图片', mime: 'image/png', preview: '图片', size: 1, encryptedSize: 1, createdAt: 1, updatedAt: 1, expiresAt: null, pinned: true };
    vi.mocked(decryptIndex).mockResolvedValueOnce({ version: 1, clips: [clip], deleted: [], updatedAt: 1 });
    vi.mocked(downloadBlob).mockResolvedValue(new Uint8Array([1]));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    await mount();
    button('预览').click();
    await vi.waitFor(() => expect(button('查看大图')?.disabled).toBe(false));
    const opener = button('查看大图');
    opener.focus();
    opener.click();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('data-modal')).toBe('image'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('releases a camera granted after Escape has already closed the scanner', async () => {
    let grant!: (stream: MediaStream) => void;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    await mount();
    button('增加密钥').click();
    const opener = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('扫描'))!;
    opener.focus();
    opener.click();
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
    expect(document.activeElement?.getAttribute('data-modal')).toBe('scanner');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const stop = vi.fn();
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    expect(document.querySelector('.toast-stack')?.textContent).not.toContain('摄像头已打开');
  });
});

describe('transfer tasks and clipboard buttons', () => {
  it('hides file copy and activates the truncated link after expanding complete text', async () => {
    const text = 'example.org then example.net/complete';
    const preview = 'example.org then example.net/comp';
    const entries: ClipEntry[] = [
      { id:'text',blobId:'text',kind:'text',name:'text',mime:'text/plain',preview,size:text.length,encryptedSize:text.length,createdAt:1,updatedAt:1,expiresAt:null,pinned:true },
      { id:'file',blobId:'file',kind:'file',name:'file.zip',mime:'application/zip',preview:'file',size:1,encryptedSize:1,createdAt:1,updatedAt:1,expiresAt:null,pinned:true }
    ];
    vi.mocked(decryptIndex).mockResolvedValueOnce({version:1,updatedAt:1,clips:entries,deleted:[]});
    vi.mocked(downloadBlob).mockResolvedValue(new TextEncoder().encode(text));
    await mount();
    const cards=document.querySelectorAll('.clip-card');
    const fileCard=[...cards].find(card=>card.textContent?.includes('file.zip'))!;
    expect(fileCard.querySelector('button[title="复制"]')).toBeNull();
    expect(document.querySelectorAll('.text-preview a.text-link')).toHaveLength(1);
    button('展开全文').click();
    await vi.waitFor(() => expect(document.querySelectorAll('.text-expanded a.text-link')).toHaveLength(2));
    expect(document.querySelector('.text-expanded a[href="https://example.net/complete"]')?.textContent).toBe('example.net/complete');
  });
  it('exposes cancellation during hashing and prevents upload after abort', async () => {
    let resolve!: (value: Uint8Array) => void;
    vi.mocked(sha256BlobFast).mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));
    await mount();
    const input=document.querySelector<HTMLInputElement>('.composer input[type="file"]')!;
    Object.defineProperty(input,'files',{configurable:true,value:[new File([new Uint8Array(2048)],'sample.bin')]});
    input.dispatchEvent(new Event('change',{bubbles:true}));
    await vi.waitFor(()=>expect(button('中止')).not.toBeNull());
    button('中止').click();
    expect(document.querySelector('.busy-indicator')?.textContent).toContain('正在中止');
    resolve(new Uint8Array(32));
    await vi.waitFor(()=>expect(document.querySelector('.busy-indicator')).toBeNull());
    expect(createTransfer).not.toHaveBeenCalled();expect(uploadTransferChunk).not.toHaveBeenCalled();
  });
  it('retains a prepared PNG for a fresh click after permission denial', async () => {
    class Item { static supports(){return true;} types:string[]; constructor(private data:Record<string,Blob|Promise<Blob>>){this.types=Object.keys(data);} async getType(type:string){return this.data[type];} }
    vi.stubGlobal('ClipboardItem',Item);
    vi.stubGlobal('createImageBitmap',async()=>({width:1,height:1,close:()=>{}}));
    vi.stubGlobal('OffscreenCanvas',class {getContext(){return {drawImage:()=>{}};}async convertToBlob(){return new Blob(['png'],{type:'image/png'});}});
    const clip:ClipEntry={id:'image',blobId:'image',kind:'image',name:'image',mime:'image/png',preview:'image',size:1,encryptedSize:1,createdAt:1,updatedAt:1,expiresAt:null,pinned:true};
    vi.mocked(decryptIndex).mockResolvedValueOnce({version:1,updatedAt:1,clips:[clip],deleted:[]});
    vi.mocked(downloadBlob).mockResolvedValue(new Uint8Array([1]));
    clipboard.write.mockRejectedValueOnce(new DOMException('denied','NotAllowedError')).mockResolvedValue(undefined);
    await mount();button('复制').click();
    await vi.waitFor(()=>expect(button('再次复制')?.disabled).toBe(false));
    button('再次复制').click();
    await vi.waitFor(()=>expect(button('复制')?.disabled).toBe(false));
    expect(clipboard.write).toHaveBeenCalledTimes(2);
    expect(clipboard.write.mock.calls[1][0][0].types).toEqual(['image/png']);
    expect(downloadBlob).toHaveBeenCalledOnce();
  });
});

describe('browser download and local saving', () => {
  const bytes = new Uint8Array([0, 255, 3]);
  const clip: ClipEntry = { id: 'download', blobId: 'download', kind: 'file', name: '原始文件.zip', mime: 'application/zip', preview: '', size: bytes.length, encryptedSize: bytes.length, createdAt: 1, updatedAt: 1, expiresAt: null, pinned: true };
  let click: ReturnType<typeof vi.spyOn>;
  let revoke: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.mocked(decryptIndex).mockResolvedValue({ version: 1, clips: [clip], deleted: [], updatedAt: 1 });
    vi.mocked(downloadBlob).mockResolvedValue(bytes);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download');
    revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });
  const picker = (fn = vi.fn()) => {
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: fn });
    return fn;
  };
  const shareAPIs = (supported: boolean) => {
    const canShare = vi.fn((_data: ShareData) => supported); const share = vi.fn(async (_data: ShareData) => {});
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: canShare });
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    return { canShare, share };
  };
  const done = () => vi.waitFor(() => expect(document.querySelector('.busy-indicator')).toBeNull());

  it('defaults to browser download without ever invoking an existing rejecting save picker', async () => {
    const pick = picker(vi.fn().mockRejectedValue(new DOMException('host rejects', 'NotAllowedError')));
    await mount(); button('下载').click(); await done();
    expect(pick).not.toHaveBeenCalled(); expect(downloadBlob).toHaveBeenCalledOnce(); expect(click).toHaveBeenCalledOnce();
    const link = document.querySelector<HTMLAnchorElement>('a[title="再次下载"]')!;
    expect(link.href).toBe('blob:download'); expect(link.download).toBe(clip.name);
    const file = vi.mocked(URL.createObjectURL).mock.calls[0][0] as File;
    expect(file.type).toBe(clip.mime); expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(document.querySelector('.toast-stack')?.textContent).toContain('已发起下载');
    expect(document.querySelector('.toast-stack')?.textContent).not.toContain('已保存');
    link.click(); expect(downloadBlob).toHaveBeenCalledOnce(); expect(revoke).not.toHaveBeenCalled();
  });
  it('persists the selected mode and calls the picker synchronously only for local saving', async () => {
    const writer = { write: vi.fn(async () => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
    const pick = picker(vi.fn().mockResolvedValue({ createWritable: async () => writer }));
    await mount(); button('保存到本地').click();
    expect(localStorage.getItem(downloadModeStorageKey)).toBe('local');
    button('保存文件').click(); expect(pick).toHaveBeenCalledOnce(); expect(downloadBlob).not.toHaveBeenCalled();
    await done(); expect(writer.close).toHaveBeenCalledOnce(); expect(writer.abort).not.toHaveBeenCalled(); expect(click).not.toHaveBeenCalled();
    expect(document.querySelector('.toast-stack')?.textContent).toContain('已保存');
    dispose(); document.body.replaceChildren(); await mount();
    expect(button('保存到本地').getAttribute('aria-pressed')).toBe('true');
    button('浏览器下载').click(); expect(localStorage.getItem(downloadModeStorageKey)).toBe('browser');
  });
  it('shows live disk diagnostics at 100% and retains the timings after the writer closes', async () => {
    localStorage.setItem(downloadModeStorageKey, 'local');
    const now = performance.now.bind(performance);
    let extraTime = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now() + extraTime);
    let finishRequest!: () => void;
    vi.mocked(downloadBlob).mockImplementationOnce((_group, _id, progress, _signal, diagnostics) => new Promise(resolve => {
      progress?.({ loaded: 1 });
      finishRequest = () => {
        diagnostics?.request({ kind: 'chunk', duration: 320, server: { ingress: 0, gateway: 20, upstream: 210, upstreamRead: 40, egress: 30 } });
        resolve(bytes);
      };
    }));
    let closeWriter!: () => void;
    const writer = {
      write: vi.fn(async () => {}),
      close: vi.fn(() => new Promise<void>(resolve => { closeWriter = resolve; })),
      abort: vi.fn(async () => {})
    };
    picker(vi.fn().mockResolvedValue({ createWritable: async () => writer }));
    await mount();
    button('保存文件').click();
    const status = () => document.querySelector('.transfer-status')?.textContent;
    await vi.waitFor(() => expect(status()).toContain('/秒'), { timeout: 4000 });
    expect(status()).toContain('33%');
    finishRequest();
    await vi.waitFor(() => expect(writer.close).toHaveBeenCalledOnce());
    expect(status()).toContain('3 B / 3 B (100%)');
    expect(status()).not.toContain('/秒');
    const details = document.querySelector<HTMLDetailsElement>('.transfer-diagnostics')!;
    expect(details.querySelector('summary')?.textContent).toContain('正在本地写盘');
    extraTime = 3000;
    closeWriter();
    await done();
    expect(status()).toBeUndefined();
    expect(details.querySelector('summary')?.textContent).toContain('主要耗在本地处理');
    expect(details.textContent).toContain('最慢分片请求');
    expect(details.textContent).toContain('OpenList / 上游 I/O250 毫秒');
    button('增加密钥').click();
    expect(document.querySelector('.transfer-diagnostics')).toBeNull();
  });
  it.each(['missing', 'sync', 'rejected', 'cancelled', 'permission'])('offers an explicit browser fallback for a %s picker', async failure => {
    localStorage.setItem(downloadModeStorageKey, 'local');
    if (failure !== 'missing') picker(failure === 'sync' ? vi.fn(() => { throw new Error('host failed'); }) : vi.fn().mockRejectedValue(new DOMException('failed', failure === 'cancelled' ? 'AbortError' : failure === 'permission' ? 'NotAllowedError' : 'UnknownError')));
    await mount(); button('保存文件').click(); await done();
    expect(downloadBlob).not.toHaveBeenCalled(); expect(click).not.toHaveBeenCalled();
    if (failure === 'cancelled') {
      expect(document.querySelector('.delivery-feedback')?.textContent).toContain('取消选择');
      expect(document.querySelector('.toast-stack')?.textContent).not.toContain('已中止');
    }
    if (failure === 'permission') expect(document.querySelector('.delivery-feedback')?.textContent).toContain('保存权限');
    button('改用浏览器下载').click(); await done();
    expect(click).toHaveBeenCalledOnce(); expect(document.querySelector('a[title="再次下载"]')).not.toBeNull();
    expect(localStorage.getItem(downloadModeStorageKey)).toBe('local');
  });
  it('offers browser download after a disk failure and never reports a completed save', async () => {
    localStorage.setItem(downloadModeStorageKey, 'local');
    const writer = { write: vi.fn().mockRejectedValue(new Error('disk full')), close: vi.fn(), abort: vi.fn(async () => {}) };
    picker(vi.fn().mockResolvedValue({ createWritable: async () => writer }));
    await mount(); button('保存文件').click(); await done();
    expect(writer.abort).toHaveBeenCalledOnce(); expect(writer.close).not.toHaveBeenCalled();
    expect(document.querySelector('.delivery-feedback')?.textContent).toContain('写入本地文件失败');
    expect(document.querySelector('.toast-stack')?.textContent).not.toContain('已保存');
  });
  it('does not release a download on failed validation or show a save-picker fallback for network errors', async () => {
    vi.mocked(decryptIndex).mockResolvedValue({ version: 1, clips: [{ ...clip, contentHash: 'A'.repeat(43) }], deleted: [], updatedAt: 1 });
    await mount(); button('下载').click(); await done();
    expect(click).not.toHaveBeenCalled(); expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(document.querySelector('.toast-stack')?.textContent).toContain('摘要不匹配');
    expect(button('改用浏览器下载')).toBeNull();
  });
  it('aborts a pending picker promptly and ignores a handle granted after cancellation', async () => {
    localStorage.setItem(downloadModeStorageKey, 'local');
    let grant!: (handle: unknown) => void;
    picker(vi.fn(() => new Promise(resolve => { grant = resolve; })));
    await mount(); button('保存文件').click(); button('中止').click(); await done();
    const createWritable = vi.fn(); grant({ createWritable }); await Promise.resolve();
    expect(createWritable).not.toHaveBeenCalled(); expect(downloadBlob).not.toHaveBeenCalled();
    expect(document.querySelector('.toast-stack')?.textContent).toContain('已中止');
    expect(button('改用浏览器下载')).toBeNull();
  });
  it.each(['cancel', 'pagehide', 'switch clipboard'])('clears browser download progress on %s and ignores late events', async (action) => {
    const otherGroup = { ...fixture.group, id: 'group-b', name: '另一个剪贴板' };
    saveSavedGroups([fixture.group, otherGroup]);
    let report!: NonNullable<Parameters<typeof downloadBlob>[2]>;
    vi.mocked(downloadBlob).mockImplementation((_group, _id, progress, signal) => new Promise((_resolve, reject) => {
      report = progress!;
      report({ loaded: 1 });
      signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')), { once: true });
    }));
    await mount(); button('下载').click();
    await vi.waitFor(() => expect(downloadBlob).toHaveBeenCalledOnce());
    expect(document.querySelector('.transfer-status')?.textContent).toContain('33%');
    if (action === 'cancel') button('中止').click();
    if (action === 'pagehide') window.dispatchEvent(new Event('pagehide'));
    if (action === 'switch clipboard') {
      const select = document.querySelector<HTMLSelectElement>('.group-select')!;
      select.value = otherGroup.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    report({ loaded: 3 });
    expect(document.querySelector('.transfer-status')).toBeNull();
    if (action === 'switch clipboard') await vi.waitFor(() => expect(activeGroupId()).toBe(otherGroup.id));
    await done();
    report({ loaded: 3 });
    expect(document.querySelector('.transfer-status')).toBeNull();
    if (action === 'switch clipboard') expect(document.querySelector<HTMLSelectElement>('.group-select')?.value).toBe(otherGroup.id);
    if (action === 'switch clipboard') expect(document.querySelector('.transfer-diagnostics')).toBeNull();
    expect(click).not.toHaveBeenCalled(); expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(document.querySelector('a[download]')).toBeNull();
  });
  it('releases retry URLs when leaving a group or cleaning up the page', async () => {
    await mount(); button('下载').click(); await done();
    button('增加密钥').click(); expect(revoke).toHaveBeenCalledOnce(); expect(document.querySelector('a[download]')).toBeNull();
    document.querySelector<HTMLButtonElement>('.saved-group button')!.click();
    await vi.waitFor(() => expect(button('下载')?.disabled).toBe(false));
    button('下载').click(); await done(); dispose(); expect(revoke).toHaveBeenCalledTimes(2);
  });
  it('prepares an actual File and opens system sharing only on a new click', async () => {
    const { canShare, share } = shareAPIs(true);
    await mount(); button('准备分享').click(); await done();
    expect(share).not.toHaveBeenCalled(); expect(click).not.toHaveBeenCalled();
    const file = canShare.mock.calls[0][0].files![0];
    expect(file.name).toBe(clip.name); expect(file.type).toBe(clip.mime);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    button('系统分享').click(); expect(share).toHaveBeenCalledWith({ files: [file] }); await done();
    expect(document.querySelector('.toast-stack')?.textContent).toContain('已打开系统分享'); expect(downloadBlob).toHaveBeenCalledOnce();
  });
  it('hides file sharing when text sharing exists but the actual File is unsupported', async () => {
    const { share } = shareAPIs(false);
    await mount(); button('准备分享').click(); await done();
    expect(share).not.toHaveBeenCalled(); expect(button('系统分享')).toBeNull(); expect(button('准备分享')).toBeNull();
    expect(document.querySelector('a[title="下载文件"]')).not.toBeNull();
  });
});

describe('upload commit confirmation', () => {
  const send = async () => {
    await mount();
    const input=document.querySelector<HTMLTextAreaElement>('#composer-text')!;
    input.value='commit sample';input.dispatchEvent(new Event('input',{bubbles:true}));button('发送').click();
    await vi.waitFor(()=>expect(document.querySelector('.busy-indicator')).toBeNull());
  };
  it('retains completed ciphertext progress during the upload commit', async () => {
    let finishCommit!: () => void;
    vi.mocked(commitTransfer).mockImplementationOnce(() => new Promise(resolve => {
      finishCommit = () => resolve({ state: 'committed', targetHash: 'confirmed' } as Awaited<ReturnType<typeof commitTransfer>>);
    }));
    await mount();
    const input = document.querySelector<HTMLTextAreaElement>('#composer-text')!;
    input.value = 'pending commit';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    button('发送').click();
    await vi.waitFor(() => expect(commitTransfer).toHaveBeenCalledOnce());
    const status = () => document.querySelector('.transfer-status')?.textContent;
    expect(status()).toContain('46 B / 46 B (100%)');
    expect(status()).not.toContain('/秒');
    finishCommit();
    await vi.waitFor(() => expect(status()).toBeUndefined());
  });
  it('merges an index conflict up to three attempts', async () => {
    vi.mocked(commitTransfer).mockRejectedValueOnce(new ApiError(409,'index conflict')).mockRejectedValueOnce(new ApiError(409,'index conflict'));
    await send();expect(commitTransfer).toHaveBeenCalledTimes(3);expect(fetchIndex).toHaveBeenCalledTimes(3);expect(cancelTransfer).not.toHaveBeenCalled();
  });
  it('confirms a lost commit response from session status', async () => {
    vi.mocked(commitTransfer).mockRejectedValueOnce(new Error('response lost'));
    vi.mocked(getTransfer).mockResolvedValueOnce({state:'committed',targetHash:'confirmed'} as Awaited<ReturnType<typeof getTransfer>>);
    await send();expect(getTransfer).toHaveBeenCalledOnce();expect(cancelTransfer).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.clip-card')).toHaveLength(1);
  });
  it('refreshes the saved index when cleanup confirms a commit after status lookup failed', async () => {
    vi.mocked(commitTransfer).mockRejectedValueOnce(new Error('response lost'));
    vi.mocked(getTransfer).mockRejectedValueOnce(new Error('status response lost'));
    vi.mocked(cancelTransfer).mockResolvedValueOnce({state:'committed',targetHash:'confirmed'} as Awaited<ReturnType<typeof cancelTransfer>>);
    vi.mocked(decryptIndex).mockResolvedValueOnce({version:1,clips:[],deleted:[],updatedAt:1});
    vi.mocked(decryptIndex).mockImplementationOnce(async () => vi.mocked(encryptIndex).mock.lastCall![1]);
    await send();
    expect(fetchIndex).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('.clip-card')).toHaveLength(1);
    expect(document.querySelector('.toast-stack')?.textContent).toContain('已保存');
  });
  it('keeps background expiration cleanup separate from the pending upload session', async () => {
    let finishUpload!: (value: Awaited<ReturnType<typeof uploadTransferChunk>>) => void;
    vi.mocked(uploadTransferChunk).mockImplementationOnce(() => new Promise(resolve => {finishUpload=resolve;}));
    await mount();
    const input=document.querySelector<HTMLTextAreaElement>('#composer-text')!;
    input.value='pending upload';input.dispatchEvent(new Event('input',{bubbles:true}));button('发送').click();
    await vi.waitFor(()=>expect(uploadTransferChunk).toHaveBeenCalledOnce());
    const expired:ClipEntry={id:'expired',blobId:'expired',kind:'text',name:'text',mime:'text/plain',preview:'expired',size:7,encryptedSize:39,createdAt:1,updatedAt:1,expiresAt:2,pinned:false};
    vi.mocked(fetchIndex).mockResolvedValueOnce({hash:'remote-update',blob:''});
    vi.mocked(decryptIndex).mockResolvedValueOnce({version:1,clips:[expired],deleted:[],updatedAt:1});
    fixture.event({hash:'remote-update'});
    try {
      await vi.waitFor(()=>expect(saveIndex).toHaveBeenCalledOnce());
      expect(commitTransfer).not.toHaveBeenCalled();
    } finally {finishUpload({clipId:'upload-0',size:14,hash:''});}
    await vi.waitFor(()=>expect(document.querySelector('.busy-indicator')).toBeNull());
    expect(commitTransfer).toHaveBeenCalledOnce();
    expect(document.querySelectorAll('.clip-card')).toHaveLength(1);
  });
});
