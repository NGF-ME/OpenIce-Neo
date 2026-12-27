// Shared by the setup tests: temporary directories and one fake model service that speaks both Gemini's
// own interface (/v1beta/models/…) and the OpenAI-compatible one (/v1beta/openai and /v1). Loopback only.
import http from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testPort } from './ports.mjs';

export const PUBLIC = fileURLToPath(new URL('../../public', import.meta.url));
export const KEY = 'fake-key-0123456789abcdef';
export const TOKEN = 'fake-token-0123456789';
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M9QDwADgQGAWjR9awAAAABJRU5ErkJggg==', 'base64');

export function tempDirs(t) {
  const root = mkdtempSync(join(tmpdir(), 'openice-setup-'));
  // Whatever has files open here is stopped first; Windows does not delete open files.
  const closers = [];
  t.after(async () => { for (const close of closers) await close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { root, dataDir: join(root, 'data'), secretsDir: join(root, 'secrets'), closeFirst: close => closers.push(close) };
}

export function allFiles(dir) {
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? allFiles(path) : [path]; });
}
export const filesContaining = (dir, secret) => allFiles(dir).filter(path => readFileSync(path).includes(secret));

const JSON_ANSWER = JSON.stringify({ mood: 'pleasant', confidence: 0.9, repeated: false, words: ['天气'] });

// options (all may be changed while it runs):
//   key            the only accepted key; null accepts anything
//   search         'ok' | status with which a request carrying the search tool is refused
//   native, compat status with which that interface refuses ('unknown-model' for its 404)
//   structured     which JSON modes work: subset of ['json_schema', 'json_object', 'none']
//   thinkTokens    a reply appears only when max_tokens leaves this much room; reasoning is sent before it
//   reply          text of an ordinary reply
export async function fakeModel(t, options = {}) {
  const state = { key: KEY, search: 'ok', native: 200, compat: 200, structured: ['json_schema', 'json_object', 'none'], thinkTokens: 0, reply: '合成回复。', prefix: null, ...options };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    req.setEncoding('utf8');
    let raw = '';
    try { for await (const chunk of req) raw += chunk; } catch { return; }
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* left empty */ }
    const native = req.url.includes('/models/');
    requests.push({ url: req.url, native, body, key: req.headers['x-goog-api-key'] ?? req.headers.authorization?.replace(/^Bearer /, '') ?? null });
    // An error body that repeats the key, as some services do: it must not travel any further.
    const refuse = (status, reason) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { code: status, message: `${reason} ${requests.at(-1).key}` } })); };
    if (state.key !== null && requests.at(-1).key !== state.key) return native ? refuse(400, 'API key not valid. API_KEY_INVALID') : refuse(401, 'Incorrect API key provided');
    const model = native ? decodeURIComponent(/\/models\/([^:/?]+)/.exec(req.url)?.[1] ?? '') : body.model;
    const failure = native ? state.native : state.compat;
    if (failure === 'unknown-model') return refuse(404, `models/${model} is not found`);
    if (failure !== 200) return refuse(failure, 'refused');
    if (native) {
      if (req.method === 'GET') { res.writeHead(200); return res.end(JSON.stringify({ name: 'models/' + model })); }
      if (body.tools && state.search !== 'ok') return refuse(state.search, 'Search grounding is not available');
      const event = { candidates: [{ content: { parts: [{ thought: true, text: '想一想' }, { text: state.reply }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3 } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: ' + JSON.stringify(event) + '\n\n');
    }
    if (state.prefix && !req.url.startsWith(state.prefix)) { res.writeHead(404, { 'Content-Type': 'text/html' }); return res.end('<h1>404</h1>'); }
    if (req.method === 'GET') { res.writeHead(200); return res.end(JSON.stringify({ data: [{ id: 'test-model' }, { id: 'models/gemini-flash-latest' }] })); }
    if (!req.url.endsWith('/chat/completions')) return refuse(404, 'no route');
    const asked = body.response_format?.type ?? (body.messages?.some(m => /JSON Schema/.test(m.content)) ? 'none' : null);
    if (asked && asked !== 'none' && !state.structured.includes(asked)) return refuse(400, `response_format ${asked} is unavailable`);
    const thought = state.thinkTokens > 0, enough = (body.max_tokens ?? Infinity) >= state.thinkTokens;
    const text = !enough ? '' : asked ? (state.structured.includes(asked) ? (body.messages.some(m => /setup_test|mood/.test(JSON.stringify(m))) || body.response_format?.json_schema?.name === 'setup_test' ? JSON_ANSWER : state.json ?? '{}') : '不是 JSON') : state.reply;
    const message = { ...(thought ? { reasoning_content: '想一想' } : {}), content: text };
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: 'stop' }] }));
  });
  const port = await testPort();
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${port}`;
  const close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  t?.after(close);
  return { state, requests, origin, gemini: origin + '/v1beta', custom: origin + '/v1', close };
}

export const quiet = () => { const lines = []; const add = (...parts) => lines.push(parts.map(part => part instanceof Error ? part.stack : String(part)).join(' ')); return { log: add, error: add, warn: add, lines, text: () => lines.join('\n') }; };
