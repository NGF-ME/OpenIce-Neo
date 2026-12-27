// Backs up the data directory while the service may be running:
//   node scripts/backup.mjs [target directory]      default: backups/<time>
// The target must be new or empty. Holds everything in data/ (chats, memories, diary, pictures, settings);
// the secrets directory is never included. A backup is not encrypted.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { DATABASE_FILE } from '../src/database.mjs';
import { commitPending, createPrivately } from '../src/settings.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const MANIFEST = 'backup.json';
export const defaultDataDir = () => resolve(process.env.OPENICE_DATA_DIR || join(ROOT, 'data'));

export const isEmpty = dir => !existsSync(dir) || readdirSync(dir).length === 0;
export const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

// Files below `dir` as paths with forward slashes. Links are left out: they may point anywhere.
export function listFiles(dir, prefix = '') {
  return readdirSync(join(dir, prefix)).sort().flatMap(name => {
    const path = prefix + name, stat = lstatSync(join(dir, path));
    return stat.isDirectory() ? listFiles(dir, path + '/') : stat.isFile() ? [path] : [];
  });
}

// A copy takes over the permissions of its source, whatever this process prefers.
export function copyPrivately(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, 0o600);
}

// Checks the copied database and that every picture and recording in it is there. Answers the number of messages.
export function checkData(dir) {
  const db = new DatabaseSync(join(dir, DATABASE_FILE));
  try {
    db.exec('PRAGMA journal_mode = DELETE');   // one file, without -wal and -shm beside it
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('数据库副本没有通过完整性检查');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('数据库副本里有对不上的记录');
    for (const { path, bytes } of db.prepare('SELECT relative_path AS path, bytes FROM attachments WHERE message_id IS NOT NULL').all()) {
      const file = join(dir, path);
      if (!existsSync(file) || lstatSync(file).size !== bytes) throw new Error(`聊天里的附件缺失或不完整：${path}`);
    }
    return db.prepare('SELECT count(*) AS count FROM messages').get().count;
  } finally { db.close(); }
}

export async function createBackup({ dataDir, target }) {
  const from = resolve(dataDir), to = resolve(target), partial = to + '.partial';
  if (!existsSync(join(from, DATABASE_FILE))) throw new Error(`${from} 里没有聊天数据库`);
  if ((to + sep).startsWith(from + sep)) throw new Error('备份不能放在数据目录里面，请换一个位置');
  if (!isEmpty(to)) throw new Error(`${to} 不是空的，请换一个目录`);
  if (commitPending(from)) throw new Error('设置正在保存，请过一会儿再备份');
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true, mode: 0o700 });
  try {
    // The database first: a file it mentions is already on disk by then, and sent files are never deleted.
    const db = new DatabaseSync(join(from, DATABASE_FILE), { readOnly: true });
    try { await backup(db, join(partial, DATABASE_FILE)); } finally { db.close(); }
    const skipped = path => path === DATABASE_FILE || path.startsWith(DATABASE_FILE + '-') || path === MANIFEST || path.endsWith('.tmp');
    for (const path of listFiles(from).filter(path => !skipped(path))) {
      try { copyPrivately(join(from, path), join(partial, path)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }   // an unsent picture, cleaned up just now
    }
    const messages = checkData(partial);
    const files = listFiles(partial).map(path => ({ path, bytes: lstatSync(join(partial, path)).size, sha256: digest(join(partial, path)) }));
    writeFileSync(join(partial, MANIFEST), JSON.stringify({ schema_version: 1, app: pkg.version, created_at: new Date().toISOString(), messages, files }, null, 2) + '\n');
    if (existsSync(to)) rmSync(to, { recursive: true });
    renameSync(partial, to);
    return { target: to, messages, files: files.length };
  } catch (error) { rmSync(partial, { recursive: true, force: true }); throw error; }
}

// Makes a new empty directory in `parent`, named after the time on this computer's clock. Another backup in
// the same second, or in the hour that a change of the clocks repeats, gets a number behind it.
export function newBackupDir(parent, now = new Date()) {
  const two = number => String(number).padStart(2, '0');
  const time = [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate()), [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join('')].join('-');
  mkdirSync(parent, { recursive: true });
  for (let number = 1; ; number++) {
    const dir = join(parent, number === 1 ? time : `${time}-${number}`);
    try { mkdirSync(dir); return dir; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

async function main([given]) {
  createPrivately();
  let made = null;
  try {
    const target = given ?? (made = newBackupDir(join(ROOT, 'backups')));
    const result = await createBackup({ dataDir: defaultDataDir(), target });
    console.log(`备份好了：${result.target}\n${result.messages} 条消息，${result.files} 个文件，已检查完整。里面有全部聊天，没有加密，请放在只有你能看到的地方。`);
    return 0;
  } catch (error) {
    if (made && isEmpty(made)) rmSync(made, { recursive: true, force: true });
    console.error(`没有备份成功：${error.message}`);
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
