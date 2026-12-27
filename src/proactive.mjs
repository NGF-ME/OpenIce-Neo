// When she writes first. Pure rules over a small stored state: a daily rhythm with some chance in it,
// no more than two unanswered ones a day, and patience when he said that he would be away. With `neglect` she
// also takes it to heart when he leaves her messages unanswered.
const HOUR = 3_600_000, DAY = 24 * HOUR;
const KEEP_DAYS = 21, KEEP_ITEMS = 30;
const between = (low, high, random) => low + (high - low) * random();
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

const SEGMENTS = ['深夜', '早晨', '上午', '中午', '下午', '晚上', '夜间'];
const CHANCE = { 深夜: .035, 早晨: .7, 上午: .45, 中午: .7, 下午: .78, 晚上: .82, 夜间: .48 };

// The hours at which one part of the day passes into the next; a little different every day.
const daySegments = (day, random) => ({ day, boundaries: [7, 9, 11.5, 14, 17, 21].map(hour => hour + between(-1, 1, random)) });

function segmentAt(clock, dayPlan) {
  const [hours, minutes, seconds] = clock.local_time.split(':').map(Number);
  const hour = hours + minutes / 60 + seconds / 3600;
  const index = dayPlan.boundaries.findIndex(boundary => hour < boundary);
  return SEGMENTS[index < 0 ? 6 : index];
}

export const initialProactiveState = (now, clock, random) => ({
  version: 1,
  dayPlan: daySegments(clock.local_date, random),
  nextAt: now + between(55 * 60_000, 3 * HOUR, random),
  quietUntil: now,
  initiatives: [],            // what she wrote first: { id, at, segment, repliedAt, dismissedAt }
  // The next four are only used with `neglect`.
  neglectAfter: between(1, 3, random) * DAY,
  lastPenaltyAt: 0,
  coldActive: false,          // several of her messages stayed unanswered and he has been away for days
  complaintPending: false,    // several stayed unanswered
  absenceNotice: null         // he said that he would be away: { kind, statedAt, untilAt }
});

export function isGoingToSleep(text) {
  return /(?:我要|我先|准备|打算|该|得|先去|马上|现在|快要).{0,6}(?:睡了|睡觉|休息了|入睡)|(?:晚安|先睡了|去睡了|睡啦)/u.test(text);
}

const CAUSES = [
  ['illness', /生病|病了|病得|发烧|住院|感冒|身体不舒服|身体不好|手术|看病|就医/u],
  ['emotional', /心情.{0,4}(?:差|糟|不好)|情绪.{0,4}(?:低落|崩溃)|沮丧|抑郁|难过得|崩溃/u],
  ['technical', /没网|断网|网络故障|系统故障|服务器.{0,4}(?:坏|故障)|手机.{0,4}(?:坏|没电|送修)|设备故障|无法登录/u],
  ['travel', /出差|旅行|坐飞机|坐火车|外地办事/u],
  ['sleep', /睡觉|睡会|睡一觉|补觉|午睡|先睡了|睡着|休息一会|休息了/u],
  ['meeting', /开.{0,3}会|会议|上课|考试|面试/u],
  ['work', /加班|工作|赶项目|赶(?:作业|论文|进度)|照顾|家里有事|处理事情|忙/u]
];
const HARDSHIP = new Set(['illness', 'emotional', 'technical']);

function noticeDuration(value, kind) {
  const digits = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 几: 3 };
  const explicit = value.match(/([一二两三四五六七八九十几\d]+)\s*(?:个)?(小时|天|周|星期|月)/u);
  if (explicit) {
    const count = Number(explicit[1]) || digits[explicit[1]];
    const unit = { 小时: HOUR, 天: DAY, 周: 7 * DAY, 星期: 7 * DAY, 月: 30 * DAY }[explicit[2]];
    if (Number.isFinite(count)) return clamp(count * unit + 6 * HOUR, 8 * HOUR, 30 * DAY);
  }
  if (/后天|明天/u.test(value)) return 2 * DAY;
  if (/这几天|接下来几天|一阵子|近期/u.test(value)) return 5 * DAY;
  return { sleep: 12 * HOUR, meeting: 12 * HOUR, work: DAY,
    travel: 7 * DAY, illness: 7 * DAY, emotional: 7 * DAY, technical: 7 * DAY }[kind];
}

// "我明天出差" -> he will be away. It holds until he writes again; untilAt only changes how often she writes.
export function plannedAbsence(text, now) {
  const value = String(text).normalize('NFKC');
  if (/假如|如果|比如|例如|举例|小说|他说|她说|别人说|假设|不去|不睡|不用|取消|改天再/u.test(value)) return null;
  const kind = CAUSES.find(([, pattern]) => pattern.test(value))?.[0];
  if (!kind) return null;
  const leaving = /我.{0,10}(?:要|得|先|去|准备|打算|马上|待会|等会|一会|即将).{0,18}(?:睡|休息|开.{0,3}会|上课|考试|加班|工作|出差|旅行|看病|就医|忙)|(?:明天|后天|接下来|待会|等会|马上).{0,18}(?:睡|休息|开.{0,3}会|上课|考试|加班|工作|出差|旅行|看病|就医|忙)/u.test(value);
  const unavailable = /(?:可能|估计|恐怕|不一定|没法|无法|不能|不会|不方便).{0,16}(?:回(?:你|消息)?|聊天|说话|上线|联系)|(?:几天|一阵子|这两天|这几天).{0,12}(?:不聊|不回|联系不上)|(?:联系不上|没网|断网)/u.test(value);
  if (!leaving && !unavailable) return null;
  return { kind, statedAt: now, untilAt: now + noticeDuration(value, kind) };
}

const recentItems = (items, now) => items.filter(item => now - item.at < KEEP_DAYS * DAY).slice(-KEEP_ITEMS);

// He wrote. Her last unanswered message counts as answered, older ones are let go, and she keeps quiet for
// some hours.
export function userReturned(original, text, now, random) {
  const state = structuredClone(original);
  const open = state.initiatives.filter(item => !item.repliedAt && !item.dismissedAt);
  for (const item of open) item[item === open.at(-1) ? 'repliedAt' : 'dismissedAt'] = now;
  state.absenceNotice = plannedAbsence(text, now);
  state.coldActive = false;
  state.complaintPending = false;
  state.quietUntil = Math.max(state.quietUntil, now + between(2, 5, random) * HOUR);
  state.nextAt = Math.max(state.nextAt, state.quietUntil);
  state.initiatives = recentItems(state.initiatives, now);
  return state;
}

// How strongly she is drawn to write: from their closeness, how long he has been away, and whether she is hurt.
function inclination(emotion, state, now, neglect) {
  const { bond, relation, lastInteraction } = emotion;
  const awayDays = lastInteraction ? Math.max(0, now - lastInteraction) / DAY : 0;
  const longing = clamp(Math.min(awayDays / 9, 1) * (.3 + bond.closeness * .55), 0, 1);
  const neglected = neglect && (state.coldActive || state.complaintPending) && !state.absenceNotice;
  const guarded = bond.hurt > .18 && bond.trust < .58;
  return (relation.stage === 'lover' ? .64 : .14 + clamp(bond.affinity, 0, 1) * .48)
    * (1 + Math.min(.15, longing * .18)) * (neglected && guarded ? .9 : 1);
}

// One look at the clock. Answers { state, send, segment, neglected }; neglected: she has just noticed that
// several of her messages stayed unanswered.
export function advanceProactive(original, { now, clock, emotion, lastUserAt, lastUserText, neglect = false }, random) {
  const state = structuredClone(original);
  if (state.dayPlan.day !== clock.local_date) state.dayPlan = daySegments(clock.local_date, random);
  state.initiatives = recentItems(state.initiatives, now);
  if (['closed', 'breakup'].includes(emotion.relation.stage)) return { state, send: false, neglected: false };
  state.absenceNotice ||= plannedAbsence(lastUserText, Date.parse(lastUserAt));
  const notice = state.absenceNotice, userGap = Math.max(0, now - Date.parse(lastUserAt));
  const unanswered = state.initiatives.filter(item => !item.repliedAt && !item.dismissedAt);
  const ignored = neglect && !notice && unanswered.filter(item => ['中午', '下午', '晚上'].includes(item.segment) && now - item.at >= 6 * HOUR).length >= 2;
  if (ignored && userGap >= state.neglectAfter) state.coldActive = true;
  const neglected = ignored && now - state.lastPenaltyAt >= DAY;
  if (neglected) { state.lastPenaltyAt = now; state.complaintPending = true; }

  // After the service was off for long, a missed message is not sent at once.
  if (now - state.nextAt > 6 * HOUR) state.nextAt = now + between(25 * 60_000, 95 * 60_000, random);
  if (now < state.nextAt || now < state.quietUntil) return { state, send: false, neglected };
  const segment = segmentAt(clock, state.dayPlan);
  const asleep = segment === '深夜' && isGoingToSleep(lastUserText) && userGap < 12 * HOUR ? .18 : 1;
  const away = notice ? (now <= notice.untilAt ? (HARDSHIP.has(notice.kind) ? .55 : .3) : .65) : 1;
  const send = userGap >= 90 * 60_000 && unanswered.filter(item => now - item.at < DAY).length < 2
    && now - (state.initiatives.at(-1)?.at || 0) >= 3 * HOUR
    && random() < inclination(emotion, state, now, neglect) * CHANCE[segment] * asleep * away;
  state.nextAt = now + between(95 * 60_000, 4.5 * HOUR, random);
  return { state, send, segment, neglected };
}

// She wrote first.
export function recordInitiative(original, { id, at, segment }) {
  const state = structuredClone(original);
  state.initiatives = [...state.initiatives, { id, at, segment, repliedAt: null, dismissedAt: null }].slice(-KEEP_ITEMS);
  state.complaintPending = false;
  return state;
}

export function createProactiveStore(db, { now, clock, random }) {
  const read = db.prepare('SELECT version, state_json FROM proactive_state WHERE id = 1');
  const write = db.prepare('UPDATE proactive_state SET state_json = ?, updated_at = ? WHERE id = 1');
  const fresh = () => { const at = now(); return initialProactiveState(at, clock.describe(new Date(at).toISOString()), random); };
  const save = (state, at) => { write.run(JSON.stringify(state), new Date(at).toISOString()); };
  db.prepare('INSERT OR IGNORE INTO proactive_state VALUES (1, 1, ?, ?)').run(JSON.stringify(fresh()), new Date(now()).toISOString());
  return {
    load() {
      const row = read.get();
      if (row?.version !== 1) throw new Error('Unsupported proactive state version');
      const state = JSON.parse(row.state_json);
      if (!Number.isFinite(state.nextAt) || !Number.isFinite(state.neglectAfter) || !Array.isArray(state.initiatives) || !Array.isArray(state.dayPlan?.boundaries)) throw new Error('Invalid proactive state');
      return state;
    },
    save,
    // Inside a transaction: as on the first day.
    reset() { save(fresh(), now()); }
  };
}
