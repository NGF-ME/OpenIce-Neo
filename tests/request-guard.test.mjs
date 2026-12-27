// What web sites that are open in the same browser can and cannot do.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fakeModel, png, startApp } from './support/fixture.mjs';

const TOKEN = 'fake-token-for-tests', CORS = 'access-control-allow-origin';
const CHAT = JSON.stringify({ message: '外站写的' }), COMPLETION = JSON.stringify({ messages: [{ role: 'user', content: '外站写的' }] });

// fetch() does not let a program set Host, Origin or Sec-Fetch-Site freely.
const raw = (port, method, path, headers = {}, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path, headers: { ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...headers } }, res => {
    let text = '';
    res.on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('error', reject);
  req.end(body);
});
const status = async (...args) => (await raw(...args)).status;

async function open(t, options) {
  const model = await fakeModel(t), app = await startApp(t, { model, ...options });
  // The same data on both ports, and what is on one of them only.
  const reads = [[app.ports.web, '/v1/messages'], [app.ports.api, '/v1/messages'], [app.ports.web, '/api/state'], [app.ports.web, '/api/history?date=2026-03-02'], [app.ports.web, '/openapi.json'], [app.ports.api, '/api/health'], [app.ports.api, '/']];
  const writes = [[app.ports.web, '/api/chat', CHAT], [app.ports.web, '/v1/chat/completions', COMPLETION], [app.ports.api, '/v1/chat/completions', COMPLETION]];
  return { model, app, reads, writes };
}
const JSON_TYPE = { 'Content-Type': 'application/json' };

test('without a token: no CORS headers, and no preflight is granted', async t => {
  const { reads, writes } = await open(t);
  for (const [port, path] of reads) assert.equal((await raw(port, 'GET', path)).headers[CORS], undefined, path);
  for (const [port, path] of [...reads, ...writes]) {
    const answer = await raw(port, 'OPTIONS', path, { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' });
    assert.deepEqual([answer.status, answer.headers[CORS]], [403, undefined], path);
    assert.notEqual(await status(port, 'OPTIONS', path), 204, path);
  }
});

test('without a token: requests from other sites are refused, reading and writing', async t => {
  const { model, app, reads, writes } = await open(t);
  const foreign = port => [{ Origin: 'https://example.com' }, { Origin: 'null' }, { Origin: 'http://localhost:1' }, { Origin: `http://localhost:${port}` }, { Origin: `http://127.0.0.1.example.com:${port}` }, { Origin: 'http://127.0.0.1' }, { Origin: `ftp://127.0.0.1:${port}` }, { Origin: 'chrome-extension://abcdef' }, { Origin: '' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }];
  for (const [port, path] of reads) for (const headers of foreign(port)) assert.equal(await status(port, 'GET', path, headers), 403, path + JSON.stringify(headers));
  for (const [port, path, body] of writes) for (const headers of foreign(port)) {
    for (const type of ['application/json', 'text/plain']) assert.equal(await status(port, 'POST', path, { 'Content-Type': type, ...headers }, body), 403, path + JSON.stringify(headers));
  }
  assert.equal(await status(app.ports.web, 'POST', '/api/memories/1/forget', { Origin: 'https://example.com' }), 403);
  assert.equal(await status(app.ports.web, 'GET', '/', { 'Sec-Fetch-Site': 'cross-site' }), 200, 'a link to the empty page works');
  assert.equal(model.requests.filter(request => request.kind !== 'health').length, 0);
  assert.equal(app.all('SELECT 1 FROM messages').length, 0);
});

test('without a token: addresses, local names and listed domains are answered, other domains are not', async t => {
  const { app, reads } = await open(t, { settings: { allowed_hosts: ['chat.example.com', '聊天.example.net'] } });
  const everything = [...reads, [app.ports.web, '/'], [app.ports.web, '/avatar']];
  for (const [port, path] of everything) {
    for (const host of ['example.com', `example.com:${port}`, 'other.example.com', 'chat.example.com.example.org', 'localhost.example.com', '192.168.1.20.example.com', '127.0.0.1.', 'my-computer.localx', 'localhost@example.com', '[::1', '[1.2.3.4]', 'a b']) {
      assert.equal(await status(port, 'GET', path, { Host: host }), 403, `${path} ${host}`);
      assert.equal(await status(port, 'GET', path, { Host: host, Origin: `http://${host}` }), 403, `${path} ${host}`);
    }
    for (const name of ['localhost', 'LOCALHOST', '127.0.0.1', '192.168.1.20', '10.0.0.5', '203.0.113.9', '[::1]', '[fe80::1]', '[2001:db8::7]', 'my-computer', 'my-computer.local', 'chat.example.com', 'Chat.Example.com', 'xn--rss932g.example.net']) {
      for (const host of [name, `${name}:${port}`, `${name}:8443`]) assert.equal(await status(port, 'GET', path, { Host: host }), 200, `${path} ${host}`);
    }
  }
  const { text } = await raw(app.ports.web, 'GET', '/api/state', { Host: 'other.example.com:3000' });
  assert.match(JSON.parse(text).error, /allowed_hosts.*"other\.example\.com"/);
});

test('without a token: behind a proxy and in a local network the pages can write', async t => {
  const { app, writes } = await open(t, { settings: { allowed_hosts: ['chat.example.com'] } });
  const same = [['chat.example.com', 'https://chat.example.com'], ['chat.example.com:443', 'https://chat.example.com'], ['chat.example.com', 'http://chat.example.com'], ['chat.example.com:8443', 'https://chat.example.com:8443'],
    ['192.168.1.20:3000', 'http://192.168.1.20:3000'], ['192.168.1.20:3000', 'https://192.168.1.20:3000'], ['[2001:db8::7]:3000', 'http://[2001:db8::7]:3000'], ['my-computer.local:3000', 'http://my-computer.local:3000'], ['CHAT.example.com', 'https://chat.example.com']];
  const other = [['chat.example.com', 'https://chat.example.com:8443'], ['chat.example.com:3000', 'https://chat.example.com'], ['chat.example.com', 'https://example.com'], ['192.168.1.20:3000', 'http://192.168.1.21:3000'],
    ['192.168.1.20:3000', 'http://192.168.1.20'], ['192.168.1.20:3000', 'https://chat.example.com'], ['[2001:db8::7]:3000', 'http://[2001:db8::8]:3000'], ['elsewhere.example.com', 'https://elsewhere.example.com']];
  // An empty message is let in and answered with 400, without asking the model.
  for (const [port, path, body] of writes) {
    const empty = body.replace('外站写的', '');
    for (const [host, origin] of same) assert.equal(await status(port, 'POST', path, { ...JSON_TYPE, Host: host, Origin: origin }, empty), 400, `${path} ${host} ${origin}`);
    for (const [host, origin] of other) assert.equal(await status(port, 'POST', path, { ...JSON_TYPE, Host: host, Origin: origin }, empty), 403, `${path} ${host} ${origin}`);
  }
  assert.equal(app.all('SELECT 1 FROM messages').length, 0);
});

test('no token on an address others can reach: it starts; the reminder is left to the program around it', async t => {
  const model = await fakeModel(t), wide = await startApp(t, { model, host: '0.0.0.0' });
  assert.equal((await wide.get('/api/state')).status, 200);
  assert.deepEqual(wide.logger.lines.filter(line => line.includes('口令')), []);
});

test('without a token: the pages and other programs work as before', async t => {
  const { app, writes } = await open(t);
  for (const [port, path, body] of writes) {
    assert.equal(await status(port, 'POST', path, JSON_TYPE, body), 200, `${path}, a program`);
    await app.idle();
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
      assert.equal(await status(port, 'POST', path, { ...JSON_TYPE, Host: host, Origin: `http://${host}`, 'Sec-Fetch-Site': 'same-origin' }, body), 200, `${path}, our page`);
      await app.idle();
    }
  }
  const page = { Origin: app.url, 'Sec-Fetch-Site': 'same-origin' };
  assert.equal(await status(app.ports.web, 'GET', '/api/state', { 'Sec-Fetch-Site': 'same-origin' }), 200);
  assert.equal(await status(app.ports.web, 'GET', '/api/state', { 'Sec-Fetch-Site': 'none' }), 200, 'typed into the address bar');
  assert.equal(await status(app.ports.web, 'POST', '/api/memories/1/forget', page), 404, 'let in, but there is no such memory');
  assert.equal((await app.post('/api/attachments', png(), { 'Content-Type': 'image/png' })).status, 201);
});

test('with a token: it alone decides, other sites may use /v1 with it, page data has no CORS', async t => {
  const { model, app, reads, writes } = await open(t, { authToken: TOKEN });
  const auth = { Authorization: `Bearer ${TOKEN}` }, site = { Origin: 'https://example.com', 'Sec-Fetch-Site': 'cross-site' };
  const shared = (port, path) => !path.startsWith('/api/') && (port === app.ports.api || path.startsWith('/v1/'));
  for (const [port, path] of reads) {
    for (const headers of [{}, site, { Authorization: 'Bearer wrong' }]) assert.equal(await status(port, 'GET', path, headers), 401, path);
    const answer = await raw(port, 'GET', path, { ...auth, ...site, Host: 'my-computer.local' });
    assert.deepEqual([answer.status, answer.headers[CORS]], [200, shared(port, path) ? '*' : undefined], path);
    const preflight = await raw(port, 'OPTIONS', path, site);
    assert.deepEqual([preflight.status, preflight.headers[CORS]], shared(port, path) ? [204, '*'] : [401, undefined], path);
  }
  for (const [port, path, body] of writes) assert.equal(await status(port, 'POST', path, { ...JSON_TYPE, ...site }, body), 401, path);
  assert.equal(model.of('reply').length, 0);
});

for (const authToken of [undefined, TOKEN]) {
  test(`${authToken ? 'with' : 'without'} a token: JSON has to be called JSON`, async t => {
    const { model, app, writes } = await open(t, { authToken }), auth = authToken ? { Authorization: `Bearer ${authToken}` } : {};
    for (const [port, path, body] of [...writes, [app.ports.web, '/api/context/rollover', '{}'], [app.ports.web, '/api/diary/backfill', '{"dry_run":true}']]) {
      for (const type of ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx', undefined]) {
        assert.equal(await status(port, 'POST', path, { ...auth, ...(type ? { 'Content-Type': type } : {}) }, body), 415, `${path} ${type}`);
      }
    }
    assert.equal(model.of('reply').length, 0);
    const [port, path, body] = writes[2];
    assert.equal(await status(port, 'POST', path, { ...auth, 'Content-Type': 'application/json; charset=utf-8' }, body), 200);
    assert.equal(await status(app.ports.web, 'POST', '/api/diary/backfill', auth), 200, 'nothing sent is no JSON');
    assert.equal((await app.post('/api/attachments', png(), { ...auth, 'Content-Type': 'text/plain' })).status, 400, 'pictures have their own list');
  });
}
