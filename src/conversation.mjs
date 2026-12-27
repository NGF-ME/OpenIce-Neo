// One turn: his message or messages in, her reply out, everything stored together.
import { NEAR_REPEAT_LINES, isNearRepeat } from './near-repeat.mjs';
import { pickFallback } from './fallback.mjs';
import { UNSURE } from './past-recall.mjs';
import { userReturned } from './proactive.mjs';
import { borrowedUserExperiences, hasTechnicalSelfDisclosure, hasUnrealPhysicalProvision, isBackstageInstruction, isExactEcho } from './reply-guards.mjs';
import { stripLeadingTime } from './reply-text.mjs';

export const CLOSED_REPLY = '关系已结束';
const TRY_AGAIN = '刚才拟的话没能发出去。只看他最后这一句，用一两句话自然地接住它；不用解释，也不用提刚才的事。';
const MAX_BUBBLES = 3;
const ECHO_REPLIES = 60;
const OWN_FACTS = 80;

// A text that was checked in every way that applies to a message of hers, whether a reply or not.
export const unfit = (text, { echo, lines, minEchoChars, maxEchoReplies }) => !text || isExactEcho(text, echo, { maxAssistants: maxEchoReplies, minChars: minEchoChars })
  || isNearRepeat(text, lines) || hasTechnicalSelfDisclosure(text) || hasUnrealPhysicalProvision(text);

export function createConversation({ db, name, cleanReply, isOverride, window, turns, ledger, messages, queue, attachments, selfMemory,
  emotions, proactive, perceive, recall, background, diary, clock, random }) {
  // Not mentioned in the prompt. Where a model uses it in answer to several messages, it separates bubbles.
  const SEPARATOR = `⟦${name}分条⟧`;

  function withoutTime(text) {
    const { text: rest, count } = stripLeadingTime(text);
    if (count) turns.event('generate', 'leading_time_stripped', { count });
    return rest;
  }
  function withoutSeparator(text) {
    if (text.includes(SEPARATOR)) turns.event('generate', 'split_marker_stripped');
    return text.replaceAll(SEPARATOR, '');
  }

  async function write(request) {
    const response = await turns.infer('reply', { messages: request, stream: true });
    if (!response.ok) throw new Error(`模型调用失败：${response.error?.code ?? '原因不明'}`);
    const text = withoutTime(cleanReply(response.text));
    if (!response.done || !text) throw new Error('模型的回复不完整');
    turns.event('generate', 'generate_done', { done_reason: response.doneReason });
    return text;
  }

  async function compose(turn, content, users, request, visible) {
    const echo = messages.lastReplies(ECHO_REPLIES), lines = messages.lastLines(NEAR_REPEAT_LINES), own = selfMemory.active(OWN_FACTS);
    const hisWords = [...visible.filter(row => row.role === 'user').map(row => row.content), content];
    const invalid = text => unfit(text, { echo, lines, minEchoChars: 12, maxEchoReplies: ECHO_REPLIES }) || borrowedUserExperiences(text, hisWords, own).length > 0;
    const recalled = recall.addRecall(request, { users, visible });
    const again = () => write([...request, { role: 'user', content: TRY_AGAIN }]);

    let draft = await write(request);
    if (recalled) {
      try {
        const checked = await recall.check(draft, { user: content, visible, recalled });
        if (checked !== draft) turn.grounded = false;
        draft = checked;
      } catch { turns.event('review', 'review_failed'); turn.grounded = false; draft = UNSURE; }
    }
    if (invalid(draft)) {
      turns.event('generate', 'reject:echo');
      turn.retries++;
      draft = await again();
    }
    if (invalid(draft)) {
      const started = Date.now();
      try { draft = await again(); } catch { draft = ''; }
      if (!invalid(draft)) turns.event('fallback', 'fallback:regen', { category: '复读' }, Date.now() - started);
      else {
        turns.event('fallback', 'fallback:pool', { category: '复读' });
        turn.grounded = false;
        draft = pickFallback(content, echo);
      }
    }
    return { draft, invalid };
  }

  // users: [{ content, request_id, created_at }]. Stores his messages, her replies and all that follows from
  // them in one transaction.
  function store(turn, { users, replies, channel, startedAt, proactiveState }) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const at = clock.iso();
      const saved = users.map(user => {
        const id = messages.insert('user', user.content, user.created_at, user.request_id);
        attachments.bind(user.request_id, id);
        queue.complete(user.request_id);
        return { id, content: user.content, created_at: user.created_at };
      });
      const replyIds = replies.map(reply => {
        const id = messages.insert('assistant', reply, at);
        // Something she looked up is not a fact about her own life.
        if (turn?.grounded) messages.markGrounded(id); else if (turn) selfMemory.ingest(reply, { messageId: id, at });
        return id;
      });
      if (proactiveState) proactive.save(proactiveState, Date.parse(at));
      const turnId = ledger.record({ channel, startedAt, endedAt: at, userCount: users.length, userIds: saved.map(row => row.id), assistantIds: replyIds,
        outcome: turn ? 'sent' : 'closed', turn });
      if (turn) for (const row of saved) background.add(row.id, turnId, at, { skip: isBackstageInstruction(row.content) });
      db.exec('COMMIT');
      return saved;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  // Answers her reply as a list of bubbles. batch: queued messages; otherwise one direct message.
  // onReply is called with every bubble once it is stored.
  async function reply(content, { requestId = null, receivedAt = null, batch = null, onReply = () => {} } = {}) {
    const startedAt = clock.iso(), channel = batch ? 'queued' : 'direct';
    if (emotions.closed()) {
      if (batch) closeOff(batch);
      onReply(CLOSED_REPLY);
      return [CLOSED_REPLY];
    }
    return turns.run(async turn => {
      try {
        const users = batch ?? [{ content, request_id: requestId, created_at: receivedAt ?? startedAt }];
        const lastId = messages.lastId();
        const pending = users.map((user, index) => ({ ...user, id: lastId + index + 1, role: 'user', attachments: attachments.forRequest(user.request_id) }));
        await perceive(pending.flatMap(row => row.attachments));
        const shown = await window.prepare(pending);
        // Preparing may have analysed the last window, and with it the relationship may have ended.
        if (emotions.closed()) { onReply(CLOSED_REPLY); return [CLOSED_REPLY]; }
        const { draft, invalid } = await compose(turn, content, users, shown.messages, shown.rows.filter(row => row.id <= lastId));
        const replies = (batch ? draft.split(SEPARATOR).slice(0, MAX_BUBBLES) : [draft]).map(withoutTime).map(withoutSeparator).filter(text => text.trim());
        if (!replies.length || replies.some(invalid)) throw new Error('CTX_REPLY_REJECTED');
        const proactiveState = isOverride(content) ? null : userReturned(proactive.load(), content, clock.now(), random.float);
        const saved = store(turn, { users, replies, channel, startedAt, proactiveState });
        diary.userWrote(saved);
        background.maintain();
        for (const text of replies) onReply(text);
        return replies;
      } catch (error) {
        ledger.record({ channel, status: 'failed', startedAt, userCount: batch?.length ?? 1, errorCode: 'CTX_REPLY_FAILED', turn });
        throw error;
      }
    });
  }
  // Messages still waiting when the relationship ended get the same short answer, without asking the model.
  const closeOff = users => store(null, { users, replies: [CLOSED_REPLY], channel: 'queued', startedAt: clock.iso() });
  return { reply, closeOff, withoutTime, withoutSeparator };
}
