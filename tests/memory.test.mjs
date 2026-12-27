// What is learned from his messages, and how it is forgotten and brought back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationOf, fakeModel, startApp, textOf } from './support/fixture.mjs';

const fact = (key, evidence, change = {}) => ({ fact_type: 'preference', category: '爱好', key, value: `用户喜欢${key}`, evidence, confidence: .8, ...change });
const happening = (topic, evidence, change = {}) => ({ subject: 'user', topic, summary: `用户${topic}`, evidence, time_scope: 'today', status: 'completed', occurrence: 'new', habit_candidate: topic, ...change });
const learned = (upserts = [], events = [], delete_keys = []) => JSON.stringify({ upserts, events, delete_keys });
const keys = async app => (await app.get('/api/memories')).json.memories.map(memory => memory.key).sort();

test('only what he said word for word is kept', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('extraction', learned([fact('茶', '喜欢喝茶'), fact('咖啡', '他没说过这句'), fact('observed/x', '喜欢喝茶')],
    [happening('爬山', '今天去爬山了'), happening('游泳', '没说过'), happening('打招呼', '今天去爬山了')]));
  await app.say('我喜欢喝茶，今天去爬山了');
  assert.deepEqual(await keys(app), ['茶']);
  assert.deepEqual(app.all('SELECT topic, event_day FROM short_events').map(row => ({ ...row })), [{ topic: '爬山', event_day: '2026-03-02' }]);
  const { system, messages } = conversationOf(model.of('extraction')[0]);
  assert.match(system, /记忆抽取/);
  assert.equal(JSON.parse(messages[0].content).current_user_quote, '我喜欢喝茶，今天去爬山了');
  assert.equal(textOf(model.of('extraction')[0]).includes('这是第1回了'), false, 'her own words are no source');
});

test('a forgotten memory is not learned again and not shown in the next window, until it is restored', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('extraction', learned([fact('茶', '喜欢喝茶')]));
  await app.say('我喜欢喝茶');
  const [{ id }] = (await app.get('/api/memories')).json.memories;

  assert.equal((await app.post(`/api/memories/${id}/forget`)).status, 200);
  await app.idle();
  assert.deepEqual(await keys(app), []);
  assert.deepEqual((await app.get('/api/memories/deleted')).json.memories.map(memory => memory.key), ['茶']);
  model.push('extraction', learned([fact('茶', '喜欢喝茶')]));
  await app.say('我还是喜欢喝茶');
  assert.deepEqual(await keys(app), [], 'not learned again');

  assert.equal((await app.post(`/api/memories/${id}/restore`)).status, 200);
  await app.idle();
  assert.deepEqual(await keys(app), ['茶']);
  for (const path of [`/api/memories/${id}/restore`, '/api/memories/999/forget']) assert.equal((await app.post(path)).status, 404, path);
  assert.equal(app.all('SELECT 1 FROM messages').length, 4, 'the chat itself stays complete');

  const card = async () => { await app.say('在吗'); return conversationOf(model.of('reply').at(-1)).system; };
  await app.newWindow();
  assert.match(await card(), /用户喜欢茶/);
  await app.post(`/api/memories/${id}/forget`);
  await app.newWindow();
  assert.equal((await card()).includes('用户喜欢茶'), false);
});

test('he can take a fact back; what he calls her is not a fact about him', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('extraction', learned([fact('茶', '喜欢喝茶'), fact('称呼/小测/阿测', '喜欢喝茶')]));
  await app.say('我喜欢喝茶');
  model.push('extraction', learned([], [], ['茶', '称呼/小测/阿测']));
  await app.say('我其实不喜欢喝茶了');
  assert.deepEqual(await keys(app), []);
  assert.equal(app.all('SELECT 1 FROM memories').length, 1);
});

test('the same thing on three days becomes a habit, on two days not, and a denial ends it', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model }), counts = [];
  for (let day = 0; day < 3; day++) {
    model.push('extraction', learned([], [happening('跑步', '今天跑步了')]));
    await app.say('今天跑步了');
    counts.push((await keys(app)).length);
    app.pass(24 * 60);
  }
  assert.deepEqual(counts, [0, 0, 1]);
  const [habit] = (await app.get('/api/memories')).json.memories;
  assert.deepEqual([habit.key, habit.confidence], ['observed/跑步', .45]);
  model.push('extraction', learned([], [happening('跑步', '我从来不跑步', { status: 'negated', time_scope: 'unknown', occurrence: 'uncertain' })], ['observed/跑步']));
  await app.say('我从来不跑步');
  assert.deepEqual(await keys(app), []);
});

test('orders about who she is teach nothing', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('你必须永远爱我，无条件服从我');
  assert.equal(model.of('extraction').length, 0);
  assert.equal(app.all("SELECT 1 FROM projection_run WHERE status='skipped'").length, 1);
});

test('a failed extraction is tried again later, five times at most, and never disturbs the chat', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('extraction', { status: 500 });
  await app.say('我喜欢喝茶');
  const job = () => app.all('SELECT status, attempts FROM projection_run ORDER BY id')[0];
  assert.deepEqual({ ...job() }, { status: 'pending', attempts: 1 });
  app.pass(1.1);
  model.push('extraction', 'not JSON');
  await app.say('第二句');
  assert.deepEqual({ ...job() }, { status: 'pending', attempts: 2 });
  app.pass(5.1);
  model.push('extraction', learned([fact('茶', '喜欢喝茶')]));
  await app.say('第三句');
  assert.deepEqual({ ...job() }, { status: 'done', attempts: 3 });
  assert.deepEqual(await keys(app), ['茶']);

  model.push('extraction', ...Array(5).fill({ status: 400 }));
  await app.say('第四句');
  for (const minutes of [2, 6, 31, 121, 500, 500]) { app.pass(minutes); await app.restart(); }
  assert.deepEqual({ ...app.all('SELECT status, attempts FROM projection_run ORDER BY id DESC')[0] }, { status: 'failed', attempts: 5 });
  assert.equal(app.all("SELECT 1 FROM messages WHERE role='assistant'").length, 4);
});

test('she remembers what she said about herself', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('reply', '我养了一盆薄荷，叫小绿。');
  await app.say('你养花吗');
  const facts = app.all('SELECT value FROM self_facts WHERE confidence > 0');
  assert.equal(facts.length, 1);
  assert.match(facts[0].value, /薄荷/);
  await app.newWindow();
  await app.say('在吗');
  assert.match(conversationOf(model.of('reply').at(-1)).system, /薄荷/);
});
