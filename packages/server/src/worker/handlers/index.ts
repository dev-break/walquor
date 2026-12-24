import type { JobType } from '../../domain/spec.ts';
import type { JobRun } from '../runner.ts';
import { backup } from './backup.ts';
import {
  cleanup,
  importRepository,
  inspectInstance,
  probeStorage,
  releaseSlot,
  replicate,
  replicateWal,
} from './maintenance.ts';
import { restore } from './restore.ts';

export const handlers: Record<JobType, (r: JobRun) => Promise<unknown>> = {
  backup,
  verify: restore,
  restore,
  replicate,
  'replicate-wal': replicateWal,
  cleanup,
  inspect: inspectInstance,
  'probe-storage': probeStorage,
  import: importRepository,
  'release-slot': releaseSlot,
};
