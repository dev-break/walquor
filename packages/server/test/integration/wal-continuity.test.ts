import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type SourcePg, until } from '../helpers/source.ts';
import { count, now, type Physical, physicalStack } from '../helpers/stack.ts';

const fill = (src: SourcePg, rows = 60_000) =>
  src.sql(
    `insert into visits(note) select repeat(md5(i::text), 8) from generate_series(1, ${rows}) i`,
    [],
    'clinic',
  );

describe('WAL continuity', () => {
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

  it('resumes after the source restarts', async () => {
    await p.src.stop();
    await p.src.start();
    await fill(p.src, 1000);
    const t = await now(p.src);
    await p.s.covered(p.inst, t);
    await proves(t, await count(p.src));
  });
  it('follows a promotion to a new timeline and recovers across it', async () => {
    await fill(p.src, 1000);
    const before = await now(p.src);
    const rowsBefore = await count(p.src);
    await p.s.covered(p.inst, before);
    // Restart as a standby and promote: the same thing a failover does to the WAL stream.
    await p.src.stop();
    await writeFile(join(p.src.dir, 'data/standby.signal'), '');
    await p.src.start();
    await p.src.sql('select pg_promote()');
    await until('primary', async () => !(await p.src.sql('select pg_is_in_recovery() as r'))[0].r);
    await fill(p.src, 1000);
    const after = await now(p.src);
    await p.s.covered(p.inst, after);
    const tl = await p.s.api('GET', `/instances/${p.inst}/timeline`);
    assert.ok(
      tl.timelines.some((x: any) => x.timeline === 2),
      JSON.stringify(tl.timelines),
    );
    assert.equal(tl.gaps.length, 0);
    await proves(before, rowsBefore);
    const r = await proves(after, await count(p.src));
    assert.ok(r.report.recoveredTo.timeline >= 2);
  });
});
