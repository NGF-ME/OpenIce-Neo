// Small helpers for the two HTTP ports.
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon' };

export const httpError = (status, message) => Object.assign(new Error(message), { status });

export function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

// An error under /v1, in the form that OpenAI clients read.
export const openAiError = (status, message) => ({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error', param: null, code: status === 401 ? 'invalid_api_key' : null } });

// The object that was sent. Nothing sent counts as {}. Another content type is refused: a browser sends "text/plain" for any web site
// without asking first.
export function readJson(req, limit) {
  const empty = !req.headers['transfer-encoding'] && !Number(req.headers['content-length']);
  if (!empty && !/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] ?? '')) return Promise.reject(httpError(415, '请求的 Content-Type 要用 application/json'));
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
      if (body.length > limit) req.destroy(new Error('request too large'));
    });
    req.on('end', () => {
      let value;
      try { value = JSON.parse(body || '{}'); } catch { return reject(httpError(400, '请求体不是合法的 JSON')); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return reject(httpError(400, '请求体应为对象'));
      resolve(value);
    });
    req.on('error', reject);
  });
}

export function allowOtherOrigins(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export function serveFile(res, path, headers = {}) {
  let file = false;
  try { file = statSync(path).isFile(); } catch { /* not there */ }
  if (!file) return json(res, 404, { error: 'Not found' });
  const stream = createReadStream(path);
  stream.on('error', () => res.destroy());
  res.writeHead(200, { 'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache', ...headers });
  stream.pipe(res);
}

// Only files inside `root`, whatever the path in the address looks like.
export function serveStatic(res, root, pathname) {
  let path;
  try { path = normalize(join(root, decodeURIComponent(pathname === '/' ? '/index.html' : pathname))); } catch { path = ''; }
  if (!path.startsWith(root + sep) || path.includes('\0')) return json(res, 404, { error: 'Not found' });
  serveFile(res, path);
}
