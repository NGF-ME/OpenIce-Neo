import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertSeparateDirs, avatarType, commitFiles, commitPending, defaultSettings, loadSettings, recoverCommit, saveSettings, domainOf, validateAccessToken, validateAllowedHosts,
  validateApiKey, validateAvatar, validateName, validateTimezone } from '../src/settings.mjs';
import { PNG, allFiles, tempDirs } from './support/setup-fixture.mjs';

const complete = (extra = {}) => ({ ...defaultSettings(), setup_complete: true, persona_name: '小测', timezone: 'Asia/Tokyo', ...extra });

test('names: outer spaces go, everything else stays as typed', () => {
  assert.equal(validateName('  小测 '), '小测');
  assert.equal(validateName('A.*$&'), 'A.*$&');
  assert.equal(validateName('字'.repeat(20)), '字'.repeat(20));
  assert.equal(validateName('🙂'.repeat(20)), '🙂'.repeat(20), 'counted in characters, not in UTF-16 units');
  for (const bad of ['', '   ', '字'.repeat(21), 'a\nb', 'a\tb', '{name}', '<b>', 'a`b', '⟦a⟧', '\u200b', 'a\u202eb', '\ud800', null, 5]) {
    assert.throws(() => validateName(bad), error => error.field === 'persona_name', JSON.stringify(bad));
  }
});

test('timezones are place names the system knows', () => {
  assert.equal(validateTimezone(' Asia/Shanghai '), 'Asia/Shanghai');
  for (const bad of ['', 'Mars/Base', '+09:00', undefined]) assert.throws(() => validateTimezone(bad), error => error.field === 'timezone');
});

test('keys and tokens', () => {
  assert.equal(validateApiKey(' abc-123\n'), 'abc-123');
  for (const bad of ['', 'a b', '密钥', 'a\nb']) assert.throws(() => validateApiKey(bad), error => error.field === 'api_key');
  assert.equal(validateAccessToken('12345678'), '12345678');
  for (const bad of ['1234567', 'has space 1', '中文口令一二三四', 'x'.repeat(129)]) assert.throws(() => validateAccessToken(bad), error => error.field === 'access_token');
});

test('avatars are recognized by their first bytes; SVG and oversized files are refused', () => {
  assert.equal(validateAvatar(PNG), 'png');
  assert.equal(avatarType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg');
  assert.equal(avatarType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')), 'webp');
  for (const bad of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('GIF89a'), Buffer.alloc(0), Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)])]) {
    assert.throws(() => validateAvatar(bad), error => error.field === 'avatar');
  }
});

test('allowed hosts: real domain names only', () => {
  assert.deepEqual(validateAllowedHosts(['Chat.Example.COM', 'a-b.example.org.', '\u4f8b\u5b50.example']), ['chat.example.com', 'a-b.example.org', 'xn--fsqu00a.example']);
  for (const bad of ['*.example.com', 'https://a.example', 'a.example:80', 'a.example/x', '10.0.0.5', '[::1]', 'plain', '', 'a..example', '-a.example', 5]) {
    assert.throws(() => validateAllowedHosts([bad]), error => error.field === 'allowed_hosts', String(bad));
  }
  assert.throws(() => validateAllowedHosts('a.example'), error => error.field === 'allowed_hosts');
  assert.deepEqual(['localhost:3000', '127.0.0.1:3000', '[::1]:3000', '192.0.2.7', 'my-server:3000', 'box.local', undefined, '*', 'Chat.Example.com:443'].map(domainOf),
    [null, null, null, null, null, null, null, null, 'chat.example.com']);
});

test('settings: absent means defaults, web search is off by default and when the field is missing', t => {
  const { dataDir } = tempDirs(t);
  assert.deepEqual(loadSettings(dataDir), { schema_version: 1, setup_complete: false, persona_name: '', timezone: '', avatar: null, web_search: false, diary: true, neglect: false, access_password: null, allowed_hosts: [] });
  saveSettings(dataDir, complete());
  const { web_search, neglect, ...without } = complete();
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(without));
  assert.deepEqual([loadSettings(dataDir).web_search, loadSettings(dataDir).neglect], [false, false]);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(complete({ allowed_hosts: ['Chat.Example.com'] })));
  assert.deepEqual(loadSettings(dataDir).allowed_hosts, ['chat.example.com'], 'written by hand');
  for (const bad of ['{', '[]', JSON.stringify(complete({ persona_name: '' })), JSON.stringify(complete({ avatar: '../x.png' })), JSON.stringify(complete({ timezone: 'x' })),
    JSON.stringify(complete({ access_password: 'yes' })), JSON.stringify(complete({ allowed_hosts: ['*'] }))]) {
    writeFileSync(join(dataDir, 'settings.json'), bad);
    assert.throws(() => loadSettings(dataDir), { message: /^settings\.json / });
  }
});

test('the secrets directory may not be inside the data directory', t => {
  const { dataDir, secretsDir } = tempDirs(t);
  assert.doesNotThrow(() => assertSeparateDirs(dataDir, secretsDir));
  assert.throws(() => assertSeparateDirs(dataDir, join(dataDir, 'secrets')));
  assert.throws(() => assertSeparateDirs(dataDir, dataDir));
});

const entries = version => [
  { root: 'secrets', path: 'api-key', content: `key-${version}` },
  { root: 'secrets', path: 'access-token', content: version === 'old' ? 'token-old' : null },
  { root: 'data', path: 'avatar/aaaa.png', content: PNG },
  { root: 'data', path: 'inference.json', content: `{"v":"${version}"}` },
  { root: 'data', path: 'model-profile.json', content: version === 'old' ? null : '{}' }
];
const snapshot = dirs => Object.fromEntries([...allFiles(dirs.dataDir), ...allFiles(dirs.secretsDir)].map(path => [path.slice(dirs.root.length), readFileSync(path, 'utf8')]));

test('a commit replaces everything, removes what is null, and leaves nothing behind', t => {
  const dirs = tempDirs(t);
  commitFiles(dirs, entries('old'), complete()).finish();
  assert.equal(readFileSync(join(dirs.secretsDir, 'api-key'), 'utf8'), 'key-old');
  if (process.platform !== 'win32') assert.equal(statSync(join(dirs.secretsDir, 'api-key')).mode & 0o777, 0o600);
  commitFiles(dirs, entries('new'), complete({ persona_name: '新名' })).finish();
  assert.deepEqual(readdirSync(dirs.secretsDir), ['api-key']);
  assert.deepEqual(readdirSync(dirs.dataDir).sort(), ['avatar', 'inference.json', 'model-profile.json', 'settings.json']);
  assert.deepEqual(readdirSync(join(dirs.dataDir, 'avatar')), [], 'an avatar that is no longer used is removed');
  assert.equal(loadSettings(dirs.dataDir).persona_name, '新名');
});

test('a failure at any point of a commit leaves the earlier setup exactly as it was', t => {
  for (const first of [true, false]) {
    for (let failAt = 1; failAt <= 5; failAt++) {
      const dirs = tempDirs(t);
      if (!first) commitFiles(dirs, entries('old'), complete()).finish();
      const before = snapshot(dirs);
      let count = 0;
      const rename = (from, to) => { if (++count === failAt) throw Object.assign(new Error('disk'), { code: 'EIO' }); renameSync(from, to); };
      assert.throws(() => commitFiles(dirs, entries('new'), complete({ persona_name: '新名' }), { rename }), { code: 'EIO' });
      assert.deepEqual(snapshot(dirs), before, `first=${first} failAt=${failAt}`);
      assert.equal(loadSettings(dirs.dataDir).setup_complete, !first);
    }
  }
});

test('a commit cut off by a crash is undone at the next start', t => {
  const dirs = tempDirs(t);
  commitFiles(dirs, entries('old'), complete()).finish();
  const before = snapshot(dirs);
  commitFiles(dirs, entries('new'), complete({ persona_name: '新名' }));     // never finished
  assert.equal(commitPending(dirs.dataDir), true);
  assert.equal(recoverCommit(dirs), true);
  assert.deepEqual(snapshot(dirs), before);
  assert.equal(recoverCommit(dirs), false);
});

test('rollback puts the earlier files back, and works once', t => {
  const dirs = tempDirs(t);
  commitFiles(dirs, entries('old'), complete()).finish();
  const before = snapshot(dirs);
  const commit = commitFiles(dirs, entries('new'), complete({ persona_name: '新名' }));
  assert.equal(loadSettings(dirs.dataDir).persona_name, '新名');
  commit.rollback();
  commit.finish();
  assert.deepEqual(snapshot(dirs), before);
});

test('leftovers of an interrupted preparation are cleaned up, secrets included', t => {
  const dirs = tempDirs(t);
  mkdirSync(join(dirs.dataDir, '.setup-check-abc'), { recursive: true });
  mkdirSync(dirs.secretsDir, { recursive: true });
  writeFileSync(join(dirs.secretsDir, 'api-key.setup-new'), 'half a key');
  assert.equal(recoverCommit(dirs), false);
  assert.deepEqual([...allFiles(dirs.dataDir), ...allFiles(dirs.secretsDir)], []);
  assert.equal(existsSync(join(dirs.dataDir, '.setup-check-abc')), false);
});
