import { Transform, type TransformCallback } from 'node:stream';

/**
 * Passes a tar stream through unchanged and keeps a copy of one member.
 * pg_basebackup appends `backup_manifest` to the tar it writes to stdout; the next
 * incremental backup needs that file, so it is captured without a second read.
 */
export class TarTap extends Transform {
  captured: Buffer | null = null;
  readonly #name: string;
  #header = Buffer.alloc(0);
  #skip = 0; // bytes of the current member (with padding) still to pass
  #take = 0; // bytes of the current member still to capture
  #parts: Buffer[] = [];
  constructor(name: string) {
    super({ highWaterMark: 1 << 20 });
    this.#name = name;
  }
  override _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    let off = 0;
    while (off < chunk.length) {
      if (this.#skip > 0) {
        const n = Math.min(this.#skip, chunk.length - off);
        if (this.#take > 0) {
          const t = Math.min(n, this.#take);
          this.#parts.push(Buffer.from(chunk.subarray(off, off + t)));
          this.#take -= t;
          if (this.#take === 0) this.captured = Buffer.concat(this.#parts);
        }
        this.#skip -= n;
        off += n;
        continue;
      }
      const n = Math.min(512 - this.#header.length, chunk.length - off);
      const part = chunk.subarray(off, off + n);
      off += n;
      this.#header = this.#header.length ? Buffer.concat([this.#header, part]) : Buffer.from(part);
      if (this.#header.length < 512) continue;
      const h = this.#header;
      this.#header = Buffer.alloc(0);
      if (h[0] === 0) continue; // end-of-archive padding
      const name = h.toString('latin1', 0, 100).replace(/\0.*$/s, '');
      const size = tarNumber(h.subarray(124, 136));
      const type = h[156];
      const hasBody = type === 0 || type === 0x30;
      this.#skip = hasBody ? Math.ceil(size / 512) * 512 : 0;
      if (hasBody && name === this.#name) {
        this.#take = size;
        this.#parts = [];
      }
    }
    cb(null, chunk);
  }
}
function tarNumber(f: Buffer): number {
  if (f[0]! & 0x80) {
    let v = BigInt(f[0]! & 0x7f);
    for (let i = 1; i < f.length; i++) v = (v << 8n) | BigInt(f[i]!);
    return Number(v);
  }
  return Number.parseInt(
    f
      .toString('latin1')
      .replace(/[\0 ]+$/g, '')
      .trim() || '0',
    8,
  );
}
