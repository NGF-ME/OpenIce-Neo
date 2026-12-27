// How long a message that could not be answered waits for the next try.
import test from 'node:test';
import assert from 'node:assert/strict';
import { afterwards, fakeModel, quietLogger, startApp, tempDir } from './support/fixture.mjs';
import { openDatabase } from '../src/database.mjs';
import { createMessageQueue } from '../src/message-queue.mjs';

const SECOND = 1000, MINUTE = 60 * SECOND, settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

// The queue alone, with a clock that the test moves. works() decides whether a try succeeds.
function setUp(t, works = () => false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = { t: 0, iso() { return new Date(this.t).toISOString(); } }, logger = quietLogger(), db = openDatabase(tempDir(t), { version: 'test', now: () => clock.iso(), logger });
  const tries = [];
  const queue = createMessageQueue({ db, attachments: { reserve() {} }, runTurn: action => Promise.resolve().then(action), life: { stopping: false }, clock, logger, retryMs: 30 * SECOND, maxBytes: 1e6,
    async answer(batch) {
      tries.push({ at: clock.t, texts: batch.map(message => message.content) });
      if (!works()) throw new Error('unreachable');
      for (const message of batch) queue.complete(message.request_id);
    } });
  let count = 0;
  afterwards(t, () => { queue.stop(); db.close(); });
  return { queue, tries, clock,
    async send(text) { queue.receive(`request-${++count}`, text, [], { direct: false }); queue.drain(); await settle(); },
    async pass(ms) { for (const end = clock.t + ms; clock.t < end;) { clock.t += SECOND; t.mock.timers.tick(SECOND); await settle(); } },
    // The pauses between the tries since the last call.
    pauses() { const at = tries.splice(0, tries.length - 1).concat(tries).map(item => item.at / SECOND); return at.slice(1).map((time, index) => time - at[index]); } };
}

test('30 seconds at first, then twice as long every time, 15 minutes at most', async t => {
  const { send, pass, pauses, queue, tries } = setUp(t);
  await send('在吗');
  await pass(62 * MINUTE);
  assert.deepEqual(pauses(), [30, 60, 120, 240, 480, 900, 900, 900]);
  assert.ok(tries.every(item => item.texts.join() === '在吗'));
  assert.equal(queue.pending().length, 1, 'it is still there');
});

test('a new message is tried at once, with the older ones before it, and the pauses start over', async t => {
  const { send, pass, pauses, tries } = setUp(t);
  await send('第一句');
  await pass(8 * MINUTE);
  assert.deepEqual(pauses(), [30, 60, 120, 240]);
  await send('第二句');
  assert.deepEqual([tries.length, tries.at(-1).at, tries.at(-1).texts], [2, 8 * MINUTE, ['第一句', '第二句']]);
  await pass(4 * MINUTE);
  assert.deepEqual(pauses().slice(1), [30, 60, 120]);
});

test('after a success the pauses start over, and nothing is lost or answered twice', async t => {
  let works = false;
  const { send, pass, pauses, queue, tries } = setUp(t, () => works);
  await send('第一句');
  await pass(3 * MINUTE);
  works = true;
  await pass(3 * MINUTE);
  assert.deepEqual(pauses(), [30, 60, 120]);
  assert.equal(queue.waiting(), false);
  await pass(60 * MINUTE);
  assert.equal(tries.length, 1, 'nothing more to do');
  works = false;
  await send('第二句');
  await pass(2 * MINUTE);
  assert.deepEqual(tries.slice(1).map(item => [item.texts.join(), item.at - tries[1].at]), [['第二句', 0], ['第二句', 30 * SECOND], ['第二句', 90 * SECOND]]);
});

test('in the app: several failures, then every message is answered, in order', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, timers: { batchRetryMs: 5 } });
  model.push('reply', ...Array(5).fill({ status: 400 }), '都看到啦。');
  const first = app.chat('第一句');
  await first;
  await app.chat('第二句');
  await app.idle();
  assert.deepEqual(app.all("SELECT content FROM messages WHERE role='user' ORDER BY id").map(row => row.content), ['第一句', '第二句']);
  assert.equal(app.all("SELECT 1 FROM web_message_queue WHERE status<>'completed'").length, 0);
});
