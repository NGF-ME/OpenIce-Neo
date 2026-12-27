// "Test the connection": sends the smallest real requests, shaped like the ones the app sends, and says
// in plain words what to do about a failure. What the service answered is only looked at here to tell
// the reasons apart; neither its text nor the key is ever part of a result.
import http from 'node:http';
import https from 'node:https';
import { matchesSchema } from '../schema-validation.mjs';

const BODY_LIMIT = 1024 * 1024;
export const TEST_TIMEOUT_MS = 120_000;   // a model on the user's own machine may have to be loaded first
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function post(address, headers, body, { timeoutMs }) {
  return new Promise(resolve => {
    const url = new URL(address), payload = JSON.stringify(body);
    let settled = false, req = null;
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => { finish({ errno: 'TIMEOUT' }); req?.destroy(); }, timeoutMs);
    try {
      req = (url.protocol === 'https:' ? https : http).request({ hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || (url.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search, method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > BODY_LIMIT) { finish({ errno: 'TOO_LARGE' }); res.destroy(); } else chunks.push(chunk); });
        res.on('error', () => finish({ errno: 'BROKEN' }));
        res.on('aborted', () => finish({ errno: 'BROKEN' }));
        res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', error => finish({ errno: error.code ?? 'CONNECT' }));
      req.end(payload);
    } catch { finish({ errno: 'CONNECT' }); }
  });
}

// message: what is wrong; next: what the user can do about it.
const PROBLEMS = {
  key_missing: ['还没有填密钥。', '把服务商给你的密钥粘贴到“密钥”里。'],
  key_invalid: ['密钥不对，服务没有接受它。', '回到服务商的页面重新复制一次，注意不要漏掉开头或结尾。'],
  forbidden: ['这个密钥没有权限使用这个模型。', '在服务商的页面检查这个密钥的权限，或者换一个密钥、换一个模型。'],
  region: ['服务商说你所在的地区不能使用这个服务。', '换一个在你所在地区可用的服务，或者选“自己的 API”。'],
  model_not_found: ['没有找到这个模型。', '检查模型名有没有写错，大小写和横线都要一致。'],
  not_found: ['地址能连上，但那里没有对话接口。', '检查 API 地址，大多数服务的地址以 /v1 结尾。'],
  quota: ['额度不够，或者请求太频繁了。', '等几分钟再试；如果一直这样，到服务商的页面看看额度和余额。'],
  unreachable: ['连不上这个地址。', '检查地址和端口有没有写错、网络能不能访问它；如果是自己电脑上的模型，先确认它已经启动。'],
  timeout: ['等了很久都没有回应。', '如果模型刚启动，它可能还在加载，过一会儿再试一次。'],
  tls: ['对方的安全证书有问题，没有发送任何内容。', '检查地址有没有写错；自己搭的服务请换成有效的证书。'],
  redirect: ['这个地址会跳到别的地址。', '请直接填写最终的 API 地址。'],
  server_error: ['服务商那边出错了。', '这通常不是你的问题，过几分钟再试一次。'],
  bad_request: ['服务不接受这种请求，多半是这个模型不支持需要用到的参数。', '换一个支持对话的模型再试。'],
  bad_response: ['有回应，但不是对话接口的格式。', '检查 API 地址，它应该是“OpenAI 兼容”接口的地址，大多数以 /v1 结尾。'],
  empty_reply: ['连上了，但模型什么也没说。', '换一个模型再试。'],
  thinking_only: ['模型一直在思考，没有说出回复。', '在服务里关掉或调低这个模型的思考，或者换一个模型。'],
  inline_thinking: ['模型把思考过程写进了回复里，聊天时会直接显示出来。', '在服务里打开“分离思考内容”（reasoning parser）或关掉思考，再试一次。'],
  internal: ['测试没有做完。', '再试一次；还是不行就看看终端里的提示。']
};
const problem = code => ({ ok: false, code, message: PROBLEMS[code][0], next: PROBLEMS[code][1] });

export function classify({ errno, status, body = '' }) {
  if (errno) {
    if (errno === 'TIMEOUT' || errno === 'ETIMEDOUT') return 'timeout';
    if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO/.test(errno)) return 'tls';
    if (errno === 'TOO_LARGE') return 'bad_response';
    return 'unreachable';
  }
  const said = body.slice(0, 20_000).toLowerCase();
  const model = /model/.test(said) && /not[ _]found|not exist|does not exist|unknown model|invalid model|no such model|not_found|not supported for/.test(said);
  if (status >= 300 && status < 400) return 'redirect';
  if (/api[_ ]key[_ ]invalid|api key not valid|invalid[_ ]api[_ ]key|incorrect api key|api key expired/.test(said)) return 'key_invalid';
  if (/user location is not supported|unsupported_country/.test(said)) return 'region';
  if (status === 401) return 'key_invalid';
  if (status === 402 || status === 429 || /insufficient_quota|insufficient balance/.test(said)) return 'quota';
  if (status === 403) return 'forbidden';
  if (status === 404) return model ? 'model_not_found' : 'not_found';
  if (status >= 500) return 'server_error';
  if (status >= 400) return model ? 'model_not_found' : 'bad_request';
  return null;
}

function events(body) {
  const out = [];
  for (const frame of body.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    try { const event = JSON.parse(data); if (!object(event)) return null; out.push(event); } catch { return null; }
  }
  return out.length ? out : null;
}

const SYSTEM = '这是一次连接测试。';
const HELLO = '只回复一个字：好';

// --- Gemini's own interface ---------------------------------------------------------------------

async function nativeCall(ep, key, search, options) {
  const answer = await post(`${ep.base_url}/models/${encodeURIComponent(ep.model.replace(/^models\//, ''))}:streamGenerateContent?alt=sse`,
    { 'x-goog-api-key': key }, {
      contents: [{ role: 'user', parts: [{ text: HELLO }] }], systemInstruction: { parts: [{ text: SYSTEM }] },
      ...(search ? { tools: [{ google_search: {} }] } : {}),
      generationConfig: { temperature: 0.7, maxOutputTokens: 256 + (ep.reasoning_reserve_tokens ?? 0),
        ...(ep.thinking_level ? { thinkingConfig: { thinkingLevel: ep.thinking_level } } : {}) }
    }, options);
  const failed = classify(answer);
  if (failed === 'not_found') return problem('model_not_found');
  if (failed) return problem(failed);
  const parts = events(answer.body)?.flatMap(event => event.candidates?.[0]?.content?.parts ?? []);
  if (!parts) return problem('bad_response');
  if (parts.some(part => typeof part?.text === 'string' && !part.thought && part.text.trim())) return { ok: true };
  return problem(parts.some(part => part?.thought) ? 'thinking_only' : 'empty_reply');
}

// These would fail the same way without the search tool, so a second try would prove nothing.
const NOT_ABOUT_SEARCH = new Set(['key_missing', 'key_invalid', 'region', 'model_not_found', 'unreachable', 'timeout', 'tls', 'redirect', 'server_error']);
export const SEARCH_REJECTED = '这个密钥现在用不了联网搜索，已经把它关掉，聊天不受影响。联网搜索按 Google 的条款属于付费服务，免费密钥可能会被拒绝。在 Google 那边启用计费以后，运行 node scripts/setup.mjs --reopen 重新打开设置，再勾选它就可以。';

async function probeNative(ep, key, options) {
  const wanted = Boolean(ep.experimental_tools?.includes('google_search'));
  if (!wanted) return { ...await nativeCall(ep, key, false, options), search: null };
  const withSearch = await nativeCall(ep, key, true, options);
  if (withSearch.ok) return { ok: true, search: true };
  if (NOT_ABOUT_SEARCH.has(withSearch.code)) return { ...withSearch, search: null };
  const without = await nativeCall(ep, key, false, options);
  return without.ok ? { ok: true, search: false } : { ...without, search: null };
}

// --- OpenAI-compatible interfaces ----------------------------------------------------------------

const TEST_SCHEMA = { type: 'object', additionalProperties: false, properties: {
  mood: { type: 'string', enum: ['neutral', 'pleasant'] }, confidence: { type: 'number', minimum: 0, maximum: 1 },
  repeated: { type: 'boolean' }, words: { type: 'array', items: { type: 'string', maxLength: 20 } } },
required: ['mood', 'confidence', 'repeated', 'words'] };
const SCHEMA_TEXT = '\nReturn only a JSON value matching this JSON Schema:\n' + JSON.stringify(TEST_SCHEMA);

const authorization = key => key ? { Authorization: `Bearer ${key}` } : {};

function readChat(answer, stream) {
  const failed = classify(answer);
  if (failed) return problem(failed);
  let parsed;
  if (stream) parsed = events(answer.body);
  else { try { const json = JSON.parse(answer.body); parsed = object(json) ? [json] : null; } catch { parsed = null; } }
  if (!parsed || !parsed.some(event => Array.isArray(event.choices))) return problem('bad_response');
  let text = '', reasoning = 0;
  for (const choice of parsed.flatMap(event => event.choices ?? [])) {
    const message = choice?.delta ?? choice?.message;
    if (typeof message?.content === 'string') text += message.content;
    for (const field of ['reasoning', 'reasoning_content']) if (typeof message?.[field] === 'string') reasoning += message[field].length;
  }
  return { ok: true, text, reasoning };
}

const chat = async (ep, key, body, options) => readChat(await post(`${ep.base_url}/chat/completions`, authorization(key),
  { model: ep.model, ...body, ...(ep.extra_body ?? {}) }, options), body.stream);

const helloBody = maxTokens => ({ messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: HELLO }], stream: true,
  temperature: 0.7, max_tokens: maxTokens, stream_options: { include_usage: true } });
const jsonBody = (mode, maxTokens) => ({ messages: [{ role: 'system', content: SYSTEM + (mode === 'json_schema' ? '' : SCHEMA_TEXT) },
  { role: 'user', content: '给“今天天气不错”这句话填好这几项，只输出 JSON。' }], stream: false, temperature: 0, max_tokens: maxTokens,
...(mode === 'json_schema' ? { response_format: { type: 'json_schema', json_schema: { name: 'setup_test', schema: TEST_SCHEMA, strict: true } } }
  : mode === 'json_object' ? { response_format: { type: 'json_object' } } : {}) });
const fitsSchema = text => { try { return matchesSchema(JSON.parse(text), TEST_SCHEMA); } catch { return false; } };

function readable(answer) {
  if (!answer.ok) return answer;
  if (/<think(?:ing)?>/i.test(answer.text)) return problem('inline_thinking');
  if (!answer.text.trim()) return problem(answer.reasoning ? 'thinking_only' : 'empty_reply');
  return answer;
}
const JSON_WEAK = '这个模型不太会按格式填表，聊天能用，但情绪变化和长期记忆可能不准。';

// An interface whose settings are already decided: does it answer the way it is configured?
async function probeChat(ep, key, options) {
  const reserve = ep.reasoning_reserve_tokens ?? 0;
  const spoke = readable(await chat(ep, key, helloBody(256 + reserve), options));
  if (!spoke.ok) return spoke;
  const json = await chat(ep, key, jsonBody(ep.structured, 256 + reserve), options);
  if (!json.ok) return json;
  return { ok: true, warnings: fitsSchema(json.text) ? [] : [JSON_WEAK] };
}

const isAddressProblem = result => ['not_found', 'bad_response'].includes(result.code);

// A service of the user's own: also find out how it wants to be asked for JSON, and how much room its
// thinking needs. Many addresses are pasted without "/v1", so that is tried when nothing answers there.
async function detectCustom(service, key, options) {
  const tiers = [0, 4096, 8192].filter(reserve => reserve <= service.context_tokens / 4);
  let ep = { base_url: service.base_url, model: service.model };
  const hello = async () => {
    let answer, reserve;
    for (reserve of tiers) {
      answer = await chat(ep, key, helloBody(256 + reserve), options);
      if (!answer.ok || answer.text.trim() || !answer.reasoning) break;
    }
    return { answer: readable(answer), reserve };
  };
  let { answer, reserve } = await hello();
  if (!answer.ok && isAddressProblem(answer) && new URL(ep.base_url).pathname === '/') {
    const first = answer;
    ep = { ...ep, base_url: ep.base_url + '/v1' };
    ({ answer, reserve } = await hello());
    if (!answer.ok && isAddressProblem(answer)) answer = first;
  }
  if (!answer.ok) return { ...answer };
  // A short question needs little thought; real ones need more, so a model that thinks always gets room.
  if (answer.reasoning) reserve = Math.max(reserve, tiers.find(tier => tier > 0) ?? 0);
  let structured = 'none', weak = true;
  for (const mode of ['json_schema', 'json_object', 'none']) {
    const json = await chat(ep, key, jsonBody(mode, 256 + reserve), options);
    if (!json.ok && ['quota', 'timeout', 'unreachable', 'key_invalid'].includes(json.code)) return json;
    if (json.ok && fitsSchema(json.text)) { structured = mode; weak = false; break; }
  }
  return { ok: true, warnings: weak ? [JSON_WEAK] : [], detected: { base_url: ep.base_url, structured, reasoning_reserve_tokens: reserve } };
}

// --- what the callers use ------------------------------------------------------------------------

const LABELS = { gemini: 'Gemini 原生接口', openai: 'OpenAI 兼容接口' };
const summary = (parts, web, extra = {}) => ({ ok: parts.every(part => part.ok), parts, web_search: web,
  warnings: parts.flatMap(part => part.warnings ?? []), ...extra });
const partOf = (id, label, { search, detected, text, reasoning, warnings, ...result }) => ({ id, label, ...result, ...(warnings?.length ? { warnings } : {}) });

// Every interface of an existing configuration is tried, whatever the others said, so that each failure is
// reported on its own. keyOf(endpoint) gives the key, or null when the interface needs none.
export async function testInference(config, keyOf, { timeoutMs = TEST_TIMEOUT_MS } = {}) {
  const parts = [], web = { requested: false, enabled: false };
  for (const [id, ep] of Object.entries(config.endpoints)) {
    const key = keyOf(ep), needsKey = Boolean(ep.api_key_file || ep.api_key_env);
    const result = needsKey && !key ? problem('key_missing')
      : ep.adapter === 'gemini' ? await probeNative(ep, key, { timeoutMs }) : await probeChat(ep, key, { timeoutMs });
    if (ep.experimental_tools?.length) {
      web.requested = true;
      web.enabled = result.search !== false;
      if (result.search === false) web.reason = SEARCH_REJECTED;
    }
    parts.push(partOf(id, LABELS[ep.adapter] ?? id, result));
  }
  return summary(parts, web);
}

export async function testCustom(service, key, { timeoutMs = TEST_TIMEOUT_MS } = {}) {
  const result = await detectCustom(service, key, { timeoutMs });
  return summary([partOf('custom', '你填的 API', result)], { requested: false, enabled: false }, result.detected ? { detected: result.detected } : {});
}
