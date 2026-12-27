// Brings the database to the structure this version needs. Each step runs once, in one transaction, and is
// noted in schema_migration; if it fails, nothing of it stays and the service does not start.
import { createHash } from 'node:crypto';

export function runMigrations(db, migrations, { version, now, logger }) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migration (
    id TEXT PRIMARY KEY, applied_at TEXT NOT NULL, checksum TEXT NOT NULL, code_version TEXT NOT NULL
  )`);
  const applied = new Set(db.prepare('SELECT id FROM schema_migration').all().map(row => row.id));
  const unknown = [...applied].filter(id => !migrations.some(migration => migration.id === id));
  if (unknown.length) throw new Error(`数据库是更新的版本建立的（${unknown.join('、')}），请升级程序，或恢复升级前的备份`);
  for (const { id, sql } of migrations) {
    if (applied.has(id)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migration (id, applied_at, checksum, code_version) VALUES (?, ?, ?, ?)')
        .run(id, now(), createHash('sha256').update(sql).digest('hex'), version);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    logger.log(`数据库结构已更新：${id}`);
  }
}
