import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type pg from 'pg';
import { CoverClock } from '../domain/cover-clock.ts';
import { errorInfo, JobError } from '../lib/errors.ts';
import {
  formatLsn,
  parseHistory,
  parseLsn,
  parseSegmentName,
  segmentName,
  segmentStart,
  segnoOf,
} from '../lib/lsn.ts';
import { type Proc, start } from '../lib/proc.ts';
import { byCodeUnit, mapLimit, sleep } from '../lib/util.ts';
import { pgBin } from '../pg/binaries.ts';
import { connectPg, libpqEnv, type PgTarget } from '../pg/connect.ts';
import { identifySystem, timelineHistory } from '../pg/inspect.ts';
import { type WalKind, walKey } from '../storage/layout.ts';
import type { ObjectStore } from '../storage/types.ts';
import { storeStream } from './pipeline.ts';

/**
 * Continuous WAL archiving for one instance.
 *
 * pg_receivewal writes to a local spool, but it does NOT own the replication slot.
 * If it did, the source could recycle WAL that exists only on this worker's disk,
 * and losing the worker would leave a permanent gap. Instead the slot is advanced
 * explicitly, and only past segments that backup storage has acknowledged. Any other
 * worker can therefore resume from the slot at any time.
 */
export interface WalCopy {
  storageId: string;
  key: string;
  bytes: number;
}
export interface WalRecord {
  kind: WalKind;
  timeline: number;
  segno: string;
  endLsn: string | null;
  sha256: string;
  coversUntil: string | null;
  content?: string;
  copies: WalCopy[];
}
export interface WalSample {
  status: 'starting' | 'streaming' | 'stalled' | 'error' | 'gap';
  sourceLsn?: string;
  receivedLsn?: string;
  timeline?: number;
  sampledAt?: string;
  slotWalStatus?: string | null;
  slotRetainedBytes?: number | null;
  pendingSegments: number;
  bytesPerSecond: number;
  error?: string | null;
}
export interface WalHost {
  /** Persists stored WAL under the stream's fencing epoch. Throws FenceError when the lease moved on. */
  record(records: WalRecord[]): Promise<{ slotLsn: string | null }>;
  /** The source has written nothing beyond `lsn` at time `at`, and everything up to `lsn` is stored. */
  covered(lsn: string, at: string): Promise<void>;
  sample(s: WalSample): Promise<void>;
  gap(fromLsn: string, toLsn: string, reason: string, timeline: number): Promise<void>;
  event(level: 'info' | 'warn' | 'error', message: string): void;
}
export interface WalReceiverOptions {
  instanceId: string;
  target: PgTarget;
  major: number;
  dir: string;
  slot: string;
  /** False once the slot has existed: its absence then means WAL continuity may be broken. */
  mayCreateSlot: boolean;
  systemIdentifier: string | null;
  segmentSize: number;
  resume: { timeline: number; lsn: string } | null;
  stores: { id: string; store: ObjectStore }[];
  recipients: string[];
  compressionLevel: number;
  /** How often the unfinished segment is copied to storage; bounds data loss on quiet systems. */
  partialIntervalMs: number;
  maxPending: number;
  signal: AbortSignal;
  host: WalHost;
}

export class WalReceiver {
  readonly #o: WalReceiverOptions;
  #sql: pg.Client | null = null;
  #proc: Proc | null = null;
  #procExit: Error | null | undefined;
  readonly #clock = new CoverClock();
  #durable = 0n;
  #received = 0n;
  #lastPartial = { at: 0, lsn: 0n };
  /** Name of the current pg_receivewal in pg_stat_replication; unique, so another receiver's position is never read. */
  #appName = '';
  #rate = { at: performance.now(), bytes: 0, value: 0 };
  #historySent = new Set<string>();
  constructor(o: WalReceiverOptions) {
    this.#o = o;
  }

  /** Runs until the signal aborts or an error makes continuing pointless. */
  async run() {
    const o = this.#o;
    await rm(o.dir, { recursive: true, force: true });
    await mkdir(o.dir, { recursive: true, mode: 0o700 });
    try {
      const from = await this.#prepare();
      await writeFile(join(o.dir, `${segmentName(from.timeline, from.segno, o.segmentSize)}.partial`), '', {
        mode: 0o600,
      });
      this.#durable = segmentStart(from.segno, o.segmentSize);
      o.host.event('info', `Streaming WAL from ${formatLsn(this.#durable)} on timeline ${from.timeline}`);
      await this.#startProcess();
      let lastSample = 0;
      while (!o.signal.aborted) {
        const pending = await this.#archiveCompleted();
        if (Date.now() - lastSample >= 2000) {
          lastSample = Date.now();
          await this.#sample(pending);
        }
        await this.#maybePartial();
        await this.#supervise(pending);
        await sleep(300, o.signal);
      }
    } finally {
      this.#proc?.kill('SIGINT');
      await this.#proc?.done.catch(() => {});
      // One last pass so an orderly shutdown hands over as little unarchived WAL as possible.
      if (o.signal.reason === 'shutdown') await this.#archiveCompleted().catch(() => {});
      await this.#sql?.end().catch(() => {});
      await rm(o.dir, { recursive: true, force: true });
    }
  }

  async #db(): Promise<pg.Client> {
    if (this.#sql) return this.#sql;
    const c = await connectPg(this.#o.target, { app: 'walquor-wal-monitor', statementTimeoutMs: 15_000 });
    c.on('end', () => {
      if (this.#sql === c) this.#sql = null;
    });
    this.#sql = c;
    return c;
  }

  async #prepare(): Promise<{ timeline: number; segno: bigint }> {
    const o = this.#o;
    const id = await identifySystem(o.target);
    if (o.systemIdentifier && id.systemIdentifier !== o.systemIdentifier)
      throw new JobError(
        'system_changed',
        `The server at ${o.target.host}:${o.target.port} is a different PostgreSQL cluster (system identifier ${id.systemIdentifier}, expected ${o.systemIdentifier})`,
        {
          retryable: false,
          hint: 'If the cluster was re-initialized, register it as a new instance. Mixing WAL of two clusters would destroy recoverability.',
        },
      );
    const db = await this.#db();
    if ((await db.query('select pg_is_in_recovery() as r')).rows[0].r)
      throw new JobError('not_primary', 'The server is a standby; WAL archiving must follow the primary', {
        hint: 'Point the instance at the primary or at an address that follows it.',
      });
    const slotSql =
      'select restart_lsn::text as lsn, wal_status, slot_type, active from pg_replication_slots where slot_name = $1';
    let slot = (await db.query(slotSql, [o.slot])).rows[0];
    if (slot && slot.slot_type !== 'physical')
      throw new JobError('slot_conflict', `Replication slot ${o.slot} exists but is not physical`, {
        retryable: false,
      });
    if (!slot) {
      if (!o.mayCreateSlot)
        o.host.event(
          'warn',
          `Replication slot ${o.slot} disappeared from the source (failover or manual removal); creating it again`,
        );
      await db.query('select pg_create_physical_replication_slot($1, true)', [o.slot]);
      slot = (await db.query(slotSql, [o.slot])).rows[0];
      o.host.event('info', `Created replication slot ${o.slot} at ${slot.lsn}`);
    }
    const lost = slot.wal_status === 'lost' || !slot.lsn;
    if (lost) {
      // An invalidated slot can never be used again. It is ours by name and holds nothing, so replacing it loses nothing.
      o.host.event(
        'error',
        `Replication slot ${o.slot} was invalidated by the source (max_slot_wal_keep_size exceeded)`,
      );
      await db.query('select pg_drop_replication_slot($1)', [o.slot]);
      await db.query('select pg_create_physical_replication_slot($1, true)', [o.slot]);
      slot = (await db.query(slotSql, [o.slot])).rows[0];
    }
    const slotSeg = segnoOf(parseLsn(slot.lsn), o.segmentSize);
    if (!o.resume) return { timeline: id.timeline, segno: slotSeg };
    const want = id.timeline > o.resume.timeline ? await this.#afterFork(id.timeline, o.resume) : o.resume;
    if (!want) {
      await o.host.gap(slot.lsn, slot.lsn, 'the server follows an unrelated history', id.timeline);
      return { timeline: id.timeline, segno: slotSeg };
    }
    const wantSeg = segnoOf(parseLsn(want.lsn), o.segmentSize);
    if (slotSeg <= wantSeg && !lost) return { timeline: want.timeline, segno: wantSeg };
    // The slot starts later than our archive ends. The WAL may still be on disk (wal_keep_size), so ask before giving up.
    if (await this.#walStillThere(db, want.timeline, wantSeg))
      return { timeline: want.timeline, segno: wantSeg };
    await o.host.gap(
      formatLsn(segmentStart(wantSeg, o.segmentSize)),
      formatLsn(segmentStart(slotSeg, o.segmentSize)),
      lost ? 'replication slot was invalidated' : 'replication slot was missing',
      id.timeline,
    );
    return { timeline: id.timeline, segno: slotSeg };
  }
  /**
   * The server moved to a new timeline. If that timeline branched off before the end of our archive (a lagging
   * standby was promoted, or the server was replaced by an earlier recovery), the archive continues at the branch.
   * Null: the new timeline does not descend from ours.
   */
  async #afterFork(current: number, resume: { timeline: number; lsn: string }) {
    const history = parseHistory(await timelineHistory(this.#o.target, current));
    const i = history.findIndex((h) => h.timeline === resume.timeline);
    if (i < 0) return null;
    const size = this.#o.segmentSize;
    const fork = segnoOf(parseLsn(history[i]!.switchLsn), size);
    if (fork >= segnoOf(parseLsn(resume.lsn), size)) return resume;
    const timeline = history[i + 1]?.timeline ?? current;
    this.#o.host.event(
      'warn',
      `Timeline ${timeline} branched off at ${history[i]!.switchLsn}, before the end of the archive at ${resume.lsn}; continuing there`,
    );
    return { timeline, lsn: formatLsn(segmentStart(fork, size)) };
  }
  async #walStillThere(db: pg.Client, timeline: number, segno: bigint) {
    try {
      // After a promotion the segment containing the switch point exists only under the new timeline's name.
      const name = segmentName(timeline, segno, this.#o.segmentSize);
      const r = await db.query(
        'select 1 from pg_ls_waldir() where name = $1 or (length(name) = 24 and right(name, 16) = right($1, 16) and left(name, 8) > left($1, 8))',
        [name],
      );
      return (r.rowCount ?? 0) > 0;
    } catch {
      return false; // needs pg_monitor; without it a gap is assumed rather than hidden
    }
  }

  async #startProcess() {
    const o = this.#o;
    this.#appName = `walquor_${o.instanceId.slice(0, 8)}_${randomBytes(6).toString('hex')}`;
    this.#received = 0n; // until this very process has reported a position
    const env = await libpqEnv(o.target, o.dir, this.#appName);
    this.#procExit = undefined;
    const p = start(
      pgBin(o.major, 'pg_receivewal'),
      ['-D', o.dir, '--synchronous', '--no-loop', '--no-password', '--status-interval=2'],
      { env },
    );
    this.#proc = p;
    p.stdout.resume();
    p.done.then(
      () => (this.#procExit = null),
      (e) => (this.#procExit = e),
    );
  }
  async #supervise(pending: number) {
    const o = this.#o;
    if (this.#procExit === undefined) {
      if (pending > o.maxPending) {
        // Storage cannot keep up. Stop receiving; the source retains WAL through the slot, not this worker's disk.
        o.host.event('warn', `Pausing the WAL stream: ${pending} segments are waiting for storage`);
        this.#proc!.kill('SIGINT');
        await this.#proc!.done.catch(() => {});
      }
      return;
    }
    if (pending > Math.floor(o.maxPending / 2)) return;
    const err = this.#procExit;
    if (err && /has already been removed/.test(err.message)) {
      const db = await this.#db();
      const now = (
        await db.query('select restart_lsn::text as lsn from pg_replication_slots where slot_name=$1', [
          o.slot,
        ])
      ).rows[0]?.lsn;
      if (now && parseLsn(now) > this.#durable)
        await o.host.gap(
          formatLsn(this.#durable),
          now,
          'the source removed WAL that was not archived yet',
          (await identifySystem(o.target)).timeline,
        );
      throw new JobError('wal_gap', 'The source no longer has the next WAL segment; the archive has a gap', {
        cause: err,
      });
    }
    if (
      err &&
      !/could not connect|server closed|connection|terminat|shutting down|starting up|SIGINT/i.test(
        err.message,
      )
    )
      throw err;
    if (err)
      throw new JobError('pg_unreachable', `WAL stream interrupted: ${errorInfo(err).message}`, {
        cause: err,
      });
    await this.#startProcess();
  }

  /** Uploads one WAL file to every destination. One acknowledged copy is enough to continue; the rest are repaired later. */
  async #store(
    kind: WalKind,
    name: string,
    sha256: string,
    covers: string | null,
    open: () => Readable,
    endLsn?: bigint,
  ): Promise<WalCopy[]> {
    const o = this.#o;
    const key = walKey(o.instanceId, {
      kind,
      name,
      sha256,
      coversUntilMs: covers ? Date.parse(covers) : 0,
      endLsn,
    });
    const results = await Promise.allSettled(
      o.stores.map(async ({ id, store }) => {
        const existing = await store.head(key);
        if (existing) return { storageId: id, key, bytes: existing.size };
        const r = await storeStream(open(), {
          store,
          key,
          recipients: o.recipients,
          compress: { level: o.compressionLevel, threads: 1 },
          signal: AbortSignal.any([o.signal, AbortSignal.timeout(180_000)]),
        });
        if (r.plainSha256 !== sha256)
          throw new JobError('integrity_error', `WAL file ${name} changed while it was uploaded`);
        return { storageId: id, key, bytes: r.bytes };
      }),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    if (!ok.length) throw (results[0] as PromiseRejectedResult).reason;
    return ok;
  }

  async #archiveCompleted(): Promise<number> {
    const o = this.#o;
    const files = await readdir(o.dir);
    for (const f of files.filter((x) => /^[0-9A-F]{8}\.history$/.test(x))) {
      if (this.#historySent.has(f)) continue;
      const content = await readFile(join(o.dir, f));
      const sha = createHash('sha256').update(content).digest('hex');
      const name = f.slice(0, 8);
      const copies = await this.#store('history', name, sha, null, () => Readable.from([content]));
      await o.host.record([
        {
          kind: 'history',
          timeline: Number.parseInt(name, 16),
          segno: '0',
          endLsn: null,
          sha256: sha,
          coversUntil: null,
          content: content.toString('utf8'),
          copies,
        },
      ]);
      this.#historySent.add(f);
      o.host.event('info', `Archived timeline history ${f}`);
    }
    // Oldest first, a few in parallel, but recorded strictly in order so the durable position never skips a segment.
    const done = files.filter((f) => /^[0-9A-F]{24}$/.test(f)).sort(byCodeUnit);
    const batch = done.slice(0, 8);
    if (!batch.length) return 0;
    let pending = done.length;
    try {
      const infos = await mapLimit(batch, 4, async (f) => {
        const path = join(o.dir, f);
        if ((await stat(path)).size !== o.segmentSize)
          throw new JobError('wal_size', `WAL segment ${f} has an unexpected size`);
        const { timeline, segno } = parseSegmentName(f, o.segmentSize)!;
        const h = createHash('sha256');
        for await (const c of createReadStream(path, { highWaterMark: 1 << 20 })) h.update(c as Buffer);
        return {
          f,
          path,
          timeline,
          segno,
          sha: h.digest('hex'),
          end: segmentStart(segno + 1n, o.segmentSize),
        };
      });
      const covers = infos.map((i) => this.#clock.at(i.end));
      const copies = await mapLimit(infos, 4, (i, n) =>
        this.#store('segment', i.f, i.sha, covers[n]!, () =>
          createReadStream(i.path, { highWaterMark: 1 << 20 }),
        ),
      );
      const { slotLsn } = await o.host.record(
        infos.map((i, n) => ({
          kind: 'segment',
          timeline: i.timeline,
          segno: String(i.segno),
          endLsn: formatLsn(i.end),
          sha256: i.sha,
          coversUntil: covers[n]!,
          copies: copies[n]!,
        })),
      );
      for (const i of infos) await rm(i.path, { force: true });
      this.#durable = infos.at(-1)!.end;
      this.#clock.recorded(this.#durable);
      this.#rate.bytes += infos.length * o.segmentSize;
      pending -= infos.length;
      if (slotLsn) await this.#advanceSlot(slotLsn);
    } catch (e: any) {
      if (e?.code === 'lease_lost' || ['integrity_error', 'wal_size', 'wal_conflict'].includes(e?.code))
        throw e;
      if (o.signal.aborted) return pending;
      await o.host.sample({
        status: 'stalled',
        pendingSegments: pending,
        bytesPerSecond: 0,
        error: errorInfo(e).message,
      });
      await sleep(3000, o.signal);
    }
    return pending;
  }

  async #advanceSlot(lsn: string) {
    try {
      const db = await this.#db();
      await db.query(
        `select pg_replication_slot_advance(slot_name, $2::pg_lsn) from pg_replication_slots
         where slot_name = $1 and not active and restart_lsn < $2::pg_lsn and $2::pg_lsn <= pg_current_wal_flush_lsn()`,
        [this.#o.slot, lsn],
      );
    } catch (e) {
      // Not fatal: the source keeps more WAL than necessary until the next segment succeeds.
      this.#o.host.event('warn', `Could not advance the replication slot: ${errorInfo(e).message}`);
    }
  }

  async #sample(pending: number) {
    const o = this.#o;
    let row: any;
    try {
      const db = await this.#db();
      // An asynchronous commit can report success up to three writer cycles before it is flushed. The sample time is
      // set back by that amount, so it never claims a commit that is not in the flushed WAL.
      row = (
        await db.query(
          `select clock_timestamp() - 3 * current_setting('wal_writer_delay')::interval as at, pg_current_wal_flush_lsn()::text as lsn,
            (select flush_lsn::text from pg_stat_replication where application_name = $1) as received,
            s.wal_status, pg_wal_lsn_diff(pg_current_wal_lsn(), s.restart_lsn)::bigint as retained
           from (select 1) x left join pg_replication_slots s on s.slot_name = $2`,
          [this.#appName, o.slot],
        )
      ).rows[0];
    } catch (e) {
      this.#sql = null;
      throw new JobError('pg_unreachable', `Lost the connection to the source: ${errorInfo(e).message}`, {
        cause: e,
      });
    }
    const at = new Date(row.at).toISOString();
    const lsn = parseLsn(row.lsn);
    if (!row.wal_status || row.wal_status === 'lost') await this.#replaceSlot(row.wal_status ?? null);
    this.#clock.add(at, lsn);
    if (row.received) this.#received = parseLsn(row.received);
    const now = performance.now();
    if (now - this.#rate.at > 10_000)
      this.#rate = { at: now, value: (this.#rate.bytes * 1000) / (now - this.#rate.at), bytes: 0 };
    await o.host.sample({
      status: pending > 4 ? 'stalled' : 'streaming',
      sourceLsn: row.lsn,
      receivedLsn: this.#received ? formatLsn(this.#received) : undefined,
      sampledAt: at,
      slotWalStatus: row.wal_status ?? 'missing',
      slotRetainedBytes: Number(row.retained ?? 0),
      pendingSegments: pending,
      bytesPerSecond: Math.round(this.#rate.value),
      error: null,
    });
    // An idle source writes no WAL, yet time passes: what is stored also covers this later moment. This includes
    // the common case of a source resting exactly on a segment boundary, where no partial segment exists.
    // biome-ignore lint/complexity/useMathMinMax: these are bigints
    const stored = this.#lastPartial.lsn > this.#durable ? this.#lastPartial.lsn : this.#durable;
    if (lsn <= stored && pending === 0) {
      this.#clock.recorded(lsn);
      await o.host.covered(row.lsn, at);
    }
  }

  /**
   * The slot vanished or was invalidated while the stream itself still runs. Received WAL is unaffected, but the
   * source no longer keeps what is not stored yet, so a new slot is created at once.
   */
  async #replaceSlot(status: string | null) {
    const { slot, host } = this.#o;
    host.event(
      'error',
      `Replication slot ${slot} ${status ? 'was invalidated' : 'was removed'} on the source; replacing it`,
    );
    const db = await this.#db();
    if (status) await db.query('select pg_drop_replication_slot($1)', [slot]);
    await db.query('select pg_create_physical_replication_slot($1, true)', [slot]);
  }

  async #partialFile() {
    const f = (await readdir(this.#o.dir))
      .filter((x) => x.endsWith('.partial'))
      .sort(byCodeUnit)
      .at(-1);
    return f ? { file: join(this.#o.dir, f), name: f.slice(0, 24) } : null;
  }
  async #maybePartial() {
    const o = this.#o;
    if (Date.now() - this.#lastPartial.at < o.partialIntervalMs) return;
    if (this.#received <= this.#lastPartial.lsn) return;
    // Completed segments go first; a partial is only meaningful directly after the last archived segment.
    if ((await readdir(o.dir)).some((f) => /^[0-9A-F]{24}$/.test(f))) return;
    const f = await this.#partialFile();
    if (!f) return;
    const pos = this.#received;
    const { timeline, segno } = parseSegmentName(f.name, o.segmentSize)!;
    const segStart = segmentStart(segno, o.segmentSize);
    if (pos <= segStart || pos > segStart + BigInt(o.segmentSize)) return;
    const buf = Buffer.alloc(o.segmentSize);
    const h = await open(f.file, 'r').catch((e) => {
      if (e.code === 'ENOENT') return null; // completed meanwhile
      throw e;
    });
    if (!h) return;
    try {
      const { bytesRead } = await h.read(buf, 0, o.segmentSize, 0);
      if (bytesRead < Number(pos - segStart)) return;
    } finally {
      await h.close();
    }
    if (!existsSync(f.file)) return; // completed meanwhile; the full segment follows
    buf.fill(0, Number(pos - segStart)); // keep only bytes PostgreSQL confirmed as flushed
    const sha = createHash('sha256').update(buf).digest('hex');
    const covers = this.#clock.at(pos);
    try {
      const copies = await this.#store('partial', f.name, sha, covers, () => Readable.from([buf]), pos);
      await o.host.record([
        {
          kind: 'partial',
          timeline,
          segno: String(segno),
          endLsn: formatLsn(pos),
          sha256: sha,
          coversUntil: covers,
          copies,
        },
      ]);
      this.#lastPartial = { at: Date.now(), lsn: pos };
    } catch (e: any) {
      if (e?.code === 'lease_lost') throw e;
      if (!o.signal.aborted)
        await o.host.sample({
          status: 'stalled',
          pendingSegments: 1,
          bytesPerSecond: 0,
          error: errorInfo(e).message,
        });
      this.#lastPartial.at = Date.now();
    }
  }
}
