import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const origin = process.env.OPENCLIP_TEST_ORIGIN || 'http://127.0.0.1:5187';
const debug = process.env.OPENCLIP_CHROME_DEBUG || 'http://127.0.0.1:9247';
const downloads = process.env.OPENCLIP_DOWNLOAD_DIR || '/tmp/openclip-delivery-downloads';
mkdirSync(downloads, { recursive: true });
const tabs = await (await fetch(`${debug}/json/list`, { signal: AbortSignal.timeout(30_000) })).json();
const socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Chromium connection timed out')), 30_000);
  socket.onopen = () => { clearTimeout(timer); resolve(); };
  socket.onerror = error => { clearTimeout(timer); reject(error); };
});
let sequence = 0;
const pending = new Map(); const begun = []; const completed = new Set();
socket.onmessage = event => {
  const data = JSON.parse(event.data);
  if (data.method === 'Runtime.exceptionThrown') console.error('Browser exception:', JSON.stringify(data.params.exceptionDetails));
  if (data.method === 'Browser.downloadWillBegin') begun.push(data.params);
  if (data.method === 'Browser.downloadProgress' && data.params.state === 'completed') completed.add(data.params.guid);
  if (!data.id) return;
  const request = pending.get(data.id); if (!request) return;
  pending.delete(data.id); clearTimeout(request.timer);
  if (data.error) request.reject(new Error(JSON.stringify(data.error))); else request.resolve(data.result);
};
const command = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30_000);
  pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression => {
  const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
};
const until = async predicate => {
  for (let i = 0; i < 1200; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('Browser condition timed out');
};
const click = async selectorExpression => {
  // Transient toasts can cover controls in the small headless viewport.
  await until(() => evaluate(`!document.querySelector('.toast')`));
  const rect = await evaluate(`(async () => { const el = ${selectorExpression}; if (!el) throw new Error('Control missing'); el.scrollIntoView({block:'center'}); await new Promise(requestAnimationFrame); const r = el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', ...rect, button: 'left', clickCount: 1 });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...rect, button: 'left', clickCount: 1 });
};
const card = name => `[...document.querySelectorAll('.clip-card')].find(el => el.querySelector('strong')?.textContent === ${JSON.stringify(name)})`;
const control = (name, title, tag = 'button') => `${card(name)}?.querySelector('${tag}[title="${title}"]')`;
if (process.argv.includes('--status')) {
  console.log(await evaluate(`({ready:window.ready,url:location.href,requests:window.testRequests,cards:document.querySelectorAll('.clip-card').length,text:document.body.innerText.slice(0,3000)})`));
  socket.close(); process.exit(0);
}
try {
  await command('Page.enable');
  await command('Runtime.enable');
  await command('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true });
  await command('Page.navigate', { url: `${origin}/tests/delivery.html` });
  await until(() => evaluate(`window.ready && document.querySelectorAll('.clip-card').length === 3 && !document.querySelector('.busy-indicator')`));
  const expected = await evaluate('window.fixtureFiles');
  const files = [];
  for (const [name, bytes] of Object.entries(expected)) {
    const before = begun.length;
    await click(control(name, '下载'));
    await until(() => begun.length === before + 1 && completed.has(begun.at(-1).guid));
    const download = begun.at(-1);
    assert.equal(download.suggestedFilename, name);
    assert.deepEqual([...readFileSync(`${downloads}/${download.guid}`)], bytes);
    await until(() => evaluate(`!document.querySelector('.busy-indicator') && Boolean(${control(name, '再次下载', 'a')})`));
    const requests = await evaluate('window.blobRequests');
    await click(control(name, '再次下载', 'a'));
    await until(() => begun.length === before + 2 && completed.has(begun.at(-1).guid));
    assert.deepEqual([...readFileSync(`${downloads}/${begun.at(-1).guid}`)], bytes);
    assert.equal(await evaluate('window.blobRequests'), requests);
    files.push({ name, bytes: bytes.length, diskContentVerified: true, retryWithoutFetch: true });
  }
  assert.equal(await evaluate('window.pickerCalls'), 0);
  await click(`document.querySelector('button[title="保存到本地"]')`);
  await until(() => evaluate(`localStorage.getItem('openlist-clipboard.download-mode.v1') === 'local'`));
  await click(control(Object.keys(expected)[0], '保存文件'));
  await until(() => evaluate(`!document.querySelector('.busy-indicator') && Boolean(document.querySelector('button[title="改用浏览器下载"]'))`));
  assert.equal(await evaluate('window.pickerCalls'), 1);
  assert.equal(await evaluate(`localStorage.getItem('openlist-clipboard.download-mode.v1')`), 'local');
  const images = await evaluate('window.runImages()');
  await command('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await click(`document.querySelector('#copy-probe')`);
  await until(() => evaluate(`typeof window.copyState === 'object' && !window.copyState.readPending`));
  const clipboard = await evaluate('window.copyState');
  assert.equal(clipboard.error, undefined);
  assert.equal(clipboard.writeResolved, true);
  assert.equal(clipboard.mime, 'image/png');
  assert.equal(clipboard.width, 4); assert.equal(clipboard.height, 3);
  const report = { date: new Date().toISOString(), browser: await command('Browser.getVersion'), files,
    defaultSkippedRejectingPicker: true, explicitLocalSaveFallback: true, images, clipboard, externalApplicationPaste: 'not tested', physicalDevices: 'not tested' };
  writeFileSync(process.env.OPENCLIP_DELIVERY_REPORT || '/tmp/openclip-delivery-results.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(await evaluate(`({ready:window.ready,url:location.href,cards:document.querySelectorAll('.clip-card').length,text:document.body.innerText.slice(0,3000)})`));
  throw error;
} finally { socket.close(); }
