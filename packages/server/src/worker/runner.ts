import { mkdir, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { JobContext } from '../control/context.ts';
import type { Gateway } from '../control/gateway.ts';
import type { ClaimedJob } from '../control/jobs.ts';
import { errorInfo, JobError } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { sleep } from '../lib/util.ts';
import { installedMajors } from '../pg/binaries.ts';
import { VERSION } from '../version.ts';
import { handlers } from './handlers/index.ts';
import { WalManager } from './wal.ts';

/** Gateway methods bound to one worker; implemented in-process or over HTTPS. */
export type WorkerApi = {
  [K in keyof Gateway as Gateway[K] extends (w: any, ...a: any) => any ? K : never]: Gateway[K] extends (
    w: any,
    p: infer P,
  ) => infer R
    ? (p: P) => R
    : never;
};
export interface JobRun {
  job: ClaimedJob;
  context: JobContext;
  api: WorkerApi;
  config: Config;
  dir: string;
  signal: AbortSignal;
  lease: { id: string; fence: number };
  stage(name: string, message?: string): void;
  progress(done: number, total: number): void;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  sandboxes: SandboxKeeper;
}
export interface SandboxKeeper {
  /** Keeps the job's directory and a stop function after the job finished. The id is the job id. */
  add(id: string, stop: () => Promise<void>): void;
}

export class Worker {
  readonly #c: Config;
  readonly #api: WorkerApi;
  readonly #running = new Map<string, { abort: AbortController; done: Promise<void>; lane: string }>();
  readonly #sandboxes = new Map<string, () => Promise<void>>();
  readonly #wal: WalManager;
  readonly #stopping = new AbortController();
  #loops: Promise<void>[] = [];
  #leaseMs = 45_000;
  constructor(c: Config, api: WorkerApi) {
    this.#c = c;
    this.#api = api;
    this.#wal = new WalManager(c, api);
  }
  static capabilities() {
    return { postgres: installedMajors(), arch: process.arch };
  }

  async start() {
    await mkdir(this.#c.workDir, { recursive: true, mode: 0o700 });
    // Work directories belong to jobs of a previous process; none of them can still be running.
    for (const d of await readdir(this.#c.workDir))
      if (/^(job|wal)-/.test(d)) await rm(join(this.#c.workDir, d), { recursive: true, force: true });
    await this.#api.sandboxesLost(undefined as never);
    this.#loops = [
      this.#heartbeats(),
      this.#claims('heavy', this.#c.worker.concurrency),
      this.#claims('light', 3),
      this.#wal.run(this.#c.worker.walStreams),
    ];
    log.info({ version: VERSION, postgres: installedMajors() }, 'Worker started');
  }

  /**
   * Graceful shutdown: no new work, running jobs are interrupted and handed back to
   * the queue at once instead of waiting for their lease to expire.
   */
  async stop() {
    this.#stopping.abort('shutdown');
    for (const r of this.#running.values()) r.abort.abort('shutdown');
    await Promise.allSettled([
      ...this.#loops,
      this.#wal.stop(),
      ...[...this.#running.values()].map((r) => r.done),
    ]);
    for (const [id, stop] of this.#sandboxes) {
      await stop().catch(() => {});
      await this.#api.sandboxStopped({ id }).catch(() => {});
    }
  }

  async #heartbeats() {
    const signal = this.#stopping.signal;
    while (!signal.aborted) {
      try {
        const fs = await statfs(this.#c.workDir);
        const mem = process.memoryUsage();
        const r = await this.#api.heartbeat({
          stats: {
            jobs: this.#running.size,
            walStreams: this.#wal.size,
            sandboxes: this.#sandboxes.size,
            workFreeBytes: fs.bavail * fs.bsize,
            workTotalBytes: fs.blocks * fs.bsize,
            rssBytes: mem.rss,
            load1: Math.round(loadavg()[0]! * 100) / 100,
            uptimeSeconds: Math.round(process.uptime()),
          },
          capabilities: Worker.capabilities(),
        });
        this.#leaseMs = r.leaseSeconds * 1000;
        // Container health checks look at the age of this file; workers do not listen on a port.
        await writeFile(join(this.#c.workDir, 'alive'), String(Date.now()));
        for (const id of r.stopSandboxes) {
          await this.#sandboxes
            .get(id)?.()
            .catch(() => {});
          this.#sandboxes.delete(id);
          await this.#api.sandboxStopped({ id });
        }
      } catch (e) {
        log.warn({ err: errorInfo(e).message }, 'Heartbeat failed');
      }
      await sleep(5000, signal);
    }
  }

  async #claims(lane: 'heavy' | 'light', limit: number) {
    const signal = this.#stopping.signal;
    while (!signal.aborted) {
      if ([...this.#running.values()].filter((r) => r.lane === lane).length < limit) {
        const c = await this.#api.claimJob({ lane }).catch((e) => {
          log.warn({ err: errorInfo(e).message }, 'Cannot reach the job queue');
          return undefined;
        });
        if (c) {
          const abort = new AbortController();
          const done = this.#execute(c.job, c.context, abort).finally(() => this.#running.delete(c.job.id));
          this.#running.set(c.job.id, { abort, done, lane });
          continue;
        }
        if (c === undefined) await sleep(3000, signal);
      }
      await sleep(lane === 'heavy' ? 1000 : 700, signal);
    }
  }

  async #execute(job: ClaimedJob, context: JobContext, abort: AbortController) {
    const lease = { id: job.id, fence: job.fence };
    const dir = join(this.#c.workDir, `job-${job.id}-${job.fence}`);
    const events: { level: string; stage: string; message: string }[] = [];
    let stage = 'starting';
    let progress: { done: number; total: number } | undefined;
    let cancelled = false;
    // The local deadline is counted from before the last successful renewal, so it always ends before the server-side lease.
    let deadline = Date.now() + this.#leaseMs;
    const jlog = log.child({ job: job.id, type: job.type, correlationId: job.correlation_id || undefined });
    const flush = async () => {
      if (events.length) await this.#api.jobEvents({ ...lease, events: events.splice(0, 200) });
    };
    const beat = async () => {
      while (!abort.signal.aborted) {
        await sleep(Math.min(2000, this.#leaseMs / 4), finished.signal);
        if (finished.signal.aborted) return;
        const at = Date.now();
        try {
          const r = await this.#api.renewJob({ ...lease, stage, progress });
          deadline = at + r.leaseSeconds * 1000;
          await flush();
          if (r.cancel) {
            cancelled = true;
            abort.abort('cancelled');
          }
        } catch (e: any) {
          if (e?.code === 'lease_lost') abort.abort('lease_lost');
          else if (Date.now() > deadline - 2000) {
            jlog.warn('Cannot renew the lease in time; stopping this job');
            abort.abort('lease_lost');
          }
        }
      }
    };
    const finished = new AbortController();
    const beating = beat();
    const timeout = setTimeout(() => abort.abort('timeout'), job.timeout_seconds * 1000);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      jlog.info({ attempt: job.attempt }, 'Job started');
      const run: JobRun = {
        job,
        context,
        api: this.#api,
        config: this.#c,
        dir,
        signal: abort.signal,
        lease,
        stage: (name, message) => {
          stage = name;
          progress = undefined;
          if (message) events.push({ level: 'info', stage, message });
        },
        progress: (done, total) => {
          progress = { done, total };
        },
        log: (level, message) => events.push({ level, stage, message }),
        sandboxes: { add: (id, stop) => this.#sandboxes.set(id, stop) },
      };
      const result = await handlers[job.type](run as any);
      if (abort.signal.aborted) throw new JobError('aborted', `Interrupted (${abort.signal.reason})`);
      await flush();
      await this.#api.finishJob({ ...lease, result });
      jlog.info('Job finished');
    } catch (e) {
      const info = errorInfo(e);
      const reason = abort.signal.reason;
      if (reason === 'lease_lost' || info.code === 'lease_lost')
        jlog.warn('Job abandoned: its lease moved to another worker');
      else {
        const report = cancelled
          ? { code: 'cancelled', message: 'Cancelled by user', retryable: false, cancelled: true }
          : reason === 'timeout'
            ? {
                code: 'timeout',
                message: `The job exceeded its time limit of ${job.timeout_seconds} seconds`,
                retryable: false,
              }
            : reason === 'shutdown'
              ? {
                  code: 'worker_shutdown',
                  message: 'The worker is shutting down; another worker will take over',
                  retryable: true,
                }
              : info;
        jlog.error({ code: report.code, err: report.message }, 'Job failed');
        await flush().catch(() => {});
        await this.#api
          .failJob({ ...lease, ...report })
          .catch((x) =>
            jlog.warn({ err: errorInfo(x).message }, 'Could not report the failure; the lease will expire'),
          );
      }
    } finally {
      clearTimeout(timeout);
      finished.abort();
      await beating;
      if (!this.#sandboxes.has(job.id)) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
