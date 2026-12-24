import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { open, readFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { now, type Physical, physicalStack } from '../helpers/stack.ts';

describe('damaged and unavailable storage', () => {
  let p: Physical;
  before(async () => {
    p = await physicalStack();
  });
  after(() => p?.close());

  const base = async (id: string) =>
    (await p.s.api('GET', `/backups/${id}`)).manifest.artifacts.base as { key: string; sha256: string };

  it('finds a damaged copy, restores from the other storage and repairs the damage', async () => {
    const { s, inst, policy, a } = p;
    const r = await s.backup(inst, policy);
    await s.replicated(r.backupId);
    const art = await base(r.backupId);
    const path = join(s.dir, 'backups/a', art.key);
    const h = await open(path, 'r+');
    await h.write(Buffer.from('damaged!'), 0, 8, Math.floor((await stat(path)).size / 2));
    await h.close();
    const v = await s.job((await s.api('POST', `/backups/${r.backupId}/verify`, { storageId: a })).jobId);
    assert.deepEqual([v.status, v.error_code], ['failed', 'integrity_error']);
    assert.ok((await s.restore(inst, { backupId: r.backupId, target: { kind: 'sandbox' } })).report.ok);
    await s.replicated(r.backupId);
    assert.equal(
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
      art.sha256,
    );
  });
  it('falls back while a restore is already running', async () => {
    const { s, inst, policy, b } = p;
    const r = await s.backup(inst, policy);
    await s.replicated(r.backupId);
    const path = join(s.dir, 'backups/a', (await base(r.backupId)).key);
    await rename(path, `${path}.gone`);
    const res = await s.restore(inst, { backupId: r.backupId, target: { kind: 'sandbox' } });
    assert.ok(res.report.ok);
    assert.deepEqual(res.report.storages, [b]);
  });
  it('keeps backing up to the second storage while the first is unavailable', async () => {
    const { s, src, inst, policy, a, b } = p;
    await rename(join(s.dir, 'backups/a'), join(s.dir, 'backups/a-offline'));
    const r = await s.backup(inst, policy);
    assert.equal(r.storageId, b);
    const t = await now(src);
    await s.covered(inst, t); // WAL also continues with one destination
    await rename(join(s.dir, 'backups/a-offline'), join(s.dir, 'backups/a'));
    await s.ok((await s.api('POST', `/storages/${a}/check`, {})).jobId);
    await s.replicated(r.backupId);
  });
});
