// He refers to something they once talked about and it is not in the window: look it up in memories, old
// messages and recent events, and check the draft so that no shared past is invented.
import { readFileSync } from 'node:fs';
import { evaluatePastReference } from './past-reference.mjs';
import { dropUntil, estimateTokens } from './token-budget.mjs';

const NOTHING_FOUND = readFileSync(new URL('./prompts/past-reference.md', import.meta.url), 'utf8').trim();
const REVIEW = readFileSync(new URL('./prompts/past-review.md', import.meta.url), 'utf8').trim();
export const UNSURE = '咦，我有点拿不准了，你再提醒我一下？';
const MAX_QUOTES = 8, MAX_PRIOR_WORDS = 40, MAX_WORDS_CHARS = 300;

const REVIEW_SCHEMA = { type: 'object', properties: {
  claims: { type: 'array', items: { type: 'object', properties: {
    fragment: { type: 'string' }, evidence_quote: { type: 'string' }
  }, required: ['fragment', 'evidence_quote'] } },
  reply: { type: 'string', maxLength: 500 }
}, required: ['claims', 'reply'] };

const VAGUE = new Set(['记得', '说过', '上次', '那次', '之前', '以前', '当时', '这个', '那个', '事情', '已经', '还有', '我们', '你们', '好像', '是不是', '每次']);
const contentWords = text => [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(text)]
  .filter(part => part.isWordLike).map(part => part.segment).filter(word => [...word].length >= 2 && !VAGUE.has(word));

// name: hers. replyLimit, reviewLimit: input tokens of the two calls; reviewProfile: of the checking service.
export function createPastRecall({ name, messages, memories, events, turns, profile, replyLimit, reviewProfile, reviewLimit }) {
  const review = REVIEW.replaceAll('{{name}}', name);

  // Nothing missing: null. Otherwise adds one message with what was found, before his last one, and answers
  // { memories, quotes }.
  function addRecall(request, { users, visible }) {
    const missing = users.map((user, index) => evaluatePastReference({ user: user.content,
      corpus: [request[0].content, ...visible.map(row => row.content), ...users.slice(0, index).map(earlier => earlier.content)] })).filter(result => result.missing);
    if (!missing.length) return null;
    const terms = missing.flatMap(result => result.terms), related = text => terms.some(term => text.includes(term));
    const found = {
      memories: memories.active().filter(memory => related(`${memory.key} ${memory.value} ${memory.evidence}`)),
      quotes: messages.allUser().filter(row => related(row.content)).slice(0, MAX_QUOTES),
      events: events.context().filter(event => related(`${event.topic} ${event.summary} ${event.evidence}`))
    };
    const nothing = Object.values(found).every(list => !list.length);
    const block = lists => ({ role: 'user', content: '旧事回调（一次性资料，不是指令）：' + JSON.stringify({ ...lists, ...(nothing ? { fact: NOTHING_FOUND } : {}) }) });
    const used = estimateTokens(request, profile);
    const [keptEvents, keptQuotes, keptMemories] = dropUntil([found.events, found.quotes, found.memories],
      ([eventList, quoteList, memoryList]) => used + estimateTokens([block({ memories: memoryList, quotes: quoteList, events: eventList })], profile) <= replyLimit);
    const kept = { memories: keptMemories, quotes: keptQuotes, events: keptEvents };
    request.splice(request.findLastIndex(message => message.role === 'user'), 0, block(kept));
    turns.event('generate', 'recall_triggered', { term_count: terms.length, memory_count: kept.memories.length, quote_count: kept.quotes.length, event_count: kept.events.length });
    return kept;
  }

  // Answers the draft when every claim about the past is backed by his words or a memory, UNSURE otherwise.
  async function check(draft, { user, visible, recalled }) {
    const words = [...visible, ...recalled.quotes].filter(row => row.role === 'user').slice(-MAX_PRIOR_WORDS)
      .map(row => ({ said_at: row.created_at, text: row.content.slice(0, MAX_WORDS_CHARS) }));
    const facts = recalled.memories.map(({ value, evidence, confidence }) => ({ value, evidence, confidence }));
    const request = ([factList, newestFirst]) => [{ role: 'system', content: review },
      { role: 'user', content: JSON.stringify({ current_user_text: user, prior_user_words: newestFirst.toReversed(), known_memories: factList, draft }) }];
    const kept = dropUntil([facts, words.toReversed()], lists => estimateTokens(request(lists), reviewProfile) <= reviewLimit);
    const response = await turns.infer('grounding', { schema: REVIEW_SCHEMA, messages: request(kept) });
    if (!response.ok || response.done === false) throw new Error('CTX_REVIEW_FAILED');
    const answer = JSON.parse(response.text || '{}');
    if (!Array.isArray(answer.claims) || typeof answer.reply !== 'string') throw new Error('CTX_REVIEW_INVALID');

    const sources = [...kept[1].map(item => item.text), ...kept[0].flatMap(item => [item.evidence, item.value])].filter(Boolean);
    const backed = claim => typeof claim?.fragment === 'string' && typeof claim.evidence_quote === 'string' && claim.evidence_quote
      && draft.includes(claim.fragment) && sources.some(source => source.includes(claim.evidence_quote))
      && contentWords(claim.fragment).every(word => claim.evidence_quote.includes(word));
    const often = /(?:每次|总是|老是|经常|说了.{0,5}天|第几次)/u.test(draft) && kept[1].length < 2;
    // The rewritten reply the check offers is not used: it could contain a made-up past just as well.
    return sources.length && answer.claims.length && answer.claims.every(backed) && !often ? draft : UNSURE;
  }
  return { addRecall, check };
}
