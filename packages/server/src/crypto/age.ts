import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { JobError } from '../lib/errors.ts';
import { type Proc, run, start } from '../lib/proc.ts';
import { registerSecret } from '../lib/redact.ts';
import { uuid } from '../lib/util.ts';

/**
 * Backup encryption uses the age format (https://age-encryption.org) through the
 * reference binary. Backups need only public recipients, so a worker that creates
 * backups never holds a key able to read them, and every artifact can be opened
 * with the stock `age` command if Walquor is gone.
 */
/** X25519 keys: readable by every age release, including the ones shipped by Linux distributions. */
export async function generateKeyPair() {
  const identity = await generateX25519Identity();
  registerSecret(identity);
  return { identity, recipient: await identityToRecipient(identity) };
}
export const isRecipient = (s: string) => /^age1[0-9a-z]{50,80}$/.test(s);

export function encryptProc(recipients: string[], signal?: AbortSignal): Proc {
  if (!recipients.length || !recipients.every(isRecipient))
    throw new JobError('no_encryption_key', 'No valid encryption recipient is configured', {
      retryable: false,
    });
  return start('age', ['--encrypt', ...recipients.flatMap((r) => ['-r', r])], { stdin: true, signal });
}

/** Writes identities to a private file for the lifetime of the callback; age cannot read keys from env. */
export async function withIdentityFile<T>(
  dir: string,
  identities: string[],
  fn: (file: string) => Promise<T>,
) {
  if (!identities.length)
    throw new JobError('no_decryption_key', 'No private key is available to decrypt this backup', {
      retryable: false,
    });
  identities.forEach(registerSecret);
  const file = join(dir, `.id-${uuid()}`);
  await writeFile(file, `${identities.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
  try {
    return await fn(file);
  } finally {
    await rm(file, { force: true });
  }
}
export const decryptProc = (identityFile: string, signal?: AbortSignal) =>
  start('age', ['--decrypt', '-i', identityFile], { stdin: true, signal });

/** Small documents (recovery kit) protected by a passphrase; `age -d` opens them interactively. */
export async function encryptWithPassphrase(text: string, passphrase: string): Promise<Buffer> {
  const e = new Encrypter();
  e.setPassphrase(passphrase);
  return Buffer.from(await e.encrypt(text));
}
export async function decryptWithPassphrase(data: Uint8Array, passphrase: string): Promise<string> {
  const d = new Decrypter();
  d.addPassphrase(passphrase);
  return d.decrypt(data, 'text');
}
export const ageVersion = () => run('age', ['--version']);
