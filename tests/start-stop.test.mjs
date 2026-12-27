// Starting and stopping. The setup page relies on this when it hands over to the app and when it goes back.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { NAME, customConfig, fakeModel, quietLogger, startApp, tempDir, writeConfig } from './support/fixture.mjs';
import { testPorts } from './support/ports.mjs';

const settings = { persona_name: NAME, timezone: 'Asia/Shanghai' };
const occupy = (t, port) => new Promise(resolve => {
  const server = net.createServer(socket => socket.destroy());
  t.after(() => new Promise(done => server.close(done)));
  server.listen(port, '127.0.0.1', () => resolve(() => new Promise(done => server.close(done))));
});
const refused = async url => { try { await fetch(url); return false; } catch { return true; } };

test('start() answers only when both ports are open', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  // startApp() has just awaited start(): both answer at the first try.
  assert.equal((await fetch(app.url + '/')).status, 200);
  assert.equal((await fetch(app.apiUrl + '/')).status, 200);
});

for (const [index, which] of [[0, '网页'], [1, 'API']]) {
  test(`${which}端口被占用：start() 失败，stop() 之后端口和数据库都放开`, async t => {
    const model = await fakeModel(t), dir = tempDir(t), numbers = await testPorts(2), ports = { web: numbers[0], api: numbers[1] };
    writeConfig(dir, customConfig(model));
    const free = await occupy(t, numbers[index]), logger = quietLogger();
    const app = await createApp({ dataDir: dir, ports, logger, settings });
    await assert.rejects(app.start(), { code: 'EADDRINUSE' });
    await app.stop();
    await app.stop();
    assert.equal(await refused(`http://127.0.0.1:${numbers[1 - index]}/`), true, 'the other port is closed again');
    renameSync(join(dir, 'openice.db'), join(dir, 'moved.db'));   // Windows refuses this while the file is open
    renameSync(join(dir, 'moved.db'), join(dir, 'openice.db'));
    await free();
    const second = await createApp({ dataDir: dir, ports, logger, settings });
    await second.start();
    assert.equal((await fetch(`http://127.0.0.1:${ports.web}/api/state`)).status, 200);
    await second.stop();
  });
}

test('stop() without start(), and twice', async t => {
  const model = await fakeModel(t), dir = tempDir(t), [web, api] = await testPorts(2);
  writeConfig(dir, customConfig(model));
  const app = await createApp({ dataDir: dir, ports: { web, api }, logger: quietLogger(), settings });
  await Promise.all([app.stop(), app.stop()]);
  assert.throws(() => app.db().prepare('SELECT 1').get());
});

test('a context length that cannot hold the persona card is refused before anything is created', async t => {
  const model = await fakeModel(t), dir = tempDir(t), [web, api] = await testPorts(2);
  writeConfig(dir, customConfig(model, 12288));
  const config = { dataDir: dir, ports: { web, api }, logger: quietLogger(), settings };
  const smallest = await createApp(config);   // the smallest length the setup page accepts does start
  await smallest.stop();
  const { MIN_CONTEXT_TOKENS } = await import('../src/inference-config.mjs');
  assert.equal(MIN_CONTEXT_TOKENS, 12288);

  const other = tempDir(t), { config: inference, profile } = customConfig(model, 12288);
  writeConfig(other, { config: inference, profile: { ...profile, context_tokens: 6000, context_window_tokens: 6000 } });
  await assert.rejects(createApp({ ...config, dataDir: other }), /上下文长度/);
  assert.equal(existsSync(join(other, 'openice.db')), false);
});

test('a data directory from a newer version is refused', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  app.db().prepare("INSERT INTO schema_migration (id, applied_at, checksum, code_version) SELECT 'from-the-future', applied_at, checksum, code_version FROM schema_migration LIMIT 1").run();
  await app.stop();
  const [web, api] = await testPorts(2);
  await assert.rejects(createApp({ dataDir: app.dir, ports: { web, api }, logger: quietLogger(), settings }), /版本/);
});

test('what was waiting when the service stopped is answered after the next start', async t => {
  const model = await fakeModel(t), app = await startApp(t, { model });
  await app.say('先聊一句');
  await app.restart({ async between() {
    const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(join(app.dir, 'openice.db'));
    db.prepare("INSERT INTO web_message_queue(request_id,content,created_at,status) VALUES('test-interrupted-01','断电前发的',?,'processing')").run(new Date(app.clock.t).toISOString());
    db.close();
  } });
  const rows = app.all('SELECT role, content FROM messages ORDER BY id');
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(rows[2].content, '断电前发的');
});
