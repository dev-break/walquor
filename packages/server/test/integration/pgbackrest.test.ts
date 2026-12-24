import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SourcePg, until } from '../helpers/source.ts';
import { count, now, Stack, seed } from '../helpers/stack.ts';

/** The database host has pgBackRest installed and archives WAL with archive-push into two independent repositories. */
describe('pgBackRest engine', () => {
  let s: Stack;
  let src: SourcePg;
  let inst: string;
  let policy: string;
  const cipher = 'integration-test-cipher-pass';
  before(async () => {
    s = await Stack.create();
    const conf = join(s.dir, 'host.conf');
    src = await SourcePg.create(17, {
      archive_mode: 'on',
      archive_command: `pgbackrest --config=${conf} --stanza=main archive-push %p`,
      archive_timeout: '2',
    });
    const [a, b] = [await s.addStorage('a'), await s.addStorage('b')];
    inst = await s.addInstance('enterprise', src, {
      pgbackrest: {
        stanza: 'main',
        pgPath: join(src.dir, 'data'),
        hostType: 'local',
        pgPort: src.port,
        pgUser: 'postgres',
        socketPath: src.dir,
        cipherPass: cipher,
        retentionFull: 2,
      },
    });
    for (const d of ['log', 'lock', 'spool']) await mkdir(join(s.dir, 'host', d), { recursive: true });
    const repo = (n: number, st: string) =>
      `repo${n}-path=${s.dir}/backups/${st}/walquor/pgbackrest/${inst}\nrepo${n}-cipher-type=aes-256-cbc\nrepo${n}-cipher-pass=${cipher}\n`;
    await writeFile(
      conf,
      `[global]\n${repo(1, 'a')}${repo(2, 'b')}log-path=${s.dir}/host/log\nlock-path=${s.dir}/host/lock\nspool-path=${s.dir}/host/spool\n[main]\npg1-path=${src.dir}/data\npg1-port=${src.port}\npg1-socket-path=${src.dir}\npg1-user=postgres\n`,
    );
    await seed(src);
    policy = await s.addPolicy('Enterprise', 'pgbackrest', [a, b], [inst], { parallelJobs: 2 });
  });
  after(async () => {
    await s?.destroy();
    await src?.destroy();
  });
  it('takes full and incremental backups in both repositories', async () => {
    const full = await s.ok(
      (await s.api('POST', `/instances/${inst}/backups`, { policyId: policy })).jobId,
      29_000,
    );
    assert.equal(Object.keys(full.result.labels).length, 2);
    await src.sql("insert into visits(note) values ('i')", [], 'clinic');
    assert.equal((await s.backup(inst, policy, 'incr')).type, 'incr');
  });
  it('recovers to a point in time from either repository', async () => {
    await src.sql("insert into visits(note) values ('keep')", [], 'clinic');
    const t = await now(src);
    const rows = await count(src);
    await src.sql('delete from visits', [], 'clinic');
    await src.sql('select pg_switch_wal()');
    await until(
      'archived',
      async () =>
        (await src.sql('select last_archived_time > $1::timestamptz as ok from pg_stat_archiver', [t]))[0].ok,
      15_000,
    );
    for (const st of await s.api('GET', '/storages')) {
      const r = await s.restore(inst, {
        storageId: st.id,
        recovery: { type: 'time', value: t },
        target: { kind: 'sandbox' },
        checks: [
          {
            name: 'rows',
            database: 'clinic',
            sql: 'select count(*) from visits',
            expect: { op: 'eq', value: rows },
          },
        ],
      });
      assert.ok(r.report.ok, JSON.stringify(r.report.checks));
      assert.deepEqual(r.report.storageNames, [st.name]);
    }
  });
});
