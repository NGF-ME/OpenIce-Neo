// The stretch of chat the model sees. It begins at a fixed message and only grows at the end, so that the
// beginning of every request stays the same. When it is nearly full a new window opens: the last one is
// analysed (emotion-batch.mjs), the recent turns are carried over, and the system text is written anew.
import { mediaText } from './attachments.mjs';
import { showOldReply } from './history-view.mjs';
import { stripLeadingTime } from './reply-text.mjs';
import { estimateTokens } from './token-budget.mjs';

const CARRY_DAYS = 2, CARRY_TOKENS = 50_000;
const NEARLY_FULL = .85;
const MEDIA_BUDGET = { max_items: 40, max_bytes: 8 * 1024 * 1024 };
const LOOKED_UP = '[她查过资料后的回复，略]';

// Which originals of a carried-over turn would be kept, newest first, within the budget.
function selectMedia(rows, budget) {
  const kept = new Set();
  let bytes = 0;
  for (const row of [...rows].reverse()) {
    if (kept.size + 1 > budget.max_items || bytes + row.bytes > budget.max_bytes) continue;
    kept.add(row.id);
    bytes += row.bytes;
  }
  return kept;
}
// Over budget: the oldest originals are dropped until half of it is free, so that this happens rarely.
function overBudget(rows, budget, pinned) {
  const drop = [];
  let items = rows.length, bytes = rows.reduce((sum, row) => sum + row.bytes, 0);
  if (items <= budget.max_items && bytes <= budget.max_bytes) return drop;
  for (const row of rows) {
    if (items <= Math.floor(budget.max_items * .5) && bytes <= Math.floor(budget.max_bytes * .5)) break;
    if (pinned.has(row.id)) continue;
    drop.push(row.id);
    items--;
    bytes -= row.bytes;
  }
  return drop;
}

// allRows(): all messages the model may see. sees(kind): can the reply service take such originals?
// prelude({ visible, start, reason, recap }) writes the system text. analyze(messages, reason, options)
// answers the recap of a window, or null. personaDigest changes when the persona card does.
export function createContextWindow({ db, profile, limit, attachments, allRows, sees, now, time, prelude, personaDigest, analyze, stopping, event }) {
  const write = db.prepare('INSERT INTO context_window VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json');
  const stored = db.prepare('SELECT state_json FROM context_window WHERE id=1').get();
  const lastMessageId = db.prepare('SELECT COALESCE(max(id),0) AS id FROM messages');
  const budget = profile.media_budget ?? MEDIA_BUDGET;
  let state = stored ? JSON.parse(stored.state_json) : null;
  const save = () => write.run(JSON.stringify(state));

  const mediaOf = rows => rows.flatMap(row => row.attachments ?? attachments.forMessage(row.id));
  const originals = (rows, dropped) => { const gone = new Set(dropped); return mediaOf(rows).filter(item => sees(item.kind) && !gone.has(item.id)); };

  // One message as the model sees it. It depends on nothing but the message and `kept`.
  function project(rows, kept) {
    return rows.map(row => {
      const media = [], instead = [];
      for (const item of mediaOf([row])) kept.has(item.id) ? media.push(item) : instead.push(mediaText(item));
      const text = row.role === 'assistant' ? showOldReply(stripLeadingTime(row.content).text) : `[${time.timeKey(row.created_at)}] ${row.content}`;
      return { id: row.id, role: row.role, created_at: row.created_at, grounded: Boolean(row.grounded), content: [text, ...instead].join('\n'), media };
    });
  }
  function toMessages(system, projected) {
    const messages = [{ role: 'system', content: system }];
    let previous = null;
    for (const row of projected) {
      const day = time.dayKey(row.created_at);
      if (day !== previous) messages.push({ role: 'user', content: `—— ${day} ——` });
      previous = day;
      messages.push({ role: row.role, content: row.content, ...(row.media.length ? { media: attachments.media(row.media) } : {}) });
    }
    return messages;
  }
  const size = (system, projected) => estimateTokens([{ content: system }, ...projected], profile);

  // What the current window shows, with messages that are not stored yet at the end.
  function view(pending = []) {
    const rows = [...allRows().filter(row => row.id >= (state?.start ?? 0)), ...pending];
    const kept = new Set(originals(rows, state?.compacted ?? []).map(item => item.id));
    return { rows, kept, projected: project(rows, kept) };
  }
  const forAnalysis = () => toMessages(state.system, view().projected.map(row => row.grounded ? { ...row, content: LOOKED_UP } : row));

  // The most recent whole turns, within two days and a token ceiling.
  function carryOver(rows, pending) {
    const latest = pending.at(-1)?.created_at ?? rows.at(-1)?.created_at ?? now();
    const cutoff = Date.parse(latest) - CARRY_DAYS * 86_400_000;
    const turns = [];
    for (const [index, row] of rows.entries()) {
      if (!turns.length || (row.role === 'user' && rows[index - 1].role === 'assistant')) turns.push([]);
      turns.at(-1).push(row);
    }
    const kept = [];
    let tokens = 0;
    for (const turn of turns.reverse()) {
      tokens += estimateTokens(project(turn, selectMedia(originals(turn, []), budget)), profile);
      if (Date.parse(turn[0].created_at) < cutoff || tokens > Math.min(CARRY_TOKENS, limit * .5)) break;
      kept.unshift(...turn);
    }
    return kept;
  }

  // Opens a new window. keepRows keeps everything the old one still shows and only writes the system text
  // anew. analysis: 'required' fails when the old window cannot be analysed; 'optional' then opens without a
  // recap; 'none' carries the old recap on. Answers false when another window came first.
  async function open(reason, pending = [], { signal = null, beforeApply = null, keepRows = false, analysis = 'required' } = {}) {
    const old = state;
    let recap = old?.snapshot ?? '', failed = false;
    if (old && analysis !== 'none') {
      recap = await analyze(forAnalysis(), reason, { signal, valid: () => state === old && !signal?.aborted });
      failed = recap === null;
      if (failed && (analysis === 'required' || stopping())) throw new Error('CTX_BATCH_FAILED');
      recap ??= '';
    }
    await beforeApply?.();
    if (signal?.aborted || state !== old) return false;
    const before = allRows().filter(row => !old || row.id >= old.start);
    const keepAll = keepRows && Boolean(old);
    let rows = !keepAll && (old || estimateTokens(project(before, new Set()), profile) > limit) ? carryOver(before, pending) : before;
    const pinned = new Set(mediaOf(pending).map(item => item.id)), tooLarge = [];
    let next;
    for (;;) {
      const start = keepAll && rows.length === before.length ? old.start : rows[0]?.id ?? lastMessageId.get().id + 1;
      const shown = [...rows, ...pending];
      const compacted = [...old?.compacted ?? overBudget(originals(shown, []), budget, pinned), ...tooLarge];
      const system = prelude({ visible: new Set(shown.map(row => row.id)), start, reason, recap });
      const kept = originals(shown, compacted).map(item => item.id);
      next = { start, system, snapshot: recap, persona: personaDigest, generation: (old?.generation ?? 0) + 1, day: old?.day ?? time.dayKey(now()),
        compacted };
      if (size(system, project(shown, new Set(kept))) <= limit) break;
      if (rows.length) {
        const cut = rows.findIndex((row, index) => index > 0 && row.role === 'user' && rows[index - 1].role === 'assistant');
        rows = cut < 0 ? [] : rows.slice(cut);
      } else if (kept.length) tooLarge.push(kept[0]);   // his new pictures alone are too much
      else throw new Error('CTX_WINDOW_INPUT_TOO_LARGE');
    }
    const dropped = next.compacted.length - (old?.compacted.length ?? 0);
    state = next;
    save();
    if (dropped) event('media_compaction', { count: dropped });
    event('window_rollover', { reason, generation: state.generation, start_id: state.start,
      removed: keepAll ? before.length - rows.length : old ? Math.max(0, state.start - old.start) : 0, ...(keepRows ? { keep_rows: true } : {}), ...(failed ? { analysis_failed: true } : {}) });
    return true;
  }

  function compact(pending) {
    const { rows } = view(pending);
    const drop = overBudget(originals(rows, state.compacted), budget, new Set(mediaOf(pending).map(item => item.id)));
    if (!drop.length) return;
    state.compacted = [...state.compacted, ...drop];
    save();
    event('media_compaction', { count: drop.length });
  }

  // Everything needed for a reply to `pending`: { rows, messages, projected }.
  async function prepare(pending = []) {
    if (!state) await open('initial', pending);
    else if (state.persona !== personaDigest) await open('persona_changed', pending, { keepRows: true, analysis: 'none' });
    compact(pending);
    let shown = view(pending);
    if (size(state.system, shown.projected) > limit) {
      // He is waiting for an answer, so a service that fails at the analysis must not stop it.
      await open('token_budget', pending, { analysis: 'optional' });
      shown = view(pending);
      if (size(state.system, shown.projected) > limit) throw new Error('CTX_WINDOW_INPUT_TOO_LARGE');
    }
    return { ...shown, messages: toMessages(state.system, shown.projected) };
  }
  // Once a day the mood is analysed without opening a new window.
  async function daily({ signal }) {
    const today = time.dayKey(now()), before = state;
    if (state.day === today) return;
    state.day = today;
    save();
    const recap = await analyze(forAnalysis(), 'daily', { signal, valid: () => state === before && !signal?.aborted });
    if (recap !== null && state === before && !signal?.aborted) { state.snapshot = recap; save(); }
  }
  // Background work between turns. beforeApply waits until nobody is talking.
  async function maintain({ signal, beforeApply }) {
    if (!state || signal.aborted) return;
    await daily({ signal });
    if (signal.aborted) return;
    if (size(state.system, view().projected) >= limit * NEARLY_FULL) await open('token_budget_background', [], { signal, beforeApply });
  }

  // The chat begins anew; the stored window has been deleted.
  function forget() { state = null; }

  return { prepare, maintain, open, forget, view, info: () => ({ generation: state.generation, start: state.start }) };
}
