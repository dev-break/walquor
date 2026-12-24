import { randomBytes } from 'node:crypto';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { JobError } from '../lib/errors.ts';
import { assertUrlAllowed, guardedLookup } from '../lib/net.ts';
import { trimSlashes } from '../lib/util.ts';
import { Meter } from './hash.ts';
import type {
  DeleteResult,
  ObjectInfo,
  ObjectStore,
  S3Config,
  S3Secret,
  StoreCapabilities,
} from './types.ts';

const MiB = 1024 * 1024;

/**
 * About 1,000 parts for ordinary objects: fewer requests, and some servers store the part list in small
 * metadata fields. Above 64 GB parts grow further, because S3 allows at most 10,000 of them.
 * Four parts are held in memory at a time.
 */
export const partSizeFor = (bytes: number) => {
  const mib = (n: number) => Math.ceil(n / MiB) * MiB;
  return Math.min(512 * MiB, Math.max(8 * MiB, Math.min(64 * MiB, mib(bytes / 1000)), mib(bytes / 9000)));
};

function explain(e: any, action: string): JobError {
  if (e instanceof JobError) return e;
  const status = e?.$metadata?.httpStatusCode;
  const name = e?.name ?? 'Error';
  if (name === 'NoSuchKey' || name === 'NotFound')
    return new JobError('object_missing', `S3 ${action}: object is missing`);
  if (name === 'NoSuchBucket')
    return new JobError('bucket_missing', `S3 ${action}: bucket does not exist`, { cause: e });
  if (status === 403 || status === 401)
    return new JobError(
      'storage_denied',
      `S3 ${action} was refused (${name}). Check the access key and bucket policy`,
      { cause: e },
    );
  const detail = e?.code && e.code !== name ? `${name}/${e.code}` : name;
  return new JobError(
    e?.name === 'AbortError' ? 'aborted' : 'storage_unavailable',
    `S3 ${action} failed: ${detail}${e?.message ? ` – ${e.message}` : ''}`,
    { cause: e },
  );
}

export class S3Store implements ObjectStore {
  readonly kind = 's3';
  readonly client: S3Client;
  readonly #cfg: S3Config;
  readonly #prefix: string;
  constructor(cfg: S3Config, secret: S3Secret) {
    if (cfg.endpoint) assertUrlAllowed(cfg.endpoint);
    this.#cfg = cfg;
    this.#prefix = cfg.prefix ? `${trimSlashes(cfg.prefix)}/` : '';
    const agent = { keepAlive: true, maxSockets: 32, lookup: guardedLookup };
    this.client = new S3Client({
      region: cfg.region || 'us-east-1',
      endpoint: cfg.endpoint,
      forcePathStyle: cfg.forcePathStyle ?? Boolean(cfg.endpoint),
      credentials: { accessKeyId: secret.accessKeyId, secretAccessKey: secret.secretAccessKey },
      maxAttempts: 4,
      // Self-hosted implementations differ in support for the newer trailing checksums. Integrity is
      // covered end to end by SHA-256 recorded in the backup manifest and by age authentication.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 10_000,
        socketTimeout: 120_000,
        httpAgent: new HttpAgent(agent),
        httpsAgent: new HttpsAgent({ ...agent, ca: cfg.caCert || undefined }),
      }),
    });
  }
  #lock() {
    if (!this.#cfg.lockMode || !this.#cfg.lockDays) return {};
    return {
      ObjectLockMode: this.#cfg.lockMode,
      ObjectLockRetainUntilDate: new Date(Date.now() + this.#cfg.lockDays * 86_400_000),
    };
  }
  async put(key: string, body: Readable, opts: { expectedBytes?: number; signal?: AbortSignal } = {}) {
    const meter = new Meter();
    const partSize = partSizeFor(opts.expectedBytes ?? 0);
    body.on('error', (e) => meter.destroy(e));
    body.on('close', () => {
      if (!(body as any).readableEnded && !meter.destroyed)
        meter.destroy(new Error('Source stream closed early'));
    });
    body.pipe(meter);
    const up = new Upload({
      client: this.client,
      queueSize: 4,
      partSize,
      leavePartsOnError: false,
      params: {
        Bucket: this.#cfg.bucket,
        Key: this.#prefix + key,
        Body: meter,
        ContentType: 'application/octet-stream',
        StorageClass: this.#cfg.storageClass as any,
        ...this.#lock(),
      },
    });
    const abort = () => void up.abort().catch(() => {});
    opts.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (opts.signal?.aborted) throw new JobError('aborted', 'Upload aborted');
      await up.done();
      const head = await this.head(key);
      if (head?.size !== meter.bytes)
        throw new JobError(
          'upload_incomplete',
          `Object ${key} has ${head?.size ?? 'no'} bytes in storage, expected ${meter.bytes}`,
        );
      return { bytes: meter.bytes, sha256: meter.sha256 };
    } catch (e) {
      body.destroy();
      throw explain(e, 'upload');
    } finally {
      opts.signal?.removeEventListener('abort', abort);
    }
  }
  async get(key: string, opts: { signal?: AbortSignal } = {}): Promise<Readable> {
    try {
      const r = await this.client.send(
        new GetObjectCommand({ Bucket: this.#cfg.bucket, Key: this.#prefix + key }),
        { abortSignal: opts.signal },
      );
      return r.Body as Readable;
    } catch (e) {
      throw explain(e, 'download');
    }
  }
  async head(key: string): Promise<ObjectInfo | null> {
    try {
      const r = await this.client.send(
        new HeadObjectCommand({ Bucket: this.#cfg.bucket, Key: this.#prefix + key }),
      );
      return { key, size: r.ContentLength ?? 0, modifiedAt: r.LastModified ?? new Date(0) };
    } catch (e: any) {
      if (e?.$metadata?.httpStatusCode === 404) return null;
      throw explain(e, 'head');
    }
  }
  async *list(prefix: string): AsyncGenerator<ObjectInfo> {
    let token: string | undefined;
    do {
      const r = await this.client
        .send(
          new ListObjectsV2Command({
            Bucket: this.#cfg.bucket,
            Prefix: this.#prefix + prefix,
            ContinuationToken: token,
          }),
        )
        .catch((e) => {
          throw explain(e, 'list');
        });
      for (const o of r.Contents ?? [])
        yield {
          key: o.Key!.slice(this.#prefix.length),
          size: o.Size ?? 0,
          modifiedAt: o.LastModified ?? new Date(0),
        };
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
  }
  async delete(key: string): Promise<DeleteResult> {
    const Bucket = this.#cfg.bucket;
    const Key = this.#prefix + key;
    try {
      const existed = await this.head(key);
      const versioned = (await this.#versioning()) !== 'off';
      if (!versioned) {
        await this.client.send(new DeleteObjectCommand({ Bucket, Key }));
        return { outcome: existed ? 'deleted' : 'missing' };
      }
      if (!this.#cfg.purgeVersions) {
        if (existed) await this.client.send(new DeleteObjectCommand({ Bucket, Key }));
        return { outcome: existed ? 'marker' : 'missing' };
      }
      const v = await this.client.send(new ListObjectVersionsCommand({ Bucket, Prefix: Key }));
      const all = [...(v.Versions ?? []), ...(v.DeleteMarkers ?? [])].filter((x) => x.Key === Key);
      for (const x of all)
        await this.client.send(new DeleteObjectCommand({ Bucket, Key, VersionId: x.VersionId }));
      return { outcome: all.length ? 'deleted' : 'missing' };
    } catch (e: any) {
      // Object Lock answers AccessDenied. Never retry with BypassGovernanceRetention: the lock is the user's decision.
      if (e?.$metadata?.httpStatusCode === 403 || e?.cause?.$metadata?.httpStatusCode === 403) {
        if ((await this.capabilities().catch(() => null))?.objectLock) return { outcome: 'locked' };
      }
      throw explain(e, 'delete');
    }
  }
  #versioningCache?: { at: number; value: StoreCapabilities['versioning'] };
  async #versioning(): Promise<StoreCapabilities['versioning']> {
    if (this.#versioningCache && Date.now() - this.#versioningCache.at < 300_000)
      return this.#versioningCache.value;
    let value: StoreCapabilities['versioning'];
    try {
      const r = await this.client.send(new GetBucketVersioningCommand({ Bucket: this.#cfg.bucket }));
      value = r.Status === 'Enabled' ? 'enabled' : r.Status === 'Suspended' ? 'suspended' : 'off';
    } catch {
      value = 'unknown';
    }
    this.#versioningCache = { at: Date.now(), value };
    return value;
  }
  async abortStale(prefix: string, olderThanMs: number) {
    const r = await this.client
      .send(new ListMultipartUploadsCommand({ Bucket: this.#cfg.bucket, Prefix: this.#prefix + prefix }))
      .catch(() => null);
    let n = 0;
    for (const u of r?.Uploads ?? []) {
      if (!u.Initiated || Date.now() - u.Initiated.getTime() < olderThanMs) continue;
      await this.client.send(
        new AbortMultipartUploadCommand({ Bucket: this.#cfg.bucket, Key: u.Key!, UploadId: u.UploadId! }),
      );
      n++;
    }
    return n;
  }
  async capabilities(): Promise<StoreCapabilities> {
    const versioning = await this.#versioning();
    const lock = await this.client
      .send(new GetObjectLockConfigurationCommand({ Bucket: this.#cfg.bucket }))
      .then((r) => r.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled')
      .catch(() => false);
    return { versioning, objectLock: lock, freeBytes: null };
  }
  async probe() {
    const Key = `${this.#prefix}.walquor-probe-${randomBytes(8).toString('hex')}`;
    const Bucket = this.#cfg.bucket;
    try {
      const body = randomBytes(64);
      await this.client.send(new PutObjectCommand({ Bucket, Key, Body: body }));
      const r = await this.client.send(new GetObjectCommand({ Bucket, Key }));
      const got = Buffer.from(await r.Body!.transformToByteArray());
      await this.client.send(new DeleteObjectCommand({ Bucket, Key }));
      if (!got.equals(body))
        throw new JobError('storage_corrupt', 'The storage returned different bytes than were written');
    } catch (e) {
      throw explain(e, 'probe');
    }
    return this.capabilities();
  }
}
