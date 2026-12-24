import { type ChildProcess, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { JobError } from './errors.ts';
import { redact } from './redact.ts';

/**
 * Child process helper. Arguments are always passed as an array (never through a
 * shell) and the environment is built from an explicit allowlist, so Walquor's own
 * secrets are not inherited by PostgreSQL tools or sandboxed servers.
 */
const PASS_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'HOME'];
export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k];
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

export interface ProcOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  signal?: AbortSignal;
  stdin?: boolean;
  onStderr?: (line: string) => void;
  /** Lower CPU priority for heavy background work. */
  nice?: number;
}
export interface Proc {
  child: ChildProcess;
  stdout: Readable;
  stdin: Writable;
  stderr: () => string;
  /** Resolves on exit code 0, rejects with a JobError that carries the redacted stderr otherwise. */
  done: Promise<void>;
  kill: (sig?: NodeJS.Signals) => void;
}

export function start(cmd: string, args: string[], opts: ProcOptions = {}): Proc {
  const [bin, argv] = opts.nice ? ['nice', ['-n', String(opts.nice), cmd, ...args]] : [cmd, args];
  const child = spawn(bin, argv, {
    env: cleanEnv(opts.env),
    cwd: opts.cwd,
    stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    shell: false,
  });
  let tail = '';
  let buf = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => {
    tail = (tail + d).slice(-16_384);
    if (opts.onStderr) {
      buf += d;
      const lines = buf.split(/[\r\n]+/);
      buf = lines.pop() ?? '';
      for (const l of lines) if (l.trim()) opts.onStderr(redact(l.trim()));
    }
  });
  let killTimer: NodeJS.Timeout | undefined;
  // 'close' fires only after every pipe is drained. When the reader is gone, unread output would block it forever.
  const release = () => {
    child.stdout?.destroy();
    child.stdin?.destroy();
  };
  child.on('exit', (code) => {
    if (code !== 0) release();
  });
  const kill = (sig: NodeJS.Signals = 'SIGTERM') => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill(sig);
    release();
    killTimer ??= setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
  };
  const onAbort = () => kill();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  const name = cmd.split('/').pop()!;
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (e) => reject(new JobError('tool_unavailable', `Cannot start ${name}: ${e.message}`)));
    child.on('close', (code, sig) => {
      clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (code === 0) return resolve();
      const detail = redact(tail.trim()).slice(-3000);
      reject(
        new JobError(
          `${name}_failed`,
          `${name} ${sig ? `was killed (${sig})` : `exited with code ${code}`}${detail ? `: ${detail}` : ''}`,
        ),
      );
    });
  });
  done.catch(() => {}); // Callers always await `done`; this avoids a crash if a sibling in the pipeline fails first.
  // A reader that goes away must not crash the process with EPIPE; the exit code carries the real error.
  child.stdin?.on('error', () => {});
  return { child, stdout: child.stdout!, stdin: child.stdin!, stderr: () => redact(tail), done, kill };
}

export async function run(
  cmd: string,
  args: string[],
  opts: ProcOptions & { input?: string } = {},
): Promise<string> {
  const p = start(cmd, args, { ...opts, stdin: opts.input !== undefined });
  if (opts.input !== undefined) p.stdin.end(opts.input);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of p.stdout) {
    size += (c as Buffer).length;
    if (size <= 64 * 1024 * 1024) chunks.push(c as Buffer);
  }
  await p.done;
  return Buffer.concat(chunks).toString('utf8');
}
