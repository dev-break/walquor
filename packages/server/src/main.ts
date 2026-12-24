#!/usr/bin/env node
import { loadConfig } from './config.ts';
import { errorInfo } from './lib/errors.ts';
import { log } from './lib/log.ts';

const [command = 'start', ...args] = process.argv.slice(2);

if (command === 'start') {
  try {
    const { startRuntime } = await import('./runtime.ts');
    const rt = await startRuntime(loadConfig());
    let stopping = false;
    const stop = (signal: string) => {
      if (stopping) return;
      stopping = true;
      log.info({ signal }, 'Shutting down');
      // Orchestrators send SIGKILL after their grace period; exit before that with whatever was handed over.
      setTimeout(() => process.exit(1), 50_000).unref();
      rt.stop().then(
        () => process.exit(0),
        (e) => (log.error({ err: errorInfo(e).message }, 'Shutdown failed'), process.exit(1)),
      );
    };
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('unhandledRejection', (e) => log.error({ err: errorInfo(e).message }, 'Unhandled rejection'));
  } catch (e) {
    log.fatal({ err: errorInfo(e).message }, 'Walquor could not start');
    process.exit(1);
  }
} else {
  const { runCli } = await import('./cli/index.ts');
  process.exitCode = await runCli([command, ...args]);
}
