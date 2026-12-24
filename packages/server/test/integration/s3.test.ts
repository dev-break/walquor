import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import {
  CreateBucketCommand,
  ListMultipartUploadsCommand,
  PutBucketVersioningCommand,
  PutObjectLockConfigurationCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { S3Store } from '../../src/storage/s3.ts';
import { SourcePg } from '../helpers/source.ts';
import { now, Stack, seed } from '../helpers/stack.ts';

const cred = { accessKeyId: 'testaccess', secretAccessKey: 'testsecret123' };
const run = randomBytes(3).toString('hex');
const servers = { seaweed: 'http://seaweed:8333', versity: 'http://versity:7070' };
const admin = (endpoint: string) =>
  new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials: cred });
const bucket = async (endpoint: string, name: string, lock = false) => {
  await admin(endpoint).send(
    new CreateBucketCommand({ Bucket: name, ObjectLockEnabledForBucket: lock || undefined }),
  );
  return { endpoint, region: 'us-east-1', bucket: name, forcePathStyle: true };
};

for (const [name, endpoint] of Object.entries(servers))
  describe(`S3 driver on ${name}`, () => {
    it('streams large objects in parts with constant memory and verifies the size', async () => {
      const st = new S3Store(await bucket(endpoint, `drv-${run}`), cred);
      const block = randomBytes(1 << 20);
      const mb = 200;
      let i = 0;
      const base = process.memoryUsage().rss;
      let peak = base;
      const src = new Readable({
        read() {
          peak = Math.max(peak, process.memoryUsage().rss);
          this.push(i++ < mb ? block : null);
        },
      });
      const r = await st.put('big/object', src, { expectedBytes: mb << 20 });
      assert.equal(r.bytes, mb << 20);
      assert.ok(peak - base < 160 << 20, `memory grew by ${(peak - base) >> 20} MiB`);
      assert.equal((await st.head('big/object'))?.size, mb << 20);
      assert.equal((await st.delete('big/object')).outcome, 'deleted');
      assert.equal(await st.head('big/object'), null);
    });
    it('publishes nothing when the source fails half way', async () => {
      const cfg = { endpoint, region: 'us-east-1', bucket: `drv-${run}`, forcePathStyle: true };
      const st = new S3Store(cfg, cred);
      let i = 0;
      const src = new Readable({
        read() {
          if (i++ < 30) this.push(randomBytes(1 << 20));
          else this.destroy(new Error('source died'));
        },
      });
      await assert.rejects(st.put('broken', src));
      assert.equal(await st.head('broken'), null);
      const up = await admin(endpoint).send(new ListMultipartUploadsCommand({ Bucket: cfg.bucket }));
      assert.equal(up.Uploads?.length ?? 0, 0, 'no multipart upload is left behind');
    });
    it('reports wrong credentials clearly', async () => {
      const st = new S3Store(
        { endpoint, region: 'us-east-1', bucket: `drv-${run}`, forcePathStyle: true },
        { ...cred, secretAccessKey: 'wrong-secret' },
      );
      await assert.rejects(st.probe(), (e: any) => e.code === 'storage_denied');
    });
  });

describe('versioned and locked buckets', () => {
  it('says that older versions remain, and removes them only when asked', async () => {
    const cfg = await bucket(servers.seaweed, `ver-${run}`);
    await admin(servers.seaweed).send(
      new PutBucketVersioningCommand({ Bucket: cfg.bucket, VersioningConfiguration: { Status: 'Enabled' } }),
    );
    const st = new S3Store(cfg, cred);
    await st.put('x', Readable.from([Buffer.from('1')]));
    assert.equal((await st.delete('x')).outcome, 'marker');
    const purge = new S3Store({ ...cfg, purgeVersions: true }, cred);
    await purge.put('y', Readable.from([Buffer.from('1')]));
    assert.equal((await purge.delete('y')).outcome, 'deleted');
  });
  it('does not work around Object Lock', async () => {
    const cfg = await bucket(servers.seaweed, `lock-${run}`, true);
    await admin(servers.seaweed).send(
      new PutObjectLockConfigurationCommand({
        Bucket: cfg.bucket,
        ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' },
      }),
    );
    const st = new S3Store({ ...cfg, lockMode: 'COMPLIANCE', lockDays: 1, purgeVersions: true }, cred);
    await st.put('immutable', Readable.from([Buffer.from('keep')]));
    assert.equal((await st.capabilities()).objectLock, true);
    assert.equal((await st.delete('immutable')).outcome, 'locked');
    assert.ok(await st.head('immutable'));
  });
});

describe('recovery with two different S3 servers', () => {
  let s: Stack;
  let src: SourcePg;
  before(async () => {
    [s, src] = await Promise.all([Stack.create(), SourcePg.create(18)]);
    await seed(src);
  });
  after(async () => {
    await s?.destroy();
    await src?.destroy();
  });
  it('backs up to one, replicates to the other and restores from each', async () => {
    const ids: string[] = [];
    for (const [name, endpoint] of Object.entries(servers)) {
      const r = await s.api('POST', '/storages', {
        name,
        kind: 's3',
        config: { ...(await bucket(endpoint, `wq-${run}`)), prefix: 'backups' },
        secret: cred,
      });
      await s.ok(r.jobId);
      ids.push(r.id);
    }
    const inst = await s.addInstance('branch', src);
    const policy = await s.addPolicy('P', 'physical', ids, [inst], {
      wal: { enabled: true, partialSeconds: 5 },
    });
    await s.streaming(inst);
    const b = await s.backup(inst, policy);
    await s.replicated(b.backupId);
    await src.sql("insert into visits(note) values ('late')", [], 'clinic');
    const t = await now(src);
    await s.covered(inst, t);
    for (const storageId of ids) {
      const r = await s.restore(inst, {
        storageId,
        recovery: { type: 'time', value: t },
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
      assert.ok(r.report.ok, JSON.stringify(r.report.checks));
      assert.deepEqual(r.report.storages, [storageId]);
    }
  });
});
