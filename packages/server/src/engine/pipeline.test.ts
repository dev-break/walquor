import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { generateX25519Identity, identityToRecipient } from 'age-encryption';
import type { ObjectStore } from '../storage/types.ts';
import { isIntegrityError, readStream, storeStream } from './pipeline.ts';

/** Reads everything, slowly enough that a cancellation can hit every stage. */
const store = {
  put: async (_key: string, body: Readable) => {
    let bytes = 0;
    for await (const c of body) bytes += (c as Buffer).length;
    return { bytes, sha256: '' };
  },
} as unknown as ObjectStore;
const data = Buffer.alloc(4 << 20, 'walquor');

describe('cancelling an upload', () => {
  const uncaught: unknown[] = [];
  const note = (e: unknown) => uncaught.push(e);
  before(() => void process.on('uncaughtException', note));
  after(() => void process.off('uncaughtException', note));

  // An error event without a listener would end the worker, together with everything else it is doing.
  it('fails the upload only, whenever the cancellation comes', async () => {
    const recipients = [await identityToRecipient(await generateX25519Identity())];
    for (const ms of [-1, 0, 1, 2, 5, 10, 20, 40]) {
      const c = new AbortController();
      if (ms < 0) c.abort('stopped');
      else setTimeout(() => c.abort('stopped'), ms);
      const source = Readable.from([data, data, data, data]);
      await storeStream(source, {
        store,
        key: 'x',
        recipients,
        compress: { level: 3, threads: 1 },
        signal: c.signal,
      }).then(
        () => ms >= 0 || assert.fail('finished although it was cancelled'),
        () => {},
      );
      assert.ok(source.destroyed, `source still open after ${ms} ms`);
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(uncaught, []);
  });
});

describe('reading a stored object', () => {
  let dir: string;
  let identityFile: string;
  let stored: Buffer;
  const plain = randomBytes(3_000_000);
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'walquor-read-'));
    identityFile = join(dir, 'identity');
    const identity = await generateX25519Identity();
    await writeFile(identityFile, identity);
    const parts: Buffer[] = [];
    await storeStream(Readable.from([plain]), {
      store: {
        put: async (_key: string, body: Readable) => {
          for await (const c of body) parts.push(c as Buffer);
          return { bytes: 0, sha256: '' };
        },
      } as unknown as ObjectStore,
      key: 'x',
      recipients: [await identityToRecipient(identity)],
      compress: { level: 3, threads: 1 },
    });
    stored = Buffer.concat(parts);
  });
  after(() => rm(dir, { recursive: true, force: true }));
  const read = async (body: Readable, signal?: AbortSignal) => {
    const parts: Buffer[] = [];
    const source = { get: async () => body } as unknown as ObjectStore;
    await readStream({ store: source, key: 'x', identityFile, decompress: true, signal }, async (s) => {
      for await (const c of s) parts.push(c as Buffer);
    });
    return Buffer.concat(parts);
  };
  const slowly = (last?: Error) =>
    Readable.from(
      (async function* () {
        for (let i = 0; i < 10; i++) {
          yield stored.subarray(i * 100_000, (i + 1) * 100_000);
          await new Promise((r) => setTimeout(r, 3));
        }
        if (last) throw last;
        yield stored.subarray(1_000_000);
      })(),
    );

  it('returns what was stored', async () => {
    assert.ok((await read(slowly())).equals(plain));
  });
  it('calls a changed or shortened object damaged', async () => {
    const changed = Buffer.from(stored);
    changed[1_500_000]! ^= 1;
    for (const bad of [changed, stored.subarray(0, 2_000_000)])
      await assert.rejects(read(Readable.from([bad])), { code: 'integrity_error' });
  });
  // A copy that is reported as damaged is no longer used. A lost connection must not cause that.
  it('does not call an object damaged when the connection is lost', async () => {
    const lost = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    await assert.rejects(read(slowly(lost)), { code: 'storage_unavailable', retryable: true });
    const closed = slowly();
    setTimeout(() => closed.destroy(), 10);
    await assert.rejects(read(closed), { code: 'storage_unavailable' });
  });
  it('does not call an object damaged when the job is cancelled', async () => {
    for (const ms of [0, 1, 2, 5, 10, 20, 30]) {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      await assert.rejects(read(slowly(), c.signal), (e) => !isIntegrityError(e));
    }
  });
});
