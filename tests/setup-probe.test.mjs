import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, testCustom, testInference } from '../src/setup/probe.mjs';
import { buildInference, normalizeService } from '../src/setup/service-config.mjs';
import { KEY, fakeModel } from './support/setup-fixture.mjs';

const gemini = (fake, { webSearch = false, model } = {}) =>
  buildInference(normalizeService({ type: 'gemini', model }, { geminiBaseUrl: fake.gemini }), { webSearch, keyFile: '/unused' }).config;
const custom = (fake, extra = {}) => normalizeService({ type: 'custom', base_url: fake.custom, model: 'test-model', ...extra });
const part = (result, id) => result.parts.find(item => item.id === id);
const tools = fake => fake.requests.filter(request => request.body.tools);

test('failures are told apart by what the user has to do', () => {
  const cases = [[{ errno: 'ECONNREFUSED' }, 'unreachable'], [{ errno: 'ENOTFOUND' }, 'unreachable'], [{ errno: 'TIMEOUT' }, 'timeout'],
    [{ errno: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'tls'], [{ status: 401 }, 'key_invalid'], [{ status: 400, body: 'API key not valid' }, 'key_invalid'],
    [{ status: 400, body: 'User location is not supported for the API use.' }, 'region'], [{ status: 429 }, 'quota'], [{ status: 402 }, 'quota'], [{ status: 403 }, 'forbidden'],
    [{ status: 404, body: 'The model `x` does not exist' }, 'model_not_found'], [{ status: 404, body: '<h1>' }, 'not_found'], [{ status: 400, body: 'temperature' }, 'bad_request'],
    [{ status: 302 }, 'redirect'], [{ status: 503 }, 'server_error'], [{ status: 200 }, null]];
  for (const [answer, code] of cases) assert.equal(classify(answer), code, JSON.stringify(answer));
});

test('Gemini: both interfaces are really tried, and no search tool is sent unless it was switched on', async t => {
  const fake = await fakeModel(t);
  const result = await testInference(gemini(fake), () => KEY);
  assert.equal(result.ok, true);
  assert.deepEqual(result.parts.map(item => [item.id, item.ok]), [['gemini-native', true], ['gemini', true]]);
  assert.deepEqual(result.web_search, { requested: false, enabled: false });
  assert.equal(tools(fake).length, 0);
  const native = fake.requests.find(request => request.native);
  assert.match(native.url, /^\/v1beta\/models\/gemini-flash-latest:streamGenerateContent/);
  assert.deepEqual(native.body.generationConfig.thinkingConfig, { thinkingLevel: 'medium' });
  const json = fake.requests.find(request => request.body.response_format);
  assert.deepEqual([json.body.response_format, json.body.reasoning_effort, json.body.max_tokens], [{ type: 'json_object' }, 'medium', 4096]);
});

test('Gemini: search switched on is tested with the tool', async t => {
  const fake = await fakeModel(t);
  const result = await testInference(gemini(fake, { webSearch: true }), () => KEY);
  assert.deepEqual(result.web_search, { requested: true, enabled: true });
  assert.deepEqual(tools(fake).map(request => request.body.tools), [[{ google_search: {} }]]);
});

test('Gemini: search refused but chat fine: the test passes, search goes off, and the reason is given', async t => {
  for (const status of [400, 403, 429]) {
    const fake = await fakeModel(t, { search: status });
    const result = await testInference(gemini(fake, { webSearch: true }), () => KEY);
    assert.equal(result.ok, true);
    assert.equal(result.web_search.enabled, false);
    assert.match(result.web_search.reason, /免费密钥.*--reopen/s);
    assert.equal(fake.requests.filter(request => request.native).length, 2, 'once with the tool, once without');
  }
});

test('Gemini: the compatible interface not knowing the model is reported on its own', async t => {
  const fake = await fakeModel(t, { compat: 'unknown-model' });
  const result = await testInference(gemini(fake, { model: 'some-model' }), () => KEY);
  assert.equal(result.ok, false);
  assert.equal(part(result, 'gemini-native').ok, true);
  assert.deepEqual([part(result, 'gemini').code, part(result, 'gemini').label], ['model_not_found', 'OpenAI 兼容接口']);
  const other = await testInference(gemini(await fakeModel(t, { native: 'unknown-model' })), () => KEY);
  assert.equal(part(other, 'gemini-native').code, 'model_not_found');
  assert.equal(part(other, 'gemini').ok, true);
});

test('a wrong key is not mistaken for refused search, and never shows up in the result', async t => {
  const fake = await fakeModel(t);
  const result = await testInference(gemini(fake, { webSearch: true }), () => 'wrong-key-999');
  assert.deepEqual(result.parts.map(item => item.code), ['key_invalid', 'key_invalid']);
  assert.equal(result.web_search.reason, undefined);
  assert.equal(JSON.stringify(result).includes('wrong-key-999'), false);
});

test('own service: the first JSON mode that works is chosen', async t => {
  for (const [structured, expected] of [[['json_schema', 'json_object', 'none'], 'json_schema'], [['json_object', 'none'], 'json_object'], [['none'], 'none']]) {
    const fake = await fakeModel(t, { structured });
    const result = await testCustom(custom(fake), KEY);
    assert.deepEqual([result.ok, result.detected.structured, result.detected.reasoning_reserve_tokens, result.warnings.length], [true, expected, 0, 0]);
  }
  const weak = await testCustom(custom(await fakeModel(t, { structured: [] })), KEY);
  assert.deepEqual([weak.ok, weak.detected.structured, weak.warnings.length], [true, 'none', 1]);
});

test('own service: a model that thinks first gets room for it', async t => {
  const some = await testCustom(custom(await fakeModel(t, { thinkTokens: 100 })), KEY);
  assert.equal(some.detected.reasoning_reserve_tokens, 4096, 'it answered, but it does think');
  const more = await testCustom(custom(await fakeModel(t, { thinkTokens: 1000 })), KEY);
  assert.equal(more.detected.reasoning_reserve_tokens, 4096);
  const much = await testCustom(custom(await fakeModel(t, { thinkTokens: 6000 })), KEY);
  assert.equal(much.detected.reasoning_reserve_tokens, 8192);
  const endless = await testCustom(custom(await fakeModel(t, { thinkTokens: 1e9 })), KEY);
  assert.equal(part(endless, 'custom').code, 'thinking_only');
  const inline = await testCustom(custom(await fakeModel(t, { reply: '<think>想</think>好' })), KEY);
  assert.equal(part(inline, 'custom').code, 'inline_thinking');
});

test('own service: a forgotten /v1 is found and added', async t => {
  const fake = await fakeModel(t, { prefix: '/v1/' });
  const result = await testCustom(custom(fake, { base_url: fake.origin }), KEY);
  assert.equal(result.detected.base_url, fake.custom);
});

test('own service: nobody there, or something that is no chat interface', async t => {
  const fake = await fakeModel(t);
  await fake.close();
  assert.equal(part(await testCustom(custom(fake), KEY), 'custom').code, 'unreachable');
  const page = await fakeModel(t, { prefix: '/elsewhere' });
  assert.equal(part(await testCustom(custom(page), KEY), 'custom').code, 'not_found');
});

test('addresses: what people paste is accepted, what is unsafe is refused with a hint', () => {
  const address = (base_url, extra = {}) => normalizeService({ type: 'custom', base_url, model: 'm', ...extra }).base_url;
  assert.equal(address(' https://a.example/v1/chat/completions/ '), 'https://a.example/v1');
  assert.equal(address('http://10.0.0.5:8000/v1/'), 'http://10.0.0.5:8000/v1');
  assert.equal(address('http://nas:8000/v1', { lan: true }), 'http://nas:8000/v1');
  for (const bad of ['http://a.example/v1', 'http://nas:8000/v1', 'ftp://a.example', 'a.example', 'https://u:p@a.example', 'https://a.example/?k=1', '']) {
    assert.throws(() => address(bad), error => error.field === 'base_url', bad);
  }
  for (const tokens of [100, 1.5, '32768', 1e9]) assert.throws(() => address('https://a.example', { context_tokens: tokens }), error => error.field === 'context_tokens');
});
