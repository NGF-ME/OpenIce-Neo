// The native Gemini interface.
import { createInferenceRequest } from './inference-http.mjs';

export function createGeminiClient({ endpoint, getKey, webSearch = false }) {
  const request = createInferenceRequest(endpoint, getKey, key => ({ 'x-goog-api-key': key }), false);
  const model = '/models/' + encodeURIComponent(endpoint.model.replace(/^models\//, ''));
  async function call({ messages, stream, options, role, schema, signal }) {
    if (schema) return { ok: false, error: { code: 'INFER_SCHEMA' } };
    const contents = [], system = [];
    for (const message of messages) {
      const parts = [{ text: message.content }];
      for (const item of message.media ?? []) {
        parts.push({ inlineData: { mimeType: item.mime, data: item.data } });
      }
      if (message.role === 'system') { system.push(...parts); continue; }
      const role = message.role === 'assistant' ? 'model' : 'user';
      if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts);
      else contents.push({ role, parts });
    }
    const search = webSearch && ['reply','proactive'].includes(role) && endpoint.experimental_tools?.includes('google_search');
    const body = { contents, ...(system.length ? { systemInstruction: { parts: system } } : {}),
      ...(search ? { tools: [{ google_search: {} }] } : {}),
      generationConfig: { temperature: options.temperature, topP: options.top_p,
        maxOutputTokens: options.num_predict + (endpoint.reasoning_reserve_tokens ?? 0),
        ...(endpoint.thinking_level ? { thinkingConfig: { thinkingLevel: endpoint.thinking_level } } : {}) } };
    const response = await request(model + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent'), body, { signal, sse: stream });
    if (!response.ok) return response;
    let text = '', reasoningLength = 0, finish, usage = {}, queries = 0, sources = 0;
    for (const event of response.events ?? [response.json]) {
      const candidate = event.candidates?.[0];
      if (event.usageMetadata) Object.assign(usage, event.usageMetadata);
      const parts = candidate?.content?.parts ?? [];
      if (!Array.isArray(parts)) return { ok: false, error: { code: 'INFER_BAD_JSON' } };
      for (const part of parts) {
        if (typeof part?.text !== 'string') continue;
        if (part.thought) reasoningLength += part.text.length;
        else text += part.text;
      }
      finish = candidate?.finishReason ?? finish;
      const grounding = candidate?.groundingMetadata;
      if (Array.isArray(grounding?.webSearchQueries)) queries += grounding.webSearchQueries.length;
      if (Array.isArray(grounding?.groundingChunks)) sources += grounding.groundingChunks.length;
    }
    if (!['STOP','MAX_TOKENS'].includes(finish)) return { ok: false, timings: response.timings, error: { code: stream && !finish ? 'INFER_STREAM_ERROR' : 'INFER_BAD_JSON' } };
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
    const result = { ok: true, text, reasoningLength, done: true, doneReason: finish === 'STOP' ? 'stop' : 'length', timings: response.timings,
      // Whether this answer was looked up; such a text is not something she said about herself.
      grounded: queries > 0 || sources > 0, tokens: { prompt_eval_count: count(usage.promptTokenCount),
        provider_prompt_tokens: count(usage.promptTokenCount), provider_cached_tokens: count(usage.cachedContentTokenCount),
        eval_count: count(usage.candidatesTokenCount), search_queries: queries, search_sources: sources } };
    if (!text) return { ...result, ok: false, error: { code: reasoningLength ? 'INFER_EMPTY_WITH_REASONING' : 'INFER_BAD_JSON' } };
    return result;
  }
  async function health() {
    const result = await request(model, null, { method: 'GET' });
    if (!result.ok) return result;
    return { ok: true, json: { data: [{ id: result.json.name }] } };
  }
  return { call, health };
}
