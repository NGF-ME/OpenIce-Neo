// Who may ask. With an access token, whoever knows it. Without one, everybody who can reach the ports, but
// not the web sites that are open in a browser there: those can send requests to this address too, and must
// neither read the chats nor write into them.
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

const OTHER_SITE = '不接受其他网站发来的请求';
const notAllowed = name => `没有设访问口令时，不能用域名 ${name} 打开。要用它，请设一个访问口令，或者把它加进 allowed_hosts：写一个内容为 { "allowed_hosts": ["${name}"] } 的文件，运行 node scripts/setup.mjs --config <文件>；也可以运行 node scripts/setup.mjs --reopen，再用这个域名打开设置页。几秒内生效，不用重新启动`;

const digest = text => createHash('sha256').update(text).digest();

// "name:port" as { name, port }; port is null when it is not given. null for anything else.
function parseHost(host) {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i.exec(host ?? '');
  return match && { name: match[1].toLowerCase(), port: match[2] ? Number(match[2]) : null };
}

// Any site can have its own domain point to this address and is then, for the browser, the same site as we
// are. It cannot do that with an address, or with names that only exist in a local network.
function isLocalName(name) {
  return name.startsWith('[') ? isIP(name.slice(1, -1)) === 6 : isIP(name) === 4 || !name.includes('.') || name.endsWith('.local');
}

// The protocol is not compared: a proxy in front of us may have taken off the encryption.
function sameSite(origin, host) {
  let url;
  try { url = new URL(origin); } catch { return false; }   // "null" too
  const usual = { 'http:': 80, 'https:': 443 }[url.protocol], port = Number(url.port) || usual;
  return Boolean(usual) && url.hostname === host.name && port === (host.port ?? usual);
}

// Answers check(req, { data }): what to answer instead of the data, or null. data: is it more than an empty page?
export function createRequestGuard({ token, allowedHosts }) {
  if (token) {
    const expected = digest(token);
    return (req, { data }) => !data || timingSafeEqual(digest(req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? ''), expected)
      ? null : { status: 401, error: '访问口令不正确' };
  }
  const allowed = new Set(allowedHosts.map(name => domainToASCII(name.trim())));
  return ({ headers }, { data }) => {
    const host = parseHost(headers.host);
    if (!host) return { status: 403, error: '请求里的 Host 不正确' };
    if (!isLocalName(host.name) && !allowed.has(host.name)) return { status: 403, error: notAllowed(host.name) };
    const foreign = headers.origin !== undefined ? !sameSite(headers.origin, host) : data && ['cross-site', 'same-site'].includes(headers['sec-fetch-site']);
    return foreign ? { status: 403, error: OTHER_SITE } : null;
  };
}
