// What one turn has done so far: calls made, codes to record. It follows the asynchronous call chain, so an
// extraction running in the background never writes into the turn of a reply.
import { AsyncLocalStorage } from 'node:async_hooks';
import { estimateTokens } from './token-budget.mjs';

const STAGE = { reply: 'generate', proactive: 'generate', grounding: 'review' };
const SUCCEEDED = { reply: 'generate_ok', proactive: 'generate_ok', grounding: 'review_ok', perception: 'perception_ok', diary: 'diary_ok' };
const FAILED = { reply: 'generate_failed', proactive: 'generate_failed', grounding: 'review_failed', perception: 'perception_failed', diary: 'diary_model_failed' };

export function createTurnContext({ port, clock, profile }) {
  const storage = new AsyncLocalStorage();
  const current = () => storage.getStore();

  // Runs work(turn) as a new turn.
  function run(work) {
    const turn = { llmCalls: 0, retries: 0, genStartedAt: null, genEndedAt: null, grounded: false, events: [] };
    return storage.run(turn, () => work(turn));
  }
  function event(stage, code, detail = null, duration = null) { current()?.events.push({ stage, code, detail, duration }); }

  // A model call, counted and timed on the current turn.
  async function infer(role, input) {
    const turn = current(), startedReal = Date.now(), startedAt = clock.now(), stage = STAGE[role] ?? 'post';
    const response = await port.call(role, input);
    if (role === 'reply' || role === 'proactive') turn.grounded = response.ok && response.grounded === true;
    turn.llmCalls += response.attempts.length;
    turn.genStartedAt ??= new Date(startedAt).toISOString();
    turn.genEndedAt = new Date(clock.now()).toISOString();
    for (const failover of response.failovers) event(stage, 'inference_failover', failover);
    for (const attempt of response.attempts) {
      event(stage, attempt.ok ? SUCCEEDED[role] ?? 'extraction_ok' : attempt.error?.code ?? FAILED[role] ?? 'extraction_failed', {
        ...attempt.tokens, ...(role === 'reply' ? { estimated_input_tokens: estimateTokens(input.messages, profile),
          ...(Number.isFinite(attempt.tokens?.prompt_eval_count) ? { provider_prompt_tokens: attempt.tokens.prompt_eval_count } : {}) } : {}),
        headers_ms: attempt.timings?.headers_ms ?? null, ...(role === 'perception' || role === 'diary' ? { role } : {}),
        endpoint: attempt.endpointId, adapter: attempt.adapter, model_requested: attempt.modelRequested, profile: attempt.profile,
        model_reported: attempt.modelReported, system_fingerprint: attempt.systemFingerprint ?? null, reasoning_length: attempt.reasoningLength ?? 0
      }, attempt.timings?.total_ms ?? Date.now() - startedReal);
    }
    return response;
  }
  // Work that belongs to no turn even when it is started from one.
  const detached = work => storage.run(undefined, work);
  return { run, detached, current, event, infer };
}
