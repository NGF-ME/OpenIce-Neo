// When she writes first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeModel, startApp } from './support/fixture.mjs';
import { clockContext } from '../src/short-memory.mjs';
import { advanceProactive, initialProactiveState, isGoingToSleep, plannedAbsence, recordInitiative, userReturned } from '../src/proactive.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, START = Date.parse('2026-03-02T12:00:00+09:00');
const clockAt = now => clockContext(new Date(now).toISOString(), null, 'Asia/Tokyo');
const emotion = (change = {}) => ({ bond: { affinity: .5, trust: .6, closeness: .4, hurt: 0 }, relation: { stage: change.stage ?? 'friend' }, lastInteraction: START });
// A small generator, so that a run can be repeated.
function numbers(seed) { return () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

function live({ days, text = '今天好累', seed = 7, stage, reply = false }) {
  const random = numbers(seed), sent = [];
  let state = initialProactiveState(START, clockAt(START), random), lastAt = START;
  state = userReturned(state, text, START, random);
  for (let now = START; now < START + days * DAY; now += 7 * 60_000) {
    const result = advanceProactive(state, { now, clock: clockAt(now), emotion: emotion({ stage }), lastUserAt: new Date(lastAt).toISOString(), lastUserText: text }, random);
    state = result.state;
    if (!result.send) continue;
    state = recordInitiative(state, { id: sent.length + 1, at: now, segment: result.segment });
    sent.push({ now, sinceHim: now - lastAt });
    if (reply) { lastAt = now + 600_000; state = userReturned(state, text, lastAt, random); }
  }
  return sent;
}

test('she writes now and then, never soon after him, never twice within three hours', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const sent = live({ days: 14, seed });
    assert.ok(sent.length > 3 && sent.length <= 28, `${sent.length} in two weeks`);
    assert.ok(sent.every(item => item.sinceHim >= 90 * 60_000));
    for (let i = 1; i < sent.length; i++) assert.ok(sent[i].now - sent[i - 1].now >= 3 * HOUR);
    assert.ok(sent.every((item, index) => sent.filter((other, i) => i < index && item.now - other.now < DAY).length < 2), 'two unanswered ones a day at most');
  }
});

test('less when he said that he is away, not at all when it is over between them', () => {
  const total = options => [1, 2, 3, 4, 5, 6].reduce((sum, seed) => sum + live({ days: 7, seed, ...options }).length, 0);
  assert.ok(total({ text: '我明天要出差，这几天不能回你' }) < total({}));
  assert.equal(total({ stage: 'breakup' }), 0);
  assert.equal(total({ stage: 'closed' }), 0);
});

test('what counts as going away, and as going to sleep', () => {
  for (const [text, kind] of [['我明天要出差', 'travel'], ['我先去开会', 'meeting'], ['我发烧了，可能不能回你', 'illness'], ['家里断网，联系不上', 'technical'], ['我去睡觉了', 'sleep']]) assert.equal(plannedAbsence(text, START)?.kind, kind, text);
  for (const text of ['我出差回来了', '假如我明天去出差', '他说他要开会', '今天好累']) assert.equal(plannedAbsence(text, START), null, text);
  assert.equal(plannedAbsence('我要出差三天', START).untilAt, START + 3 * DAY + 6 * HOUR);
  for (const text of ['晚安', '我先睡了', '准备睡觉']) assert.equal(isGoingToSleep(text), true, text);
  assert.equal(isGoingToSleep('你睡得好吗'), false);
});

test('a message of hers is stored, shown, and part of the next request', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, timers: { proactiveTickMs: 15 }, chance: () => 0 });
  await app.say('中午好');
  model.push('proactive', '小测：我刚想到你。');
  assert.ok(await app.passUntil(() => model.of('proactive').length));
  const [first] = app.all("SELECT content FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1");
  assert.equal(first.content, '我刚想到你。');
  assert.match((await app.get('/api/history?date=2026-03-02')).text, /我刚想到你。/);
  await app.say('我也是');
  assert.match(model.of('reply').at(-1).raw, /我刚想到你。/);
  assert.equal(model.of('proactive').some(request => request.raw.includes('"tools"')), false);
});

test('an unusable one is not sent, and the chat goes on', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, timers: { proactiveTickMs: 15 }, chance: () => 0 });
  const reply = await app.say('中午好');
  model.push('proactive', reply, { status: 500 }, '', '第四次总算写好了。');
  assert.ok(await app.passUntil(() => model.of('proactive').length >= 4, { hours: 96 }));
  assert.deepEqual(app.all("SELECT content FROM messages WHERE role='assistant' ORDER BY id").slice(1, 2).map(row => row.content), ['第四次总算写好了。']);
});
