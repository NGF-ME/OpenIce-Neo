const DAY_MS = 86_400_000;
const MAX_CONTEXT_EVENTS = 16, MAX_TOPICS = 40;
const SCOPES = new Set(['today', 'yesterday', 'recent', 'past', 'unknown']);
const STATUSES = new Set(['ongoing', 'completed', 'negated']);

function instant(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid event timestamp');
  return date;
}

function localParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
}

function localDay(date, timeZone) {
  const { year, month, day } = localParts(date, timeZone);
  return `${year}-${month}-${day}`;
}

// Calendar arithmetic, not local-time minus 24 hours: DST days can be 23/25 hours.
function shiftDay(day, offset) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date + offset)).toISOString().slice(0, 10);
}

function boundedText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length <= max ? text : '';
}

// An uncertain future possibility is useful dialogue, not evidence that an
// event happened.
function isSpeculativeOnly(text) {
  const value = String(text || '').normalize('NFKC');
  return /可能|也许|或许|说不定|估计|打算|计划|假如|如果|要是/u.test(value)
    && !/(?:已经|刚刚|刚才|正在|目前|现在|昨晚|昨天|前天|刚[睡吃做去到回])/u.test(value);
}

// Clock facts only, no claim that he slept, woke up or was absent.
export function clockContext(nowIso, lastUserAt, timeZone) {
  const now = instant(nowIso);
  const parts = localParts(now, timeZone);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = Number(parts.hour);
  const partOfDay = hour < 5 ? '深夜' : hour < 7 ? '清晨' : hour < 11 ? '上午'
    : hour < 13 ? '中午' : hour < 18 ? '下午' : hour < 23 ? '晚上' : '深夜';
  let gap = null;
  let crossedMidnight = false;
  if (lastUserAt) {
    const last = instant(lastUserAt);
    gap = Math.max(0, Math.floor((now.getTime() - last.getTime()) / 60_000));
    crossedMidnight = localDay(last, timeZone) !== date;
  }
  return {
    now: now.toISOString(), time_zone: timeZone, local_date: date,
    local_time: `${parts.hour}:${parts.minute}:${parts.second}`,
    weekday: new Intl.DateTimeFormat('zh-CN', { timeZone, weekday: 'long' }).format(now),
    part_of_day: partOfDay, minutes_since_last_user: gap,
    crossed_midnight: crossedMidnight,
    recent_continuation: gap !== null && gap <= 90
  };
}

// Recent events and states he reported. The same thing on three different days becomes a tentative habit.
export function createShortMemoryStore(db, { timeZone }) {
  const insert = db.prepare(`INSERT OR IGNORE INTO short_events
    (source_message_id, said_at, event_day, time_scope, topic, summary, evidence, subject, status, repeatable, habit_candidate)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'user', ?, ?, ?)`);
  const recent = db.prepare(`SELECT source_message_id, said_at, event_day, time_scope, topic, summary, evidence, status
    FROM short_events WHERE deleted_at IS NULL AND said_at >= ? AND said_at <= ? ORDER BY said_at DESC, id DESC LIMIT ?`);
  const knownTopics = db.prepare(`SELECT topic FROM short_events WHERE deleted_at IS NULL GROUP BY topic
    ORDER BY MAX(said_at) DESC, MAX(id) DESC LIMIT ?`);
  const observations = db.prepare(`SELECT * FROM short_events WHERE deleted_at IS NULL AND said_at <= ?
    AND ((event_day >= ? AND event_day <= ?) OR status = 'negated') ORDER BY said_at, id`);

  return {
    ingest(source, extraction) {
      const saidAt = instant(source.created_at).toISOString();
      const sourceDay = localDay(instant(saidAt), timeZone);
      for (const event of (Array.isArray(extraction?.events) ? extraction.events : []).slice(0, 8)) {
        if (!event || event.subject !== 'user' || !SCOPES.has(event.time_scope) || !STATUSES.has(event.status)) continue;
        const topic = boundedText(event.topic, 80).normalize('NFC').replace(/\s+/g, ' ').toLowerCase();
        const summary = boundedText(event.summary, 300);
        const evidence = boundedText(event.evidence, 800);
        if (!topic || !summary || /问候|打招呼|昵称|称呼/u.test(topic) || evidence.length < 2 || !source.content.includes(evidence)
          || isSpeculativeOnly(evidence)) continue;
        const day = event.time_scope === 'today' ? sourceDay : event.time_scope === 'yesterday' ? shiftDay(sourceDay, -1) : null;
        // A single occurrence need not already have a "habit" description.
        // Repeated observations can conservatively retain the factual topic.
        const candidate = boundedText(event.habit_candidate, 180) || topic;
        insert.run(source.id, saidAt, day, event.time_scope, topic, summary, evidence,
          event.status, event.repeatable === true && !!candidate ? 1 : 0, candidate);
      }
    },

    context(nowIso) {
      const now = instant(nowIso);
      return recent.all(new Date(now.getTime() - 7 * DAY_MS).toISOString(), now.toISOString(), MAX_CONTEXT_EVENTS)
        .filter(row => !isSpeculativeOnly(row.evidence)).reverse();
    },

    topics() {
      return knownTopics.all(MAX_TOPICS).map(row => row.topic);
    },

    promotions(nowIso) {
      const now = instant(nowIso);
      const endDay = localDay(now, timeZone);
      const startDay = shiftDay(endDay, -29);
      const byTopic = new Map();
      for (const row of observations.all(now.toISOString(), startDay, endDay)) {
        if (!byTopic.has(row.topic)) byTopic.set(row.topic, new Map());
        const days = byTopic.get(row.topic);
        // A correction is a cut-off: never recycle older evidence after denial.
        if (row.status === 'negated') {
          days.clear();
        } else if (row.repeatable && row.habit_candidate && row.event_day && !isSpeculativeOnly(row.evidence)) {
          days.set(row.event_day, row);
        }
      }
      const results = [];
      for (const [topic, days] of byTopic) {
        if (days.size < 3) continue;
        const entries = [...days.values()].sort((a, b) => a.event_day.localeCompare(b.event_day));
        const firstDay = entries[0].event_day;
        const lastDay = entries.at(-1).event_day;
        const span = (Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / DAY_MS;
        const confidence = Number(Math.min(span < 14 ? 0.60 : 0.78, 0.45 + 0.06 * (days.size - 3)).toFixed(2));
        // Latest source decides the wording; inferred habits remain explicitly tentative.
        const latest = [...days.values()].sort((a, b) => a.said_at.localeCompare(b.said_at) || a.id - b.id).at(-1);
        const candidate = latest.habit_candidate.replace(/^(?:用户|对方|我)\s*/u, '');
        results.push({
          category: '近期习惯（重复观察）', key: `observed/${topic}`,
          value: `最近似乎经常有“${candidate}”的情况（只是近期倾向）`, confidence,
          evidence: JSON.stringify(entries.map(row => ({ message_id: row.source_message_id, day: row.event_day, quote: row.evidence }))),
          topic, count: days.size, first_day: firstDay, last_day: lastDay
        });
      }
      return results.sort((a, b) => b.last_day.localeCompare(a.last_day) || a.topic.localeCompare(b.topic));
    }
  };
}
