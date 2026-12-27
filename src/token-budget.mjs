// How much fits into one call. Counts are estimates on the safe side: bytes of text divided by the
// profile's bytes per token, plus a fixed reservation for every image and every second of audio.
const MEDIA_TOKENS = { image: 4096, audio_per_second: 40 };
const DEFAULT_SECONDS = 300;
const MESSAGE_OVERHEAD = 16;
// Kept free beside the answer: day marks, the service's own framing, a short instruction added for a retry.
const SAFETY_MARGIN = 2048;

export const bytesPerToken = profile => profile.text_bytes_per_token ?? 1;

function mediaTokens(media, profile) {
  const cost = { ...MEDIA_TOKENS, ...profile.media_tokens };
  return media.reduce((sum, item) => sum + (item.kind === 'image' ? cost.image : Math.ceil((item.seconds ?? DEFAULT_SECONDS) * cost.audio_per_second)), 0);
}

export const estimateTokens = (messages, profile) => messages.reduce((sum, { content, media = [] }) =>
  sum + Math.ceil(Buffer.byteLength(content, 'utf8') / bytesPerToken(profile)) + MESSAGE_OVERHEAD + mediaTokens(media, profile), 0);

// Tokens left for the input of a call. A reply reserves at least 512 for its answer.
export function inputBudget(profile, endpoint, role = 'reply') {
  const answer = Math.max(profile.roles[role].num_predict, role === 'reply' ? 512 : 0) + (endpoint.reasoning_reserve_tokens ?? 0);
  const explicit = endpoint.extra_body?.max_tokens;
  return (profile.context_window_tokens ?? profile.context_tokens) - Math.max(answer, Number.isSafeInteger(explicit) ? explicit : 0) - SAFETY_MARGIN;
}

// Drops entries until fits(lists) says yes. `lists` is ordered from what can go first to what should stay
// longest; every list loses its last entries first. Nothing is touched when everything fits.
export function dropUntil(lists, fits) {
  const kept = lists.map(list => [...list]);
  for (const list of kept) while (list.length && !fits(kept)) list.pop();
  return kept;
}
