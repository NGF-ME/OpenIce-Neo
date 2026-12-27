// Setup from the command line, for scripts and agents. Same checks and same writing as the setup page.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConsentMissing, SetupInvalid, TestFailed, applySetup, createTester, readCurrent } from '../src/setup/apply.mjs';
import { DEFAULT_CONTEXT_TOKENS, GEMINI, MIN_CONTEXT_TOKENS } from '../src/setup/service-config.mjs';
import { testInference } from '../src/setup/probe.mjs';
import { AVATAR_MAX_BYTES, SettingsError, assertSeparateDirs, createPrivately, loadSettings, saveSettings } from '../src/settings.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const EXIT = Object.freeze({ ok: 0, other: 1, invalid: 2, test: 3, consent: 4 });

const HELP = `用法：
  node scripts/setup.mjs --config <文件.json>          检查并写入设置
  node scripts/setup.mjs --config <文件.json> --test   先真的连一次模型服务，通过了才写入
  node scripts/setup.mjs --test                        只测试现在的设置，不改任何东西
  node scripts/setup.mjs --reopen                      重新打开网页上的设置页（聊天记录保留）
  node scripts/setup.mjs --help                        显示这份说明

配置文件（示例：examples/setup.example.json）：
  service.type            "gemini"（推荐）或 "custom"（自己的 OpenAI 兼容接口）
  service.model           模型名。gemini 默认 ${GEMINI.model}
  service.api_key_env     存放密钥的环境变量名
  service.api_key_file    存放密钥的文件，和 api_key_env 二选一。相对路径从配置文件所在的目录算起
  service.base_url        仅 custom：API 地址，大多以 /v1 结尾
  service.context_tokens  仅 custom：上下文长度，默认 ${DEFAULT_CONTEXT_TOKENS}，最少 ${MIN_CONTEXT_TOKENS}
  service.lan             仅 custom：地址是局域网里的另一台机器时填 true（允许用 http）
  service.structured      仅 custom，可不填：json_schema、json_object 或 none。加 --test 会自动选
  service.reasoning_reserve_tokens  仅 custom，可不填：给模型思考预留的长度。加 --test 会自动选
  persona_name            给 AI 起的名字，1 到 20 个字，必填，没有默认值
  timezone                时区名称，例如 Asia/Shanghai，必填
  consent.send_chat_to    同意把聊天、记忆、日记和上传的图片发送到的地址，例如
                          "https://generativelanguage.googleapis.com"。要和模型服务的地址一致。
                          必须由使用者本人决定，Agent 不要代为填写。服务在本机时不需要
  web_search              联网搜索（测试功能），默认 false。要打开就写 true，只能和 gemini 一起用。
                          按 Google 的条款它属于付费服务，免费密钥可能用不了；超出免费额度后按
                          次收费，以 Google 定价页为准。加 --test 时如果被拒绝，会自动关掉并说明原因
  diary                   每天写日记，默认 true
  neglect                 冷落机制，默认 false。打开后，使用者很久不来或不回消息，可能影响她的心情和
                          关系；没有时间天天聊天的话，建议不开。第一次设置时决定，完成后不能再改：
                          以后不写或写原来的值都可以，写别的值算配置有错（退出码 2）
  avatar_file             头像图片（PNG、JPG、WebP，不超过 2 MB）；null 表示用自带的
  access_token_env        存放网页访问口令的环境变量名（或 access_token_file）；access_token 写 null 表示不设。
                          第一次设置时不写，也表示不设；以后不写表示沿用原来的。不设也能完成，但结果的
                          warnings 里会有 no_access_password，请把那句话告诉使用者
  allowed_hosts           没有访问口令时，还可以用哪些域名打开网页，例如 ["chat.example.com"]。默认没有。
                          localhost、IP 地址、不带点的主机名和 .local 不用写。不能用通配符

已经设置过以后，配置文件里可以只写要改的那几项，其余保持不变，密钥也沿用。例如只打开联网搜索：
  { "web_search": true }
服务正在运行时，几秒内会自动换用新的设置。

密钥和口令只从环境变量或文件读取，不能写在配置文件或命令行里。
使用 Gemini 免费额度时，Google 会用提交的内容和生成的回复改进产品，可能有人工审阅；启用计费的项目不会。
不要用免费密钥聊敏感内容。条款：${GEMINI.terms_url}

目录和监听地址用环境变量改，要和启动服务时的一致：OPENICE_DATA_DIR、OPENICE_SECRETS_DIR、OPENICE_HOST。
端口只在启动服务时起作用：OPENICE_PORT（网页，默认 3000）、OPENICE_API_PORT（API，默认 3001），两个不能相同。

结果以 JSON 打印在标准输出。退出码：
  0 成功    1 其他错误    2 配置有错    3 连接测试没有通过    4 缺少同意
`;

const TOP = ['service', 'persona_name', 'timezone', 'consent', 'web_search', 'diary', 'neglect', 'avatar_file', 'access_token', 'access_token_env', 'access_token_file', 'allowed_hosts'];
const SERVICE = ['type', 'model', 'api_key_env', 'api_key_file', 'base_url', 'context_tokens', 'lan', 'structured', 'reasoning_reserve_tokens'];
const GEMINI_ONLY = ['type', 'model', 'api_key_env', 'api_key_file'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (field, message) => new SetupInvalid({ [field]: message });

function onlyKnown(value, known, prefix = '') {
  const fields = {};
  for (const key of Object.keys(value)) if (!known.includes(key)) fields[prefix + key] = '没有这一项，请检查拼写（--help 列出了所有项）';
  if (Object.keys(fields).length) throw new SetupInvalid(fields);
}

// Answers undefined when neither place is named.
function secretFrom(source, name, field, { env, folder }) {
  const variable = source[`${name}_env`], file = source[`${name}_file`];
  if (variable !== undefined && file !== undefined) throw invalid(field, `${name}_env 和 ${name}_file 只能写一个`);
  if (variable !== undefined) {
    if (typeof variable !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw invalid(field, `${name}_env 要填环境变量的名字，不是密钥本身`);
    // The name is not repeated: a key pasted here by mistake can look like a variable name.
    if (!env[variable]?.trim()) throw invalid(field, `${name}_env 指定的环境变量没有值`);
    return env[variable].trim();
  }
  if (file !== undefined) {
    if (typeof file !== 'string' || !file) throw invalid(field, `${name}_file 要填文件路径`);
    let text;
    try { text = readFileSync(resolve(folder, file), 'utf8').trim(); } catch { throw invalid(field, `读不到 ${name}_file 指定的文件`); }
    if (!text) throw invalid(field, `${name}_file 指定的文件是空的`);
    return text;
  }
  return undefined;
}

export function readConfigFile(path, env) {
  let config;
  try { config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { throw invalid('config', error instanceof SyntaxError ? '配置文件不是合法的 JSON' : '读不到配置文件'); }
  if (!isObject(config)) throw invalid('config', '配置文件的内容应该是一个对象');
  if (isObject(config.service) && Object.hasOwn(config.service, 'api_key')) throw invalid('service.api_key', '密钥不能写在配置文件里，请改用 api_key_env 或 api_key_file');
  onlyKnown(config, TOP);
  const where = { env, folder: dirname(resolve(path)) }, input = {};
  if (config.service !== undefined) {
    if (!isObject(config.service)) throw invalid('service', 'service 应该是一个对象');
    onlyKnown(config.service, config.service.type === 'gemini' ? GEMINI_ONLY : SERVICE, 'service.');
    const { api_key_env, api_key_file, ...service } = config.service;
    const key = secretFrom(config.service, 'api_key', 'service.api_key', where);
    input.service = { ...service, ...(key === undefined ? {} : { api_key: key }) };
  }
  for (const key of ['persona_name', 'timezone', 'web_search', 'diary', 'neglect', 'allowed_hosts']) if (config[key] !== undefined) input[key] = config[key];
  if (config.access_token !== undefined) {
    if (config.access_token !== null) throw invalid('access_token', '口令不能写在配置文件里，请改用 access_token_env 或 access_token_file（写 null 表示不设口令）');
    if (config.access_token_env !== undefined || config.access_token_file !== undefined) throw invalid('access_token', '不设口令时不要再写 access_token_env 或 access_token_file');
    input.access_token = null;
  } else {
    const token = secretFrom(config, 'access_token', 'access_token', where);
    if (token !== undefined) input.access_token = token;
  }
  if (config.avatar_file !== undefined) {
    if (config.avatar_file === null) input.avatar = null;
    else {
      if (typeof config.avatar_file !== 'string') throw invalid('avatar_file', 'avatar_file 要填文件路径，或者 null');
      try { input.avatar = readFileSync(resolve(where.folder, config.avatar_file)); } catch { throw invalid('avatar_file', '读不到头像文件'); }
      if (input.avatar.length > AVATAR_MAX_BYTES) throw invalid('avatar_file', '头像不能超过 2 MB');
    }
  }
  if (config.consent !== undefined) {
    if (!isObject(config.consent)) throw invalid('consent', 'consent 应该写成 { "send_chat_to": "地址" }');
    onlyKnown(config.consent, ['send_chat_to'], 'consent.');
    input.consent = config.consent.send_chat_to;
  }
  return input;
}

function parse(argv) {
  const options = { config: null, test: false, reopen: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--test') options.test = true;
    else if (arg === '--reopen') options.reopen = true;
    else if (arg === '--config' && argv[i + 1] && !argv[i + 1].startsWith('--')) options.config = argv[++i];
    // The argument itself is not repeated: someone may have put a key there.
    else throw invalid('arguments', arg === '--config' ? '--config 后面要写配置文件的路径' : '有不认识的参数，运行 --help 看用法。密钥不能写在命令行里');
  }
  if (options.reopen && (options.config || options.test)) throw invalid('arguments', '--reopen 不能和其他参数一起用');
  return options;
}

// Answers the exit code. Everything it touches can be handed in, for tests.
export async function main(argv, { env = process.env, print = text => console.log(text), geminiBaseUrl, testTimeoutMs } = {}) {
  const dirs = { dataDir: resolve(env.OPENICE_DATA_DIR || join(ROOT, 'data')), secretsDir: resolve(env.OPENICE_SECRETS_DIR || join(ROOT, 'secrets')) };
  const host = env.OPENICE_HOST || '127.0.0.1';
  const say = (code, value) => { print(JSON.stringify({ ok: code === EXIT.ok, ...value }, null, 2)); return code; };
  try {
    const options = parse(argv);
    if (options.help || (!options.config && !options.test && !options.reopen)) { print(HELP); return options.help ? EXIT.ok : EXIT.invalid; }
    assertSeparateDirs(dirs.dataDir, dirs.secretsDir);

    if (options.reopen) {
      const { settings_problem: problem } = readCurrent(dirs);
      if (problem) throw invalid('settings', problem);
      saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: false });
      return say(EXIT.ok, { action: 'reopen', next: '服务正在运行时，几秒内会切到设置页，并在它的终端（或容器日志）里打印带设置码的链接；没有运行时，启动服务就会看到链接。聊天记录和原来的设置都还在。' });
    }

    if (!options.config) {
      const current = readCurrent(dirs);
      if (!current.config) throw invalid('service', current.service_problem ? `现在的模型服务配置有问题：${current.service_problem}` : '还没有设置过模型服务');
      const result = await testInference(current.config, ep => ep.api_key_env ? env[ep.api_key_env]?.trim() || null : ep.api_key_file ? current.api_key : null, { timeoutMs: testTimeoutMs });
      // Nothing is changed here, so a refused search is something to act on, not something already dealt with.
      if (result.web_search.reason) {
        result.ok = false;
        result.web_search = { requested: true, enabled: true, usable: false, reason: '联网搜索被服务拒绝，现在每次回复都会先失败一次。请用 --config 把 web_search 改成 false' };
      }
      return say(result.ok ? EXIT.ok : EXIT.test, { action: 'test', test: result });
    }

    const input = readConfigFile(options.config, env);
    const commit = await applySetup(input, dirs, { host, test: options.test ? 'require' : 'skip', tester: createTester({ timeoutMs: testTimeoutMs }), geminiBaseUrl });
    commit.finish();
    const { settings, test } = commit;
    const warnings = [...(commit.no_password_risk ? [{ code: 'no_access_password', message: commit.no_password_risk }] : []),
      ...(test?.warnings ?? []).map(message => ({ code: 'model_service', message }))];
    return say(EXIT.ok, { action: 'config', persona_name: settings.persona_name, timezone: settings.timezone, sends_chat_to: commit.origins,
      web_search: test?.web_search.requested ? test.web_search : { requested: settings.web_search, enabled: settings.web_search },
      diary: settings.diary, neglect: settings.neglect, access_password: settings.access_password, allowed_hosts: settings.allowed_hosts, tested: Boolean(test), warnings,
      next: '启动服务：node src/server.mjs。服务已经在运行时，几秒内会自动换用新的设置。' });
  } catch (error) {
    if (error instanceof SetupInvalid) return say(EXIT.invalid, { error: 'invalid', message: error.message, fields: error.fields });
    if (error instanceof SettingsError) return say(EXIT.invalid, { error: 'invalid', message: error.message, fields: { [error.field]: error.message } });
    if (error instanceof ConsentMissing) {
      return say(EXIT.consent, { error: 'consent', message: error.message, address: error.origin,
        next: `请让使用者本人决定。同意的话，在配置里写 "consent": { "send_chat_to": "${error.origin}" }` });
    }
    if (error instanceof TestFailed) return say(EXIT.test, { error: 'test_failed', message: error.message, test: error.result });
    return say(EXIT.other, { error: 'failed', message: error.code ? `没有保存成功（${error.code}），原来的设置没有变` : error.message });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  createPrivately();
  process.exitCode = await main(process.argv.slice(2));
}
