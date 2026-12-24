import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { restoreDump } from '../../src/engine/logical.ts';
import { SourcePg } from '../helpers/source.ts';
import { count, Stack, seed } from '../helpers/stack.ts';

const majors = (process.env.PG_MAJORS ?? '14,19').split(',').map(Number);
for (const major of majors)
  describe(`logical backups on PostgreSQL ${major}`, () => {
    let s: Stack;
    let src: SourcePg;
    let inst: string;
    let policy: string;
    let id: string;
    before(async () => {
      [s, src] = await Promise.all([Stack.create(), SourcePg.create(major)]);
      await seed(src, 5000);
      await src.sql(`create database "weird name; drop"`);
      await src.sql('create table visits(id int); insert into visits values (1)', [], 'weird name; drop');
      await src.sql('create role reporting login password $$x$$');
      const a = await s.addStorage('a');
      inst = await s.addInstance('small', src);
      policy = await s.addPolicy('Daily dump', 'logical', [a], [inst]);
    });
    after(async () => {
      await s?.destroy();
      await src?.destroy();
    });
    it('dumps all databases with globals and proves them by restoring', async () => {
      id = (await s.backup(inst, policy)).backupId;
      const j = await s.ok((await s.api('POST', `/backups/${id}/verify`, {})).jobId);
      assert.ok(j.result.report.ok, JSON.stringify(j.result.report.checks));
      assert.equal(j.result.report.databases.find((d: any) => d.name === 'clinic').tables, 1);
      assert.ok(j.result.report.databases.some((d: any) => d.name === 'weird name; drop'));
    });
    it('downloads a standard dump that stock pg_restore accepts', async () => {
      const r = await s.raw('GET', `/api/v1/orgs/${s.org}/backups/${id}/download?artifact=db:clinic`);
      const data = Buffer.from(await r.arrayBuffer());
      assert.equal(createHash('sha256').update(data).digest('hex'), r.headers.get('x-walquor-sha256'));
      const file = join(s.dir, 'clinic.dump');
      await writeFile(file, data);
      await src.sql('create database copy');
      await restoreDump({
        major,
        env: { PGHOST: src.dir, PGPORT: String(src.port), PGUSER: 'postgres' },
        database: 'copy',
        file,
        jobs: 2,
        signal: new AbortController().signal,
      });
      assert.equal(await count(src, 'true', 'copy'), 5000);
    });
    it('restores into the same server under another name', async () => {
      const r = await s.restore(inst, {
        recovery: { type: 'immediate' },
        target: { kind: 'database', instanceId: inst, sourceDatabase: 'clinic', database: 'clinic_restored' },
      });
      assert.equal(await count(src, 'true', 'clinic_restored'), 5000);
      assert.equal(r.report.destination.previousDatabase, null);
    });
    it('refuses PITR and explains why', async () => {
      await assert.rejects(
        s.api('POST', `/instances/${inst}/restores`, {
          backupId: id,
          recovery: { type: 'time', value: new Date().toISOString() },
          target: { kind: 'sandbox' },
        }),
        (e: any) => e.code === 'pitr_unsupported',
      );
    });
    it('cannot be opened without the right key', async () => {
      const [k] = await s.db('select id, identity_enc from encryption_keys');
      const { generateKeyPair } = await import('../../src/crypto/age.ts');
      const { SecretBox } = await import('../../src/crypto/secrets.ts');
      const org = (await s.db("select id from organizations where slug = 'test-org'"))[0].id;
      await s.db('update encryption_keys set identity_enc = $1', [
        new SecretBox(s.masterKey).seal((await generateKeyPair()).identity, `encryption-key:${org}`),
      ]);
      const j = await s.job((await s.api('POST', `/backups/${id}/verify`, {})).jobId);
      assert.deepEqual([j.status, j.error_code], ['failed', 'wrong_key']);
      await s.db('update encryption_keys set identity_enc = $2 where id = $1', [k.id, k.identity_enc]);
    });
  });
