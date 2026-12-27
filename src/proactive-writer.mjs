// Lets her write first: looks at the clock every few minutes, and when the rules in proactive.mjs say so,
// writes and stores one message.
import { unfit } from './conversation.mjs';
import { NEAR_REPEAT_LINES } from './near-repeat.mjs';
import { advanceProactive, recordInitiative } from './proactive.mjs';

const ASK = '现在由你主动发一条简短自然的消息。没有用户刚刚发问；直接给出要发送的正文。';

export function createProactiveWriter({ db, proactive, emotions, messages, queue, selfMemory, window, background, conversation, cleanReply,
  runTurn, turns, ledger, time, clock, random, neglect, tickMs, life, logger }) {
  let timer = null;

  async function write() {
    const startedAt = clock.iso(), { messages: request, projected } = await window.prepare();
    const lastAt = projected.at(-1)?.created_at, today = time.dayKey(startedAt);
    if (!lastAt || time.dayKey(lastAt) !== today) request.push({ role: 'user', content: `—— ${today} ——` });
    request.push({ role: 'user', content: `—— ${time.timeKey(startedAt)} ——` }, { role: 'user', content: ASK });
    const response = await turns.infer('proactive', { messages: request });
    if (!response.ok || !response.done) throw new Error('模型调用失败');
    const text = conversation.withoutTime(cleanReply(response.text));
    if (unfit(text, { echo: messages.lastReplies(60), lines: messages.lastLines(NEAR_REPEAT_LINES), minEchoChars: 3, maxEchoReplies: 8 })) throw new Error('写出来的话不能发（空的、重复的或者说漏了嘴）');
    return conversation.withoutSeparator(text);
  }

  async function tick(turn) {
    if (life.stopping || queue.pending().length) return;
    background.maintain();
    const last = messages.latestUser();
    if (!last) return;
    const now = clock.now();
    const decision = advanceProactive(proactive.load(), { now, clock: clock.describe(new Date(now).toISOString(), last.created_at),
      emotion: emotions.load(), lastUserAt: last.created_at, lastUserText: last.content, neglect }, random.float);
    proactive.save(decision.state, now);
    if (!decision.send) {
      if (decision.neglected) ledger.record({ channel: 'proactive', startedAt: clock.iso(), outcome: 'skipped' });
      return;
    }
    try {
      const text = await write();
      if (!text.trim()) return;
      const at = clock.iso();
      db.exec('BEGIN IMMEDIATE');
      try {
        const id = messages.insert('assistant', text, at);
        if (turn.grounded) messages.markGrounded(id); else selfMemory.ingest(text, { messageId: id, at });
        proactive.save(recordInitiative(decision.state, { id, at: Date.parse(at), segment: decision.segment }), Date.parse(at));
        ledger.record({ channel: 'proactive', startedAt: at, endedAt: at, assistantIds: [id], outcome: 'sent', turn });
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } catch (error) {
      if (life.dbClosed) return;
      logger.error('这次没有主动发消息：', error.message);
      ledger.record({ channel: 'proactive', startedAt: clock.iso(), outcome: 'skipped', turn });
    }
  }
  function start() {
    timer = setTimeout(async () => {
      try { await runTurn(() => turns.run(tick)); } catch (error) { if (!life.dbClosed) logger.error('检查是否主动发消息时出错：', error.message); }
      if (!life.stopping) start();
    }, tickMs ?? random.int(4 * 60_000, 10 * 60_000));
    timer.unref();
  }
  return { start, stop() { clearTimeout(timer); } };
}
