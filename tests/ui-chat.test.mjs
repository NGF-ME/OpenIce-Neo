import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
// The pages load page.js, then attachments.js, then their own script; the tests do the same.
const pageSource = readFileSync(new URL('../public/page.js', import.meta.url), 'utf8');
const kitSource = readFileSync(new URL('../public/attachments.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const RETRY_DELAY = 5000;   // the page's own retry after a lost connection; reveal pauses are shorter

// A small stand-in for the DOM. Rows are 50px tall and stacked from the top of their parent, which is
// all the layout the page script asks about (getBoundingClientRect on the list and on its rows).
const ROW = 50;
class Element {
  constructor(tagName = 'div') { this.tagName = tagName.toUpperCase(); }
  children = []; listeners = {}; style = {}; value = ''; disabled = false; parentNode = null;
  textContent = ''; className = ''; scrollHeight = 100; scrollTop = 0; clientHeight = 100; classes = new Set();
  wipes = 0; scrolls = []; attributes = {};
  classList = { add: x => this.classes.add(x), remove: x => this.classes.delete(x),
    toggle: (x, on) => on ? this.classes.add(x) : this.classes.delete(x) };
  set innerHTML(value) { this.wipes++; for (const child of this.children) child.parentNode = null; this.children = []; }
  append(...items) { for (const item of items) this.insertBefore(item, null); }
  insertBefore(item, before) {
    item.remove();
    const index = before ? this.children.indexOf(before) : -1;
    if (index < 0) this.children.push(item); else this.children.splice(index, 0, item);
    item.parentNode = this;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...items) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...items); }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  showModal() { this.open = true; this.opened = (this.opened || 0) + 1; }
  close() { this.open = false; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; if (name === 'src') this.src = ''; }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  querySelector(tag) {
    for (const child of this.children) {
      if (child.tagName === tag.toUpperCase()) return child;
      const found = child.querySelector(tag);
      if (found) return found;
    }
    return null;
  }
  getBoundingClientRect() {
    const top = this.parentNode ? this.parentNode.children.indexOf(this) * ROW - this.parentNode.scrollTop : 0;
    return { top, bottom: top + ROW };
  }
  // Like a browser: clamp to the end of the content, then tell the page that the viewport moved.
  scrollTo(options) {
    this.scrolls.push(options);
    this.scrollTop = Math.max(0, Math.min(options.top, this.scrollHeight - this.clientHeight));
    this.listeners.scroll?.();
  }
  focus() { Element.active = this; }
}

// Stand-ins for the browser's image and audio machinery, so the tests can feed the page synthetic
// files: a picture's size is written in its name ("…-2400x1200.png"), a name with 坏 cannot be
// decoded; an "audio" file is the JSON { seconds }, anything else cannot be decoded.
function mediaRig({ imageBytes = 1000 } = {}) {
  const rig = { drawn: [], encoded: [], offline: [], urls: 0, revoked: [] };
  rig.createImageBitmap = async file => {
    const size = /(\d+)x(\d+)/.exec(file.name);
    if (!size || file.name.includes('坏')) throw new Error('cannot decode');
    return { width: Number(size[1]), height: Number(size[2]), close() {} };
  };
  rig.canvas = element => Object.assign(element, {
    getContext: () => ({
      set fillStyle(value) { rig.drawn.push(['fillStyle', value]); },
      fillRect: (...args) => rig.drawn.push(['fillRect', ...args]),
      drawImage: (bitmap, ...args) => rig.drawn.push(['drawImage', ...args])
    }),
    toBlob(callback, type, quality) {
      rig.encoded.push({ type, quality, width: element.width, height: element.height });
      callback(new Blob([new Uint8Array(typeof imageBytes === 'function' ? imageBytes(element) : imageBytes)], { type }));
    }
  });
  rig.AudioContext = class {
    async decodeAudioData(buffer) {
      try { return { duration: JSON.parse(new TextDecoder().decode(buffer)).seconds, numberOfChannels: 2, sampleRate: 44100 }; }
      catch { throw new Error('cannot decode'); }
    }
    close() {}
  };
  rig.OfflineAudioContext = class {
    constructor(channels, length, rate) { rig.offline.push([channels, length, rate]); this.length = length; this.destination = {}; }
    createBufferSource() { return { connect() {}, start() {} }; }
    async startRendering() { const samples = Float32Array.from({ length: this.length }, (_, i) => Math.sin(i / 10)); return { getChannelData: () => samples }; }
  };
  rig.URL = { createObjectURL: () => `blob:synthetic/${++rig.urls}`, revokeObjectURL: url => rig.revoked.push(url) };
  return rig;
}
const picture = (name = '合成-2400x1200.png') => new File([new Uint8Array([1, 2, 3])], name, { type: 'image/png' });
const recording = (seconds, name = '合成.m4a') => new File([JSON.stringify({ seconds })], name, { type: 'audio/mp4' });
const CAPS = { image: true, audio: true, maxImages: 4, imageMaxBytes: 3_145_728, audioMaxBytes: 10_485_760, audioMaxSeconds: 300,
  messageMaxBytes: 8_388_608 };

// The line under a message that says how its delivery is going, and a button on that line.
const delivery = message => message.children.find(part => part.className.split(' ')[0] === 'delivery');
const action = (message, label) => delivery(message).children.find(button => button.textContent === label);
const texts = ui => ui.messages().map(message => message.children[0].textContent);

// Runs the page script against a scripted backend.
//   modes    what POST /api/chat does, call by call: 'stream' (default; the test feeds events),
//            'ack' (202 + queued ack), 'badack' (an ack for some other request), 'http500', 'http413', 'network'
//   initial  the messages the first /api/state returns
//   token    when set, every request without this bearer token gets 401
//   caps     the `attachments` field of /api/state (left out of the state when undefined)
//   uploads  what POST /api/attachments does, call by call: 'ok' (default), 'http500', 'http413',
//            'network', 'hold' (stays open until releaseUpload())
//   kit      load attachments.js first, as index.html does (default true)
// Timers are held, not run: reveal()/revealNext() fire the short "typing" pauses, retryNow() the 5s
// retry. wait(ms) moves the page's clock without firing anything.
async function setup(storage = new Map(), modes = ['stream'], initial = [],
  { token = '', caps, uploads = [], restarts = [], kit = true, imageBytes, name = '小测', timezone = 'Asia/Tokyo', setupRequired = false } = {}) {
  const elements = new Map();
  const get = key => { if (!elements.has(key)) elements.set(key, new Element()); return elements.get(key); };
  get('#viewer').append(new Element('img'));
  for (const id of ['#pickImageItem', '#pickAudioItem']) get('#attachMenu').append(get(id));
  // what index.html marks hidden to begin with
  for (const id of ['#attach', '#attachMenu', '#tray', '#menu', '#jump', '#restartBar']) get(id).hidden = true;
  const controllers = [], sent = [], stateCalls = [], alerts = [], restarted = [], uploaded = [], fetched = [];
  const timers = new Map();
  const documentListeners = {};
  const heading = new Element('h1');
  heading.setAttribute('data-name', '{name}');
  const named = [heading], moved = [];
  const rig = mediaRig({ imageBytes });
  const document = { querySelector: get, hidden: false, title: 'OpenIce-Neo', querySelectorAll: () => named, get activeElement() { return Element.active; },
    createElement: tag => tag === 'canvas' ? rig.canvas(new Element(tag)) : new Element(tag),
    addEventListener(name, handler) { documentListeners[name] = handler; } };
  let stateMessages = initial, stateQueued = [], stateStatuses = {}, stateClosed = false, poll, timerId = 0, now = 1_000_000;
  let stateCaps = caps, uploadId = 0, holding = null;
  const context = vm.createContext({
    document,
    Blob, File, URL: rig.URL, createImageBitmap: rig.createImageBitmap,
    AudioContext: rig.AudioContext, OfflineAudioContext: rig.OfflineAudioContext,
    localStorage: { getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    setInterval: callback => { poll = callback; },
    setTimeout: (callback, ms) => { timers.set(++timerId, { callback, ms }); return timerId; },
    clearTimeout: id => { timers.delete(id); },
    performance: { now: () => now },
    alert: text => { alerts.push(text); },
    TextDecoder, Uint8Array, location: { replace: path => moved.push(path) },
    fetch: async (path, options = {}) => {
      if (setupRequired) return { ok: false, status: 503, json: async () => ({ error: 'setup_required', message: '还没有完成设置' }) };
      if (token && options.headers?.Authorization !== `Bearer ${token}`) {
        return { ok: false, status: 401, json: async () => ({ error: '访问口令不正确' }) };
      }
      if (path.startsWith('/api/state')) {
        stateCalls.push(path);
        return { ok: true, json: async () => ({ messages: stateMessages, pendingMessages: stateQueued, model: 'mock',
          requestStatuses: stateStatuses, closed: stateClosed, persona_name: name, greeting: ['合成的第一行', '合成的第二行'], timezone, ...(stateCaps !== undefined ? { attachments: stateCaps } : {}) }) };
      }
      if (path === '/api/attachments') {
        const mode = uploads.shift() || 'ok';
        uploaded.push({ type: options.headers['Content-Type'], body: options.body, mode, authorization: options.headers.Authorization });
        if (mode === 'network') throw new TypeError('Failed to fetch');
        if (mode === 'http500') return { ok: false, status: 500, json: async () => ({ error: '合成的上传失败' }) };
        if (mode === 'http413') return { ok: false, status: 413, json: async () => ({ error: '文件太大' }) };
        if (mode === 'hold') await new Promise(resolve => { holding = resolve; });
        const kind = options.headers['Content-Type'].startsWith('audio') ? 'audio' : 'image';
        const id = `att_${String(++uploadId).padStart(32, '0')}`;
        return { ok: true, status: 201, json: async () => ({ id, kind, mime: options.headers['Content-Type'], bytes: options.body.size,
          ...(kind === 'audio' ? { seconds: 3 } : {}) }) };
      }
      if (path.startsWith('/api/attachments/')) {
        fetched.push({ path, authorization: options.headers?.Authorization });
        return { ok: true, blob: async () => new Blob([new Uint8Array([9])]) };
      }
      if (path === '/api/relationship/restart') {
        const mode = restarts.shift() || 'ok';
        restarted.push({ method: options.method, body: JSON.parse(options.body) });
        if (mode === 'hold') await new Promise(resolve => { holding = resolve; });
        if (mode === 'network') throw new TypeError('Failed to fetch');
        if (mode === 'http500') return { ok: false, status: 500, json: async () => ({ error: '合成的删除失败' }) };
        stateClosed = false;
        if (mode === 'lost') throw new TypeError('Failed to fetch');
        if (mode === 'http409') return { ok: false, status: 409, json: async () => ({ error: '关系没有结束' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (path === '/api/health') return { ok: true, json: async () => ({ ok: true }) };
      assert.equal(path, '/api/chat');
      const body = JSON.parse(options.body);
      sent.push(body);
      const mode = modes.shift() || 'stream';
      if (mode === 'network') throw new TypeError('Failed to fetch');
      if (mode === 'http500') return { ok: false, status: 500, json: async () => ({ error: '服务器开小差了' }) };
      if (mode === 'http413') return { ok: false, status: 413, json: async () => ({ error: '单条消息的附件超过大小上限' }) };
      if (mode === 'ack' || mode === 'badack') return { ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ type: 'ack', status: 'queued', request_id: mode === 'ack' ? body.request_id : 'not-this-request-0000' }) };
      const stream = new ReadableStream({ start(controller) { controllers.push(controller); } });
      return { ok: true, headers: { get: () => 'application/x-ndjson' }, body: stream };
    }
  });
  vm.runInContext(pageSource, context);
  if (kit) vm.runInContext(kitSource, context);
  vm.runInContext(source, context);
  await tick();
  const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
  // Fire the held timers whose delay matches, once; answers how many there were.
  const fire = async match => {
    const due = [...timers].filter(([, timer]) => match(timer.ms));
    for (const [id, timer] of due) { timers.delete(id); timer.callback(); }
    await tick();
    return due.length;
  };
  return { heading, moved, get, storage, controllers, sent, stateCalls, alerts, restarted, document, rig, uploaded, fetched,
    setCaps: value => { stateCaps = value; },
    releaseUpload: async () => { holding?.(); holding = null; await settle(); },
    // Choose files in one of the two pickers, as the browser's change event would deliver them.
    pick: async (picker, files) => { get(picker).listeners.change({ target: { files, value: 'chosen' } }); await settle(); },
    cards: () => get('#cards').children,
    note: () => get('#trayNote').textContent,
    setMessages: value => { stateMessages = value; }, setQueued: value => { stateQueued = value; },
    setStatuses: value => { stateStatuses = value; }, setClosed: value => { stateClosed = value; },
    setToken: value => { token = value; },
    sync: async () => { poll(); await tick(); },
    wait: ms => { now += ms; },
    timers: () => [...timers.values()].map(timer => timer.ms),
    revealNext: () => fire(ms => ms < RETRY_DELAY),
    reveal: async () => { while (await fire(ms => ms < RETRY_DELAY)); },
    retryNow: () => fire(ms => ms === RETRY_DELAY),
    setHidden: async value => { document.hidden = value; documentListeners.visibilitychange(); await tick(); },
    submit: value => { get('#input').value = value; get('#composer').listeners.submit({ preventDefault() {} }); },
    send: async value => { get('#input').value = value; get('#composer').listeners.submit({ preventDefault() {} }); await settle(); },
    // The list also holds time markers and notices; a message is a row whose class starts with "message".
    rows: kind => get('#messages').children.filter(row => row.className.split(' ')[0] === kind),
    messages: () => get('#messages').children.filter(row => row.className.split(' ')[0] === 'message'),
    event: (index, value) => controllers[index].enqueue(new TextEncoder().encode(JSON.stringify(value) + '\n')),
    pending: () => JSON.parse(storage.get('openice-pending-turns') || '[]') };
}

test('the page takes the name and the timezone from the state, and keeps neutral wording until then', async () => {
  const at = '2026-10-03T15:30:00.000Z';       // the 4th in Tokyo
  const ui = await setup(new Map(), ['stream'], [{ id: 1, role: 'user', content: '合成', request_id: null, created_at: at }], { name: '$& 小测' });
  assert.deepEqual([ui.heading.textContent, ui.document.title, ui.get('#input').placeholder], ['$& 小测', '$& 小测', '跟$& 小测说点什么…']);
  assert.match(ui.rows('time')[0].textContent, /10月4日 00:30$/);
  const early = await setup(new Map(), ['stream'], [], { token: 'synthetic-token' });
  assert.deepEqual([early.heading.textContent, early.document.title], ['', 'OpenIce-Neo'], 'nothing is known before the token is entered');
});

test('when setup has been opened again the chat page goes to the setup page', async () => {
  const ui = await setup(new Map(), ['stream'], [], { setupRequired: true });
  assert.deepEqual([...new Set(ui.moved)], ['/setup.html']);
});

test('WebUI accepts another message during inference and renders queued delivery plus later replies', async () => {
  const ui = await setup(new Map(), ['stream', 'ack']);
  ui.submit('在干嘛'); await tick();
  assert.equal(ui.messages().length, 1);
  assert.equal(ui.get('#send').disabled, false);
  ui.event(0, { type: 'token', content: '不会显示的半句' }); await tick();
  assert.equal(ui.messages().length, 1);
  ui.submit('还有一件事'); await tick();
  assert.equal(ui.sent.length, 2);
  assert.equal(ui.messages().length, 2);
  assert.match(delivery(ui.messages()[1]).textContent, /已送达/);
  const second = ui.pending().at(-1);
  ui.setQueued([{ request_id: second.id, content: second.content, created_at: second.created_at }]);
  await ui.sync();
  assert.equal(ui.messages().length, 2);
  const first = ui.sent[0];
  ui.event(0, { type: 'done', content: '等你啊。' });
  ui.setMessages([
    { id: 1, role: 'user', content: first.message, request_id: first.request_id, created_at: '2026-10-03T01:00:00.000Z' },
    { id: 2, role: 'assistant', content: '等你啊。', request_id: null, created_at: '2026-10-03T01:00:03.000Z' }
  ]);
  ui.controllers[0].close(); await tick(); await tick();
  await ui.reveal();          // a fresh reply waits out a short typing pause before it is shown
  assert.equal(ui.messages().length, 3);
  ui.setQueued([]);
  ui.setMessages([
    { id: 1, role: 'user', content: first.message, request_id: first.request_id, created_at: '2026-10-03T01:00:00.000Z' },
    { id: 2, role: 'assistant', content: '等你啊。', request_id: null, created_at: '2026-10-03T01:00:03.000Z' },
    { id: 3, role: 'user', content: second.content, request_id: second.id, created_at: second.created_at },
    { id: 4, role: 'assistant', content: '嗯？', request_id: null, created_at: '2026-10-03T01:00:04.000Z' },
    { id: 5, role: 'assistant', content: '你说。', request_id: null, created_at: '2026-10-03T01:00:05.000Z' }
  ]);
  await ui.sync();
  assert.equal(ui.pending().length, 0, 'delivery is settled by the state, before any reply is revealed');
  await ui.reveal();
  assert.equal(ui.messages().length, 5);
  assert.equal(ui.pending().length, 0);
});

test('a failed WebUI message survives reload and retry reuses request_id', async () => {
  const original = await setup();
  original.submit('再试一次'); await tick();
  const id = original.pending()[0].id;
  original.event(0, { type: 'error', error: '模型暂时不可用' });
  original.controllers[0].close(); await tick(); await tick();
  assert.match(delivery(original.messages()[0]).textContent, /发送失败/);
  const restored = await setup(original.storage);
  assert.equal(restored.sent.length, 0);
  action(restored.messages()[0], '重试').listeners.click(); await tick();
  assert.equal(restored.sent[0].request_id, id);
  assert.equal(restored.get('#send').disabled, false);
  restored.controllers[0].error(new Error('network lost')); await tick();
  assert.match(delivery(restored.messages()[0]).textContent, /连接中断/);
});

test('closed state still disables composing without duplicating the closed reply', async () => {
  const ui = await setup();
  ui.submit('在干嘛'); await tick();
  const requestId = ui.sent[0].request_id;
  ui.event(0, { type: 'done', content: '关系已结束', closed: true });
  ui.setMessages([
    { id: 1, role: 'user', content: '在干嘛', request_id: requestId, created_at: '2026-10-03T01:00:00.000Z' },
    { id: 2, role: 'assistant', content: '关系已结束', request_id: null, created_at: '2026-10-03T01:00:01.000Z' }
  ]);
  ui.controllers[0].close(); await tick(); await tick();
  ui.submit('还在吗');
  assert.equal(ui.sent.length, 1);
  assert.equal(ui.get('#input').disabled, true);
  assert.equal(ui.get('#send').disabled, true);
  assert.equal(ui.rows('notice').length, 0, 'her closing reply is on its way: no separate marker meanwhile');
  await ui.reveal();
  assert.equal(ui.messages().length, 2);
  assert.equal(ui.rows('notice').length, 0, 'her closing reply is already there: no second marker');
});

// --- delivery: one id per message, resend with the same id, polling settles it -------------------

const SERVER_ID_RULE = /^[a-zA-Z0-9-]{16,80}$/;   // what the backend accepts as request_id
const turn = (id, status, content = `合成：${status}`) => ({ id, content, status, created_at: '2026-10-03T01:00:00.000Z' });
const ack = (ui, index, call = index) => ui.event(index, { type: 'ack', status: 'processing', request_id: ui.sent[call].request_id });

test('every message carries its own request id and is kept in the browser until it is confirmed', async () => {
  const ui = await setup(new Map(), ['stream', 'ack']);
  ui.submit('第一句'); ui.submit('第二句'); await tick();
  assert.deepEqual(ui.sent.map(body => Object.keys(body).sort()), [['message', 'request_id'], ['message', 'request_id']]);
  assert.deepEqual(ui.sent.map(body => body.message), ['第一句', '第二句']);
  for (const body of ui.sent) assert.match(body.request_id, SERVER_ID_RULE);
  assert.notEqual(ui.sent[0].request_id, ui.sent[1].request_id);
  assert.deepEqual(ui.pending().map(item => [item.id, item.content]), ui.sent.map(body => [body.request_id, body.message]));
});

test('after a reload unconfirmed messages are sent again under the same id; failed ones wait for a decision', async () => {
  const kept = [turn('reload-sending-0001', 'sending'), turn('reload-uncertain-01', 'uncertain'),
    turn('reload-failed-00001', 'failed'), turn('reload-delivered-01', 'delivered')];
  const ui = await setup(new Map([['openice-pending-turns', JSON.stringify(kept)]]), ['stream', 'stream']);
  assert.deepEqual(ui.sent.map(body => [body.request_id, body.message]),
    [['reload-sending-0001', '合成：sending'], ['reload-uncertain-01', '合成：uncertain']]);
  assert.equal(ui.messages().length, 4, 'all four are still on the page');
  assert.match(delivery(ui.messages()[2]).textContent, /发送失败/);
  assert.match(delivery(ui.messages()[3]).textContent, /已送达/);
});

test('a connection lost before the server accepted a message keeps it and retries by itself with the same id', async () => {
  const ui = await setup(new Map(), ['network', 'stream']);
  ui.submit('断线时说的话'); await tick(); await tick();
  const [lost] = ui.pending();
  assert.equal(lost.status, 'uncertain');
  assert.match(delivery(ui.messages()[0]).textContent, /连接中断/);
  assert.equal(ui.get('#status').textContent, '连接中断，正在重连');
  assert.deepEqual(ui.timers(), [RETRY_DELAY]);
  const asked = ui.stateCalls.length;
  await ui.retryNow();
  assert.equal(ui.stateCalls.length, asked + 1, 'asks the server what it has before sending again');
  assert.deepEqual(ui.sent.map(body => [body.request_id, body.message]), [[lost.id, lost.content], [lost.id, lost.content]]);
  ack(ui, 0, 1); await tick();
  assert.equal(ui.pending()[0].status, 'delivered');
  assert.match(delivery(ui.messages()[0]).textContent, /已送达/);
});

test('a connection lost after the server accepted a message sends nothing twice', async () => {
  const ui = await setup();
  ui.submit('已经送到的话'); await tick();
  ack(ui, 0); await tick();
  ui.controllers[0].error(new Error('network lost')); await tick(); await tick();
  assert.equal(ui.pending()[0].status, 'delivered');
  assert.equal(ui.sent.length, 1);
  assert.deepEqual(ui.timers(), [], 'no retry is scheduled: the reply will come through the state poll');
  assert.equal(ui.get('#status').textContent, '已送达，等她回话');
});

test('a reply stream that ends without a reply: retried if the message was not accepted, left alone if it was', async () => {
  const lost = await setup();
  lost.submit('半路断掉'); await tick();
  lost.controllers[0].close(); await tick(); await tick();
  assert.equal(lost.pending()[0].status, 'uncertain');
  assert.deepEqual(lost.timers(), [RETRY_DELAY]);

  const accepted = await setup();
  accepted.submit('半路断掉'); await tick();
  ack(accepted, 0); await tick();
  accepted.controllers[0].close(); await tick(); await tick();
  assert.equal(accepted.pending()[0].status, 'delivered');
  assert.deepEqual(accepted.timers(), []);
  assert.equal(accepted.sent.length, 1);
});

test('a queue acknowledgement for some other request is not taken as delivery', async () => {
  const ui = await setup(new Map(), ['badack']);
  ui.submit('排队的话'); await tick(); await tick();
  assert.equal(ui.pending()[0].status, 'uncertain');
  assert.deepEqual(ui.timers(), [RETRY_DELAY]);
});

test('a message the server refuses is marked failed, is not retried by itself, and can be given up', async () => {
  const ui = await setup(new Map(), ['http500']);
  ui.submit('会被拒绝的话'); await tick(); await tick();
  assert.equal(ui.pending()[0].status, 'failed');
  assert.match(delivery(ui.messages()[0]).textContent, /发送失败/);
  assert.equal(ui.get('#status').textContent, '服务器开小差了');
  assert.deepEqual(ui.timers(), []);
  action(ui.messages()[0], '放弃').listeners.click();
  assert.equal(ui.pending().length, 0);
  assert.equal(ui.messages().length, 0);
});

test('pressing retry twice sends once', async () => {
  const storage = new Map([['openice-pending-turns', JSON.stringify([turn('retry-twice-000001', 'failed')])]]);
  const ui = await setup(storage);
  const retry = action(ui.messages()[0], '重试');
  retry.listeners.click(); retry.listeners.click(); await tick();
  assert.equal(ui.sent.length, 1);
  assert.equal(ui.sent[0].request_id, 'retry-twice-000001');
});

test('a 401 while sending keeps the message, and it goes out under the same id once the token is entered', async () => {
  const ui = await setup();
  ui.setToken('synthetic-token');
  ui.submit('口令失效时说的话'); await tick(); await tick();
  const [kept] = ui.pending();
  assert.equal(kept.status, 'uncertain');
  assert.equal(ui.get('#tokenDialog').open, true);
  assert.equal(ui.sent.length, 0, 'the refused attempt never reached the chat handler');
  assert.deepEqual(ui.timers(), [], 'no blind retry without a token');
  ui.get('#tokenInput').value = 'synthetic-token';
  ui.get('#tokenForm').listeners.submit({ preventDefault() {} }); await tick(); await tick();
  assert.equal(ui.get('#tokenDialog').open, false);
  assert.deepEqual(ui.sent.map(body => [body.request_id, body.message]), [[kept.id, kept.content]]);
});

test('the state poll asks about pending ids and drops the local copy once the server knows the message', async () => {
  const ui = await setup(new Map(), ['network']);
  ui.submit('问一下状态'); await tick(); await tick();
  const [asked] = ui.pending();
  await ui.sync();
  assert.ok(ui.stateCalls.at(-1).endsWith(`?request_ids=${asked.id}`), ui.stateCalls.at(-1));
  assert.equal(ui.pending().length, 1, 'the server has not seen it: kept');
  ui.setStatuses({ [asked.id]: 'unknown' });
  await ui.sync();
  assert.equal(ui.pending().length, 1, '"unknown" is not knowing');
  ui.setStatuses({ [asked.id]: 'queued' });
  ui.setQueued([{ request_id: asked.id, content: asked.content, created_at: asked.created_at }]);
  await ui.sync();
  assert.equal(ui.pending().length, 0);
  assert.deepEqual(ui.timers(), [], 'its retry is cancelled');
  assert.equal(ui.messages().length, 1, 'shown once, now from the server queue');
  assert.match(delivery(ui.messages()[0]).textContent, /已送达/);
  assert.equal(ui.sent.length, 1, 'never sent a second time');
});

test('clearing the dialogue is refused while a message is unconfirmed, and only hides what is there', async () => {
  const ui = await setup(new Map(), ['network'], [
    { id: 1, role: 'user', content: '合成 1', request_id: 'clear-chat-00000001', created_at: '2026-10-03T01:01:00.000Z' },
    { id: 2, role: 'assistant', content: '合成 2', request_id: null, created_at: '2026-10-03T01:02:00.000Z' }]);
  ui.submit('还没确认的话'); await tick(); await tick();
  ui.get('#clearChat').listeners.click();
  assert.equal(ui.alerts.length, 1);
  assert.equal(ui.messages().length, 3);
  assert.ok(action(ui.messages()[2], '重试'), 'the unconfirmed message is still there with its retry');
  ui.setStatuses({ [ui.pending()[0].id]: 'completed' });
  ui.setMessages([
    { id: 1, role: 'user', content: '合成 1', request_id: 'clear-chat-00000001', created_at: '2026-10-03T01:01:00.000Z' },
    { id: 2, role: 'assistant', content: '合成 2', request_id: null, created_at: '2026-10-03T01:02:00.000Z' },
    { id: 3, role: 'user', content: '还没确认的话', request_id: ui.pending()[0].id, created_at: '2026-10-03T01:03:00.000Z' }]);
  await ui.sync();
  ui.get('#clearChat').listeners.click();
  assert.equal(ui.alerts.length, 1);
  assert.equal(ui.messages().length, 0);
  assert.equal(ui.rows('welcome').length, 1);
  assert.deepEqual(ui.rows('welcome')[0].children.map(line => line.textContent), ['合成的第一行', '合成的第二行'], 'as the state words it');
});

// --- message list rendering (问题 1a：消息列表跳回顶部) -------------------------------------------

const row = (id, role, content) => ({ id, role, content, request_id: null,
  created_at: `2026-10-03T01:${String(id).padStart(2, '0')}:00.000Z` });
const rowsUpTo = (first, last) => Array.from({ length: last - first + 1 }, (_, index) =>
  row(first + index, (first + index) % 2 ? 'user' : 'assistant', `合成消息 ${first + index}`));

// What a browser does when the reader scrolls: move the viewport, then deliver a scroll event.
function scrollList(list, top) {
  list.scrollTop = top;
  list.listeners.scroll();
}

test('a refresh keeps the rows already on the page instead of rebuilding the list', async () => {
  const ui = await setup();
  const list = ui.get('#messages');
  ui.setMessages(rowsUpTo(1, 4));
  await ui.sync(); await ui.reveal();
  const before = [...ui.messages()];
  const wipes = list.wipes;
  assert.equal(before.length, 4);
  ui.setMessages(rowsUpTo(1, 6));
  await ui.sync(); await ui.reveal();
  assert.equal(ui.messages().length, 6);
  before.forEach((node, index) => assert.equal(ui.messages()[index], node, `row ${index} must be the same element`));
  assert.equal(list.wipes, wipes, 'the list must never be emptied once it has content');
  ui.submit('再来一句'); await tick();
  ack(ui, 0); await tick();
  assert.equal(ui.messages().length, 7);
  before.forEach((node, index) => assert.equal(ui.messages()[index], node));
  assert.equal(list.wipes, wipes);
});

test('the list follows new messages at the end and stays put while older messages are being read', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 20));
  const list = ui.get('#messages');
  const arrive = async last => {
    ui.setMessages(rowsUpTo(1, last));
    list.scrollHeight = last * ROW;
    await ui.sync(); await ui.reveal();
  };
  assert.equal(ui.messages().length, 20);
  assert.ok(list.scrolls.length > 0, 'the first load goes to the newest message');
  assert.ok(list.scrolls.every(call => call.behavior === 'auto' && call.top === list.scrollHeight), 'and does not animate');
  list.clientHeight = 300;

  let scrolls = list.scrolls.length;
  await arrive(21);
  assert.equal(list.scrolls.length, scrolls + 1);
  assert.deepEqual({ ...list.scrolls.at(-1) }, { top: 21 * ROW, behavior: 'smooth' }, 'at the end: glide to the new message');

  scrollList(list, 200);
  scrolls = list.scrolls.length;
  await arrive(22);
  assert.equal(ui.messages().length, 22);
  assert.equal(list.scrolls.length, scrolls, 'reading older messages: no scrolling');
  assert.equal(list.scrollTop, 200);

  scrollList(list, 400);
  await arrive(23);
  assert.equal(list.scrolls.length, scrolls, 'part of the way down is still reading');
  assert.equal(list.scrollTop, 400);

  scrollList(list, 23 * ROW - 300);
  await arrive(24);
  assert.equal(list.scrolls.length, scrolls + 1, 'back at the end: follows again');
  assert.equal(list.scrolls.at(-1).behavior, 'smooth');

  scrollList(list, 200);
  scrolls = list.scrolls.length;
  ui.submit('上翻时自己发一句'); await tick();
  assert.ok(list.scrolls.length > scrolls, 'sending a message returns to the end');
  assert.equal(list.scrolls.at(-1).top, list.scrollHeight);
});

test('rows dropping off the top do not move what the reader is looking at', async () => {
  const ui = await setup();
  const list = ui.get('#messages');
  list.clientHeight = 300;
  list.scrollHeight = 10 * ROW;
  ui.setMessages(rowsUpTo(1, 10));
  await ui.sync(); await ui.reveal();
  assert.equal(list.scrollTop, 200);
  // The list is: a time marker, then messages 1 to 10. Scrolled to 120, message 2 is cut by the top
  // edge and message 3 is the first one that survives the next refresh.
  scrollList(list, 120);
  const reading = ui.messages()[2];
  assert.equal(reading.getBoundingClientRect().top, 30);
  const scrolls = list.scrolls.length;
  ui.setMessages(rowsUpTo(3, 12));
  await ui.sync();
  assert.equal(ui.messages()[0], reading, 'the two oldest messages are gone');
  assert.equal(reading.getBoundingClientRect().top, 30, 'the message being read is where it was');
  await ui.reveal();
  assert.equal(ui.messages().length, 10);
  assert.equal(reading.getBoundingClientRect().top, 30, 'and stays there when the new reply is revealed');
  assert.equal(list.scrolls.length, scrolls, 'and nothing scrolled to the end');
});

// --- chat page: what the reader sees while waiting, and the standalone rows ---------------------

test('time markers open a group of messages, not every message', async () => {
  const at = minute => `2026-10-03T01:${String(minute).padStart(2, '0')}:00.000Z`;
  const say = (id, role, minute) => ({ id, role, content: `合成 ${id}`, request_id: null, created_at: at(minute) });
  // 01:00-01:04 one conversation; 01:10 after six quiet minutes; 01:13-01:34 unbroken but long.
  const ui = await setup(new Map(), ['stream'], [say(1, 'user', 0), say(2, 'assistant', 3), say(3, 'user', 4),
    say(4, 'user', 10), say(5, 'assistant', 13), say(6, 'user', 17), say(7, 'assistant', 21), say(8, 'user', 25),
    say(9, 'assistant', 29), say(10, 'user', 30), say(11, 'assistant', 34)]);
  const kinds = ui.get('#messages').children.map(row => row.className.split(' ')[0]);
  assert.deepEqual(kinds, ['time', 'message', 'message', 'message', 'time', 'message', 'message', 'message',
    'message', 'message', 'message', 'time', 'message', 'message']);
  assert.equal(ui.messages().length, 11);
});

test('while a delivered message is unanswered the header says so, and the delivery line goes once she replies', async () => {
  const ui = await setup();
  const status = ui.get('#status'), progress = ui.get('#progress');
  assert.equal(status.textContent, '在呢');
  assert.equal(progress.classes.has('on'), false);
  ui.submit('在干嘛'); await tick();
  const first = ui.sent[0];
  assert.match(delivery(ui.messages()[0]).textContent, /发送中/);
  assert.equal(progress.classes.has('on'), false, 'not delivered yet');
  ack(ui, 0); await tick();
  assert.match(delivery(ui.messages()[0]).textContent, /已送达/);
  assert.equal(status.textContent, '已送达，等她回话');
  assert.equal(progress.classes.has('on'), true);
  ui.event(0, { type: 'token', content: '不会显示的半句' }); await tick();
  assert.equal(ui.messages().length, 1, 'tokens never become text on the page');
  assert.equal(status.textContent, '已送达，等她回话', 'and a token does not start the typing line either');
  ui.event(0, { type: 'done', content: '等你啊。', messages: [{ content: '等你啊。' }] });
  ui.setMessages([
    { id: 1, role: 'user', content: first.message, request_id: first.request_id, created_at: '2026-10-03T01:00:00.000Z' },
    { id: 2, role: 'assistant', content: '等你啊。', request_id: null, created_at: '2026-10-03T01:00:03.000Z' }
  ]);
  ui.controllers[0].close(); await tick(); await tick();
  await ui.reveal();
  assert.equal(ui.messages().length, 2);
  assert.equal(delivery(ui.messages()[0]), undefined, 'answered: the reply itself shows it arrived');
  assert.equal(status.textContent, '在呢');
  assert.equal(progress.classes.has('on'), false);
});

test('several replies come out one at a time, each after a typing pause', async () => {
  const ui = await setup();
  const status = ui.get('#status'), progress = ui.get('#progress');
  ui.submit('合成的问题'); await tick();
  const asked = ui.sent[0];
  ack(ui, 0); await tick();
  const replies = ['合成回复，第一条。', '这是接着发的第二条，稍微长一点点。', '第三条。'];
  ui.event(0, { type: 'done', content: replies.join('\n'), messages: replies.map(content => ({ content })) });
  ui.setMessages([
    { id: 1, role: 'user', content: asked.message, request_id: asked.request_id, created_at: '2026-10-03T01:00:00.000Z' },
    ...replies.map((content, index) => ({ id: 2 + index, role: 'assistant', content, request_id: null, created_at: '2026-10-03T01:03:00.000Z' }))
  ]);
  ui.controllers[0].close(); await tick(); await tick();
  assert.equal(ui.pending().length, 0, 'delivery is settled at once; only the showing is paced');
  assert.deepEqual(texts(ui), ['合成的问题']);
  assert.match(delivery(ui.messages()[0]).textContent, /已送达/, 'until her first line is on the page');
  assert.equal(status.textContent, '正在输入…');
  assert.equal(progress.classes.has('on'), true);
  const pauses = [];
  for (let shown = 1; shown <= 3; shown++) {
    assert.equal(ui.timers().length, 1, 'one pause at a time');
    pauses.push(ui.timers()[0]);
    assert.equal(await ui.revealNext(), 1);
    assert.deepEqual(texts(ui), ['合成的问题', ...replies.slice(0, shown)]);
    assert.equal(status.textContent, shown < 3 ? '正在输入…' : '在呢');
  }
  assert.ok(pauses.every(ms => ms >= 600 && ms <= 2200), `pauses ${pauses}`);
  assert.ok(pauses[1] > pauses[2], 'a longer line takes longer to type');
  assert.equal(delivery(ui.messages()[0]), undefined);
  assert.equal(progress.classes.has('on'), false);
  assert.deepEqual(ui.timers(), []);
});

test('replies that are already there when the page comes back, or too many at once, are simply shown', async () => {
  const away = await setup(new Map(), ['stream'], rowsUpTo(1, 4));
  away.wait(60_000);
  away.setMessages([...rowsUpTo(1, 4), row(5, 'assistant', '她先说的一句'), row(6, 'assistant', '又一句')]);
  await away.sync();
  assert.equal(away.messages().length, 6);
  assert.equal(away.get('#status').textContent, '在呢');
  assert.deepEqual(away.timers(), []);

  const pile = await setup(new Map(), ['stream'], rowsUpTo(1, 2));
  pile.setMessages([...rowsUpTo(1, 2), ...Array.from({ length: 7 }, (_, index) => row(3 + index, 'assistant', `合成 ${index}`))]);
  await pile.sync();
  assert.equal(pile.messages().length, 9);
  assert.deepEqual(pile.timers(), []);
});

test('in a background tab the page keeps asking only while a reply is awaited, and the title says when it came', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 4));
  await ui.setHidden(true);
  let asked = ui.stateCalls.length;
  await ui.sync();
  assert.equal(ui.stateCalls.length, asked, 'nothing awaited: no polling in the background');
  await ui.setHidden(false);
  assert.equal(ui.stateCalls.length, asked + 1, 'coming back refreshes');

  ui.submit('等你回'); await tick();
  ack(ui, 0); await tick();
  await ui.setHidden(true);
  asked = ui.stateCalls.length;
  ui.setMessages([...rowsUpTo(1, 4),
    { id: 5, role: 'user', content: '等你回', request_id: ui.sent[0].request_id, created_at: '2026-10-03T01:05:00.000Z' },
    row(6, 'assistant', '合成回复')]);
  await ui.sync();
  assert.equal(ui.stateCalls.length, asked + 1, 'a reply is awaited: keeps asking');
  assert.equal(ui.messages().length, 6, 'not paced while nobody is watching');
  assert.equal(ui.document.title, '小测 · 有新消息');
  await ui.sync();
  assert.equal(ui.stateCalls.length, asked + 1, 'answered: back to not polling in the background');
  await ui.setHidden(false);
  assert.equal(ui.document.title, '小测');
});

test('a reply that arrives while older messages are being read raises the new-message button', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 20));
  const list = ui.get('#messages'), jump = ui.get('#jump');
  list.clientHeight = 300;
  list.scrollHeight = 1000;
  scrollList(list, 700);
  scrollList(list, 200);
  assert.equal(jump.hidden, true);
  ui.setMessages([...rowsUpTo(1, 20), row(21, 'user', '别处发的一句')]);
  await ui.sync();
  assert.equal(jump.hidden, true, 'the reader\'s own side arriving is not news');
  ui.setMessages([...rowsUpTo(1, 20), row(21, 'user', '别处发的一句'), row(22, 'assistant', '合成回复')]);
  await ui.sync();
  assert.equal(jump.hidden, true, 'not yet: she is still "typing"');
  await ui.reveal();
  assert.equal(jump.hidden, false);
  assert.equal(list.scrollTop, 200);
  jump.listeners.click();
  assert.equal(jump.hidden, true);
  assert.deepEqual({ ...list.scrolls.at(-1) }, { top: 1000, behavior: 'smooth' });
});

test('a closed relationship is marked once and stays read-only across refreshes', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 4));
  assert.equal(ui.rows('notice').length, 0);
  ui.setClosed(true);
  await ui.sync(); await ui.sync();
  assert.equal(ui.rows('notice').length, 1);
  assert.equal(ui.rows('notice')[0].textContent, '关系已结束');
  assert.equal(ui.messages().length, 4);
  assert.equal(ui.get('#input').disabled, true);
  assert.equal(ui.get('#send').disabled, true);
  assert.equal(ui.get('#status').textContent, '关系已结束');
  ui.submit('还在吗');
  assert.equal(ui.sent.length, 0);
});

test('a 401 opens the token dialog, and the token entered there is sent on the retry', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 2), { token: 'synthetic-token' });
  const dialog = ui.get('#tokenDialog');
  assert.equal(dialog.opened, 1);
  assert.equal(ui.messages().length, 0, 'nothing is shown before the token is accepted');
  ui.get('#tokenInput').value = 'synthetic-token';
  ui.get('#tokenForm').listeners.submit({ preventDefault() {} }); await tick(); await tick();
  assert.equal(dialog.open, false);
  assert.equal(ui.storage.get('openice-token'), 'synthetic-token');
  assert.equal(ui.messages().length, 2);
});

// --- attachments: the "+", preparing files, uploading, sending, showing -----------------

const hidden = element => element.hidden === true;
const bodyHeader = async blob => {
  const view = new DataView(await blob.arrayBuffer());
  const text = (from, length) => String.fromCharCode(...new Uint8Array(view.buffer, from, length));
  return { riff: text(0, 4), wave: text(8, 4), fmt: view.getUint16(20, true), channels: view.getUint16(22, true),
    rate: view.getUint32(24, true), byteRate: view.getUint32(28, true), bits: view.getUint16(34, true),
    data: text(36, 4), dataBytes: view.getUint32(40, true), total: view.byteLength };
};

test('without attachments in the state the page is as it was: no "+", and a message goes out exactly as before', async () => {
  for (const caps of [undefined, null]) {
    const ui = await setup(new Map(), ['stream'], [], { caps });
    assert.equal(hidden(ui.get('#attach')), true, `no "+" when attachments is ${caps}`);
    ui.submit('只有文字');
    await tick();
    assert.deepEqual(Object.keys(ui.sent[0]), ['message', 'request_id']);
    assert.deepEqual(Object.keys(ui.pending()[0]).sort(), ['content', 'created_at', 'id', 'status']);
    assert.equal(ui.uploaded.length, 0);
  }
  // Without attachments.js the page ignores the field altogether.
  const bare = await setup(new Map(), ['stream'], [{ id: 1, role: 'user', content: '合成', request_id: 'bare-page-00000001',
    created_at: '2026-10-03T01:00:00.000Z', attachments: [{ id: 'att_x', kind: 'image', mime: 'image/jpeg', bytes: 1 }] }], { caps: CAPS, kit: false });
  assert.equal(hidden(bare.get('#attach')), true);
  assert.equal(bare.messages()[0].children[0].textContent, '合成');
});

test('the "+" offers only what the backend takes, and goes away in the closed state', async () => {
  const both = await setup(new Map(), ['stream'], [], { caps: CAPS });
  assert.equal(hidden(both.get('#attach')), false);
  assert.deepEqual([hidden(both.get('#pickImageItem')), hidden(both.get('#pickAudioItem'))], [false, false]);
  const images = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, audio: false } });
  assert.deepEqual([hidden(images.get('#pickImageItem')), hidden(images.get('#pickAudioItem'))], [false, true]);
  const audio = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, image: false } });
  assert.deepEqual([hidden(audio.get('#pickImageItem')), hidden(audio.get('#pickAudioItem'))], [true, false]);
  const neither = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, image: false, audio: false } });
  assert.equal(hidden(neither.get('#attach')), true);
  both.setClosed(true);
  await both.sync();
  assert.equal(hidden(both.get('#attach')), true, 'closed: read-only, no "+"');
});

test('the "+" menu works from the keyboard', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: CAPS });
  const plus = ui.get('#plus'), menu = ui.get('#attachMenu');
  assert.equal(hidden(menu), true);
  plus.listeners.click();
  assert.equal(hidden(menu), false);
  assert.equal(plus.getAttribute('aria-expanded'), 'true');
  assert.equal(ui.document.activeElement, ui.get('#pickImageItem'), 'focus goes to the first item');
  menu.listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(ui.document.activeElement, ui.get('#pickAudioItem'));
  menu.listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(ui.document.activeElement, ui.get('#pickImageItem'), 'wraps around');
  menu.listeners.keydown({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(ui.document.activeElement, ui.get('#pickAudioItem'));
  menu.listeners.keydown({ key: 'Escape', preventDefault() {} });
  assert.equal(hidden(menu), true);
  assert.equal(plus.getAttribute('aria-expanded'), 'false');
  assert.equal(ui.document.activeElement, plus, 'Esc returns to "+"');
});

test('a picture is redrawn on white, at most 1600px on its long side, as JPEG 0.85', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: CAPS });
  await ui.pick('#pickImage', [picture('合成-2400x1200.png')]);
  assert.deepEqual(ui.rig.encoded, [{ type: 'image/jpeg', quality: 0.85, width: 1600, height: 800 }]);
  assert.deepEqual(ui.rig.drawn, [['fillStyle', '#ffffff'], ['fillRect', 0, 0, 1600, 800], ['drawImage', 0, 0, 1600, 800]]);
  assert.equal(ui.cards().length, 1);
  await ui.pick('#pickImage', [picture('合成-600x900.png')]);
  assert.deepEqual(ui.rig.encoded[1], { type: 'image/jpeg', quality: 0.85, width: 600, height: 900 }, 'small pictures keep their size');
  assert.equal(ui.note(), '');
});

test('pictures: too many, too large after compression, or undecodable are refused with the reason', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, maxImages: 2 } });
  await ui.pick('#pickImage', [picture('坏-10x10.heic'), picture('甲-100x100.png'), picture('乙-100x100.png'), picture('丙-100x100.png')]);
  assert.equal(ui.cards().length, 2, 'the undecodable one does not take a place');
  assert.match(ui.note(), /一次最多 2 张图，多出来的 1 张没有加上/);
  assert.match(ui.note(), /坏-10x10\.heic：这张图打不开，换成 JPG 或 PNG 试试/);
  assert.equal(ui.get('#trayNote').classes.has('problem'), true);
  ui.get('#pickImageItem').listeners.click();
  assert.match(ui.note(), /一次最多 2 张图/, 'the menu says so before opening the picker again');

  const big = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, imageMaxBytes: 500 }, imageBytes: 501 });
  await big.pick('#pickImage', [picture('大-4000x3000.png')]);
  assert.equal(big.cards().length, 0);
  assert.match(big.note(), /压缩后还是太大，换成 JPG 或 PNG 试试/);
});

test('audio becomes 16 kHz mono 16-bit WAV; too long or undecodable is refused', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: CAPS });
  await ui.pick('#pickAudio', [recording(3, '合成录音.m4a')]);
  assert.deepEqual(ui.rig.offline, [[1, 48000, 16000]], 'one channel, 3 s at 16 kHz');
  assert.equal(ui.cards().length, 1);
  assert.equal(ui.cards()[0].children[0].textContent, '合成录音.m4a · 0:03');
  await ui.send('');
  assert.equal(ui.uploaded[0].type, 'audio/wav');
  assert.deepEqual(await bodyHeader(ui.uploaded[0].body), { riff: 'RIFF', wave: 'WAVE', fmt: 1, channels: 1, rate: 16000,
    byteRate: 32000, bits: 16, data: 'data', dataBytes: 96000, total: 96044 });

  const limits = await setup(new Map(), ['stream'], [], { caps: CAPS });
  await limits.pick('#pickAudio', [recording(301, '太长.m4a')]);
  assert.equal(limits.cards().length, 0);
  assert.match(limits.note(), /太长\.m4a：音频最长 5:00，这一段有 5:01/);
  await limits.pick('#pickAudio', [new File(['not audio'], '坏.mp3', { type: 'audio/mpeg' })]);
  assert.match(limits.note(), /坏\.mp3：这个音频的格式不支持/);
});

test('pictures and audio are not mixed in one message, and audio is one piece at a time', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: CAPS });
  await ui.pick('#pickImage', [picture()]);
  ui.get('#pickAudioItem').listeners.click();
  assert.equal(ui.note(), '已经选了图片：先发掉它们或去掉它们，再选音频');
  const remove = ui.cards()[0].children.find(part => part.className === 'remove');
  remove.listeners.click();
  assert.equal(ui.cards().length, 0);
  assert.ok(ui.rig.revoked.length >= 1, 'the preview is released');
  await ui.pick('#pickAudio', [recording(2)]);
  ui.get('#pickImageItem').listeners.click();
  assert.equal(ui.note(), '已经选了一段音频：先发掉它或去掉它，再选图片');
  ui.get('#pickAudioItem').listeners.click();
  assert.equal(ui.note(), '一次只发一段音频：先去掉这一段');
});

test('nothing is sent until every attachment is uploaded; a failed upload keeps the cards and the text', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: CAPS, uploads: ['ok', 'http500', 'ok'] });
  await ui.pick('#pickImage', [picture('甲-100x100.png'), picture('乙-100x100.png')]);
  await ui.send('两张图');
  assert.equal(ui.sent.length, 0, 'the message is not sent');
  assert.deepEqual(ui.pending(), []);
  assert.equal(ui.get('#input').value, '两张图', 'the text stays');
  assert.deepEqual(ui.cards().map(card => card.className), ['card image', 'card image failed']);
  assert.match(ui.note(), /合成的上传失败。这条消息还没发出，再按一次发送会重试/);
  assert.equal(ui.get('#send').disabled, false, 'and it can be retried');
  await ui.send('两张图');
  assert.equal(ui.uploaded.length, 3, 'only the one that failed is uploaded again');
  assert.deepEqual(ui.uploaded.map(item => item.type), ['image/jpeg', 'image/jpeg', 'image/jpeg']);
  assert.deepEqual(ui.sent[0], { message: '两张图', request_id: ui.sent[0].request_id,
    attachments: ['att_00000000000000000000000000000001', 'att_00000000000000000000000000000002'] });
  assert.deepEqual(ui.pending()[0].attachments.map(item => item.id), ui.sent[0].attachments);
  assert.equal(ui.cards().length, 0);
  assert.equal(hidden(ui.get('#tray')), true);
});

test('an upload refused as too large or a lost connection is reported in words', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: CAPS, uploads: ['http413', 'network'] });
  await ui.pick('#pickImage', [picture()]);
  await ui.send('');
  assert.match(ui.note(), /^太大了，传不上去。/);
  await ui.send('');
  assert.match(ui.note(), /^连接中断，没传上去。/);
  assert.equal(ui.sent.length, 0);
});

test('uploads happen only on send, and the page is busy while they run', async () => {
  const ui = await setup(new Map(), ['stream'], [], { caps: CAPS, uploads: ['hold'] });
  await ui.pick('#pickImage', [picture()]);
  assert.equal(ui.uploaded.length, 0, 'choosing does not upload');
  await ui.send('');
  assert.equal(ui.uploaded.length, 1);
  assert.equal(ui.get('#send').disabled, true);
  assert.equal(ui.get('#input').readOnly, true);
  assert.equal(ui.get('#plus').disabled, true);
  assert.equal(ui.note(), '正在上传 1/1…');
  assert.match(ui.cards()[0].children.find(part => part.className === 'state').textContent, /上传中/);
  ui.submit('');
  assert.equal(ui.uploaded.length, 1, 'a second press while uploading does nothing');
  await ui.releaseUpload();
  assert.equal(ui.sent.length, 1);
  assert.equal(ui.get('#send').disabled, false);
  assert.equal(ui.get('#input').readOnly, false);
});

test('an attachment-only message goes out with an empty text and is resent with the same id and attachments', async () => {
  const ui = await setup(new Map(), ['network', 'stream'], [], { caps: CAPS });
  await ui.pick('#pickImage', [picture()]);
  await ui.send('');
  assert.deepEqual(ui.sent[0], { message: '', request_id: ui.sent[0].request_id, attachments: ['att_00000000000000000000000000000001'] });
  const [kept] = ui.pending();
  assert.equal(kept.status, 'uncertain');
  assert.equal(kept.content, '');
  assert.deepEqual(kept.attachments, [{ id: 'att_00000000000000000000000000000001', kind: 'image', mime: 'image/jpeg', bytes: 1000 }]);
  await ui.retryNow();
  assert.deepEqual(ui.sent[1], ui.sent[0], 'the automatic resend is the same request');
  assert.equal(ui.uploaded.length, 1, 'nothing is uploaded again');

  // After a reload the stored turn goes out again, still with its attachments.
  const reloaded = await setup(ui.storage, ['stream'], [], { caps: CAPS });
  assert.deepEqual(reloaded.sent[0], ui.sent[0]);
});

test('attachments in messages are fetched with the token, shown, and released when their row goes', async () => {
  const token = 'synthetic-token';
  const shown = [
    { id: 1, role: 'user', content: '', request_id: 'shown-image-0000001', created_at: '2026-10-03T01:00:00.000Z',
      attachments: [{ id: 'att_a', kind: 'image', mime: 'image/jpeg', bytes: 10 }] },
    { id: 2, role: 'assistant', content: '合成回复', request_id: null, created_at: '2026-10-03T01:00:01.000Z' },
    { id: 3, role: 'user', content: '配一句话', request_id: 'shown-audio-0000001', created_at: '2026-10-03T01:00:02.000Z',
      attachments: [{ id: 'att_b', kind: 'audio', mime: 'audio/wav', bytes: 10, seconds: 2 }] },
    { id: 4, role: 'assistant', content: '合成回复', request_id: null, created_at: '2026-10-03T01:00:03.000Z' }
  ];
  const ui = await setup(new Map([['openice-token', token]]), ['stream'], shown, { caps: CAPS, token });
  await tick(); await tick();
  const [imageRow, , audioRow] = ui.messages();
  const imageBubble = imageRow.children[0], audioBubble = audioRow.children[0];
  assert.equal(imageBubble.className, 'bubble media-only', 'only the picture, no text');
  const thumb = imageBubble.children[0].children[0];
  assert.equal(thumb.tagName, 'BUTTON');
  assert.match(thumb.children[0].src, /^blob:synthetic\//);
  assert.equal(audioBubble.className, 'bubble');
  const player = audioBubble.children[0].children[0];
  assert.equal(player.tagName, 'AUDIO');
  assert.equal(player.controls, true);
  assert.match(player.src, /^blob:synthetic\//);
  assert.equal(audioBubble.children[1].textContent, '配一句话');
  assert.deepEqual(ui.fetched, [{ path: '/api/attachments/att_a', authorization: `Bearer ${token}` },
    { path: '/api/attachments/att_b', authorization: `Bearer ${token}` }]);

  thumb.listeners.click();
  const viewer = ui.get('#viewer');
  assert.equal(viewer.open, true);
  assert.equal(viewer.children[0].src, thumb.children[0].src);
  viewer.listeners.click({ target: viewer });
  assert.equal(viewer.open, false, 'a click outside the picture closes it');

  ui.get('#clearChat').listeners.click();
  await tick();
  assert.equal(ui.messages().length, 0);
  assert.deepEqual(ui.rig.revoked.sort(), [thumb.children[0].src, player.src].sort(), 'both object URLs are released');
});

test('a just-sent attachment is shown from the local copy, not fetched back', async () => {
  const ui = await setup(new Map(), ['ack'], [], { caps: CAPS });
  await ui.pick('#pickImage', [picture()]);
  await ui.send('');
  assert.equal(ui.messages().length, 1);
  assert.match(ui.messages()[0].children[0].children[0].children[0].children[0].src, /^blob:synthetic\//);
  assert.deepEqual(ui.fetched, []);
});

// --- history page --------------------------------------------------------------------------

const historySource = readFileSync(new URL('../public/history.js', import.meta.url), 'utf8');

async function history(messages, { kit = true, caps, dates = ['2026-10-03'], search = '' } = {}) {
  const elements = new Map();
  const get = key => { if (!elements.has(key)) elements.set(key, new Element()); return elements.get(key); };
  get('#viewer').append(new Element('img'));
  get('#albumLink').hidden = true;      // as history.html marks it
  const rig = mediaRig();
  const fetched = [], asked = [];
  const context = vm.createContext({
    document: { querySelector: get, querySelectorAll: () => [], createElement: tag => new Element(tag) },
    localStorage: { getItem: () => null, setItem() {} },
    location: { search }, URLSearchParams,
    Blob, URL: rig.URL,
    fetch: async path => {
      asked.push(path);
      if (path === '/api/state') return { ok: true, json: async () => ({ messages: [], pendingMessages: [], requestStatuses: {}, model: 'mock', persona_name: '小测', timezone: 'Asia/Tokyo',
        ...(caps !== undefined ? { attachments: caps } : {}) }) };
      if (path === '/api/history/dates') return { ok: true, json: async () => ({ dates: dates.map(date => ({ date, count: messages.length })) }) };
      if (path.startsWith('/api/history?')) return { ok: true, json: async () => ({ date: '2026-10-03', messages }) };
      fetched.push(path);
      return { ok: true, blob: async () => new Blob([new Uint8Array([9])]) };
    }
  });
  vm.runInContext(pageSource, context);
  if (kit) vm.runInContext(kitSource, context);
  vm.runInContext(historySource, context);
  for (let i = 0; i < 8; i++) await tick();
  return { get, rig, fetched, asked, rows: () => get('#history').children.filter(row => row.className.split(' ')[0] === 'message') };
}

test('the history page shows attachments the same way, and plain text as before', async () => {
  const page = await history([
    { id: 1, role: 'user', content: '', created_at: '2026-10-03T01:00:00.000Z',
      attachments: [{ id: 'att_a', kind: 'image', mime: 'image/jpeg', bytes: 10 }, { id: 'att_c', kind: 'image', mime: 'image/jpeg', bytes: 10 }] },
    { id: 2, role: 'assistant', content: '合成回复', created_at: '2026-10-03T01:00:01.000Z' },
    { id: 3, role: 'user', content: '听听', created_at: '2026-10-03T01:00:02.000Z',
      attachments: [{ id: 'att_b', kind: 'audio', mime: 'audio/wav', bytes: 10, seconds: 2 }] }
  ]);
  const [images, reply, sound] = page.rows();
  assert.equal(images.children[0].className, 'bubble media-only');
  assert.equal(images.children[0].children[0].children.length, 2, 'two thumbnails');
  assert.equal(reply.children[0].textContent, '合成回复');
  assert.equal(sound.children[0].children[0].children[0].tagName, 'AUDIO');
  assert.equal(sound.children[0].children[1].textContent, '听听');
  assert.deepEqual(page.fetched, ['/api/attachments/att_a', '/api/attachments/att_c', '/api/attachments/att_b']);
  images.children[0].children[0].children[0].listeners.click();
  assert.equal(page.get('#viewer').open, true);

  const plain = await history([{ id: 1, role: 'user', content: '只有文字', created_at: '2026-10-03T01:00:00.000Z' }], { kit: false });
  assert.equal(plain.rows()[0].children[0].textContent, '只有文字');
});

// --- chat album -------------------------------------------------------------------

const albumSource = readFileSync(new URL('../public/album.js', import.meta.url), 'utf8');
const FORGOTTEN = '已过期';

// The album page against a scripted backend. `days` maps a date to its items; `caps` is the state's
// attachments field (left out when undefined); `token` makes every request without it a 401.
async function albumPage(options = {}) {
  const { days = {}, token = '', storage = new Map(), kit = true } = options;
  const caps = 'caps' in options ? options.caps : CAPS;
  const elements = new Map();
  const get = key => { if (!elements.has(key)) elements.set(key, new Element()); return elements.get(key); };
  get('#viewer').append(new Element('img'));
  const rig = mediaRig();
  const asked = [];
  const context = vm.createContext({
    document: { querySelector: get, querySelectorAll: () => [], createElement: tag => new Element(tag) },
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    Blob, URL: rig.URL,
    fetch: async (path, options = {}) => {
      asked.push(path);
      if (token && options.headers?.Authorization !== `Bearer ${token}`) return { ok: false, status: 401, json: async () => ({ error: '访问口令不正确' }) };
      if (path === '/api/state') return { ok: true, json: async () => ({ messages: [], pendingMessages: [], requestStatuses: {}, model: 'mock', persona_name: '小测', timezone: 'Asia/Tokyo',
        ...(caps !== undefined ? { attachments: caps } : {}) }) };
      // the shapes of the real backend
      if (path === '/api/album/dates') return { ok: true, json: async () => ({ dates: Object.entries(days).map(([date, list]) => ({ date, count: list.length })) }) };
      if (path.startsWith('/api/album?date=')) {
        const date = decodeURIComponent(path.slice('/api/album?date='.length));
        return { ok: true, json: async () => ({ date, attachments: days[date] }) };
      }
      return { ok: true, blob: async () => new Blob([new Uint8Array([9])]) };
    }
  });
  vm.runInContext(pageSource, context);
  if (kit) vm.runInContext(kitSource, context);
  vm.runInContext(albumSource, context);
  const settle = async () => { for (let i = 0; i < 16; i++) await tick(); };
  await settle();
  const album = get('#album');
  return { get, rig, asked, storage, settle,
    days: () => album.children.filter(part => part.className === 'album-day'),
    note: () => album.children.find(part => part.className === 'memory-empty')?.textContent };
}

const albumItem = (id, kind, date, minute, inContext = true) => ({ id, kind, mime: kind === 'image' ? 'image/jpeg' : 'audio/wav', bytes: 10,
  ...(kind === 'audio' ? { seconds: 65 } : {}), message_id: minute, created_at: `${date}T0${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, '0')}:00.000Z`,
  in_context: inContext });
const tiles = day => day.children.filter(part => /^album-(grid|sounds)$/.test(part.className)).flatMap(part => part.children);

test('the album lists the days newest first and groups each day\'s pictures and recordings', async () => {
  const page = await albumPage({ days: {
    '2026-10-18': [albumItem('att_c', 'image', '2026-10-18', 30), albumItem('att_d', 'audio', '2026-10-18', 20), albumItem('att_e', 'image', '2026-10-18', 10)],
    '2026-10-16': [albumItem('att_a', 'image', '2026-10-16', 5, false)]
  } });
  assert.deepEqual(page.asked.filter(path => !path.startsWith('/api/attachments/')),
    ['/api/state', '/api/album/dates', '/api/album?date=2026-10-18', '/api/album?date=2026-10-16']);
  assert.deepEqual(page.asked.filter(path => path.startsWith('/api/attachments/')).sort(),
    ['/api/attachments/att_a', '/api/attachments/att_c', '/api/attachments/att_d', '/api/attachments/att_e']);
  const [newer, older] = page.days();
  assert.equal(page.days().length, 2);
  assert.equal(newer.children[0].children[0].textContent, '2026年10月18日');
  assert.equal(newer.children[0].children[0].children[0].textContent, '3 个', 'the count from the dates list');
  assert.equal(older.children[0].children[0].textContent, '2026年10月16日');
  assert.equal(older.children[0].children[0].children[0].textContent, '1 个');
  const [grid, sounds] = newer.children.slice(1);
  assert.equal(grid.className, 'album-grid');
  assert.deepEqual(grid.children.map(item => item.className), ['album-item image', 'album-item image'], 'pictures as a grid of thumbnails');
  assert.equal(sounds.className, 'album-sounds');
  const player = sounds.children[0].children[0];
  assert.equal(player.tagName, 'AUDIO');
  assert.equal(player.controls, true);
  assert.match(player.src, /^blob:synthetic\//);
  assert.match(sounds.children[0].children.at(-1).children[0].textContent, / · 1:05$/);
  const thumb = grid.children[0].children[0];
  assert.match(thumb.children[0].src, /^blob:synthetic\//);
  thumb.listeners.click();
  assert.equal(page.get('#viewer').open, true, 'a picture opens full size');
  page.get('#viewer').listeners.click({ target: page.get('#viewer') });
  assert.equal(page.get('#viewer').open, false);
});

test('every album item and every day leads back to that day of the chat history', async () => {
  const page = await albumPage({ days: { '2026-10-18': [albumItem('att_c', 'image', '2026-10-18', 30), albumItem('att_d', 'audio', '2026-10-18', 20)] } });
  const [day] = page.days();
  assert.equal(day.children[0].children[1].href, '/history.html?date=2026-10-18');
  for (const item of tiles(day)) assert.equal(item.children.at(-1).children[0].href, '/history.html?date=2026-10-18');
});

test('what has left her context is faded and says so', async () => {
  const page = await albumPage({ days: { '2026-10-18': [albumItem('att_c', 'image', '2026-10-18', 30, true),
    albumItem('att_b', 'image', '2026-10-18', 20, false), albumItem('att_a', 'audio', '2026-10-18', 10, false)] } });
  const items = tiles(page.days()[0]);
  const marked = items.map(item => [item.className, item.children.find(part => part.className === 'forgot')?.textContent ?? null]);
  assert.deepEqual(marked, [['album-item image', null], ['album-item image forgotten', FORGOTTEN], ['album-item audio forgotten', FORGOTTEN]]);
});

test('earlier days come a few at a time', async () => {
  const days = {};
  for (let d = 20; d > 12; d--) days[`2026-10-${d}`] = [albumItem(`att_${d}`, 'image', `2026-10-${d}`, 1)];
  const page = await albumPage({ days });
  assert.equal(page.days().length, 5);
  const more = page.get('#album').children.at(-1);
  assert.equal(more.textContent, '更早的');
  more.listeners.click();
  await page.settle();
  assert.equal(page.days().length, 8);
  assert.equal(page.get('#album').children.at(-1).className, 'album-day', 'nothing more to load');
});

test('the album still shows earlier pictures when the present service takes none, and says when there are none', async () => {
  const page = await albumPage({ caps: null, days: { '2026-10-18': [albumItem('att_c', 'image', '2026-10-18', 30)] } });
  assert.equal(page.days().length, 1);
  const empty = await albumPage({ days: {} });
  assert.equal(empty.note(), '还没有发过图片或语音。');
});

test('the album asks for the token on a 401 and loads once it is entered', async () => {
  const page = await albumPage({ token: 'synthetic-token', days: { '2026-10-18': [albumItem('att_c', 'image', '2026-10-18', 30)] } });
  assert.equal(page.get('#tokenDialog').open, true);
  assert.equal(page.days().length, 0);
  page.get('#tokenInput').value = 'synthetic-token';
  page.get('#tokenForm').listeners.submit({ preventDefault() {} });
  await page.settle();
  assert.equal(page.get('#tokenDialog').open, false);
  assert.equal(page.storage.get('openice-token'), 'synthetic-token');
  assert.equal(page.days().length, 1);
});

test('the history page offers the album and opens the day it is given', async () => {
  const day = date => ({ id: 1, role: 'user', content: `合成 ${date}`, created_at: `${date}T01:00:00.000Z` });
  const asked = await history([day('2026-10-16')], { caps: CAPS, dates: ['2026-10-18', '2026-10-16'], search: '?date=2026-10-16' });
  assert.equal(asked.get('#albumLink').hidden, false);
  assert.equal(asked.get('#historyDate').value, '2026-10-16', 'the day from the link');
  assert.ok(asked.asked.includes('/api/history?date=2026-10-16'));
  const other = await history([day('2026-10-18')], { caps: null, dates: ['2026-10-18', '2026-10-16'], search: '?date=2026-09-01' });
  assert.equal(other.get('#historyDate').value, '2026-10-18', 'a day that is not there falls back to the newest');
});

// --- aligned with the real backend: limits from the state, the per-message total, chat 413 -------

test('the limits come from the state; without them the page uses the backend\'s own numbers', async () => {
  const fallback = await setup(new Map(), ['stream'], [], { caps: { image: true, audio: true }, imageBytes: 3_145_729 });
  await fallback.pick('#pickImage', [picture()]);
  assert.match(fallback.note(), /压缩后还是太大/, 'one byte over 3145728 is too large by default');
  const stated = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, imageMaxBytes: 4_000_000 }, imageBytes: 3_145_729 });
  await stated.pick('#pickImage', [picture()]);
  assert.equal(stated.cards().length, 1, 'the number in the state wins');
});

test('attachments that together would exceed messageMaxBytes are not added, and the page says how much is left', async () => {
  const MB = 1_048_576;
  const ui = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, messageMaxBytes: 8 * MB }, imageBytes: 3 * MB });
  await ui.pick('#pickImage', [picture('甲-100x100.png'), picture('乙-100x100.png'), picture('丙-100x100.png')]);
  assert.equal(ui.cards().length, 2, 'two of 3 MB fit in 8 MB, the third does not');
  assert.equal(ui.note(), '丙-100x100.png：加上它，这条消息的附件就超过 8 MB 了（还剩 2 MB，这个有 3 MB）');
  assert.equal(ui.get('#trayNote').classes.has('problem'), true);

  const audio = await setup(new Map(), ['stream'], [], { caps: { ...CAPS, messageMaxBytes: 50_000 } });
  await audio.pick('#pickAudio', [recording(3, '三秒.m4a')]);
  assert.equal(audio.cards().length, 0, 'a single recording larger than the total is refused too');
  assert.equal(audio.note(), '三秒.m4a：加上它，这条消息的附件就超过 49 KB 了（还剩 49 KB，这个有 94 KB）');
});

test('a chat 413 for a message with attachments says they are too large and offers no retry that cannot work', async () => {
  const ui = await setup(new Map(), ['http413'], [], { caps: CAPS });
  await ui.pick('#pickImage', [picture()]);
  await ui.send('');
  const [turn] = ui.pending();
  assert.equal(turn.status, 'failed');
  assert.equal(turn.problem, 'too-large');
  const line = delivery(ui.messages()[0]);
  assert.match(line.textContent, /这条消息的附件太大了：放弃它，去掉一些再发/);
  assert.deepEqual(line.children.map(button => button.textContent), ['放弃'], 'no 重试');
  assert.equal(ui.get('#status').textContent, '这条消息的附件太大了');
  assert.deepEqual(ui.timers(), []);
  action(ui.messages()[0], '放弃').listeners.click();
  assert.deepEqual(ui.pending(), []);

  // After a reload the stored turn is still shown the same way and is not resent.
  const kept = await setup(new Map([['openice-pending-turns', JSON.stringify([turn])]]), ['stream'], [], { caps: CAPS });
  assert.equal(kept.sent.length, 0);
  assert.deepEqual(delivery(kept.messages()[0]).children.map(button => button.textContent), ['放弃']);

  // A 413 without attachments is an ordinary failure, as before.
  const plain = await setup(new Map(), ['http413'], [], { caps: CAPS });
  plain.submit('只有文字'); await tick(); await tick();
  assert.equal(plain.pending()[0].problem, undefined);
  assert.deepEqual(delivery(plain.messages()[0]).children.map(button => button.textContent), ['重试', '放弃']);
});

const click = async (ui, id) => { ui.get(id).listeners.click({}); await tick(); };
const confirmTwice = async ui => {
  await click(ui, '#restart');
  await click(ui, '#confirmRestart');
  await ui.reveal();                          // the short pause between the two questions
  await click(ui, '#confirmRestart');
  for (let i = 0; i < 12; i++) await tick();
};

test('"start over" is offered only once the relationship has ended, and asks twice before anything is deleted', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 4), { restarts: ['hold'] });
  assert.equal(ui.get('#restartBar').hidden, true);
  ui.setClosed(true); await ui.sync();
  assert.equal(ui.get('#restartBar').hidden, false);
  await click(ui, '#restart');
  for (const text of ['永久删除', '全部记忆、日记、心情和你们的关系', '上下文', '不能恢复', '聊天记录和图片还能看到', '她不会再记得']) assert.ok(ui.get('#restartText').textContent.includes(text), text);
  await click(ui, '#cancelRestart');
  assert.equal(ui.get('#restartDialog').open, false);
  await click(ui, '#restart');
  await click(ui, '#confirmRestart');
  assert.equal(ui.get('#restartDialog').open, false);
  await ui.reveal();
  assert.equal(ui.get('#restartDialog').open, true);
  assert.equal(ui.get('#restartTitle').textContent, '第二次确认');
  assert.equal(ui.restarted.length, 0, 'nothing is asked of the server before the second yes');
  await click(ui, '#confirmRestart'); await click(ui, '#confirmRestart');
  assert.deepEqual(ui.restarted, [{ method: 'POST', body: { confirm: 'delete-memories' } }]);
  assert.equal(ui.get('#confirmRestart').disabled && ui.get('#cancelRestart').disabled, true);
  let kept = false;
  ui.get('#restartDialog').listeners.cancel({ preventDefault() { kept = true; } });
  assert.equal(kept, true, 'Escape does not hide a deletion that is under way');
  await ui.releaseUpload();
  assert.equal(ui.get('#restartDialog').open, false);
});

test('after starting over the page can chat again, the old messages stay, and a line is drawn after them, also after a reload', async () => {
  const storage = new Map();
  const ui = await setup(storage, ['stream'], rowsUpTo(1, 4));
  ui.setClosed(true); await ui.sync();
  await confirmTwice(ui);
  assert.equal(ui.get('#input').disabled || ui.get('#send').disabled, false);
  assert.equal(ui.get('#input').placeholder, '跟小测说点什么…');
  assert.equal(ui.get('#restartBar').hidden, true);
  assert.equal(ui.get('#status').textContent, '在呢');
  assert.equal(ui.messages().length, 4);
  assert.deepEqual(ui.rows('notice').map(row => row.textContent), ['重新开始。她不记得之前的事了。']);
  assert.equal(ui.get('#messages').children.at(-1), ui.rows('notice')[0]);
  await ui.send('你好');
  assert.equal(ui.sent.length, 1);
  assert.equal(ui.get('#messages').children.at(-1).className.split(' ')[0], 'message', 'new messages come below the line');
  const again = await setup(storage, ['stream'], rowsUpTo(1, 4));
  assert.equal(again.rows('notice').length, 1);
  const other = await setup(new Map([['openice-restarted-after', '4|2020-01-01T00:00:00.000Z']]), ['stream'], rowsUpTo(1, 4));
  assert.equal(other.rows('notice').length, 0, 'the same number in another database is another message');
});

test('starting over that fails says why and leaves the page as it was; an answer lost on the way counts as done', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 4), { restarts: ['http500', 'network', 'lost'] });
  ui.setClosed(true); await ui.sync();
  await confirmTwice(ui);
  assert.equal(ui.get('#restartError').textContent, '合成的删除失败');
  assert.equal(ui.get('#restartDialog').open, true);
  assert.equal(ui.get('#confirmRestart').disabled, false);
  assert.equal(ui.messages().length, 4);
  assert.equal(ui.get('#input').disabled, true);
  await click(ui, '#confirmRestart'); for (let i = 0; i < 12; i++) await tick();
  assert.match(ui.get('#restartError').textContent, /连不上程序/);
  await click(ui, '#confirmRestart'); for (let i = 0; i < 12; i++) await tick();
  assert.equal(ui.get('#restartDialog').open, false);
  assert.equal(ui.get('#input').disabled, false);
  assert.equal(ui.rows('notice').length, 1);
});

test('a page that is still open learns that another page has started over', async () => {
  const ui = await setup(new Map(), ['stream'], rowsUpTo(1, 4));
  ui.setClosed(true); await ui.sync();
  await click(ui, '#restart');
  ui.setClosed(false); await ui.sync();
  assert.equal(ui.get('#input').disabled, false);
  assert.equal(ui.get('#restartBar').hidden, true);
  assert.equal(ui.get('#restartDialog').open, false);
});
