// Ports for tests. Test files run in parallel, so a number that was free a moment ago may be taken when it
// is used. Every number is therefore reserved with a lock file, across processes and across test runs.
import net from 'node:net';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Below 32768: from there on, Linux hands ports out to outgoing connections, which may take a free one first.
const FIRST = 21000, LAST = 21999;
const LOCKS = join(tmpdir(), 'openice-test-ports');
const lockOf = port => join(LOCKS, `${port}.lock`);
const held = new Set();
process.once('exit', () => { for (const port of held) try { rmSync(lockOf(port), { force: true }); } catch { /* best effort */ } });

function reserve(port) {
  try { writeFileSync(lockOf(port), String(process.pid), { flag: 'wx' }); return true; }
  catch { /* held, or being removed right now */ return false; }
}
// The lock of a run that was killed: its process is gone.
function isStale(port) {
  try {
    const pid = Number(readFileSync(lockOf(port), 'utf8'));
    if (!pid) return false;                  // being written
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  } catch { return false; }
}
const bindable = port => new Promise(resolve => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});

// Reserves a free port for the rest of this process.
export async function testPort() {
  mkdirSync(LOCKS, { recursive: true });
  for (const takeOver of [false, true]) {
    for (let port = FIRST; port <= LAST; port++) {
      if (held.has(port)) continue;
      if (takeOver && isStale(port)) rmSync(lockOf(port), { force: true });
      if (!reserve(port)) continue;
      held.add(port);
      if (await bindable(port)) return port;
      held.delete(port);
      rmSync(lockOf(port), { force: true });
    }
  }
  throw new Error(`没有可用的测试端口（${FIRST}–${LAST}）`);
}
export const testPorts = count => Promise.all(Array.from({ length: count }, testPort));
