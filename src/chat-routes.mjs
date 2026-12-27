// The two ways to talk to her: the pages' own interface, and one that OpenAI clients understand.
import { httpError, json, openAiError, readJson } from './http-util.mjs';
import { CLOSED_REPLY } from './conversation.mjs';

const MAX_CHARS = 8000;
const HEARTBEAT_MS = 15_000;
const TOO_LONG = '这条消息太长了，分几次说吧';

// maxBytes: how much text one request can take; it only matters for models with a short context.
export function createChatRoutes({ name, model, conversation, runTurn, queue, messages, attachments, capabilities, emotions, clock, random, life, logger, maxBytes }) {
  const UNREACHABLE = `${name}暂时没连上模型`;
  const tooLong = text => text.length > MAX_CHARS || Buffer.byteLength(text, 'utf8') > maxBytes;
  // Direct replies being written, by request id: a repeated request waits for the same reply.
  const inflight = new Map();

  // POST /api/chat, answered as lines of JSON. The same request_id is never answered twice.
  async function chat(req, res) {
    const body = await readJson(req, 32 * 1024);
    const content = String(body.message || '').trim(), attachmentIds = body.attachments ?? [], requestId = body.request_id ?? null;
    if (!Array.isArray(attachmentIds)) throw httpError(400, '附件组合不正确');
    if (!content && !attachmentIds.length) return json(res, 400, { error: '消息不能为空' });
    if (tooLong(content)) return json(res, 400, { error: TOO_LONG });
    if (requestId !== null && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(requestId))) return json(res, 400, { error: '无效的消息编号' });
    if (attachmentIds.length && !requestId) throw httpError(400, '附件消息需要 request_id');
    attachments.validate(attachmentIds, requestId, capabilities());

    const stored = requestId && messages.request(requestId), queued = requestId && queue.find(requestId), ongoing = requestId && inflight.get(requestId);
    const answered = requestId && (!queued || queued.kind === 'direct') ? messages.answerTo(requestId) : undefined;
    const earlier = [stored, queued, ongoing].filter(Boolean);
    if (earlier.length && JSON.stringify(attachments.forRequest(requestId).map(row => row.id)) !== JSON.stringify(attachmentIds)) throw httpError(409, '消息编号已用于其他附件');
    if (earlier.some(message => message.content !== content)) return json(res, 409, { error: '消息编号已用于其他内容' });
    if (answered === undefined && !ongoing && earlier.length) {
      if (queued?.status === 'queued') queue.drain();
      return json(res, 202, { type: 'ack', status: queued?.status === 'completed' ? 'completed' : 'queued', request_id: requestId });
    }
    const fresh = answered === undefined && !ongoing;
    if (fresh && (runTurn.busy() || queue.waiting())) {
      if (!requestId) return json(res, 400, { error: '排队消息需要 request_id' });
      if (emotions.closed()) return json(res, 409, { error: CLOSED_REPLY, closed: true });
      queue.receive(requestId, content, attachmentIds, { direct: false });
      queue.drain();
      return json(res, 202, { type: 'ack', status: 'queued', request_id: requestId });
    }
    const receivedAt = fresh && requestId && !emotions.closed() ? queue.receive(requestId, content, attachmentIds, { direct: true }) : null;

    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
    const write = event => { if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n'); };
    write({ type: 'heartbeat' });
    if (requestId && queue.find(requestId)?.status === 'processing') write({ type: 'ack', status: 'processing', request_id: requestId });
    const heartbeat = setInterval(write, HEARTBEAT_MS, { type: 'heartbeat' });
    try {
      let replies;
      if (answered !== undefined) replies = [answered];
      else if (ongoing) replies = await ongoing.promise;
      else {
        const promise = runTurn(() => conversation.reply(content, { requestId, receivedAt, onReply: text => write({ type: 'token', content: text }) }));
        if (requestId) {
          inflight.set(requestId, { content, promise });
          promise.catch(() => {}).finally(() => inflight.delete(requestId));
        }
        replies = await promise;
      }
      write({ type: 'done', content: replies.join('\n'), messages: replies.map(text => ({ content: text })), closed: emotions.closed() });
    } catch (error) {
      logger.error('回复失败：', error);
      if (!life.stopping && requestId) queue.retry(requestId);
      write({ type: 'error', error: error.status === 429 ? error.message : `${UNREACHABLE}，请稍后再试，或检查网络和模型服务。` });
    } finally {
      clearInterval(heartbeat);
      res.end();
      if (!life.stopping) queue.drain();
    }
  }

  // POST /v1/chat/completions. Only the last user message counts: the history is kept here, not by the client.
  async function completions(req, res) {
    const fail = (status, message) => json(res, status, openAiError(status, message));
    const body = await readJson(req, 1024 * 1024);
    const last = Array.isArray(body.messages) ? body.messages.findLast(message => message?.role === 'user')?.content : undefined;
    const content = (typeof last === 'string' ? last : Array.isArray(last)
      ? last.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '').trim();
    if (!content) return fail(400, 'messages 中必须包含一条非空的 user 消息');
    if (content.length > MAX_CHARS) return fail(400, `用户消息不能超过 ${MAX_CHARS} 字符`);
    if (tooLong(content)) return fail(400, TOO_LONG);

    const id = `chatcmpl-${random.uuid()}`, created = Math.floor(clock.now() / 1000), stream = body.stream === true;
    const write = text => { if (stream && !res.destroyed && !res.writableEnded) res.write(text); };
    const chunk = (delta, reason) => write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`);
    if (stream) res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    write(': waiting\n\n');
    const heartbeat = setInterval(write, HEARTBEAT_MS, ': waiting\n\n');
    try {
      const replies = await runTurn(() => conversation.reply(content, { onReply: text => chunk({ content: text }, null) }));
      if (!stream) return json(res, 200, { id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content: replies.join('\n') }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
      chunk({}, 'stop');
      write('data: [DONE]\n\n');
    } catch (error) {
      logger.error('回复失败：', error);
      if (!stream) return fail(error.status || 502, error.status ? error.message : UNREACHABLE);
      write(`data: ${JSON.stringify(openAiError(502, UNREACHABLE))}\n\n`);
    } finally {
      clearInterval(heartbeat);
      if (stream) res.end();
    }
  }
  return { chat, completions };
}
