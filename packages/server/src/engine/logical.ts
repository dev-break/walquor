import { JobError } from '../lib/errors.ts';
import { run, start } from '../lib/proc.ts';
import { pgBin } from '../pg/binaries.ts';
import type { ObjectStore } from '../storage/types.ts';
import { failWith, guarded, type StoredArtifact, storeStream } from './pipeline.ts';

export interface DumpOptions {
  major: number;
  env: Record<string, string>;
  database: string;
  store: ObjectStore;
  key: string;
  recipients: string[];
  compressionLevel: number;
  expectedBytes?: number;
  signal: AbortSignal;
  onProgress?: (bytes: number) => void;
}

/** pg_dump custom format, readable by the stock pg_restore. */
export async function dumpDatabase(o: DumpOptions): Promise<StoredArtifact> {
  const args = [
    '-F',
    'c',
    '--no-password',
    ...(o.major >= 16
      ? [`--compress=zstd:${o.compressionLevel}`]
      : [`--compress=${Math.min(9, o.compressionLevel)}`]),
  ];
  const p = start(pgBin(o.major, 'pg_dump'), args, {
    env: { ...o.env, PGDATABASE: o.database },
    signal: o.signal,
  });
  try {
    return await storeStream(guarded(p), {
      store: o.store,
      key: o.key,
      recipients: o.recipients,
      compress: null,
      expectedBytes: o.expectedBytes,
      signal: o.signal,
      onBytes: o.onProgress,
    });
  } catch (e) {
    return failWith(p, e);
  }
}

/** Roles, memberships and tablespace definitions. Password hashes are included only when the role may read them. */
export async function dumpGlobals(major: number, env: Record<string, string>, signal: AbortSignal) {
  const bin = pgBin(major, 'pg_dumpall');
  const base = ['--globals-only', '--no-password'];
  try {
    return { sql: await run(bin, base, { env, signal }), passwords: true };
  } catch (e) {
    if (signal.aborted) throw e;
    return { sql: await run(bin, [...base, '--no-role-passwords'], { env, signal }), passwords: false };
  }
}

export interface RestoreDumpOptions {
  major: number;
  env: Record<string, string>;
  database: string;
  file: string;
  jobs: number;
  signal: AbortSignal;
  /** Restore into someone else's server: ownership and grants of roles that do not exist there are skipped. */
  noOwner?: boolean;
}
export async function restoreDump(o: RestoreDumpOptions) {
  const args = ['--no-password', '--exit-on-error', '-d', o.database, '-j', String(o.jobs)];
  if (o.noOwner) args.push('--no-owner', '--no-privileges');
  await run(pgBin(o.major, 'pg_restore'), [...args, o.file], {
    env: { ...o.env, PGDATABASE: undefined as any },
    signal: o.signal,
  });
}

/** Object counts from the dump's table of contents, compared with the restored database during verification. */
export async function dumpContents(major: number, file: string, signal: AbortSignal) {
  const toc = await run(pgBin(major, 'pg_restore'), ['--list', file], { signal });
  const count = (re: RegExp) => toc.split('\n').filter((l) => !l.startsWith(';') && re.test(l)).length;
  if (!toc.includes('Archive created at'))
    throw new JobError('integrity_error', 'The dump has no readable table of contents', { retryable: false });
  return {
    tables: count(/^\d+; \d+ \d+ TABLE (?!DATA)/),
    tableData: count(/ TABLE DATA /),
    indexes: count(/ INDEX /),
    functions: count(/ FUNCTION /),
  };
}
