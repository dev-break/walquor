import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sleep } from '../../src/lib/util.ts';
import { Node } from '../helpers/process.ts';
import { SourcePg, until } from '../helpers/source.ts';
import { count, now, Stack, seed } from '../helpers/stack.ts';

/** Two servers and two remote workers as separate processes, failing the way machines fail. */
describe('several servers and workers', () => {
  let s: Stack;
  let src: SourcePg;
  let inst: string;
  let policy: string;
  let pool: string;
  let enroll: string;
  const servers: Node[] = [];
  const workers = new Map<string, Node>();
  const startWorker = async (name: string) =>
    workers.set(
      name,
      await Node.start(s, 'worker', name, {
        WALQUOR_SERVER_URL: servers[0]!.url!,
        WALQUOR_WORKER_TOKEN: enroll,
      }),
    );
  const owner = async () =>
    (await s.api('GET', `/instances/${inst}`)).protection.wal?.worker as string | null;

  before(async () => {
    [s, src] = await Promise.all([Stack.create(), SourcePg.create(18)]);
    await seed(src);
    await s.runtimes.splice(0)[0]!.stop();
    servers.push(
      ...(await Promise.all([Node.start(s, 'server', 'server-1'), Node.start(s, 'server', 'server-2')])),
    );
    s.url = servers[0]!.url!;
    pool = (await s.api('POST', '/pools', { name: 'dc-1' })).id;
    enroll = (await s.api('POST', `/pools/${pool}/enrollments`, { maxUses: 5 })).token;
    await Promise.all([startWorker('w1'), startWorker('w2')]);
    const a = await s.addStorage('a'); // no server is registered yet, so the only worker is in the new pool
    inst = await s.addInstance('branch-1', src, { poolId: pool });
    policy = await s.addPolicy('Physical', 'physical', [a], [inst], {
      wal: { enabled: true, partialSeconds: 5 },
      retries: { attempts: 3, delaySeconds: 5 },
    });
    await s.streaming(inst);
    await s.backup(inst, policy);
  });
  after(async () => {
    await Promise.allSettled([...workers.values(), ...servers].map((n) => n.stop()));
    await s?.destroy();
    await src?.destroy();
  });

  it('does not let checks wait forever in a pool without workers', async () => {
    const [empty] = await s.db("select id from worker_pools where org_id is null and name = 'default'");
    const [org] = await s.db('select id from organizations');
    const [job] = await s.db(
      "insert into jobs(org_id, pool_id, type, run_at) values ($1, $2, 'probe-storage', now() - interval '3 minutes') returning id",
      [org.id, empty.id],
    );
    const status = async () => (await s.db('select status from jobs where id = $1', [job.id]))[0].status;
    await until('the stale check to end', async () => (await status()) !== 'queued', 10_000);
    assert.equal(await status(), 'cancelled');
  });
  it('serves the same session from every server', async () => {
    for (const n of servers)
      assert.equal((await fetch(`${n.url}/api/v1/me`, { headers: { cookie: s.cookie } })).status, 200);
  });
  it('continues WAL archiving without a gap after the owner is killed', async () => {
    const first = (await owner())!;
    await src.sql("insert into visits(note) select 'before' from generate_series(1, 500)", [], 'clinic');
    await workers.get(first)!.stop('SIGKILL');
    await src.sql(
      "insert into visits(note) select repeat('during', 50) from generate_series(1, 60000)",
      [],
      'clinic',
    ); // more than one segment
    await until('takeover', async () => ![null, first].includes(await owner()), 25_000);
    await src.sql("insert into visits(note) select 'after' from generate_series(1, 500)", [], 'clinic');
    const t = await now(src);
    const total = await count(src);
    await s.covered(inst, t);
    assert.equal((await s.api('GET', `/instances/${inst}/timeline`)).gaps.length, 0);
    const r = await s.restore(inst, {
      recovery: { type: 'time', value: t },
      target: { kind: 'sandbox' },
      checks: [
        {
          name: 'rows',
          database: 'clinic',
          sql: 'select count(*) from visits',
          expect: { op: 'eq', value: total },
        },
      ],
    });
    assert.ok(r.report.ok, JSON.stringify(r.report.checks));
    await startWorker(first);
  });
  it('fences a worker that was frozen past its lease', async () => {
    const frozen = (await owner())!;
    const epoch = (await s.db('select epoch from wal_streams'))[0].epoch;
    workers.get(frozen)!.signal('SIGSTOP');
    await until('takeover', async () => ![null, frozen].includes(await owner()), 25_000);
    workers.get(frozen)!.signal('SIGCONT');
    await sleep(4000); // the old owner now tries to continue
    assert.notEqual(await owner(), frozen);
    assert.ok((await s.db('select epoch from wal_streams'))[0].epoch > epoch);
    await src.sql("insert into visits(note) values ('fenced')", [], 'clinic');
    await s.covered(inst, await now(src));
    assert.equal((await s.db("select count(*)::int as n from alerts where type = 'wal_conflict'"))[0].n, 0);
    assert.equal((await s.api('GET', `/instances/${inst}/timeline`)).gaps.length, 0);
  });
  it('runs a due schedule once although two schedulers compete', async () => {
    const p = (await s.api('GET', '/policies'))[0];
    await s.api('PUT', `/policies/${policy}`, {
      ...p,
      destinations: p.destinations.map((d: any) => ({ storageId: d.storageId })),
      assignments: [{ instanceId: inst }],
      spec: { ...p.spec, schedule: { full: '0 3 * * *', verify: '0 5 * * 0' } },
    });
    await until('schedule', async () => (await s.api('GET', '/schedules')).length === 2);
    for (let i = 0; i < 5; i++) {
      await s.db("update schedules set next_run_at = now() - interval '1 second' * $1", [i + 1]);
      await until(
        'run',
        async () =>
          (await s.db('select count(*)::int as n from schedules where next_run_at < now()'))[0].n === 0,
      );
    }
    const jobs = await s.db(
      "select dedupe_key, count(*)::int as n from jobs where trigger = 'schedule' and type = 'backup' group by 1",
    );
    assert.equal(jobs.length, 5);
    assert.ok(jobs.every((j) => j.n === 1));
    await until(
      'all done',
      async () =>
        (
          await s.db(
            "select count(*)::int as n from jobs where type = 'backup' and status in ('queued','running')",
          )
        )[0].n === 0,
      25_000,
    );
    const checks = await s.db("select status from jobs where trigger = 'schedule' and type = 'verify'");
    assert.equal(checks.length, 5, 'scheduled verifications are created too');
    await until(
      'verifications',
      async () =>
        (
          await s.db(
            "select count(*)::int as n from jobs where type = 'verify' and trigger = 'schedule' and status <> 'succeeded'",
          )
        )[0].n === 0,
      25_000,
    );
    const overlap = await s.db(
      "select 1 from jobs x join jobs y on x.id < y.id and x.conflict_key = y.conflict_key and x.type = 'backup' and y.type = 'backup' and x.started_at < y.finished_at and y.started_at < x.finished_at",
    );
    assert.equal(overlap.length, 0, 'backups of one instance never overlap');
  });
});
