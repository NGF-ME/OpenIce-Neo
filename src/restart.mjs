// Beginning again after the relationship has ended, when he asks for it. Everything that was remembered is
// deleted for good, and mood and relationship are as on the first day. The chat and the pictures stay for him
// to look at, but no model is shown any of them again: see current_messages in the database.
import { CLOSED_REPLY } from './conversation.mjs';
import { httpError } from './http-util.mjs';

export const CONFIRMATION = 'delete-memories';

// What is deleted, in an order that the references between the tables allow. The named ones are counted.
const DELETIONS = [
  ['attachment_memory_source'], ['memory_message_source'], ['memories', 'memories'],
  ['attachment_event_source'], ['short_events', 'recent_events'],
  ['self_facts', 'self_memories'], ['diary', 'diary_entries'], ['emotional_events', 'emotion_events'],
  ["projection_run WHERE status IN ('pending','running')", 'open_jobs'], ['context_window'], ['relation_tombstone']
];

export function createRestart({ db, emotions, proactive, messages, queue, conversation, window, background, diary, runTurn, life, logger }) {
  const deletions = DELETIONS.map(([what, name]) => ({ name, statement: db.prepare(`DELETE FROM ${what}`) }));

  function clear() {
    const deleted = {};
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { name, statement } of deletions) { const { changes } = statement.run(); if (name) deleted[name] = Number(changes); }
      emotions.reset();
      proactive.reset();
      messages.hideFromModel();
      db.exec('COMMIT');
      return deleted;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // Answers how many rows of each kind were deleted. When it fails, everything is as before and it can be
  // tried again.
  return () => runTurn(async () => {
    if (!emotions.closed()) throw httpError(409, '关系没有结束，不需要重新开始');
    await background.interrupt();
    if (life.stopping) throw httpError(503, '程序正在停止');
    try {
      // The files first: once the database is empty, nobody would know that they are still there.
      diary.deleteFiles();
      // Messages that were never answered belong to the past as well.
      const waiting = queue.pending();
      if (waiting.length) conversation.closeOff(waiting);
      const deleted = clear();
      window.forget();
      diary.forget();
      // The write-ahead log still holds the deleted texts.
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* somebody is reading, such as a backup; SQLite does it later */ }
      return deleted;
    } catch (error) {
      logger.error('没有能重新开始：', error);
      diary.rewriteFiles();
      throw httpError(500, '没有成功，记忆都还在。请检查 data/diary 文件夹里的文件是不是正被别的程序打开，然后再试一次');
    } finally { background.wake(); }
  });
}
