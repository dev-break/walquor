import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { freePort } from './source.ts';
import type { Stack } from './stack.ts';

/** A separate operating system process, so tests can kill or freeze it the way real failures do. */
export class Node {
  readonly name: string;
  readonly child: ChildProcess;
  readonly url: string | null;
  log = '';
  constructor(name: string, child: ChildProcess, url: string | null) {
    this.name = name;
    this.child = child;
    this.url = url;
    for (const s of [child.stdout, child.stderr])
      s!.on('data', (d) => (this.log = (this.log + d).slice(-20_000)));
  }
  static async start(s: Stack, role: 'server' | 'worker', name: string, extra: Record<string, string> = {}) {
    const port = await freePort();
    const env: Record<string, string> = {
      PATH: process.env.PATH!,
      HOME: '/tmp',
      LANG: 'C.UTF-8',
      ...s.env({
        WALQUOR_ROLE: role,
        WALQUOR_WORKER_NAME: name,
        WALQUOR_PORT: String(port),
        WALQUOR_DATA_DIR: join(s.dir, `node-${name}`),
        WALQUOR_LOG_LEVEL: 'info',
        ...extra,
      }),
    };
    if (role === 'worker') {
      delete env.WALQUOR_DATABASE_URL;
      delete env.WALQUOR_MASTER_KEY;
    }
    // detached: the whole process group, including pg_receivewal and postgres children, receives the signals below.
    const child = spawn(process.execPath, ['src/main.ts', 'start'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const n = new Node(name, child, role === 'server' ? `http://127.0.0.1:${port}` : null);
    const end = Date.now() + 15_000;
    while (!n.log.includes(role === 'server' ? 'Walquor is ready' : 'Worker started')) {
      if (child.exitCode !== null || Date.now() > end) throw new Error(`${name} did not start: ${n.log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    return n;
  }
  signal(sig: NodeJS.Signals) {
    try {
      process.kill(-this.child.pid!, sig);
    } catch {}
  }
  async stop(sig: NodeJS.Signals = 'SIGKILL') {
    if (this.child.exitCode !== null || this.child.signalCode) return;
    const done = new Promise((r) => this.child.on('exit', r));
    if (sig === 'SIGKILL') this.signal('SIGCONT');
    if (sig === 'SIGKILL') this.signal(sig);
    else this.child.kill(sig);
    await done;
  }
}
