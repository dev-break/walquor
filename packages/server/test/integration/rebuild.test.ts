import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { adminCommand } from '../../src/cli/admin.ts';
import { now, type Physical, physicalStack, Stack } from '../helpers/stack.ts';

describe('losing the whole Walquor server', () => {
  let p: Physical;
  before(async () => {
    p = await physicalStack();
  });
  after(() => p?.close());

  it('rebuilds everything from one storage and the recovery kit after losing the server', async () => {
    const { s, src, policy, inst } = p;
    await s.backup(inst, policy);
    await src.sql("update visits set note = 'z' where id < 50", [], 'clinic');
    const last = await s.backup(inst, policy, 'incr');
    await s.replicated(last.backupId);
    const t = await now(src);
    await s.covered(inst, t);
    // Quiet periods are proven only in the metadata database. Storage alone proves time up to the last change.
    await src.sql("insert into visits(note) values ('after t')", [], 'clinic');
    await s.covered(inst, await now(src));
    const kit = await s.raw('POST', `/api/v1/orgs/${s.org}/keys/recovery-kit`, {
      passphrase: 'a long test passphrase',
    });
    assert.equal(kit.status, 200);
    const file = join(s.dir, 'kit.age');
    await writeFile(file, Buffer.from(await kit.arrayBuffer()));
    await Promise.all(s.runtimes.splice(0).map((r) => r.stop()));
    const n = await Stack.create({}, s.dir); // new database, new master key, same storage volume
    try {
      Object.assign(process.env, n.env(), { WALQUOR_KIT_PASSPHRASE: 'a long test passphrase' });
      assert.equal(await adminCommand(['import-keys'], { file, org: n.org }), 0);
      const st = await n.addStorage('b');
      const imp = (await n.ok((await n.api('POST', `/storages/${st}/import`, {})).jobId)).result;
      assert.ok(imp.backups === 2 && imp.segments >= 1, JSON.stringify(imp));
      assert.ok((await n.api('GET', `/instances/${inst}/timeline`)).latestRecoverable >= t);
      const r = await n.restore(inst, {
        recovery: { type: 'time', value: t },
        target: { kind: 'sandbox' },
        checks: [
          {
            name: 'rows',
            database: 'clinic',
            sql: 'select count(*) from visits',
            expect: { op: 'eq', value: 20000 },
          },
        ],
      });
      assert.ok(r.report.ok, JSON.stringify(r.report.checks));
      const latest = await n.restore(inst, {
        target: { kind: 'sandbox' },
        checks: [
          {
            name: 'rows',
            database: 'clinic',
            sql: 'select count(*) from visits',
            expect: { op: 'eq', value: 20001 },
          },
        ],
      });
      assert.ok(latest.report.ok, JSON.stringify(latest.report.checks));
    } finally {
      await Promise.allSettled(n.runtimes.map((r) => r.stop()));
      await n.meta.destroy();
    }
  });
});
