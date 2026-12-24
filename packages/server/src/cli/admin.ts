import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.ts';
import { audit, SYSTEM, verifyAuditChain } from '../control/audit.ts';
import { keyContext } from '../control/keys.ts';
import type { Services } from '../control/services.ts';
import { decryptWithPassphrase, isRecipient } from '../crypto/age.ts';
import { hashPassword, loadSecretBox } from '../crypto/secrets.ts';
import { migrate } from '../db/migrate.ts';
import { Db } from '../db/pool.ts';
import { run } from '../lib/proc.ts';
import { pgBin, setPgBinRoot } from '../pg/binaries.ts';

/** Offline administration. Access to the server's environment is the authorization here. */
export async function adminCommand([cmd, arg]: string[], o: Record<string, any>): Promise<number> {
  if (cmd === 'open-kit') {
    console.log(await openKit(o.file));
    return 0;
  }
  const config = loadConfig({
    ...process.env,
    WALQUOR_ROLE: process.env.WALQUOR_ROLE === 'worker' ? 'server' : process.env.WALQUOR_ROLE,
  });
  setPgBinRoot(config.pgBinRoot);
  const db = new Db(config.databaseUrl, 4);
  try {
    if (cmd === 'restore-metadata') {
      if (!o.file) throw new Error('restore-metadata needs --file');
      const n = (await db.one(
        "select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where relkind = 'r' and nspname = 'public'",
      ))!.n;
      if (n)
        throw new Error(
          'The target database is not empty. Create an empty database for the restored metadata',
        );
      const major = Math.floor(
        Number((await db.one("select current_setting('server_version_num') as v"))!.v) / 10000,
      );
      const u = new URL(config.databaseUrl);
      await run(
        pgBin(major, 'pg_restore'),
        [
          '--no-owner',
          '--no-privileges',
          '--exit-on-error',
          '--single-transaction',
          '-d',
          u.pathname.slice(1),
          o.file,
        ],
        {
          env: {
            PGHOST: u.searchParams.get('host') ?? decodeURIComponent(u.hostname),
            PGPORT: u.port || '5432',
            PGUSER: decodeURIComponent(u.username),
            PGPASSWORD: decodeURIComponent(u.password),
          },
        },
      );
      // Jobs, leases and sessions of the old installation are history.
      await db.query(
        "update jobs set status = 'failed', finished_at = now(), error_code = 'restored', error_message = 'The metadata database was restored from a backup' where status in ('queued','running')",
      );
      await db.query(
        "update backups set status = 'failed', error = 'Interrupted by metadata restore' where status = 'running'",
      );
      await db.query('update wal_streams set lease_expires_at = null, worker_id = null');
      await db.query('delete from sessions');
      console.log(
        'Metadata restored. Start Walquor, then run "Import repository" on every storage to pick up newer backups.',
      );
      return 0;
    }
    await migrate(db);
    const s: Services = { db, box: loadSecretBox(config), config };
    switch (cmd) {
      case 'reset-password': {
        const pw = randomBytes(15).toString('base64url');
        const u = await db.one(
          'update users set password_hash = $2, disabled = false where lower(email) = lower($1) returning id, email',
          [arg, await hashPassword(pw)],
        );
        if (!u) throw new Error(`No user ${arg}`);
        await db.query('delete from sessions where user_id = $1', [u.id]);
        await db.query('delete from login_attempts where key = $1', [`email:${u.email}`]);
        await audit(db, SYSTEM, {
          orgId: null,
          action: 'user.password_reset',
          resourceType: 'user',
          resourceId: u.id,
          resourceName: u.email,
        });
        console.log(`Temporary password for ${u.email}: ${pw}`);
        return 0;
      }
      case 'rotate-master-key': {
        let n = 0;
        await db.tx(async (tx) => {
          for (const [table, col, ctx] of [
            ['storages', 'secret_enc', (r: any) => `storage:${r.id}`],
            ['instances', 'secret_enc', (r: any) => `instance:${r.id}`],
            ['instances', 'engine_secret_enc', (r: any) => `engine:${r.id}`],
            ['channels', 'secret_enc', (r: any) => `channel:${r.id}`],
            ['encryption_keys', 'identity_enc', (r: any) => keyContext(r.org_id)],
            ['sandboxes', 'secret_enc', (r: any) => `sandbox:${r.id}`],
          ] as const)
            for (const r of (
              await tx.query(`select * from ${table} where ${col} is not null and ${col} <> '' for update`)
            ).rows) {
              if (s.box.isCurrent(r[col])) continue;
              await tx.query(`update ${table} set ${col} = $2 where id = $1`, [
                r.id,
                s.box.seal(s.box.open(r[col], ctx(r)), ctx(r)),
              ]);
              n++;
            }
          await audit(tx, SYSTEM, {
            orgId: null,
            action: 'system.master_key_rotated',
            detail: { secrets: n, keyId: s.box.currentKeyId },
          });
        });
        console.log(
          `Re-encrypted ${n} secrets. WALQUOR_MASTER_KEYS_PREVIOUS can be removed once every instance runs with the new key.`,
        );
        return 0;
      }
      case 'backup-metadata': {
        const { backupMetadata } = await import('../control/metadata-backup.ts');
        console.log(JSON.stringify(await backupMetadata(s)));
        return 0;
      }
      case 'import-keys': {
        const kit = JSON.parse(await openKit(o.file));
        const org = await db.one('select id from organizations where slug = $1 or id::text = $1', [o.org]);
        if (!org) throw new Error('import-keys needs --org with an existing organization');
        const { identityToRecipient } = await import('age-encryption');
        let n = 0;
        for (const id of kit.ageIdentities as string[]) {
          const recipient = await identityToRecipient(id);
          if (!isRecipient(recipient)) throw new Error('The kit contains an unsupported key type');
          const r = await db.query(
            `insert into encryption_keys(org_id, name, kind, recipient, identity_enc, status, retired_at) values ($1, $2, 'managed', $3, $4, 'retired', now()) on conflict (org_id, recipient) do update set identity_enc = excluded.identity_enc`,
            [org.id, `Imported ${recipient.slice(0, 12)}`, recipient, s.box.seal(id, keyContext(org.id))],
          );
          n += r.rowCount ?? 0;
        }
        await audit(db, SYSTEM, { orgId: org.id, action: 'key.import', detail: { keys: n } });
        console.log(
          `Imported ${n} key(s). They decrypt existing backups; new backups use the installation's own key.`,
        );
        return 0;
      }
      case 'verify-audit': {
        const r = await verifyAuditChain(db);
        console.log(
          r.brokenAt === null
            ? `Audit chain intact (${r.entries} entries)`
            : `Audit chain BROKEN at entry ${r.brokenAt}`,
        );
        return r.brokenAt === null ? 0 : 1;
      }
      default:
        console.error('Unknown admin command. Run "walquor help".');
        return 64;
    }
  } finally {
    await db.close();
  }
}
async function openKit(file?: string): Promise<string> {
  if (!file) throw new Error('Pass the kit with --file');
  let pass = process.env.WALQUOR_KIT_PASSPHRASE ?? '';
  if (!pass) {
    process.stderr.write('Passphrase: ');
    for await (const c of process.stdin) {
      pass += c;
      if (pass.includes('\n')) break;
    }
  }
  return decryptWithPassphrase(await readFile(file), pass.trim());
}
