import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Node } from '../helpers/process.ts';
import { SourcePg, until } from '../helpers/source.ts';
import { Stack, seed } from '../helpers/stack.ts';

describe('losing a worker in the middle of a backup', () => {
  let s: Stack;
  let src: SourcePg;
  let inst: string;
  let policy: string;
  let token: string;
  const workers = new Map<string, Node>();
  before(async () => {
    [s, src] = await Promise.all([Stack.create({ WALQUOR_ROLE: 'all' }), SourcePg.create(18)]);
    await seed(src);
    const pool = (await s.api('POST', '/pools', { name: 'remote' })).id;
    token = (await s.api('POST', `/pools/${pool}/enrollments`, { maxUses: 5 })).token;
    for (const n of ['w1', 'w2'])
      workers.set(
        n,
        await Node.start(s, 'worker', n, { WALQUOR_SERVER_URL: s.url, WALQUOR_WORKER_TOKEN: token }),
      );
    const a = await s.addStorage('a');
    inst = await s.addInstance('slow', src, { poolId: pool });
    policy = await s.addPolicy('Throttled', 'physical', [a], [inst], {
      maxRateMBps: 10,
      retries: { attempts: 3, delaySeconds: 5 },
    });
  });
  after(async () => {
    await Promise.allSettled([...workers.values()].map((n) => n.stop()));
    await s?.destroy();
    await src?.destroy();
  });
  const begin = async () => {
    const { jobId } = await s.api('POST', `/instances/${inst}/backups`, { policyId: policy });
    await until('copying', async () => (await s.api('GET', `/jobs/${jobId}`)).stage === 'copy', 20_000);
    return { jobId, worker: (await s.api('GET', `/jobs/${jobId}`)).worker as string };
  };
  it('finishes the job on the other worker and leaves no partial backup visible', async () => {
    const { jobId, worker } = await begin();
    await workers.get(worker)!.stop('SIGKILL');
    const j = await s.ok(jobId, 22_000);
    assert.equal(j.attempt, 2);
    assert.notEqual(j.worker, worker);
    const live = await s.api('GET', `/backups?instance=${inst}&status=available`);
    assert.equal(live.length, 1);
    assert.equal((await s.api('GET', `/backups?instance=${inst}&status=failed`)).length, 1);
    assert.ok((await s.restore(inst, { target: { kind: 'sandbox' } })).report.ok);
  });
  it('hands a job over at once on graceful shutdown, without using up an attempt', async () => {
    const { jobId, worker } = await begin();
    if (
      workers.size === 2 &&
      [...workers.values()].filter((w) => w.child.exitCode === null && !w.child.signalCode).length < 2
    )
      for (const n of ['w1', 'w2'])
        if (n !== worker)
          workers.set(
            n,
            await Node.start(s, 'worker', `${n}b`, {
              WALQUOR_SERVER_URL: s.url,
              WALQUOR_WORKER_TOKEN: token,
            }),
          );
    const t0 = Date.now();
    await workers.get(worker)!.stop('SIGTERM');
    await until('requeued', async () => (await s.api('GET', `/jobs/${jobId}`)).worker !== worker, 6000);
    assert.ok(Date.now() - t0 < 7000, 'no waiting for the lease to expire');
    assert.equal((await s.ok(jobId, 25_000)).attempt, 1);
  });
});
