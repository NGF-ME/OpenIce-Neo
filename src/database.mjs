import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { runMigrations } from './migrate.mjs';
import { migration as initial } from './migrations/001-initial.mjs';

const MIGRATIONS = [initial];
export const DATABASE_FILE = 'openice.db';

export function openDatabase(dataDir, { version, now, logger }) {
  const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
  try {
    // secure_delete: what is deleted or replaced is overwritten, not only marked as free space.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
    runMigrations(db, MIGRATIONS, { version, now, logger });
    return db;
  } catch (error) { db.close(); throw error; }
}

const choices = db => { const row = db.prepare('SELECT neglect FROM locked_choices WHERE id=1').get(); return row ? { neglect: row.neglect === 1 } : null; };

// The choices that count: the ones of the first start with this database, whatever is asked for later.
export function lockChoices(db, { neglect }) {
  db.prepare('INSERT OR IGNORE INTO locked_choices VALUES (1, ?)').run(neglect ? 1 : 0);
  return choices(db);
}

// The same for the setup: { neglect }, or null while nothing is locked. Creates and changes nothing, also
// while the service is running. Throws when the database cannot be read.
export function readLockedChoices(dataDir) {
  const file = join(dataDir, DATABASE_FILE);
  if (!existsSync(file)) return null;
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='locked_choices'").get() ? choices(db) : null;
  } catch (error) { throw new Error(`聊天数据库 ${file} 读不出来（${error.message}）。请从备份恢复`); }
  finally { db?.close(); }
}
