// Puts the parts together. createApp() reads and checks the configuration and opens the database; start()
// opens the two ports; stop() finishes what is running and closes everything.
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { ATTACHMENT_LIMITS, createAttachmentStore } from './attachments.mjs';
import { createBackground } from './background.mjs';
import { createChatRoutes } from './chat-routes.mjs';
import { createContextWindow } from './context-window.mjs';
import { createConversation } from './conversation.mjs';
import { lockChoices, openDatabase } from './database.mjs';
import { createDiaryWriter } from './diary-writer.mjs';
import { createEmotionBatch } from './emotion-batch.mjs';
import { createEmotionStore, createOverrideCheck } from './emotion.mjs';
import { createEvents } from './events.mjs';
import { createExtraction } from './extraction.mjs';
import { loadInferenceConfig, loadProfiles } from './inference-config.mjs';
import { createInferencePort } from './inference-port.mjs';
import { loadInferenceTrust } from './inference-trust.mjs';
import { createLocalTime } from './local-time.mjs';
import { createMemories } from './memories.mjs';
import { createMessageQueue } from './message-queue.mjs';
import { createMessages } from './messages.mjs';
import { createPastRecall } from './past-recall.mjs';
import { createPerception } from './perception.mjs';
import { renderPersona } from './persona.mjs';
import { createPrelude } from './prelude.mjs';
import { createProactiveStore } from './proactive.mjs';
import { createProactiveWriter } from './proactive-writer.mjs';
import { createReplyCleaner } from './reply-text.mjs';
import { createRestart } from './restart.mjs';
import { createRoutes } from './routes.mjs';
import { createSelfMemoryStore } from './self-memory.mjs';
import { clockContext } from './short-memory.mjs';
import { bytesPerToken, estimateTokens, inputBudget } from './token-budget.mjs';
import { createTurnContext } from './turn-context.mjs';
import { createTurnLedger } from './turn-ledger.mjs';
import { createTurnQueue } from './turn-queue.mjs';

const PUBLIC = fileURLToPath(new URL('../public', import.meta.url));
const DOCS = fileURLToPath(new URL('../docs', import.meta.url));
const HOUR = 3_600_000;

// The least that must be free beside the persona card, for one exchange.
const MIN_FREE_TOKENS = 2048;
// Of what the card leaves free, his new messages may take this much; the rest belongs to prelude.mjs.
const MESSAGE_SHARE = .6;
// The time in front of a message and the fixed cost of a dozen queued ones.
const MESSAGE_OVERHEAD_TOKENS = 384;

const systemClock = { now: () => Date.now() };
const systemRandom = { int: randomInt, uuid: randomUUID, float: () => randomInt(0, 1_000_000) / 1_000_000 };

// config: { dataDir, host, ports: { web, api }, authToken?, avatarPath?, logger?,
//           settings: { persona_name, timezone, web_search?, diary?, neglect?, allowed_hosts? } }
// clock, random and timers are replaced in tests.
export async function createApp({ dataDir, host = '127.0.0.1', ports, authToken, avatarPath = null, logger = console, settings,
  clock: source = systemClock, random = systemRandom, timers = {} }) {
  const now = () => source.now();
  const name = settings.persona_name, time = createLocalTime(settings.timezone);
  const clock = { now, iso: () => new Date(now()).toISOString(), describe: (at, lastUserAt) => clockContext(at, lastUserAt, settings.timezone) };
  mkdirSync(dataDir, { recursive: true });
  const profiles = loadProfiles(dataDir);
  const port = createInferencePort({ config: loadInferenceConfig({ dataDir, profiles }), profiles, trust: loadInferenceTrust(dataDir), dataDir,
    webSearch: settings.web_search === true, logger });
  const budgetOf = role => { const endpoint = port.endpoint(role), profile = profiles[endpoint.profile]; return { profile, limit: inputBudget(profile, endpoint, role) }; };

  const persona = renderPersona(name).trim(), personaDigest = createHash('sha256').update(persona).digest('hex');
  const { profile, limit } = budgetOf('reply'), model = port.endpoint('reply').model;
  const free = limit - estimateTokens([{ content: persona }], profile);
  if (free < MIN_FREE_TOKENS) {
    throw new Error(`模型的上下文长度（${profile.context_window_tokens ?? profile.context_tokens}）太小，放不下人格卡和一轮对话。请换一个上下文更长的模型，或者把设置里的上下文长度改成它的实际值`);
  }
  const maxBytes = Math.floor((free * MESSAGE_SHARE - MESSAGE_OVERHEAD_TOKENS) * bytesPerToken(profile));

  const db = openDatabase(dataDir, { version: pkg.version, now: clock.iso, logger });
  const life = { stopping: false, dbClosed: false };
  try { return assemble(); } catch (error) { db.close(); throw error; }

  function assemble() {
    const { neglect } = lockChoices(db, { neglect: settings.neglect === true });
    if (neglect !== (settings.neglect === true)) logger.warn(`冷落机制在设置完成后不能更改，仍按原来的“${neglect ? '开' : '关'}”运行`);
    const ledger = createTurnLedger(db, { now: clock.iso, onError: error => logger.error('这一轮的运行记录没有写成：', error),
      versions: { app: pkg.version, node: process.version, persona_sha256: personaDigest, web_search: settings.web_search === true, diary: settings.diary !== false, neglect, ...port.describe() } });
    const turns = createTurnContext({ port, clock, profile });
    const runTurn = createTurnQueue();
    const isOverride = createOverrideCheck(name), cleanReply = createReplyCleaner(name);

    const attachments = createAttachmentStore(db, dataDir, clock.iso), messages = createMessages(db), memories = createMemories(db);
    const selfMemory = createSelfMemoryStore(db), emotions = createEmotionStore(db, now);
    const events = createEvents(db, { timeZone: settings.timezone, clock });
    const proactive = createProactiveStore(db, { now, clock, random: random.float });

    const diary = createDiaryWriter({ db, dataDir, enabled: settings.diary !== false, persona, time, clock, tickMs: timers.diaryTickMs ?? 60_000,
      port, profile, limit, messages, attachments, runTurn, turns, ledger, life, logger });
    const buildPrelude = createPrelude({ persona, profile, limit });
    const window = createContextWindow({ db, profile, limit, attachments, allRows: messages.all, stopping: () => life.stopping, sees: kind => port.sees('reply', kind),
      now: clock.iso, time, personaDigest,
      prelude({ visible, start, reason, recap }) {
        // What can be read in the window itself is not repeated in front of it.
        const elsewhere = ids => !ids.length || ids.some(id => !visible.has(id));
        return buildPrelude({ reason, recap, diary: diary.before(start),
          memories: memories.active().filter(memory => !isOverride(`${memory.key} ${memory.value}`) && !memory.category.startsWith('近期') && elsewhere(memories.sources(memory))),
          own: selfMemory.all().filter(fact => !fact.deleted_at && fact.confidence > 0 && elsewhere(fact.source_message_id ? [fact.source_message_id] : [])) });
      },
      analyze: createEmotionBatch({ neglect, db, emotions, messages, turns, ledger, clock, life, firstShownId: () => window.view().rows[0]?.id ?? null }),
      event(code, detail) {
        if (turns.current()) turns.event('post', code, detail);
        else ledger.record({ channel: 'api', startedAt: clock.iso(), outcome: code, turn: { events: [{ stage: 'post', code, detail, duration: null }] } });
      } });

    const extract = createExtraction({ db, name, isOverride, port, turns, messages, memories, events, attachments, clock, life, ...budgetOf('extraction') });
    const background = createBackground({ db, messages, window, extract, isOverride, runTurn, turns, ledger, clock, life, logger });
    const queue = createMessageQueue({ db, attachments, runTurn, life, clock, logger, retryMs: timers.batchRetryMs ?? 30_000, maxBytes,
      answer: batch => conversation.reply(batch.map(message => message.content).join('\n'), { batch }) });
    const review = budgetOf('grounding');
    const recall = createPastRecall({ name, messages, memories, events, turns, profile, replyLimit: limit, reviewProfile: review.profile, reviewLimit: review.limit });
    const conversation = createConversation({ db, name, cleanReply, isOverride, window, turns, ledger, messages, queue, attachments, selfMemory,
      emotions, proactive, perceive: createPerception({ port, attachments, turns }), recall, background, diary, clock, random });
    const proactiveWriter = createProactiveWriter({ db, proactive, emotions, messages, queue, selfMemory, window, background, conversation, cleanReply,
      runTurn, turns, ledger, time, clock, random, neglect, tickMs: timers.proactiveTickMs, life, logger });

    const restart = createRestart({ db, emotions, proactive, messages, queue, conversation, window, background, diary, runTurn, life, logger });

    // He may send what the replying service can see or hear itself, or what another one can describe.
    const accepts = kind => port.sees('reply', kind) || port.sees('perception', kind);
    const capabilities = () => accepts('image') || accepts('audio') ? { image: accepts('image'), audio: accepts('audio'), ...ATTACHMENT_LIMITS } : null;
    const chatRoutes = createChatRoutes({ name, model, conversation, runTurn, queue, messages, attachments, capabilities, emotions, clock, random, life, logger, maxBytes });
    const handle = createRoutes({ publicDir: PUBLIC, docsDir: DOCS, avatarPath, authToken, allowedHosts: settings.allowed_hosts ?? [], name, model, port, db, time, clock, chatRoutes, capabilities, messages, queue,
      memories, attachments, selfMemory, emotions, window, background, diary, restart, runTurn, logger });

    const servers = [[http.createServer((req, res) => handle(req, res, 'web')), ports.web], [http.createServer((req, res) => handle(req, res, 'api')), ports.api]];
    let cleanupTimer = null, stopped = null;
    const cleanUp = () => { try { attachments.cleanup(); } catch { logger.error('清理没有发出的附件时出错'); } };
    cleanUp();

    // Resolves once both ports are open; rejects when one of them cannot be opened. Call stop() then.
    async function start() {
      await window.prepare();
      for (const [server, number] of servers) {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(number, host, () => { server.off('error', reject); resolve(); });
        });
        server.on('error', error => logger.error('网络服务出错：', error));
      }
      cleanupTimer = setInterval(cleanUp, HOUR);
      cleanupTimer.unref();
      proactiveWriter.start();
      diary.start();
      queue.drain();
      background.wake();
    }
    async function shutDown() {
      life.stopping = true;
      clearInterval(cleanupTimer);
      for (const part of [proactiveWriter, diary, queue]) part.stop();
      await Promise.all(servers.map(([server]) => new Promise(resolve => server.close(resolve))));
      await background.stop();
      life.dbClosed = true;
      db.close();
    }
    return { start, stop: () => stopped ??= shutDown(), db: () => db, runTurn, diary };
  }
}
