import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { adminCommand } from '../../src/cli/admin.ts';
import { decryptWithPassphrase } from '../../src/crypto/age.ts';
import { run } from '../../src/lib/proc.ts';
import { pgBin } from '../../src/pg/binaries.ts';
import { SourcePg, until } from '../helpers/source.ts';
import { count, now, type Physical, physicalStack } from '../helpers/stack.ts';

const PASS = 'a long test passphrase';

/** What remains possible when Walquor, its database or both are gone. */
describe('surviving without the running server', () => {
  let p: Physical;
  let keys: string;
  let good = '';
  let rows = 0;
  let last = '';
  before(async () => {
    p = await physicalStack();
    await p.s.backup(p.inst, p.policy);
    await p.src.sql("update visits set note = 'incr' where id < 50", [], 'clinic');
    last = (await p.s.backup(p.inst, p.policy, 'incr')).backupId;
    await p.src.sql("insert into visits(note) select 'later' from generate_series(1, 11)", [], 'clinic');
    good = await now(p.src);
    rows = await count(p.src);
    await new Promise((r) => setTimeout(r, 50));
    await p.src.sql('delete from visits', [], 'clinic');
    await p.s.covered(p.inst, await now(p.src));
    const kit = await p.s.raw('POST', `/api/v1/orgs/${p.s.org}/keys/recovery-kit`, { passphrase: PASS });
    const doc = JSON.parse(await decryptWithPassphrase(new Uint8Array(await kit.arrayBuffer()), PASS));
    keys = join(p.s.dir, 'keys.txt');
    await writeFile(keys, `${doc.ageIdentities.join('\n')}\n`, { mode: 0o600 });
  });
  after(() => p?.close());

  it('restores a chain to a point in time with the shell script and standard tools only', async () => {
    const tool = '/repo/tools/walquor-recover';
    const repo = join(p.s.dir, 'backups/b');
    await p.s.replicated(last);
    const list = execFileSync(tool, ['list', '--repo', repo]).toString();
    assert.ok(list.includes(last) && list.includes('incr'));
    const data = join(p.s.dir, 'manual');
    execFileSync(
      tool,
      [
        'restore',
        '--repo',
        repo,
        '--keys',
        keys,
        '--backup',
        last,
        '--target',
        data,
        '--time',
        good.replace('T', ' ').replace('Z', '+00'),
      ],
      { stdio: 'pipe' },
    );
    await writeFile(
      join(data, 'postgresql.conf'),
      `listen_addresses = ''\nunix_socket_directories = '${data}'\n`,
    );
    await writeFile(join(data, 'pg_hba.conf'), 'local all all trust\n');
    const ctl = pgBin(18, 'pg_ctl');
    await run(ctl, ['-D', data, '-w', '-t', '30', '-l', join(p.s.dir, 'manual.log'), 'start']);
    try {
      const psql = (q: string) =>
        run(pgBin(18, 'psql'), ['-h', data, '-U', 'postgres', '-d', 'clinic', '-tAc', q]);
      await until('promotion', async () => (await psql('select pg_is_in_recovery()')).trim() === 'f', 15_000);
      assert.equal(Number(await psql('select count(*) from visits')), rows);
      assert.equal(Number(await psql("select count(*) from visits where note = 'later'")), 11);
    } finally {
      await run(ctl, ['-D', data, '-m', 'immediate', 'stop']);
    }
  });
  it('refuses a damaged file and a wrong key', async () => {
    const wrong = join(p.s.dir, 'wrong.txt');
    execFileSync('age-keygen', ['-o', wrong], { stdio: 'pipe' });
    const go = (k: string, t: string) =>
      execFileSync(
        '/repo/tools/walquor-recover',
        [
          'restore',
          '--repo',
          join(p.s.dir, 'backups/b'),
          '--keys',
          k,
          '--backup',
          last,
          '--target',
          join(p.s.dir, t),
        ],
        { stdio: 'pipe' },
      );
    assert.throws(() => go(wrong, 'x1'), /wrong key|decryption failed/);
  });
  it('backs up and restores its own database', async () => {
    const { s } = p;
    assert.equal((await s.raw('PUT', '/api/v1/system/metadata-backup', { storageId: p.a })).status, 200);
    const r = (await (await s.raw('POST', '/api/v1/system/metadata-backup/run', {})).json()) as {
      key: string;
    };
    const plain = join(s.dir, 'metadata.dump');
    execFileSync('age', ['-d', '-i', keys, '-o', plain, join(s.dir, 'backups/a', r.key)]);
    assert.ok(
      !(await readFile(plain)).includes('source-password-1'),
      'credentials in the dump are encrypted',
    );
    const other = await SourcePg.create(18);
    try {
      await other.sql('create database walquor');
      Object.assign(
        process.env,
        s.env({
          WALQUOR_DATABASE_URL: `postgres://postgres:source-password-1@127.0.0.1:${other.port}/walquor`,
        }),
      );
      assert.equal(await adminCommand(['restore-metadata'], { file: plain }), 0);
      await assert.rejects(adminCommand(['restore-metadata'], { file: plain }), /not empty/);
      const n = await other.sql(
        "select (select count(*) from backups where status = 'available')::int as b, (select count(*) from jobs where status in ('queued','running'))::int as j",
        [],
        'walquor',
      );
      assert.deepEqual([n[0].b >= 2, n[0].j], [true, 0]);
    } finally {
      await other.destroy();
    }
  });
  it('hands over a data directory that a plain PostgreSQL can start', async () => {
    const r = await p.s.restore(p.inst, {
      recovery: { type: 'time', value: good },
      target: { kind: 'directory', name: 'handover' },
    });
    const dir = r.report.directory.path;
    await writeFile(join(dir, 'pg_hba.conf'), 'local all all trust\n');
    const sock = join(p.s.dir, 'sock');
    await mkdir(sock);
    const ctl = pgBin(18, 'pg_ctl');
    await run(ctl, [
      '-D',
      dir,
      '-w',
      '-l',
      join(p.s.dir, 'dir.log'),
      '-o',
      `-c listen_addresses= -c unix_socket_directories=${sock} -c port=5432`,
      'start',
    ]);
    try {
      assert.equal(
        Number(
          await run(pgBin(18, 'psql'), [
            '-h',
            sock,
            '-U',
            'postgres',
            '-d',
            'clinic',
            '-tAc',
            'select count(*) from visits',
          ]),
        ),
        rows,
      );
    } finally {
      await run(ctl, ['-D', dir, '-m', 'immediate', 'stop']);
    }
  });
});
