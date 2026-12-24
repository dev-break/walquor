import { constants, createReadStream } from 'node:fs';
import { link, mkdir, open, readdir, rm, rmdir, stat, statfs } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { JobError } from '../lib/errors.ts';
import { uuid } from '../lib/util.ts';
import { Meter } from './hash.ts';
import type { DeleteResult, ObjectInfo, ObjectStore, StoreCapabilities } from './types.ts';

const TMP = '.walquor-tmp-';

async function fsyncPath(path: string) {
  const h = await open(path, constants.O_RDONLY);
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

export class FilesystemStore implements ObjectStore {
  readonly kind = 'filesystem';
  readonly #root: string;
  constructor(path: string, allowedRoots: string[]) {
    const root = resolve(path);
    if (!allowedRoots.some((r) => root === resolve(r) || root.startsWith(resolve(r) + sep)))
      throw new JobError(
        'path_not_allowed',
        `Storage path ${root} is outside the allowed roots (${allowedRoots.join(', ')})`,
        {
          retryable: false,
          hint: 'Mount the volume below one of the paths in WALQUOR_FS_ROOTS.',
        },
      );
    this.#root = root;
  }
  #path(key: string) {
    const p = resolve(this.#root, key);
    if (p !== this.#root && !p.startsWith(this.#root + sep))
      throw new JobError('invalid_key', `Invalid object key ${key}`, { retryable: false });
    return p;
  }
  async #ensureRoot() {
    // The root itself is never created: a missing mount must fail instead of filling the container disk.
    const s = await stat(this.#root).catch(() => null);
    if (!s?.isDirectory())
      throw new JobError(
        'storage_unavailable',
        `Storage directory ${this.#root} does not exist or is not mounted on this worker`,
      );
  }
  async put(key: string, body: Readable, opts: { signal?: AbortSignal } = {}) {
    await this.#ensureRoot();
    const path = this.#path(key);
    const dir = dirname(path);
    const firstNew = await mkdir(dir, { recursive: true, mode: 0o750 });
    const tmp = join(dir, `${TMP}${uuid()}`);
    const meter = new Meter();
    try {
      const h = await open(tmp, 'wx', 0o640);
      try {
        // Written through the handle itself, so exactly one owner closes the descriptor.
        const write = async (source: AsyncIterable<Buffer>) => {
          for await (const chunk of source)
            for (let off = 0; off < chunk.length; ) off += (await h.write(chunk, off)).bytesWritten;
        };
        await pipeline(body, meter, write, { signal: opts.signal });
        await h.sync();
      } finally {
        await h.close();
      }
      // link() refuses to replace an existing object, unlike rename().
      await link(tmp, path);
      await fsyncPath(dir);
      if (firstNew) for (let d = dir; d.startsWith(this.#root); d = dirname(d)) await fsyncPath(d);
    } catch (e: any) {
      if (e.code === 'EEXIST')
        throw new JobError('object_exists', `Object ${key} already exists`, { retryable: false });
      if (e.code === 'ENOSPC')
        throw new JobError('storage_full', `No space left in storage directory ${this.#root}`, { cause: e });
      throw e;
    } finally {
      await rm(tmp, { force: true });
    }
    return { bytes: meter.bytes, sha256: meter.sha256 };
  }
  async get(key: string, opts: { signal?: AbortSignal } = {}): Promise<Readable> {
    const path = this.#path(key);
    await this.#ensureRoot();
    if (!(await stat(path).catch(() => null)))
      throw new JobError('object_missing', `Object ${key} is missing`);
    return createReadStream(path, { highWaterMark: 1 << 20, signal: opts.signal });
  }
  async head(key: string) {
    await this.#ensureRoot();
    const s = await stat(this.#path(key)).catch(() => null);
    return s ? { key, size: s.size, modifiedAt: s.mtime } : null;
  }
  async *list(prefix: string): AsyncGenerator<ObjectInfo> {
    await this.#ensureRoot();
    const start = this.#path(prefix.endsWith('/') ? prefix : dirname(prefix));
    const walk = async function* (dir: string): AsyncGenerator<string> {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (e.name.startsWith(TMP)) continue;
        if (e.isDirectory()) yield* walk(join(dir, e.name));
        else if (e.isFile()) yield join(dir, e.name);
      }
    };
    for await (const file of walk(start)) {
      const key = relative(this.#root, file).split(sep).join('/');
      if (!key.startsWith(prefix)) continue;
      const s = await stat(file).catch(() => null);
      if (s) yield { key, size: s.size, modifiedAt: s.mtime };
    }
  }
  async delete(key: string): Promise<DeleteResult> {
    await this.#ensureRoot();
    const path = this.#path(key);
    if (!(await stat(path).catch(() => null))) return { outcome: 'missing' };
    await rm(path);
    // Prune directories that became empty; rmdir refuses anything else.
    for (let d = dirname(path); d !== this.#root && d.startsWith(this.#root); d = dirname(d)) {
      try {
        await rmdir(d);
      } catch {
        break;
      }
    }
    return { outcome: 'deleted' };
  }
  async abortStale(prefix: string, olderThanMs: number) {
    let n = 0;
    const cutoff = Date.now() - olderThanMs;
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name.startsWith(TMP) && (await stat(p)).mtimeMs < cutoff) {
          await rm(p, { force: true });
          n++;
        }
      }
    };
    await walk(this.#path(prefix));
    return n;
  }
  async capabilities(): Promise<StoreCapabilities> {
    await this.#ensureRoot();
    const s = await statfs(this.#root);
    return { versioning: 'off', objectLock: false, freeBytes: s.bavail * s.bsize };
  }
  async probe() {
    await this.#ensureRoot();
    const probe = join(this.#root, `${TMP}probe-${uuid()}`);
    const h = await open(probe, 'wx', 0o600);
    try {
      await h.writeFile('walquor');
      await h.sync();
    } finally {
      await h.close();
      await rm(probe, { force: true });
    }
    return this.capabilities();
  }
}
