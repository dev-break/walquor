import type { Config } from '../config.ts';
import type { SecretBox } from '../crypto/secrets.ts';
import type { Db } from '../db/pool.ts';

/** Shared dependencies of the control plane. */
export interface Services {
  db: Db;
  box: SecretBox;
  config: Config;
}
