// The one way to a model. A caller names the kind of call; which service answers, with which parameters, and
// which service is next when the first cannot be reached, comes from the configuration.
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { mediaText } from './attachments.mjs';
import { createGeminiClient } from './gemini-client.mjs';
import { profileRole } from './inference-config.mjs';
import { assertInferenceTrust } from './inference-trust.mjs';
import { createOpenAIClient } from './openai-client.mjs';

const STANDARD_OPTIONS = new Set(['temperature', 'top_p', 'presence_penalty', 'num_predict']);
// Worth trying the next service: this one could not be reached or is overloaded. Not when it understood the
// request and refused it.
const unreachable = code => /^INFER_(?:CONNECT|HEADERS_TIMEOUT|BODY_IDLE_TIMEOUT|TOTAL_TIMEOUT|HTTP_(?:5\d\d|429))$/.test(code ?? '');
const schemaInstruction = schema => '\nReturn only a JSON value matching this JSON Schema:\n' + JSON.stringify(schema);

function realPathOrParent(path) {
  try { return realpathSync(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = resolve(path, '..');
    if (parent === resolve(path)) throw error;
    return resolve(realPathOrParent(parent), relative(parent, path));
  }
}
function isInside(root, file) {
  const part = relative(root, file);
  return !part || (part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part));
}

// data/ is what people back up and hand around, so a key file must not be inside it.
function readKeyFile(id, path, dataDir) {
  try {
    if (!isInside(resolve(dataDir), resolve(path)) && !isInside(realPathOrParent(resolve(dataDir)), realpathSync(path))) {
      const key = readFileSync(path, 'utf8').trim();
      if (key && !/[\r\n]/.test(key)) return key;
    }
  } catch { /* the same message for every cause */ }
  throw new Error(`推理服务 ${id}.api_key_file ${path}：密钥文件必须在数据目录之外，且可读、非空、有效`);
}

export function createInferencePort({ config, profiles, trust = null, dataDir, webSearch = false, env = process.env, logger = console }) {
  assertInferenceTrust(config, trust);
  const secrets = new Set(), fileKeys = new Map();
  const keyFor = ep => {
    const key = ep.api_key_file ? fileKeys.get(ep.api_key_file) : ep.api_key_env ? env[ep.api_key_env] : null;
    if (typeof key !== 'string' || !key.trim() || /[\r\n]/.test(key)) return null;
    secrets.add(key);
    return key;
  };
  const clients = new Map();
  for (const [id, ep] of Object.entries(config.endpoints)) {
    if (ep.api_key_file) fileKeys.set(ep.api_key_file, readKeyFile(id, ep.api_key_file, dataDir));
    if (ep.api_key_env && !keyFor(ep)) throw new Error(`推理服务 ${id}.api_key_env：指定的密钥环境变量缺失或无效`);
    if (ep.adapter === 'openai') {
      const discarded = [...new Set(Object.values(profiles[ep.profile].roles).flatMap(role => Object.keys(role)))].filter(key => !STANDARD_OPTIONS.has(key) && !ep.accepts?.includes(key));
      if (discarded.length) logger.log(`推理服务 ${id} 会丢弃参数：${discarded.join(', ')}`);
    }
    clients.set(id, (ep.adapter === 'gemini' ? createGeminiClient : createOpenAIClient)({ endpoint: ep, getKey: () => keyFor(ep), webSearch }));
  }

  const { roles } = config;
  const route = role => ({ emotion_batch: roles.emotion_batch ?? roles.appraisal, diary: roles.reply })[role] ?? roles[role] ?? [];
  const at = id => ({ id, ...config.endpoints[id] });
  // The first service of a role, or null when the role is not configured.
  const endpoint = role => route(role).length ? at(route(role)[0]) : null;
  const sees = (role, kind) => Boolean(endpoint(role)?.input_modalities?.includes(kind));

  // Keys never leave this module, not even when a service sends one back.
  function redact(value) {
    if (typeof value === 'string') { for (const secret of secrets) value = value.replaceAll(secret, '[redacted]'); return value; }
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redact(item)]));
    return value;
  }

  // A service that cannot see a picture gets its description instead; a picture never makes a call fail.
  function mediaFor(ep, message) {
    if (!message.media?.length) return message;
    const shown = message.media.filter(item => ep.input_modalities?.includes(item.kind));
    const { media, ...rest } = message;
    return { ...rest, content: [message.content, ...media.filter(item => !shown.includes(item)).map(mediaText)].filter(Boolean).join('\n'),
      ...(shown.length ? { media: shown } : {}) };
  }
  const openAiMessage = ({ media, ...message }) => media ? { ...message, content: [{ type: 'text', text: message.content }, ...media.map(item => item.kind === 'image'
    ? { type: 'image_url', image_url: { url: `data:${item.mime};base64,${item.data}` } }
    : { type: 'input_audio', input_audio: { data: item.data, format: 'wav' } })] } : message;

  function openAiBody(ep, role, { messages, schema, stream, options }) {
    let input = messages.map(openAiMessage);
    if (schema && ep.structured !== 'json_schema') {
      const system = input.findIndex(message => message.role === 'system');
      input = input.map((message, index) => index === system ? { ...message, content: message.content + schemaInstruction(schema) } : message);
      if (system < 0) input.unshift({ role: 'system', content: schemaInstruction(schema).trimStart() });
    }
    const body = { model: ep.model, messages: input, stream };
    for (const key of ['temperature', 'top_p', 'presence_penalty']) if (options[key] !== undefined) body[key] = options[key];
    body.max_tokens = options.num_predict + (ep.reasoning_reserve_tokens ?? 0);
    for (const [key, value] of Object.entries(options)) if (!STANDARD_OPTIONS.has(key) && ep.accepts?.includes(key)) body[key] = value;
    if (stream) body.stream_options = { include_usage: true };
    if (schema && ep.structured === 'json_schema') body.response_format = { type: 'json_schema', json_schema: { name: role, schema, strict: true } };
    else if (schema && ep.structured === 'json_object') body.response_format = { type: 'json_object' };
    return Object.assign(body, ep.extra_body ?? {});
  }

  async function attempt(ep, role, { messages, schema, stream, overrides, signal }) {
    const options = { ...profiles[ep.profile].roles[profileRole(role)], ...overrides };
    const input = { messages: messages.map(message => mediaFor(ep, message)), schema, stream, options };
    const client = clients.get(ep.id);
    let result = ep.adapter === 'gemini' ? await client.call({ ...input, role, signal }) : await client.call(openAiBody(ep, role, input), { schema, signal });
    if ([...secrets].some(secret => result.text?.includes(secret))) result = { ...result, text: '', ok: false, error: { code: 'INFER_SECRET_IN_RESPONSE' } };
    return redact({ ...result, endpointId: ep.id, adapter: ep.adapter, modelRequested: ep.model, profile: ep.profile });
  }

  // messages: [{ role, content, media? }]; overrides: { num_predict }. The answer carries every attempt made.
  async function call(role, { messages, schema = null, stream = false, overrides = {}, signal = null }) {
    const ids = route(role);
    if (!ids.length) throw new Error(`没有为 ${role} 配置推理服务`);
    const attempts = [], failovers = [];
    for (let index = 0; ; index++) {
      const result = await attempt(at(ids[index]), role, { messages, schema, stream, overrides, signal });
      const { text, ...metadata } = result;
      attempts.push(metadata);
      const next = ids[index + 1];
      if (result.ok || !next || !unreachable(result.error?.code) || signal?.aborted) return { ...result, attempts, failovers };
      failovers.push({ role, from: ids[index], to: next, reason: result.error.code });
    }
  }

  // Is the reply service there, and does it know the model?
  async function health() {
    const ep = endpoint('reply'), bare = name => typeof name === 'string' ? name.replace(/^models\//, '') : null;
    try {
      const response = await clients.get(ep.id).health();
      if (!response.ok) return redact({ ok: false, status: response.status });
      const models = (response.json.data || []).map(model => model.id);
      return redact({ ok: models.some(name => bare(name) === bare(ep.model)), models });
    } catch { return { ok: false, error: 'INFER_HEALTH' }; }
  }

  // Addresses, models and routes, for the record kept with every turn.
  const describe = () => redact({ endpoints: Object.fromEntries(Object.entries(config.endpoints).map(([id, ep]) => [id,
    { adapter: ep.adapter, origin: new URL(ep.base_url).origin, model: ep.model, profile: ep.profile }])), roles: structuredClone(roles) });

  return { call, health, endpoint, sees, describe };
}
