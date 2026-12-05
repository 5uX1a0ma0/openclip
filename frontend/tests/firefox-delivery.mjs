import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const origin = process.env.OPENCLIP_TEST_ORIGIN || 'http://127.0.0.1:5187';
const downloads = process.env.OPENCLIP_DOWNLOAD_DIR || `/tmp/openclip-firefox-downloads-${Date.now()}`;
mkdirSync(downloads, { recursive: true });
const socket = new WebSocket(process.env.OPENCLIP_FIREFOX_DEBUG || 'ws://127.0.0.1:9239/session');
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Firefox connection timed out')), 10_000);
  socket.onopen = () => { clearTimeout(timer); resolve(); };
  socket.onerror = error => { clearTimeout(timer); reject(error); };
});
let sequence = 0; const pending = new Map();
socket.onmessage = event => {
  const data = JSON.parse(event.data); const request = pending.get(data.id);
  if (!request) return; pending.delete(data.id); clearTimeout(request.timer);
  if (data.type === 'error') request.reject(new Error(JSON.stringify(data))); else request.resolve(data.result);
};
const command = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Firefox timeout: ${method}`)); }, 30_000);
  pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
});
const decode = remote => {
  if (remote.type === 'object') return Object.fromEntries(remote.value.map(([key, value]) => [typeof key === 'string' ? key : decode(key), decode(value)]));
  if (remote.type === 'array') return remote.value.map(decode);
  return remote.value;
};
let context;
let sessionCreated = false;
const evaluate = async expression => {
  const result = await command('script.evaluate', { expression, target: { context }, awaitPromise: true });
  if (result.type === 'exception') throw new Error(JSON.stringify(result.exceptionDetails));
  return decode(result.result);
};
const until = async predicate => {
  for (let i = 0; i < 1200; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error('Firefox condition timed out');
};
const click = async expression => {
  await until(() => evaluate(`!document.querySelector('.toast')`));
  const point = await evaluate(`(async () => { const el = ${expression}; if (!el) throw new Error('Missing control'); el.scrollIntoView({block:'center'}); await new Promise(requestAnimationFrame); const r = el.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}; })()`);
  await command('input.performActions', { context, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', ...point, duration: 0 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
};
const card = name => `[...document.querySelectorAll('.clip-card')].find(el => el.querySelector('strong')?.textContent === ${JSON.stringify(name)})`;
const control = (name, title, tag = 'button') => `${card(name)}?.querySelector('${tag}[title="${title}"]')`;
try {
  const session = await command('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
  sessionCreated = true;
  console.log(`Firefox ${session.capabilities.browserVersion} connected`);
  context = (await command('browsingContext.getTree')).contexts[0].context;
  await command('browser.setDownloadBehavior', { downloadBehavior: { type: 'allowed', destinationFolder: downloads } });
  await command('browsingContext.navigate', { context, url: `${origin}/tests/delivery.html`, wait: 'none' });
  await until(() => evaluate(`window.ready && document.querySelectorAll('.clip-card').length === 3 && !document.querySelector('.busy-indicator')`));
  const expected = await evaluate('window.fixtureFiles'); const files = [];
  const downloaded = (filename, bytes) => {
    if (!existsSync(`${downloads}/${filename}`) || existsSync(`${downloads}/${filename}.part`)) return false;
    const actual = readFileSync(`${downloads}/${filename}`);
    // Firefox can create the final filename before its first bytes are written.
    return actual.length === bytes.length && bytes.every((byte, index) => actual[index] === byte);
  };
  for (const [name, bytes] of Object.entries(expected)) {
    assert.equal(existsSync(`${downloads}/${name}`), false, 'Use an empty download directory');
    await click(control(name, '下载'));
    await until(() => downloaded(name, bytes));
    assert.deepEqual([...readFileSync(`${downloads}/${name}`)], bytes);
    await until(() => evaluate(`!document.querySelector('.busy-indicator') && Boolean(${control(name, '再次下载', 'a')})`));
    const requests = await evaluate('window.blobRequests');
    await click(control(name, '再次下载', 'a'));
    const dot = name.lastIndexOf('.');
    const retryNames = [`${name.slice(0, dot)}(1)${name.slice(dot)}`, `${name.slice(0, dot)} (1)${name.slice(dot)}`];
    await until(() => retryNames.some(filename => downloaded(filename, bytes)));
    const retryName = retryNames.find(filename => downloaded(filename, bytes));
    assert.deepEqual([...readFileSync(`${downloads}/${retryName}`)], bytes);
    assert.equal(await evaluate('window.blobRequests'), requests);
    files.push({ name, bytes: bytes.length, diskContentVerified: true, retryWithoutFetch: true });
  }
  assert.equal(await evaluate('window.pickerCalls'), 0);
  await click(`document.querySelector('button[title="保存到本地"]')`);
  await until(() => evaluate(`localStorage.getItem('openlist-clipboard.download-mode.v1') === 'local'`));
  await click(control(Object.keys(expected)[0], '保存文件'));
  await until(() => evaluate(`!document.querySelector('.busy-indicator') && Boolean(document.querySelector('button[title="改用浏览器下载"]'))`));
  assert.equal(await evaluate('window.pickerCalls'), 1);
  const images = await evaluate('window.runImages()');
  await click(`document.querySelector('#copy-probe')`);
  await until(() => evaluate(`typeof window.copyState === 'object' && !window.copyState.readPending`));
  const clipboard = await evaluate('window.copyState');
  if (!clipboard.error) {
    assert.equal(clipboard.writeResolved, true); assert.equal(clipboard.mime, 'image/png');
    assert.equal(clipboard.width, 4); assert.equal(clipboard.height, 3);
  }
  const report = { date: new Date().toISOString(), browser: session.capabilities, files,
    defaultSkippedRejectingPicker: true, explicitLocalSaveFallback: true, images, clipboard, externalApplicationPaste: 'not tested', physicalDevices: 'not tested' };
  writeFileSync(process.env.OPENCLIP_DELIVERY_REPORT || '/tmp/openclip-firefox-delivery-results.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (context) console.error(await evaluate(`({ready:window.ready,requests:window.testRequests,cards:document.querySelectorAll('.clip-card').length,text:document.body.innerText.slice(0,3000)})`));
  throw error;
} finally {
  if (sessionCreated) await command('session.end').catch(() => undefined);
  socket.close();
}
