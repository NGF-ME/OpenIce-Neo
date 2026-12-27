// The user's settings: reading, validating, and writing them together with the files that have to
// change at the same time (inference config, trust record, key, access token, avatar).
//
//   data/settings.json   { schema_version, setup_complete, persona_name, timezone, avatar, web_search, diary,
//                          neglect, access_password, allowed_hosts }
//                        access_password says whether there has to be a token; null: not decided yet.
//                        neglect: whether long silence may hurt her. Chosen once: the database keeps the choice
//                        that counts, see apply.mjs.
//                        allowed_hosts are the domain names the pages may be opened under without one.
//   secrets/api-key      key of the model service
//   secrets/access-token token for the pages and the API
//
// Several files cannot be replaced in one step, so commitFiles() keeps a journal: whatever interrupts
// it, the next start puts every file back to what it was before.
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const SETTINGS_FILE = 'settings.json';
export const API_KEY_FILE = 'api-key';
export const ACCESS_TOKEN_FILE = 'access-token';
const JOURNAL = 'setup-journal.json';
const NEW = '.setup-new', OLD = '.setup-old';
export const STAGING_PREFIX = '.setup-check-';

export class SettingsError extends Error {
  constructor(field, message) { super(message); this.name = 'SettingsError'; this.field = field; }
}

export const defaultSettings = () => ({ schema_version: 1, setup_complete: false, persona_name: '', timezone: '',
  avatar: null, web_search: false, diary: true, neglect: false, access_password: null, allowed_hosts: [] });

// Returns the name as it will be used (outer whitespace removed), or throws SettingsError.
export function validateName(name) {
  if (typeof name !== 'string') throw new SettingsError('persona_name', '请填一个名字');
  const value = name.trim();
  if (!value) throw new SettingsError('persona_name', '请填一个名字');
  if ([...value].length > 20) throw new SettingsError('persona_name', '名字最多 20 个字');
  // Control characters and line breaks, broken surrogates, invisible and direction-changing characters.
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u.test(value)) throw new SettingsError('persona_name', '名字里有看不见的字符或换行，请重新输入');
  if (/[{}<>`⟦⟧]/u.test(value)) throw new SettingsError('persona_name', '名字里不能有 { } < > ` ⟦ ⟧ 这些符号');
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(value)) throw new SettingsError('persona_name', '请填一个看得见的名字');
  return value;
}

export function validateTimezone(timezone) {
  const value = typeof timezone === 'string' ? timezone.trim() : '';
  if (!value) throw new SettingsError('timezone', '请选一个时区');
  // Offsets such as "+09:00" are accepted by Intl but carry no summer time; ask for a place name.
  if (!/^[A-Za-z]/.test(value)) throw new SettingsError('timezone', '请填时区名称，例如 Asia/Shanghai');
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); }
  catch { throw new SettingsError('timezone', '没有这个时区，请填时区名称，例如 Asia/Shanghai'); }
  return value;
}

export function validateAccessToken(token) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw new SettingsError('access_token', '口令只能用英文字母、数字和符号，不能有空格');
  if (token.length < 8) throw new SettingsError('access_token', '口令太短，至少 8 位');
  if (token.length > 128) throw new SettingsError('access_token', '口令太长，最多 128 位');
  return token;
}

export function validateApiKey(key) {
  const value = typeof key === 'string' ? key.trim() : '';
  if (!value) throw new SettingsError('api_key', '请填入密钥');
  if (value.length > 1024 || !/^[\x21-\x7e]+$/.test(value)) throw new SettingsError('api_key', '密钥里有空格、换行或中文，请重新复制一次');
  return value;
}

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
// The type comes from the file's first bytes, never from its name or from what the sender says.
export function avatarType(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}
export function validateAvatar(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new SettingsError('avatar', '这张图是空的，请换一张');
  if (bytes.length > AVATAR_MAX_BYTES) throw new SettingsError('avatar', '头像不能超过 2 MB');
  const type = avatarType(bytes);
  if (!type) throw new SettingsError('avatar', '头像只支持 PNG、JPG、WebP 图片');
  return type;
}

// Localhost, addresses, names without a dot and .local are accepted anyway; the list is for real domain names.
export function validateAllowedHosts(list) {
  const bad = message => new SettingsError('allowed_hosts', message);
  if (!Array.isArray(list)) throw bad('allowed_hosts 要写成列表，例如 ["chat.example.com"]');
  if (list.length > 50) throw bad('allowed_hosts 最多 50 个');
  return [...new Set(list.map(entry => {
    if (typeof entry !== 'string' || !/^[^\s/:@?#\\%*[\]]+$/.test(entry)) throw bad('allowed_hosts 里只写域名，例如 chat.example.com。不带 http://、端口和路径，也不能用通配符');
    let name;
    try { name = new URL(`http://${entry}`).hostname.replace(/\.$/, ''); } catch { throw bad('allowed_hosts 里有一项不是合法的域名'); }
    if (isIP(name)) throw bad('allowed_hosts 里不用写 IP 地址，本来就可以用');
    if (name.length > 253 || !/^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/.test(name)) throw bad('allowed_hosts 里有一项不是合法的域名');
    return name;
  }))];
}
// The domain name in a Host header when it is one that would have to be listed, otherwise null.
export function domainOf(hostHeader) {
  let name;
  try { name = new URL(`http://${hostHeader}`).hostname.replace(/\.$/, ''); } catch { return null; }
  if (!name.includes('.') || name.endsWith('.local')) return null;
  try { return validateAllowedHosts([name])[0]; } catch { return null; }
}

function checkSettings(value) {
  const bad = field => new Error(`settings.json 的 ${field} 不正确`);
  if (value.schema_version !== 1) throw bad('schema_version');
  for (const key of ['setup_complete', 'web_search', 'diary', 'neglect']) if (typeof value[key] !== 'boolean') throw bad(key);
  if (value.avatar !== null && !(typeof value.avatar === 'string' && /^avatar\/[a-z0-9-]+\.(?:png|jpg|webp)$/.test(value.avatar))) throw bad('avatar');
  if (value.access_password !== null && typeof value.access_password !== 'boolean') throw bad('access_password');
  if (JSON.stringify(validateAllowedHosts(value.allowed_hosts)) !== JSON.stringify(value.allowed_hosts)) throw bad('allowed_hosts');
  // Before setup is complete the name and the timezone may still be empty.
  if (value.setup_complete || value.persona_name !== '') if (validateName(value.persona_name) !== value.persona_name) throw bad('persona_name');
  if (value.setup_complete || value.timezone !== '') validateTimezone(value.timezone);
  return value;
}

// No file yet: the defaults, with setup_complete false. A damaged file throws.
export function loadSettings(dataDir) {
  let raw;
  try { raw = readFileSync(join(dataDir, SETTINGS_FILE), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return defaultSettings(); throw new Error('settings.json 无法读取'); }
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { throw new Error('settings.json 不是合法的 JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json 的内容不正确');
  const known = defaultSettings();
  for (const key of Object.keys(known)) if (Object.hasOwn(parsed, key)) known[key] = parsed[key];
  try {
    known.allowed_hosts = validateAllowedHosts(known.allowed_hosts);   // may have been written by hand, in capitals
    return checkSettings(known);
  } catch (error) { throw error instanceof SettingsError ? new Error(`settings.json 的 ${error.field} 不正确：${error.message}`) : error; }
}

// Chats and keys are nobody else's business on a shared machine. Only for directories that are created
// here: one that exists already keeps the permissions its owner gave it.
export const makePrivateDir = path => mkdirSync(path, { recursive: true, mode: 0o700 });
// The same for every file this process creates, the database included. For the entry points only: it holds
// for the whole process.
export const createPrivately = () => { if (process.platform !== 'win32') process.umask(0o077); };
// Answers the permissions (such as "755") when others on this machine can get into the directory, else null.
export function openToOthers(path) {
  if (process.platform === 'win32') return null;
  let mode;
  try { mode = statSync(path).mode & 0o777; } catch { return null; }
  return mode & 0o077 ? mode.toString(8).padStart(3, '0') : null;
}

function writeWhole(path, content) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const fd = openSync(path, 'w', 0o600);
  try { let done = 0; while (done < bytes.length) done += writeSync(fd, bytes, done); fsyncSync(fd); }
  finally { closeSync(fd); }
  try { chmodSync(path, 0o600); } catch { /* not every file system has modes */ }
}

// Written next to the target and then moved over it, so a reader never sees half a file.
export function replaceJson(path, value) {
  writeWhole(path + '.tmp', JSON.stringify(value, null, 2) + '\n');
  renameSync(path + '.tmp', path);
}
export function saveSettings(dataDir, settings) {
  checkSettings(settings);
  makePrivateDir(dataDir);
  replaceJson(join(dataDir, SETTINGS_FILE), settings);
}

export function readSecret(secretsDir, name) {
  try { return readFileSync(join(secretsDir, name), 'utf8').trim() || null; }
  catch (error) { if (error.code === 'ENOENT') return null; throw new Error(`secrets/${name} 无法读取`); }
}

function realOrParent(path) {
  try { return realpathSync(path); }
  catch { const parent = dirname(path); return parent === path ? path : join(realOrParent(parent), relative(parent, path)); }
}
// data/ is what people back up and copy around, so the secrets must not be inside it.
export function assertSeparateDirs(dataDir, secretsDir) {
  const inside = (root, path) => { const part = relative(root, path); return !part || (part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)); };
  if (inside(resolve(dataDir), resolve(secretsDir)) || inside(realOrParent(resolve(dataDir)), realOrParent(resolve(secretsDir)))) {
    throw new Error('密钥目录（OPENICE_SECRETS_DIR）不能放在数据目录（OPENICE_DATA_DIR）里面');
  }
}

// --- replacing several files as one step ----------------------------------------------------------

const journalPath = dataDir => join(dataDir, JOURNAL);
export const commitPending = dataDir => existsSync(journalPath(dataDir));

function removeLeftovers(dirs) {
  for (const dir of dirs) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (name.endsWith(NEW) || name.endsWith(OLD) || name.startsWith(STAGING_PREFIX)) rmSync(join(dir, name), { recursive: true, force: true });
    }
  }
}

function restore({ dataDir, secretsDir }, files) {
  for (const { root, path, existed } of files) {
    const target = join(root === 'secrets' ? secretsDir : dataDir, path);
    // Copy, not move: if this is interrupted too, it can simply be done again.
    if (existed) { copyFileSync(target + OLD, target + NEW); renameSync(target + NEW, target); }
    else rmSync(target, { force: true });
  }
  rmSync(journalPath(dataDir), { force: true });
}
const leftoverDirs = ({ dataDir, secretsDir }) => [dataDir, join(dataDir, 'avatar'), secretsDir];

// entries: [{ root: 'data' | 'secrets', path, content: string | Buffer | null }], null removes the file.
// They are put in place in the given order, then settings.json last. Answers { finish, rollback }:
// until finish() is called the previous files are kept, and rollback() (or the next start) restores them.
export function commitFiles(dirs, entries, settings, { rename = renameSync } = {}) {
  const { dataDir, secretsDir } = dirs;
  checkSettings(settings);
  if (commitPending(dataDir)) throw new Error('另一次设置还没有结束');
  const all = [...entries, { root: 'data', path: SETTINGS_FILE, content: JSON.stringify(settings, null, 2) + '\n' }];
  const target = entry => join(entry.root === 'secrets' ? secretsDir : dataDir, entry.path);
  makePrivateDir(dataDir);
  makePrivateDir(secretsDir);
  let files = null;
  try {
    for (const entry of all) {
      const path = target(entry);
      makePrivateDir(dirname(path));
      if (entry.content !== null) writeWhole(path + NEW, entry.content);
      if (existsSync(path)) writeWhole(path + OLD, readFileSync(path));
    }
    files = all.map(entry => ({ root: entry.root, path: entry.path, existed: existsSync(target(entry)) }));
    replaceJson(journalPath(dataDir), { schema_version: 1, files });
    for (const entry of all) {
      if (entry.content === null) rmSync(target(entry), { force: true });
      else rename(target(entry) + NEW, target(entry));
    }
  } catch (error) {
    if (commitPending(dataDir)) restore(dirs, files);
    removeLeftovers(leftoverDirs(dirs));
    throw error;
  }
  let open = true;
  const once = action => () => { if (!open) return; open = false; action(); removeLeftovers(leftoverDirs(dirs)); };
  return {
    finish: once(() => {
      rmSync(journalPath(dataDir), { force: true });
      removeOldAvatars(dataDir, settings.avatar);
    }),
    rollback: once(() => restore(dirs, files))
  };
}

function removeOldAvatars(dataDir, current) {
  let names = [];
  try { names = readdirSync(join(dataDir, 'avatar')); } catch { return; }
  for (const name of names) if (`avatar/${name}` !== current) rmSync(join(dataDir, 'avatar', name), { force: true });
}

// Called before anything else at start: undo a commit that was interrupted. Answers whether there was one.
export function recoverCommit(dirs) {
  const pending = commitPending(dirs.dataDir);
  if (pending) {
    let files;
    try { files = JSON.parse(readFileSync(journalPath(dirs.dataDir), 'utf8')).files; } catch { files = null; }
    if (!Array.isArray(files) || files.some(file => !['data', 'secrets'].includes(file?.root) || typeof file.path !== 'string' ||
        isAbsolute(file.path) || file.path.split(/[\\/]/).includes('..'))) throw new Error(`${JOURNAL} 已损坏，请从备份恢复数据目录`);
    restore(dirs, files);
  }
  removeLeftovers(leftoverDirs(dirs));
  return pending;
}
