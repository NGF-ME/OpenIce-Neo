// Whether his silence may hurt her: chosen at the setup, kept in the database for good.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBackup } from '../scripts/backup.mjs';
import { restoreBackup } from '../scripts/restore.mjs';
import { DATABASE_FILE, openDatabase, readLockedChoices } from '../src/database.mjs';
import { advanceProactive, initialProactiveState, recordInitiative } from '../src/proactive.mjs';
import { clockContext } from '../src/short-memory.mjs';
import { fakeModel, quietLogger, startApp, tempDir } from './support/fixture.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, NOON = Date.parse('2026-03-02T12:00:00+09:00');
const FIXED = '冷落机制在设置完成后不能更改';
const hurt = { bond: { affinity: .5, trust: .4, closeness: .4, hurt: .5 }, relation: { stage: 'friend' }, lastInteraction: NOON - 5 * DAY };
const look = (state, { now = NOON, neglect, chance = 0, emotion = hurt }) => advanceProactive(state, { now, clock: clockContext(new Date(now).toISOString(), null, 'Asia/Tokyo'),
  emotion, lastUserAt: new Date(NOON - 5 * DAY).toISOString(), lastUserText: '今天好累', neglect }, () => chance);
// She wrote twice, days ago, and he never answered.
function ignored(change = {}) {
  let state = initialProactiveState(NOON - 5 * DAY, clockContext(new Date(NOON).toISOString(), null, 'Asia/Tokyo'), () => .5);
  for (const [id, days] of [[1, 3], [2, 2]]) state = recordInitiative(state, { id, at: NOON - days * DAY, segment: '下午' });
  return { ...state, nextAt: NOON, quietUntil: NOON, ...change };
}

test('with neglect: two unanswered messages count, and she writes a little less', () => {
  const { state, neglected } = look(ignored(), { neglect: true });
  assert.deepEqual([neglected, state.coldActive, state.complaintPending, state.lastPenaltyAt], [true, true, true, NOON]);
  assert.equal(look(state, { neglect: true, now: NOON + HOUR }).neglected, false, 'once a day');
});

test('without: nothing is noticed, and marks from before do not matter', () => {
  const { state, neglected, send } = look(ignored(), { neglect: false });
  assert.deepEqual([neglected, send, state.coldActive, state.complaintPending, state.lastPenaltyAt], [false, true, false, false, 0]);
  // The chance at which she still writes.
  const limit = options => { let low = 0, high = 1; for (let i = 0; i < 40; i++) { const chance = (low + high) / 2; if (look(ignored(options.marks), { ...options, chance }).send) low = chance; else high = chance; } return low; };
  const marks = { coldActive: true, complaintPending: true, lastPenaltyAt: NOON - HOUR };
  assert.equal(limit({ neglect: false, marks }), limit({ neglect: false }));
  assert.ok(Math.abs(limit({ neglect: true, marks }) / limit({ neglect: false, marks }) - .9) < 1e-6);
  // After a long time she is still drawn to write a little more.
  assert.ok(limit({ neglect: false }) > limit({ neglect: false, emotion: { ...hurt, lastInteraction: NOON } }));
});

test('without: still no more than two unanswered ones a day, three hours apart', () => {
  const recent = hours => hours.reduce((state, ago, id) => recordInitiative(state, { id, at: NOON - ago * HOUR, segment: '上午' }), ignored({ initiatives: [] }));
  for (const [hours, send] of [[[10, 5], false], [[2], false], [[5], true]]) assert.equal(look(recent(hours), { neglect: false }).send, send, String(hours));
});

test('the marks and the entry in the log, through the whole program', async t => {
  for (const neglect of [true, false]) {
    const model = await fakeModel(t), timers = {}, app = await startApp(t, { model, timers, settings: { neglect }, chance: () => .99 });
    await app.say('中午好');
    app.pass(3 * 24 * 60);
    const state = JSON.parse(app.all('SELECT state_json FROM proactive_state')[0].state_json), { id } = app.all('SELECT max(id) AS id FROM messages')[0];
    state.initiatives = [3, 2].map(days => ({ id, at: app.clock.t - days * DAY + HOUR, segment: '下午', repliedAt: null, dismissedAt: null }));
    app.db().prepare('UPDATE proactive_state SET state_json=?').run(JSON.stringify(state));
    const before = app.all('SELECT state_json FROM proactive_state')[0].state_json;
    timers.proactiveTickMs = 15;
    await app.restart();
    await app.passUntil(() => app.all('SELECT state_json FROM proactive_state')[0].state_json !== before && app.all("SELECT 1 FROM turn WHERE channel='proactive'").length, { hours: 8 });
    const after = JSON.parse(app.all('SELECT state_json FROM proactive_state')[0].state_json);
    assert.deepEqual([after.complaintPending, after.coldActive, after.lastPenaltyAt > 0, app.all("SELECT outcome FROM turn WHERE channel='proactive'").length], neglect ? [true, true, true, 1] : [false, false, false, 0]);
  }
});

test('the analysis of a window is told that silence is not coldness', async t => {
  const sentence = '没有回复主动发给他的消息，都不算冷淡';
  for (const [settings, told] of [[{}, true], [{ neglect: false }, true], [{ neglect: true }, false]]) {
    const model = await fakeModel(t), app = await startApp(t, { model, settings });
    await app.say('中午好');
    await app.newWindow();
    assert.ok(model.of('emotion').length);
    for (const request of model.requests) assert.equal(request.raw.includes(sentence), told && request.kind === 'emotion', request.kind);
  }
});

test('the choice of the first start stays: settings, a new start, a backup', async t => {
  for (const first of [true, false]) {
    const model = await fakeModel(t), app = await startApp(t, { model, settings: { neglect: first } }), out = tempDir(t), word = first ? '开' : '关';
    const said = () => app.logger.lines.filter(line => line.includes(FIXED));
    assert.deepEqual(readLockedChoices(app.dir), { neglect: first });
    assert.deepEqual(said(), []);
    await app.restart({ settings: { neglect: !first } });
    assert.deepEqual(said(), [`${FIXED}，仍按原来的“${word}”运行`]);
    const applies = async (one = app) => {
      await one.say('在吗');
      const from = model.of('emotion').length;
      await one.post('/api/context/rollover', {});
      await one.idle();
      const requests = model.of('emotion').slice(from);
      assert.ok(requests.length);
      for (const { raw } of requests) assert.equal(raw.includes('都不算冷淡'), !first);
      assert.deepEqual(readLockedChoices(one.dir), { neglect: first });
    };
    await applies();

    model.push('emotion', JSON.stringify({ ...model.FEELING, stage: 'closed' }));
    await applies();
    assert.equal((await app.post('/api/relationship/restart', { confirm: 'delete-memories' })).status, 200);
    await applies();

    await createBackup({ dataDir: app.dir, target: join(out, 'backup') });
    restoreBackup({ source: join(out, 'backup'), dataDir: join(out, 'data') });
    const restored = await startApp(t, { model, dir: join(out, 'data'), at: new Date(app.clock.t).toISOString(), settings: { neglect: !first } });
    await applies(restored);
    assert.ok(restored.logger.lines.some(line => line.includes(`“${word}”`)));
  }
});

test('reading the choice creates nothing and names a damaged database', t => {
  const dir = tempDir(t);
  assert.equal(readLockedChoices(dir), null);
  assert.equal(readLockedChoices(join(dir, 'missing')), null);
  assert.deepEqual(readdirSync(dir), []);
  openDatabase(dir, { version: '0', now: () => new Date().toISOString(), logger: quietLogger() }).close();
  assert.equal(readLockedChoices(dir), null, 'no start yet');
  writeFileSync(join(dir, DATABASE_FILE), 'not a database at all, but long enough to be read as one'.repeat(20));
  assert.throws(() => readLockedChoices(dir), /读不出来.*从备份恢复/);
});
