// Puts a backup into an empty data directory:
//   node scripts/restore.mjs <backup directory> [data directory]      default: OPENICE_DATA_DIR or data/
// Stop the service first. Existing data is never overwritten: move the old directory away yourself.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MANIFEST, checkData, copyPrivately, defaultDataDir, digest, isEmpty, listFiles } from './backup.mjs';
import { createPrivately } from '../src/settings.mjs';

function readManifest(source) {
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(source, MANIFEST), 'utf8')); } catch { throw new Error(`${source} 不是一份备份：没有可用的 ${MANIFEST}`); }
  if (manifest.schema_version !== 1 || !Array.isArray(manifest.files)) throw new Error('这份备份的格式不认识，可能来自更新的版本');
  const listed = manifest.files.map(file => file.path).sort(), found = listFiles(source).filter(path => path !== MANIFEST).sort();
  if (JSON.stringify(listed) !== JSON.stringify(found)) throw new Error('这份备份少了文件，或者多了不属于它的文件');
  return manifest;
}

export function restoreBackup({ source, dataDir }) {
  const from = resolve(source), to = resolve(dataDir);
  const { files, created_at: createdAt } = readManifest(from);
  if (!isEmpty(to)) throw new Error(`${to} 不是空的。请先停止程序，把它改名留着，再恢复`);
  const existed = existsSync(to);
  mkdirSync(to, { recursive: true, mode: 0o700 });
  try {
    for (const { path, sha256 } of files) {
      const file = join(to, path);
      copyPrivately(join(from, path), file);
      if (digest(file) !== sha256) throw new Error(`备份里的文件已损坏：${path}`);
    }
    return { dataDir: to, createdAt, messages: checkData(to), files: files.length };
  } catch (error) {
    for (const path of listFiles(to)) rmSync(join(to, path), { force: true });
    if (!existed) rmSync(to, { recursive: true, force: true });
    throw error;
  }
}

function main([source, dataDir]) {
  createPrivately();
  if (!source) { console.error('用法：node scripts/restore.mjs <备份目录> [数据目录]'); return 1; }
  try {
    const result = restoreBackup({ source, dataDir: dataDir ?? defaultDataDir() });
    // By this computer's clock, like the names of the backup directories; this locale writes 2026-12-27 18:30:00.
    const time = new Date(result.createdAt).toLocaleString('sv-SE');
    console.log(`恢复好了：${result.dataDir}\n${result.messages} 条消息，${result.files} 个文件，备份时间 ${time}。\n备份里没有密钥和口令。secrets 目录不在的话，启动后按页面提示重新填。`);
    return 0;
  } catch (error) { console.error(`没有恢复成功：${error.message}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
