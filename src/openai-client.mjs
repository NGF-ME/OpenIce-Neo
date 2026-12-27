// OpenAI-compatible Chat Completions. Error bodies and credentials never leave this module.
import { createInferenceRequest } from './inference-http.mjs';
import { matchesSchema } from './schema-validation.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const usageTokens = usage => ({ prompt_eval_count: usage?.prompt_tokens ?? null, eval_count: usage?.completion_tokens ?? null,
  ...(Number.isFinite(usage?.prompt_tokens_details?.cached_tokens) && usage.prompt_tokens_details.cached_tokens >= 0 ? { provider_cached_tokens: usage.prompt_tokens_details.cached_tokens } : {}) });
export function createOpenAIClient({ endpoint, getKey = () => null }) {
  const request = createInferenceRequest(endpoint, getKey, key => ({ Authorization: `Bearer ${key}` }));
  async function call(body, { schema = null, signal = null } = {}) {
    const response = await request('/chat/completions', body, { signal });
    if (!response.ok) return response;
    const events = response.events ?? [response.json];
    let text = '', reasoningLength = 0, doneReason = null, modelReported = null, systemFingerprint = null, usage;
    for (const event of events) {
      modelReported = event.model ?? modelReported; systemFingerprint = event.system_fingerprint ?? systemFingerprint;
      if (event.usage) usage = event.usage;
      if (!Array.isArray(event.choices)) return { ...response, json: undefined, events: undefined, ok: false, error: { code: 'INFER_BAD_JSON' } };
      for (const choice of event.choices) {
        if (!object(choice)) return { ok: false, error: { code: 'INFER_BAD_JSON' }, timings: response.timings };
        if (choice.index !== undefined && choice.index !== 0) continue;
        const message = choice.delta ?? choice.message;
        if (message && !object(message)) return { ok: false, error: { code: 'INFER_BAD_JSON' }, timings: response.timings };
        if (typeof message?.content === 'string') text += message.content;
        for (const field of ['reasoning', 'reasoning_content']) if (typeof message?.[field] === 'string') reasoningLength += message[field].length;
        doneReason = choice.finish_reason ?? doneReason;
      }
    }
    const result = { ok: true, text, doneReason, done: true, tokens: usageTokens(usage), timings: response.timings, modelReported, systemFingerprint, reasoningLength };
    if (!text && reasoningLength) return { ...result, ok: false, error: { code: 'INFER_EMPTY_WITH_REASONING' } };
    if (schema) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { return { ...result, text: '', ok: false, error: { code: 'INFER_BAD_JSON' } }; }
      if (!matchesSchema(parsed, schema)) return { ...result, text: '', ok: false, error: { code: 'INFER_SCHEMA' } };
    }
    return result;
  }
  return { call, health: () => request('/models', null, { method: 'GET' }) };
}
