import { type Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decryptProc, encryptProc } from '../crypto/age.ts';
import { JobError } from '../lib/errors.ts';
import { type Proc, start } from '../lib/proc.ts';
import { Meter } from '../storage/hash.ts';
import type { ObjectStore, PutResult } from '../storage/types.ts';

/**
 * Turns a process's stdout into a stream that reports end-of-data only after the
 * process exited with status 0. Without this a crashed pg_basebackup looks like a
 * short but complete stream, and a truncated object would be published.
 */
export function guarded(p: Proc): Readable {
  const t = new Transform({
    highWaterMark: 1 << 20,
    transform(chunk, _e, cb) {
      cb(null, chunk);
    },
    flush(cb) {
      p.done.then(() => cb(), cb);
    },
  });
  // An error event that nobody listens to ends the whole worker. Consumers still get the error themselves.
  t.on('error', () => {});
  p.stdout.on('error', (e) => t.destroy(e));
  p.done.catch((e) => t.destroy(e));
  t.on('close', () => p.kill());
  return p.stdout.pipe(t);
}

/**
 * After a pipeline failed: stop the producing process and rethrow the more useful error.
 * A tool that failed by itself explains the cause; a tool we had to kill does not.
 */
export async function failWith(p: Proc, e: unknown): Promise<never> {
  p.kill();
  const own = await p.done.then(
    () => null,
    (x) => x as Error,
  );
  throw own && !/was killed/.test(own.message) ? own : e;
}

/** Runs parallel stages; the first failure cancels the rest and the most specific error is reported. */
export async function together<T extends readonly unknown[]>(
  ctrl: AbortController,
  tasks: { [K in keyof T]: Promise<T[K]> },
): Promise<T> {
  for (const t of tasks) (t as Promise<unknown>).catch((e) => !ctrl.signal.aborted && ctrl.abort(e));
  const results = await Promise.allSettled(tasks);
  const errors = results
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => r.reason);
  if (errors.length) {
    const rank = (e: any) =>
      !(e instanceof JobError)
        ? 3
        : e.code === 'aborted'
          ? 4
          : /was killed/.test(e.message)
            ? 2
            : /^(age|zstd|tar)_failed$/.test(e.code)
              ? 1
              : 0;
    throw errors.sort((a, b) => rank(a) - rank(b))[0];
  }
  return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

export interface StoreOptions {
  store: ObjectStore;
  key: string;
  recipients: string[];
  compress?: { level: number; threads: number } | null;
  expectedBytes?: number;
  signal?: AbortSignal;
  onBytes?: (plainBytes: number) => void;
}
export interface StoredArtifact extends PutResult {
  plainBytes: number;
  plainSha256: string;
}

/** Cancelled before the stages were connected: nothing else would close the stream then. */
function refuseIfAborted(signal: AbortSignal, source: Readable) {
  if (!signal.aborted) return;
  source.on('error', () => {});
  source.destroy();
  throw new JobError('aborted', 'Cancelled');
}

/** source → sha256 → zstd → age → storage, with constant memory. */
export async function storeStream(source: Readable, o: StoreOptions): Promise<StoredArtifact> {
  const ctrl = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, ctrl.signal]) : ctrl.signal;
  refuseIfAborted(signal, source);
  const plain = new Meter(o.onBytes);
  const tasks: Promise<unknown>[] = [];
  const age = encryptProc(o.recipients, signal);
  if (o.compress) {
    const z = start('zstd', ['-q', '-c', `-${o.compress.level}`, `-T${o.compress.threads}`], {
      stdin: true,
      signal,
      nice: 5,
    });
    tasks.push(
      pipeline(source, plain, z.stdin, { signal }),
      pipeline(guarded(z), age.stdin, { signal }),
      z.done,
    );
  } else tasks.push(pipeline(source, plain, age.stdin, { signal }));
  const put = o.store.put(o.key, guarded(age), { expectedBytes: o.expectedBytes, signal });
  const [res] = await together(ctrl, [put, age.done, ...tasks] as const);
  return { ...(res as PutResult), plainBytes: plain.bytes, plainSha256: plain.sha256 };
}

/** Measures where a restore pipeline spends its time: waiting for storage or waiting for local processing. */
export class WaitTimer extends Transform {
  upstreamMs = 0;
  downstreamMs = 0;
  #last = performance.now();
  constructor() {
    super({ highWaterMark: 1 << 20 });
  }
  override _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    const now = performance.now();
    this.upstreamMs += now - this.#last;
    const go = () => {
      const t = performance.now();
      this.downstreamMs += t - now;
      this.#last = t;
      cb();
    };
    if (this.push(chunk)) go();
    else this.#resume = go;
  }
  #resume?: () => void;
  override _read(size: number) {
    const r = this.#resume;
    this.#resume = undefined;
    r?.();
    super._read(size);
  }
}

export interface OpenOptions {
  store: ObjectStore;
  key: string;
  identityFile: string;
  decompress: boolean;
  expect?: { bytes?: number; sha256?: string };
  signal?: AbortSignal;
  timer?: WaitTimer;
  onBytes?: (bytes: number) => void;
}

/**
 * Connects a download to the pipeline and remembers when the download itself failed. The tools behind it see such a
 * failure as input that ends too early, which looks exactly like a damaged object.
 */
function download(body: Readable, into: Transform): () => Error | null {
  let failure: Error | null = null;
  const fail = (e: Error) => {
    if (!into.destroyed) failure ??= e;
    into.destroy(e);
  };
  into.on('error', () => {});
  into.on('close', () => body.destroy());
  body.on('error', fail);
  body.on('close', () => body.readableEnded || fail(new Error('the connection was closed early')));
  body.pipe(into);
  return () => failure;
}

/** storage → sha256 → age → zstd → sink. Resolves only when content and checksums are confirmed. */
export async function readStream(
  o: OpenOptions,
  sink: (plain: Readable, signal: AbortSignal) => Promise<unknown>,
) {
  const ctrl = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, ctrl.signal]) : ctrl.signal;
  const body = await o.store.get(o.key, { signal });
  refuseIfAborted(signal, body);
  const cipher = new Meter(o.onBytes);
  const plain = new Meter();
  plain.on('error', () => {});
  const age = decryptProc(o.identityFile, signal);
  const timer = o.timer ?? new WaitTimer();
  const failed = download(body, timer);
  const tasks: Promise<unknown>[] = [pipeline(timer, cipher, age.stdin, { signal }), age.done];
  let out = guarded(age);
  if (o.decompress) {
    const z = start('zstd', ['-q', '-d', '-c'], { stdin: true, signal });
    tasks.push(pipeline(out, z.stdin, { signal }), z.done);
    out = guarded(z);
  }
  out.on('error', (e) => plain.destroy(e));
  tasks.push(sink(out.pipe(plain), signal));
  try {
    await together(ctrl, tasks);
  } catch (e: any) {
    // Neither says anything about the copy, so it must not be reported as damaged.
    if (o.signal?.aborted) throw new JobError('aborted', 'Cancelled', { cause: e });
    const lost = failed();
    if (lost && lost.name !== 'AbortError')
      throw lost instanceof JobError
        ? lost
        : new JobError('storage_unavailable', `Reading ${o.key} was interrupted: ${lost.message}`, {
            cause: lost,
          });
    if (e?.code === 'age_failed') {
      if (/no identity matched/.test(e.message))
        throw new JobError('wrong_key', `The available private keys cannot decrypt ${o.key}`, {
          retryable: false,
          cause: e,
        });
      throw new JobError('integrity_error', `Object ${o.key} is damaged: decryption failed`, {
        retryable: false,
        cause: e,
      });
    }
    if (e?.code === 'zstd_failed')
      throw new JobError('integrity_error', `Object ${o.key} is damaged: decompression failed`, {
        retryable: false,
        cause: e,
      });
    throw e;
  }
  if (o.expect?.bytes !== undefined && cipher.bytes !== o.expect.bytes)
    throw new JobError(
      'integrity_error',
      `Object ${o.key} has ${cipher.bytes} bytes, expected ${o.expect.bytes}`,
      { retryable: false },
    );
  if (o.expect?.sha256 && cipher.sha256 !== o.expect.sha256)
    throw new JobError('integrity_error', `Object ${o.key} does not match its recorded SHA-256`, {
      retryable: false,
    });
  return { cipherBytes: cipher.bytes, plainBytes: plain.bytes, plainSha256: plain.sha256 };
}
export const isIntegrityError = (e: any) =>
  ['integrity_error', 'object_missing', 'manifest_mismatch'].includes(e?.code);
