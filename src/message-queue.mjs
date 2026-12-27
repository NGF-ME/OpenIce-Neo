// Messages that arrived but are not answered yet. They are stored before anything else happens, so a crash
// or a failed call loses nothing: they are answered later. What arrives while she is writing is collected
// and answered together.
const MAX_MESSAGES = 12, MAX_CHARS = 12_000;
const MAX_RETRY_MS = 15 * 60_000;

// answer(batch) replies to a batch. When it fails, it is tried again after retryMs, and then after twice as
// long every time, because every try may cost money; a new message or a success starts over. maxBytes: how much text one request can take.
export function createMessageQueue({ db, attachments, runTurn, life, clock, logger, retryMs, maxBytes, answer }) {
  const FIELDS = 'request_id, content, created_at, status, kind';
  const find = db.prepare(`SELECT ${FIELDS} FROM web_message_queue WHERE request_id = ?`);
  const queued = db.prepare(`SELECT ${FIELDS} FROM web_message_queue WHERE status = 'queued' ORDER BY rowid`);
  const pending = db.prepare("SELECT request_id, content, created_at FROM web_message_queue WHERE status IN ('processing', 'queued') ORDER BY rowid");
  const insert = db.prepare('INSERT INTO web_message_queue (request_id, content, created_at, status, kind, attachments_json) VALUES (?, ?, ?, ?, ?, ?)');
  const requeue = db.prepare("UPDATE web_message_queue SET status = 'queued' WHERE request_id = ? AND status = 'processing'");
  const complete = db.prepare("UPDATE web_message_queue SET status = 'completed' WHERE request_id = ? AND status IN ('queued', 'processing')");
  let draining = false, retryTimer = null, failures = 0;

  // Interrupted by the end of the last run.
  db.exec("UPDATE web_message_queue SET status = 'queued' WHERE status = 'processing'");

  // direct: it is answered at once; otherwise it waits for its turn.
  function receive(requestId, content, attachmentIds, { direct }) {
    const at = clock.iso();
    db.exec('BEGIN IMMEDIATE');
    try {
      insert.run(requestId, content, at, direct ? 'processing' : 'queued', direct ? 'direct' : 'queued', attachmentIds.length ? JSON.stringify(attachmentIds) : null);
      attachments.reserve(attachmentIds, requestId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    failures = 0;
    return at;
  }

  // The oldest messages that go into one reply. One whose direct reply failed is answered on its own.
  function nextBatch() {
    const waiting = queued.all(), batch = [];
    let chars = 0, bytes = 0;
    for (const message of waiting) {
      chars += message.content.length;
      bytes += Buffer.byteLength(message.content, 'utf8');
      if (batch.length && (waiting[0].kind === 'direct' || batch.length >= MAX_MESSAGES || chars > MAX_CHARS || bytes > maxBytes)) break;
      batch.push(message);
    }
    return batch;
  }

  function drain() {
    if (life.stopping || draining || !queued.all().length) return;
    clearTimeout(retryTimer);
    draining = true;
    runTurn(async () => { const batch = nextBatch(); if (batch.length) await answer(batch); }).then(() => {
      draining = false;
      failures = 0;
      drain();
    }, error => {
      draining = false;
      if (life.stopping) return;
      logger.error('排队的消息没有回复成功，稍后重试：', error);
      retryTimer = setTimeout(drain, Math.min(retryMs * 2 ** failures++, MAX_RETRY_MS));
      retryTimer.unref();
    });
  }

  return {
    find: requestId => find.get(requestId),
    pending: () => pending.all(),
    waiting: () => draining || queued.all().length > 0,
    receive, drain,
    // The direct reply failed: it is tried again from the queue.
    retry(requestId) { if (requeue.run(requestId).changes) drain(); },
    // Inside the transaction that stores the reply.
    complete(requestId) { complete.run(requestId); },
    stop() { clearTimeout(retryTimer); }
  };
}
