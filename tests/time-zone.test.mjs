// Days belong to the user's time zone, also where a day has 23 or 25 hours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationOf, fakeModel, png, startApp } from './support/fixture.mjs';
import { diaryDay } from '../src/diary.mjs';
import { createLocalTime } from '../src/local-time.mjs';
import { clockContext } from '../src/short-memory.mjs';

const hours = ({ start, end }) => (Date.parse(end) - Date.parse(start)) / 3_600_000;

test('the length of a day', () => {
  const newYork = createLocalTime('America/New_York');
  assert.deepEqual(newYork.dayRange('2026-03-07'), { start: '2026-03-07T05:00:00.000Z', end: '2026-03-08T05:00:00.000Z' });
  assert.deepEqual(newYork.dayRange('2026-03-08'), { start: '2026-03-08T05:00:00.000Z', end: '2026-03-09T04:00:00.000Z' });
  assert.deepEqual(newYork.dayRange('2026-11-01'), { start: '2026-11-01T04:00:00.000Z', end: '2026-11-02T05:00:00.000Z' });
  assert.deepEqual(['2026-03-07', '2026-03-08', '2026-11-01'].map(day => hours(newYork.dayRange(day))), [24, 23, 25]);
  assert.equal(hours(createLocalTime('Australia/Lord_Howe').dayRange('2026-04-05')), 24.5);
  // In Santiago the clocks change at midnight: that day begins at one o'clock.
  assert.equal(createLocalTime('America/Santiago').dayRange('2026-09-06').start, '2026-09-06T04:00:00.000Z');
  assert.deepEqual(createLocalTime('Asia/Tokyo').dayRange('2026-03-08'), { start: '2026-03-07T15:00:00.000Z', end: '2026-03-08T15:00:00.000Z' });
  assert.equal(createLocalTime('Pacific/Apia').dayRange('2011-12-30'), null, 'a day that was skipped');
  for (const text of ['2026-02-30', '2026-13-01', '2026-3-8', '', 'x']) assert.equal(newYork.dayRange(text), null, text);
});

test('every hour around both changes falls into exactly one day, the one the clock shows', () => {
  for (const zone of ['America/New_York', 'Europe/Berlin', 'Australia/Lord_Howe', 'Asia/Tokyo', 'Asia/Kolkata']) {
    const time = createLocalTime(zone);
    for (const from of ['2026-03-06', '2026-03-27', '2026-04-03', '2026-10-02', '2026-10-24', '2026-10-30']) {
      for (let at = Date.parse(from + 'T00:00:00Z'), i = 0; i < 96; i++, at += 1_800_000 + 1) {
        const iso = new Date(at).toISOString(), { start, end } = time.dayRange(time.dayKey(iso));
        assert.ok(start <= iso && iso < end, `${zone} ${iso}`);
        const context = clockContext(iso, null, zone);
        assert.deepEqual([context.local_date, context.local_time.slice(0, 5)], [time.dayKey(iso), time.timeKey(iso)]);
      }
    }
  }
});

// [when the service is started, minutes between messages, the days that follow]
for (const [name, at, days] of [
  ['the night the clocks go forward', '2026-03-08T03:30:00Z', { '2026-03-07': 2, '2026-03-08': 6 }],
  ['the night the clocks go back', '2026-11-01T02:30:00Z', { '2026-10-31': 2, '2026-11-01': 6 }]
]) {
  test(`New York, ${name}: chat, history, album and memories agree about the day`, async t => {
    const model = await fakeModel(t), app = await startApp(t, { model, at, timezone: 'America/New_York' });
    const expected = createLocalTime('America/New_York');
    for (let i = 0; i < 4; i++) {
      const { json } = await app.post('/api/attachments', png(i + 1), { 'Content-Type': 'image/png' });
      if (i === 1) model.push('extraction', JSON.stringify({ upserts: [], delete_keys: [], events: [{ subject: 'user', topic: '散步', summary: '用户去散步了', evidence: '今天散步', time_scope: 'today', status: 'completed', occurrence: 'new', habit_candidate: '散步', source_attachment_ids: [] }] }));
      await app.say(`今天散步，第${i}次`, { attachments: [json.id] });
      app.pass(150);
    }
    const historyDays = (await app.get('/api/history/dates')).json.dates, albumDays = (await app.get('/api/album/dates')).json.dates;
    assert.deepEqual(Object.fromEntries(historyDays.map(({ date, count }) => [date, count])), days);
    assert.deepEqual(Object.fromEntries(albumDays.map(({ date, count }) => [date, count * 2])), days);
    let seen = 0;
    for (const { date, count } of historyDays) {
      const { messages } = (await app.get('/api/history?date=' + date)).json, { attachments } = (await app.get('/api/album?date=' + date)).json;
      assert.equal(messages.length, count);
      for (const row of [...messages, ...attachments]) assert.equal(expected.dayKey(row.created_at), date);
      seen += messages.length;
    }
    assert.equal(seen, 8);
    // What the model is told, and the day an event is counted for.
    const { messages } = conversationOf(model.of('reply').at(-1)), text = messages.map(message => message.content).join('\n');
    assert.deepEqual([...text.matchAll(/—— (\S+) ——/g)].map(match => match[1]), Object.keys(days));
    for (const row of app.all("SELECT content, created_at FROM messages WHERE role='user'")) assert.ok(text.includes(`[${expected.timeKey(row.created_at)}] ${row.content}`), row.created_at);
    const event = app.all('SELECT event_day, said_at FROM short_events')[0];
    assert.equal(event.event_day, expected.dayKey(event.said_at));
  });
}

test('the diary: until five in the morning it is still the day before, by the local clock', async t => {
  const time = createLocalTime('America/New_York');
  assert.equal(diaryDay(time, '2026-07-02T08:59:00Z'), '2026-07-01');
  assert.equal(diaryDay(time, '2026-07-02T09:00:00Z'), '2026-07-02');
  const model = await fakeModel(t), app = await startApp(t, { model, at: '2026-11-01T01:00:00Z', timezone: 'America/New_York' });
  for (let i = 0; i < 3; i++) { await app.say(`晚上聊的第${i}句`); app.pass(30); }
  app.pass(12 * 60);
  await app.diary();
  const [entry] = app.all('SELECT day, source_first_id, source_last_id FROM diary');
  assert.deepEqual({ ...entry }, { day: '2026-10-31', source_first_id: 1, source_last_id: 6 });
  assert.match(JSON.stringify(model.of('diary')[0].body), /21:00/);
});
