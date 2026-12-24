import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { sleep } from '../../src/lib/util.ts';
import { SourcePg } from '../helpers/source.ts';
import { count, now, Stack, seed } from '../helpers/stack.ts';

describe('point-in-time recovery through the API', () => {
  let s: Stack;
  let src: SourcePg;
  let inst: string;
  let policy: string;
  let a: string;
  let b: string;
  let good = '';
  before(async () => {
    [s, src] = await Promise.all([Stack.create(), SourcePg.create(18)]);
    await seed(src);
    [a, b] = [await s.addStorage('a'), await s.addStorage('b')];
    inst = await s.addInstance('branch-1', src);
    policy = await s.addPolicy('Physical', 'physical', [a, b], [inst], {
      wal: { enabled: true, partialSeconds: 5 },
    });
    await s.streaming(inst);
  });
  after(async () => {
    await s?.destroy();
    await src?.destroy();
  });

  it('backs up, copies to the second storage and does not call the result verified', async () => {
    const r = await s.backup(inst, policy);
    await s.replicated(r.backupId);
    assert.equal((await s.api('GET', `/backups/${r.backupId}`)).verification, 'unverified');
  });
  it('recovers to the moment before a mistake without touching the source', async () => {
    await src.sql("insert into visits(note) values ('control-1'), ('control-2')", [], 'clinic');
    await sleep(30);
    good = await now(src);
    await sleep(30);
    await src.sql('delete from visits where id <= 15000', [], 'clinic');
    await s.covered(inst, await now(src));
    const r = await s.restore(inst, {
      recovery: { type: 'time', value: good },
      target: { kind: 'sandbox' },
      checks: [
        {
          name: 'all visits',
          database: 'clinic',
          sql: 'select count(*) from visits',
          expect: { op: 'eq', value: 20002 },
        },
        {
          name: 'control rows',
          database: 'clinic',
          sql: "select count(*) from visits where note like 'control-%'",
          expect: { op: 'eq', value: 2 },
        },
      ],
    });
    assert.ok(r.report.ok, JSON.stringify(r.report.checks));
    assert.equal(await count(src), 5002);
  });
  it('refuses times outside the proven window', async () => {
    for (const value of ['2020-01-01T00:00:00Z', new Date(Date.now() + 3600_000).toISOString()])
      await assert.rejects(
        s.api('POST', `/instances/${inst}/restores`, {
          recovery: { type: 'time', value },
          target: { kind: 'sandbox' },
        }),
        (e: any) => e.code === 'time_not_covered',
      );
  });
  it('verifies an incremental chain and records it for the storage that was read', async () => {
    await src.sql("update visits set note = 'x' where id between 16000 and 16100", [], 'clinic');
    const r = await s.backup(inst, policy, 'incr');
    assert.equal(r.type, 'incr');
    const j = await s.ok((await s.api('POST', `/backups/${r.backupId}/verify`, { storageId: a })).jobId);
    assert.equal(j.result.report.chain.length, 2);
    const d = await s.api('GET', `/backups/${r.backupId}`);
    assert.equal(d.verification, 'verified');
    assert.notEqual(d.copies.find((c: any) => c.storageId === b)?.verification, 'verified');
    const i = await s.api('GET', `/instances/${inst}`);
    assert.equal(i.protection.state, 'protected', i.protection.reasons.join());
  });
  it('restores one database into a server and replaces an existing one only when confirmed', async () => {
    const other = await SourcePg.create(18);
    try {
      const dest = await s.addInstance('target', other);
      const t = (x: object) => ({
        recovery: { type: 'time', value: good },
        target: { kind: 'database', instanceId: dest, sourceDatabase: 'clinic', database: 'clinic', ...x },
      });
      await s.restore(inst, t({}));
      assert.equal(await count(other), 20002);
      await other.sql('truncate visits', [], 'clinic');
      assert.equal(
        (await s.job((await s.api('POST', `/instances/${inst}/restores`, t({}))).jobId)).error_code,
        'target_exists',
      );
      await assert.rejects(
        s.api('POST', `/instances/${inst}/restores`, t({ overwrite: true })),
        (e: any) => e.code === 'confirmation_required',
      );
      const r = await s.restore(inst, t({ overwrite: true, confirm: 'target/clinic' }));
      assert.equal(await count(other), 20002);
      assert.equal(
        await count(other, 'true', r.report.destination.previousDatabase),
        0,
        'the replaced database is kept',
      );
      await s.api('PUT', `/instances/${dest}`, {
        name: 'target',
        host: '127.0.0.1',
        port: other.port,
        username: 'postgres',
        protected: true,
      });
      await assert.rejects(
        s.api('POST', `/instances/${inst}/restores`, t({ database: 'fresh' })),
        (e: any) => e.code === 'target_protected',
      );
    } finally {
      await other.destroy();
    }
  });
});
