// scripts/setup.mjs: exit codes, what it prints, and what it never prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings } from '../src/settings.mjs';
import { main } from '../scripts/setup.mjs';
import { testPorts } from './support/ports.mjs';
import { KEY, PNG, TOKEN, allFiles, fakeModel, filesContaining, tempDirs } from './support/setup-fixture.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/setup.mjs', import.meta.url));
const SERVER = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../examples/setup.example.json', import.meta.url));

function cli(t, fake) {
  const dirs = tempDirs(t);
  mkdirSync(dirs.root, { recursive: true });
  const env = { OPENICE_DATA_DIR: dirs.dataDir, OPENICE_SECRETS_DIR: dirs.secretsDir, MODEL_KEY: KEY, PAGE_TOKEN: TOKEN };
  const run = async (config, ...more) => {
    const args = [...more];
    if (config) { writeFileSync(join(dirs.root, 'setup.json'), JSON.stringify(config)); args.unshift('--config', join(dirs.root, 'setup.json')); }
    let out = '';
    const code = await main(args, { env, print: text => { out += text; }, geminiBaseUrl: fake?.gemini, testTimeoutMs: 5000 });
    for (const secret of [KEY, TOKEN]) assert.equal(out.includes(secret), false, 'no secret in the output');
    return { code, out, json: out.startsWith('{') ? JSON.parse(out) : null };
  };
  return { ...dirs, env, run };
}
const gemini = (extra = {}) => ({ service: { type: 'gemini', api_key_env: 'MODEL_KEY' }, persona_name: '小测', timezone: 'Asia/Shanghai', ...extra });

test('0: writes the setup; the key only into secrets/; web search off', async t => {
  const box = cli(t, await fakeModel(t));
  writeFileSync(join(box.root, 'face.png'), PNG);
  const { code, json } = await box.run(gemini({ access_token_env: 'PAGE_TOKEN', avatar_file: 'face.png' }));
  assert.deepEqual([code, json.ok, json.tested, json.web_search], [0, true, false, { requested: false, enabled: false }]);
  const settings = loadSettings(box.dataDir);
  assert.deepEqual([settings.setup_complete, settings.persona_name, settings.web_search, settings.diary], [true, '小测', false, true]);
  assert.ok(existsSync(join(box.dataDir, settings.avatar)));
  assert.equal(readFileSync(join(box.dataDir, 'inference.json'), 'utf8').includes('experimental_tools'), false);
  assert.deepEqual([...filesContaining(box.dataDir, KEY), ...filesContaining(box.dataDir, TOKEN)], []);
  assert.equal(readFileSync(join(box.secretsDir, 'api-key'), 'utf8'), KEY);
  assert.equal(readFileSync(join(box.secretsDir, 'access-token'), 'utf8'), TOKEN);
});

test('2: mistakes in the configuration, each named; nothing written', async t => {
  const box = cli(t, await fakeModel(t));
  const cases = [
    [gemini({ persona_name: '' }), 'persona_name'], [gemini({ timezone: 'x' }), 'timezone'], [gemini({ web_search: 'yes' }), 'web_search'], [gemini({ neglect: 'no' }), 'neglect'],
    [gemini({ colour: 1 }), 'colour'], [gemini({ allowed_hosts: ['*.example.com'] }), 'allowed_hosts'], [gemini({ allowed_hosts: 'a.example' }), 'allowed_hosts'], [{ ...gemini(), service: { type: 'gemini', api_key: 'secret' } }, 'service.api_key'],
    [{ ...gemini(), service: { type: 'gemini', api_key_env: 'NOT_SET' } }, 'service.api_key'], [{ ...gemini(), service: { type: 'gemini' } }, 'api_key'],
    [{ ...gemini(), service: { type: 'gemini', api_key_file: 'missing' } }, 'service.api_key'], [gemini({ access_token: 'plain-text-token' }), 'access_token'],
    [gemini({ avatar_file: 'missing.png' }), 'avatar_file'],
    [{ ...gemini({ web_search: true }), service: { type: 'custom', base_url: 'http://127.0.0.1:9/v1', model: 'm' } }, 'web_search'],
    [{ ...gemini(), service: { type: 'gemini', api_key_env: 'MODEL_KEY', base_url: 'https://a.example' } }, 'service.base_url']
  ];
  for (const [config, field] of cases) {
    const { code, json } = await box.run(config);
    assert.equal(code, 2, field);
    assert.ok(Object.hasOwn(json.fields, field), `${field}: ${JSON.stringify(json.fields)}`);
  }
  assert.equal((await box.run(null, '--api-key', KEY)).code, 2, 'no key on the command line, and it is not echoed');
  assert.equal((await box.run(null, '--reopen', '--test')).code, 2);
  assert.deepEqual([...allFiles(box.dataDir), ...allFiles(box.secretsDir)], []);
});

test('no access token: allowed everywhere, and the result says what that means', async t => {
  const box = cli(t, await fakeModel(t));
  const first = await box.run(gemini());
  assert.deepEqual([first.code, first.json.access_password, first.json.warnings.map(warning => warning.code)], [0, false, ['no_access_password']]);
  assert.match(first.json.warnings[0].message, /这台电脑上的其他用户/);
  box.env.OPENICE_HOST = '0.0.0.0';
  const open = await box.run({ web_search: false });
  assert.deepEqual([open.code, open.json.warnings.length], [0, 1], 'not mentioning it keeps the choice');
  assert.match(open.json.warnings[0].message, /冒充你说话.*Cloudflare Zero Trust/);

  const set = await box.run({ access_token_env: 'PAGE_TOKEN' });
  assert.deepEqual([set.json.access_password, set.json.warnings], [true, []]);
  assert.deepEqual([(await box.run({ web_search: false })).json.access_password, readFileSync(join(box.secretsDir, 'access-token'), 'utf8')], [true, TOKEN]);
  writeFileSync(join(box.secretsDir, 'access-token'), ' ');
  assert.deepEqual(Object.keys((await box.run({ web_search: false })).json.fields), ['access_token'], 'a lost token has to be decided about');
  const dropped = await box.run({ access_token: null });
  assert.deepEqual([dropped.code, dropped.json.access_password, existsSync(join(box.secretsDir, 'access-token'))], [0, false, false]);
});

test('allowed_hosts: written as given, kept when not mentioned, emptied on request', async t => {
  const box = cli(t, await fakeModel(t));
  const { json } = await box.run(gemini({ allowed_hosts: ['Chat.Example.com', 'chat.example.com.'] }));
  assert.deepEqual(json.allowed_hosts, ['chat.example.com']);
  assert.match(json.warnings[0].message, /能连到这个地址的人/, 'behind a domain name it is not only this computer');
  await box.run({ web_search: false });
  assert.deepEqual(loadSettings(box.dataDir).allowed_hosts, ['chat.example.com']);
  await box.run({ allowed_hosts: [] });
  assert.deepEqual(loadSettings(box.dataDir).allowed_hosts, []);
});

test('4: consent must name the address', async t => {
  const box = cli(t);      // the real Gemini address, which is never contacted without --test
  for (const consent of [undefined, { send_chat_to: '' }, { send_chat_to: 'https://other.example' }]) {
    const { code, json } = await box.run(gemini({ consent }), ...(consent ? ['--test'] : []));
    assert.deepEqual([code, json.error, json.address], [4, 'consent', 'https://generativelanguage.googleapis.com']);
  }
  assert.deepEqual([...allFiles(box.dataDir), ...allFiles(box.secretsDir)], []);
  assert.equal((await box.run(gemini({ consent: { send_chat_to: 'https://generativelanguage.googleapis.com' } }))).code, 0);
  assert.equal((await box.run({ persona_name: '新名' })).code, 0, 'the same address does not have to be agreed to again');
});

test('3: a failed test writes nothing and says which interface failed', async t => {
  const box = cli(t, await fakeModel(t, { compat: 'unknown-model' }));
  const { code, json } = await box.run(gemini(), '--test');
  assert.deepEqual([code, json.error, json.test.parts.map(part => [part.id, part.ok])], [3, 'test_failed', [['gemini-native', true], ['gemini', false]]]);
  assert.deepEqual([...allFiles(box.dataDir), ...allFiles(box.secretsDir)], []);
});

test('--test with refused web search: set up without it, and the result says why', async t => {
  const box = cli(t, await fakeModel(t, { search: 403 }));
  const { code, json } = await box.run(gemini({ web_search: true }), '--test');
  assert.equal(code, 0);
  assert.deepEqual([json.web_search.requested, json.web_search.enabled], [true, false]);
  assert.match(json.web_search.reason, /联网搜索/);
  assert.equal(loadSettings(box.dataDir).web_search, false);
});

test('only what the configuration names is changed; the key stays', async t => {
  const fake = await fakeModel(t), box = cli(t, fake);
  await box.run(gemini({ diary: false, access_token_env: 'PAGE_TOKEN' }));
  const before = loadSettings(box.dataDir), config = JSON.parse(readFileSync(join(box.dataDir, 'inference.json'), 'utf8'));
  const { code, json } = await box.run({ web_search: true }, '--test');
  assert.deepEqual([code, json.web_search], [0, { requested: true, enabled: true }]);
  assert.ok(fake.requests.some(request => request.body.tools));
  assert.deepEqual(loadSettings(box.dataDir), { ...before, web_search: true });
  const after = JSON.parse(readFileSync(join(box.dataDir, 'inference.json'), 'utf8'));
  assert.deepEqual(after.endpoints['gemini-native'].experimental_tools, ['google_search']);
  delete after.endpoints['gemini-native'].experimental_tools;
  assert.deepEqual(after, config);
  assert.equal(readFileSync(join(box.secretsDir, 'api-key'), 'utf8'), KEY);
  assert.equal(readFileSync(join(box.secretsDir, 'access-token'), 'utf8'), TOKEN);
  await box.run({ web_search: false });
  assert.deepEqual(JSON.parse(readFileSync(join(box.dataDir, 'inference.json'), 'utf8')), config);
});

test('--test alone looks at the present setup and changes nothing', async t => {
  const fake = await fakeModel(t), box = cli(t, fake);
  assert.equal((await box.run(null, '--test')).code, 2, 'nothing set up yet');
  await box.run(gemini({ web_search: true }));
  const before = readFileSync(join(box.dataDir, 'inference.json'), 'utf8');
  assert.equal((await box.run(null, '--test')).code, 0);
  fake.state.search = 403;
  const refused = await box.run(null, '--test');
  assert.deepEqual([refused.code, refused.json.test.web_search.usable], [3, false]);
  assert.equal(readFileSync(join(box.dataDir, 'inference.json'), 'utf8'), before);
});

test('--reopen keeps everything but the finished mark', async t => {
  const box = cli(t, await fakeModel(t));
  await box.run(gemini());
  const before = loadSettings(box.dataDir);
  assert.equal((await box.run(null, '--reopen')).code, 0);
  assert.deepEqual(loadSettings(box.dataDir), { ...before, setup_complete: false });
});

// Every way a file by hand can go wrong: what is written, and what the message has to name.
const DAMAGED = [
  ['inference.json', () => '{\n  "schema_version": 1,\n  "endpoints": oops\n}', /inference\.json 不是合法 JSON，第 3 行附近/],
  ['inference.json', text => text.slice(0, 200), /inference\.json 不是合法 JSON，文件好像没有写完整/],
  ['inference.json', text => text.replace('"schema_version": 1,', '"schema_version": 1'), /inference\.json 不是合法 JSON，第 3 行附近/],
  ['inference.json', text => { const config = JSON.parse(text); config.endpoints.custom.structured = 'xml'; return JSON.stringify(config); }, /endpoints\.custom\.structured/],
  ['inference.json', text => { const config = JSON.parse(text); config.endpoints.custom[KEY] = 1; config.endpoints.custom['another-secret-0123456789abc'] = 1; return JSON.stringify(config); }, /endpoints\.custom\.\[已隐去\]/],
  ['model-profile.json', () => '{ "id": "custom", ', /model-profile\.json 不是合法 JSON/],
  ['model-profile.json', text => { const profile = JSON.parse(text); profile.context_window_tokens = 'many'; return JSON.stringify(profile); }, /^现在的模型服务配置有问题：model-profile\.json context_window_tokens/]
];

test('a damaged service configuration: which file, which item and what to do; a complete new service replaces it', async t => {
  const fake = await fakeModel(t), box = cli(t, fake);
  const own = { type: 'custom', base_url: fake.custom, model: 'm', api_key_env: 'MODEL_KEY' };
  for (const [file, damage, expected] of DAMAGED) {
    assert.equal((await box.run(gemini({ service: own }))).code, 0);
    const path = join(box.dataDir, file), settings = loadSettings(box.dataDir), damaged = damage(readFileSync(path, 'utf8'));
    writeFileSync(path, damaged);
    for (const [config, more] of [[{ persona_name: '新名' }, []], [{ web_search: false }, ['--test']], [null, ['--test']]]) {
      const { code, json, out } = await box.run(config, ...more);
      assert.equal(code, 2);
      assert.match(json.fields.service, expected);
      assert.match(json.fields.service, /改好这个文件，也可以重新填写模型服务/);
      assert.equal(out.includes('another-secret'), false);
    }
    assert.equal(readFileSync(path, 'utf8'), damaged, 'nothing is touched until there is something to replace it');
    // The rest of the setup is not affected.
    assert.equal((await box.run({ service: file === 'inference.json' ? own : { type: 'gemini', api_key_env: 'MODEL_KEY' } }, '--test')).code, 0);
    assert.deepEqual(loadSettings(box.dataDir), settings);
    assert.equal((await box.run(null, '--test')).code, 0);
  }
});

test('with a damaged configuration the stored key is not assumed to belong to the new address', async t => {
  const box = cli(t);         // the real address; without --test nothing is sent to it
  const consent = { send_chat_to: 'https://generativelanguage.googleapis.com' };
  assert.equal((await box.run(gemini({ consent }))).code, 0);
  writeFileSync(join(box.dataDir, 'inference.json'), '{');
  const refused = await box.run({ service: { type: 'gemini' }, consent });
  assert.equal(refused.code, 2);
  assert.match(refused.json.fields.api_key, /请重新填写密钥/);
  assert.equal(readFileSync(join(box.secretsDir, 'api-key'), 'utf8'), KEY);
  assert.equal((await box.run({ service: { type: 'gemini', api_key_env: 'MODEL_KEY' }, consent })).code, 0);
});

test('damaged settings.json: the missing values are asked for, not replaced by defaults', async t => {
  const box = cli(t, await fakeModel(t));
  await box.run(gemini());
  writeFileSync(join(box.dataDir, 'settings.json'), '{\n "persona_name": ');
  const { code, json } = await box.run({ web_search: true });
  assert.equal(code, 2);
  assert.deepEqual(Object.keys(json.fields).sort(), ['access_token', 'persona_name', 'timezone'], 'nor can it be told whether there was a token');
  assert.match(json.fields.persona_name, /settings\.json 不是合法的 JSON.*重新填一遍/);
  assert.match((await box.run(null, '--reopen')).json.fields.settings, /settings\.json/);
  assert.equal((await box.run({ persona_name: '小测', timezone: 'Asia/Shanghai', access_token: null })).code, 0);
  assert.equal(loadSettings(box.dataDir).setup_complete, true);
});

test('on a shared machine: what the programs create is for their own user only', { skip: process.platform === 'win32' && 'Windows has no such permissions' }, async t => {
  const box = cli(t, await fakeModel(t)), fake = await fakeModel(t), [web, api] = await testPorts(2);
  const env = { ...process.env, ...box.env, OPENICE_PORT: String(web), OPENICE_API_PORT: String(api) };
  const mode = path => statSync(path).mode & 0o777;
  writeFileSync(join(box.root, 'face.png'), PNG);
  writeFileSync(join(box.root, 'setup.json'), JSON.stringify(gemini({ avatar_file: 'face.png', service: { type: 'custom', base_url: fake.custom, model: 'm', api_key_env: 'MODEL_KEY' } })));
  const code = await new Promise(resolve => execFile(process.execPath, [SCRIPT, '--config', join(box.root, 'setup.json')], { env }, error => resolve(error ? error.code : 0)));
  assert.equal(code, 0);
  assert.deepEqual([mode(box.dataDir), mode(box.secretsDir)], [0o700, 0o700]);

  const run = async () => {
    let output = '';
    const child = spawn(process.execPath, [SERVER], { env }), ended = new Promise(resolve => child.once('exit', resolve));
    child.stdout.on('data', text => { output += text; });
    child.stderr.on('data', text => { output += text; });
    try {
      for (let i = 0; !output.includes('可以聊天了'); i++) {
        assert.ok(i < 200 && child.exitCode === null, output);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      for (const dir of [box.dataDir, box.secretsDir]) for (const path of allFiles(dir)) assert.equal(mode(path) & 0o077, 0, path);
      assert.ok(allFiles(box.dataDir).some(path => path.endsWith('.db')));
    } finally { child.kill(); await ended; }
    return output;
  };
  assert.doesNotMatch(await run(), /chmod/);
  chmodSync(box.dataDir, 0o755);
  assert.match(await run(), /提醒：.*data 的权限是 755.*聊天记录.*chmod 700/);
  assert.equal(mode(box.dataDir), 0o755, 'a directory that is there already keeps its permissions');
});

test('as a program: help, the example file, and 1 for what is nobody\'s mistake', async t => {
  const box = cli(t);
  const start = (args, env = {}) => new Promise(resolve => execFile(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...box.env, ...env } },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  // Copied to the program's folder and used there, with the key where the example says it is.
  const copy = join(box.root, 'setup.json');
  mkdirSync(box.secretsDir, { recursive: true });
  writeFileSync(copy, readFileSync(EXAMPLE));
  writeFileSync(join(box.secretsDir, 'api-key'), KEY);
  const [help, nothing, example, inside] = await Promise.all([start(['--help']), start([]), start(['--config', copy]),
    start(['--reopen'], { OPENICE_SECRETS_DIR: join(box.dataDir, 'secrets') })]);
  assert.equal(help.code, 0);
  for (const word of ['--config', '--test', '--reopen', 'web_search', 'neglect', 'send_chat_to', 'OPENICE_PORT', 'OPENICE_API_PORT', '退出码']) assert.ok(help.stdout.includes(word), word);
  assert.equal(nothing.code, 2);
  assert.equal(example.code, 2, 'the example has to be filled in first');
  assert.deepEqual(Object.keys(JSON.parse(example.stdout).fields).sort(), ['persona_name', 'timezone']);
  const { web_search, neglect } = JSON.parse(readFileSync(EXAMPLE, 'utf8'));
  assert.deepEqual([web_search, neglect], [false, false]);
  assert.equal(inside.code, 1);
});
