// Work between turns, one thing at a time and never while she is answering: looking after the window, and
// learning from his messages. The jobs are stored, so they survive a restart.
const POLL_MS = 200, YIELD_MS = 20;
const RETRY_MS = [0, 60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000];
const MAX_ATTEMPTS = 5;
const STOP_WAIT_MS = 30_000;
const SQLITE_BUSY = 5, SQLITE_LOCKED = 6;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createBackground({ db, messages, window, extract, isOverride, runTurn, turns, ledger, clock, life, logger }) {
  const insert = db.prepare("INSERT INTO projection_run (projector, version, source_message_id, turn_id, status, created_at, updated_at) VALUES ('memory_extraction','m1',?,?,?,?,?)");
  const due = db.prepare("SELECT * FROM projection_run WHERE status='pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY id LIMIT 1");
  const open = db.prepare("SELECT 1 FROM projection_run WHERE status IN ('pending','running') LIMIT 1");
  const begin = db.prepare("UPDATE projection_run SET status='running', attempts = attempts + 1, updated_at = ? WHERE id = ?");
  const end = db.prepare('UPDATE projection_run SET status=?, updated_at = ? WHERE id = ?');
  const fail = db.prepare("UPDATE projection_run SET status='failed', last_error_code = ?, updated_at = ? WHERE id = ?");
  const retry = db.prepare("UPDATE projection_run SET status='pending', next_attempt_at = ?, updated_at = ? WHERE id = ?");
  const release = () => db.exec("UPDATE projection_run SET status='pending' WHERE status='running'");
  let running = false, windowDue = false, current = null, abort = null;

  release();   // a job the last run did not finish

  const learn = job => turns.run(async turn => {
    try {
      const source = messages.byId(job.source_message_id);
      if (isOverride(source.content)) { end.run('skipped', clock.iso(), job.id); return; }
      await extract(source, { signal: abort.signal });
      if (life.dbClosed) return;
      ledger.append(job.turn_id, turn.events);
      end.run('done', clock.iso(), job.id);
    } catch (error) {
      if (life.dbClosed) return;   // it failed because the service is stopping
      turns.event('post', 'extraction_failed');
      ledger.append(job.turn_id, turn.events);
      const attempts = job.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) { fail.run(String(error.code ?? error.message).slice(0, 80), clock.iso(), job.id); return; }
      const wait = RETRY_MS[attempts];
      retry.run(new Date(clock.now() + wait).toISOString(), clock.iso(), job.id);
      setTimeout(wake, wait).unref();
    }
  });
  // A failed analysis has its own entry in the record and must not disturb anything else.
  const lookAfterWindow = () => turns.detached(() => window.maintain({ signal: abort.signal, async beforeApply() {
    const { signal } = abort;
    while (!life.stopping && !signal.aborted && runTurn.busy()) await sleep(YIELD_MS);
    if (life.stopping || signal.aborted) throw new Error('CTX_MAINTENANCE_STOPPED');
  } })).catch(() => {});

  async function work() {
    while (!life.stopping) {
      while (!life.stopping && runTurn.busy()) await sleep(POLL_MS);
      if (life.stopping) return;
      abort = new AbortController();
      if (windowDue) { windowDue = false; current = lookAfterWindow(); }
      else {
        const job = due.get(clock.iso());
        if (!job) return;
        begin.run(clock.iso(), job.id);
        current = learn(job);
      }
      await current;
      current = null;
    }
  }
  function wake() {
    if (running || life.stopping) return;
    running = true;
    work().catch(error => {
      if (life.dbClosed) return;
      logger.error('后台整理出错：', error);
      // Another program, such as a backup, holds the database for a moment: without a second try the jobs
      // would lie there until his next message.
      if (error.code === 'ERR_SQLITE_ERROR' && [SQLITE_BUSY, SQLITE_LOCKED].includes(error.errcode & 0xff)) setTimeout(wake, POLL_MS).unref();
    }).finally(() => { running = false; current = null; });
  }

  return {
    // Inside the transaction that stores his message.
    add(messageId, turnId, at, { skip }) { insert.run(messageId, turnId, skip ? 'skipped' : 'pending', at, at); },
    maintain() { windowDue = true; wake(); },
    wake,
    busy: () => Boolean(open.get()),
    // For use inside a turn: cancels what is running and waits for its end. Nothing new begins before the turn
    // is over.
    async interrupt() {
      if (!current) return;
      abort.abort();
      await current;
    },
    // Waits a while for what is running; then it is cancelled and done again after the next start.
    async stop() {
      if (!current) return;
      const finished = await Promise.race([current.then(() => true, () => true), new Promise(resolve => setTimeout(resolve, STOP_WAIT_MS, false))]);
      if (finished) return;
      abort.abort();
      release();
      logger.error('后台整理没能及时结束，已中断，下次启动会接着做');
    }
  };
}
