// Entry point: `node src/server.mjs`. Shows the setup page first, then the chat, on the same port.
//   OPENICE_HOST (127.0.0.1)  OPENICE_PORT (3000)  OPENICE_API_PORT (3001)
//   OPENICE_DATA_DIR (./data)  OPENICE_SECRETS_DIR (./secrets)
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { createRuntime } from './setup/runtime.mjs';
import { createPrivately } from './settings.mjs';

createPrivately();

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function port(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 1 && value <= 65535) return value;
  console.error(`环境变量 ${name} 要填 1 到 65535 之间的数字`);
  process.exit(1);
}

const ports = { web: port('OPENICE_PORT', 3000), api: port('OPENICE_API_PORT', 3001) };
if (ports.web === ports.api) { console.error('OPENICE_PORT 和 OPENICE_API_PORT 不能相同'); process.exit(1); }

const runtime = createRuntime({
  dataDir: process.env.OPENICE_DATA_DIR || join(ROOT, 'data'),
  secretsDir: process.env.OPENICE_SECRETS_DIR || join(ROOT, 'secrets'),
  publicDir: join(ROOT, 'public'),
  host: process.env.OPENICE_HOST || '127.0.0.1',
  ports, createApp
});

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { await runtime.stop(); } finally { process.exit(0); }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try { await runtime.start(); }
catch (error) { console.error(error.message); process.exit(1); }
