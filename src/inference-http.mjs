// One request to a model service, with separate limits for the first byte, for silence, and in total.
import http from 'node:http';
import https from 'node:https';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function createInferenceRequest(endpoint, getKey, keyHeaders, requireDone = true) {
  const base = endpoint.base_url.replace(/\/+$/, '');
  function request(path, body = null, { signal = null, method = 'POST', sse = body?.stream } = {}) {
    return new Promise(resolve => {
      const start = Date.now();
      let settled = false, timer, headersMs = null, req;
      const timings = () => ({ queued_ms: 0, headers_ms: headersMs, total_ms: Date.now() - start });
      const finish = result => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve({ ...result, timings: timings() }); };
      const fail = (code, status) => finish({ ok: false, error: { code }, ...(status ? { status } : {}) });
      const abort = () => { req?.destroy(); fail('INFER_ABORTED'); };
      if (signal?.aborted) return abort();
      const key = getKey();
      if ((endpoint.api_key_env || endpoint.api_key_file) && !key) return fail('INFER_KEY_MISSING');
      const url = new URL(base + path);
      const payload = method === 'GET' ? null : JSON.stringify(body);
      try {
        req = (url.protocol === 'https:' ? https : http).request({
          hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search, method,
          headers: { ...(key ? keyHeaders(key) : {}), ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }) }
        }, res => {
          req.setTimeout(0); headersMs = Date.now() - start;
          res.setTimeout(endpoint.timeouts.body_idle_ms, () => { fail('INFER_BODY_IDLE_TIMEOUT'); res.destroy(); });
          res.on('aborted', () => fail('INFER_STREAM_ERROR'));
          res.on('error', () => fail('INFER_STREAM_ERROR'));
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            if (res.statusCode < 200 || res.statusCode >= 300) return fail(`INFER_HTTP_${res.statusCode}`, res.statusCode);
            const raw = Buffer.concat(chunks).toString('utf8');
            if (sse) {
              const events = []; let completed = false;
              try {
                for (const frame of raw.replace(/\r\n/g, '\n').split('\n\n')) {
                  const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
                  if (!data) continue;
                  if (data === '[DONE]') { completed = true; break; }
                  const event = JSON.parse(data);
                  if (!object(event)) return fail('INFER_BAD_JSON');
                  if (event.error) return fail('INFER_STREAM_ERROR');
                  events.push(event);
                }
              } catch { return fail('INFER_BAD_JSON'); }
              if (requireDone && !completed) return fail('INFER_STREAM_ERROR');
              return finish({ ok: true, events });
            }
            let json;
            try { json = JSON.parse(raw); } catch { return fail('INFER_BAD_JSON'); }
            if (!object(json)) return fail('INFER_BAD_JSON');
            if (json.error) return fail('INFER_BAD_JSON');
            finish({ ok: true, json });
          });
        });
      } catch { return fail('INFER_CONNECT'); }
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => { fail('INFER_TOTAL_TIMEOUT'); req.destroy(); }, endpoint.timeouts.total_ms);
      req.setTimeout(endpoint.timeouts.headers_ms, () => { if (headersMs !== null) return; fail('INFER_HEADERS_TIMEOUT'); req.destroy(); });
      req.on('error', () => fail('INFER_CONNECT'));
      req.end(payload ?? undefined);
    });
  }
  return request;
}
