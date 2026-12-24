import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { formatBytes, formatDuration, sleep, trimEndOf } from '../lib/util.ts';
import { VERSION } from '../version.ts';
import { adminCommand } from './admin.ts';

const HELP = `walquor ${VERSION} – PostgreSQL backup and proven recovery

Usage: walquor <command> [options]

Server
  start                                   Run the role set in WALQUOR_ROLE (all, server, worker)
  healthcheck                             Exit 0 if the local server is ready

Client (uses the HTTP API with an API token)
  login --url URL --token TOKEN --org ORG Save connection settings in ~/.config/walquor/cli.json
  status                                  Protection state of every instance
  instances | policies | storages         List configuration
  backups [--instance NAME]               List backups
  backup NAME [--policy P] [--type T]     Start a backup and follow it (--no-wait to return at once)
  verify BACKUP_ID [--storage S]          Prove a backup by restoring it
  timeline NAME                           Recoverable time ranges
  restore NAME [--time ISO | --lsn LSN]   Recover into a new environment
          --to sandbox [--keep MINUTES]
          --to directory:NAME
          --to artifact:DATABASE
          --to database:INSTANCE/DATABASE --source-database DB
  download BACKUP_ID [--artifact A] [-o FILE]   Download and check the SHA-256
  jobs | job ID | cancel ID               Follow operations
  Add --json to print the raw API response.

Administration (needs the server's environment: database URL and master key)
  admin reset-password EMAIL              Print a new temporary password
  admin rotate-master-key                 Re-encrypt stored credentials with WALQUOR_MASTER_KEY
  admin backup-metadata                   Back up the metadata database now
  admin restore-metadata --file DUMP      Load a decrypted metadata dump into an empty database
  admin open-kit --file KIT               Decrypt a recovery kit (passphrase from stdin)
  admin import-keys --file KIT --org ORG  Add the private keys of a recovery kit to this installation
  admin verify-audit                      Check the audit hash chain
`;

const CONFIG = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'walquor/cli.json');
interface Client {
  url: string;
  token: string;
  org: string;
}
async function client(): Promise<Client> {
  const file = await readFile(CONFIG, 'utf8')
    .then(JSON.parse)
    .catch(() => ({}));
  const c = {
    url: process.env.WALQUOR_URL ?? file.url,
    token: process.env.WALQUOR_TOKEN ?? file.token,
    org: process.env.WALQUOR_ORG ?? file.org,
  };
  if (!c.url || !c.token || !c.org)
    throw new Error('Not signed in. Run "walquor login" or set WALQUOR_URL, WALQUOR_TOKEN and WALQUOR_ORG');
  return c;
}
async function api<T = any>(c: Client, method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${c.url}/api/v1/orgs/${encodeURIComponent(c.org)}${path}`, {
    method,
    headers: { authorization: `Bearer ${c.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json().catch(() => null);
  if (!r.ok)
    throw new Error([j?.error?.message ?? `HTTP ${r.status}`, j?.error?.hint].filter(Boolean).join('\n'));
  return j;
}
const table = (rows: Record<string, unknown>[]) => {
  if (!rows.length) return console.log('Nothing to show.');
  const cols = Object.keys(rows[0]!);
  const w = cols.map((k) => Math.max(k.length, ...rows.map((r) => String(r[k] ?? '–').length)));
  const line = (v: string[]) =>
    console.log(
      v
        .map((x, i) => x.padEnd(w[i]!))
        .join('  ')
        .trimEnd(),
    );
  line(cols.map((k) => k.toUpperCase()));
  for (const r of rows) line(cols.map((k) => String(r[k] ?? '–')));
};
const time = (t?: string | null) => (t ? t.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : null);
async function byName(c: Client, kind: 'instances' | 'policies' | 'storages', name: string) {
  const list = await api<any[]>(c, 'GET', `/${kind}`);
  const hit = list.find((x) => x.id === name || x.name === name);
  if (!hit) throw new Error(`No ${kind.replace(/ies$/, 'y').replace(/s$/, '')} named "${name}"`);
  return hit;
}
/** Prints the job log while it grows; the exit code reflects the outcome. */
async function follow(c: Client, id: string): Promise<number> {
  let after = 0;
  while (true) {
    const j = await api(c, 'GET', `/jobs/${id}?after=${after}`);
    for (const e of j.events) {
      after = e.id;
      console.log(`${time(e.at)}  ${e.level === 'info' ? ' ' : e.level === 'warn' ? '!' : 'x'} ${e.message}`);
    }
    if (['succeeded', 'failed', 'cancelled'].includes(j.status)) {
      if (j.result?.report) {
        const r = j.result.report;
        console.log(
          `\n${r.ok ? 'Recovery proven' : 'Recovery check FAILED'} in ${formatDuration(r.timings.totalSeconds)}`,
        );
        for (const k of r.checks) console.log(`  ${k.passed ? 'ok  ' : 'FAIL'}  ${k.name}: ${k.detail}`);
        return r.ok ? 0 : 1;
      }
      console.log(`Job ${j.status}`);
      return j.status === 'succeeded' ? 0 : 1;
    }
    await sleep(1000);
  }
}

export async function runCli(argv: string[]): Promise<number> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: Object.fromEntries([
      ...[
        'url',
        'token',
        'org',
        'instance',
        'policy',
        'type',
        'storage',
        'time',
        'lsn',
        'to',
        'keep',
        'backup',
        'source-database',
        'artifact',
        'file',
        'confirm',
      ].map((k) => [k, { type: 'string' as const }]),
      ['output', { type: 'string' as const, short: 'o' }],
      ...['json', 'no-wait', 'help', 'overwrite'].map((k) => [k, { type: 'boolean' as const }]),
    ]) as any,
  }) as { values: Record<string, any>; positionals: string[] };
  const [cmd, a1] = positionals;
  if (o.help || !cmd || cmd === 'help') return (console.log(HELP), 0);
  if (cmd === 'version') return (console.log(VERSION), 0);
  try {
    if (cmd === 'healthcheck') {
      if (process.env.WALQUOR_ROLE === 'worker') {
        const dir =
          process.env.WALQUOR_WORK_DIR ?? `${process.env.WALQUOR_DATA_DIR ?? '/var/lib/walquor'}/work`;
        return Date.now() - Number(await readFile(join(dir, 'alive'), 'utf8')) < 60_000 ? 0 : 1;
      }
      const r = await fetch(`http://127.0.0.1:${process.env.WALQUOR_PORT || 8080}/health/ready`, {
        signal: AbortSignal.timeout(4000),
      });
      return r.ok ? 0 : 1;
    }
    if (cmd === 'admin') return await adminCommand(positionals.slice(1), o);
    if (cmd === 'login') {
      if (!o.url || !o.token || !o.org) throw new Error('login needs --url, --token and --org');
      const c = { url: trimEndOf(o.url, '/'), token: o.token, org: o.org };
      await api(c, 'GET', '/instances');
      await mkdir(dirname(CONFIG), { recursive: true, mode: 0o700 });
      await writeFile(CONFIG, JSON.stringify(c, null, 2), { mode: 0o600 });
      await chmod(CONFIG, 0o600);
      return (console.log(`Signed in to ${c.url} (${c.org})`), 0);
    }
    const c = await client();
    const out = (data: any, rows: () => Record<string, unknown>[]) =>
      o.json ? console.log(JSON.stringify(data, null, 2)) : table(rows());
    const need = (what: string) => {
      if (!a1) throw new Error(`${cmd} needs ${what}`);
      return a1;
    };
    switch (cmd) {
      case 'status':
      case 'instances': {
        const l = await api<any[]>(c, 'GET', '/instances');
        out(l, () =>
          l.map((i) => ({
            name: i.name,
            state: i.protection.state,
            postgres: i.server_version_num ? Math.floor(i.server_version_num / 10000) : null,
            recoverable_until: time(i.protection.objectives.rpo.recoverableAt),
            rpo:
              i.protection.objectives.rpo.estimatedSeconds === null
                ? null
                : `${formatDuration(i.protection.objectives.rpo.estimatedSeconds)} / ${formatDuration(i.rpo_target_seconds)}`,
            last_verified: time(i.protection.lastVerified?.verified_at),
            notes: i.protection.reasons.join('; ') || null,
          })),
        );
        return cmd === 'status' && l.some((i) => ['at_risk', 'unprotected'].includes(i.protection.state))
          ? 2
          : 0;
      }
      case 'policies': {
        const l = await api<any[]>(c, 'GET', '/policies');
        return (
          out(l, () =>
            l.map((p) => ({
              name: p.name,
              mode: p.mode,
              enabled: p.enabled,
              full: p.spec.schedule.full,
              incr: p.spec.schedule.incr,
              wal: p.spec.wal.enabled,
              assigned: p.assignments.map((a: any) => a.name).join(', '),
            })),
          ),
          0
        );
      }
      case 'storages': {
        const l = await api<any[]>(c, 'GET', '/storages');
        return (
          out(l, () =>
            l.map((s) => ({
              name: s.name,
              kind: s.kind,
              status: s.status,
              backups: s.backups,
              used: formatBytes(s.backup_bytes + s.wal_bytes),
              error: s.last_error,
            })),
          ),
          0
        );
      }
      case 'backups': {
        const i = o.instance ? await byName(c, 'instances', o.instance) : null;
        const l = await api<any[]>(c, 'GET', `/backups${i ? `?instance=${i.id}` : ''}`);
        return (
          out(l, () =>
            l.map((b) => ({
              id: b.id,
              instance: b.instance,
              type: `${b.mode}/${b.type}`,
              status: b.status,
              verified: b.verification,
              at: time(b.consistent_at ?? b.started_at),
              size: formatBytes(b.stored_bytes),
              copies: b.copies.map((x: any) => `${x.storage}:${x.status}`).join(' '),
            })),
          ),
          0
        );
      }
      case 'backup': {
        const i = await byName(c, 'instances', need('an instance name'));
        const p = o.policy ? await byName(c, 'policies', o.policy) : i.policies[0];
        if (!p) throw new Error('No policy is assigned to this instance');
        const { jobId } = await api(c, 'POST', `/instances/${i.id}/backups`, {
          policyId: p.id,
          type: o.type ?? 'full',
        });
        return o['no-wait'] ? (console.log(jobId), 0) : follow(c, jobId);
      }
      case 'verify': {
        const st = o.storage ? (await byName(c, 'storages', o.storage)).id : null;
        const { jobId } = await api(c, 'POST', `/backups/${need('a backup id')}/verify`, { storageId: st });
        return o['no-wait'] ? (console.log(jobId), 0) : follow(c, jobId);
      }
      case 'timeline': {
        const i = await byName(c, 'instances', need('an instance name'));
        const t = await api(c, 'GET', `/instances/${i.id}/timeline`);
        return (
          out(t, () =>
            t.windows.map((w: any) => ({
              from: time(w.from),
              to: time(w.to),
              timeline: w.timeline,
              backups: w.backupIds.length,
            })),
          ),
          0
        );
      }
      case 'restore': {
        const i = await byName(c, 'instances', need('an instance name'));
        const [kind, rest = ''] = String(o.to ?? 'sandbox').split(/:(.*)/s);
        let target: any;
        if (kind === 'sandbox') target = { kind, keepMinutes: Number(o.keep ?? 0) };
        else if (kind === 'directory') target = { kind, name: rest };
        else if (kind === 'artifact') target = { kind, database: rest };
        else if (kind === 'database') {
          const [inst, database] = rest.split('/');
          target = {
            kind,
            instanceId: (await byName(c, 'instances', inst ?? '')).id,
            database,
            sourceDatabase: o['source-database'] ?? database,
            overwrite: Boolean(o.overwrite),
            confirm: o.confirm,
          };
        } else throw new Error(`Unknown target "${o.to}"`);
        const recovery = o.time
          ? { type: 'time', value: new Date(o.time).toISOString() }
          : o.lsn
            ? { type: 'lsn', value: o.lsn }
            : { type: 'latest' };
        const r = await api(c, 'POST', `/instances/${i.id}/restores`, {
          recovery,
          target,
          backupId: o.backup ?? null,
          storageId: o.storage ? (await byName(c, 'storages', o.storage)).id : null,
        });
        return o['no-wait'] ? (console.log(r.jobId), 0) : follow(c, r.jobId);
      }
      case 'download': {
        const id = need('a backup id');
        const r = await fetch(
          `${c.url}/api/v1/orgs/${c.org}/backups/${id}/download?artifact=${encodeURIComponent(o.artifact ?? 'base')}`,
          { headers: { authorization: `Bearer ${c.token}` } },
        );
        if (!r.ok || !r.body)
          throw new Error(((await r.json().catch(() => null)) as any)?.error?.message ?? `HTTP ${r.status}`);
        const file =
          o.output ?? /filename="(.+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? 'backup.bin';
        const h = createHash('sha256');
        await pipeline(
          Readable.fromWeb(r.body as any),
          new Transform({ transform: (d, _e, cb) => (h.update(d), cb(null, d)) }),
          createWriteStream(`${file}.partial`, { mode: 0o600 }),
        );
        if (h.digest('hex') !== r.headers.get('x-walquor-sha256'))
          throw new Error(`Checksum mismatch; the incomplete file is ${file}.partial`);
        await rename(`${file}.partial`, file);
        return (console.log(`${file}  sha256 ${r.headers.get('x-walquor-sha256')}`), 0);
      }
      case 'jobs': {
        const l = await api<any[]>(c, 'GET', '/jobs?limit=40');
        return (
          out(l, () =>
            l.map((j) => ({
              id: j.id,
              type: j.type,
              instance: j.instance,
              status: j.status,
              stage: j.stage,
              worker: j.worker,
              created: time(j.created_at),
              error: j.error_message?.slice(0, 80),
            })),
          ),
          0
        );
      }
      case 'job':
        return follow(c, need('a job id'));
      case 'cancel':
        return (console.log((await api(c, 'POST', `/jobs/${need('a job id')}/cancel`, {})).status), 0);
      default:
        console.error(`Unknown command "${cmd}". Run "walquor help".`);
        return 64;
    }
  } catch (e: any) {
    console.error(`Error: ${e.message}`);
    return 1;
  }
}
