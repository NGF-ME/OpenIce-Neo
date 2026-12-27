// The chat as it is stored. What the model is shown is read from current_messages: after a new start
// (restart.mjs) the earlier messages are there for the user only.
export function createMessages(db) {
  const FIELDS = 'id, role, content, created_at';
  const insert = db.prepare('INSERT INTO messages (role, content, created_at, request_id) VALUES (?, ?, ?, ?)');
  const markGrounded = db.prepare('INSERT INTO grounded_reply(message_id) VALUES (?)');
  const recent = db.prepare(`SELECT ${FIELDS}, request_id FROM messages ORDER BY id DESC LIMIT ?`);
  const after = db.prepare(`SELECT ${FIELDS}, request_id FROM messages WHERE id > ? ORDER BY id LIMIT 100`);
  const between = db.prepare(`SELECT ${FIELDS} FROM messages WHERE created_at >= ? AND created_at < ? ORDER BY id`);
  const currentBetween = db.prepare(`SELECT ${FIELDS} FROM current_messages WHERE created_at >= ? AND created_at < ? ORDER BY id`);
  const all = db.prepare(`SELECT ${FIELDS}, request_id, g.message_id IS NOT NULL AS grounded FROM current_messages m LEFT JOIN grounded_reply g ON g.message_id=m.id ORDER BY id`);
  const times = db.prepare('SELECT id, created_at FROM messages ORDER BY id'), currentTimes = db.prepare('SELECT id, created_at FROM current_messages ORDER BY id');
  const byId = db.prepare(`SELECT ${FIELDS} FROM messages WHERE id = ?`);
  const lastId = db.prepare('SELECT COALESCE(max(id),0) AS id FROM messages');
  const latestUser = db.prepare(`SELECT ${FIELDS} FROM current_messages WHERE role = 'user' ORDER BY id DESC LIMIT 1`);
  const userAfter = db.prepare("SELECT 1 FROM current_messages WHERE role='user' AND id > ? LIMIT 1");
  const previousUser = db.prepare(`SELECT ${FIELDS} FROM current_messages WHERE role = 'user' AND id < ? ORDER BY id DESC LIMIT 3`);
  const allUser = db.prepare(`SELECT ${FIELDS} FROM current_messages WHERE role='user' ORDER BY id DESC`);
  const lastReplies = db.prepare("SELECT content FROM current_messages WHERE role = 'assistant' ORDER BY id DESC LIMIT ?");
  const lastPairs = db.prepare(`SELECT m.content AS reply,
      (SELECT u.content FROM current_messages u WHERE u.role = 'user' AND u.id < m.id ORDER BY u.id DESC LIMIT 1) AS his
    FROM current_messages m WHERE m.role = 'assistant' ORDER BY m.id DESC LIMIT ?`);
  const request = db.prepare("SELECT id, content FROM messages WHERE role = 'user' AND request_id = ?");
  const answer = db.prepare("SELECT a.content FROM messages u JOIN messages a ON a.id = u.id + 1 AND a.role = 'assistant' WHERE u.role = 'user' AND u.request_id = ?");
  const hide = db.prepare('UPDATE fresh_start SET last_message_id = (SELECT COALESCE(max(id),0) FROM messages)');
  return {
    insert(role, content, at, requestId = null) { return Number(insert.run(role, content, at, requestId).lastInsertRowid); },
    markGrounded: id => markGrounded.run(id),
    recent: limit => recent.all(limit).reverse(),
    after: id => after.all(id),
    between: (start, end) => between.all(start, end),
    times: () => times.all(),
    byId: id => byId.get(id),
    lastId: () => lastId.get().id,
    hideFromModel() { hide.run(); },
    // From here on: only what the model may see.
    all: () => all.all(),
    currentBetween: (start, end) => currentBetween.all(start, end),
    currentTimes: () => currentTimes.all(),
    latestUser: () => latestUser.get(),
    userWroteAfter: id => Boolean(userAfter.get(id)),
    previousUser: id => previousUser.all(id).reverse(),
    allUser: () => allUser.all(),                         // newest first
    lastReplies: limit => lastReplies.all(limit).map(row => row.content).reverse(),
    // The last texts of the conversation, his and hers: before each reply stands what he wrote last.
    lastLines: limit => lastPairs.all(limit).reverse().flatMap(({ his, reply }) => his ? [his, reply] : [reply]).slice(-limit),
    // By request id, old or new.
    request: requestId => request.get(requestId),
    answerTo: requestId => answer.get(requestId)?.content
  };
}
