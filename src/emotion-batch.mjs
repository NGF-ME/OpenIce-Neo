// The analysis of a whole window: how she feels now, what they are to each other, and a recap of the talk.
import { readFileSync } from 'node:fs';
import { EMOTION_SCHEMA, nextState } from './emotion.mjs';

const prompt = name => readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), 'utf8').trim();
const PROMPT = prompt('emotion-batch'), PROMPT_WITHOUT_NEGLECT = `${PROMPT}\n${prompt('emotion-batch-no-neglect')}`;

// neglect: whether his silence may count against him.
export function createEmotionBatch({ neglect, db, emotions, messages, turns, ledger, clock, life, firstShownId }) {
  // window: the window as messages, its system text first. Answers the recap, or null when there is none:
  // the analysis failed, it is no longer wanted, or the relationship is closed.
  return async function analyze(window, reason, { signal = null, valid = () => true } = {}) {
    if (emotions.closed()) return null;
    return turns.run(async turn => {
      const startedAt = clock.iso();
      try {
        const before = emotions.load(), latest = messages.latestUser();
        const response = await turns.infer('emotion_batch', { schema: EMOTION_SCHEMA, signal, messages: [{ role: 'system', content: neglect ? PROMPT : PROMPT_WITHOUT_NEGLECT }, ...window.slice(1),
          { role: 'user', content: JSON.stringify({ previous_state: before, instruction: '分析这个窗口，输出状态和 snapshot。' }) }] });
        if (life.dbClosed || life.stopping || signal?.aborted || !valid()) return null;
        if (!response.ok || response.done === false || response.doneReason === 'length') throw new Error('CTX_BATCH_FAILED');
        const answer = JSON.parse(response.text);
        const state = nextState(before, answer, { at: clock.now(), lastInteraction: latest ? Date.parse(latest.created_at) : before.lastInteraction });
        db.exec('BEGIN IMMEDIATE');
        try {
          emotions.save(state, `ctx_batch:${startedAt}:${reason}`);
          turns.event('post', 'emotion_batch', { reason, source_first_id: firstShownId(), source_last_id: latest?.id ?? null });
          ledger.record({ channel: 'api', startedAt, outcome: 'emotion_batch', turn });
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        return answer.snapshot;
      } catch {
        if (life.dbClosed) return null;
        turns.event('post', 'emotion_batch_failed');
        ledger.record({ channel: 'api', status: 'failed', startedAt, outcome: 'emotion_batch_failed', turn });
        return null;
      }
    });
  };
}
