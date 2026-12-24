import assert from 'node:assert/strict';
import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { now, type Physical, physicalStack } from '../helpers/stack.ts';

describe('retention', () => {
  let p: Physical;
  before(async () => {
    p = await physicalStack();
  });
  after(() => p?.close());

  it('previews and applies retention without breaking chains', async () => {
    const { s, src, inst, policy, a, b } = p;
    await src.sql("update visits set note = 'y' where id < 100", [], 'clinic');
    const old = await s.backup(inst, policy);
    await s.backup(inst, policy);
    await s.replicated(old.backupId);
    const incr = await s.backup(inst, policy, 'incr');
    await s.replicated(incr.backupId);
    await s.ok((await s.api('POST', `/backups/${incr.backupId}/verify`, { storageId: a })).jobId);
    const spec = (await s.api('GET', '/policies'))[0].spec;
    await s.api('PUT', `/policies/${policy}`, {
      name: 'Physical',
      mode: 'physical',
      spec,
      destinations: [{ storageId: a, retention: { keepLast: 1 } }, { storageId: b }],
      assignments: [{ instanceId: inst }],
    });
    const newest = await s.backup(inst, policy);
    await s.replicated(newest.backupId);
    const parent = (await s.api('GET', `/backups/${incr.backupId}`)).parent_id;
    const plan = (await s.api('GET', `/instances/${inst}/retention-preview`)).find(
      (x: any) => x.storageId === a,
    );
    const kept = plan.keep.map((k: any) => k.id);
    for (const id of [incr.backupId, parent, newest.backupId])
      assert.ok(kept.includes(id), 'newest backup and newest verified chain stay');
    assert.ok(plan.remove.length >= 1);
    const applied = await s.api('POST', `/instances/${inst}/retention`, {});
    await s.ok(applied.jobId);
    const onA = await readdir(join(s.dir, 'backups/a'), { recursive: true });
    for (const id of plan.remove) assert.ok(!onA.some((f) => f.includes(id)), `${id} is gone from a`);
    for (const id of [newest.backupId, incr.backupId])
      assert.ok(
        (
          await s.restore(inst, {
            backupId: id,
            storageId: a,
            recovery: { type: 'immediate' },
            target: { kind: 'sandbox' },
          })
        ).report.ok,
      );
    await assert.rejects(s.api('DELETE', `/backups/${parent}`), (e: any) => e.code === 'has_dependents');
  });
  it('keeps WAL that another policy on the same storage still needs', async () => {
    const { s, src, inst, a, b } = p;
    // The only full backup of the WAL policy is old; a second policy without WAL has a newer one.
    const oldest = (await s.api('GET', `/backups?instance=${inst}&status=available`))
      .filter((x: any) => x.copies.filter((c: any) => c.status === 'available').length === 2)
      .at(-1);
    const second = await s.addPolicy('Second', 'physical', [a], [inst], {}, { keepLast: 1 });
    await src.sql(
      'insert into visits(note) select repeat(md5(i::text), 8) from generate_series(1, 60000) i',
      [],
      'clinic',
    );
    const t = await now(src);
    await s.covered(inst, t);
    await s.backup(inst, second);
    const need = (
      await s.db(
        'select pg_walfile_name(min(start_lsn)) as f from backups where policy_id <> $1 and status = $2',
        [second, 'available'],
      )
    )[0].f;
    await s.api('POST', `/instances/${inst}/retention`, {});
    const left = await s.db(
      "select min(w.segno)::text as first, c.storage_id from wal_objects w join wal_copies c on c.wal_id = w.id where w.kind = 'segment' group by 2",
    );
    const first = Number.parseInt(need.slice(16), 16) + 256 * Number.parseInt(need.slice(8, 16), 16);
    for (const l of left)
      assert.ok(Number(l.first) <= first + 1, `WAL from ${need} must survive in ${l.storage_id}`);
    for (const storageId of [a, b])
      assert.ok(
        (
          await s.restore(inst, {
            backupId: oldest.id,
            storageId,
            recovery: { type: 'time', value: t },
            target: { kind: 'sandbox' },
          })
        ).report.ok,
      );
  });
  it('does not remove the only copy while another destination waits for it', async () => {
    const { s, inst, policy, a, b } = p;
    const spec = (await s.api('GET', '/policies')).find((x: any) => x.id === policy).spec;
    await rename(join(s.dir, 'backups/b'), join(s.dir, 'backups/b-offline'));
    await s.job((await s.api('POST', `/storages/${b}/check`, {})).jobId);
    const only = await s.backup(inst, policy);
    await s.api('PUT', `/policies/${policy}`, {
      name: 'Physical',
      mode: 'physical',
      spec,
      destinations: [{ storageId: a, retention: { keepLast: 1 } }, { storageId: b }],
      assignments: [{ instanceId: inst }],
    });
    await s.backup(inst, policy);
    const plan = (await s.api('GET', `/instances/${inst}/retention-preview`)).find(
      (x: any) => x.storageId === a && x.policyId === policy,
    );
    assert.ok(!plan.remove.includes(only.backupId));
    await rename(join(s.dir, 'backups/b-offline'), join(s.dir, 'backups/b'));
    await s.ok((await s.api('POST', `/storages/${b}/check`, {})).jobId);
    await s.replicated(only.backupId);
  });
  it('never cleans up what a waiting restore has reserved', async () => {
    const { s, inst, a } = p;
    const victim = (await s.api('GET', `/instances/${inst}/retention-preview`)).find(
      (x: any) => x.storageId === a && x.remove.length,
    )?.remove[0];
    assert.ok(victim, 'something is due for removal');
    const [r] = await Promise.all([
      s.api('POST', `/instances/${inst}/restores`, {
        backupId: victim,
        storageId: a,
        recovery: { type: 'immediate' },
        target: { kind: 'sandbox' },
      }),
      new Promise((x) => setTimeout(x, 5)).then(() => s.api('POST', `/instances/${inst}/retention`, {})),
      s.api('POST', `/instances/${inst}/retention`, {}),
    ]).catch((e) => [{ jobId: null, code: e.code }] as any);
    // Either the restore came first and works, or cleanup came first and the restore was refused. Nothing in between.
    if (r.jobId) assert.ok((await s.ok(r.jobId)).result.report.ok);
    else assert.ok(['backup_unavailable', 'no_copy'].includes(r.code), r.code);
  });
});
