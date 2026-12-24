import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { type SourcePg, until } from '../helpers/source.ts';
import { count, now, type Physical, physicalStack } from '../helpers/stack.ts';

const fill = (src: SourcePg, rows = 60_000) =>
  src.sql(
    `insert into visits(note) select repeat(md5(i::text), 8) from generate_series(1, ${rows}) i`,
    [],
    'clinic',
  );

describe('WAL gaps', () => {
  let p: Physical;
  before(async () => {
    p = await physicalStack();
    await p.s.backup(p.inst, p.policy);
  });
  after(() => p?.close());
  const proves = async (value: string, rows: number) => {
    const r = await p.s.restore(p.inst, {
      recovery: { type: 'time', value },
      target: { kind: 'sandbox' },
      checks: [
        {
          name: 'rows',
          database: 'clinic',
          sql: 'select count(*) from visits',
          expect: { op: 'eq', value: rows },
        },
      ],
    });
    assert.ok(r.report.ok, JSON.stringify(r.report.checks));
    return r;
  };

  it('shows a gap, refuses to recover across it and heals with a new full backup', {
    timeout: 50_000,
  }, async () => {
    const covered = await now(p.src);
    await p.s.covered(p.inst, covered);
    await p.s.api('POST', `/instances/${p.inst}/pause`, { paused: true });
    await until(
      'released',
      async () => !(await p.s.db('select lease_expires_at from wal_streams'))[0].lease_expires_at,
    );
    // While archiving is paused the slot is lost and the source recycles its WAL.
    await p.src.sql(
      "select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name like 'walquor%'",
    );
    await fill(p.src);
    const inGap = await now(p.src);
    await fill(p.src);
    const [{ need }] = await p.s.db('select pg_walfile_name(resume_lsn) as need from wal_streams');
    await until(
      'the source to discard WAL',
      async () => {
        await p.src.sql('select pg_switch_wal()');
        await p.src.sql('checkpoint');
        return !(await p.src.sql('select 1 from pg_ls_waldir() where name = $1', [need])).length;
      },
      10_000,
    );
    await p.s.api('POST', `/instances/${p.inst}/pause`, { paused: false });
    await until(
      'gap',
      async () => (await p.s.api('GET', `/instances/${p.inst}/timeline`)).gaps.length === 1,
      12_000,
    );
    assert.equal((await p.s.db("select count(*)::int as n from alerts where type = 'wal_gap'"))[0].n, 1);
    await until(
      'repair backup',
      async () => (await p.s.api('GET', `/instances/${p.inst}/timeline`)).windows.length >= 2,
      12_000,
    );
    await assert.rejects(
      p.s.api('POST', `/instances/${p.inst}/restores`, {
        recovery: { type: 'time', value: inGap },
        target: { kind: 'sandbox' },
      }),
      (e: any) => e.code === 'time_not_covered',
    );
    const t = await now(p.src);
    await p.s.covered(p.inst, t);
    await proves(t, await count(p.src));
    await until(
      'alert resolved',
      async () => (await p.s.db("select status from alerts where type = 'wal_gap'"))[0].status === 'resolved',
      10_000,
    );
  });
});
