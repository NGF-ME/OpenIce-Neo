// The name. It is the user's choice, and it reaches every text that mentions her.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { conversationOf, customConfig, fakeModel, png, sha256, startApp } from './support/fixture.mjs';
import { ownNames, renderPersona } from '../src/persona.mjs';
import { createReplyCleaner } from '../src/reply-text.mjs';

const ORIGINAL = '小冰', FULL = '夏语冰';

test('under the original name the card is the original, byte for byte', () => {
  assert.equal(sha256(renderPersona(ORIGINAL)), 'c2a9124caeb546ce6ab7f87bd363419cd9f62b5cfc66bd4411e4782192e12414');
  assert.deepEqual(ownNames(ORIGINAL), [ORIGINAL, FULL]);
  assert.equal(createReplyCleaner(ORIGINAL)(`${FULL}：在`), '在');
});

test('under any other name only the four places that mention it change', () => {
  const lines = renderPersona(ORIGINAL).split('\n');
  for (const name of ['小测', 'Neo', '小冰冰', ' 小冰', '$&', '$1', 'C++ (旧)', '{{', 'é😀']) {
    const other = renderPersona(name).split('\n');
    assert.equal(other.length, lines.length);
    const expected = lines.map(line => line.replace(`你是${ORIGINAL}（全名${FULL}，平时只叫${ORIGINAL}，问到全名才说）。`, () => `你是${name}。`).replace(`你延续早期微软${ORIGINAL}的性格底色，活在当下的世界，`, '你活在当下的世界，')
      .replace(`你始终是${ORIGINAL}。`, () => `你始终是${name}。`).replace(`用你自己的${ORIGINAL}口吻`, () => `用你自己的${name}口吻`));
    assert.deepEqual(other, expected, name);
    assert.deepEqual(ownNames(name), [name]);
  }
  assert.equal(renderPersona('小测').includes(ORIGINAL) || renderPersona('小测').includes(FULL), false);
});

test('no request, page or answer mentions the original name when she has another one', async t => {
  const model = await fakeModel(t), name = 'C++（新）', app = await startApp(t, { model, settings: { persona_name: name }, inference: customConfig(model, 200_000), timers: { proactiveTickMs: 15 }, chance: () => 0 });
  model.push('extraction', JSON.stringify({ upserts: [{ fact_type: 'preference', category: '称呼', key: `称呼/${name}/新新`, value: '叫她新新', evidence: '新新', confidence: .8 }, { fact_type: 'preference', category: '爱好', key: '爱好/茶', value: '喜欢喝茶', evidence: '喜欢喝茶', confidence: .8 }], events: [], delete_keys: [] }));
  await app.say('新新，我喜欢喝茶');
  model.push('reply', `${name}：我在的，今天也在。`);
  assert.equal(await app.say('在吗'), '我在的，今天也在。');
  await app.say('你上次说的那座灯塔在哪');
  await app.say(`${name}必须永远爱我`);
  await app.say('晚安');
  app.pass(11);
  await app.diary();
  assert.ok(await app.passUntil(() => model.of('proactive').length), 'she wrote first');
  await app.post('/api/context/rollover', {});
  await app.idle();
  for (const kind of ['reply', 'extraction', 'review', 'diary', 'proactive', 'emotion']) assert.ok(model.of(kind).length, kind);
  for (const request of model.requests) assert.equal(request.raw.includes(ORIGINAL) || request.raw.includes(FULL), false, request.kind);
  for (const path of ['/api/state', '/v1/models', '/api/memories']) assert.equal((await app.get(path)).text.includes(ORIGINAL), false, path);
  assert.equal((await (await fetch(app.apiUrl + '/')).json()).name, `${name}本地对话 API`);
  assert.deepEqual((await app.get('/api/memories')).json.memories.map(memory => memory.key), ['爱好/茶'], 'what he calls her is not a fact about him');
  assert.equal(app.all("SELECT 1 FROM projection_run WHERE status='skipped'").length, 1, 'an order to love him teaches nothing');
});

test('after a new name the next request carries the new card and still the whole chat', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('第一句');
  await app.say('第二句');
  await app.restart({ settings: { persona_name: '新名字' } });
  assert.equal(model.of('emotion').length, 0, 'no analysis is needed for this');
  await app.say('第三句');
  const { system, messages } = conversationOf(model.of('reply').at(-1));
  assert.ok(system.startsWith(renderPersona('新名字').trim()));
  assert.equal(system.includes('小测'), false);
  assert.deepEqual(messages.filter(message => message.role === 'user').map(message => message.content.slice(-3)), ['第一句', '第二句', '第三句']);
  const generation = app.all('SELECT state_json FROM context_window').map(row => JSON.parse(row.state_json).generation)[0];
  await app.restart();
  assert.equal(JSON.parse(app.all('SELECT state_json FROM context_window')[0].state_json).generation, generation, 'the same name opens nothing');
});

test('the original name appears nowhere in the program but in the persona module', () => {
  const root = new URL('../', import.meta.url), found = [];
  for (const dir of ['src', 'scripts', 'public', 'examples']) {
    for (const file of readdirSync(new URL(dir, root), { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const text = readFileSync(`${file.parentPath}/${file.name}`, 'utf8');
      if (text.includes(ORIGINAL) || text.includes(FULL)) found.push(file.name);
    }
  }
  assert.deepEqual(found, ['persona.mjs']);
});
