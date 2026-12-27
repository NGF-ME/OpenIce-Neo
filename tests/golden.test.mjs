// The exact requests of a fixed conversation, kept as checksums. A change to a prompt, to the order of the
// messages or to a parameter shows up here even when nobody meant to make one.
// After an intended change: OPENICE_UPDATE_GOLDEN=1 node --test tests/golden.test.mjs, and look at the diff.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fakeModel, geminiConfig, png, searchingConfig, sha256, startApp, wav } from './support/fixture.mjs';

// Attachments have random names.
const named = raw => [...new Set(raw.match(/att_[a-f0-9]{32}/g))].reduce((all, name, index) => all.replaceAll(name, `att_${index + 1}`), raw);
function sums(raw) {
  const text = named(raw);
  return { bytes: Buffer.byteLength(text), sha256: sha256(text) };
}
const learned = (upserts, events) => JSON.stringify({ upserts, events, delete_keys: [] });

async function record(t, settings) {
  // The look at whether to write first runs on a real timer; it is on only while the test waits for it.
  const timers = {}, model = await fakeModel(t), inference = (settings.web_search ? searchingConfig : geminiConfig)(model);
  const app = await startApp(t, { model, settings, inference, timezone: 'America/New_York', at: '2026-03-07T20:00:00Z', timers, chance: () => 0 });
  const upload = async (bytes, type) => (await app.post('/api/attachments', bytes, { 'Content-Type': type })).json.id;
  model.push('extraction', learned([{ fact_type: 'preference', category: '爱好', key: '爱好/茶', value: '用户喜欢喝茶', evidence: '喜欢喝茶', confidence: .8 }],
    [{ subject: 'user', topic: '爬山', summary: '用户去爬山了', evidence: '今天去爬山了', time_scope: 'today', status: 'completed', occurrence: 'new', habit_candidate: '爬山' }]));
  await app.say('我喜欢喝茶，今天去爬山了');
  model.push('reply', '我养了一盆薄荷，叫小绿。');
  await app.say('你养花吗？');
  await app.say('看这张', { attachments: [await upload(png(3), 'image/png')] });
  app.pass(5);
  await app.say('', { attachments: [await upload(wav(), 'audio/wav')] });
  model.push('review', '{"claims":[{"fragment":"爬山","evidence_quote":"今天去爬山了"}],"reply":""}');
  model.push('reply', '你说去爬山了呀。');
  await app.say('你还记得我上次说去哪了吗');
  model.push('reply', '你说去爬山了呀。', '换一句新的。');
  await app.say('再说一遍');
  model.push('reply', { status: 503 });
  await app.say('信号不好');
  app.pass(60);
  await app.say('晚安，我先睡了');
  app.pass(11);
  await app.diary();
  app.pass(180);
  timers.proactiveTickMs = 15;
  await app.restart();
  assert.ok(await app.passUntil(() => model.of('proactive').length, { step: 0 }));
  delete timers.proactiveTickMs;
  await app.restart();
  await app.newWindow();
  await app.say('早');
  return model.requests;
}
const summary = requests => requests.map(({ kind, native, url, body, raw }) => ({ kind, interface: native ? 'gemini' : 'openai', url, tools: Boolean(body.tools), ...sums(raw) }));

for (const [name, settings] of [['default', { neglect: true }], ['web-search', { neglect: true, web_search: true }]]) {
  test(`${name}: every request is the same as before`, async t => {
    const file = new URL(`./golden/${name}.json`, import.meta.url), requests = summary(await record(t, settings));
    if (process.env.OPENICE_UPDATE_GOLDEN === '1') {
      mkdirSync(new URL('./golden/', import.meta.url), { recursive: true });
      writeFileSync(file, '[\n' + requests.map(request => '  ' + JSON.stringify(request)).join(',\n') + '\n]\n');
      return;
    }
    const expected = JSON.parse(readFileSync(file, 'utf8'));
    for (const [index, request] of expected.entries()) assert.deepEqual(requests[index], request, `request ${index + 1}, ${request.kind}`);
    assert.equal(requests.length, expected.length);
  });
}

test('web search changes nothing in a request but the tool itself', async t => {
  const off = await record(t, {}), on = await record(t, { web_search: true });
  const without = ({ kind, url, raw }) => { const { tools, ...body } = JSON.parse(named(raw)); return { kind, url, body: JSON.stringify(body) }; };
  assert.deepEqual(on.map(without), off.map(without));
  assert.equal(off.some(request => request.body.tools), false);
  assert.deepEqual([...new Set(on.filter(request => request.body.tools).map(request => request.kind))].sort(), ['proactive', 'reply']);
});

test('without neglect only the analysis of a window is asked differently, by one sentence at the end', async t => {
  const on = await record(t, { neglect: true }), off = await record(t, {}), sentence = readFileSync(new URL('../src/prompts/emotion-batch-no-neglect.md', import.meta.url), 'utf8').trim();
  const all = requests => requests.map(({ kind, url, raw }) => ({ kind, url, raw: named(raw) }));
  assert.ok(on.some(request => request.kind === 'emotion'));
  assert.deepEqual(all(off).map(request => ({ ...request, raw: request.kind === 'emotion' ? request.raw.replace(`\\n${sentence}`, '') : request.raw })), all(on));
  assert.deepEqual([...new Set(off.filter(request => request.raw.includes(sentence)).map(request => request.kind))], ['emotion']);
});
