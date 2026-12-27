// The setup page's script, run against setup.html reduced to bare elements and a scripted setup service:
// which steps there are, in which order, and what is sent about the picture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = name => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const html = read('setup.html'), source = read('setup.js');
const PICTURE = { asks_for_avatar: true, built_in_avatar: '/plain.svg' }, NONE = { asks_for_avatar: false, built_in_avatar: '/special.png' };

class Element {
  constructor(dataset = {}) { this.dataset = dataset; }
  value = ''; textContent = ''; checked = false; hidden = false; disabled = false; src = ''; listeners = {};
  addEventListener(name, handler) { this.listeners[name] = handler; }
  setAttribute() {} focus() {} closest() { return null; } replaceChildren() {}
}

async function open({ saved = '', hasAvatar = false, hash = '#code=x' } = {}) {
  const elements = new Map(), sent = [], codes = [], windowListeners = {}, location = { hash, pathname: '/setup.html' };
  const get = selector => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  const sections = [...html.matchAll(/data-step="(\d)"/g)].map(([, step]) => new Element({ step }));
  const images = [...html.matchAll(/data-preview="avatar"/g)].map(() => new Element()), names = [...html.matchAll(/data-preview="name"/g)].map(() => new Element());
  const kept = get('input[name="service"][value="kept"]');
  kept.value = 'kept';
  const about = name => ({ persona_name: name, ...(name === '无图' ? NONE : PICTURE) });
  const context = { ...about(saved), has_avatar: hasAvatar, timezone: 'Asia/Tokyo', diary: true, neglect: false, neglect_locked: false, password: 'off', no_password_risk: '', agreed: [],
    service: { type: 'custom', addresses: ['http://127.0.0.1:9'], model: 'm', base_url: 'http://127.0.0.1:9', context_tokens: 9 }, gemini: { address: 'https://a.example' },
    limits: { avatar_max_bytes: 1000, min_context_tokens: 1, default_context_tokens: 9 } };
  const answers = { '/api/setup/context': () => context, '/api/setup/status': () => ({ state: 'setup', failures: 0 }), '/api/setup/complete': () => ({ ok: true }),
    '/api/setup/name': ({ persona_name: name }) => about(name.trim()) };
  const store = { getItem: () => null, setItem() {}, removeItem() {} };
  vm.runInContext(source, vm.createContext({ URL, URLSearchParams, Intl, sessionStorage: store, localStorage: store, history: { replaceState() { location.hash = ''; } }, setTimeout() {},
    location, addEventListener(name, handler) { windowListeners[name] = handler; }, createImageBitmap: async () => ({ width: 8, height: 8 }),
    document: { querySelector: selector => selector === 'input[name="service"]:checked' ? kept : get(selector),
      querySelectorAll: selector => ({ '[data-step]': sections, '[data-preview="avatar"]': images, '[data-preview="name"]': names })[selector] ?? [],
      createElement: () => Object.assign(new Element(), { getContext: () => ({ drawImage() {} }), toDataURL: () => 'data:image/png;base64,QUJD' }) },
    fetch: async (path, { body, headers } = {}) => { if (headers) codes.push(headers['X-Setup-Code']); const input = body && JSON.parse(body); if (body) sent.push([path, input]); return { ok: true, json: async () => answers[path](input) }; } }));
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  const at = () => `${sections.filter(section => !section.hidden).map(section => section.dataset.step)}: ${get('#progress').textContent.replace('设置 · ', '')}`;
  return { get, sent, at, codes, location,
    arrive: async code => { location.hash = `#code=${code}`; windowListeners.hashchange(); await settle(); },
    images, names, settle,
    next: async () => { get('#setupForm').listeners.submit({ preventDefault() {} }); await settle(); return at(); },
    back: () => { get('#back').listeners.click(); return at(); },
    pick: async () => { get('#avatarFile').listeners.change({ target: { files: [{ type: 'image/png', size: 9 }], value: '' } }); await settle(); } };
}
const avatarSent = page => page.sent.find(([path]) => path === '/api/setup/complete')[1].avatar;

test('six steps, one after the other, there and back', async () => {
  const page = await open();
  assert.equal(page.at(), '1: 第 1 步，共 6 步');
  assert.deepEqual([await page.next(), await page.next()], ['2: 第 2 步，共 6 步', '3: 第 3 步，共 6 步']);
  page.get('#personaName').value = ' 小测 ';
  assert.equal(await page.next(), '4: 第 4 步，共 6 步');
  assert.deepEqual([page.names[0].textContent, page.images[0].src], ['小测', '/plain.svg']);
  await page.pick();
  assert.deepEqual([page.images[0].src, page.get('#clearAvatar').hidden], ['data:image/png;base64,QUJD', false]);
  assert.deepEqual([await page.next(), await page.next()], ['5: 第 5 步，共 6 步', '6: 第 6 步，共 6 步']);
  assert.deepEqual([page.back(), page.back(), page.back()], ['5: 第 5 步，共 6 步', '4: 第 4 步，共 6 步', '3: 第 3 步，共 6 步']);
  await page.next(); await page.next(); await page.next(); await page.next();
  assert.equal(avatarSent(page), 'QUJD');
});

test('a name that brings its own picture: five steps without a gap, and the one chosen before is dropped', async () => {
  const page = await open({ saved: '小测', hasAvatar: true });
  await page.next(); await page.next();
  assert.equal(await page.next(), '4: 第 4 步，共 6 步');
  assert.equal(page.images[0].src, '/avatar');
  await page.pick();
  page.back();
  page.get('#personaName').value = '无图';
  assert.equal(await page.next(), '5: 第 4 步，共 5 步');
  assert.equal(page.back(), '3: 第 3 步，共 5 步');
  await page.next();
  assert.equal(await page.next(), '6: 第 5 步，共 5 步');
  assert.deepEqual([page.images[1].src, page.names[1].textContent, page.get('#next').textContent], ['/special.png', '无图', '开始聊天']);
  await page.next();
  assert.equal(avatarSent(page), null);
});

test('back to another name: the picture step is there again, with the built-in one', async () => {
  const page = await open();
  await page.next(); await page.next();
  page.get('#personaName').value = '小测';
  await page.next(); await page.pick(); page.back();
  page.get('#personaName').value = '无图';
  await page.next(); page.back();
  page.get('#personaName').value = '小新';
  assert.equal(await page.next(), '4: 第 4 步，共 6 步');
  assert.deepEqual([page.images[0].src, page.get('#clearAvatar').hidden], ['/plain.svg', true]);
});

test('opened again under such a name: five steps from the start, and a picture set on the command line stays', async () => {
  const page = await open({ saved: '无图', hasAvatar: true });
  assert.equal(page.at(), '1: 第 1 步，共 5 步');
  for (let i = 0; i < 4; i++) await page.next();
  assert.equal(page.at(), '6: 第 5 步，共 5 步');
  await page.next();
  assert.equal(avatarSent(page), undefined);
});

test('the link with the code also works in a tab that already shows this page', async () => {
  const page = await open({ hash: '' });
  assert.deepEqual([page.get('#codeForm').hidden, page.codes], [false, []]);
  await page.arrive('NEW');
  assert.deepEqual([page.at(), page.get('#codeForm').hidden, page.codes, page.location.hash], ['1: 第 1 步，共 6 步', true, ['NEW'], '']);
});
