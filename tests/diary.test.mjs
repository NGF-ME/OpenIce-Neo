// Her diary: when it is written, what it sees, and that the switch really turns it off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { conversationOf, fakeModel, png, startApp } from './support/fixture.mjs';

const entries = app => app.all('SELECT day, kind, source_first_id AS first, source_last_id AS last FROM diary ORDER BY id').map(row => ({ ...row }));
const chat = async (app, count, text = '随便聊聊') => { for (let i = 0; i < count; i++) { await app.say(`${text}${i}`); app.pass(5); } };

test('ten minutes after good night, unless he goes on talking', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, at: '2026-03-02T22:00:00+09:00' });
  await app.diary();   // the look for the day before has been done
  await app.say('晚安，我先睡了');
  app.pass(9);
  await app.diary();
  assert.deepEqual(entries(app), []);
  await app.say('等等，还有一件事');
  app.pass(11);
  await app.diary();
  assert.deepEqual(entries(app), [], 'he went on');
  await app.say('这次真的晚安');
  app.pass(11);
  model.push('diary', '今天他说了两次晚安。');
  await app.diary();
  assert.deepEqual(entries(app), [{ day: '2026-03-02', kind: 'night', first: 1, last: 6 }]);
  assert.match(readFileSync(join(app.dir, 'diary', '2026-03-02.md'), 'utf8'), /# 2026-03-02 周一\n[^]*今天他说了两次晚安。/);

  await app.newWindow();
  await app.say('早');
  assert.match(conversationOf(model.of('reply').at(-1)).system, /【2026-03-02 周一】今天他说了两次晚安。/);
  assert.equal((await app.get('/api/history?date=2026-03-02')).text.includes('说了两次晚安'), false, 'he is not shown it');
});

test('in the morning for the day before, from six messages on; a night after midnight belongs to it', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, at: '2026-03-02T23:50:00+09:00' });
  await chat(app, 2);
  app.pass(8 * 60);
  await app.diary();
  assert.deepEqual(entries(app), [], 'four messages are too few');
  app.pass(16 * 60);
  await chat(app, 5);          // 23:50 … 00:10
  app.pass(9 * 60);
  await app.diary();
  await app.diary();
  assert.deepEqual(entries(app), [{ day: '2026-03-03', kind: 'daybreak', first: 5, last: 14 }]);
  assert.equal(model.of('diary').length, 1);
});

test('filling in earlier days: a list first, then one day at a time', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await chat(app, 1);
  app.pass(24 * 60);
  await chat(app, 1);
  app.pass(24 * 60);
  await chat(app, 1);
  assert.equal(model.of('diary').length, 0);
  const plan = await app.post('/api/diary/backfill', { dry_run: true });
  assert.equal(plan.status, 200);
  assert.match(plan.text, /2026-03-02/);
  assert.match(plan.text, /2026-03-03/);
  assert.equal(plan.text.includes('2026-03-04'), false, 'today is not over');
  assert.equal(model.of('diary').length, 0);
  model.push('diary', { status: 400 });
  assert.deepEqual((await app.post('/api/diary/backfill', {})).json, { written: [], failed: { day: '2026-03-02', reason: 'model_failed' } }, 'it stops at the first failure');
  assert.deepEqual((await app.post('/api/diary/backfill', { from: '2026-03-03' })).json.written, ['2026-03-03']);
  assert.deepEqual((await app.post('/api/diary/backfill', {})).json.written, ['2026-03-02'], 'only what is missing');
  assert.deepEqual(entries(app).map(entry => entry.day).sort(), ['2026-03-02', '2026-03-03']);
  assert.equal((await app.post('/api/diary/backfill', { from: 'yesterday' })).status, 400);
});

test('pictures of the day go along; when that fails, once more without them', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  const { json } = await app.post('/api/attachments', png(), { 'Content-Type': 'image/png' });
  await app.say('看', { attachments: [json.id] });
  app.pass(24 * 60);
  model.push('diary', { status: 400 });
  await app.post('/api/diary/backfill', {});
  await app.idle();
  assert.deepEqual(model.of('diary').map(request => request.raw.includes('inlineData')), [true, false]);
  assert.equal(entries(app).length, 1);
});

test('switched off: nothing is written or used, and what exists stays', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, at: '2026-03-02T22:00:00+09:00' });
  await app.say('晚安');
  app.pass(11);
  model.push('diary', '旧的一篇日记。');
  await app.diary();
  assert.equal(entries(app).length, 1);

  await app.restart({ settings: { diary: false } });
  await app.newWindow();
  await chat(app, 5);
  await app.say('晚安，睡了');
  app.pass(11);
  await app.diary();
  app.pass(24 * 60);
  await app.diary();
  assert.equal(model.of('diary').length, 1);
  assert.equal((await app.post('/api/diary/backfill', {})).status, 409);
  assert.equal((await app.post('/api/diary/backfill', { dry_run: true })).status, 409);
  assert.equal(model.of('reply').at(-1).raw.includes('旧的一篇日记'), false);
  assert.equal(entries(app).length, 1);
  assert.match(readFileSync(join(app.dir, 'diary', '2026-03-02.md'), 'utf8'), /旧的一篇日记/);

  await app.restart({ settings: { diary: true } });
  await app.newWindow();
  await app.say('早');
  assert.match(model.of('reply').at(-1).raw, /旧的一篇日记/, 'switched on again it is back');
});
