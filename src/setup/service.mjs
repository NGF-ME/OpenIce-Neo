// The setup service: what the web port answers while there is no finished setup. It serves the setup
// page and /api/setup/*; everything else under /api and /v1 is refused with "setup_required".
//
// Who may use it: every /api/setup/ route except the state query needs the one-time setup code from the
// terminal, sent in a header. Wrong codes are counted per address and then refused for a while.
import http from 'node:http';
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { AVATAR_MAX_BYTES, SettingsError, defaultSettings, domainOf, loadSettings, validateName } from '../settings.mjs';
import { ConsentMissing, SetupInvalid, TestFailed, applySetup, avatarFile, canResume, createTester, describeCurrent, describeName, testSetup } from './apply.mjs';
import { DEFAULT_CONTEXT_TOKENS, GEMINI, MIN_CONTEXT_TOKENS } from './service-config.mjs';

const PAGE_FILES = new Map([['/', 'setup.html'], ['/setup.html', 'setup.html'], ['/setup.js', 'setup.js'], ['/metro.css', 'metro.css'], ['/avatar.svg', 'avatar.svg'], ['/avatar-classic.png', 'avatar-classic.png']]);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const SMALL_BODY = 64 * 1024;
const LARGE_BODY = Math.ceil(AVATAR_MAX_BYTES / 3) * 4 + SMALL_BODY;   // an avatar travels as base64
const FREE_TRIES = 5, FIRST_WAIT_MS = 30_000, LONGEST_WAIT_MS = 15 * 60_000, MAX_ADDRESSES = 1000;

// 16 characters from 32 (80 bits), without the ones that are easily mistaken for each other.
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const createSetupCode = () => Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(32)]).join('')).join('-');
const plainCode = value => String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
const digest = value => createHash('sha256').update(value).digest();

export function createCodeGuard(code, now = Date.now) {
  const expected = digest(plainCode(code)), tries = new Map();
  return (address, given) => {
    const entry = tries.get(address) ?? { failures: 0, until: 0 };
    // While waiting even the right code is refused, otherwise guessing could simply go on.
    if (entry.until > now()) return { ok: false, status: 429, retry: Math.ceil((entry.until - now()) / 1000) };
    if (timingSafeEqual(digest(plainCode(given)), expected)) { tries.delete(address); return { ok: true }; }
    entry.failures++;
    if (entry.failures >= FREE_TRIES) entry.until = now() + Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (entry.failures - FREE_TRIES));
    if (!tries.has(address) && tries.size >= MAX_ADDRESSES) tries.delete(tries.keys().next().value);
    tries.set(address, entry);
    return { ok: false, status: 401 };
  };
}

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', Connection: 'close',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
function json(res, status, value, extra = {}) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(value));
}
function sendFile(res, path) {
  if (!existsSync(path)) return json(res, 404, { error: 'not_found' });
  const stream = createReadStream(path);
  stream.on('error', () => res.destroy());
  res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream' });
  stream.pipe(res);
}

const refuse = (status, error, message) => Object.assign(new Error(message), { status, code: error });
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) return reject(refuse(413, 'too_large', '内容太大了'));
    const chunks = []; let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > limit) { chunks.length = 0; reject(refuse(413, 'too_large', '内容太大了')); } else chunks.push(chunk); });
    req.on('error', reject);
    req.on('aborted', () => reject(refuse(400, 'aborted', '连接中断')));
    req.on('end', () => {
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return reject(refuse(400, 'bad_json', '内容不是合法的 JSON')); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return reject(refuse(400, 'bad_json', '内容不是合法的 JSON'));
      resolve(value);
    });
  });
}

// An answer sent while the other side is still sending gets lost in a reset; take in the rest first, briefly.
const drained = req => req.complete ? null : new Promise(resolve => {
  const timer = setTimeout(resolve, 2000);
  for (const event of ['end', 'close', 'error']) req.once(event, () => { clearTimeout(timer); resolve(); });
  req.resume();
});

// Another website open in the same browser must not be able to submit anything here.
function assertSamePage(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw refuse(415, 'content_type', '只接受 application/json');
  const { origin, host } = req.headers, site = req.headers['sec-fetch-site'];
  let sameOrigin = origin === undefined;
  if (!sameOrigin) { try { sameOrigin = new URL(origin).host === host?.toLowerCase(); } catch { /* "null" and the like */ } }
  if (!sameOrigin || (site !== undefined && site !== 'same-origin' && site !== 'none')) throw refuse(403, 'origin', '只能从设置页面提交');
}

function readAvatar(value) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new SetupInvalid({ avatar: '头像没有传完整，请重新选一次' });
  return Buffer.from(value, 'base64');
}

// onComplete({ commit, resume }) is called after the last answer has been sent; the caller then closes this
// service and starts the app.
export function createSetupService({ dirs, host, publicDir, code, lastError = null, failures = 0, logger = console, geminiBaseUrl, testTimeoutMs, onComplete, io }) {
  const guard = createCodeGuard(code), tester = createTester({ timeoutMs: testTimeoutMs });
  let busy = false, handedOver = false;

  async function exclusive(action) {
    if (busy || handedOver) throw refuse(409, 'busy', '上一次操作还没做完，请稍等');
    busy = true;
    try { return await action(); } finally { busy = false; }
  }
  // The answer goes out first; the page then waits for the app to appear on this port.
  function handOver(res, outcome, body) {
    handedOver = true;
    res.once('close', () => onComplete(outcome));
    json(res, 200, body);
  }

  async function handle(req, res) {
    const path = new URL(req.url, 'http://setup').pathname;
    if (path === '/api/setup/status' && req.method === 'GET') return json(res, 200, { state: handedOver ? 'starting' : 'setup', failures });
    if (path.startsWith('/api/setup/')) {
      const pass = guard(req.socket.remoteAddress ?? '', req.headers['x-setup-code']);
      if (!pass.ok) {
        await drained(req);
        return pass.status === 429
          ? json(res, 429, { error: 'too_many_tries', message: `设置码错了太多次，请过 ${pass.retry} 秒再试` }, { 'Retry-After': String(pass.retry) })
          : json(res, 401, { error: 'setup_code', message: '设置码不对。请用终端里打印的完整链接打开这个页面' });
      }
      if (path === '/api/setup/context' && req.method === 'GET') {
        return json(res, 200, { ...describeCurrent(dirs, { publicDir, host, domain: domainOf(req.headers.host), geminiBaseUrl }), last_error: lastError,
          gemini: { model: GEMINI.model, key_url: GEMINI.key_url, terms_url: GEMINI.terms_url, address: new URL(geminiBaseUrl ?? GEMINI.base_url).origin },
          limits: { min_context_tokens: MIN_CONTEXT_TOKENS, default_context_tokens: DEFAULT_CONTEXT_TOKENS, avatar_max_bytes: AVATAR_MAX_BYTES } });
      }
      if (req.method !== 'POST') throw refuse(405, 'method', '不支持这种请求');
      assertSamePage(req);
      if (path === '/api/setup/name') {
        const { persona_name: name } = await readBody(req, SMALL_BODY);
        return json(res, 200, describeName(validateName(name), publicDir));
      }
      if (path === '/api/setup/test') {
        const input = await readBody(req, SMALL_BODY);
        return json(res, 200, await exclusive(() => testSetup(input, dirs, { tester, geminiBaseUrl })));
      }
      if (path === '/api/setup/complete') {
        const { avatar, skip_test: skip, ...input } = await readBody(req, LARGE_BODY);
        const commit = await exclusive(() => applySetup({ ...input, avatar: readAvatar(avatar) }, dirs, { host, domain: domainOf(req.headers.host), tester, geminiBaseUrl, test: skip === true ? 'skip' : 'require', io }));
        return handOver(res, { commit }, { ok: true, web_search: commit.test?.web_search ?? { requested: commit.settings.web_search, enabled: commit.settings.web_search } });
      }
      if (path === '/api/setup/resume') {
        await readBody(req, SMALL_BODY);
        if (!canResume(dirs, { host, domain: domainOf(req.headers.host) })) throw refuse(409, 'cannot_resume', '现有的设置不完整，请走完这几步');
        return handOver(res, { resume: true }, { ok: true });
      }
      throw refuse(404, 'not_found', '没有这个地址');
    }
    await drained(req);
    if (path.startsWith('/api/') || path.startsWith('/v1/') || path === '/docs' || path === '/openapi.json') {
      return json(res, 503, { error: 'setup_required', message: '还没有完成设置' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
    if (path === '/avatar') {
      let settings = defaultSettings();
      try { settings = loadSettings(dirs.dataDir); } catch { /* the built-in one */ }
      return sendFile(res, avatarFile(settings, dirs, publicDir));
    }
    if (PAGE_FILES.has(path)) return sendFile(res, join(publicDir, PAGE_FILES.get(path)));
    // A chat page left open, or a bookmark, ends up at the setup page.
    if (path.endsWith('.html')) { res.writeHead(302, { ...HEADERS, Location: '/setup.html' }); return res.end(); }
    return json(res, 404, { error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(async error => {
      if (res.headersSent) return res.destroy();
      await drained(req);
      if (error instanceof SetupInvalid) return json(res, 422, { error: 'invalid', message: error.message, fields: error.fields });
      if (error instanceof SettingsError) return json(res, 422, { error: 'invalid', message: error.message, fields: { [error.field]: error.message } });
      if (error instanceof ConsentMissing) return json(res, 422, { error: 'consent', message: error.message, address: error.origin });
      if (error instanceof TestFailed) return json(res, 422, { error: 'test_failed', message: error.message, result: error.result });
      if (error.status) return json(res, error.status, { error: error.code, message: error.message });
      // Never print what was submitted: only where it went wrong.
      logger.error(`设置没有保存成功（${error.code ?? error.name ?? 'Error'}）`);
      json(res, 500, { error: 'failed', message: '没有保存成功，原来的设置没有变。请检查数据目录和密钥目录能不能写入，然后再试一次' });
    });
  });
  return {
    listen: port => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); }),
    close: () => new Promise(resolve => { if (!server.listening) return resolve(); server.close(() => resolve()); server.closeAllConnections(); })
  };
}
