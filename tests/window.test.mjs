// The stretch of chat the model sees: it only grows at its end, until a new window opens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationOf, customConfig, fakeModel, startApp } from './support/fixture.mjs';

const generation = app => JSON.parse(app.all('SELECT state_json FROM context_window')[0].state_json).generation;
const LONG = '今天路上又堵车，我听完了一整张专辑，回家还做了饭。'.repeat(8);

test('every request begins with the one before it, and days are marked', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, at: '2026-03-02T23:20:00+09:00' });
  for (let i = 0; i < 6; i++) { await app.say(`第${i}句`); app.pass(20); }
  const requests = model.of('reply').map(conversationOf);
  for (let i = 1; i < requests.length; i++) {
    assert.equal(requests[i].system, requests[i - 1].system);
    const before = requests[i - 1].messages.map(message => message.content), after = requests[i].messages.map(message => message.content);
    // The last text of a request is the new message with notes for this one reply.
    assert.deepEqual(after.slice(0, before.length - 1), before.slice(0, -1), `request ${i}`);
  }
  const text = requests.at(-1).messages.map(message => message.content).join('\n');
  assert.deepEqual(text.match(/—— 2026-\S+ ——/g), ['—— 2026-03-02 ——', '—— 2026-03-03 ——']);
  assert.match(text, /\[23:20\] 第0句/);
  assert.match(text, /\[00:00\] 第2句/);
});

test('a window that is nearly full is analysed and opened anew in the background; the last talk is carried over', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, inference: customConfig(model, 24576) });
  let messages = 0;
  while (generationOrZero(app) < 2 && messages < 60) { await app.say(`第${messages++}件：${LONG}`); app.pass(3); }
  assert.ok(messages < 60, 'it opened');
  assert.equal(model.of('emotion').length, 1);
  await app.say('接着说');
  const { system, messages: shown } = conversationOf(model.of('reply').at(-1)), text = shown.map(message => message.content).join('\n');
  assert.match(system, /两个人聊得轻松。/, 'the recap');
  assert.ok(text.includes(`第${messages - 1}件`) && !text.includes('第0件'));
  assert.equal((await app.get('/api/state')).json.emotion?.stage ?? 'friend', 'friend');
  assert.equal(app.all('SELECT 1 FROM messages').length, 2 * messages + 2, 'nothing is deleted');
});
const generationOrZero = app => app.all('SELECT 1 FROM context_window').length ? generation(app) : 0;

test('a full window opens without a recap when it cannot be analysed: every message is answered', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, inference: customConfig(model, 24576) }), broken = ['好的，分析如下', '{"mood":', { status: 500 }];
  const rollovers = () => app.all("SELECT detail_json FROM turn_event WHERE code='window_rollover'").map(row => JSON.parse(row.detail_json)).filter(detail => detail.reason === 'token_budget');
  // The analysis fails every time, in the background too, so in the end the window is full when he writes.
  model.push('emotion', ...Array.from({ length: 200 }, (_, index) => broken[index % 3]));
  let count = 0;
  while (rollovers().length < 2 && count < 80) { assert.ok(await app.say(`第${count++}件：${LONG}`)); app.pass(3); }
  assert.equal(rollovers().length, 2, 'it was full twice');
  assert.ok(rollovers().every(detail => detail.analysis_failed === true && detail.removed > 0));
  assert.equal(app.all("SELECT 1 FROM messages WHERE role='assistant'").length, count);
  assert.equal(app.all("SELECT 1 FROM turn WHERE status='failed' AND error_code='CTX_REPLY_FAILED'").length, 0);
  const last = conversationOf(model.of('reply').at(-1));
  assert.equal(last.system.includes('上一段对话的回顾（'), false, 'no recap, and none made up');
  assert.ok(last.messages.at(-1).content.includes(`第${count - 1}件`));

  // The service recovers: the next window is analysed again and has its recap.
  model.clear('emotion');
  const before = generation(app);
  while (generation(app) === before && count < 160) { await app.say(`第${count++}件：${LONG}`); app.pass(3); }
  await app.say('接着说');
  assert.match(conversationOf(model.of('reply').at(-1)).system, /上一段对话的回顾（[^\n]*两个人聊得轻松。/);
});

test('once a day her mood is analysed; when that fails the chat goes on', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('第一天');
  app.pass(24 * 60);
  model.push('emotion', { status: 500 });
  await app.say('第二天');
  assert.equal(model.of('emotion').length, 1);
  app.pass(24 * 60);
  model.push('emotion', JSON.stringify({ ...model.FEELING, mood: { ...model.FEELING.mood, joy: .9 }, snapshot: '他今天很高兴。' }));
  assert.ok(await app.say('第三天'));
  assert.equal(model.of('emotion').length, 2);
  await app.say('还是第三天');
  assert.equal(model.of('emotion').length, 2, 'once is enough');
  assert.equal(generation(app), 1);
  assert.match(JSON.stringify(app.all('SELECT * FROM emotional_state')), /0\.9/);
});

test('opening a window by hand', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('你好');
  assert.equal((await app.post('/api/context/rollover', {})).status, 200);
  await app.idle();
  assert.equal(generation(app), 2);
  model.push('emotion', { status: 500 });
  assert.notEqual((await app.post('/api/context/rollover', {})).status, 200, 'the analysis failed');
  await app.idle();
  assert.equal(generation(app), 2);
  assert.ok(await app.say('还在吗'));
});
