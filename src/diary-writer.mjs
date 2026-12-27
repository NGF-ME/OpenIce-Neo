// Writes her diary, in the background only: ten minutes after he said good night (unless he goes on talking),
// at the first look after five in the morning for the day before, or when asked to fill in earlier days.
// A failed entry is recorded and not tried again; the next occasion covers it.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diaryDay, diaryPlan, latestUncoveredRun, previousDay, renderDiaryFile, weekdayOf } from './diary.mjs';
import { isGoingToSleep } from './proactive.mjs';
import { stripLeadingTime } from './reply-text.mjs';
import { estimateTokens } from './token-budget.mjs';

const PROMPT = readFileSync(new URL('./prompts/diary.md', import.meta.url), 'utf8').trim();
const NIGHT_DELAY_MS = 10 * 60_000;
const DAYBREAK_MIN_MESSAGES = 6;
const MAX_CHARS = 1200, MAX_TOKENS = 1536;
const POLL_MS = 200;
const DAY = 86_400_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createDiaryWriter({ db, dataDir, enabled, persona, time, clock, tickMs, port, profile, limit, messages, attachments, runTurn, turns, ledger, life, logger }) {
  const live = db.prepare('SELECT * FROM diary WHERE deleted_at IS NULL ORDER BY day, source_first_id');
  const ofDay = db.prepare('SELECT * FROM diary WHERE day=? AND deleted_at IS NULL ORDER BY source_first_id');
  const insert = db.prepare('INSERT INTO diary(day,kind,source_first_id,source_last_id,text,model,written_at) VALUES(?,?,?,?,?,?,?)');
  let night = null, checkedDay = null, chain = Promise.resolve(), writing = 0, timer = null;
  let epoch = 0;   // goes up when everything is forgotten: an entry begun before that is not written
  const dir = join(dataDir, 'diary');

  const dayOf = iso => diaryDay(time, iso);
  function messagesOf(day) {
    const middle = Date.parse(`${day}T00:00:00Z`);
    return messages.currentBetween(new Date(middle - DAY).toISOString(), new Date(middle + 2 * DAY).toISOString()).filter(row => dayOf(row.created_at) === day);
  }

  // The messages as the diary call sees them. His pictures of the day are numbered: [图片n].
  function describeDay(rows, seesImages) {
    const readable = row => { try { return statSync(attachments.file(row)).isFile(); } catch { return false; } };
    let number = 0;
    return rows.map(row => {
      const images = [], marks = [];
      for (const item of attachments.forMessage(row.id)) {
        const description = item.description ? `：${item.description}` : '';
        if (item.kind !== 'image') marks.push(`[语音]${description}`);
        else {
          images.push({ n: ++number, row: item, attachable: seesImages && readable(item) });
          marks.push(`[图片${number}]${description}`);
        }
      }
      return { time: time.timeKey(row.created_at), who: row.role === 'user' ? '他' : '我',
        text: [row.role === 'assistant' ? stripLeadingTime(row.content).text : row.content, ...marks].join('\n'), ...(images.length ? { images } : {}) };
    });
  }

  async function write(day, kind, minMessages) {
    if (life.stopping) return { ok: false, reason: 'stopped' };
    const entries = live.all(), run = latestUncoveredRun(messagesOf(day), entries);
    if (run.length < minMessages) return { ok: false, reason: 'nothing_to_write' };
    const startedAt = clock.iso(), begun = epoch, over = () => life.stopping || epoch !== begun;
    return turns.run(async turn => {
      const fail = (reason, detail = {}) => {
        if (over()) return { ok: false, reason: 'stopped' };
        turns.event('post', 'diary_failed', { day, kind, reason, ...detail });
        ledger.record({ channel: 'api', status: 'failed', startedAt, outcome: 'diary_failed', turn });
        return { ok: false, reason };
      };
      try {
        const previous = entries.filter(entry => entry.source_last_id < run[0].id).sort((a, b) => a.source_last_id - b.source_last_id).at(-1)?.text;
        const seesImages = port.sees('reply', 'image'), lines = describeDay(run, seesImages);
        const system = `${persona}\n\n${PROMPT.replaceAll('{{YYYY-MM-DD}}', day).replaceAll('{{周几}}', weekdayOf(day))}`;
        const fits = (json, images) => estimateTokens([{ content: system }, { content: json, media: images }], profile) <= limit;
        const plan = attach => diaryPlan({ day, previous, messages: lines, fits: (json, images) => fits(json, images.map(image => image.row)), attach });
        const ask = async ({ payload, attached }) => {
          while (!over() && runTurn.busy()) await sleep(POLL_MS);   // a reply always goes first
          if (over()) return null;
          const media = attachments.media(attached.map(image => image.row));
          return turns.infer('diary', { overrides: { num_predict: MAX_TOKENS }, messages: [{ role: 'system', content: system },
            { role: 'user', content: JSON.stringify(payload), ...(media.length ? { media } : {}) }] });
        };
        let planned = plan(seesImages), response = null, dropped = {};
        try { response = await ask(planned); } catch (error) { if (!planned.attached.length) throw error; }
        // With pictures it did not work: once more with their descriptions only.
        if (!over() && planned.attached.length && !response?.ok) {
          planned = plan(false);
          dropped = { images_dropped: true };
          response = await ask(planned);
        }
        if (over()) return { ok: false, reason: 'stopped' };
        if (!response.ok) return fail('model_failed', dropped);
        if (response.done === false || response.doneReason === 'length') return fail('incomplete', dropped);
        const text = response.text.trim(), chars = [...text].length;
        if (!text) return fail('empty', dropped);
        if (chars > MAX_CHARS) return fail('too_long', dropped);
        const id = Number(insert.run(day, kind, run[0].id, run.at(-1).id, text, response.modelReported ?? response.modelRequested, clock.iso()).lastInsertRowid);
        turns.event('post', 'diary_written', { day, kind, diary_id: id, source_first_id: run[0].id, source_last_id: run.at(-1).id,
          messages: planned.payload.messages.length, chars, ...(planned.payload.truncated ? { truncated: true } : {}), images: planned.images.length,
          images_attached: planned.attached.length, images_missing: seesImages ? planned.images.filter(image => !image.attachable).length : 0, ...dropped });
        writeFile(day);
        ledger.record({ channel: 'api', startedAt, outcome: 'diary', turn });
        return { ok: true };
      } catch { return fail('error'); }
    });
  }
  function writeFile(day) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${day}.md`), renderDiaryFile(time, day, ofDay.all(day)), 'utf8');
    } catch { turns.event('post', 'diary_file_failed', { day }); }
  }
  // One entry at a time.
  function enqueue(day, kind, minMessages = 1) {
    writing++;
    const task = chain.then(() => write(day, kind, minMessages)).finally(() => { writing--; });
    chain = task.catch(() => {});
    return task;
  }

  async function check() {
    if (!enabled || life.stopping || writing) return;
    const now = clock.now();
    if (night && now - night.at >= NIGHT_DELAY_MS) {
      const { lastId, day } = night;
      night = null;
      if (!messages.userWroteAfter(lastId)) await enqueue(day, 'night');
    }
    if (life.stopping) return;
    const today = dayOf(new Date(now).toISOString());
    if (checkedDay === today) return;
    checkedDay = today;
    await enqueue(previousDay(today), 'daybreak', DAYBREAK_MIN_MESSAGES);
  }
  function schedule() {
    if (!enabled || life.stopping) return;
    timer = setTimeout(async () => {
      try { await check(); } catch (error) { if (!life.dbClosed) logger.error('写日记出错：', error); }
      schedule();
    }, tickMs);
    timer.unref();
  }
  // Days before today with messages but no entry, oldest first.
  function missingDays(from, to) {
    const today = dayOf(clock.iso()), written = new Set(live.all().map(entry => entry.day)), counts = new Map();
    for (const row of messages.currentTimes()) {
      const day = dayOf(row.created_at);
      if (day < today && !written.has(day) && (!from || day >= from) && (!to || day <= to)) counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([day, count]) => ({ day, messages: count }));
  }

  return {
    enabled, check, missingDays,
    start: schedule,
    stop() { clearTimeout(timer); },
    fill: day => enqueue(day, 'backfill'),
    // Throws when one of the files cannot be deleted. The directory stays: it may be a link or a mount.
    deleteFiles() { if (existsSync(dir)) for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true }); },
    rewriteFiles() { for (const day of new Set(live.all().map(entry => entry.day))) writeFile(day); },
    // The entries have been deleted.
    forget() { epoch++; night = null; },
    // Entries about talk before this message, when the diary is used at all.
    before: messageId => enabled ? live.all().filter(entry => entry.source_last_id < messageId) : [],
    // His messages of a turn that was just stored.
    userWrote(rows) {
      const last = rows.at(-1);
      night = enabled && rows.some(row => isGoingToSleep(row.content)) ? { at: clock.now(), lastId: last.id, day: dayOf(last.created_at) } : null;
    }
  };
}
