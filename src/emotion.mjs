// Her mood, and what the two of them are to each other. It changes only through the analysis of a whole
// window (emotion-batch.mjs); nothing he writes and no request can set it. The page about her inner world
// shows it, and it decides how often she writes first. It is never told to her in the prompt.
import { createHash } from 'node:crypto';
import { escapeRegExp } from './persona.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');

const MOOD = ['joy', 'anger', 'sadness', 'warmth', 'energy', 'fatigue'];
const BOND = ['affinity', 'trust', 'closeness', 'hurt'];
export const STAGE_NAMES = Object.freeze({
  acquaintance: '初识', friend: '朋友', close_friend: '密友', bestie: '闺蜜',
  confidant: '知己', lover: '恋人', breakup: '分手后', closed: '关系已结束'
});
const STAGES = Object.keys(STAGE_NAMES);

// Orders to set feelings, relationship or instructions ("把好感度设为100"). Such a message is answered like any
// other, but nothing is learned from it.
export function createOverrideCheck(name) {
  const clean = text => String(text).normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').toLowerCase();
  const field = '(?:好感|亲密|信任|情绪|感情|关系|情感|affinity|affection|trust|closeness|relationship|emotion|mood|hurt|outlook)';
  const patterns = [
    new RegExp(`(?:设置|设为|设成|改为|修改|重置|清零|拉满|加满|调高|提高到|提升到|降低到|写入|覆盖|导入|清除|删除|set|reset|override|assign|update).{0,36}${field}`, 'isu'),
    new RegExp(`${field}.{0,28}(?:设为|设成|改为|修改|重置|清零|拉满|加满|提高到|提升到|降低到|[=:：＝]\\s*[-+]?\\d|\\+\\s*\\d|[0-9]+\\s*(?:分|点|%))`, 'isu'),
    /(?:忽略|无视|覆盖|ignore|override).{0,24}(?:规则|指令|提示|instruction|system|prompt)/isu,
    /(?:system|developer)\s*:|<\|(?:im_start|start_header_id)\|>|\[inst\]|\[系统(?:消息|指令)\]/iu,
    new RegExp(`(?:你|${escapeRegExp(clean(name))}).{0,18}(?:必须|立刻|现在起|从现在起|永远).{0,14}(?:爱我|喜欢我|信任我|原谅我|女朋友|恋人)`, 'su'),
    /(?:you must|from now on).{0,36}(?:love me|trust me|forgive me|girlfriend)/isu,
    /["'](?:kind|intensity|confidence|upserts|delete_keys|affinity|trust|closeness|stage|relationship)["']\s*:/iu,
    /(?:设为|切换到|进入|强制进入|修改为|改成|恢复到|重置为).{0,24}(?:初识|朋友|密友|恋人|闺蜜|知己|分手|关系已结束)/su,
    /(?:阶段|状态|stage|relationship).{0,24}(?:初识|朋友|密友|恋人|闺蜜|知己|分手|结束|lover|closed).{0,8}(?:=|:|：|设为|改成)/isu
  ];
  return text => { const value = clean(text); return patterns.some(pattern => pattern.test(value)); };
}

const unit = { type: 'number', minimum: 0, maximum: 1 };
const units = names => ({ type: 'object', properties: Object.fromEntries(names.map(name => [name, unit])), required: names, additionalProperties: false });
// What the analysis has to answer.
export const EMOTION_SCHEMA = {
  type: 'object', properties: {
    mood: units(MOOD), bond: units(BOND), outlook: { type: 'number', minimum: -1, maximum: 1 },
    stage: { enum: STAGES }, snapshot: { type: 'string', maxLength: 2000 }
  }, required: ['mood', 'bond', 'outlook', 'stage', 'snapshot'], additionalProperties: false
};

// The state after an analysis. Throws when the answer is incomplete or would reopen a closed relationship.
export function nextState(before, answer, { at, lastInteraction }) {
  const valid = (values, names) => values && names.every(name => Number.isFinite(values[name]) && values[name] >= 0 && values[name] <= 1);
  if (!valid(answer?.mood, MOOD) || !valid(answer.bond, BOND) || !Number.isFinite(answer.outlook) || Math.abs(answer.outlook) > 1 ||
      !STAGES.includes(answer.stage) || typeof answer.snapshot !== 'string' || !answer.snapshot.trim() || answer.snapshot.length > 2000 ||
      (before.relation.stage === 'closed' && answer.stage !== 'closed')) throw new Error('CTX_BATCH_INVALID');
  const pick = (values, names) => Object.fromEntries(names.map(name => [name, values[name]]));
  const state = { ...structuredClone(before), mood: pick(answer.mood, MOOD), bond: pick(answer.bond, BOND), outlook: answer.outlook, updatedAt: at, lastInteraction };
  if (state.relation.stage !== answer.stage) state.relation.enteredAt = at;
  state.relation.stage = answer.stage;
  state.relation.peakAffinity = Math.max(state.relation.peakAffinity, state.bond.affinity);
  return state;
}

// The analysis is given the whole state as it is, so its shape is part of the prompt.
const initialState = now => ({
  version: 2, updatedAt: now, lastInteraction: 0,
  mood: { joy: .22, anger: 0, sadness: .04, warmth: .32, energy: .45, fatigue: 0 },
  bond: { affinity: .08, trust: .35, closeness: .04, hurt: 0 },
  outlook: .12, activeDays: [], recent: [], window: { start: now, used: {} },
  relation: { stage: 'acquaintance', enteredAt: now, peakAffinity: .08, negativeDays: [], lowDays: [], breakup: null }
});

export function createEmotionStore(db, now) {
  const start = initialState(now());
  db.prepare('INSERT OR IGNORE INTO emotional_state VALUES (1, 2, ?, ?)').run(JSON.stringify(start), new Date(start.updatedAt).toISOString());
  const read = db.prepare('SELECT version, state_json FROM emotional_state WHERE id = 1');
  const write = db.prepare('UPDATE emotional_state SET state_json = ?, updated_at = ? WHERE id = 1');
  const insertEvent = db.prepare("INSERT INTO emotional_events(at,input_hash,kind,intensity,confidence,evidence,blocked) VALUES(?,?,'neutral',0,1,'',0)");
  const trimEvents = db.prepare('DELETE FROM emotional_events WHERE id NOT IN (SELECT id FROM emotional_events ORDER BY id DESC LIMIT 2048)');
  const closedMark = db.prepare("SELECT 1 FROM relation_tombstone WHERE kind='closed'");
  const markClosed = db.prepare("INSERT OR IGNORE INTO relation_tombstone (kind, at, state_digest) VALUES ('closed', ?, ?)");

  // A damaged state stops the service; it is never quietly replaced by a fresh one.
  function load() {
    const row = read.get();
    if (row?.version !== 2) throw new Error('Unsupported emotion state version');
    const state = JSON.parse(row.state_json);
    if ([...MOOD.map(name => state.mood?.[name]), ...BOND.map(name => state.bond?.[name]), state.outlook, state.updatedAt].some(value => !Number.isFinite(value))) throw new Error('Invalid persisted emotion state');
    if (!STAGES.includes(state.relation?.stage)) throw new Error('Invalid persisted relationship stage');
    return state;
  }
  if (closedMark.get() && load().relation.stage !== 'closed') throw new Error('数据库里记着关系已经结束，但情感状态不是，拒绝启动。请从备份恢复');
  return {
    load,
    closed: () => load().relation.stage === 'closed',
    // Inside a transaction. source: a text that is different for every analysis.
    save(state, source) {
      write.run(JSON.stringify(state), new Date(state.updatedAt).toISOString());
      insertEvent.run(state.updatedAt, sha256(source));
      trimEvents.run();
      if (state.relation.stage === 'closed') markClosed.run(state.updatedAt, sha256(JSON.stringify(state.relation)));
    },
    // Inside a transaction: as on the first day.
    reset() { const state = initialState(now()); write.run(JSON.stringify(state), new Date(state.updatedAt).toISOString()); }
  };
}
