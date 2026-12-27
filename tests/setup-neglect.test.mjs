// Whether long silence may hurt her is chosen once. After setup no way in may change it: not the page's
// interface, not the command line, not a damaged or edited settings.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { loadSettings, saveSettings } from '../src/settings.mjs';
import { createRuntime } from '../src/setup/runtime.mjs';
import { main } from '../scripts/setup.mjs';
import { testPorts } from './support/ports.mjs';
import { KEY, PUBLIC, fakeModel, quiet, tempDirs } from './support/setup-fixture.mjs';

const first = (extra = {}) => ({ service: { type: 'gemini', model: 'gemini-flash-latest', api_key: KEY }, persona_name: '小测', timezone: 'Asia/Shanghai', ...extra });

async function box(t) {
  const dirs = tempDirs(t), fake = await fakeModel(t), [web, api] = await testPorts(2), file = join(dirs.dataDir, 'settings.json');
  const runtime = createRuntime({ ...dirs, publicDir: PUBLIC, ports: { web, api }, createApp, logger: quiet(), geminiBaseUrl: fake.gemini, testTimeoutMs: 5000, watchMs: 30 });
  dirs.closeFirst(() => runtime.stop());
  const send = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${web}${path}`, { method: body ? 'POST' : 'GET', headers: { 'X-Setup-Code': runtime.setupCode() ?? '', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: response.status, json: await response.json() };
  };
  const state = async wanted => {
    for (let i = 0; runtime.state() !== wanted; i++) { assert.ok(i < 600, `waited too long for ${wanted}`); await new Promise(resolve => setTimeout(resolve, 25)); }
  };
  const cli = async config => {
    const path = join(dirs.root, 'change.json');
    writeFileSync(path, JSON.stringify(config));
    let out = '';
    const code = await main(['--config', path], { env: { OPENICE_DATA_DIR: dirs.dataDir, OPENICE_SECRETS_DIR: dirs.secretsDir, MODEL_KEY: KEY }, print: text => { out += text; }, geminiBaseUrl: fake.gemini });
    return { code, json: JSON.parse(out) };
  };
  const reopen = async () => { saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: false }); await state('setup'); };
  return { dirs, file, runtime, send, state, cli, reopen, neglect: () => loadSettings(dirs.dataDir).neglect };
}

for (const chosen of [undefined, true]) test(`the page: ${chosen ? 'can be turned on' : 'off unless chosen'}, and stays that way once setup is finished`, async t => {
  const { file, runtime, send, state, reopen, neglect } = await box(t), kept = chosen ?? false;
  await runtime.start();
  const before = (await send('/api/setup/context')).json;
  assert.deepEqual([before.neglect, before.neglect_locked], [false, false]);
  assert.equal((await send('/api/setup/complete', first({ neglect: chosen }))).status, 200);
  await state('app');
  assert.equal(neglect(), kept);

  await reopen();
  const after = (await send('/api/setup/context')).json;
  assert.deepEqual([after.neglect, after.neglect_locked], [kept, true]);
  const untouched = readFileSync(file, 'utf8');
  const refused = await send('/api/setup/complete', { neglect: !kept, persona_name: '小新' });
  assert.deepEqual([refused.status, Object.keys(refused.json.fields)], [422, ['neglect']]);
  assert.match(refused.json.fields.neglect, /完成设置后不能更改/);
  assert.equal(readFileSync(file, 'utf8'), untouched, 'nor is anything else written');
  assert.equal((await send('/api/setup/complete', { neglect: kept, persona_name: '小新' })).status, 200);
  await state('app');
  assert.deepEqual([loadSettings(join(file, '..')).persona_name, neglect()], ['小新', kept]);
});

test('the command line: locked by the first setup, also before the service has ever run', async t => {
  const { dirs, cli, neglect } = await box(t), config = first({ neglect: true, service: { type: 'gemini', api_key_env: 'MODEL_KEY' } });
  assert.deepEqual([(await cli(config)).json.neglect, neglect()], [true, true]);
  const refused = await cli({ neglect: false, diary: false });
  assert.deepEqual([refused.code, Object.keys(refused.json.fields)], [2, ['neglect']]);
  assert.equal(loadSettings(dirs.dataDir).diary, true);
  saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: false });
  assert.equal((await cli({ neglect: false })).code, 2, 'opening setup again does not take the lock away');
  assert.equal((await cli({ neglect: true, diary: false })).code, 0);
  assert.equal((await cli({ web_search: false })).json.neglect, true);
  assert.equal(existsSync(join(dirs.dataDir, 'openice.db')), false, 'looking for the record does not create a database');
});

test('settings.json edited, without the item, damaged or gone: the database keeps the choice, and saving writes it back', async t => {
  const { dirs, file, runtime, send, state, cli, reopen, neglect } = await box(t);
  await runtime.start();
  await send('/api/setup/complete', first({ neglect: true }));
  await state('app');
  await reopen();
  await runtime.stop();
  const good = JSON.parse(readFileSync(file, 'utf8')), { neglect: _, ...old } = good, again = { persona_name: '小测', timezone: 'Asia/Shanghai', access_token: null };
  for (const content of [JSON.stringify({ ...good, neglect: false }), JSON.stringify(old), '{ "neglect": fal', JSON.stringify({ schema_version: 1 })]) {
    writeFileSync(file, content);
    const refused = await cli({ ...again, neglect: false });
    assert.deepEqual([refused.code, Object.keys(refused.json.fields)], [2, ['neglect']], content);
    assert.equal(readFileSync(file, 'utf8'), content);
    assert.equal((await cli(again)).code, 0, content);
    assert.equal(neglect(), true, content);
  }
});

test('a finished setup from before the item existed counts as off, and is locked like that', async t => {
  const { file, cli } = await box(t);
  await cli(first({ service: { type: 'gemini', api_key_env: 'MODEL_KEY' } }));
  const { neglect: _, ...old } = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify(old));
  assert.equal((await cli({ neglect: true })).code, 2);
  assert.equal((await cli({ diary: false })).json.neglect, false);
});

test('the page shows the choice, says that it is final, and cannot be used to change it later', () => {
  const html = readFileSync(join(PUBLIC, 'setup.html'), 'utf8'), script = readFileSync(join(PUBLIC, 'setup.js'), 'utf8');
  assert.doesNotMatch(html, /id="neglect"[^>]*checked/);
  for (const text of ['很久不来', '不回她的消息', '建议不开', '完成设置后不能再改', '完成设置后不能更改']) assert.ok(html.includes(text), text);
  assert.match(script, /\$\('#neglect'\)\.disabled = context\.neglect_locked/);
  assert.match(script, /'冷落机制', `[^`]*'开' : '关'[^`]*完成后不能再改/);
});
