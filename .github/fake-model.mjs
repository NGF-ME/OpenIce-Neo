// 只给持续集成用的假模型服务：在 127.0.0.1:9100 上模仿 OpenAI 兼容接口，不连外网。
import http from 'node:http';

const form = JSON.stringify({ mood: 'pleasant', confidence: 0.9, repeated: false, words: ['天气'] });

http.createServer(async (req, res) => {
  req.setEncoding('utf8');
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
  const body = JSON.parse(raw);
  const wantsJson = body.response_format || body.messages.some(m => m.role === 'system' && String(m.content).includes('JSON Schema'));
  const message = { role: 'assistant', content: wantsJson ? form : '合成回复，收到了。' };
  if (body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    return res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: 'stop' }] }));
}).listen(9100, '127.0.0.1');
