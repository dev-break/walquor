import assert from 'node:assert/strict';
import { readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { sleep } from '../../src/lib/util.ts';
import { until } from '../helpers/source.ts';
import { count, now, type Physical, physicalStack } from '../helpers/stack.ts';

const rowsCheck = (value: number) => [
  { name: 'rows', database: 'clinic', sql: 'select count(*) from visits', expect: { op: 'eq', value } },
];

describe('a recovery never claims more than it delivers', () => {
  let p: Physical;
  before(async () => {
    p = await physicalStack();
    await p.s.backup(p.inst, p.policy);
  });
  after(() => p?.close());
  const write = async () => {
    await p.src.sql(
      'insert into visits(note) select repeat(md5(i::text), 8) from generate_series(1, 60000) i',
      [],
      'clinic',
    );
    await p.src.sql('select pg_switch_wal()');
    const t = await now(p.src);
    await p.s.covered(p.inst, t);
    return t;
  };

  // As text, "10" comes before "9". A plan in that order would lose WAL, and the recovery would still look successful.
  it('recovers across the segment numbers 9 and 10', { timeout: 40_000 }, async () => {
    const { s, src, inst } = p;
    const segment = async () =>
      Number.parseInt(
        (await src.sql('select pg_walfile_name(pg_current_wal_insert_lsn()) as f'))[0].f.slice(8),
        16,
      );
    assert.ok((await segment()) < 9);
    const next = async () => {
      await src.sql("insert into visits(note) values ('one per segment')", [], 'clinic');
      await src.sql('select pg_switch_wal()');
    };
    while ((await segment()) < 11) await next();
    const [rows, t] = [await count(src), await now(src)];
    // The end of a complete segment has to cover the moment. A plan that ends with the unfinished one is never cut.
    await sleep(3500);
    await next();
    await until(
      'a complete segment that covers the moment',
      async () =>
        (await s.db("select 1 from wal_objects where kind = 'segment' and covers_until >= $1", [t])).length >
        0,
      15_000,
    );
    const r = await s.restore(inst, {
      recovery: { type: 'time', value: t },
      target: { kind: 'sandbox' },
      checks: rowsCheck(rows),
    });
    assert.ok(r.report.ok, JSON.stringify(r.report.checks));
    assert.ok(r.report.timings.walSegments >= 8, JSON.stringify(r.report.timings));
  });
  it('continues at the branch when the server is replaced by an earlier state of itself', {
    timeout: 55_000,
  }, async () => {
    const { s, src, inst } = p;
    const early = await now(src);
    const rowsEarly = await count(src);
    await s.covered(inst, early);
    await sleep(100);
    await write(); // these segments belong to the history that is about to be abandoned
    const r = await s.restore(inst, {
      recovery: { type: 'time', value: early },
      target: { kind: 'directory', name: 'earlier' },
    });
    await src.stop();
    await rename(join(src.dir, 'data'), join(src.dir, 'old'));
    await rename(r.report.directory.path, join(src.dir, 'data'));
    await src.start();
    assert.equal(await count(src), rowsEarly);
    await src.sql("insert into visits(note) values ('new history')", [], 'clinic');
    const t = await now(src);
    await until(
      'coverage on the new timeline',
      async () => {
        const tl = await s.api('GET', `/instances/${inst}/timeline`);
        return tl.windows.some((w: any) => w.timeline >= 2 && w.from <= t && w.to >= t);
      },
      25_000,
    );
    const back = await s.restore(inst, {
      recovery: { type: 'time', value: t },
      target: { kind: 'sandbox' },
      checks: rowsCheck(rowsEarly + 1),
    });
    assert.ok(back.report.ok, JSON.stringify(back.report.checks));
  });
  it('fails instead of stopping early when WAL has disappeared from every storage', {
    timeout: 55_000,
  }, async () => {
    const { s, inst } = p;
    await write();
    const t = await write();
    await s.ok((await s.api('POST', `/storages/${p.a}/check`, {})).jobId);
    await until(
      'copies',
      async () =>
        (
          await s.db(
            "select count(*)::int as n from wal_objects w where kind = 'segment' and (select count(*) from wal_copies c where c.wal_id = w.id) < 2",
          )
        )[0].n === 0,
      15_000,
    );
    const segments = (
      await s.db(
        "select c.object_key from wal_objects w join wal_copies c on c.wal_id = w.id where w.kind = 'segment' and w.timeline = (select max(timeline) from wal_objects) order by w.segno desc",
      )
    )
      .map((x) => x.object_key)
      .filter((k, i, all) => all.indexOf(k) === i);
    const victim = segments[1]!;
    for (const st of ['a', 'b']) await rm(join(s.dir, 'backups', st, victim));
    const { jobId } = await s.api('POST', `/instances/${inst}/restores`, {
      recovery: { type: 'time', value: t },
      target: { kind: 'sandbox' },
    });
    // Bring the retry forward instead of waiting for it.
    await until('first attempt to fail', async () => {
      const x = await s.db('select status, attempt, result from jobs where id = $1', [jobId]);
      assert.notEqual(x[0].status, 'succeeded', JSON.stringify(x[0].result));
      return x[0].status === 'failed' || (x[0].status === 'queued' && x[0].attempt > 0);
    });
    await s.db("update jobs set run_at = now() where id = $1 and status = 'queued'", [jobId]);
    const j = await s.job(jobId);
    assert.equal(j.status, 'failed');
    assert.equal(j.error_code, 'time_not_covered');
    // The next request already knows the hole.
    await until(
      'hole is known',
      async () =>
        s
          .api('POST', `/instances/${inst}/restores`, {
            recovery: { type: 'time', value: t },
            target: { kind: 'sandbox' },
          })
          .then(
            () => false,
            (e) => e.code === 'time_not_covered',
          ),
      15_000,
    );
  });
  it('replaces a slot that vanished under a running stream', async () => {
    const { s, src } = p;
    await src.sql(
      "select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name like 'walquor%'",
    );
    await until(
      'new slot',
      async () =>
        (await src.sql("select 1 from pg_replication_slots where slot_name like 'walquor%'")).length === 1,
      15_000,
    );
    assert.ok((await readdir(join(s.dir, 'backups/a'))).length > 0);
  });
});
