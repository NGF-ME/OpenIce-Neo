// From what the user entered to files on disk. The setup page and scripts/setup.mjs both come through
// here, so they check the same things and write the same way.
//
// Input (every field may be left out when an earlier setup exists; it then stays as it is):
//   service       { type: 'gemini', model, api_key } or
//                 { type: 'custom', base_url, model, context_tokens, lan, api_key, structured, reasoning_reserve_tokens }
//   persona_name, timezone, web_search, diary
//   neglect       only until setup has been finished once; after that no other value is accepted
//   avatar        null for the built-in one, or a Buffer
//   access_token  a new token, or null to use none; left out on the first setup also means none
//   allowed_hosts domain names the pages may be opened under
//   consent       the address the user agreed to send chats to
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readLockedChoices } from '../database.mjs';
import { loadInferenceConfig, loadProfiles } from '../inference-config.mjs';
import { assertInferenceTrust, classifyAddress, confirmTrust, endpointOrigin, endpointRoles, isLoopback, loadInferenceTrust,
  trustStatus } from '../inference-trust.mjs';
import { DEFAULT_AVATAR, builtInAvatar } from '../persona.mjs';
import { ACCESS_TOKEN_FILE, API_KEY_FILE, STAGING_PREFIX, SettingsError, assertSeparateDirs, commitFiles, defaultSettings, loadSettings,
  makePrivateDir, readSecret, validateAccessToken, validateAllowedHosts, validateApiKey, validateAvatar, validateName, validateTimezone } from '../settings.mjs';
import { buildInference, canSearch, describeInference, displayOrigin, normalizeService, originOf, withWebSearch } from './service-config.mjs';
import { testCustom, testInference } from './probe.mjs';

export class SetupInvalid extends Error {
  constructor(fields) { super(Object.values(fields)[0] ?? '设置不完整'); this.name = 'SetupInvalid'; this.fields = fields; }
}
export class ConsentMissing extends Error {
  constructor(origin) { super(`还没有同意把聊天内容发送到 ${origin}`); this.name = 'ConsentMissing'; this.origin = origin; }
}
export class TestFailed extends Error {
  constructor(result) { super('连接测试没有通过'); this.name = 'TestFailed'; this.result = result; }
}

// What it means to have no access token. Not only the listening address counts: with a domain name, something
// in front of this server passes requests on.
export function noPasswordRisk(host, domains = []) {
  return isLoopback(host) && !domains.length
    ? '没有访问口令：这台电脑上的其他用户和程序都能看到你们的聊天。'
    : '没有访问口令：能连到这个地址的人都能看聊天、冒充你说话、查看记忆。只有前面已经有别的保护时（例如 VPN、Cloudflare Zero Trust、带登录的反向代理），才建议不设。';
}

// Where a JSON file stops making sense, as a line number. The parser's own words quote the file, and there
// may be a key in it, so they are not used. They do not always give the position either: it is the shortest
// beginning of the file that is wrong for another reason than being cut off.
function brokenAt(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return ''; }
  const wrong = length => {
    try { JSON.parse(text.slice(0, length)); return false; }
    catch ({ message }) { return !/end of JSON|Unterminated string/.test(message) && !(Number(/at position (\d+)/.exec(message)?.[1]) >= length); }
  };
  try { JSON.parse(text); return ''; } catch { /* find out where */ }
  if (!wrong(text.length)) return '，文件好像没有写完整';
  let fine = 0, bad = text.length;
  while (bad - fine > 1) { const middle = (fine + bad) >> 1; if (wrong(middle)) bad = middle; else fine = middle; }
  return `，第 ${text.slice(0, bad - 1).split('\n').length} 行附近`;
}
// Says which file and which item is wrong, and what to do about it. Values are never part of these
// messages, but the names of unknown items are, and someone may have pasted a key as a name.
function explain(error, dataDir, secrets) {
  let text = error.message.replace(/^inference\.json profiles\.custom\b\.?/, 'model-profile.json ');
  const [file] = /^[\w-]+\.json/.exec(text) ?? [];
  if (file) text += brokenAt(join(dataDir, file));
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[已隐去]');
  return text.replace(/[\w+/=-]{25,}/g, '[已隐去]');
}

// What is on disk now. Damaged files count as "nothing usable", they must not keep setup from opening:
//   settings_problem, service_problem   what is wrong with settings.json, and with the service's files
//   neglect_locked   true or false once that has been decided for good, else null; undefined: nobody can tell
//   password   'on', 'off', or 'lost': there should be a token, or nobody can tell, but there is none
export function readCurrent({ dataDir, secretsDir }, host = '127.0.0.1') {
  const current = { settings: defaultSettings(), config: null, profiles: null, api_key: null, access_token: null, problems: [], settings_problem: null, service_problem: null };
  const attempt = (action, fallback = null, field = null) => {
    try { return action(); }
    catch (error) {
      const problem = explain(error, dataDir, [current.api_key, current.access_token]);
      current.problems.push(problem);
      if (field) current[field] = problem;
      return fallback;
    }
  };
  current.api_key = attempt(() => readSecret(secretsDir, API_KEY_FILE));
  current.access_token = attempt(() => readSecret(secretsDir, ACCESS_TOKEN_FILE));
  current.settings = attempt(() => loadSettings(dataDir), defaultSettings(), 'settings_problem');
  if (current.settings.avatar && !existsSync(join(dataDir, current.settings.avatar))) current.settings.avatar = null;
  if (existsSync(join(dataDir, 'inference.json'))) {
    attempt(() => {
      const profiles = loadProfiles(dataDir);
      current.config = loadInferenceConfig({ dataDir, profiles });
      current.profiles = profiles;
    }, null, 'service_problem');
  }
  current.neglect_locked = attempt(() => lockedNeglect(dataDir, current.settings), undefined);
  current.password = passwordState(current, existsSync(join(secretsDir, ACCESS_TOKEN_FILE)), host);
  if (current.settings_problem) current.settings_problem += '。可以改好这个文件，也可以把名字、时区等各项重新填一遍，它会被新的设置换掉';
  if (current.service_problem) current.service_problem += '。可以改好这个文件，也可以重新填写模型服务（连同密钥），它会被新的设置换掉';
  return current;
}

// The choice that can no longer be changed, or null while there is none. What the database says counts, whatever
// has become of settings.json. Without a database it is what an earlier setup wrote: "setup_complete" is taken
// back when the page is opened again, but the name stays.
function lockedNeglect(dataDir, settings) {
  const recorded = readLockedChoices(dataDir)?.neglect;
  if (typeof recorded === 'boolean') return recorded;
  return settings.setup_complete || settings.persona_name !== '' ? settings.neglect : null;
}

function passwordState({ settings, settings_problem: damaged, access_token: token }, fileExists, host) {
  if (settings.access_password === false) return 'off';
  if (token) return 'on';
  if (settings.access_password || fileExists || damaged) return 'lost';
  // Not decided: either there was no setup yet, or it is from before this was written down. In that case
  // only a server for this machine alone could be without a token.
  return settings.persona_name === '' || isLoopback(host) ? 'off' : 'lost';
}

const origins = config => new Set(Object.values(config?.endpoints ?? {}).map(ep => endpointOrigin(ep.base_url)));

// Which key goes with this service. A stored key is only ever used for the address it was entered for.
function chooseKey(service, entered, current) {
  if (entered !== undefined && entered !== null && entered !== '') return validateApiKey(entered);
  if (current.api_key && origins(current.config).has(originOf(service))) return current.api_key;
  // Whose key it is can only be told from the configuration.
  if (current.api_key && current.service_problem && !isLoopback(new URL(service.base_url).hostname)) {
    throw new SettingsError('api_key', '现在的模型服务配置读不出来，没法确认已保存的密钥属于哪个地址，请重新填写密钥');
  }
  if (service.type === 'gemini') throw new SettingsError('api_key', '请填入从 Google 获取的密钥');
  return null;
}

const keyReader = current => ep => {
  if (ep.api_key_env) return process.env[ep.api_key_env]?.trim() || null;
  if (!ep.api_key_file) return null;
  try { return readFileSync(ep.api_key_file, 'utf8').trim() || null; } catch { return current.api_key; }
};

function collect() {
  const fields = {};
  return { fields, take(action) {
    try { return action(); }
    catch (error) { if (!(error instanceof SettingsError)) throw error; fields[error.field] ??= error.message; return undefined; }
  } };
}
const flag = (field, value, fallback) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new SettingsError(field, `${field} 只能是 true 或 false`);
  return value;
};

// Remembers the last test, so that finishing setup does not have to send the same requests again.
export function createTester(options = {}) {
  let last = null;
  const print = (kind, value, key) => createHash('sha256').update(JSON.stringify([kind, value, key])).digest('hex');
  const run = async (id, action) => {
    if (last?.id === id && last.result.ok) return last.result;
    const result = await action();
    last = { id, result };
    return result;
  };
  return {
    custom: (service, key) => run(print('custom', service, key), () => testCustom(service, key, options)),
    config: (config, keyOf) => run(print('config', config, Object.values(config.endpoints).map(keyOf)), () => testInference(config, keyOf, options))
  };
}

// The model service part: which configuration results, and with which key.
function planService(input, dirs, current, { geminiBaseUrl }) {
  const keyFile = join(resolve(dirs.secretsDir), API_KEY_FILE);
  const known = current.settings.web_search && current.config !== null && canSearch(current.config);
  const search = flag('web_search', input.web_search, known);
  if (input.service === undefined || input.service === null) {
    if (!current.config) throw new SettingsError('service', current.service_problem ? `现在的模型服务配置有问题：${current.service_problem}` : '请选择模型服务');
    if (search && !canSearch(current.config)) throw new SettingsError('web_search', '联网搜索只能和 Gemini 原生接口一起用，现在的模型服务不支持');
    const config = withWebSearch(current.config, search);
    return { kept: true, search, keyOf: keyReader(current), build: enabled => ({ config: withWebSearch(config, enabled), profile: undefined }) };
  }
  const service = normalizeService(input.service, { geminiBaseUrl });
  if (service.type === 'custom' && input.web_search === true) throw new SettingsError('web_search', '联网搜索只能和 Gemini 原生接口一起用，自定义服务不支持');
  const key = chooseKey(service, input.service.api_key, current);
  return { kept: false, service, key, search: service.type === 'gemini' && search, keyOf: () => key,
    build: (enabled, found = {}) => buildInference({ ...service, ...found }, { webSearch: enabled, keyFile: key ? keyFile : null }) };
}

async function runTest(plan, tester) {
  if (!plan.kept && plan.service.type === 'custom') {
    const result = await tester.custom(plan.service, plan.key);
    if (!result.ok) return { result };
    const { base_url: baseUrl, structured, reasoning_reserve_tokens: reserve } = result.detected;
    return { result, found: { base_url: baseUrl, structured: plan.service.structured ?? structured,
      reasoning_reserve_tokens: plan.service.reasoning_reserve_tokens ?? reserve } };
  }
  const result = await tester.config(plan.build(plan.search).config, plan.keyOf);
  return { result, found: {}, searchRejected: result.web_search.requested && !result.web_search.enabled };
}

// "Test the connection" on its own: only the service part has to be filled in.
export async function testSetup(input, dirs, { tester = createTester(), geminiBaseUrl } = {}) {
  const current = readCurrent(dirs), { fields, take } = collect();
  const plan = take(() => planService(input, dirs, current, { geminiBaseUrl }));
  if (!plan) throw new SetupInvalid(fields);
  return (await runTest(plan, tester)).result;
}

// Checks everything, asks the service when wanted, and only then writes. Answers the commit: the caller
// calls finish() once the new configuration is known to work, or rollback() to get the old one back.
//   test: 'require' (a failed test stops here) or 'skip'
//   domain: the name the setup page was opened under, which is then allowed from now on
export async function applySetup(input, dirs, { host = '127.0.0.1', test = 'require', tester = createTester(), geminiBaseUrl,
  domain = null, now = () => new Date(), io } = {}) {
  assertSeparateDirs(dirs.dataDir, dirs.secretsDir);
  const current = readCurrent(dirs, host), { fields, take } = collect();
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SetupInvalid({ service: '设置的内容不正确' });

  const plan = take(() => planService(input, dirs, current, { geminiBaseUrl }));
  // With damaged settings the earlier values are unknown; better to say so than to fall back to defaults.
  const kept = (field, check) => take(() => {
    if (input[field] === undefined && current.settings_problem) throw new SettingsError(field, `原来的值读不出来：${current.settings_problem}`);
    return check(input[field] ?? current.settings[field]);
  });
  const name = kept('persona_name', validateName);
  const timezone = kept('timezone', validateTimezone);
  const diary = take(() => flag('diary', input.diary, current.settings.diary));
  const neglect = take(() => {
    if (current.neglect_locked === undefined) throw new SettingsError('neglect', '聊天数据库读不出来，没法确认冷落机制原来的选择。请先从备份恢复数据库');
    const chosen = flag('neglect', input.neglect, current.neglect_locked ?? current.settings.neglect);
    if (current.neglect_locked !== null && chosen !== current.neglect_locked) throw new SettingsError('neglect', `冷落机制在完成设置后不能更改，现在是“${current.neglect_locked ? '开' : '关'}”`);
    return chosen;
  });
  const avatar = take(() => {
    if (input.avatar === undefined) return { path: current.settings.avatar };
    if (input.avatar === null) return { path: null };
    const type = validateAvatar(input.avatar);
    return { path: `avatar/${createHash('sha256').update(input.avatar).digest('hex').slice(0, 16)}.${type}`, bytes: input.avatar };
  });
  const token = take(() => {
    if (input.access_token === null) return null;
    if (input.access_token !== undefined) return validateAccessToken(input.access_token);
    if (current.password === 'lost') throw new SettingsError('access_token', '原来的访问口令读不出来。请重新设一个，或者明确选择不设');
    return current.password === 'on' ? current.access_token : null;
  });
  const hosts = take(() => validateAllowedHosts([...validateAllowedHosts(input.allowed_hosts ?? current.settings.allowed_hosts), ...(domain ? [domain] : [])]));
  if (Object.keys(fields).length) throw new SetupInvalid(fields);

  // The address is settled before anything is sent to it, except a test, which carries no chat.
  const staged = (config, profile) => stage(dirs, current, plan, config, profile, input.consent, now);
  const draft = plan.build(plan.search);
  staged(draft.config, draft.profile);

  let result = null, final = draft, search = plan.search;
  if (test === 'require') {
    const tested = await runTest(plan, tester);
    result = tested.result;
    if (!result.ok) throw new TestFailed(result);
    if (tested.searchRejected) search = false;
    final = plan.build(search, tested.found);
  }
  const files = staged(final.config, final.profile);

  const entries = [];
  if (!plan.kept) entries.push({ root: 'secrets', path: API_KEY_FILE, content: plan.key });
  entries.push({ root: 'secrets', path: ACCESS_TOKEN_FILE, content: token });
  if (avatar.bytes) entries.push({ root: 'data', path: avatar.path, content: avatar.bytes });
  entries.push(...files);
  const settings = { schema_version: 1, setup_complete: true, persona_name: name, timezone, avatar: avatar.path, web_search: search, diary, neglect,
    access_password: token !== null, allowed_hosts: hosts };
  const commit = commitFiles(dirs, entries, settings, io);
  return { ...commit, settings, test: result, origins: [...origins(final.config)],
    no_password_risk: token === null ? noPasswordRisk(host, hosts) : null };
}

// Writes the inference files into a scratch directory and reads them back through the app's own checks,
// so what is put in place later is known to be accepted at start.
function stage(dirs, current, plan, config, profile, consent, now) {
  makePrivateDir(dirs.dataDir);
  const dir = mkdtempSync(join(dirs.dataDir, STAGING_PREFIX));
  const put = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n');
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null;
  try {
    put('inference.json', config);
    if (profile) put('model-profile.json', profile);
    else if (profile === undefined && existsSync(join(dirs.dataDir, 'model-profile.json'))) {
      writeFileSync(join(dir, 'model-profile.json'), readFileSync(join(dirs.dataDir, 'model-profile.json')));
    }
    const profiles = loadProfiles(dir), checked = loadInferenceConfig({ dataDir: dir, profiles });
    trustOrAsk(dirs, dir, checked, profiles, consent, now);
    assertInferenceTrust(checked, loadInferenceTrust(dir), profiles);
    return ['inference.json', 'model-profile.json', 'inference-trust.json'].map(name => ({ root: 'data', path: name, content: read(name) }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Consent given earlier still counts for the same address and the same uses; anything new needs it again.
function trustOrAsk(dirs, dir, config, profiles, consent, now) {
  let earlier = null;
  try { earlier = loadInferenceTrust(dirs.dataDir); } catch { /* a damaged record is no consent */ }
  const agreed = consentOrigin(consent);
  const kept = [];
  for (const id of Object.keys(config.endpoints)) {
    const ep = config.endpoints[id];
    if (classifyAddress(ep.base_url, ep.network) === 'local') continue;
    const status = trustStatus(config, id, earlier, profiles);
    if (status.trusted) { kept.push(...earlier.records.filter(record => record.endpoint === id && record.origin === endpointOrigin(ep.base_url))); continue; }
    if (agreed !== endpointOrigin(ep.base_url)) throw new ConsentMissing(displayOrigin(ep.base_url));
  }
  if (kept.length) writeFileSync(join(dir, 'inference-trust.json'), JSON.stringify({ schema_version: 1, records: kept }, null, 2) + '\n');
  for (const id of Object.keys(config.endpoints)) {
    const ep = config.endpoints[id];
    if (classifyAddress(ep.base_url, ep.network) === 'local' || trustStatus(config, id, kept.length ? loadInferenceTrust(dir) : null, profiles).trusted) continue;
    confirmTrust(dir, config, { endpoint: id, roles: endpointRoles(config, id), modalities: [...(ep.input_modalities ?? [])], memoryMode: 'context', now: now() });
  }
}
function consentOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try { return endpointOrigin(value.trim()); } catch { return null; }
}

// What the form has to know about a name: whether to ask for a picture, and which one is there without.
export function describeName(name, publicDir) {
  const picture = builtInAvatar(name, publicDir);
  return { persona_name: name, asks_for_avatar: picture === DEFAULT_AVATAR, built_in_avatar: '/' + picture };
}
// The file that /avatar shows with these settings.
export function avatarFile({ avatar, persona_name: name }, { dataDir }, publicDir) {
  const own = avatar && join(dataDir, avatar);
  return own && existsSync(own) ? own : join(publicDir, builtInAvatar(name, publicDir));
}

// For the form: what is set now, without any secret.
export function describeCurrent(dirs, { publicDir, host = '127.0.0.1', domain = null, geminiBaseUrl } = {}) {
  const current = readCurrent(dirs, host), { settings, config } = current;
  let service = null, trusted = [];
  if (config) {
    service = { ...describeInference(config, current.profiles, { geminiBaseUrl }), addresses: [...new Set(Object.values(config.endpoints).map(ep => displayOrigin(ep.base_url)))],
      can_search: canSearch(config), web_search: settings.web_search && canSearch(config), has_key: Boolean(current.api_key) };
    try {
      const trust = loadInferenceTrust(dirs.dataDir);
      trusted = Object.keys(config.endpoints).filter(id => trustStatus(config, id, trust, current.profiles).trusted).map(id => displayOrigin(config.endpoints[id].base_url));
    } catch { /* shown as not agreed */ }
  }
  return { service, service_problem: current.service_problem, settings_problem: current.settings_problem, agreed: [...new Set(trusted)], ...describeName(settings.persona_name, publicDir), timezone: settings.timezone, diary: settings.diary,
    neglect: current.neglect_locked ?? settings.neglect, neglect_locked: current.neglect_locked !== null,
    has_avatar: Boolean(settings.avatar), password: current.password, no_password_risk: noPasswordRisk(host, [...settings.allowed_hosts, ...(domain ? [domain] : [])]),
    local_only: isLoopback(host), new_domain: domain && !settings.allowed_hosts.includes(domain) ? domain : null, can_resume: canResume(dirs, { host, domain }) };
}

// Whether the files on disk are a complete, usable setup (opened again, but nothing changed yet).
export function canResume(dirs, { host = '127.0.0.1', domain = null } = {}) {
  const current = readCurrent(dirs, host);
  if (current.problems.length || !current.config || !current.settings.persona_name || !current.settings.timezone) return false;
  if (current.password === 'lost') return false;
  // Without a token the app would refuse this name; it has to be shown and saved first.
  if (current.password === 'off' && domain && !current.settings.allowed_hosts.includes(domain)) return false;
  try { assertInferenceTrust(current.config, loadInferenceTrust(dirs.dataDir), current.profiles); return true; } catch { return false; }
}
