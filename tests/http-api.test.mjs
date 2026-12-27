// What the two ports answer, and to whom.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { NAME, fakeModel, png, startApp, tempDir } from './support/fixture.mjs';

const TOKEN = 'fake-token-for-tests';
const bearer = token => ({ headers: { Authorization: `Bearer ${token}` } });
// fetch() tidies up "..", a raw request does not.
const rawPath = (port, path) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));

test('the token: 401 without the right one, 200 with it, 404 for an unknown path', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, authToken: TOKEN });
  for (const base of [app.url + '/api/state', app.url + '/api/memories', app.url + '/v1/messages', app.apiUrl + '/v1/messages', app.apiUrl + '/api/health', app.apiUrl + '/']) {
    assert.equal((await fetch(base)).status, 401, base);
    assert.equal((await fetch(base, bearer('wrong'))).status, 401, base);
    assert.equal((await fetch(base, bearer(TOKEN))).status, 200, base);
  }
  assert.equal((await fetch(app.url + '/api/nothing-here')).status, 401);
  assert.equal((await fetch(app.url + '/api/nothing-here', bearer(TOKEN))).status, 404);
  assert.equal((await fetch(app.apiUrl + '/api/state', bearer(TOKEN))).status, 404, 'the API port has no page data');
  const refused = await fetch(app.url + '/api/chat', { method: 'POST', body: JSON.stringify({ message: '你好' }) });
  assert.equal(refused.status, 401);
  assert.equal(model.requests.length, 0);
});

test('pages and the avatar need no token, and no other file can be reached', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, authToken: TOKEN });
  const page = await fetch(app.url + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  for (const path of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/src/app.mjs', '/..\\package.json', '/%00', '/%zz', '/missing.html', '//etc/passwd']) {
    assert.equal(await rawPath(app.ports.web, path), 404, path);
  }
});

test('/avatar is the built-in picture, or the uploaded one', async t => {
  const model = await fakeModel(t), plain = await startApp(t, { model, authToken: TOKEN });
  const builtIn = await fetch(plain.url + '/avatar');
  assert.deepEqual([builtIn.status, builtIn.headers.get('content-type'), builtIn.headers.get('x-content-type-options')], [200, 'image/svg+xml', 'nosniff']);
  const avatarPath = join(tempDir(t), 'mine.png');
  writeFileSync(avatarPath, png());
  const own = await startApp(t, { model, avatarPath });
  const uploaded = await fetch(own.url + '/avatar');
  assert.equal(uploaded.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()), png());
});

test('/api/state names the persona and the time zone, and offers pictures with the recommended service', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, authToken: TOKEN, timezone: 'America/New_York' });
  const state = await (await fetch(app.url + '/api/state', bearer(TOKEN))).json();
  assert.equal(state.persona_name, NAME);
  assert.equal(state.timezone, 'America/New_York');
  assert.equal(state.authRequired, true);
  assert.equal(state.model, 'gemini-flash-latest');
  assert.deepEqual([state.attachments.image, state.attachments.audio, state.attachments.maxImages], [true, true, 4]);
  assert.deepEqual([state.messages, state.pendingMessages, state.closed], [[], [], false]);
});

test('a request body that is not a JSON object: 400, not an error of the server', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model }), logged = app.logger.lines.length;
  for (const path of ['/api/chat', '/v1/chat/completions', '/api/context/rollover', '/api/diary/backfill']) {
    for (const base of path.startsWith('/v1/') ? [app.url, app.apiUrl] : [app.url]) for (const body of ['{', '{"message":"你好"', '你好', '"你好"', 'null', '5', '[]']) {
      const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.equal(response.status, 400, `${path} ${body}`);
      const { error } = await response.json();
      assert.match(path.startsWith('/v1/') ? error.message : error, /^请求体/);
    }
  }
  assert.equal(model.requests.length, 0);
  assert.deepEqual(app.logger.lines.slice(logged), []);
});

test('errors under /v1 have the form OpenAI clients read, everywhere else they are a text', async t => {
  const model = await fakeModel(t), open = await startApp(t, { model }), locked = await startApp(t, { model, authToken: 'fake-token-for-tests' });
  const type = { 'Content-Type': 'application/json' }, foreign = { Origin: 'https://example.com' };
  const cases = [
    [401, locked, 'POST', 'chat/completions', type, '{}'], [401, locked, 'GET', 'models', {}], [403, open, 'POST', 'chat/completions', { ...type, ...foreign }, '{}'], [403, open, 'GET', 'messages', foreign],
    [415, open, 'POST', 'chat/completions', { 'Content-Type': 'text/plain' }, '{}'], [400, open, 'POST', 'chat/completions', type, '{'], [400, open, 'POST', 'chat/completions', type, '{}'],
    [400, open, 'GET', 'messages?after_id=x', {}], [404, open, 'GET', 'nothing', {}]
  ];
  for (const [status, app, method, path, headers, body] of cases) for (const base of [app.url, app.apiUrl]) {
    const response = await fetch(`${base}/v1/${path}`, { method, headers, body }), { error, ...rest } = await response.json();
    assert.equal(response.status, status, path);
    assert.deepEqual(rest, {});
    assert.ok(error.message);
    assert.deepEqual({ ...error, message: '' }, { message: '', type: 'invalid_request_error', param: null, code: status === 401 ? 'invalid_api_key' : null });
  }
  // The model cannot be reached: whole, and as a stream.
  model.push('reply', { status: 400 }, { status: 400 });
  const failed = { type: 'server_error', param: null, code: null, message: '小测暂时没连上模型' }, ask = stream => open.post('/v1/chat/completions', { stream, messages: [{ role: 'user', content: '在吗' }] });
  const whole = await ask(false);
  assert.deepEqual([whole.status, whole.json.error], [502, failed]);
  assert.deepEqual(JSON.parse((await ask(true)).text.match(/^data: (.*error.*)$/m)[1]).error, failed);

  for (const [status, app, path, headers] of [[401, locked, '/api/state', {}], [403, open, '/api/state', foreign], [404, open, '/api/nothing', {}]]) {
    const response = await fetch(app.url + path, { headers });
    assert.deepEqual([response.status, typeof (await response.json()).error], [status, 'string'], path);
  }
  assert.equal(typeof (await (await fetch(locked.apiUrl + '/api/health')).json()).error, 'string');
});

test('other programs: models, messages by id, health', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  assert.equal((await app.get('/v1/models')).json.data[0].id, 'gemini-flash-latest');
  await app.say('一');
  await app.say('二');
  const { messages, next_after_id: next } = (await app.get('/v1/messages?after_id=2')).json;
  assert.deepEqual(messages.map(message => message.content).filter((_, index) => index === 0), ['二']);
  assert.equal(next, 4);
  assert.equal((await app.get('/v1/messages?after_id=x')).status, 400);
  assert.deepEqual((await app.get('/api/health')).json, { ok: true, model: 'gemini-flash-latest', service: { ok: true, models: ['models/gemini-flash-latest'] } });
  const root = (await (await fetch(app.apiUrl + '/')).json());
  assert.equal(root.api, app.apiUrl + '/v1');
});
