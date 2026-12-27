// The model services: what the configuration may say, who has to agree, what is sent, what comes back.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { customConfig, fakeModel, quietLogger, geminiConfig, searchingConfig, startApp, tempDir, writeConfig } from './support/fixture.mjs';
import { testPort } from './support/ports.mjs';
import { loadInferenceConfig, loadProfiles, validateInferenceConfig } from '../src/inference-config.mjs';
import { createInferencePort } from '../src/inference-port.mjs';
import { assertInferenceTrust, classifyAddress, confirmTrust, endpointOrigin, loadInferenceTrust, trustStatus, warningVersion } from '../src/inference-trust.mjs';

const KEY = 'fake-key-for-tests', somewhere = { origin: 'http://127.0.0.1:21999' };
const portFor = (inference, options = {}) => {
  const profiles = inference.profile ? { custom: inference.profile } : loadProfiles(options.dataDir ?? '.');
  return createInferencePort({ config: validateInferenceConfig(inference.config, profiles), profiles, dataDir: '.', logger: quietLogger(), ...options });
};
const HELLO = [{ role: 'system', content: '你是谁' }, { role: 'user', content: '在吗' }];

test('a configuration with a mistake is refused, and the message names the place', () => {
  const good = () => geminiConfig(somewhere).config, id = good().roles.reply[0], structured = good().roles.extraction[0];
  assert.doesNotThrow(() => validateInferenceConfig(good()));
  for (const [change, pattern] of [
    [config => { config.schema_version = 2; }, /schema_version/], [config => { config.extra = 1; }, /\$\.extra/], [config => { config.roles.reply = []; }, /roles\.reply/],
    [config => { config.roles.reply = ['nobody']; }, /roles\.reply\[0\]/], [config => { delete config.roles.extraction; }, /extraction/], [config => { config.roles.extraction = [id]; }, /结构化输出/],
    [config => { config.endpoints[id].base_url = 'http://example.com/v1'; }, /https/], [config => { config.endpoints[id].base_url = 'https://user:pass@example.com'; }, /base_url/],
    [config => { config.endpoints[id].profile = 'none'; }, /profile/], [config => { config.endpoints[id].timeouts.total_ms = 0; }, /total_ms/], [config => { config.endpoints[id].typo = true; }, /typo/],
    [config => { config.endpoints[id].experimental_tools = ['shell']; }, /experimental_tools/], [config => { config.endpoints[id].input_modalities = ['video']; }, /input_modalities/],
    [config => { config.endpoints[structured].extra_body = { messages: [] }; }, /协议字段/], [config => { delete config.endpoints[structured].copy_penalty; }, /照抄/],
    [config => { delete config.endpoints[id].api_key_env; }, /密钥来源/], [config => { delete config.endpoints[id].api_key_env; config.endpoints[id].api_key_file = 'key.txt'; }, /绝对路径/]
  ]) {
    const config = good();
    change(config);
    assert.throws(() => validateInferenceConfig(config), pattern, String(change));
  }
});

test('files: missing, broken, and the profile of an own service', t => {
  const dir = tempDir(t);
  assert.throws(() => loadInferenceConfig({ dataDir: dir }), /请先完成设置/);
  writeFileSync(join(dir, 'inference.json'), '{');
  assert.throws(() => loadInferenceConfig({ dataDir: dir }), /不是合法 JSON/);
  const own = customConfig(somewhere, 20_000);
  writeConfig(dir, own);
  assert.equal(loadProfiles(dir).custom.context_window_tokens ?? loadProfiles(dir).custom.context_tokens, 20_000);
  assert.ok(Object.isFrozen(loadInferenceConfig({ dataDir: dir }).endpoints));
  writeFileSync(join(dir, 'model-profile.json'), JSON.stringify({ ...own.profile, id: 'generic' }));
  assert.throws(() => loadProfiles(dir), /custom/);
});

test('addresses: this computer, the local network, everywhere else', () => {
  for (const [address, kind] of [['http://localhost:1/v1', 'local'], ['http://127.9.9.9', 'local'], ['http://[::1]:1', 'local'], ['http://192.168.1.5', 'lan'], ['http://10.1.1.1', 'lan'], ['http://172.16.0.1', 'lan'],
    ['http://172.32.0.1', 'public'], ['http://[fd00::1]', 'lan'], ['https://example.com', 'public'], ['https://localhost.example.com', 'public'], ['https://8.8.8.8', 'public']]) assert.equal(classifyAddress(address), kind, address);
  assert.equal(classifyAddress('http://box.example', 'lan'), 'lan');
  assert.equal(endpointOrigin('https://Example.com/v1/x'), 'https://example.com:443');
});

test('nothing is sent to an address outside until the user has agreed to it, for these uses', async t => {
  const dir = tempDir(t), inference = customConfig({ origin: 'https://example.com' }), { config } = inference, [id] = Object.keys(config.endpoints), trust = () => loadInferenceTrust(dir);
  assert.throws(() => assertInferenceTrust(config, trust()), /没有同意/);
  writeConfig(dir, inference);
  await assert.rejects(startApp(t, { model: somewhere, inference, dir }), /没有同意/);
  confirmTrust(dir, config, { endpoint: id });
  assert.equal(trustStatus(config, id, trust()).trusted, true);
  assert.equal(trust().records[0].warning_version, warningVersion(config.endpoints[id]));

  const changed = change => { const next = structuredClone(config); change(next.endpoints[id], next); return trustStatus(next, id, trust()).trusted; };
  assert.equal(changed(() => {}), true);
  assert.equal(changed(endpoint => { endpoint.base_url = 'https://elsewhere.example.com/v1'; }), false, 'another address');
  assert.equal(changed(endpoint => { endpoint.input_modalities = ['image']; }), false, 'pictures were not mentioned');
  assert.equal(changed((_, next) => { next.roles.perception = [id]; }), false, 'a new use');
  writeFileSync(join(dir, 'inference-trust.json'), JSON.stringify({ schema_version: 1, records: [{ ...trust().records[0], warning_version: 1 }] }));
  assert.equal(trustStatus(config, id, trust()).trusted, false, 'he was told something older');
  assert.equal(readFileSync(join(dir, 'inference-trust.json'), 'utf8').includes(KEY), false);
  writeFileSync(join(dir, 'inference-trust.json'), '{"schema_version":1,"records":[{"endpoint":"x"}]}');
  assert.throws(trust, /无效记录/);
});

test('the key goes into a header only, and is never in an answer or a log', async t => {
  const model = await fakeModel(t), port = portFor(geminiConfig(model));
  model.push('reply', '你好', `钥匙是 ${KEY}`);
  assert.equal((await port.call('reply', { messages: HELLO, stream: true })).text, '你好');
  const [request] = model.of('reply');
  assert.equal(request.headers['x-goog-api-key'], KEY);
  assert.equal(request.url.includes(KEY) || request.raw.includes(KEY), false);
  const leaked = await port.call('reply', { messages: HELLO, stream: true });
  assert.equal(leaked.error.code, 'INFER_SECRET_IN_RESPONSE');
  assert.equal(JSON.stringify(leaked).includes(KEY) || JSON.stringify(port.describe()).includes(KEY), false);
});

test('a key file has to lie outside the data directory', t => {
  const dir = tempDir(t), dataDir = join(dir, 'data'), inference = geminiConfig(somewhere);
  mkdirSync(dataDir);
  const withFile = file => { for (const endpoint of Object.values(inference.config.endpoints)) { delete endpoint.api_key_env; endpoint.api_key_file = file; } return () => portFor(inference, { dataDir }); };
  writeFileSync(join(dir, 'key'), KEY + '\n');
  writeFileSync(join(dataDir, 'key'), KEY);
  writeFileSync(join(dir, 'empty'), '\n');
  assert.doesNotThrow(withFile(join(dir, 'key')));
  for (const file of [join(dataDir, 'key'), join(dir, 'empty'), join(dir, 'missing')]) assert.throws(withFile(file), /密钥文件必须在数据目录之外/, file);
});

test('web search: only with the switch on, only for what she writes, and off when nothing is said', async t => {
  const model = await fakeModel(t), tools = [];
  for (const settings of [{}, { web_search: false }, { web_search: 'true' }, { web_search: true }]) {
    const app = await startApp(t, { model, settings, inference: searchingConfig(model) });
    const from = model.requests.length;
    await app.say('今天有什么新闻');
    tools.push(model.requests.slice(from).map(({ kind, body }) => [kind, body.tools ?? null]));
    await app.stop();
  }
  const none = [['reply', null], ['extraction', null]];
  assert.deepEqual(tools, [none, none, none, [['reply', [{ google_search: {} }]], ['extraction', null]]]);
});

test('an answer that was looked up is not remembered as something about herself', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, inference: searchingConfig(model), settings: { web_search: true } });
  model.push('reply', { text: '我养了一盆薄荷，叫小绿。', search: true });
  await app.say('查一下');
  assert.equal(app.all('SELECT 1 FROM self_facts').length, 0);
});

test('a structured answer is checked against its schema', async t => {
  const model = await fakeModel(t), schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  for (const structured of ['json_schema', 'json_object', 'none']) {
    const inference = customConfig(model);
    for (const endpoint of Object.values(inference.config.endpoints)) endpoint.structured = structured;
    const port = portFor(inference), from = model.requests.length;
    model.push('diary', '{"ok":true}', '{"ok":"yes"}', '好的');
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await port.call('grounding', { messages: HELLO, schema }));
    assert.deepEqual(results.map(result => result.error?.code ?? 'ok'), ['ok', 'INFER_SCHEMA', 'INFER_BAD_JSON'], structured);
    const { body } = model.requests[from];
    assert.equal(body.response_format?.type, structured === 'none' ? undefined : structured);
    assert.equal(body.messages[0].content.includes('JSON Schema'), structured !== 'json_schema');
  }
});

test('what a service can do wrong has a name, and nothing waits for ever', async t => {
  let answer;
  const server = http.createServer((req, res) => { req.resume(); answer(res); }), number = await testPort();
  await new Promise(resolve => server.listen(number, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const inference = customConfig({ origin: `http://127.0.0.1:${number}` });
  for (const endpoint of Object.values(inference.config.endpoints)) endpoint.timeouts = { headers_ms: 150, body_idle_ms: 150, total_ms: 400 };
  const port = portFor(inference), sse = 'data: {"choices":[{"index":0,"delta":{"content":"半"}}]}\n\n';
  const trickle = res => { res.writeHead(200); const timer = setInterval(() => res.write(': \n\n'), 60); res.on('close', () => clearInterval(timer)); };
  for (const [code, respond] of [
    ['INFER_HTTP_500', res => { res.writeHead(500); res.end(`secret ${KEY}`); }], ['INFER_HTTP_401', res => { res.writeHead(401); res.end(); }], ['INFER_BAD_JSON', res => res.end('data: {oops\n\n')],
    ['INFER_STREAM_ERROR', res => res.end(sse)], ['INFER_STREAM_ERROR', res => { res.write(sse); setTimeout(() => res.destroy(), 20); }], ['INFER_CONNECT', res => res.destroy()],
    ['INFER_HEADERS_TIMEOUT', () => {}], ['INFER_BODY_IDLE_TIMEOUT', res => res.write(sse)], ['INFER_TOTAL_TIMEOUT', trickle],
    ['INFER_EMPTY_WITH_REASONING', res => res.end('data: {"choices":[{"index":0,"delta":{"reasoning_content":"想"}}]}\n\ndata: [DONE]\n\n')]
  ]) {
    answer = respond;
    const result = await port.call('reply', { messages: HELLO, stream: true });
    assert.deepEqual([result.ok, result.error?.code, JSON.stringify(result).includes(KEY)], [false, code, false]);
  }
  answer = () => {};
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  assert.equal((await port.call('reply', { messages: HELLO, signal: controller.signal })).error.code, 'INFER_ABORTED');
});
