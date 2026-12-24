import { createHash } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

/** Pass-through stream that measures and hashes what flows through it. */
export class Meter extends Transform {
  bytes = 0;
  readonly #hash = createHash('sha256');
  #digest = '';
  readonly #onBytes?: (total: number) => void;
  constructor(onBytes?: (total: number) => void) {
    super({ highWaterMark: 1024 * 1024 });
    this.#onBytes = onBytes;
  }
  override _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    this.bytes += chunk.length;
    this.#hash.update(chunk);
    this.#onBytes?.(this.bytes);
    cb(null, chunk);
  }
  get sha256() {
    this.#digest ||= this.#hash.digest('hex');
    return this.#digest;
  }
}
