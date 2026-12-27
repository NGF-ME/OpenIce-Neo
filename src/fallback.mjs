// The last resort when the model twice failed to write something that can be sent: a short stock phrase that
// fits the kind of sentence he ended with, and that she has not used lately.
import pool from './prompts/fallback-pool.json' with { type: 'json' };

function sentenceType(text) {
  const end = text.trim();
  if (/[?？吗呢吧]$/u.test(end)) return 'question';
  return /[!！]$/u.test(end) ? 'exclaim' : 'statement';
}

// recent: her last replies, oldest first.
export function pickFallback(text, recent) {
  const phrases = pool[sentenceType(text)];
  return phrases.find(phrase => !recent.includes(phrase)) ?? phrases.toSorted((a, b) => recent.indexOf(a) - recent.indexOf(b))[0];
}
