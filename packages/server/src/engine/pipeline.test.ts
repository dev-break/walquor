import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { generateX25519Identity, identityToRecipient } from 'age-encryption';
import type { ObjectStore } from '../storage/types.ts';
import { storeStream } from './pipeline.ts';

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
