// A service with a short context. What she remembers shrinks with it; the persona card never does, and she
// always answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAME, conversationOf, customConfig, fakeModel, geminiConfig, startApp } from './support/fixture.mjs';
import { renderPersona } from '../src/persona.mjs';

const REPLY_ROOM = 2048;

// Years of diary, memories and facts about herself: far more than fits.
function fill(app) {
  const db = app.db(), at = '2026-01-01T00:00:00.000Z';
  const diary = db.prepare('INSERT INTO diary(day,kind,source_first_id,source_last_id,text,model,written_at) VALUES(?,?,?,?,?,?,?)');
  for (let i = 0; i < 60; i++) diary.run(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), 'night', 0, 0, `第${i}篇日记。${'今天聊了很多，心里暖暖的。'.repeat(25)}`, 'test', at);
  const memory = db.prepare('INSERT INTO memories(category,memory_key,value,confidence,evidence,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
  for (let i = 0; i < 300; i++) memory.run('爱好', `喜欢/${i}`, `喜欢第${i}种东西，${'说来话长'.repeat(12)}`, .3 + i / 1000, '原话', at, at);
  const fact = db.prepare('INSERT INTO self_facts(category,fact_key,value,confidence,evidence,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
  for (let i = 0; i < 200; i++) fact.run('possession', `possession:${i}`, `我养了第${i}盆花，${'开得很好'.repeat(8)}`, .8, '原话', at, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString());
}
const LINE = i => `第${i}件事，${'今天路上又堵车，我听完了一整张专辑，回家还做了饭。'.repeat(6)}`;

for (const tokens of [12288, 16384, 32768]) {
  test(`${tokens} tokens: she answers every message although far more is stored than fits`, async t => {
    const model = await fakeModel(t), app = await startApp(t, { model, inference: customConfig(model, tokens) });
    fill(app);
    app.db().exec('DELETE FROM context_window');
    await app.restart();
    for (let i = 0; i < 14; i++) { assert.ok(await app.say(LINE(i))); app.pass(7); }
    assert.equal(app.all("SELECT 1 FROM messages WHERE role='user'").length, 14);
    assert.equal(app.all("SELECT 1 FROM messages WHERE role='assistant'").length, 14);
    assert.equal(app.all("SELECT 1 FROM turn WHERE status='failed'").length, 0);

    const requests = model.of('reply');
    for (const request of requests) {
      const { system, messages } = conversationOf(request);
      assert.ok(system.startsWith(renderPersona(NAME).trim()), 'the whole persona card');
      assert.ok(messages.at(-1).content.includes('第'), 'his message is there');
      const bytes = Buffer.byteLength(system, 'utf8') + messages.reduce((sum, message) => sum + Buffer.byteLength(message.content, 'utf8'), 0);
      assert.ok(bytes / 2 + request.body.max_tokens <= tokens, `${bytes} bytes`);
    }
    const { system } = conversationOf(requests[0]), numbers = (text, pattern) => [...text.matchAll(pattern)].map(match => Number(match[1]));
    const diary = numbers(system, /】第(\d+)篇日记/g), memories = numbers(system, /喜欢第(\d+)种/g), own = numbers(system, /第(\d+)盆花/g);
    assert.equal(diary.at(-1) ?? 59, 59, 'the newest diary entries');
    assert.deepEqual(diary, [...diary].sort((a, b) => a - b));
    assert.ok(memories.length > 0 && memories.length < 80);
    assert.deepEqual(memories, memories.map((_, index) => 299 - index), 'the most certain memories');
    assert.deepEqual(own, own.map((_, index) => 199 - index), 'what she said last');
    if (tokens === 32768) assert.ok(diary.length > 0 && own.length > 0);
  });
}

test('the recommended service has room for all of it', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, inference: geminiConfig(model) });
  fill(app);
  app.db().exec('DELETE FROM context_window');
  await app.restart();
  await app.say('都还记得吗');
  const { system } = conversationOf(model.of('reply')[0]);
  assert.equal(system.match(/喜欢第\d+种/g).length, (await app.get('/api/memories')).json.memories.length);
  assert.equal(system.match(/第\d+盆花/g).length, 200);
  assert.ok(system.match(/第\d+篇日记/g).length > 20);
});

test('one very long message, several long ones waiting together, and a full window', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, inference: customConfig(model, 16384) });
  const { status, json } = await app.chat('长'.repeat(7900));
  if (status === 400) assert.equal(json.error, '这条消息太长了，分几次说吧');
  await app.idle();
  const release = model.hold(), first = app.chat('先说一件');
  while (!model.of('reply').length) await new Promise(resolve => setTimeout(resolve, 5));
  for (let i = 0; i < 5; i++) assert.equal((await app.chat(LINE(i) + LINE(i) + LINE(i))).status, 202);
  release();
  await first;
  await app.idle();
  assert.equal(app.all("SELECT 1 FROM web_message_queue WHERE status<>'completed'").length, 0);
  assert.equal(app.all("SELECT 1 FROM turn WHERE status='failed'").length, 0);
  for (const request of model.of('reply')) {
    const { system, messages } = conversationOf(request);
    assert.ok(Buffer.byteLength(system + messages.map(message => message.content).join(''), 'utf8') / 2 <= 16384 - REPLY_ROOM);
  }
});
