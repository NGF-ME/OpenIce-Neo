// Turns the user's choice of model service into data/inference.json and, for a service of their own,
// data/model-profile.json. Nothing here touches the network, and a key never goes into either file.
import generic from '../model-profiles/generic.json' with { type: 'json' };
import { MIN_CONTEXT_TOKENS } from '../inference-config.mjs';
import { classifyAddress, endpointOrigin } from '../inference-trust.mjs';
import { SettingsError } from '../settings.mjs';

export { MIN_CONTEXT_TOKENS };
export const GEMINI = Object.freeze({
  model: 'gemini-flash-latest',
  base_url: 'https://generativelanguage.googleapis.com/v1beta',
  key_url: 'https://aistudio.google.com/apikey',
  terms_url: 'https://aistudio.google.com/docs/terms'
});
export const DEFAULT_CONTEXT_TOKENS = 32768;
export const MAX_CONTEXT_TOKENS = 4_000_000;
export const CUSTOM_PROFILE = 'custom';
export const CUSTOM_ENDPOINT = 'custom';
// A model on the user's own machine may take minutes for one reply, so only silence is cut short.
const TIMEOUTS = Object.freeze({ headers_ms: 900_000, body_idle_ms: 120_000, total_ms: 900_000 });
const JSON_ROLES = ['appraisal', 'grounding', 'extraction'];

const text = value => typeof value === 'string' ? value.trim() : '';

function modelName(value, pattern) {
  const model = text(value);
  if (!model) throw new SettingsError('model', '请填模型名');
  if (model.length > 200 || !pattern.test(model)) throw new SettingsError('model', '模型名里有不能用的字符，请照服务商给的名字填写');
  return model;
}

// Accepts what people paste: a trailing slash or the full ".../chat/completions" is taken off.
function baseUrl(value) {
  const raw = text(value).replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  if (!raw) throw new SettingsError('base_url', '请填 API 地址');
  let url;
  try { url = new URL(raw); } catch { throw new SettingsError('base_url', '这不像一个网址，请以 https:// 或 http:// 开头'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new SettingsError('base_url', '地址要以 https:// 或 http:// 开头');
  if (url.username || url.password) throw new SettingsError('base_url', '地址里不要带用户名和密码，密钥请填在下面');
  if (url.search || url.hash) throw new SettingsError('base_url', '地址里不要带问号或井号后面的内容');
  return url.origin + url.pathname.replace(/\/+$/, '');
}

// Checks and normalizes the "service" part of the user's input. Throws SettingsError.
export function normalizeService(input, { geminiBaseUrl = GEMINI.base_url } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SettingsError('service', '请选择模型服务');
  if (input.type === 'gemini') {
    return { type: 'gemini', base_url: geminiBaseUrl, model: modelName(input.model ?? GEMINI.model, /^(?:models\/)?[A-Za-z0-9._-]+$/).replace(/^models\//, '') };
  }
  if (input.type !== 'custom') throw new SettingsError('service', '模型服务只能选 gemini 或 custom');
  const service = { type: 'custom', base_url: baseUrl(input.base_url), model: modelName(input.model, /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u) };
  const url = new URL(service.base_url);
  if (input.lan !== undefined && typeof input.lan !== 'boolean') throw new SettingsError('lan', 'lan 只能是 true 或 false');
  if (input.lan === true && classifyAddress(service.base_url) !== 'local') service.lan = true;
  if (url.protocol === 'http:' && classifyAddress(service.base_url, service.lan ? 'lan' : null) === 'public') {
    throw new SettingsError('base_url', '外网地址必须用 https://。如果它其实是你自己家里或公司里的另一台机器，请勾选“在我自己的局域网里”');
  }
  const tokens = input.context_tokens ?? DEFAULT_CONTEXT_TOKENS;
  if (!Number.isSafeInteger(tokens)) throw new SettingsError('context_tokens', '上下文长度要填整数');
  if (tokens < MIN_CONTEXT_TOKENS) throw new SettingsError('context_tokens', `上下文长度至少要 ${MIN_CONTEXT_TOKENS}，否则连人格设定和最近的聊天都放不下`);
  if (tokens > MAX_CONTEXT_TOKENS) throw new SettingsError('context_tokens', `上下文长度最多填 ${MAX_CONTEXT_TOKENS}`);
  service.context_tokens = tokens;
  if (input.structured !== undefined) {
    if (!['json_schema', 'json_object', 'none'].includes(input.structured)) throw new SettingsError('structured', 'structured 只能是 json_schema、json_object 或 none');
    service.structured = input.structured;
  }
  if (input.reasoning_reserve_tokens !== undefined) {
    const reserve = input.reasoning_reserve_tokens;
    if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > 32768 || reserve > tokens / 2) throw new SettingsError('reasoning_reserve_tokens', '思考预留长度要在 0 到 32768 之间，并且不超过上下文长度的一半');
    service.reasoning_reserve_tokens = reserve;
  }
  return service;
}

export const originOf = service => endpointOrigin(service.base_url);
// The address as a person would write it: without the default port.
export const displayOrigin = address => new URL(address).origin;

function geminiConfig(service, { webSearch, keyFile }) {
  const common = { model: service.model, profile: 'gemini', api_key_file: keyFile, input_modalities: ['image', 'audio'], timeouts: { ...TIMEOUTS } };
  return {
    schema_version: 1,
    endpoints: {
      'gemini-native': { adapter: 'gemini', base_url: service.base_url, ...common, thinking_level: 'medium',
        ...(webSearch ? { experimental_tools: ['google_search'] } : {}), reasoning_reserve_tokens: 3840 },
      gemini: { adapter: 'openai', base_url: service.base_url + '/openai', ...common, structured: 'json_object',
        extra_body: { reasoning_effort: 'medium', max_tokens: 4096 }, copy_penalty: 'none' }
    },
    // Replies fall back to the OpenAI-compatible interface; only that one can answer in JSON.
    roles: { reply: ['gemini-native', 'gemini'], proactive: ['gemini-native', 'gemini'],
      ...Object.fromEntries(JSON_ROLES.map(role => [role, ['gemini']])) }
  };
}

function customConfig(service, { keyFile }) {
  return {
    schema_version: 1,
    endpoints: { [CUSTOM_ENDPOINT]: { adapter: 'openai', base_url: service.base_url, model: service.model, profile: CUSTOM_PROFILE,
      ...(service.lan ? { network: 'lan' } : {}), ...(keyFile ? { api_key_file: keyFile } : {}),
      structured: service.structured ?? 'none', copy_penalty: 'none',
      ...(service.reasoning_reserve_tokens ? { reasoning_reserve_tokens: service.reasoning_reserve_tokens } : {}), timeouts: { ...TIMEOUTS } } },
    roles: Object.fromEntries(['reply', 'proactive', ...JSON_ROLES].map(role => [role, [CUSTOM_ENDPOINT]]))
  };
}

// Same call parameters as the generic profile; the window is the length the user gave. Token counts are
// estimated from UTF-8 bytes, and two bytes per token stays on the safe side for Chinese text.
const customProfile = service => ({ ...structuredClone(generic), id: CUSTOM_PROFILE, short_term_memory: 'context',
  context_tokens: service.context_tokens, context_window_tokens: service.context_tokens, text_bytes_per_token: 2 });

export function buildInference(service, { webSearch = false, keyFile = null } = {}) {
  return service.type === 'gemini'
    ? { config: geminiConfig(service, { webSearch, keyFile }), profile: null }
    : { config: customConfig(service, { keyFile }), profile: customProfile(service) };
}

const nativeEndpoints = config => Object.values(config.endpoints).filter(ep => ep.adapter === 'gemini');
export const canSearch = config => nativeEndpoints(config).length > 0;

// Changes only the search tool in an existing configuration; everything else, hand edits included, stays.
export function withWebSearch(config, enabled) {
  const next = structuredClone(config);
  for (const ep of nativeEndpoints(next)) {
    if (enabled) ep.experimental_tools = ['google_search'];
    else delete ep.experimental_tools;
  }
  return next;
}

// What the current files say, for the form when setup is opened again.
export function describeInference(config, profiles, { geminiBaseUrl = GEMINI.base_url } = {}) {
  const native = config.endpoints['gemini-native'], custom = config.endpoints[CUSTOM_ENDPOINT];
  if (native?.adapter === 'gemini' && native.base_url === geminiBaseUrl) return { type: 'gemini', model: native.model };
  if (custom?.adapter === 'openai' && Object.keys(config.endpoints).length === 1) {
    const profile = profiles[custom.profile];
    return { type: 'custom', base_url: custom.base_url, model: custom.model, lan: custom.network === 'lan',
      context_tokens: profile?.context_window_tokens ?? profile?.context_tokens ?? DEFAULT_CONTEXT_TOKENS };
  }
  return { type: 'manual' };
}
