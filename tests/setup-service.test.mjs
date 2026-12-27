// The setup page's service and the hand-over to the app, over real HTTP on loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { createRuntime } from '../src/setup/runtime.mjs';
import { createCodeGuard, createSetupCode } from '../src/setup/service.mjs';
import { loadSettings, saveSettings } from '../src/settings.mjs';
import { main } from '../scripts/setup.mjs';
import { testPorts } from './support/ports.mjs';
import { KEY, PNG, PUBLIC, TOKEN, allFiles, fakeModel, filesContaining, quiet, tempDirs } from './support/setup-fixture.mjs';

// Stands where the app would; for tests that are about the setup service and not about chatting.
const standIn = (seen = []) => async config => {
  seen.push(config);
  const server = http.createServer((req, res) => { res.writeHead(404); res.end('{}'); });
  return { start: () => new Promise(resolve => server.listen(config.ports.web, config.host, resolve)),
    stop: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
};

async function open(t, { fake = null, app = standIn(), dirs = tempDirs(t), host = '127.0.0.1', watchMs = 50, io, ports, publicDir = PUBLIC } = {}) {
  ports ??= await testPorts(2).then(([web, api]) => ({ web, api }));
  const logger = quiet();
  const runtime = createRuntime({ dataDir: dirs.dataDir, secretsDir: dirs.secretsDir, publicDir, host, ports, createApp: app, logger, geminiBaseUrl: fake?.gemini, testTimeoutMs: 5000, watchMs, io });
  await runtime.start();
  dirs.closeFirst(() => runtime.stop());
  const base = `http://127.0.0.1:${ports.web}`;
  const send = async (path, body, headers = {}) => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { 'X-Setup-Code': runtime.setupCode() ?? '', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await response.text();
    let json = null; try { json = JSON.parse(text); } catch { /* a page or a picture */ }
    return { status: response.status, headers: response.headers, text, json };
  };
  return { runtime, dirs, logger, base, send, ports };
}
async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error(`waited too long for ${what}`);
}
const geminiInput = (extra = {}) => ({ service: { type: 'gemini', model: 'gemini-flash-latest', api_key: KEY }, persona_name: '小测', timezone: 'Asia/Shanghai', ...extra });
const customInput = (fake, extra = {}) => ({ service: { type: 'custom', base_url: fake.custom, model: 'test-model', context_tokens: 32768, api_key: KEY }, persona_name: '小测', timezone: 'Asia/Shanghai', ...extra });

test('while setup is open only the page, its files and /api/setup are served', async t => {
  const { send, logger, runtime, ports } = await open(t);
  assert.match(runtime.setupCode(), /^[2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){3}$/);
  assert.ok(logger.text().includes(`http://127.0.0.1:${ports.web}/setup.html#code=${runtime.setupCode()}`));
  for (const path of ['/', '/setup.html', '/setup.js', '/metro.css', '/avatar.svg', '/avatar']) assert.equal((await send(path)).status, 200, path);
  for (const path of ['/api/state', '/api/memories', '/v1/models', '/openapi.json']) {
    const { status, json } = await send(path);
    assert.deepEqual([status, json.error], [503, 'setup_required'], path);
  }
  assert.equal((await send('/api/chat', {})).status, 503);
  assert.deepEqual([(await send('/index.html')).status, (await send('/index.html')).headers.get('location')], [302, '/setup.html']);
  for (const path of ['/app.js', '/..%2fpackage.json', '/settings.json']) assert.equal((await send(path)).status, 404, path);
  const page = await send('/setup.html');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
});

test('everything but the state query needs the setup code', async t => {
  const { send } = await open(t);
  assert.deepEqual((await send('/api/setup/status', undefined, { 'X-Setup-Code': '' })).json, { state: 'setup', failures: 0 });
  for (const [path, body] of [['/api/setup/context'], ['/api/setup/test', {}], ['/api/setup/complete', {}], ['/api/setup/resume', {}]]) {
    assert.equal((await send(path, body, { 'X-Setup-Code': '' })).status, 401, path);
  }
  assert.equal((await send('/api/setup/context', undefined, { 'X-Setup-Code': 'WRONG' })).status, 401, 'the fifth wrong try');
  assert.equal((await send('/api/setup/context')).status, 429, 'now even the right code has to wait');
});

test('guessing the code: five tries, then waits that double, counted per address', () => {
  let now = 0;
  const code = createSetupCode(), guard = createCodeGuard(code, () => now);
  for (let i = 0; i < 5; i++) assert.equal(guard('a', 'WRONG').status, 401);
  assert.deepEqual(guard('a', code), { ok: false, status: 429, retry: 30 });
  assert.equal(guard('b', code).ok, true);
  now = 30_000;
  assert.equal(guard('a', 'WRONG').status, 401);
  assert.equal(guard('a', code).retry, 60);
  now += 60_000;
  assert.equal(guard('a', ` ${code.toLowerCase()} `).ok, true);
  assert.equal(guard('a', 'WRONG').status, 401, 'counting starts again after the right code');
});

test('other sites and other content types cannot submit', async t => {
  const { send, base } = await open(t);
  assert.equal((await send('/api/setup/test', '{}', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await send('/api/setup/test', '{}', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415);
  for (const origin of ['http://evil.example', 'null', 'http://127.0.0.1:1']) assert.equal((await send('/api/setup/test', {}, { Origin: origin })).status, 403, origin);
  assert.equal((await send('/api/setup/test', {}, { Origin: base })).status, 422, 'the page itself gets through to the checks');
  assert.equal((await send('/api/setup/test', 'not json')).status, 400);
  assert.equal((await send('/api/setup/test', { x: 'y'.repeat(70_000) })).status, 413);
});

test('every field is checked, and all complaints come at once', async t => {
  const { send, dirs } = await open(t);
  const all = await send('/api/setup/complete', { service: { type: 'custom', base_url: 'nope', model: 'm' }, persona_name: '<x>', timezone: 'Mars/Base', avatar: Buffer.from('<svg/>').toString('base64'), access_token: 'short', diary: 'yes' });
  assert.equal(all.status, 422);
  assert.deepEqual(Object.keys(all.json.fields).sort(), ['access_token', 'avatar', 'base_url', 'diary', 'persona_name', 'timezone']);
  const one = async (input, field) => { const { status, json } = await send('/api/setup/complete', input); assert.equal(status, 422, field); assert.deepEqual(Object.keys(json.fields), [field]); };
  await one(geminiInput({ persona_name: undefined }), 'persona_name');
  await one(geminiInput({ timezone: undefined }), 'timezone');
  await one(geminiInput({ service: undefined }), 'service');
  await one(geminiInput({ service: { type: 'gemini' } }), 'api_key');
  await one(geminiInput({ service: { type: 'gemini', model: 'a b', api_key: KEY } }), 'model');
  await one(geminiInput({ avatar: '***' }), 'avatar');
  await one({ ...geminiInput(), service: { type: 'custom', base_url: 'https://a.example/v1', model: 'm' }, web_search: true }, 'web_search');
  await one({ ...geminiInput(), service: { type: 'custom', base_url: 'https://a.example/v1', model: 'm', context_tokens: 10 } }, 'context_tokens');
  assert.equal(existsSync(join(dirs.dataDir, 'settings.json')), false);
});

test('without consent to that very address nothing is written or sent', async t => {
  const { send, dirs } = await open(t);          // the real Gemini address, so a request would be noticed as a failed test
  const input = geminiInput({ skip_test: true });
  for (const consent of [undefined, '', 'https://other.example']) {
    const { status, json } = await send('/api/setup/complete', { ...input, consent });
    assert.deepEqual([status, json.error, json.address], [422, 'consent', 'https://generativelanguage.googleapis.com']);
  }
  assert.equal(existsSync(join(dirs.secretsDir, 'api-key')), false);
  assert.equal((await send('/api/setup/complete', { ...input, consent: 'https://generativelanguage.googleapis.com' })).status, 200);
  const trust = JSON.parse(readFileSync(join(dirs.dataDir, 'inference-trust.json'), 'utf8'));
  assert.deepEqual(trust.records.map(record => record.endpoint).sort(), ['gemini', 'gemini-native']);
});

test('no access token: said clearly, not refused, and repeated at every start', async t => {
  const fake = await fakeModel(t), { send, dirs, logger, runtime } = await open(t, { host: '0.0.0.0', fake, app: createApp });
  const { json } = await send('/api/setup/context');
  assert.deepEqual([json.password, json.local_only], ['off', false]);
  assert.match(json.no_password_risk, /能连到这个地址的人都能看聊天、冒充你说话、查看记忆.*VPN、Cloudflare Zero Trust、带登录的反向代理/);
  assert.equal((await send('/api/setup/complete', geminiInput())).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  assert.equal((await send('/api/state')).status, 200);
  assert.equal(loadSettings(dirs.dataDir).access_password, false);
  assert.match(logger.text(), /提醒：没有访问口令：能连到这个地址的人/);
  await runtime.stop();
  const again = await open(t, { fake, dirs });
  assert.equal(again.runtime.state(), 'app');
  assert.match(again.logger.text(), /提醒：没有访问口令：这台电脑上的其他用户/);
});

test('a token that should be there but is not leads to the setup page, never to an open chat', async t => {
  const fake = await fakeModel(t), first = await open(t, { fake });
  await first.send('/api/setup/complete', geminiInput({ access_token: TOKEN }));
  await until(() => first.runtime.state() === 'app', 'the app');
  await first.runtime.stop();
  const settings = join(first.dirs.dataDir, 'settings.json'), token = join(first.dirs.secretsDir, 'access-token'), written = JSON.parse(readFileSync(settings, 'utf8'));
  assert.equal(written.access_password, true);
  const { access_password: _, allowed_hosts: __, ...older } = written;      // as written before these fields existed
  const start = async (values, text, host) => {
    writeFileSync(settings, JSON.stringify(values));
    if (text === null) rmSync(token, { force: true }); else writeFileSync(token, text);
    const seen = [], { runtime, send } = await open(t, { fake, dirs: first.dirs, host, app: standIn(seen) });
    const state = runtime.state(), context = state === 'setup' ? (await send('/api/setup/context')).json : null;
    await runtime.stop();
    return { state, context, token: seen[0]?.authToken, now: JSON.parse(readFileSync(settings, 'utf8')).access_password };
  };
  for (const text of [null, '', ' \n']) {
    const { state, context } = await start(written, text);
    assert.deepEqual([state, context.password, context.can_resume], ['setup', 'lost', false]);
    assert.match(context.last_error, /访问口令的文件不见了/);
  }
  assert.deepEqual(await start(older, TOKEN), { state: 'app', context: null, token: TOKEN, now: true });
  assert.deepEqual(await start(older, null), { state: 'app', context: null, token: undefined, now: false });
  assert.equal((await start(older, '')).state, 'setup', 'an empty file: cannot be told');
  assert.equal((await start(older, null, '0.0.0.0')).state, 'setup', 'open to others without a token was not possible then');

  // On the page: a decision is needed, and "none" is one.
  writeFileSync(settings, JSON.stringify(written));
  const { send, runtime, dirs } = await open(t, { fake, dirs: first.dirs });
  assert.deepEqual(Object.keys((await send('/api/setup/complete', {})).json.fields), ['access_token']);
  assert.equal((await send('/api/setup/complete', { access_token: null })).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  assert.equal(loadSettings(dirs.dataDir).access_password, false);
});

test('opened again: an unmentioned token stays, null removes it', async t => {
  const fake = await fakeModel(t), { send, dirs, runtime } = await open(t, { fake }), token = join(dirs.secretsDir, 'access-token');
  const change = async input => {
    if (runtime.state() === 'app') saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: false });
    await until(() => runtime.state() === 'setup', 'the setup page');
    assert.equal((await send('/api/setup/complete', input)).status, 200);
    await until(() => runtime.state() === 'app', 'the app');
    return [loadSettings(dirs.dataDir).access_password, existsSync(token)];
  };
  assert.deepEqual(await change(geminiInput({ access_token: TOKEN })), [true, true]);
  assert.deepEqual(await change({ diary: false }), [true, true]);
  assert.deepEqual(await change({ access_token: null }), [false, false]);
  assert.deepEqual(await change({ diary: true }), [false, false]);
});

test('opened under a domain name: it is announced, then allowed', async t => {
  const fake = await fakeModel(t), { dirs, runtime, ports } = await open(t, { fake, app: createApp });
  // fetch() does not let the Host header be set.
  const ask = (path, body, host = 'Chat.Example.com') => new Promise((resolve, reject) => {
    const req = http.request({ port: ports.web, host: '127.0.0.1', path, method: body ? 'POST' : 'GET', headers: { Host: host, Origin: `https://${host}`, 'X-Setup-Code': runtime.setupCode(), 'Content-Type': 'application/json' } }, res => {
      let text = ''; res.on('data', part => { text += part; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject); req.end(body && JSON.stringify(body));
  });
  const { json } = await ask('/api/setup/context');
  assert.deepEqual([json.new_domain, json.local_only], ['chat.example.com', true]);
  assert.match(json.no_password_risk, /能连到这个地址的人/, 'something in front passes requests on');
  assert.equal((await ask('/api/setup/context', undefined, 'my-server:3000')).json.new_domain, null);
  assert.equal((await ask('/api/setup/complete', geminiInput({ allowed_hosts: ['other.example'] }))).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  assert.deepEqual(loadSettings(dirs.dataDir).allowed_hosts, ['other.example', 'chat.example.com']);
  assert.deepEqual([(await ask('/api/state')).status, (await ask('/api/state', undefined, 'other.example')).status, (await ask('/api/state', undefined, 'evil.example')).status], [200, 200, 403]);

  saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: false });
  await until(() => runtime.state() === 'setup', 'the setup page');
  assert.equal((await ask('/api/setup/context')).json.new_domain, null, 'known already');
  assert.equal((await ask('/api/setup/resume', {}, 'new.example')).status, 409, 'another name has to be shown before it is allowed');
  assert.equal((await ask('/api/setup/resume', {})).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
});

test('testing the connection writes nothing and reports each interface', async t => {
  const fake = await fakeModel(t, { compat: 'unknown-model' }), { send, dirs } = await open(t, { fake });
  const { status, json } = await send('/api/setup/test', { service: geminiInput().service });
  assert.deepEqual([status, json.ok, json.parts.map(part => part.ok)], [200, false, [true, false]]);
  assert.deepEqual([...allFiles(dirs.dataDir), ...allFiles(dirs.secretsDir)], []);
  const refused = await send('/api/setup/complete', geminiInput());
  assert.deepEqual([refused.status, refused.json.error], [422, 'test_failed'], 'a failing service does not get written');
  assert.deepEqual([...allFiles(dirs.dataDir), ...allFiles(dirs.secretsDir)], []);
});

test('finishing hands the port over to the real app, and the code is worth nothing afterwards', async t => {
  const fake = await fakeModel(t), { runtime, send, base, dirs, logger } = await open(t, { fake, app: createApp });
  const code = runtime.setupCode();
  const answer = await send('/api/setup/complete', geminiInput({ avatar: PNG.toString('base64'), access_token: TOKEN }));
  assert.deepEqual([answer.status, answer.json.ok], [200, true]);
  await until(() => runtime.state() === 'app', 'the app');
  assert.equal((await send('/index.html')).status, 200, 'not sent back to the setup page any more');
  const auth = { Authorization: `Bearer ${TOKEN}` };
  assert.equal((await send('/api/state')).status, 401, 'the page takes this as "ready"');
  const state = await send('/api/state', undefined, auth);
  assert.deepEqual([state.json.persona_name, state.json.timezone], ['小测', 'Asia/Shanghai']);
  assert.equal((await send('/api/setup/context', undefined, { 'X-Setup-Code': code, ...auth })).status, 404);
  const avatar = await fetch(base + '/avatar');
  assert.deepEqual([avatar.headers.get('content-type'), Buffer.from(await avatar.arrayBuffer()).equals(PNG)], ['image/png', true]);

  const config = JSON.parse(readFileSync(join(dirs.dataDir, 'inference.json'), 'utf8'));
  assert.equal(JSON.stringify(config).includes('experimental_tools'), false, 'web search is off unless asked for');
  fake.requests.length = 0;
  const chat = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '今天去爬山了' }] }) });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, '合成回复。');
  assert.ok(fake.requests.some(request => request.native) && fake.requests.every(request => request.body.tools === undefined));

  // Neither secret anywhere but in secrets/.
  await runtime.stop();
  for (const secret of [KEY, TOKEN]) {
    assert.deepEqual(filesContaining(dirs.dataDir, secret), []);
    assert.equal(logger.text().includes(secret), false);
    assert.equal(answer.text.includes(secret) || state.text.includes(secret), false);
  }
  assert.equal(filesContaining(dirs.secretsDir, KEY).length, 1);
});

test('web search is written only when asked for, and dropped with a reason when refused', async t => {
  for (const [search, enabled] of [['ok', true], [429, false]]) {
    const fake = await fakeModel(t, { search }), { send, dirs, runtime } = await open(t, { fake });
    const { json } = await send('/api/setup/complete', geminiInput({ web_search: true }));
    assert.equal(json.web_search.enabled, enabled);
    assert.equal(Boolean(json.web_search.reason), !enabled);
    await until(() => runtime.state() === 'app', 'the app');
    assert.equal(loadSettings(dirs.dataDir).web_search, enabled);
    assert.equal(readFileSync(join(dirs.dataDir, 'inference.json'), 'utf8').includes('google_search'), enabled);
  }
});

test('own service: what the test found out is what gets written', async t => {
  const fake = await fakeModel(t, { structured: ['json_object', 'none'], thinkTokens: 1000, prefix: '/v1/' }), seen = [];
  const { send, dirs, runtime } = await open(t, { fake, app: standIn(seen) });
  const input = customInput(fake);
  assert.equal((await send('/api/setup/complete', { ...input, service: { ...input.service, base_url: fake.origin } })).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  const { endpoints } = JSON.parse(readFileSync(join(dirs.dataDir, 'inference.json'), 'utf8'));
  assert.deepEqual([endpoints.custom.base_url, endpoints.custom.structured, endpoints.custom.reasoning_reserve_tokens, endpoints.custom.input_modalities], [fake.custom, 'json_object', 4096, undefined]);
  const profile = JSON.parse(readFileSync(join(dirs.dataDir, 'model-profile.json'), 'utf8'));
  assert.deepEqual([profile.id, profile.short_term_memory, profile.context_window_tokens], ['custom', 'context', 32768]);
  assert.deepEqual(seen[0].settings, { persona_name: '小测', timezone: 'Asia/Shanghai', web_search: false, diary: true, neglect: false, allowed_hosts: [] });
});

test('own service with the real app: one message, one reply', async t => {
  const fake = await fakeModel(t), { send, base, runtime } = await open(t, { fake, app: createApp });
  assert.equal((await send('/api/setup/complete', customInput(fake))).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  const chat = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '今天去爬山了' }] }) });
  assert.equal((await chat.json()).choices[0].message.content, '合成回复。');
  assert.equal((await send('/api/state')).json.attachments, null, 'a text-only service takes no pictures');
});

test('writing fails half way: nothing looks finished, nothing leaks, and it can be tried again', async t => {
  let broken = true;
  const io = { rename(from, to) { if (broken && to.endsWith('inference.json')) throw Object.assign(new Error(`disk ${KEY}`), { code: 'EIO' }); renameSync(from, to); } };
  const fake = await fakeModel(t), { send, dirs, logger, runtime } = await open(t, { fake, io });
  const failed = await send('/api/setup/complete', geminiInput());
  assert.deepEqual([failed.status, failed.json.error], [500, 'failed']);
  assert.deepEqual([...allFiles(dirs.dataDir), ...allFiles(dirs.secretsDir)], []);
  assert.equal(loadSettings(dirs.dataDir).setup_complete, false);
  assert.equal(failed.text.includes(KEY) || logger.text().includes(KEY), false);
  broken = false;
  assert.equal((await send('/api/setup/complete', geminiInput())).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
});

test('the app cannot start: back to the setup page with the reason, the earlier setup untouched', async t => {
  let broken = true;
  const app = async config => { if (broken) throw new Error(`数据库打不开 ${KEY}`); return standIn()(config); };
  const fake = await fakeModel(t), { send, dirs, runtime, logger } = await open(t, { fake, app });
  const code = runtime.setupCode();
  assert.equal((await send('/api/setup/complete', geminiInput())).status, 200);
  await until(async () => { try { return (await send('/api/setup/status')).json.failures === 1; } catch { return false; } }, 'the setup page to come back');
  assert.equal(runtime.setupCode(), code, 'the open page keeps working');
  const { json, text } = await send('/api/setup/context');
  assert.match(json.last_error, /数据库打不开/);
  assert.equal(text.includes(KEY) || logger.text().includes(KEY), false);
  assert.deepEqual([...allFiles(dirs.dataDir), ...allFiles(dirs.secretsDir)], []);
  broken = false;
  assert.equal((await send('/api/setup/complete', geminiInput())).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
});

test('the API port is taken: the setup page says so instead of the process ending', async t => {
  const fake = await fakeModel(t), ports = await testPorts(2).then(([web, api]) => ({ web, api }));
  const other = http.createServer().listen(ports.api, '127.0.0.1');
  t.after(() => other.close());
  const { send, runtime } = await open(t, { fake, app: createApp, ports });
  assert.equal((await send('/api/setup/complete', geminiInput())).status, 200);
  await until(async () => { try { return (await send('/api/setup/status')).json.failures === 1; } catch { return false; } }, 'the setup page to come back');
  assert.match((await send('/api/setup/context')).json.last_error, new RegExp(`端口 ${ports.api} .*OPENICE_API_PORT`));
  await new Promise(resolve => other.close(resolve));
  assert.equal((await send('/api/setup/complete', geminiInput())).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
});

test('opened again while running: chats stay, one thing can be changed, the stored key is reused only for its own address', async t => {
  const fake = await fakeModel(t), { send, dirs, runtime, base } = await open(t, { fake, app: createApp });
  assert.equal((await send('/api/setup/complete', geminiInput({ avatar: PNG.toString('base64') }))).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: '今天去爬山了' }] }) });
  const before = loadSettings(dirs.dataDir), config = readFileSync(join(dirs.dataDir, 'inference.json'), 'utf8');

  const env = { OPENICE_DATA_DIR: dirs.dataDir, OPENICE_SECRETS_DIR: dirs.secretsDir };
  assert.equal(await main(['--reopen'], { env, print() {} }), 0);
  await until(() => runtime.state() === 'setup', 'the setup page');
  const { json, text } = await send('/api/setup/context');
  assert.deepEqual([json.persona_name, json.timezone, json.has_avatar, json.can_resume, json.service.type, json.service.has_key], ['小测', 'Asia/Shanghai', true, true, 'gemini', true]);
  assert.equal(text.includes(KEY), false);

  // The key was given to one address; it does not follow to another.
  const elsewhere = await fakeModel(t);
  await send('/api/setup/test', { service: { type: 'custom', base_url: elsewhere.custom, model: 'm' } });
  assert.deepEqual([...new Set(elsewhere.requests.map(request => request.key))], [null]);

  assert.equal((await send('/api/setup/complete', { web_search: true })).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  assert.deepEqual(loadSettings(dirs.dataDir), { ...before, web_search: true });
  const changed = JSON.parse(readFileSync(join(dirs.dataDir, 'inference.json'), 'utf8'));
  assert.deepEqual(changed.endpoints['gemini-native'].experimental_tools, ['google_search']);
  delete changed.endpoints['gemini-native'].experimental_tools;
  assert.deepEqual(changed, JSON.parse(config));
  assert.equal(readFileSync(join(dirs.secretsDir, 'api-key'), 'utf8'), KEY);
  const { messages } = (await send('/api/state')).json;
  assert.deepEqual(messages.map(message => message.content), ['今天去爬山了', '合成回复。']);
});

test('opened again and left as it was: resume goes straight back to chatting', async t => {
  const fake = await fakeModel(t), { send, dirs, runtime } = await open(t, { fake });
  assert.equal((await send('/api/setup/resume', {})).status, 409, 'there is nothing to go back to yet');
  await send('/api/setup/complete', geminiInput());
  await until(() => runtime.state() === 'app', 'the app');
  const before = loadSettings(dirs.dataDir);
  saveSettings(dirs.dataDir, { ...before, setup_complete: false });
  await until(() => runtime.state() === 'setup', 'the setup page');
  assert.equal((await send('/api/setup/resume', {})).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
  assert.deepEqual(loadSettings(dirs.dataDir), before);
});

test('a data directory that has moved finds its key in the current secrets directory', async t => {
  const fake = await fakeModel(t), first = await open(t, { fake });
  await first.send('/api/setup/complete', geminiInput());
  await until(() => first.runtime.state() === 'app', 'the app');
  await first.runtime.stop();
  const moved = tempDirs(t);
  mkdirSync(moved.root, { recursive: true });
  renameSync(first.dirs.dataDir, moved.dataDir);
  renameSync(first.dirs.secretsDir, moved.secretsDir);
  const second = await open(t, { fake, dirs: moved, app: createApp });
  assert.equal(second.runtime.state(), 'app');
  const { endpoints } = JSON.parse(readFileSync(join(moved.dataDir, 'inference.json'), 'utf8'));
  assert.equal(endpoints.gemini.api_key_file, join(moved.secretsDir, 'api-key'));
});

test('a damaged service configuration: the setup page names the file and the item, and new answers replace it', async t => {
  const fake = await fakeModel(t), first = await open(t, { fake });
  await first.send('/api/setup/complete', customInput(fake));
  await until(() => first.runtime.state() === 'app', 'the app');
  await first.runtime.stop();
  const path = join(first.dirs.dataDir, 'inference.json'), config = JSON.parse(readFileSync(path, 'utf8'));
  config.endpoints.custom[KEY] = 1;
  writeFileSync(path, JSON.stringify(config));
  const { runtime, send, logger } = await open(t, { fake, dirs: first.dirs, app: createApp });
  assert.equal(runtime.state(), 'setup');
  const { json, text } = await send('/api/setup/context');
  assert.match(json.service_problem, /inference\.json endpoints\.custom\..*未知的键.*改好这个文件，也可以重新填写/);
  assert.equal(json.last_error, json.service_problem);
  assert.deepEqual([json.service, json.can_resume, json.persona_name], [null, false, '小测']);
  const refused = await send('/api/setup/complete', {});
  assert.deepEqual([refused.status, Object.keys(refused.json.fields)], [422, ['service']]);
  assert.match(refused.json.fields.service, /inference\.json/);
  assert.equal([text, refused.text, logger.text()].some(output => output.includes(KEY)), false);
  assert.equal((await send('/api/setup/complete', { service: customInput(fake).service })).status, 200);
  await until(() => runtime.state() === 'app', 'the app');
});

test('damaged settings open the setup page with the reason', async t => {
  const dirs = tempDirs(t);
  mkdirSync(dirs.dataDir, { recursive: true });
  writeFileSync(join(dirs.dataDir, 'settings.json'), '{ broken');
  const { runtime, send } = await open(t, { dirs });
  assert.equal(runtime.state(), 'setup');
  assert.match((await send('/api/setup/context')).json.last_error, /settings\.json/);
});

for (const supplied of [true, false]) test(`one name is greeted differently and, with the picture ${supplied ? 'supplied, has it as her own' : 'missing, is asked for one like any other'}; similar names are not`, async t => {
  const dirs = tempDirs(t), publicDir = join(dirs.root, 'public'), special = Buffer.concat([PNG, Buffer.from('synthetic')]);
  cpSync(PUBLIC, publicDir, { recursive: true });
  if (supplied) writeFileSync(join(publicDir, 'avatar-classic.png'), special); else rmSync(join(publicDir, 'avatar-classic.png'), { force: true });
  const fake = await fakeModel(t), { send, base, runtime, logger } = await open(t, { fake, app: createApp, dirs, publicDir });
  const plain = [readFileSync(join(PUBLIC, 'avatar.svg')), 'image/svg+xml'], uploaded = [PNG, 'image/png'], hers = supplied ? [special, 'image/png'] : plain;
  const picture = async ([expected, type]) => {
    const response = await fetch(base + '/avatar');
    assert.deepEqual([response.headers.get('content-type'), Buffer.from(await response.arrayBuffer()).equals(expected)], [type, true]);
  };
  const reopen = async () => { saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: false }); await until(() => runtime.state() === 'setup', 'the setup page'); };
  const finish = async input => {
    assert.equal((await send('/api/setup/complete', input)).status, 200);
    await until(() => runtime.state() === 'app', 'the app');
    return (await send('/api/state')).json.greeting;
  };
  const about = async name => (await send('/api/setup/name', { persona_name: name })).json;
  const asked = { asks_for_avatar: true, built_in_avatar: '/avatar.svg' }, notAsked = { asks_for_avatar: false, built_in_avatar: '/avatar-classic.png' };
  assert.deepEqual(await about(' 小冰 '), { persona_name: '小冰', ...(supplied ? notAsked : asked) }, 'as it is after trimming');
  for (const name of ['小测', '小冰冰', '小 冰', 'XiaoIce', '小氷', '“小冰”']) assert.deepEqual(await about(name), { persona_name: name, ...asked });
  assert.deepEqual(Object.keys((await about('')).fields), ['persona_name']);
  assert.equal((await fetch(base + '/api/setup/name', { method: 'POST', body: '{}' })).status, 401);

  const usual = ['你可算来了', '先说好，我不负责一本正经。'], hersToo = ['在亿万人群中，我只属于你', '好久不见。'];
  assert.deepEqual(await finish(geminiInput({ avatar: PNG.toString('base64') })), usual);
  await picture(uploaded);
  await reopen();
  assert.deepEqual(await finish({ persona_name: '小冰', avatar: null }), hersToo);
  await picture(hers);
  await reopen();
  await picture(hers);
  assert.equal((await send('/api/setup/context')).json.asks_for_avatar, !supplied);
  assert.deepEqual(await finish({ persona_name: '小冰冰' }), usual);
  await picture(plain);
  await reopen();
  assert.deepEqual(await finish({ persona_name: '小冰', avatar: PNG.toString('base64') }), hersToo);
  await picture(uploaded);
  assert.doesNotMatch(logger.text(), /avatar|头像/);
});
