// data/inference.json: which model services exist and which one does what. Checked completely at start, so a
// mistake shows up there and not in the middle of a chat.
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { classifyAddress } from './inference-trust.mjs';
import generic from './model-profiles/generic.json' with { type: 'json' };
import gemini from './model-profiles/gemini.json' with { type: 'json' };

// "appraisal" is the route of the emotion analysis when "emotion_batch" is not given.
const ROLES = Object.freeze(['reply', 'proactive', 'appraisal', 'grounding', 'extraction']);
const OPTIONAL_ROLES = ['perception', 'emotion_batch'];
// Whose call parameters (temperature, answer length) a kind of call uses.
export const profileRole = role => ({ emotion_batch: 'extraction', diary: 'reply' })[role] ?? role;

// Below this the persona card and one exchange no longer fit beside the room kept for the answer.
export const MIN_CONTEXT_TOKENS = 12288;
const CUSTOM_PROFILE = 'custom';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
const MODEL_PROFILES = freeze({ [generic.id]: generic, [gemini.id]: gemini });

const fail = (path, reason) => { throw new Error(`inference.json ${path}: ${reason}`); };
function object(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, '必须是对象');
}
function keys(value, allowed, required, path) {
  object(value, path);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${path}.${key}`, '未知的键');
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`${path}.${key}`, '缺少必填项');
}
function string(value, path) {
  if (typeof value !== 'string' || !value.trim()) fail(path, '必须是非空字符串');
}
function positive(value, path) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(path, '必须是正整数');
}

function validateProfile(id, profile) {
  const path = `profiles.${id}`;
  object(profile, path);
  if (profile.short_term_memory !== undefined && profile.short_term_memory !== 'context') fail(`${path}.short_term_memory`, '只支持 context');
  positive(profile.context_window_tokens ?? profile.context_tokens, `${path}.context_window_tokens`);
  const ratio = profile.text_bytes_per_token;
  if (ratio !== undefined && !(typeof ratio === 'number' && ratio >= 1 && ratio <= 8)) fail(`${path}.text_bytes_per_token`, '必须是 1–8 之间的数');
  if (profile.media_budget !== undefined) {
    keys(profile.media_budget, ['max_items', 'max_bytes'], ['max_items', 'max_bytes'], `${path}.media_budget`);
    for (const [key, value] of Object.entries(profile.media_budget)) if (!Number.isSafeInteger(value) || value < 0) fail(`${path}.media_budget.${key}`, '必须是非负整数');
  }
  // How many tokens to reserve for one image and one second of audio; a missing key keeps its default.
  if (profile.media_tokens !== undefined) {
    keys(profile.media_tokens, ['image', 'audio_per_second'], [], `${path}.media_tokens`);
    for (const [key, value] of Object.entries(profile.media_tokens)) positive(value, `${path}.media_tokens.${key}`);
  }
  object(profile.roles, `${path}.roles`);
  for (const [role, options] of Object.entries(profile.roles)) {
    object(options, `${path}.roles.${role}`);
    positive(options.num_predict, `${path}.roles.${role}.num_predict`);
  }
}

// The built-in profiles, plus data/model-profile.json under the id "custom" when there is one.
export function loadProfiles(dataDir) {
  let raw;
  try { raw = readFileSync(join(dataDir, 'model-profile.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return MODEL_PROFILES; throw new Error('model-profile.json 无法读取'); }
  let profile;
  try { profile = JSON.parse(raw); } catch { throw new Error('model-profile.json 不是合法 JSON'); }
  if (profile?.id !== CUSTOM_PROFILE) throw new Error(`model-profile.json 的 id 必须是 "${CUSTOM_PROFILE}"`);
  validateProfile(CUSTOM_PROFILE, profile);
  return freeze({ ...MODEL_PROFILES, [CUSTOM_PROFILE]: profile });
}

const PROTOCOL_FIELDS = ['model', 'messages', 'stream', 'stream_options', 'response_format'];

function validateEndpoint(id, ep, profiles) {
  const path = `endpoints.${id}`;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) fail(path, '无效编号');
  object(ep, path);
  if (!['openai', 'gemini'].includes(ep.adapter)) fail(`${path}.adapter`, '只支持 openai 或 gemini');
  const native = ep.adapter === 'gemini';
  if (native && ep.base_url === undefined) ep.base_url = 'https://generativelanguage.googleapis.com/v1beta';
  const required = ['adapter', 'base_url', 'model', 'profile', 'timeouts', ...(native ? [] : ['structured'])];
  const optional = ['input_modalities', 'api_key_env', 'api_key_file', 'reasoning_reserve_tokens', 'network',
    ...(native ? ['experimental_tools', 'thinking_level'] : ['accepts', 'extra_body', 'copy_penalty'])];
  keys(ep, [...required, ...optional], required, path);

  const kinds = ep.input_modalities;
  if (kinds !== undefined && (!Array.isArray(kinds) || new Set(kinds).size !== kinds.length || kinds.some(kind => !['image', 'audio'].includes(kind)))) {
    fail(`${path}.input_modalities`, '只接受 image 和 audio');
  }
  string(ep.base_url, `${path}.base_url`);
  let url;
  try { url = new URL(ep.base_url); } catch { fail(`${path}.base_url`, '无效地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    fail(`${path}.base_url`, '只接受不带用户名、密码、查询或片段的 HTTP(S) 地址');
  }
  if (ep.network !== undefined && ep.network !== 'lan') fail(`${path}.network`, '只接受 lan');
  if (classifyAddress(ep.base_url, ep.network) === 'public' && url.protocol !== 'https:') fail(`${path}.base_url`, '公网必须使用 https');
  string(ep.model, `${path}.model`);
  string(ep.profile, `${path}.profile`);
  if (!Object.hasOwn(profiles, ep.profile)) fail(`${path}.profile`, '不存在的模型档案');

  if (native) {
    if (!ep.api_key_env && !ep.api_key_file) fail(path, '必须指定密钥来源');
    if (!/^(?:models\/)?[A-Za-z0-9._-]+$/.test(ep.model)) fail(`${path}.model`, '无效模型名');
    if (ep.thinking_level !== undefined && !['low', 'medium', 'high'].includes(ep.thinking_level)) fail(`${path}.thinking_level`, '只接受 low、medium、high');
    const tools = ep.experimental_tools;
    if (tools !== undefined && (!Array.isArray(tools) || tools.length > 1 || tools.some(tool => tool !== 'google_search'))) fail(`${path}.experimental_tools`, '只接受 google_search');
  } else {
    if (!['json_schema', 'json_object', 'none'].includes(ep.structured)) fail(`${path}.structured`, '无效的结构输出方式');
    if (ep.accepts !== undefined && (!Array.isArray(ep.accepts) || ep.accepts.some(key => typeof key !== 'string' || !/^[a-z][a-z0-9_]*$/.test(key)))) fail(`${path}.accepts`, '必须是参数名列表');
    if (ep.extra_body !== undefined) object(ep.extra_body, `${path}.extra_body`);
    for (const key of PROTOCOL_FIELDS) if (Object.hasOwn(ep.extra_body ?? {}, key)) fail(`${path}.extra_body.${key}`, '不能覆盖协议字段');
    if (ep.copy_penalty !== undefined && ep.copy_penalty !== 'none') fail(`${path}.copy_penalty`, '只接受 none');
  }
  const reserve = ep.reasoning_reserve_tokens;
  if (reserve !== undefined) {
    if (!Number.isInteger(reserve) || reserve < 0 || reserve > 32768) fail(`${path}.reasoning_reserve_tokens`, '必须是 0–32768 的整数');
    if (Object.hasOwn(ep.extra_body ?? {}, 'max_tokens')) fail(`${path}.reasoning_reserve_tokens`, '不能与 extra_body.max_tokens 同时配置');
  }
  if (ep.api_key_env !== undefined && (typeof ep.api_key_env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ep.api_key_env))) fail(`${path}.api_key_env`, '必须是环境变量名');
  if (ep.api_key_file !== undefined) {
    // On Windows "\dir\file" counts as absolute but depends on the current drive.
    const file = ep.api_key_file;
    if (typeof file !== 'string' || !isAbsolute(file) || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(file))) fail(`${path}.api_key_file`, '必须是绝对路径');
    if (ep.api_key_env !== undefined) fail(`${path}.api_key_file`, '不能与 api_key_env 同时配置');
  }
  const timeouts = ['headers_ms', 'body_idle_ms', 'total_ms'];
  keys(ep.timeouts, timeouts, timeouts, `${path}.timeouts`);
  for (const [key, value] of Object.entries(ep.timeouts)) positive(value, `${path}.timeouts.${key}`);
}

// Some calls must quote the chat word for word. A penalty on repeated words, which some services apply by
// default, would spoil the quotes; so the configuration has to say that there is none, or set it itself.
function validateCopying(role, id, ep, profile, path) {
  if (!profile.copy_sensitive?.includes(profileRole(role))) return;
  const penalty = profile.roles[profileRole(role)].repeat_penalty;
  if (ep.copy_penalty !== 'none') {
    if (!ep.accepts?.includes('repeat_penalty')) fail(path, `${id} 没有说明是否惩罚照抄，请设置 copy_penalty 或 accepts`);
    if (penalty === undefined) fail(path, '模型档案未定义该类调用的照抄惩罚');
  }
  if (Object.hasOwn(ep.extra_body ?? {}, 'repeat_penalty') && ep.extra_body.repeat_penalty !== (penalty ?? 1)) fail(path, `${id}.extra_body.repeat_penalty 不能覆盖需要照抄原文的调用`);
}

export function validateInferenceConfig(input, profiles = MODEL_PROFILES) {
  const config = structuredClone(input);
  for (const [id, profile] of Object.entries(profiles)) validateProfile(id, profile);
  keys(config, ['schema_version', 'endpoints', 'roles'], ['schema_version', 'endpoints', 'roles'], '$');
  if (config.schema_version !== 1) fail('schema_version', '只支持版本 1');
  object(config.endpoints, 'endpoints');
  if (!Object.keys(config.endpoints).length) fail('endpoints', '不能为空');
  for (const [id, ep] of Object.entries(config.endpoints)) validateEndpoint(id, ep, profiles);
  keys(config.roles, [...ROLES, ...OPTIONAL_ROLES], ROLES, 'roles');
  for (const [role, route] of Object.entries(config.roles)) {
    if (!Array.isArray(route) || !route.length) fail(`roles.${role}`, '必须是非空列表');
    for (const [index, id] of route.entries()) {
      const path = `roles.${role}[${index}]`;
      if (typeof id !== 'string' || !Object.hasOwn(config.endpoints, id)) fail(path, '不存在的推理服务');
      const ep = config.endpoints[id], profile = profiles[ep.profile];
      if (ep.adapter === 'gemini' && ['appraisal', 'grounding', 'extraction', 'emotion_batch'].includes(role)) fail(path, 'gemini 不支持结构化输出');
      if (!profile.roles[profileRole(role)]) fail(path, '模型档案缺少此调用类型');
      validateCopying(role, id, ep, profile, path);
    }
  }
  return freeze(config);
}

export function loadInferenceConfig({ dataDir, profiles = loadProfiles(dataDir) }) {
  let raw;
  try { raw = readFileSync(join(dataDir, 'inference.json'), 'utf8'); }
  catch (error) { throw new Error(error.code === 'ENOENT' ? '还没有 inference.json，请先完成设置' : 'inference.json 无法读取'); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('inference.json 不是合法 JSON'); }
  return validateInferenceConfig(parsed, profiles);
}
