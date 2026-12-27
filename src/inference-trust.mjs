// Chats leave this machine only for an address the user has agreed to. Checked at start, before any request.
// The record holds addresses and uses, never keys or text.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';

// Which text the user agreed to. Raise a number when what they are told changes, and they are asked again.
export const warningVersion = endpoint => endpoint.adapter === 'gemini' ? 3 : 2;
export const isLoopback = host => {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  return bare === 'localhost' || bare === '::1' || (isIP(bare) === 4 && bare.split('.')[0] === '127');
};
export function endpointOrigin(address) {
  const url = new URL(address);
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
}
export function classifyAddress(address, network = null) {
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '');
  if (isLoopback(host)) return 'local';
  if (network === 'lan') return 'lan';
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return 'lan';
  }
  if (isIP(host) === 6) {
    const first = parseInt(host.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return 'lan';
  }
  return 'public';
}
export const endpointRoles = (config, id) => Object.keys(config.roles).filter(role => config.roles[role].includes(id));
export function loadInferenceTrust(dataDir) {
  let raw;
  try { raw = readFileSync(join(dataDir, 'inference-trust.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { schema_version: 1, records: [] }; throw new Error('inference-trust.json 无法读取'); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('inference-trust.json 不是合法 JSON'); }
  if (!parsed || parsed.schema_version !== 1 || !Array.isArray(parsed.records) || Object.keys(parsed).some(k => !['schema_version', 'records'].includes(k))) {
    throw new Error('inference-trust.json 无效结构');
  }
  for (const record of parsed.records) {
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        Object.keys(record).some(k => !['endpoint', 'origin', 'roles', 'warning_version', 'confirmed_at', 'confirmed_modalities','confirmed_memory_mode'].includes(k)) ||
        (record.confirmed_memory_mode !== undefined && record.confirmed_memory_mode !== 'context') ||
        (record.confirmed_modalities !== undefined && (!Array.isArray(record.confirmed_modalities) || record.confirmed_modalities.some(k => !['image','audio'].includes(k)))) ||
        typeof record.endpoint !== 'string' || typeof record.origin !== 'string' || !Array.isArray(record.roles) ||
        record.roles.some(role => typeof role !== 'string') || !Number.isSafeInteger(record.warning_version) ||
        typeof record.confirmed_at !== 'string' || !Number.isFinite(Date.parse(record.confirmed_at))) throw new Error('inference-trust.json 无效记录');
  }
  return parsed;
}
// Records that the user agreed to one endpoint. Written beside the file and moved over it, so an
// interrupted write never leaves half of one.
export function confirmTrust(dataDir, config, { endpoint, roles = endpointRoles(config, endpoint), modalities = [], memoryMode = 'context', now = new Date() }) {
  const ep = config.endpoints[endpoint];
  if (!ep) throw new Error(`没有名为 ${endpoint} 的推理服务`);
  const trust = loadInferenceTrust(dataDir);
  const record = { endpoint, origin: endpointOrigin(ep.base_url), roles: [...roles], warning_version: warningVersion(ep),
    confirmed_at: new Date(now).toISOString(), confirmed_modalities: [...modalities], confirmed_memory_mode: memoryMode };
  const next = { schema_version: 1, records: [...trust.records.filter(item => item.endpoint !== endpoint || item.origin !== record.origin), record] };
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, 'inference-trust.json');
  writeFileSync(path + '.tmp', JSON.stringify(next, null, 2) + '\n');
  renameSync(path + '.tmp', path);
  return record;
}
export function trustStatus(config, id, trust = null) {
  const endpoint = config.endpoints[id];
  const network = classifyAddress(endpoint.base_url, endpoint.network);
  if (network === 'local') return { network, trusted: true };
  if (network === 'public' && new URL(endpoint.base_url).protocol !== 'https:') return { network, trusted: false, reason: '公网必须使用 https' };
  const roles = endpointRoles(config, id);
  const record = trust?.records?.find(item => item.endpoint === id && item.origin === endpointOrigin(endpoint.base_url) &&
    item.warning_version === warningVersion(endpoint) && roles.every(role => item.roles.includes(role)) &&
    item.confirmed_memory_mode === 'context' &&
    (endpoint.input_modalities ?? []).every(kind => item.confirmed_modalities?.includes(kind)));
  return { network, trusted: Boolean(record), ...(record ? {} : { reason: '还没有同意把聊天内容发给这个地址（或者同意之后用途变了）' }) };
}
export function assertInferenceTrust(config, trust) {
  for (const id of Object.keys(config.endpoints)) {
    const status = trustStatus(config, id, trust);
    if (!status.trusted) throw new Error(`推理服务 ${id}：${status.reason}。请在设置里确认`);
  }
}
