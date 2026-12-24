import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import pg from 'pg';
import { type Proc, run, start } from '../../src/lib/proc.ts';
import { sleep } from '../../src/lib/util.ts';
import { pgBin } from '../../src/pg/binaries.ts';
import type { PgTarget } from '../../src/pg/connect.ts';

export const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });

/** A real PostgreSQL server used as the protected database. */
export class SourcePg {
  proc?: Proc;
  readonly major: number;
  readonly dir: string;
  readonly port: number;
  constructor(major: number, dir: string, port: number) {
    this.major = major;
    this.dir = dir;
    this.port = port;
  }
  static async create(major: number, conf: Record<string, string> = {}, port?: number) {
    const dir = await mkdtemp('/tmp/src-');
    const s = new SourcePg(major, dir, port ?? (await freePort()));
    const pw = join(dir, 'pw');
    await writeFile(pw, 'source-password-1\n');
    await run(pgBin(major, 'initdb'), [
      '-D',
      join(dir, 'data'),
      '-U',
      'postgres',
      '--pwfile',
      pw,
      '--auth=scram-sha-256',
      '-E',
      'UTF8',
      `--locale=${process.env.TEST_LOCALE ?? 'en_US.utf8'}`,
      '--no-sync',
      '-k',
    ]);
    const c = {
      listen_addresses: '127.0.0.1',
      port: String(s.port),
      unix_socket_directories: dir,
      wal_level: 'replica',
      max_wal_senders: '10',
      max_replication_slots: '10',
      fsync: 'off',
      shared_buffers: '64MB',
      ...(major >= 17 ? { summarize_wal: 'on' } : {}),
      ...conf,
    };
    await writeFile(
      join(dir, 'data/postgresql.conf'),
      Object.entries(c)
        .map(([k, v]) => `${k} = '${v}'`)
        .join('\n'),
    );
    await writeFile(
      join(dir, 'data/pg_hba.conf'),
      'host all all 127.0.0.1/32 scram-sha-256\nhost replication all 127.0.0.1/32 scram-sha-256\nlocal all all trust\n',
    );
    await s.start();
    return s;
  }
  async start() {
    this.proc = start(pgBin(this.major, 'postgres'), ['-D', join(this.dir, 'data')]);
    this.proc.stdout.resume();
    for (let i = 0; i < 200; i++) {
      try {
        await this.sql('select 1');
        return;
      } catch {
        await sleep(50);
      }
    }
    throw new Error(`source did not start: ${this.proc.stderr()}`);
  }
  async stop(sig: NodeJS.Signals = 'SIGINT') {
    this.proc?.child.kill(sig);
    await this.proc?.done.catch(() => {});
  }
  async destroy() {
    await this.stop('SIGQUIT');
    await rm(this.dir, { recursive: true, force: true });
  }
  get target(): PgTarget {
    return {
      host: '127.0.0.1',
      port: this.port,
      user: 'postgres',
      password: 'source-password-1',
      dbname: 'postgres',
      sslmode: 'prefer',
    };
  }
  async sql(text: string, params: unknown[] = [], database = 'postgres') {
    const c = new pg.Client({
      host: '127.0.0.1',
      port: this.port,
      user: 'postgres',
      password: 'source-password-1',
      database,
    });
    c.on('error', () => {});
    await c.connect();
    try {
      return (await c.query(text, params)).rows;
    } finally {
      await c.end();
    }
  }
}
export const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 30_000) => {
  const begin = Date.now();
  const end = begin + ms;
  while (Date.now() < end) {
    if (await fn()) {
      if (Date.now() - begin > 2000)
        console.log(`# waited ${((Date.now() - begin) / 1000).toFixed(1)} s for ${what}`);
      return;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
};
