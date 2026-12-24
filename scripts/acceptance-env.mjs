// The password of the acceptance environment: random, created once, read by Docker Compose from the same file.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = 'deploy/acceptance/.env';
if (!existsSync(file))
  writeFileSync(file, `ACCEPT_PASSWORD=${randomBytes(16).toString('hex')}\n`, { mode: 0o600 });
export const password = /^ACCEPT_PASSWORD=(\w+)$/m.exec(readFileSync(file, 'utf8'))[1];
/** Address of a database on branch server n. */
export const branchUrl = (n, db) => `postgres://postgres:${password}@127.0.0.1:${25430 + n}/${db}`;
