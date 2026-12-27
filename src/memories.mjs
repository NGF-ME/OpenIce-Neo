// Lasting facts about him. A forgotten one keeps its row with confidence 0: it can be brought back, and it
// is not learned again from an old message.
const LIMIT = 80;

export function createMemories(db) {
  const active = db.prepare('SELECT id, category, memory_key AS key, value, confidence, evidence, updated_at FROM memories WHERE confidence > 0 AND deleted_at IS NULL ORDER BY confidence DESC, updated_at DESC LIMIT ?');
  const brief = db.prepare('SELECT category, memory_key AS key, value, confidence FROM memories WHERE confidence > 0 AND deleted_at IS NULL ORDER BY confidence DESC LIMIT ?');
  const deleted = db.prepare('SELECT id, category, memory_key AS key, value, previous_confidence, deleted_at FROM memories WHERE confidence = 0 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC');
  const upsert = db.prepare(`INSERT INTO memories (category, memory_key, value, confidence, evidence, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(category, memory_key) DO UPDATE SET
      value = CASE WHEN memories.deleted_at IS NULL THEN excluded.value ELSE memories.value END,
      confidence = CASE WHEN memories.deleted_at IS NULL THEN excluded.confidence ELSE 0 END,
      evidence = CASE WHEN memories.deleted_at IS NULL THEN excluded.evidence ELSE memories.evidence END,
      updated_at = CASE WHEN memories.deleted_at IS NULL THEN excluded.updated_at ELSE memories.updated_at END`);
  const FORGET = 'UPDATE memories SET previous_confidence = confidence, confidence = 0, deleted_at = ?, updated_at = ? WHERE confidence > 0 AND deleted_at IS NULL';
  const forgetKey = db.prepare(`${FORGET} AND memory_key = ?`), forgetId = db.prepare(`${FORGET} AND id = ?`);
  const restore = db.prepare('UPDATE memories SET confidence = min(1, max(0.01, coalesce(previous_confidence, 0.5))), previous_confidence = NULL, deleted_at = NULL, updated_at = ? WHERE id = ? AND confidence = 0 AND deleted_at IS NOT NULL');
  const messageSources = db.prepare('SELECT message_id FROM memory_message_source WHERE category=? AND memory_key=?');
  const mediaSources = db.prepare('SELECT a.message_id FROM attachment_memory_source s JOIN attachments a ON a.id=s.attachment_id WHERE s.category=? AND s.memory_key=? AND a.message_id IS NOT NULL');
  const clearMessages = db.prepare('DELETE FROM memory_message_source WHERE category=? AND memory_key=?');
  const clearMedia = db.prepare('DELETE FROM attachment_memory_source WHERE category=? AND memory_key=?');
  const addMessage = db.prepare('INSERT INTO memory_message_source VALUES(?,?,?)');
  const addMedia = db.prepare('INSERT OR IGNORE INTO attachment_memory_source(category,memory_key,attachment_id) VALUES(?,?,?)');

  function save(item, at) { upsert.run(item.category, item.key, item.value, item.confidence, item.evidence, at, at); }
  return {
    active: () => active.all(LIMIT),
    brief: () => brief.all(LIMIT),
    deleted: () => deleted.all(),
    save,
    // A fact together with where it comes from: his message, or pictures and recordings in it.
    saveWithSource(item, at, { messageId, media }) {
      save(item, at);
      clearMedia.run(item.category, item.key);
      clearMessages.run(item.category, item.key);
      if (media.length) for (const row of media) addMedia.run(item.category, item.key, row.id);
      else addMessage.run(item.category, item.key, messageId);
    },
    forgetKey: (key, at) => forgetKey.run(at, at, key),
    forget: (id, at) => forgetId.run(at, at, id).changes > 0,
    restore: (id, at) => restore.run(at, id).changes > 0,
    // The messages a memory comes from; for a habit they are listed in its evidence.
    sources(memory) {
      const ids = new Set([...messageSources.all(memory.category, memory.key), ...mediaSources.all(memory.category, memory.key)].map(row => row.message_id));
      try {
        const evidence = JSON.parse(memory.evidence);
        if (Array.isArray(evidence)) for (const row of evidence) if (Number.isSafeInteger(row?.message_id)) ids.add(row.message_id);
      } catch { /* a plain quote */ }
      return [...ids];
    }
  };
}
