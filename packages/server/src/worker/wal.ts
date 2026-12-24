import { join } from 'node:path';
import type { Config } from '../config.ts';
import { WalReceiver, type WalSample } from '../engine/walreceiver.ts';
import { errorInfo } from '../lib/errors.ts';
import { log } from '../lib/log.ts';
import { sleep } from '../lib/util.ts';
import { openStore } from '../storage/index.ts';
import type { WorkerApi } from './runner.ts';

/** Keeps leased WAL streams running and gives them up the moment the lease cannot be confirmed. */
export class WalManager {
  readonly #c: Config;
  readonly #api: WorkerApi;
  readonly #streams = new Map<string, { abort: AbortController; done: Promise<void> }>();
  #stopping = new AbortController();
  constructor(c: Config, api: WorkerApi) {
    this.#c = c;
    this.#api = api;
  }
  get size() {
    return this.#streams.size;
  }
  async run(max: number) {
    while (!this.#stopping.signal.aborted) {
      const s = await this.#api
        .claimWal({ have: this.#streams.size, max })
        .catch((e) => void log.warn({ err: errorInfo(e).message }, 'Cannot claim WAL streams'));
      if (s && !this.#streams.has(s.instance.id)) {
        const abort = new AbortController();
        const done = this.#stream(s, abort).finally(() => this.#streams.delete(s.instance.id));
        this.#streams.set(s.instance.id, { abort, done });
        continue;
      }
      await sleep(1500, this.#stopping.signal);
    }
  }
  async stop() {
    this.#stopping.abort();
    for (const s of this.#streams.values()) s.abort.abort('shutdown');
    await Promise.allSettled([...this.#streams.values()].map((s) => s.done));
  }

  async #stream(s: NonNullable<Awaited<ReturnType<WorkerApi['claimWal']>>>, abort: AbortController) {
    const id = { instanceId: s.instance.id, epoch: s.epoch };
    const wlog = log.child({ instance: s.instance.id, stream: s.instance.name });
    let sample: WalSample | undefined;
    let deadline = Date.now() + this.#c.leaseSeconds * 1000;
    const finished = new AbortController();
    const beat = (async () => {
      while (!finished.signal.aborted) {
        const at = Date.now();
        try {
          const r = await this.#api.renewWal({ ...id, sample });
          deadline = at + r.leaseSeconds * 1000;
          if (r.stop && !abort.signal.aborted) abort.abort('shutdown');
        } catch (e: any) {
          if (e?.code === 'lease_lost' || Date.now() > deadline - 2000) {
            wlog.warn('WAL stream lease lost; stopping');
            abort.abort('lease_lost');
          }
        }
        await sleep(2000, finished.signal);
      }
    })();
    let error: string | null = null;
    try {
      await new WalReceiver({
        instanceId: s.instance.id,
        target: s.instance.target,
        major: s.instance.major,
        dir: join(this.#c.workDir, `wal-${s.instance.id}-${s.epoch}`),
        slot: s.slot,
        mayCreateSlot: s.firstTime,
        systemIdentifier: s.systemIdentifier,
        segmentSize: s.segmentSize,
        resume: s.resume,
        stores: s.storages.map((d) => ({ id: d.id, store: openStore(d, this.#c.fsRoots) })),
        recipients: s.recipients,
        compressionLevel: s.compressionLevel,
        partialIntervalMs: s.partialSeconds * 1000,
        maxPending: 64,
        signal: abort.signal,
        host: {
          record: (records) => this.#api.recordWal({ ...id, systemIdentifier: s.systemIdentifier, records }),
          covered: async (lsn, at) => void (await this.#api.coverWal({ ...id, lsn, at })),
          sample: async (x) => {
            sample = x;
          },
          gap: async (from, to, reason, timeline) =>
            void (await this.#api.walGap({ ...id, from, to, reason, timeline })),
          event: (level, message) => wlog[level](message),
        },
      }).run();
    } catch (e: any) {
      if (e?.code !== 'lease_lost' && abort.signal.reason !== 'lease_lost') {
        error = errorInfo(e).message;
        wlog.warn({ err: error }, 'WAL stream stopped');
      }
    } finally {
      finished.abort();
      await beat;
      if (abort.signal.reason !== 'lease_lost') await this.#api.releaseWal({ ...id, error }).catch(() => {});
    }
  }
}
