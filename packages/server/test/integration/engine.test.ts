import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { generateKeyPair, withIdentityFile } from '../../src/crypto/age.ts';
import { takeBaseBackup } from '../../src/engine/basebackup.ts';
import {
  emptyTimings,
  materializePhysical,
  type PhysicalStep,
  type RestoreContext,
  recoverPhysical,
} from '../../src/engine/restore.ts';
import type { RecoveryTarget } from '../../src/engine/sandbox.ts';
import type { WalPlanItem } from '../../src/engine/walfeed.ts';
import { WalReceiver, type WalRecord, type WalSample } from '../../src/engine/walreceiver.ts';
import { formatLsn, parseLsn, segmentName, segmentStart } from '../../src/lib/lsn.ts';
import { configureEgress } from '../../src/lib/net.ts';
import { sleep } from '../../src/lib/util.ts';
import { FilesystemStore } from '../../src/storage/fs.ts';
import { SourcePg, until } from '../helpers/source.ts';

configureEgress(['127.0.0.0/8'], []);
const majors = (process.env.PG_MAJORS ?? '18').split(',').map(Number);

for (const major of majors)
  describe(`engine on PostgreSQL ${major}`, () => {
    let src: SourcePg;
    let root: string;
    let store: FilesystemStore;
    let keys: { identity: string; recipient: string };
    const ctrl = new AbortController();
    const wal: WalRecord[] = [];
    let last: WalSample | undefined;
    let running: Promise<void>;
    const steps: PhysicalStep[] = [];
    const seg = 16 * 1024 * 1024;

    before(async () => {
      root = await mkdtemp('/tmp/eng-');
      await mkdir(join(root, 'store'));
      store = new FilesystemStore(join(root, 'store'), [root]);
      keys = await generateKeyPair();
      src = await SourcePg.create(major);
      await src.sql(
        'create table t(id serial primary key, v text, at timestamptz default clock_timestamp())',
      );
      await src.sql('insert into t(v) select repeat(md5(i::text), 10) from generate_series(1, 50000) i');
      running = new WalReceiver({
        instanceId: '11111111-1111-4111-8111-111111111111',
        target: src.target,
        major,
        dir: join(root, 'spool'),
        slot: 'walquor_test',
        mayCreateSlot: true,
        systemIdentifier: null,
        segmentSize: seg,
        resume: null,
        stores: [{ id: 's', store }],
        recipients: [keys.recipient],
        compressionLevel: 3,
        partialIntervalMs: 500,
        maxPending: 32,
        signal: ctrl.signal,
        host: {
          async record(rs) {
            for (const r of rs) {
              const i = wal.findIndex(
                (w) => w.kind === r.kind && w.timeline === r.timeline && w.segno === r.segno,
              );
              if (i >= 0) wal[i] = { ...r, copies: r.copies.length ? r.copies : wal[i]!.copies };
              else wal.push(r);
            }
            const s = wal
              .filter((w) => w.kind === 'segment')
              .map((w) => BigInt(w.segno))
              .sort((a, b) => (a < b ? -1 : 1))
              .at(-1);
            return { slotLsn: s === undefined ? null : formatLsn(segmentStart(s + 1n)) };
          },
          async covered(lsn, at) {
            const l = wal
              .filter((w) => w.kind !== 'history')
              .sort((a, b) => (parseLsn(a.endLsn!) < parseLsn(b.endLsn!) ? -1 : 1))
              .at(-1);
            if (l && parseLsn(l.endLsn!) >= parseLsn(lsn)) l.coversUntil = at;
          },
          async sample(s) {
            last = s;
          },
          async gap() {
            assert.fail('unexpected gap');
          },
          event() {},
        },
      }).run();
      await until('streaming', () => last?.status === 'streaming' && Boolean(last.receivedLsn));
    });
    after(async () => {
      ctrl.abort('shutdown');
      await running.catch(() => {});
      await src?.destroy();
      await rm(root, { recursive: true, force: true });
    });

    const backup = async (id: string, parent?: Buffer) => {
      const work = await mkdtemp(join(root, 'w-'));
      const r = await takeBaseBackup({
        target: src.target,
        major,
        workDir: work,
        store,
        keyPrefix: `b/${id}/`,
        recipients: [keys.recipient],
        parentManifest: parent,
        expectedBytes: 1e8,
        compression: { level: 3, threads: 0 },
        checkpoint: 'fast',
        label: id,
        signal: new AbortController().signal,
        onProgress() {},
        onMessage() {},
      });
      steps.push({
        backupId: id,
        sourceBytes: 1e8,
        base: { ...r.base, key: `b/${id}/base.tar.zst.age` },
        manifest: { ...r.manifest, key: `b/${id}/backup_manifest.zst.age` },
        storages: ['s'],
      });
      return r;
    };
    const covered = async (iso: string) =>
      until(`WAL to cover ${iso}`, () => wal.some((w) => w.coversUntil && w.coversUntil >= iso));
    const restore = async (chain: PhysicalStep[], target: RecoveryTarget, useWal = true) => {
      const work = await mkdtemp(join(root, 'r-'));
      return withIdentityFile(work, [keys.identity], async (identityFile) => {
        const ctx: RestoreContext = {
          major,
          workDir: work,
          stores: new Map([['s', store]]),
          identityFile,
          signal: new AbortController().signal,
          stage() {},
          progress() {},
          log() {},
          onCorrupt: (c) => assert.fail(c.message),
        };
        const t = emptyTimings();
        const { dataDir } = await materializePhysical(ctx, chain, t);
        const plan: WalPlanItem[] = wal
          .filter((w) => w.kind !== 'history')
          .sort((a, b) =>
            BigInt(a.segno) < BigInt(b.segno)
              ? -1
              : BigInt(a.segno) > BigInt(b.segno)
                ? 1
                : a.kind === 'segment'
                  ? -1
                  : 1,
          )
          .filter((w, i, all) => i === 0 || all[i - 1]!.segno !== w.segno)
          .map((w) => ({
            name: segmentName(w.timeline, BigInt(w.segno)),
            sha256: w.sha256,
            sources: w.copies.map((c) => ({ storageId: c.storageId, key: c.key })),
          }));
        const { sandbox, recoveredTo } = await recoverPhysical(
          ctx,
          dataDir,
          {
            superuser: 'postgres',
            target,
            wal: useWal ? plan : null,
            timeline: null,
            targetCovered: true,
            disposable: true,
            timeoutMs: 60_000,
          },
          t,
        );
        try {
          const rows = await sandbox.query(
            'postgres',
            'select count(*)::int as n, count(*) filter (where v = $1)::int as good, count(*) filter (where v = $2)::int as late from t',
            ['control', 'late'],
          );
          return { ...rows[0], recoveredTo, t };
        } finally {
          await sandbox.stop();
        }
      });
    };

    let beforeDelete = '';
    let quiet = '';
    it('takes a full backup that restores on its own', async () => {
      await backup('full');
      const r = await restore([steps[0]!], { type: 'immediate' }, false);
      assert.equal(r.n, 50000);
    });
    it('recovers to a moment between two transactions', async () => {
      await src.sql("insert into t(v) select 'control' from generate_series(1, 7)");
      await sleep(50);
      beforeDelete = (await src.sql('select clock_timestamp() as t'))[0].t.toISOString();
      await sleep(50);
      await src.sql('delete from t where id <= 40000');
      await src.sql("insert into t(v) values ('late')");
      await sleep(50);
      quiet = (await src.sql('select clock_timestamp() as t'))[0].t.toISOString();
      await covered(quiet);
      const r = await restore([steps[0]!], { type: 'time', value: beforeDelete });
      assert.deepEqual([r.n, r.good, r.late], [50007, 7, 0]);
    });
    it('recovers to a quiet moment after the last commit', async () => {
      const r = await restore([steps[0]!], { type: 'time', value: quiet });
      assert.deepEqual([r.n, r.good, r.late], [10008, 7, 1]);
    });
    it('advances the slot only behind archived segments', async () => {
      await src.sql('insert into t(v) select repeat(md5(i::text), 10) from generate_series(1, 100000) i');
      const end = (await src.sql('select pg_current_wal_flush_lsn()::text as l'))[0].l;
      await until('segments', () => wal.filter((w) => w.kind === 'segment').length >= 2);
      await until('slot advance', async () => {
        const slot = (
          await src.sql(
            "select restart_lsn::text as l from pg_replication_slots where slot_name='walquor_test'",
          )
        )[0].l;
        const durable = segmentStart(BigInt(wal.filter((w) => w.kind === 'segment').at(-1)!.segno) + 1n);
        assert.ok(parseLsn(slot) <= durable, 'slot must not pass the archive');
        return parseLsn(slot) === durable && parseLsn(end) - durable < BigInt(seg);
      });
    });
    it('restores an incremental chain with WAL on top', { skip: major < 17 }, async () => {
      const read = async (i: number) => {
        const { readStream } = await import('../../src/engine/pipeline.ts');
        const chunks: Buffer[] = [];
        await withIdentityFile(root, [keys.identity], (identityFile) =>
          readStream({ store, key: steps[i]!.manifest.key, identityFile, decompress: true }, async (s) => {
            for await (const c of s) chunks.push(c as Buffer);
          }),
        );
        return Buffer.concat(chunks);
      };
      await src.sql("update t set v = 'changed' where id between 45000 and 45100");
      const i1 = await backup('incr1', await read(0));
      await src.sql("insert into t(v) values ('late')");
      const i2 = await backup('incr2', await read(1));
      assert.ok(i2.base.plainBytes * 2 < i1.base.plainBytes, 'one changed row must not copy the table again');
      await src.sql("insert into t(v) values ('late')");
      const now = (await src.sql('select clock_timestamp() as t'))[0].t.toISOString();
      await covered(now);
      const expected = (await src.sql('select count(*)::int as n from t'))[0].n;
      const r = await restore(steps, { type: 'latest' });
      assert.deepEqual([r.n, r.late], [expected, 3]);
    });
  });
