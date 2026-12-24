import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../config.ts';
import { decryptWithPassphrase, encryptWithPassphrase, generateKeyPair, isRecipient } from '../crypto/age.ts';
import { hashPassword, loadSecretBox, SecretBox, verifyPassword } from '../crypto/secrets.ts';
import { evaluate } from '../engine/checks.ts';
import { TarTap } from '../engine/tar-tap.ts';
import { parseWalKey, walKey } from '../storage/layout.ts';
import { partSizeFor } from '../storage/s3.ts';
import { addressAllowed, assertUrlAllowed, configureEgress } from './net.ts';
import { redact, registerSecret } from './redact.ts';
import { byCodeUnit, trimEndOf, trimSlashes } from './util.ts';

describe('configuration', () => {
  it('ignores the service address that Kubernetes puts into WALQUOR_PORT', () => {
    const env = { WALQUOR_ROLE: 'worker', WALQUOR_SERVER_URL: 'http://walquor' };
    const usual = loadConfig(env).port;
    assert.equal(loadConfig({ ...env, WALQUOR_PORT: 'tcp://10.43.0.7:80' }).port, usual);
    assert.equal(loadConfig({ ...env, WALQUOR_PORT: '9000' }).port, 9000);
    assert.throws(() => loadConfig({ ...env, WALQUOR_PORT: 'x' }), /WALQUOR_PORT/);
  });
});
describe('Secrets', () => {
  const k1 = randomBytes(32).toString('base64');
  const k2 = randomBytes(32).toString('base64');
  it('binds ciphertext to its context', () => {
    const box = new SecretBox(k1);
    const s = box.seal('hunter2', 'instance:1');
    assert.equal(box.open(s, 'instance:1'), 'hunter2');
    assert.throws(() => box.open(s, 'instance:2'));
  });
  it('reads old secrets after master key rotation and refuses unknown keys', () => {
    const s = new SecretBox(k1).seal('x', 'c');
    const rotated = new SecretBox(k2, [k1]);
    assert.equal(rotated.open(s, 'c'), 'x');
    assert.equal(rotated.isCurrent(s), false);
    assert.throws(() => new SecretBox(k2).open(s, 'c'), /unknown master key/);
  });
  it('creates a master key once and never replaces it', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wq-key-'));
    const c = { role: 'all', dataDir, previousMasterKeys: [] } as unknown as Parameters<
      typeof loadSecretBox
    >[0];
    try {
      const sealed = loadSecretBox(c).seal('x', 'c');
      const key = readFileSync(join(dataDir, 'master.key'), 'utf8');
      assert.equal(loadSecretBox(c).open(sealed, 'c'), 'x');
      assert.equal(readFileSync(join(dataDir, 'master.key'), 'utf8'), key);
      writeFileSync(join(dataDir, 'master.key'), '');
      assert.throws(() => loadSecretBox(c), 'a damaged key is an error, not a reason for a new one');
      assert.equal(readFileSync(join(dataDir, 'master.key'), 'utf8'), '');
    } finally {
      rmSync(dataDir, { recursive: true });
    }
  });
  it('hashes passwords', async () => {
    const h = await hashPassword('correct horse');
    assert.ok(await verifyPassword('correct horse', h));
    assert.ok(!(await verifyPassword('wrong', h)));
    assert.ok(!(await verifyPassword('anything', null)));
  });
  it('creates X25519 keys and passphrase-protected documents', async () => {
    const k = await generateKeyPair();
    assert.ok(k.identity.startsWith('AGE-SECRET-KEY-1') && isRecipient(k.recipient));
    const enc = await encryptWithPassphrase('kit', 'long passphrase');
    assert.equal(await decryptWithPassphrase(enc, 'long passphrase'), 'kit');
    await assert.rejects(decryptWithPassphrase(enc, 'bad'));
  });
});

describe('Redaction', () => {
  it('removes known and pattern-matched secrets', () => {
    registerSecret('S3cr3tValue!');
    const t = redact(
      'postgres://bob:pa55@db/x password=abc "secretAccessKey":"zzz" AGE-SECRET-KEY-1ABCDEF S3cr3tValue! wqt_abcdefghijklmnopqrstuv bot123456:ABCDEFGHIJKLMNOPQRSTUVWX',
    );
    for (const leak of ['pa55', 'abc ', 'zzz', '1ABCDEF', 'S3cr3tValue', 'wqt_', 'ABCDEFGHIJ'])
      assert.ok(!t.includes(leak), `${leak} leaked in ${t}`);
  });
  it('removes passwords from addresses without a user name', () => {
    assert.equal(redact('redis://:pa55@cache/0'), 'redis://:[redacted]@cache/0');
  });
  it('does not block the process on long lines', () => {
    const t = performance.now();
    for (const part of ['a', 'a://b:', '://:', 'password ', 'X-Amz-'])
      redact(part.repeat(200_000 / part.length));
    assert.ok(performance.now() - t < 3000, `took ${performance.now() - t} ms`);
  });
});

describe('Text helpers', () => {
  it('trims slashes in linear time', () => {
    assert.equal(trimSlashes('//a/b//'), 'a/b');
    assert.equal(trimSlashes('///'), '');
    assert.equal(trimEndOf('https://x/', '/'), 'https://x');
    const t = performance.now();
    trimEndOf(`${'/'.repeat(200_000)}x`, '/');
    assert.ok(performance.now() - t < 1000);
  });
  it('sorts names without a locale', () => {
    assert.deepEqual(['b', 'B', 'a', '10', '9'].sort(byCodeUnit), ['10', '9', 'B', 'a', 'b']);
  });
});

describe('Egress policy', () => {
  it('blocks loopback and metadata, allows private networks', () => {
    configureEgress([], []);
    for (const ip of ['127.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', '0.0.0.0', 'fe80::1'])
      assert.ok(!addressAllowed(ip), ip);
    for (const ip of ['10.1.2.3', '192.168.1.5', '172.20.0.2', '8.8.8.8']) assert.ok(addressAllowed(ip), ip);
    assert.throws(() => assertUrlAllowed('http://169.254.169.254/latest'));
    assert.throws(() => assertUrlAllowed('http://2130706433/'));
    assert.throws(() => assertUrlAllowed('file:///etc/passwd'));
  });
  it('applies operator overrides', () => {
    configureEgress(['127.0.0.1'], ['10.0.0.0/8']);
    assert.ok(addressAllowed('127.0.0.1') && !addressAllowed('10.1.1.1'));
    configureEgress([], []);
  });
});

describe('Storage names', () => {
  it('round-trips WAL keys', () => {
    const sha256 = 'a'.repeat(64);
    for (const w of [
      { kind: 'segment' as const, name: '000000010000000000000005', sha256, coversUntilMs: 5 },
      {
        kind: 'partial' as const,
        name: '000000010000000000000006',
        sha256,
        coversUntilMs: 9,
        endLsn: 0x6000123n,
      },
      { kind: 'history' as const, name: '00000002', sha256, coversUntilMs: 0 },
    ])
      assert.deepEqual(parseWalKey(walKey('i', w)), w);
    assert.equal(parseWalKey('x/evil'), null);
  });
});

describe('Upload parts', () => {
  it('stay within the limits of S3 for every object size', () => {
    const MiB = 1024 * 1024;
    assert.equal(partSizeFor(0), 8 * MiB);
    for (const gib of [0.01, 1, 9, 60, 200, 1000, 4000]) {
      const size = partSizeFor(gib * 1024 * MiB);
      assert.ok(size >= 8 * MiB && size <= 512 * MiB && (gib * 1024 * MiB) / size <= 9000, `${gib} GiB`);
    }
  });
});

describe('Tar tap', () => {
  it('captures a member across arbitrary chunk boundaries', async () => {
    const entry = (name: string, body: Buffer) => {
      const h = Buffer.alloc(512);
      h.write(name, 0, 'latin1');
      h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
      h[156] = 0x30;
      return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
    };
    const manifest = randomBytes(5000);
    const tar = Buffer.concat([
      entry('a', randomBytes(1300)),
      entry('empty', Buffer.alloc(0)),
      entry('backup_manifest', manifest),
      Buffer.alloc(1024),
    ]);
    for (const step of [1, 7, 511, 512, 513, 4096, tar.length]) {
      const tap = new TarTap('backup_manifest');
      const out: Buffer[] = [];
      tap.on('data', (d) => out.push(d));
      for (let i = 0; i < tar.length; i += step) tap.write(tar.subarray(i, i + step));
      tap.end();
      await new Promise((r) => tap.on('end', r));
      assert.ok(tap.captured?.equals(manifest), `step ${step}`);
      assert.ok(Buffer.concat(out).equals(tar));
    }
  });
});

describe('Check evaluation', () => {
  it('compares numbers numerically and text literally', () => {
    assert.ok(evaluate('10', 1, { op: 'gt', value: 9 }));
    assert.ok(!evaluate(null, 1, { op: 'gte', value: 0 }));
    assert.ok(evaluate('b', 1, { op: 'gt', value: 'a' }));
    assert.ok(evaluate(null, 1, { op: 'exists' }) && !evaluate(undefined, 0, { op: 'exists' }));
  });
});
