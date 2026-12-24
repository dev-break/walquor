import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sleep } from '../../src/lib/util.ts';
import { Node } from '../helpers/process.ts';
import { SourcePg, until } from '../helpers/source.ts';
import { count, now, Stack, seed } from '../helpers/stack.ts';

/**
 * The source stays idle after the takeover. Later writes would hide a wrong position, because they lead to a
 * new and correct snapshot of the unfinished segment.
 */
describe('takeover of an idle WAL stream', () => {
  let s: Stack;
  let src: SourcePg;
  let inst: string;
  let rows = 0;
  let written = '';
  const workers = new Map<string, Node>();
  const owner = async () =>
    (await s.api('GET', `/instances/${inst}`)).protection.wal?.worker as string | null;
  before(async () => {
    [s, src] = await Promise.all([Stack.create(), SourcePg.create(18)]);
    await seed(src);
    const pool = (await s.api('POST', '/pools', { name: 'remote' })).id;
    const token = (await s.api('POST', `/pools/${pool}/enrollments`, { maxUses: 2 })).token;
    for (const n of ['w1', 'w2'])
      workers.set(
        n,
        await Node.start(s, 'worker', n, { WALQUOR_SERVER_URL: s.url, WALQUOR_WORKER_TOKEN: token }),
      );
    const a = await s.addStorage('a');
    inst = await s.addInstance('idle', src, { poolId: pool });
    const policy = await s.addPolicy('P', 'physical', [a], [inst], {
      wal: { enabled: true, partialSeconds: 5 },
    });
    await s.streaming(inst);
    await s.backup(inst, policy);
    await src.sql(
      'insert into visits(note) select repeat(md5(i::text), 6) from generate_series(1, 20000) i',
      [],
      'clinic',
    );
    written = await now(src);
    rows = await count(src);
    await s.covered(inst, written);
  });
  after(async () => {
    await Promise.allSettled([...workers.values()].map((n) => n.stop()));
    await s?.destroy();
    await src?.destroy();
  });
  it('keeps every row although the frozen owner still holds its connection', {
    timeout: 50_000,
  }, async () => {
    const first = (await owner())!;
    const before = (await s.db('select max(end_lsn)::text as l from wal_objects'))[0].l;
    // Only the Node process stops; its pg_receivewal stays connected and keeps reporting a position.
    process.kill(workers.get(first)!.child.pid!, 'SIGSTOP');
    await until('takeover', async () => ![null, first].includes(await owner()), 25_000);
    await sleep(6000);
    const after = await s.db('select max(end_lsn) >= $1::pg_lsn as ok from wal_objects', [before]);
    assert.ok(after[0].ok, 'the archive never becomes shorter');
    const r = await s.restore(inst, {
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
    assert.ok(r.report.checks.some((c: any) => c.name === 'WAL replayed to the end' && c.passed));
  });
});
