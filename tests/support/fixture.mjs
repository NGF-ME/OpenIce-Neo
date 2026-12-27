// Runs the real app against a fake model service, on loopback, with a temporary data directory, a clock that
// only moves when a test moves it, and no real chance. All conversations are made up.
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../src/app.mjs';
import { buildInference, withWebSearch } from '../../src/setup/service-config.mjs';
import { testPort, testPorts } from './ports.mjs';

export const NAME = '小测';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Cleaning up, last thing first: the app stops before its directory is removed.
const cleanups = new WeakMap();
export function afterwards(t, action) {
  if (!cleanups.has(t)) {
    cleanups.set(t, []);
    t.after(async () => { for (const undo of cleanups.get(t).reverse()) await undo(); });
  }
  cleanups.get(t).push(action);
}

// --- the model service ----------------------------------------------------------------------------

const SAYINGS = ['今天的风有点懒', '楼下的橘猫又来了', '我刚把窗台擦干净', '外面的云像棉花糖', '这首歌我听了三遍', '地铁上全是雨伞', '隔壁在练小提琴',
  '厨房飘来一股焦味', '路灯刚刚亮起来', '抽屉里翻出旧车票', '晾的衣服又淋湿了', '面包店今天提前关门', '有人在楼道里唱戏', '冰箱嗡嗡响个不停', '窗外落了一地叶子'];
const FEELING = { mood: { joy: .4, anger: 0, sadness: .1, warmth: .5, energy: .5, fatigue: .1 }, bond: { affinity: .5, trust: .6, closeness: .4, hurt: 0 }, outlook: .3, stage: 'friend', snapshot: '两个人聊得轻松。' };

// What kind of call a request is, told by what it asks for.
function kindOf(url, body) {
  const text = message => typeof message?.content === 'string' ? message.content : (message?.content ?? message?.parts ?? []).map(part => part.text ?? '').join('\n');
  const system = body.contents ? text(body.systemInstruction ?? body.system_instruction) : text(body.messages?.[0]);
  const last = text((body.contents ?? body.messages)?.at(-1));
  if (last.includes('现在由你主动发一条')) return 'proactive';
  if (/状态分析器/.test(system)) return 'emotion';
  if (/记忆抽取/.test(system)) return 'extraction';
  if (/旧事核对者/.test(system)) return 'review';
  if (last.trim() === '描述附件。') return 'perception';
  return url.includes('streamGenerateContent') || body.stream ? 'reply' : 'diary';
}

// push(kind, ...answers) decides the next answers of a kind: a text, or { text, status, finish, search, partial }.
export async function fakeModel(t) {
  const requests = [], next = {}, gates = {};
  let count = 0, open = 0, last = Date.now();
  const usual = {
    reply: () => `${SAYINGS[count % SAYINGS.length]}，这是第${++count}回了。`,
    proactive: () => `我想起一件事，${SAYINGS[count % SAYINGS.length]}，${++count}。`,
    extraction: () => '{"upserts":[],"events":[],"delete_keys":[]}',
    emotion: () => JSON.stringify(FEELING),
    review: () => '{"claims":[],"reply":"这个我记不清了，你说说看？"}',
    diary: () => `今天和他聊了几句，心里挺暖。（${++count}）`,
    perception: () => '一只坐着的猫'
  };
  const server = http.createServer(async (req, res) => {
    open++;
    res.on('close', () => { open--; last = Date.now(); });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'GET') return res.end(JSON.stringify({ name: 'models/gemini-flash-latest', data: [{ id: 'gemini-flash-latest' }, { id: 'test-model' }] }));
    const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw), kind = kindOf(req.url, body), native = Boolean(body.contents);
    requests.push({ kind, native, url: req.url, headers: req.headers, raw, body });
    await gates[kind];
    const planned = next[kind]?.shift() ?? {}, answer = typeof planned === 'string' ? { text: planned } : planned, text = answer.text ?? usual[kind]();
    if (answer.status) { res.writeHead(answer.status); return res.end('{"error":{"message":"refused"}}'); }
    if (native) {
      const event = JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: '想一想' }, { text }] }, finishReason: answer.finish ?? 'STOP',
        ...(answer.search ? { groundingMetadata: { webSearchQueries: ['天气'] } } : {}) }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end(req.url.includes('stream') ? `data: ${event}\n\n` : event);
    }
    const choice = { index: 0, finish_reason: answer.finish ?? 'stop' };
    res.writeHead(200, { 'Content-Type': body.stream ? 'text/event-stream' : 'application/json' });
    if (!body.stream) return res.end(JSON.stringify({ model: body.model, choices: [{ ...choice, message: { content: text } }] }));
    res.end(`data: ${JSON.stringify({ model: body.model, choices: [{ ...choice, delta: { content: text } }] })}\n\n${answer.partial ? '' : 'data: [DONE]\n\n'}`);
  });
  const port = await testPort();
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  afterwards(t, () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return {
    origin: `http://127.0.0.1:${port}`, requests, FEELING,
    of: kind => requests.filter(request => request.kind === kind),
    push(kind, ...answers) { (next[kind] ??= []).push(...answers); },
    clear(kind) { delete next[kind]; },
    // Answers of a kind wait until the returned function is called.
    hold(kind = 'reply') { let release; gates[kind] = new Promise(resolve => { release = () => { delete gates[kind]; resolve(); }; }); return release; },
    quiet: () => open === 0 ? Date.now() - last : 0
  };
}

// The text of everything a request says, for looking something up in it.
export const textOf = request => JSON.stringify(request.body);
// The system text and the messages of a reply request, whichever interface it used.
export function conversationOf({ body }) {
  if (!body.contents) return { system: body.messages[0].content, messages: body.messages.slice(1) };
  const text = parts => parts.map(part => part.text ?? '').join('');
  return { system: text((body.systemInstruction ?? body.system_instruction).parts), messages: body.contents.map(({ role, parts }) => ({ role: role === 'model' ? 'assistant' : role, content: text(parts), parts })) };
}

// --- the app ---------------------------------------------------------------------------------------

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'openice-test-'));
  afterwards(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
export function quietLogger() {
  const lines = [], add = (...parts) => lines.push(parts.map(part => part instanceof Error ? part.message : String(part)).join(' '));
  return { log: add, warn: add, error: add, lines };
}

// The recommended configuration, as the setup page writes it, pointed at the fake service.
const KEY_VARIABLE = 'OPENICE_TEST_KEY';
export const searchingConfig = model => geminiConfig(model, config => withWebSearch(config, true));
export function geminiConfig(model, change = config => config) {
  process.env[KEY_VARIABLE] = 'fake-key-for-tests';
  const { config } = buildInference({ type: 'gemini', base_url: model.origin + '/v1beta', model: 'gemini-flash-latest' });
  for (const endpoint of Object.values(config.endpoints)) { delete endpoint.api_key_file; endpoint.api_key_env = KEY_VARIABLE; }
  return { config: change(config) ?? config };
}
// Somebody's own service with a window of `tokens`, as the setup page writes it.
export const customConfig = (model, tokens = 32768) => buildInference({ type: 'custom', base_url: model.origin + '/v1', model: 'test-model', context_tokens: tokens });

export function writeConfig(dir, { config, profile }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'inference.json'), JSON.stringify(config));
  if (profile) writeFileSync(join(dir, 'model-profile.json'), JSON.stringify(profile));
}

let uuid = 0, request = 0;   // never the same twice, also when an app continues with the data of another
export async function startApp(t, { model, inference = geminiConfig(model), dir = tempDir(t), at = '2026-03-02T12:00:00+09:00', timezone = 'Asia/Tokyo',
  settings = {}, chance = () => .5, timers = {}, ...rest } = {}) {
  const [web, api] = await testPorts(2), clock = { t: Date.parse(at), now() { return this.t; } }, logger = quietLogger();
  writeConfig(dir, inference);
  let app = null, current = settings;
  const boot = async () => {
    app = await createApp({ dataDir: dir, host: '127.0.0.1', ports: { web, api }, clock, logger, settings: { persona_name: NAME, timezone, ...current },
      random: { int: () => 0, uuid: () => `00000000-0000-4000-8000-${String(uuid++).padStart(12, '0')}`, float: chance },
      timers: { proactiveTickMs: 1e9, diaryTickMs: 1e9, batchRetryMs: 50, ...timers }, ...rest });
    await app.start();
  };
  const url = `http://127.0.0.1:${web}`, apiUrl = `http://127.0.0.1:${api}`;
  const waiting = () => app.runTurn.busy() || app.db().prepare("SELECT 1 FROM web_message_queue WHERE status<>'completed'").get()
    || app.db().prepare("SELECT 1 FROM projection_run WHERE status='running' OR (status='pending' AND (next_attempt_at IS NULL OR next_attempt_at<=?))").get(new Date(clock.t).toISOString());
  // Until every message is answered and the work between turns is done.
  async function idle() {
    const end = Date.now() + 30_000;
    for (let calm = 0; calm < 4; await sleep(10)) {
      calm = !waiting() && model.quiet() >= 20 ? calm + 1 : 0;
      if (Date.now() > end) throw new Error(`没有安静下来：${logger.lines.slice(-3).join(' | ')}`);
    }
  }
  async function send(method, path, body, headers = {}) {
    const binary = Buffer.isBuffer(body);
    const res = await fetch((path.startsWith('/v1/') ? apiUrl : url) + path, { method, headers: { ...(binary || body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : binary || typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a stream, a page or a picture */ }
    return { status: res.status, headers: res.headers, text, json, events: () => text.trim().split('\n').map(line => JSON.parse(line)) };
  }
  const chat = (message, extra = {}) => send('POST', '/api/chat', { message, request_id: `test-request-${String(++request).padStart(6, '0')}`, ...extra });
  await boot();
  afterwards(t, () => app.stop());
  return {
    dir, clock, logger, url, apiUrl, ports: { web, api }, idle, send, chat, get runTurn() { return app.runTurn; },
    db: () => app.db(), all: (sql, ...values) => app.db().prepare(sql).all(...values), diary: async () => { await app.diary.check(); await idle(); },
    get: path => send('GET', path), post: (path, body, headers) => send('POST', path, body, headers),
    pass(minutes) { clock.t += minutes * 60_000; },
    // Lets time go by in steps until `done`; needs a small timers.proactiveTickMs. Answers whether it happened.
    async passUntil(done, { step = 10, hours = 48 } = {}) {
      for (const end = Date.now() + 30_000, last = clock.t + hours * 3_600_000; Date.now() < end && clock.t < last;) {
        if (done()) { await idle(); return true; }
        clock.t += step * 60_000;
        await sleep(25);
      }
      return false;
    },
    // One message, its answer, and everything that follows from it. Answers her reply.
    async say(message, extra) {
      const { events } = await chat(message, extra);
      await idle();
      return events().at(-1).content;
    },
    // Days later a new window opens; the earlier talk is no longer in it. Memories and diary entries are only
    // shown when the talk they come from is not.
    async newWindow() {
      clock.t += 3 * 86_400_000;
      await this.say('好久不见');
      const { status } = await this.post('/api/context/rollover', {});
      if (status !== 200) throw new Error(`换窗口：${status}`);
      await idle();
    },
    async restart({ settings: changed = current, between = () => {} } = {}) { await app.stop(); await between(); current = changed; await boot(); await idle(); },
    stop: () => app.stop()
  };
}

// --- pictures and recordings ------------------------------------------------------------------------

export function png(seed = 1) {
  const bytes = Buffer.alloc(80, seed);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).copy(bytes);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(4, 16);
  bytes.writeUInt32BE(5, 20);
  return bytes;
}
export function wav(seconds = 1, rate = 8000) {
  const size = rate * seconds, bytes = Buffer.alloc(44 + size, 128);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(36 + size, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate, 28);
  bytes.writeUInt16LE(1, 32); bytes.writeUInt16LE(8, 34); bytes.write('data', 36); bytes.writeUInt32LE(size, 40);
  return bytes;
}
export const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
