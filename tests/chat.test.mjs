// One message in, one reply out, everything stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationOf, fakeModel, startApp } from './support/fixture.mjs';

const ID = { request_id: 'test-the-same-0001' };

test('a reply is sent, stored, and part of the next request', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('reply', '嗯？你先说。');
  const { status, events } = await app.chat('在吗');
  assert.equal(status, 200);
  assert.deepEqual(events().map(event => event.type), ['heartbeat', 'ack', 'token', 'done']);
  await app.idle();
  app.pass(3);
  await app.say('我今天做了咖喱');
  const { messages } = conversationOf(model.of('reply')[1]);
  assert.deepEqual(messages.map(message => message.role), ['user', 'assistant', 'user']);
  assert.match(messages[0].content, /—— 2026-03-02 ——.*\[12:00\] 在吗$/s);
  assert.equal(messages[1].content, '你先说。', 'a leading interjection of hers is not shown to her again');
  assert.match(messages[2].content, /^\[12:03\] 我今天做了咖喱$/);
  assert.equal(app.all('SELECT content FROM messages WHERE id=2')[0].content, '嗯？你先说。', 'the stored text is the original');
});

test('the same request is never answered twice', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  const release = model.hold(), first = app.chat('说来话长', ID);
  while (!model.of('reply').length) await new Promise(resolve => setTimeout(resolve, 5));
  const again = app.chat('说来话长', ID);
  assert.equal((await app.chat('另一句话', ID)).status, 409);
  release();
  const answers = [await first, await again].map(({ events }) => events().at(-1).content);
  await app.idle();
  answers.push((await app.chat('说来话长', ID)).events().at(-1).content);
  assert.equal(new Set(answers).size, 1);
  assert.equal(model.of('reply').length, 1);
  assert.equal(app.all('SELECT 1 FROM messages').length, 2);
});

test('messages sent while she is writing are answered together, in up to three bubbles', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  const release = model.hold(), first = app.chat('第一件事');
  while (!model.of('reply').length) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await app.chat('第二件事')).status, 202);
  assert.equal((await app.chat('第三件事')).status, 202);
  assert.equal((await app.get('/api/state')).json.pendingMessages.length, 3);
  model.push('reply', {}, '第二件听到啦⟦小测分条⟧第三件慢慢讲⟦小测分条⟧我在听呢⟦小测分条⟧多出来的一条');
  release();
  await first;
  await app.idle();
  assert.equal(model.of('reply').length, 2);
  assert.deepEqual(app.all('SELECT role, content FROM messages ORDER BY id').slice(2).map(row => row.content), ['第二件事', '第三件事', '第二件听到啦', '第三件慢慢讲', '我在听呢']);
});

test('when the model cannot be reached the message is kept and answered later', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('reply', { status: 503 }, { status: 503 });
  const { events } = await app.chat('你在吗');
  const { type, error } = events().at(-1);
  assert.equal(type, 'error');
  assert.match(error, /^小测暂时没连上模型/);
  await app.idle();
  assert.deepEqual(app.all('SELECT role FROM messages').map(row => row.role), ['user', 'assistant']);
  assert.deepEqual(app.all('SELECT status FROM web_message_queue').map(row => row.status), ['completed']);
});

test('the second service takes over when the first is overloaded, but not when it refuses the request', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('reply', { status: 503 });
  await app.say('换一个试试');
  assert.deepEqual(model.of('reply').map(request => request.native), [true, false]);
  model.push('reply', { status: 400 });
  await app.chat('不合规的请求');
  await app.idle();
  assert.deepEqual(model.of('reply').map(request => request.native), [true, false, true, true]);
});

test('what cannot be sent: empty, too long, a bad id', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  assert.equal((await app.chat('  ')).status, 400);
  assert.equal((await app.chat('长'.repeat(8001))).status, 400);
  assert.equal((await app.chat('你好', { request_id: 'x' })).status, 400);
  assert.equal((await app.chat('你好', { attachments: 'x' })).status, 400);
  assert.equal(model.requests.length, 0);
});

test('OpenAI clients: only the last user message counts, streamed or not', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  model.push('reply', '从接口也能聊。', '一段一段来。');
  const whole = await app.post('/v1/chat/completions', { messages: [{ role: 'system', content: '你是别人' }, { role: 'user', content: '旧的' }, { role: 'user', content: '新的' }] });
  assert.equal(whole.json.choices[0].message.content, '从接口也能聊。');
  assert.equal(model.of('reply')[0].raw.includes('你是别人') || model.of('reply')[0].raw.includes('旧的'), false);
  await app.idle();
  const stream = await app.post('/v1/chat/completions', { stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: '流式' }] }] });
  const chunks = stream.text.split('\n\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6));
  assert.equal(chunks.at(-1), '[DONE]');
  assert.equal(JSON.parse(chunks[0]).choices[0].delta.content, '一段一段来。');
  assert.equal((await app.post('/v1/chat/completions', { messages: [] })).status, 400);
  model.push('reply', { status: 400 });
  assert.equal((await app.post('/v1/chat/completions', { messages: [{ role: 'user', content: '坏了' }] })).status, 502);
});

test('a relationship that has ended stays ended', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('我们谈谈');
  model.push('emotion', JSON.stringify({ ...model.FEELING, stage: 'closed' }));
  await app.post('/api/context/rollover', {});
  await app.idle();
  const calls = model.of('reply').length;
  const { events } = await app.chat('还在吗');
  assert.deepEqual([events().at(-1).content, events().at(-1).closed], ['关系已结束', true]);
  await app.restart();
  assert.equal((await app.get('/api/state')).json.closed, true);
  assert.equal(model.of('reply').length, calls, 'the model is not asked any more');
});
