// What all pages share (public/page.js), and what no page may contain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';

const PUBLIC = new URL('../public/', import.meta.url);
const read = name => readFileSync(new URL(name, PUBLIC), 'utf8');

function load({ state = {}, status = 200, elements = [] } = {}) {
  const storage = new Map(), moved = [], asked = [];
  const context = vm.createContext({
    document: { querySelectorAll: () => elements }, location: { replace: path => moved.push(path) },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    fetch: async (path, options) => { asked.push([path, options.headers]); return { ok: status === 200, status, json: async () => state }; }
  });
  vm.runInContext(read('page.js'), context);
  return { page: context.OpenIcePage, storage, moved, asked };
}
const templated = template => ({ textContent: '原来的字', getAttribute: () => template, set innerHTML(value) { throw new Error('the name must never be put in as HTML'); } });

test('the name fills its places as text, whatever characters it has', () => {
  const title = templated('{name}的内心世界'), { page } = load({ elements: [title] });
  page.adopt({});
  assert.equal(title.textContent, '原来的字', 'neutral until the name is known');
  page.adopt({ persona_name: '<img src=x onerror=1>$&' });
  assert.equal(title.textContent, '<img src=x onerror=1>$&的内心世界');
  assert.equal(page.withName('跟{name}说'), '跟<img src=x onerror=1>$&说');
});

test('dates are shown in the configured timezone, also across summer time', () => {
  const { page } = load();
  page.adopt({ timezone: 'America/New_York' });
  assert.deepEqual({ ...page.parts('2026-01-15T04:30:00Z') }, { year: 2026, month: 1, day: 14, clock: '23:30', number: Date.UTC(2026, 0, 14) / 86_400_000 });
  assert.equal(page.parts('2026-07-15T04:30:00Z').clock, '00:30', 'one hour later in summer');
  assert.equal(page.parts('2026-07-15T03:59:00Z').number, page.parts('2026-07-14T05:00:00Z').number);
  assert.match(page.dayTitle('2026-07-15'), /2026年7月15日/);
  page.adopt({ timezone: 'No/Such' });
  assert.equal(page.parts('2026-07-15T04:30:00Z').clock, '00:30', 'an unknown timezone changes nothing');
});

test('requests carry the token; a 401 asks for it; an unfinished setup leads to the setup page', async () => {
  const good = load({ state: { persona_name: '小测', timezone: 'Asia/Tokyo' } });
  good.page.setToken('synthetic-token');
  assert.equal(good.storage.get('openice-token'), 'synthetic-token');
  await good.page.introduce();
  assert.deepEqual([good.asked[0][0], { ...good.asked[0][1] }, good.page.name()], ['/api/state', { Authorization: 'Bearer synthetic-token' }, '小测']);
  let needed = 0;
  await assert.rejects(load({ status: 401 }).page.request('/api/state', {}, () => needed++), /口令/);
  assert.equal(needed, 1);
  const setup = load({ status: 503, state: { error: 'setup_required', message: '还没有完成设置' } });
  await assert.rejects(setup.page.request('/api/state'), /还没有完成设置/);
  assert.deepEqual(setup.moved, ['/setup.html']);
});

test('no page names a persona, points at a machine, or loads anything from elsewhere', () => {
  for (const name of readdirSync(PUBLIC)) {
    const text = read(name);
    for (const word of ['小冰', '夏语冰', 'xiaobing', 'XiaoIce', 'Ollama', '192.168.', '同步']) assert.equal(text.toLowerCase().includes(word.toLowerCase()), false, `${name}: ${word}`);
    if (name.endsWith('.html')) {
      assert.doesNotMatch(text, /(?:src|href)="(?:https?:)?\/\//, `${name} loads only from itself`);
      if (name !== 'setup.html') assert.ok(text.indexOf('/page.js') > 0, `${name} loads page.js`);
      for (const [, id] of text.matchAll(/(?:for|aria-controls)="([^" ]+)"/g)) assert.ok(text.includes(`id="${id}"`), `${name}: #${id}`);
      for (const [, ids] of text.matchAll(/aria-describedby="([^"]+)"/g)) for (const id of ids.split(' ')) assert.ok(text.includes(`id="${id}"`), `${name}: #${id}`);
    }
  }
  assert.doesNotMatch(read('avatar.svg'), /<(?:script|image|text|foreignObject)|href/i);
  const { info, servers } = JSON.parse(read('openapi.json'));
  assert.deepEqual([info.version, servers.map(server => server.url)], [JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, ['/']]);
});

test('the setup page: every element its script looks for exists, nothing typed in is put in as HTML or stored', () => {
  const script = read('setup.js'), html = read('setup.html');
  for (const [, id] of script.matchAll(/'#([A-Za-z]+)[ ']/g)) assert.ok(html.includes(`id="${id}"`), `#${id}`);
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
  assert.deepEqual([...script.matchAll(/(?:local|session)Storage\.setItem\((\w+)/g)].map(match => match[1]).sort(), ['CODE', 'TOKEN']);
  assert.doesNotMatch(html, /style=|<script(?![^>]*src=)| on[a-z]+="/, 'the page keeps to its content security policy');
});

test('the setup page says what has to be said before consent, about search, and about the model alias', () => {
  const html = read('setup.html').replace(/<[^>]+>/g, '');
  for (const text of ['Google 会用你发送的内容和生成的回复来改进产品，并可能有人工审阅', '启用了计费的项目不会', '不要用免费密钥聊敏感的内容', '欧洲经济区、瑞士和英国',
    '联网搜索（测试功能）', '只适用于 Gemini 原生接口', '免费密钥可能用不了', '以 Google 定价页为准', '想固定用某一个版本，就填具体的模型名', '聊天、记忆、日记、上传的图片']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(read('setup.html'), /id="webSearch"[^>]*checked/);
});

test('the page of deleted memories does not promise that they are gone at once', () => {
  assert.match(read('forgotten-memory.html'), /换新的对话窗口之前，\{name\}仍可能看到它们；聊天原文不会删除/);
});

test('openapi.json lists what docs/API.md describes for other programs', () => {
  const docs = readFileSync(new URL('../docs/API.md', import.meta.url), 'utf8').split('## 给程序用的接口')[1].split('## 网页自己用的接口')[0];
  const described = [...docs.matchAll(/^### (.+)$/gm)].flatMap(([, title]) => [...title.matchAll(/`(GET|POST) ([^`?]+)/g)].map(([, method, path]) => `${method} ${path}`));
  const { paths, components } = JSON.parse(read('openapi.json')), listed = Object.entries(paths).flatMap(([path, methods]) => Object.keys(methods).map(method => `${method.toUpperCase()} ${path}`));
  assert.deepEqual(listed.sort(), described.sort());
  const statuses = (path, method = 'get') => Object.keys(paths[path][method].responses);
  for (const [path, methods] of Object.entries(paths)) for (const method of Object.keys(methods)) for (const status of ['401', '403']) assert.ok(statuses(path, method).includes(status), `${path} ${status}`);
  assert.ok(statuses('/api/health').includes('503') && statuses('/v1/chat/completions', 'post').includes('415'));
  assert.deepEqual(components.schemas.ChatRequest.properties.messages.items.properties.content.oneOf.map(kind => kind.type), ['string', 'array']);
});

test('the setup page speaks of the AI as "she", and of programs, services and settings as "it"', () => {
  const html = read('setup.html');
  for (const text of ['你给 AI 起名字，她会记得', '替她“思考”', '她叫什么由你决定']) assert.ok(html.includes(text), text);
  assert.deepEqual([...html.matchAll(/.{3}它/g)].map(match => match[0]), ['的条款它'], 'what is left is the web search');
});
