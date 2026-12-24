import { type Config, ensureDirs } from './config.ts';
import { Gateway } from './control/gateway.ts';
import { Monitor } from './control/monitor.ts';
import { ensureDefaults } from './control/orgs.ts';
import { Scheduler } from './control/scheduler.ts';
import type { Services } from './control/services.ts';
import { loadSecretBox } from './crypto/secrets.ts';
import { migrate } from './db/migrate.ts';
import { Db } from './db/pool.ts';
import { log } from './lib/log.ts';
import { configureEgress } from './lib/net.ts';
import { sleep } from './lib/util.ts';
import { setPgBinRoot } from './pg/binaries.ts';
import { VERSION } from './version.ts';
import { localApi } from './worker/local.ts';
import { connectRemote } from './worker/remote.ts';
import { Worker } from './worker/runner.ts';

export interface Runtime {
  services: Services | null;
  gateway: Gateway | null;
  url: string | null;
  stop(): Promise<void>;
}

/** Starts the configured role. Everything stateful lives in the metadata database, so any number of servers may run. */
export async function startRuntime(config: Config): Promise<Runtime> {
  ensureDirs(config);
  configureEgress(config.egressAllow, config.egressDeny);
  setPgBinRoot(config.pgBinRoot);
  const stopping = new AbortController();
  if (config.role === 'worker') {
    const worker = new Worker(config, await connectRemote(config, stopping.signal));
    await worker.start();
    return { services: null, gateway: null, url: null, stop: () => (stopping.abort(), worker.stop()) };
  }
  const db = new Db(config.databaseUrl);
  for (let i = 0; ; i++) {
    try {
      await db.query('select 1');
      break;
    } catch (e: any) {
      if (i >= 30) throw new Error(`Metadata database is not reachable: ${e.message}`);
      log.warn({ err: e.message }, 'Waiting for the metadata database');
      await sleep(2000);
    }
  }
  await migrate(db);
  const services: Services = { db, box: loadSecretBox(config), config };
  await ensureDefaults(services);
  const gateway = new Gateway(services);
  const { buildApp } = await import('./api/app.ts');
  const app = await buildApp(services, gateway);
  const url = await app.listen({ host: config.host, port: config.port });
  const scheduler = new Scheduler(services);
  const monitor = new Monitor(services);
  scheduler.start();
  monitor.start();
  let worker: Worker | null = null;
  if (config.role === 'all') {
    const id = await gateway.registerEmbedded({
      name: config.worker.name,
      version: VERSION,
      capabilities: Worker.capabilities(),
    });
    worker = new Worker(config, localApi(gateway, id));
    await worker.start();
  }
  log.info({ role: config.role, version: VERSION, url }, 'Walquor is ready');
  return {
    services,
    gateway,
    url,
    async stop() {
      // Stop accepting requests first, then hand back work, then release shared resources.
      await app.close();
      await scheduler.stop();
      await worker?.stop();
      await monitor.stop();
      await db.close();
    },
  };
}
