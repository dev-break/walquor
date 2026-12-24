import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { until } from '../helpers/source.ts';
import { now, type Physical, physicalStack } from '../helpers/stack.ts';

describe('changes while WAL is streaming', () => {
  let p: Physical;
  before(async () => {
    p = await physicalStack();
    await p.s.backup(p.inst, p.policy);
  });
  after(() => p?.close());
  const epoch = async () => (await p.s.db('select epoch from wal_streams'))[0].epoch as number;
  const write = async (n: number) => {
    await p.src.sql(
      `insert into visits(note) select repeat(md5(i::text), 8) from generate_series(1, ${n}) i`,
      [],
      'clinic',
    );
    await p.src.sql('select pg_switch_wal()');
    const t = await now(p.src);
    await p.s.covered(p.inst, t);
    return t;
  };

  it('uses a new key and a new list of storages without a gap', async () => {
    const { s, inst, policy, b } = p;
    const before = await epoch();
    const [old] = await s.db('select recipient from encryption_keys');
    assert.equal((await s.raw('POST', `/api/v1/orgs/${s.org}/keys/rotate`, {})).status, 200);
    await until('restart with the new key', async () => (await epoch()) > before);
    await s.streaming(inst);
    const spec = (await s.api('GET', '/policies'))[0].spec;
    const mid = await epoch();
    await s.api('PUT', `/policies/${policy}`, {
      name: 'Physical',
      mode: 'physical',
      spec,
      destinations: [{ storageId: b }],
      assignments: [{ instanceId: inst }],
    });
    await until('restart with the new storage list', async () => (await epoch()) > mid);
    await s.streaming(inst);
    const from = (await s.db('select coalesce(max(id), 0)::int as id from wal_objects'))[0].id;
    const t = await write(5000);
    const fresh = await s.db(
      'select c.storage_id, c.object_key from wal_objects w join wal_copies c on c.wal_id = w.id where w.id > $1',
      [from],
    );
    assert.ok(fresh.length > 0);
    assert.ok(
      fresh.every((f) => f.storage_id === b),
      'nothing is written to the removed storage',
    );
    // The old key alone must not open WAL written after the rotation.
    const { SecretBox } = await import('../../src/crypto/secrets.ts');
    const [k] = await s.db('select org_id, identity_enc from encryption_keys where recipient = $1', [
      old.recipient,
    ]);
    const identity = new SecretBox(s.masterKey).open(k.identity_enc, `encryption-key:${k.org_id}`);
    const { writeFile } = await import('node:fs/promises');
    const file = join(s.dir, 'old.key');
    await writeFile(file, `${identity}\n`);
    assert.throws(
      () =>
        execFileSync('age', ['-d', '-i', file, join(s.dir, 'backups/b', fresh[0]!.object_key)], {
          stdio: 'pipe',
        }),
      /no identity matched/,
    );
    assert.equal((await s.api('GET', `/instances/${inst}/timeline`)).gaps.length, 0);
    assert.ok(
      (await s.restore(inst, { recovery: { type: 'time', value: t }, target: { kind: 'sandbox' } })).report
        .ok,
      'recovery across the rotation',
    );
  });
  it('stops and raises an alert when different WAL arrives for the same position', async () => {
    const { s, inst } = p;
    await write(100);
    await s.api('POST', `/instances/${inst}/pause`, { paused: true });
    await until(
      'released',
      async () => !(await s.db('select lease_expires_at from wal_streams'))[0].lease_expires_at,
    );
    // As if another primary had archived something else in this place.
    const [last] = await s.db(
      "update wal_objects set sha256 = repeat('0', 64) where id = (select id from wal_objects where kind = 'segment' order by segno desc limit 1) returning id, segno",
    );
    await s.db('update wal_streams set resume_lsn = resume_lsn - 16777216');
    await s.api('POST', `/instances/${inst}/pause`, { paused: false });
    await until(
      'alert',
      async () =>
        (await s.db("select 1 from alerts where type = 'wal_conflict' and status = 'open'")).length === 1,
      15_000,
    );
    assert.equal(
      (await s.db('select sha256 from wal_objects where id = $1', [last.id]))[0].sha256,
      '0'.repeat(64),
      'the archive was not overwritten',
    );
  });
});
