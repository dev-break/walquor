import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

/**
 * Entry point of the lab's worker containers. It starts the unmodified Walquor worker
 * and can kill it with SIGKILL on request from the lab, which is reachable only on the
 * internal network. This keeps fault injection out of the product and avoids any access
 * to the Docker socket.
 */
let child: ChildProcess | null = null;
let stopping = false;
const file = process.env.LAB_ENROLL_FILE ?? '/enroll/token';
function start() {
  if (stopping) return;
  if (!existsSync(file)) return void setTimeout(start, 1000);
  // Own process group: killing it also ends pg_basebackup, pg_receivewal and sandboxes, as a power failure would.
  child = spawn('/usr/local/bin/walquor', ['start'], {
    stdio: 'inherit',
    detached: true,
    env: { ...process.env, WALQUOR_WORKER_TOKEN: readFileSync(file, 'utf8').trim() },
  });
  child.on('exit', () => {
    child = null;
    setTimeout(start, 6000);
  });
}
createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/kill') return void res.writeHead(404).end();
  if (child?.pid) process.kill(-child.pid, 'SIGKILL');
  res.end('killed');
}).listen(9900);
for (const s of ['SIGTERM', 'SIGINT'] as const)
  process.on(s, () => {
    stopping = true;
    if (!child) process.exit(0);
    child.on('exit', () => process.exit(0));
    child.kill('SIGTERM');
  });
start();
