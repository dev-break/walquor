import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { Config } from '../config.ts';
import { log } from '../lib/log.ts';
import { registerSecret } from '../lib/redact.ts';

/**
 * Secrets at rest: AES-256-GCM under the master key. The ciphertext carries a key
 * id, so master key rotation can decrypt with an old key and re-encrypt with the new.
 * `context` is authenticated: a ciphertext copied to another row does not decrypt.
 */
const keyId = (k: Buffer) => createHash('sha256').update(k).digest('hex').slice(0, 8);

function decodeKey(text: string): Buffer {
  const raw = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');
  if (raw.length !== 32) throw new Error('WALQUOR_MASTER_KEY must be 32 bytes, encoded as base64 or hex');
  return raw;
}

export class SecretBox {
  readonly #keys = new Map<string, Buffer>();
  readonly #current: string;
  constructor(current: string, previous: string[] = []) {
    const k = decodeKey(current);
    this.#current = keyId(k);
    this.#keys.set(this.#current, k);
    for (const p of previous) {
      const pk = decodeKey(p);
      this.#keys.set(keyId(pk), pk);
    }
  }
  get currentKeyId() {
    return this.#current;
  }
  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.#keys.get(this.#current)!, iv);
    c.setAAD(Buffer.from(context));
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return `v1.${this.#current}.${iv.toString('base64url')}.${Buffer.concat([ct, c.getAuthTag()]).toString('base64url')}`;
  }
  open(sealed: string, context: string): string {
    const [v, id, iv, data] = sealed.split('.');
    const key = this.#keys.get(id ?? '');
    if (v !== 'v1' || !key || !iv || !data)
      throw new Error(
        `Secret was encrypted with an unknown master key (${id}). Set WALQUOR_MASTER_KEYS_PREVIOUS.`,
      );
    const buf = Buffer.from(data, 'base64url');
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAAD(Buffer.from(context));
    d.setAuthTag(buf.subarray(buf.length - 16));
    const out = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString('utf8');
    return out;
  }
  isCurrent(sealed: string) {
    return sealed.split('.')[1] === this.#current;
  }
  sealJson(v: unknown, context: string) {
    return this.seal(JSON.stringify(v), context);
  }
  openJson<T>(sealed: string, context: string): T {
    const v = JSON.parse(this.open(sealed, context)) as T;
    if (v && typeof v === 'object')
      for (const s of Object.values(v)) if (typeof s === 'string') registerSecret(s);
    return v;
  }
}

/** Loads the master key; single-node installs get a generated one stored in the data directory. */
export function loadSecretBox(c: Config): SecretBox {
  let key = c.masterKey;
  if (!key) {
    const file = `${c.dataDir}/master.key`;
    if (c.role !== 'all') throw new Error('WALQUOR_MASTER_KEY is required when WALQUOR_ROLE=server');
    try {
      key = readFileSync(file, 'utf8').trim();
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
      key = randomBytes(32).toString('base64');
      writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' }); // never replaces a key
      log.warn(
        { file },
        'Generated a new master key. Back it up: stored credentials cannot be read without it',
      );
    }
  }
  registerSecret(key);
  return new SecretBox(key, c.previousMasterKeys);
}

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
export const safeEqual = (a: string, b: string) => {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
};

const scryptAsync = promisify(scrypt) as (p: string, s: Buffer, l: number, o: object) => Promise<Buffer>;
const PARAMS = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${PARAMS.N}$${salt.toString('base64url')}$${(await scryptAsync(pw, salt, 32, PARAMS)).toString('base64url')}`;
}
export async function verifyPassword(pw: string, stored: string | null) {
  // Hash even for unknown users so response time does not reveal which accounts exist.
  const [, n, salt, hash] = (stored ?? `scrypt$${PARAMS.N}$AAAAAAAAAAAAAAAAAAAAAA$${'A'.repeat(43)}`).split(
    '$',
  );
  const got = await scryptAsync(pw, Buffer.from(salt!, 'base64url'), 32, { ...PARAMS, N: Number(n) });
  return timingSafeEqual(got, Buffer.from(hash!, 'base64url')) && stored !== null;
}
