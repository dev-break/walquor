import { existsSync, readdirSync } from 'node:fs';
import { JobError } from '../lib/errors.ts';

let root = '/usr/lib/postgresql';
export const setPgBinRoot = (r: string) => {
  root = r;
};
export const majorOf = (versionNum: number) => Math.floor(versionNum / 10000);
export const installedMajors = (): number[] =>
  existsSync(root)
    ? readdirSync(root)
        .map(Number)
        .filter((n) => Number.isInteger(n) && existsSync(`${root}/${n}/bin/postgres`))
        .sort((a, b) => a - b)
    : [];

/** Tools always match the server's major version: physical formats and dump compatibility depend on it. */
export function pgBin(major: number, tool: string): string {
  const path = `${root}/${major}/bin/${tool}`;
  if (!existsSync(path))
    throw new JobError(
      'pg_version_unsupported',
      `This worker has no PostgreSQL ${major} binaries (${tool})`,
      {
        retryable: false,
        hint: `Installed major versions: ${installedMajors().join(', ') || 'none'}. Assign the instance to a pool whose workers include PostgreSQL ${major}.`,
      },
    );
  return path;
}
