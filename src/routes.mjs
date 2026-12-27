// What the two ports answer. The web port serves the pages and everything they use; the API port only what
// other programs need. All data needs the access token; the empty pages and the avatar do not.
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ATTACHMENT_LIMITS, readAttachment } from './attachments.mjs';
import { validDay } from './diary.mjs';
import { STAGE_NAMES } from './emotion.mjs';
import { allowOtherOrigins, httpError, json, openAiError, readJson, serveFile, serveStatic } from './http-util.mjs';
import { CONFIRMATION } from './restart.mjs';
import { DEFAULT_AVATAR, greeting } from './persona.mjs';
import { createRequestGuard } from './request-guard.mjs';

const ATTACHMENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'audio/wav'];
const RECENT_MESSAGES = 40;

export function createRoutes({ publicDir, docsDir, avatarPath, authToken, allowedHosts, name, model, port, db, time, clock, chatRoutes, capabilities, messages, queue,
  memories, attachments, selfMemory, emotions, window, background, diary, restart, runTurn, logger }) {
  const refuse = createRequestGuard({ token: authToken, allowedHosts });
  const sentAttachments = db.prepare('SELECT * FROM attachments WHERE message_id IS NOT NULL AND created_at>=? AND created_at<? ORDER BY message_id,position');
  const sentAttachmentTimes = db.prepare('SELECT created_at FROM attachments WHERE message_id IS NOT NULL');

  function dayOf(url, message) {
    const date = url.searchParams.get('date') ?? '', range = time.dayRange(date);
    if (!range) throw httpError(400, message);
    return { date, ...range };
  }

  // Both ports.
  const shared = {
    async 'GET /api/health'(req, res) {
      const service = await port.health();
      json(res, service.ok ? 200 : 503, { ok: service.ok, model, service });
    },
    'GET /v1/models': (req, res) => json(res, 200, { object: 'list', data: [{ id: model, object: 'model', created: 0, owned_by: 'local' }] }),
    'GET /v1/messages'(req, res, url) {
      const raw = url.searchParams.get('after_id') ?? '0';
      if (!/^\d{1,15}$/.test(raw)) throw httpError(400, 'after_id 必须是非负整数');
      const rows = messages.after(Number(raw));
      json(res, 200, { messages: rows, next_after_id: rows.at(-1)?.id ?? Number(raw) });
    },
    'POST /v1/chat/completions': chatRoutes.completions,
    'GET /docs': (req, res) => serveFile(res, join(docsDir, 'API.md')),
    'GET /openapi.json': (req, res) => serveFile(res, join(publicDir, 'openapi.json'))
  };
  const apiOnly = {
    'GET /': (req, res) => json(res, 200, { name: `${name}本地对话 API`, api: `http://${req.headers.host}/v1`, model,
      documentation: `http://${req.headers.host}/docs`, openapi: `http://${req.headers.host}/openapi.json` })
  };
  const webOnly = {
    'POST /api/chat': chatRoutes.chat,
    'GET /api/state'(req, res, url) {
      const ids = (url.searchParams.get('request_ids') || '').split(',').filter(id => /^[a-zA-Z0-9-]{16,80}$/.test(id)).slice(0, 100);
      json(res, 200, { persona_name: name, greeting: greeting(name), timezone: time.timeZone, model, authRequired: Boolean(authToken), closed: emotions.closed(), attachments: capabilities(),
        messages: messages.recent(RECENT_MESSAGES).map(attachments.decorate), pendingMessages: queue.pending().map(attachments.decorate),
        requestStatuses: Object.fromEntries(ids.map(id => [id, queue.find(id)?.status ?? (messages.request(id) ? 'completed' : 'unknown')])) });
    },
    'GET /api/history/dates': (req, res) => json(res, 200, { dates: time.countByDay(messages.times()) }),
    'GET /api/history'(req, res, url) {
      const { date, start, end } = dayOf(url, '日期格式应为 YYYY-MM-DD');
      json(res, 200, { date, messages: messages.between(start, end).map(attachments.decorate) });
    },
    'GET /api/album/dates': (req, res) => json(res, 200, { dates: time.countByDay(sentAttachmentTimes.all()) }),
    'GET /api/album'(req, res, url) {
      const { date, start, end } = dayOf(url, '无效日期'), { kept } = window.view();
      json(res, 200, { date, attachments: sentAttachments.all(start, end).map(row => ({ ...attachments.metadata(row), message_id: row.message_id, created_at: row.created_at, in_context: kept.has(row.id) })) });
    },
    async 'POST /api/attachments'(req, res) {
      const allowed = capabilities(), mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!allowed) throw httpError(409, '附件功能不可用');
      if (!ATTACHMENT_TYPES.includes(mime)) throw httpError(400, '附件类型或内容不正确');
      const kind = mime.startsWith('audio/') ? 'audio' : 'image';
      if (!allowed[kind]) throw httpError(409, '附件功能不可用');
      json(res, 201, attachments.upload(await readAttachment(req, kind === 'image' ? ATTACHMENT_LIMITS.imageMaxBytes : ATTACHMENT_LIMITS.audioMaxBytes), mime));
    },
    'GET /api/memories': (req, res) => json(res, 200, { memories: memories.active() }),
    'GET /api/memories/deleted': (req, res) => json(res, 200, { memories: memories.deleted() }),
    'GET /api/debug/self-memory': (req, res) => json(res, 200, { facts: selfMemory.all() }),
    'GET /api/debug/inner-world'(req, res) {
      const { bond, relation, updatedAt } = emotions.load();
      json(res, 200, { affinity: bond.affinity, affinityPercent: Math.round(bond.affinity * 1000) / 10,
        relationship: STAGE_NAMES[relation.stage], stage: relation.stage, updatedAt: new Date(updatedAt).toISOString() });
    },
    // Opens a new window now. keep_rows: true keeps the messages and only writes the system text anew.
    async 'POST /api/context/rollover'(req, res) {
      const { reason = 'manual', keep_rows: keepRows = false } = await readJson(req, 1024);
      if (typeof reason !== 'string' || !/^[a-z0-9_-]{1,48}$/i.test(reason)) throw httpError(400, '无效的开窗原因编号');
      if (typeof keepRows !== 'boolean') throw httpError(400, 'keep_rows 只接受 true 或 false');
      const { generation, start } = await runTurn(async () => { await window.open('manual:' + reason, [], { keepRows }); return window.info(); });
      json(res, 200, { generation, start_id: start });
    },
    // After the end of the relationship: forgets everything and begins again. The chat stays for reading.
    async 'POST /api/relationship/restart'(req, res) {
      const { confirm } = await readJson(req, 1024);
      if (confirm !== CONFIRMATION) throw httpError(400, `要重新开始，请在 confirm 里写 ${CONFIRMATION}。所有记忆都会永久删除`);
      json(res, 200, { deleted: await restart() });
    },
    // Writes the diary for earlier days that have none, one after the other.
    async 'POST /api/diary/backfill'(req, res) {
      if (!diary.enabled) throw httpError(409, '日记没有打开，可以在设置里打开');
      const body = await readJson(req, 1024);
      for (const key of ['from', 'to']) if (body[key] !== undefined && !validDay(body[key])) throw httpError(400, '日期格式应为 YYYY-MM-DD');
      if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') throw httpError(400, 'dry_run 只接受 true 或 false');
      const days = diary.missingDays(body.from, body.to), written = [];
      if (body.dry_run) return json(res, 200, { days });
      for (const { day } of days) {
        const result = await diary.fill(day);
        if (!result.ok) return json(res, 200, { written, failed: { day, reason: result.reason } });
        written.push(day);
      }
      json(res, 200, { written, failed: null });
    }
  };
  const tables = { web: { ...shared, ...webOnly }, api: { ...shared, ...apiOnly } };

  function withId(req, res, path) {
    const file = path.match(/^\/api\/attachments\/(att_[a-f0-9]{32})$/);
    if (file && req.method === 'GET') {
      const row = attachments.get(file[1]);
      if (!row || !existsSync(attachments.file(row))) throw httpError(404, '附件不存在');
      res.writeHead(200, { 'Content-Type': row.mime, 'Content-Length': row.bytes, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=31536000, immutable' });
      createReadStream(attachments.file(row)).on('error', () => res.destroy()).pipe(res);
      return true;
    }
    const memory = path.match(/^\/api\/memories\/(\d+)\/(forget|restore)$/);
    if (memory && req.method === 'POST') {
      if (runTurn.busy() || background.busy()) throw httpError(409, '这轮对话还没整理完，稍后再清理记录吧');
      if (!memories[memory[2]](Number(memory[1]), clock.iso())) throw httpError(404, '没有找到这条记忆');
      json(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  return async function handle(req, res, which) {
    const fail = (status, message) => json(res, status, /^\/v1\//.test(req.url) ? openAiError(status, message) : { error: message });
    try {
      const url = new URL(req.url, 'http://localhost'), path = url.pathname, web = which === 'web';
      // Pages of other sites may use the interface for programs, but only where the token protects it.
      if (authToken && (!web || path.startsWith('/v1/')) && !path.startsWith('/api/')) {
        allowOtherOrigins(res);
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      }
      const page = web && req.method === 'GET' && !path.startsWith('/api/') && !path.startsWith('/v1/') && path !== '/docs' && path !== '/openapi.json';
      const refusal = refuse(req, { data: !page });
      if (refusal) return fail(refusal.status, refusal.error);
      if (page) {
        if (path === '/avatar') return serveFile(res, avatarPath ?? join(publicDir, DEFAULT_AVATAR), { 'X-Content-Type-Options': 'nosniff' });
        return serveStatic(res, publicDir, path);
      }
      const route = `${req.method} ${path}`;
      if (Object.hasOwn(tables[which], route)) return await tables[which][route](req, res, url);
      if (!web || !withId(req, res, path)) fail(404, 'Not found');
    } catch (error) {
      if (!error.status) logger.error(error);
      if (res.headersSent) res.end();
      else fail(error.status || 500, error.status ? error.message : '服务器开小差了');
    }
  };
}
