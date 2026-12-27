// A new start after the relationship has ended: what is deleted, what stays, and that nothing of the past
// reaches a model again.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readFileSync, readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { createBackup } from '../scripts/backup.mjs';
import { restoreBackup } from '../scripts/restore.mjs';
import { conversationOf, fakeModel, png, startApp, tempDir } from './support/fixture.mjs';

const RESTART = '/api/relationship/restart', YES = { confirm: 'delete-memories' };
// One word for every place where the past is kept.
const MARKS = ['琥珀', '石榴', '翡翠', '珊瑚', '玛瑙', '砚台', '罗盘', png(77).toString('base64').slice(40, 90)];
const TABLES = ['memories', 'memory_message_source', 'attachment_memory_source', 'short_events', 'attachment_event_source', 'self_facts', 'diary', 'emotional_events', 'relation_tombstone'];
const learned = (upserts = [], events = []) => JSON.stringify({ upserts, events, delete_keys: [] });
const count = (app, table) => app.all(`SELECT count(*) AS n FROM ${table}`)[0].n;
const post = (app, body = YES) => app.post(RESTART, body);
const relation = app => JSON.parse(app.all('SELECT state_json FROM emotional_state')[0].state_json);
const until = async done => { while (!done()) await new Promise(resolve => setTimeout(resolve, 5)); };

// Ends it directly, for tests that are about something else.
function end(app) {
  const state = relation(app);
  state.relation.stage = 'closed';
  app.db().prepare('UPDATE emotional_state SET state_json=?').run(JSON.stringify(state));
  app.db().exec("INSERT INTO relation_tombstone(kind,at,state_digest) VALUES('closed',1,'x')");
}

// Some days together, with something of every kind, and then the end.
async function past(t, options = {}) {
  const model = await fakeModel(t), app = await startApp(t, { model, ...options });
  const picture = (await app.post('/api/attachments', png(77), { 'Content-Type': 'image/png' })).json.id;
  model.push('extraction', learned([{ fact_type: 'preference', category: '爱好', key: '琥珀茶', value: '喜欢琥珀茶', evidence: '喜欢琥珀茶', confidence: .8 }, { fact_type: 'preference', category: '爱好', key: '砚台', value: '收集砚台', evidence: '收集砚台', confidence: .7 }],
    [{ subject: 'user', topic: '石榴山', summary: '去了石榴山', evidence: '今天去石榴山了', time_scope: 'today', status: 'completed', occurrence: 'new', habit_candidate: '石榴山' }]));
  model.push('reply', '我养了一盆翡翠草。');
  await app.say('我喜欢琥珀茶，收集砚台，今天去石榴山了，约好一起看灯塔，带上罗盘');
  const forgotten = (await app.get('/api/memories')).json.memories.find(memory => memory.key === '砚台');
  await app.post(`/api/memories/${forgotten.id}/forget`);
  model.push('extraction', JSON.stringify({ upserts: [{ fact_type: 'preference', category: '收藏', key: '罗盘', value: '有个罗盘', evidence: '图里的罗盘', confidence: .6, source_attachment_ids: [picture] }],
    events: [{ subject: 'user', topic: '罗盘', summary: '拍了罗盘', evidence: '图里的罗盘', time_scope: 'today', status: 'completed', occurrence: 'new', habit_candidate: '', source_attachment_ids: [picture] }], delete_keys: [] }));
  await app.say('看这个罗盘', { attachments: [picture] });
  await app.say('晚安');
  app.pass(11);
  model.push('diary', '今天他说起珊瑚。');
  await app.diary();
  app.pass(9 * 60);
  // One extraction that keeps failing, so that a job is left over.
  model.push('emotion', JSON.stringify({ ...model.FEELING, snapshot: '聊到了玛瑙。' }));
  model.push('extraction', { status: 500 });
  await app.say('早');
  await app.post('/api/context/rollover', {});
  await app.idle();
  for (const table of TABLES.slice(0, 8)) assert.ok(count(app, table) > 0, `${table} is part of the test`);
  assert.equal(count(app, "projection_run WHERE status='pending'"), 1);
  model.push('emotion', JSON.stringify({ ...model.FEELING, stage: 'closed', snapshot: '说好了，到此为止，玛瑙还给你。' }));
  await app.post('/api/context/rollover', {});
  await app.idle();
  assert.equal((await app.get('/api/state')).json.closed, true);
  assert.equal(await app.say('还在吗'), '关系已结束');
  return { model, app, picture };
}
// Everything that makes a request of any kind.
async function live(model, app) {
  const from = model.requests.length;
  model.push('reply', '我养了一盆小仙人掌。', '你说的那座灯塔呀，在海边。');
  await app.say('你好呀');
  await app.say('你上次说的灯塔在哪');
  model.push('reply', { status: 503 });
  const { json } = await app.post('/api/attachments', png(5), { 'Content-Type': 'image/png' });
  await app.say('新的照片', { attachments: [json.id] });
  await app.say('晚安');
  app.pass(11);
  await app.diary();
  assert.deepEqual((await app.post('/api/diary/backfill', { dry_run: true })).json.days, [], 'the days before are not offered');
  app.pass(26 * 60);
  await app.say('又一天');
  await app.post('/api/diary/backfill', {});
  await app.newWindow();
  await app.say('在的');
  return model.requests.slice(from);
}
function assertNothingOld(requests) {
  assert.ok(requests.length);
  for (const { kind, raw } of requests) for (const mark of MARKS) assert.equal(raw.includes(mark), false, `${mark} in ${kind}`);
}

test('everything is forgotten, the chat stays readable, and no request carries anything old', async t => {
  const timers = {}, { model, app, picture } = await past(t, { timers, chance: () => 0 });
  const chat = app.all('SELECT * FROM messages'), dates = (await app.get('/api/history/dates')).json;
  const { status, json } = await post(app);
  assert.equal(status, 200);
  assert.ok(json.deleted.emotion_events >= 2);
  assert.deepEqual(json, { deleted: { memories: 3, recent_events: 2, self_memories: 1, diary_entries: 1, emotion_events: json.deleted.emotion_events, open_jobs: 1 } });
  for (const table of [...TABLES, 'context_window', "projection_run WHERE status IN ('pending','running')"]) assert.equal(count(app, table), 0, table);
  assert.deepEqual(readdirSync(join(app.dir, 'diary')), []);
  // As after an installation at this moment.
  const other = await startApp(t, { model, at: new Date(app.clock.t).toISOString(), chance: () => 0 });
  for (const table of ['emotional_state', 'proactive_state']) assert.deepEqual(app.all(`SELECT * FROM ${table}`), other.all(`SELECT * FROM ${table}`), table);

  assert.deepEqual(app.all('SELECT * FROM messages'), chat);
  assert.deepEqual((await app.get('/api/history/dates')).json, dates);
  assert.match((await app.get('/api/history?date=2026-03-02')).text, /琥珀/);
  const { attachments } = (await app.get('/api/album?date=2026-03-02')).json;
  assert.deepEqual(attachments.map(item => [item.id, item.in_context]), [[picture, false]]);
  assert.equal((await fetch(`${app.url}/api/attachments/${picture}`)).status, 200);
  assert.equal((await app.get('/api/state')).json.closed, false);

  const requests = await live(model, app);
  // She writes first, too.
  app.pass(300);
  timers.proactiveTickMs = 15;
  await app.restart();
  assert.ok(await app.passUntil(() => model.of('proactive').length));
  requests.push(...model.of('proactive'));
  for (const kind of ['reply', 'extraction', 'emotion', 'diary', 'review', 'proactive']) assert.ok(requests.some(request => request.kind === kind), kind);
  assertNothingOld(requests);
  assert.equal(conversationOf(requests[0]).messages.filter(message => message.role === 'assistant').length, 0, 'the first message of a new chat');
});

test('what she said before does not count as a repetition any more', async t => {
  const { model, app } = await past(t);
  await post(app);
  const from = model.of('reply').length;
  model.push('reply', '我养了一盆翡翠草。');
  assert.equal(await app.say('你好'), '我养了一盆翡翠草。');
  assert.equal(model.of('reply').length, from + 1);
});

test('the deleted texts are gone from the files as well', async t => {
  const { app } = await past(t);
  const holds = mark => readdirSync(app.dir).filter(name => name.startsWith('openice.db')).some(name => readFileSync(join(app.dir, name)).includes(mark));
  assert.equal(holds('今天他说起珊瑚'), true);
  await post(app);
  for (const text of ['今天他说起珊瑚', '聊到了玛瑙', '图里的罗盘']) assert.equal(holds(text), false, text);
});

test('it still holds after a restart of the program and in a restored backup', async t => {
  const { model, app } = await past(t), out = tempDir(t);
  await post(app);
  const at = new Date(app.clock.t).toISOString();
  await createBackup({ dataDir: app.dir, target: join(out, 'backup') });
  await app.restart();
  assertNothingOld(await live(model, app));
  restoreBackup({ source: join(out, 'backup'), dataDir: join(out, 'data') });
  const restored = await startApp(t, { model, dir: join(out, 'data'), at });
  assert.equal((await restored.get('/api/state')).json.closed, false);
  assert.match((await restored.get('/api/history?date=2026-03-02')).text, /琥珀/);
  assertNothingOld(await live(model, restored));
});

test('only when it has ended, only with the right words, only for those who may', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, authToken: 'fake-token-for-tests' }), auth = { Authorization: 'Bearer fake-token-for-tests' };
  const ask = async (body, headers = auth) => (await app.post(RESTART, body, headers)).status;
  assert.equal(await ask(YES), 409);
  end(app);
  for (const body of [{}, { confirm: true }, { confirm: 'delete' }, '[]', '{']) assert.equal(await ask(body), 400);
  assert.equal(await ask(YES, {}), 401);
  assert.equal((await fetch(app.url + RESTART, { headers: auth })).status, 404);
  assert.equal(relation(app).relation.stage, 'closed');
  assert.deepEqual(await Promise.all([ask(YES), ask(YES)]), [200, 409], 'twice at the same time');

  const open = await startApp(t, { model });
  end(open);
  assert.equal((await open.post(RESTART, YES, { Origin: 'https://example.com' })).status, 403);
  assert.equal((await open.post(RESTART, JSON.stringify(YES), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await open.get('/api/state')).json.closed, true);
});

test('it can end again, and begin again', async t => {
  const { model, app } = await past(t);
  for (let round = 0; round < 2; round++) {
    assert.equal((await post(app)).status, 200);
    assert.notEqual(await app.say('重新认识一下'), '关系已结束');
    model.push('emotion', JSON.stringify({ ...model.FEELING, stage: 'closed' }));
    await app.post('/api/context/rollover', {});
    await app.idle();
    assert.equal((await app.get('/api/state')).json.closed, true);
    await app.restart();
    assert.equal(await app.say('在吗'), '关系已结束');
  }
});

test('results that come late write nothing', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, at: '2026-03-02T22:00:00+09:00' });
  await app.say('今天捡到一块琥珀，晚安');
  app.pass(11);
  const releases = [model.hold('diary'), model.hold('extraction')];
  model.push('diary', '日记里写琥珀。');
  model.push('extraction', learned([{ fact_type: 'preference', category: '爱好', key: '琥珀', value: '喜欢琥珀', evidence: '琥珀真好看', confidence: .8 }]));
  const writing = app.diary();
  await until(() => model.of('diary').length);
  await app.chat('琥珀真好看');
  await until(() => model.of('extraction').length === 2);
  end(app);
  assert.equal((await post(app)).status, 200, 'it does not wait for them');
  for (const release of releases) release();
  await writing;
  await app.idle();
  for (const table of ['diary', 'memories', 'short_events']) assert.equal(count(app, table), 0, table);
  assert.equal(existsSync(join(app.dir, 'diary', '2026-03-02.md')), false);
  await app.restart();
  await app.diary();
  assert.equal(count(app, 'diary'), 0);
  const from = model.requests.length;
  await app.say('你好');
  assertNothingOld(model.requests.slice(from));
});

test('a diary entry that waits for its turn is not sent any more', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, at: '2026-03-02T22:00:00+09:00' });
  await app.say('今天捡到一块琥珀，晚安');
  app.pass(11);
  // The entry is planned with the old messages in it and then waits until nobody is talking.
  let finish;
  const talking = app.runTurn(() => new Promise(resolve => { finish = resolve; })), writing = app.diary();
  await new Promise(resolve => setTimeout(resolve, 50));
  end(app);
  const restarting = post(app);
  await new Promise(resolve => setTimeout(resolve, 50));
  finish();
  await Promise.all([talking, writing]);
  assert.equal((await restarting).status, 200);
  await app.idle();
  assert.deepEqual([count(app, 'diary'), model.of('diary').length], [0, 0]);
});

test('messages that were still waiting belong to the past', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model, timers: { batchRetryMs: 1e6 } });
  model.push('reply', ...Array(3).fill({ status: 400 }));
  await app.chat('琥珀在哪');
  await app.chat('石榴呢');
  await until(() => !app.runTurn.busy());
  const from = model.requests.length;
  end(app);
  assert.equal((await post(app)).status, 200);
  await app.idle();
  assert.deepEqual(app.all('SELECT content FROM messages ORDER BY id').map(row => row.content), ['琥珀在哪', '石榴呢', '关系已结束']);
  await app.say('你好');
  assertNothingOld(model.requests.slice(from));
});

test('a failure half-way changes nothing, and it can be tried again', async t => {
  const { app } = await past(t), snapshot = () => [...TABLES, 'context_window', 'emotional_state', 'proactive_state', 'fresh_start', 'messages'].map(table => app.all(`SELECT * FROM ${table}`));
  const before = snapshot(), file = join(app.dir, 'diary', '2026-03-02.md'), text = readFileSync(file, 'utf8');
  const unchanged = async () => {
    assert.deepEqual(snapshot(), before);
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.equal((await app.get('/api/state')).json.closed, true);
  };
  // In the database, at the very end.
  app.db().exec("CREATE TRIGGER broken BEFORE UPDATE ON fresh_start BEGIN SELECT RAISE(ABORT, 'broken'); END");
  assert.equal((await post(app)).status, 500);
  app.db().exec('DROP TRIGGER broken');
  await app.idle();
  await unchanged();
  // A file that cannot be deleted.
  const real = fs.rmSync;
  t.mock.method(fs, 'rmSync', (path, options) => { if (String(path).endsWith('.md')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(path, options); });
  syncBuiltinESMExports();
  let refused;
  try { refused = await post(app); } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(refused.status, 500);
  assert.match(refused.json.error, /data\/diary/);
  await app.idle();
  await unchanged();

  assert.equal((await post(app)).status, 200);
  assert.equal(existsSync(file), false);
  assert.notEqual(await app.say('在吗'), '关系已结束');
});
