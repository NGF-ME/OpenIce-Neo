// A record of every turn for finding out later what happened: codes, numbers and ids, never text. A failure
// to write it is reported and never fails the turn itself.
export function createTurnLedger(db, { versions, now, onError }) {
  const versionsJson = JSON.stringify(versions);
  const insertTurn = db.prepare(`INSERT INTO turn (channel, status, started_at, ended_at, gen_started_at, gen_ended_at,
    user_message_count, first_user_message_id, last_user_message_id, assistant_message_count, first_assistant_message_id,
    last_assistant_message_id, llm_calls, retries, outcome, error_code, versions_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertEvent = db.prepare('INSERT INTO turn_event (turn_id, seq, at, stage, code, duration_ms, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const lastSeq = db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM turn_event WHERE turn_id = ?');

  function isolated(write) {
    db.exec('SAVEPOINT turn_record');
    try {
      const value = write();
      db.exec('RELEASE turn_record');
      return value;
    } catch (error) {
      db.exec('ROLLBACK TO turn_record');
      db.exec('RELEASE turn_record');
      onError(error);
      return null;
    }
  }
  function writeEvents(turnId, events) {
    let seq = lastSeq.get(turnId).n;
    for (const { stage, code, duration, detail } of events) insertEvent.run(turnId, ++seq, now(), stage, code, duration, detail ? JSON.stringify(detail) : null);
  }

  return {
    // Answers the turn's id, or null when it could not be written. userIds, assistantIds: message ids.
    record({ channel, status = 'committed', startedAt, endedAt = now(), userCount = 0, userIds = [], assistantIds = [], outcome = null, errorCode = null, turn = null }) {
      return isolated(() => {
        const id = Number(insertTurn.run(channel, status, startedAt, endedAt, turn?.genStartedAt ?? null, turn?.genEndedAt ?? null,
          userCount, userIds[0] ?? null, userIds.at(-1) ?? null, assistantIds.length, assistantIds[0] ?? null, assistantIds.at(-1) ?? null,
          turn?.llmCalls ?? 0, turn?.retries ?? 0, outcome, errorCode, versionsJson).lastInsertRowid);
        writeEvents(id, turn?.events ?? []);
        return id;
      });
    },
    // Work done for a turn after it was recorded.
    append(turnId, events) { if (turnId) isolated(() => writeEvents(turnId, events)); }
  };
}
