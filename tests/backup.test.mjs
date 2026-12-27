// Backup while the service runs, and putting it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackup, newBackupDir } from '../scripts/backup.mjs';
import { restoreBackup } from '../scripts/restore.mjs';
import { fakeModel, png, startApp, tempDir } from './support/fixture.mjs';

const script = name => fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));

async function running(t) {
  const model = await fakeModel(t), out = tempDir(t), app = await startApp(t, { model, dir: join(tempDir(t), 'data') });
  const { json } = await app.post('/api/attachments', png(), { 'Content-Type': 'image/png' });
  await app.say('存一张图', { attachments: [json.id] });
  // Beside the data, as in a real installation.
  const secrets = join(app.dir, '..', 'secrets');
  mkdirSync(secrets);
  writeFileSync(join(secrets, 'key'), 'fake-key-in-a-file');
  return { model, app, out, picture: json.id };
}
const everything = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));

test('a backup of the running service holds the chat and the pictures, and no secrets; it runs again elsewhere', async t => {
  const { model, app, out, picture } = await running(t), target = join(out, 'backup'), dataDir = join(out, 'new', 'data');
  const talking = app.say('备份的时候还在聊');
  const result = await createBackup({ dataDir: app.dir, target });
  await talking;
  assert.ok(result.messages >= 2);
  assert.equal(existsSync(target + '.partial'), false);
  for (const file of everything(target)) assert.equal(readFileSync(file).includes('fake-key-in-a-file'), false, file);
  assert.deepEqual(readdirSync(target).filter(name => name.startsWith('openice.db')), ['openice.db']);

  assert.equal(restoreBackup({ source: target, dataDir }).messages, result.messages);
  await app.say('这句在备份之后');
  await app.stop();
  const restored = await startApp(t, { model, dir: dataDir });
  assert.equal(restored.all("SELECT 1 FROM messages WHERE content='这句在备份之后'").length, 0);
  assert.equal((await fetch(`${restored.url}/api/attachments/${picture}`)).status, 200);
  assert.ok(await restored.say('我回来了'));
  assert.match(model.of('reply').at(-1).raw, /存一张图/);
});

test('nothing is overwritten, and a damaged backup is not restored', async t => {
  const { app, out } = await running(t), target = join(out, 'backup'), empty = join(out, 'data');
  await assert.rejects(createBackup({ dataDir: app.dir, target: join(app.dir, 'backup') }), /数据目录里面/);
  await assert.rejects(createBackup({ dataDir: join(out, 'nothing'), target }), /没有聊天数据库/);
  await createBackup({ dataDir: app.dir, target });
  await assert.rejects(createBackup({ dataDir: app.dir, target }), /不是空的/);
  assert.throws(() => restoreBackup({ source: target, dataDir: app.dir }), /不是空的/);
  assert.throws(() => restoreBackup({ source: out, dataDir: empty }), /不是一份备份/);

  const picture = everything(join(target, 'attachments'))[0], original = readFileSync(picture), refused = pattern => {
    assert.throws(() => restoreBackup({ source: target, dataDir: empty }), pattern);
    assert.equal(existsSync(empty), false, 'nothing is left behind');
  };
  const damaged = Buffer.from(original);
  damaged[60] ^= 1;
  writeFileSync(picture, damaged);
  refused(/已损坏/);
  rmSync(picture);
  refused(/少了文件/);
  writeFileSync(picture, original);
  writeFileSync(join(target, 'extra.txt'), 'x');
  refused(/多了不属于它的文件/);
  rmSync(join(target, 'extra.txt'));
  assert.equal(restoreBackup({ source: target, dataDir: empty }).messages, 2);
});

test('a backup that would miss a picture fails instead', async t => {
  const { app, out } = await running(t), target = join(out, 'backup');
  rmSync(everything(join(app.dir, 'attachments'))[0]);
  await assert.rejects(createBackup({ dataDir: app.dir, target }), /附件缺失/);
  assert.deepEqual(readdirSync(out), []);
});

test('from the command line', async t => {
  const { app, out } = await running(t), run = (name, args, dataDir) => spawnSync(process.execPath, [script(name), ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Tokyo', OPENICE_DATA_DIR: dataDir } });
  const target = join(out, 'backup'), dataDir = join(out, 'data');
  const saved = run('backup', [target], app.dir);
  assert.deepEqual([saved.status, /2 条消息/.test(saved.stdout)], [0, true], saved.stderr);
  assert.equal(run('backup', [target], app.dir).status, 1);
  assert.equal(run('restore', [], dataDir).status, 1);
  const restored = run('restore', [target], dataDir);
  assert.deepEqual([restored.status, /2 条消息/.test(restored.stdout)], [0, true], restored.stderr);
  const { created_at: at } = JSON.parse(readFileSync(join(target, 'backup.json'), 'utf8'));
  const inTokyo = new Date(Date.parse(at) + 9 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  assert.ok(restored.stdout.includes(`备份时间 ${inTokyo}。`), restored.stdout);
  assert.ok(existsSync(join(dataDir, 'openice.db')));
});

test('only the owner can read what the scripts write, whatever the source allowed', { skip: process.platform === 'win32' && 'Windows has no such permissions' }, async t => {
  const { app, out } = await running(t), target = join(out, 'backup'), dataDir = join(out, 'data');
  const open = dir => { for (const file of everything(dir)) chmodSync(file, 0o644); };
  const run = (name, args) => { const { status, stderr } = spawnSync('sh', ['-c', 'umask 022; exec "$@"', 'sh', process.execPath, script(name), ...args], { encoding: 'utf8', env: { ...process.env, OPENICE_DATA_DIR: app.dir } }); assert.equal(status, 0, stderr); };
  const check = dir => {
    assert.equal(statSync(join(dir, 'openice.db')).mode & 0o777, 0o600);
    for (const entry of ['', ...readdirSync(dir, { recursive: true })]) { const stat = statSync(join(dir, entry)); assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600, entry); }
  };
  open(app.dir);
  run('backup', [target]);
  check(target);
  open(target);   // as after a zip file
  run('restore', [target, dataDir]);
  check(dataDir);
});

test('backups are named after the local time, and never share a name', t => {
  const parent = join(tempDir(t), 'backups'), now = new Date(2026, 2, 8, 9, 5, 7);
  const made = [1, 2, 3].map(() => newBackupDir(parent, now));
  assert.deepEqual(made, ['', '-2', '-3'].map(end => join(parent, '2026-03-08-090507' + end)));
  // The same in a zone far from UTC.
  const code = `process.stdout.write((await import(${JSON.stringify(new URL('../scripts/backup.mjs', import.meta.url).href)})).newBackupDir(process.argv[1], new Date('2026-01-01T03:00:00Z')))`;
  const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code, parent], { encoding: 'utf8', env: { ...process.env, TZ: 'America/New_York' } });
  assert.equal(stdout, join(parent, '2025-12-31-220000'), stderr);
});
