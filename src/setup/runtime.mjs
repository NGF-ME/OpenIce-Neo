// Decides what the web port shows: the setup page, or the app once setup is complete. Moves from one to
// the other without a restart, and back to the setup page (with the reason) when the app cannot start.
import net from 'node:net';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isLoopback } from '../inference-trust.mjs';
import { ACCESS_TOKEN_FILE, API_KEY_FILE, SETTINGS_FILE, assertSeparateDirs, commitPending, loadSettings, openToOthers, readSecret, recoverCommit, replaceJson,
  saveSettings } from '../settings.mjs';
import { avatarFile, noPasswordRisk, readCurrent } from './apply.mjs';
import { createSetupCode, createSetupService } from './service.mjs';

const WATCH_MS = 2000;

// Keys never belong in a message, whoever wrote it.
function withoutSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) if (secret) out = out.replaceAll(secret, '[已隐去]');
  return out;
}

// data/ may have been moved or restored somewhere else: when the key file named in the configuration is
// gone but the key is in our secrets directory, use that one.
function followMovedKey({ dataDir, secretsDir }) {
  const path = join(dataDir, 'inference.json'), here = join(resolve(secretsDir), API_KEY_FILE);
  if (!existsSync(path) || !existsSync(here)) return;
  let config;
  try { config = JSON.parse(readFileSync(path, 'utf8')); } catch { return; }
  let changed = false;
  for (const ep of Object.values(config?.endpoints ?? {})) {
    if (typeof ep?.api_key_file === 'string' && ep.api_key_file !== here && !existsSync(ep.api_key_file)) { ep.api_key_file = here; changed = true; }
  }
  if (changed) replaceJson(path, config);
}

function portProblem(host, port) {
  return new Promise(done => {
    const probe = net.createServer();
    probe.once('error', error => done(error.code ?? 'ERROR'));
    probe.listen(port, host, () => probe.close(() => done(null)));
  });
}
const portMessage = (code, port, variable) => code === 'EADDRINUSE'
  ? `端口 ${port} 已经被别的程序占用。关掉那个程序，或者用环境变量 ${variable} 换一个端口`
  : `端口 ${port} 打不开（${code}）。用环境变量 ${variable} 换一个端口试试`;

export function createRuntime({ dataDir, secretsDir, publicDir, host = '127.0.0.1', ports, createApp, logger = console,
  geminiBaseUrl, testTimeoutMs, watchMs = WATCH_MS, appOptions = {}, io }) {
  const dirs = { dataDir: resolve(dataDir), secretsDir: resolve(secretsDir) };
  let app = null, service = null, code = null, failures = 0, seen = null, timer = null, stopped = false;
  let chain = Promise.resolve();
  // One change of state at a time.
  const queue = action => { chain = chain.then(action, action); return chain; };
  const stamp = () => { try { const { mtimeMs, size, ino } = statSync(join(dirs.dataDir, SETTINGS_FILE)); return `${mtimeMs}:${size}:${ino}`; } catch { return 'none'; } };
  const secrets = () => [API_KEY_FILE, ACCESS_TOKEN_FILE].map(name => { try { return readSecret(dirs.secretsDir, name); } catch { return null; } });
  const shownHost = isLoopback(host) ? (host.includes(':') ? `[${host.replace(/^\[|\]$/g, '')}]` : host) : 'localhost';

  const report = error => logger.error(`设置页没有打开，稍后会再试：${reason(error)}`);

  async function openSetup(lastError = null) {
    code ??= createSetupCode();
    service = createSetupService({ dirs, host, publicDir, code, lastError, failures, logger, geminiBaseUrl, testTimeoutMs, io,
      onComplete: outcome => { queue(() => finishSetup(outcome)).catch(report); } });
    try { await service.listen(ports.web); }
    catch (error) { service = null; throw new Error(portMessage(error.code ?? 'ERROR', ports.web, 'OPENICE_PORT')); }
    seen = stamp();
    if (lastError) logger.error(`没有启动成功：${lastError}`);
    logger.log(`请在浏览器里打开这个链接完成设置：\n\n  http://${shownHost}:${ports.web}/setup.html#code=${code}\n`);
    if (!isLoopback(host)) logger.log('从其他设备打开时，把 localhost 换成这台机器的地址。');
  }

  async function startApp() {
    let settings = loadSettings(dirs.dataDir);
    if (!settings.setup_complete) throw new Error('还没有完成设置');
    followMovedKey(dirs);
    // The app would refuse these files too, but without saying what to do about it.
    const { service_problem: problem, password, access_token: token } = readCurrent(dirs, host);
    if (problem) throw new Error(problem);
    // Never quietly without a token: only when that was chosen.
    if (password === 'lost') throw new Error('访问口令的文件不见了，或者是空的。请重新设一个口令，或者明确选择不设');
    if (settings.access_password === null) { settings = { ...settings, access_password: password === 'on' }; saveSettings(dirs.dataDir, settings); }
    for (const [port, variable] of [[ports.web, 'OPENICE_PORT'], [ports.api, 'OPENICE_API_PORT']]) {
      const problem = await portProblem(host, port);
      if (problem) throw new Error(portMessage(problem, port, variable));
    }
    let next = null;
    try {
      next = await createApp({ ...appOptions, dataDir: dirs.dataDir, host, ports, authToken: settings.access_password ? token : undefined, avatarPath: avatarFile(settings, dirs, publicDir), logger,
        settings: { persona_name: settings.persona_name, timezone: settings.timezone, web_search: settings.web_search, diary: settings.diary, neglect: settings.neglect,
          allowed_hosts: settings.allowed_hosts } });
      await next.start();
    } catch (error) {
      try { await next?.stop(); } catch { /* it never ran */ }
      throw error;
    }
    app = next;
    code = null;            // a used setup code is worth nothing any more
    failures = 0;
    seen = stamp();
    logger.log(`可以聊天了：http://${shownHost}:${ports.web}`);
    if (!settings.access_password) logger.log(`提醒：${noPasswordRisk(host, settings.allowed_hosts)}`);
  }
  const reason = (error, extra = []) => withoutSecrets(error?.message ?? error, [...secrets(), ...extra]);

  async function finishSetup({ commit = null, resume = false }) {
    if (stopped) { commit?.rollback(); return; }
    await service?.close();
    service = null;
    try {
      if (resume) saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: true });
      await startApp();
      commit?.finish();
    } catch (error) {
      const why = reason(error);
      // Back to what was there before; the page still has everything that was typed in.
      if (commit) commit.rollback();
      else if (resume) saveSettings(dirs.dataDir, { ...loadSettings(dirs.dataDir), setup_complete: false });
      failures++;
      await openSetup(why);
    }
  }

  async function begin() {
    let settings;
    try { settings = loadSettings(dirs.dataDir); } catch (error) { return openSetup(readCurrent(dirs).settings_problem ?? reason(error)); }
    if (!settings.setup_complete) return openSetup();
    try { await startApp(); } catch (error) { failures++; await openSetup(reason(error)); }
  }

  // scripts/setup.mjs changes the files from outside, for instance to open setup again. A running server
  // notices and follows, which matters where it cannot easily be restarted (in a container).
  async function look() {
    if (stopped || commitPending(dirs.dataDir) || ((app || service) && stamp() === seen)) return;
    let settings;
    try { settings = loadSettings(dirs.dataDir); } catch { return; }   // being edited; look again later
    if (service && !settings.setup_complete) { seen = stamp(); return; }
    await service?.close();
    service = null;
    if (app) { const old = app; app = null; await old.stop(); }
    seen = stamp();
    await begin();
  }

  return {
    async start() {
      assertSeparateDirs(dirs.dataDir, dirs.secretsDir);
      if (recoverCommit(dirs)) logger.log('上一次设置中途断了，已经恢复成之前的样子。');
      await queue(begin);
      for (const [dir, what] of [[dirs.dataDir, '聊天记录'], [dirs.secretsDir, '密钥']]) {
        const mode = openToOthers(dir);
        if (mode) logger.log(`提醒：${dir} 的权限是 ${mode}，这台机器上的其他用户可能看到${what}。只有你自己用的话，可以运行 chmod 700 ${dir}`);
      }
      timer = setInterval(() => { queue(look).catch(report); }, watchMs);
      timer.unref();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await queue(async () => { await service?.close(); service = null; const old = app; app = null; await old?.stop(); });
    },
    state: () => app ? 'app' : service ? 'setup' : 'starting',
    setupCode: () => code
  };
}
