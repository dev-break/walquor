import { randomBytes } from 'node:crypto';
import { BRANCHES, cfg, sleep } from './config.ts';
import { type BranchKey, corrupt, killWorker, setLink, sql } from './infra.ts';
import { counts, resetBranch } from './seed.ts';
import { api, state, waitJob } from './walquor.ts';

export interface LogLine {
  at: string;
  level: string;
  text: string;
}
export interface Session {
  id: string;
  branch: BranchKey;
  address: string;
  marker: string;
  startedAt: number;
  expiresAt: number;
  lastSeen: number;
  busy: string | null;
  log: LogLine[];
  done: Record<string, any>;
  error: { step: string; message: string } | null;
}
const sessions = new Map<string, Session>();
const resetting = new Set<BranchKey>();
/** Exercises that disturb shared parts (storage, workers) run one at a time across all visitors. */
let shared: string | null = null;

export const freeBranches = () =>
  BRANCHES.map((b) => ({
    key: b.key,
    name: b.name,
    free: !resetting.has(b.key) && ![...sessions.values()].some((s) => s.branch === b.key),
  }));
export function open(branch: BranchKey, address: string): Session {
  if ([...sessions.values()].filter((s) => s.address === address).length >= cfg.sessionsPerAddress)
    throw Object.assign(new Error('You already have a branch. End that session first'), { statusCode: 409 });
  if (!freeBranches().find((b) => b.key === branch)?.free)
    throw Object.assign(new Error('Another visitor is using this branch'), { statusCode: 409 });
  const now = Date.now();
  const s: Session = {
    id: randomBytes(18).toString('base64url'),
    branch,
    address,
    marker: `s${randomBytes(4).toString('hex')}`,
    startedAt: now,
    expiresAt: now + cfg.sessionMinutes * 60_000,
    lastSeen: now,
    busy: null,
    log: [],
    done: {},
    error: null,
  };
  sessions.set(s.id, s);
  return s;
}
export function get(id: string): Session {
  const s = sessions.get(id);
  if (!s) throw Object.assign(new Error('This session has ended'), { statusCode: 404 });
  s.lastSeen = Date.now();
  return s;
}
export async function close(s: Session) {
  sessions.delete(s.id);
  resetting.add(s.branch);
  try {
    await setLink(s.branch, true);
    for (let i = 0; ; i++) {
      try {
        await resetBranch(s.branch);
        break;
      } catch (e) {
        if (i > 5) throw e;
        await sleep(2000);
      }
    }
  } catch (e: any) {
    console.error(`Reset of ${s.branch} failed: ${e.message}`);
  } finally {
    resetting.delete(s.branch);
  }
}
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values())
    if (!s.busy && (now > s.expiresAt || now - s.lastSeen > cfg.idleMinutes * 60_000)) void close(s);
}, 10_000).unref();
export const closeAll = () => Promise.all([...sessions.values()].map(close));

const instance = (s: Session) => state.instances[s.branch]!;
const ms = (t: string) => Date.parse(t);
type Step = (s: Session, log: (text: string, level?: string) => void, input: any) => Promise<any>;
const follow = (log: (t: string, l?: string) => void) => (e: { level: string; message: string }) =>
  log(e.message, e.level);
async function covered(s: Session, at: string, log: (t: string) => void) {
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    const t = await api('GET', `/instances/${instance(s)}/timeline`);
    if (t.latestRecoverable && t.latestRecoverable >= at) return t.latestRecoverable as string;
    log(
      `Storage has confirmed WAL up to ${t.latestRecoverable?.slice(11, 19) ?? 'nothing yet'}, waiting for ${at.slice(11, 19)} UTC`,
    );
    await sleep(2500);
  }
  throw new Error('The WAL did not reach storage in time');
}
async function backup(
  s: Session,
  log: (t: string, l?: string) => void,
  policyId = state.policy,
  type = 'full',
) {
  const { jobId } = await api('POST', `/instances/${instance(s)}/backups`, { policyId, type });
  const j = await waitJob(jobId, follow(log));
  return { ...j, jobId };
}
const need = (s: Session, step: string, text: string) => {
  if (!s.done[step]) throw Object.assign(new Error(text), { statusCode: 409 });
  return s.done[step];
};

/** The guided recovery. Every step performs the real operation and returns what was observed. */
export const steps: Record<string, Step> = {
  async backup(s, log) {
    const j = await backup(s, log);
    if (j.status !== 'succeeded') throw new Error(j.error_message);
    return {
      backupId: j.result.backupId,
      storedBytes: j.result.storedBytes,
      sourceBytes: j.result.sourceBytes,
      seconds: (ms(j.finished_at) - ms(j.started_at)) / 1000,
      at: j.finished_at,
    };
  },
  async control(s, log) {
    need(s, 'backup', 'Take a backup first');
    log('INSERT 10 control appointments');
    const rows = await sql(
      s.branch,
      `insert into appointments(patient_id, starts_at, reason, note, marker) select 1 + (random() * 7999)::int, now() + interval '3 days', 'Control record', 'Written after the backup', $1 from generate_series(1, 10) returning id`,
      [`${s.marker}-control`],
    );
    await sleep(400);
    const c = await counts(s.branch, s.marker);
    log(`${c.total} appointments, ${c.control} of them control records`);
    return {
      inserted: rows.length,
      total: c.total,
      control: c.control,
      at: c.at.toISOString(),
      firstId: Number(rows[0]!.id),
    };
  },
  async wal(s, log) {
    const c = need(s, 'control', 'Insert the control records first');
    const at = await covered(s, c.at, log);
    const w = (await api('GET', `/instances/${instance(s)}`)).protection.wal;
    log(`Position ${w.durableLsn} is stored; worker ${w.worker} is streaming`);
    return { recoverableUntil: at, durableLsn: w.durableLsn, worker: w.worker };
  },
  async mistake(s, log, input) {
    need(s, 'wal', 'Wait until the WAL is stored');
    const kind = input.kind === 'update' ? 'update' : 'delete';
    await sleep(1200); // leaves a visible distance between the last good moment and the mistake
    const before = (await sql(s.branch, 'select clock_timestamp() as t'))[0]!.t as Date;
    if (kind === 'delete') {
      log(
        "DELETE FROM appointments WHERE created_at > now() - interval '600 days'  -- the condition was meant to be the other way round",
        'warn',
      );
      await sql(s.branch, "delete from appointments where created_at > now() - interval '600 days'");
    } else {
      log("UPDATE appointments SET note = ''  -- the WHERE clause was forgotten", 'warn');
      await sql(s.branch, "update appointments set note = ''");
    }
    const mid = (await sql(s.branch, 'select clock_timestamp() as t'))[0]!.t as Date;
    await sql(
      s.branch,
      "insert into appointments(patient_id, starts_at, reason, note, marker) select 1 + (random() * 7999)::int, now(), 'Late record', 'Written after the mistake', $1 from generate_series(1, 5)",
      [`${s.marker}-late`],
    );
    const c = await counts(s.branch, s.marker);
    const empty = (await sql(s.branch, "select count(*)::int as n from appointments where note = ''"))[0]!.n;
    log(
      `Now: ${c.total} appointments, ${c.control} control records, ${empty} empty notes, ${c.late} written after the mistake`,
      'error',
    );
    await covered(s, c.at.toISOString(), log);
    return {
      kind,
      before: before.toISOString(),
      committed: mid.toISOString(),
      total: c.total,
      control: c.control,
      emptyNotes: empty,
      late: c.late,
      at: c.at.toISOString(),
    };
  },
  async recover(s, log, input) {
    const m = need(s, 'mistake', 'Cause the mistake first');
    const good = need(s, 'control', '');
    const b = need(s, 'backup', '');
    const at = new Date(input.at);
    if (Number.isNaN(at.getTime()) || at.getTime() < ms(b.at) || at.toISOString() > m.at)
      throw Object.assign(new Error('Choose a time between the backup and now'), { statusCode: 422 });
    const iso = at.toISOString();
    log(`Requested point: ${iso}`);
    const m1 = `${s.marker}-control`;
    const m2 = `${s.marker}-late`;
    const q = (name: string, text: string, value: number) => ({
      name,
      database: 'clinic',
      sql: text,
      expect: { op: 'eq', value },
    });
    const { jobId, restoreId } = await api('POST', `/instances/${instance(s)}/restores`, {
      recovery: { type: 'time', value: iso },
      target: { kind: 'sandbox', keepMinutes: 0 },
      checks: [
        q('All 10 control records are back', `select count(*) from appointments where marker = '${m1}'`, 10),
        q('The full number of appointments', 'select count(*) from appointments', good.total),
        q('No empty notes', "select count(*) from appointments where note = ''", 0),
        q(
          'Nothing written after the chosen moment',
          `select count(*) from appointments where marker = '${m2}' or created_at > '${iso}'`,
          0,
        ),
      ],
    });
    const j = await waitJob(jobId, follow(log));
    const live = await counts(s.branch, s.marker);
    if (!j.result?.report) throw new Error(j.error_message);
    return {
      restoreId,
      requested: iso,
      report: j.result.report,
      live: { total: live.total, control: live.control, late: live.late },
      beforeMistake: iso <= m.before,
    };
  },
};

/** Failure exercises. Each one breaks something real and shows how Walquor reacts. */
export const faults: Record<string, { shared: boolean; run: Step }> = {
  storage: {
    shared: true,
    async run(s, log) {
      log('Cutting the network to storage A', 'warn');
      await setLink('storage-a', false);
      try {
        const j = await backup(s, log);
        if (j.status !== 'succeeded') throw new Error(j.error_message);
        const t = (await sql(s.branch, 'select clock_timestamp() as t'))[0]!.t.toISOString();
        const until = await covered(s, t, log);
        log('Reconnecting storage A');
        await setLink('storage-a', true);
        await api('POST', `/storages/${state.storages['storage-a']}/check`);
        let copies: any[] = [];
        for (let i = 0; i < 40; i++) {
          copies = (await api('GET', `/backups/${j.result.backupId}`)).copies.filter(
            (c: any) => c.status === 'available',
          );
          if (copies.length === 2) break;
          await sleep(1500);
        }
        return {
          summary: `The backup went to storage B and WAL kept flowing (recoverable until ${until.slice(11, 19)} UTC). After the reconnection the missing copy was created on storage A: ${copies.length} of 2 copies exist.`,
          ok: copies.length === 2,
        };
      } finally {
        await setLink('storage-a', true);
      }
    },
  },
  database: {
    shared: false,
    async run(s, log) {
      log('Cutting the network between Walquor and the branch database', 'warn');
      await setLink(s.branch, false);
      const t0 = Date.now();
      try {
        const j = await backup(s, log);
        const { messages } = await import('./infra.ts');
        const name = BRANCHES.find((b) => b.key === s.branch)!.name;
        let alert = '';
        while (!alert && Date.now() - t0 < 60_000) {
          alert =
            (await messages()).telegram.find(
              (m) => m.startsWith('[PROBLEM]') && m.includes(`Backup failed for ${name}`),
            ) ?? '';
          if (!alert) await sleep(800);
        }
        const secs = Math.round((Date.now() - t0) / 1000);
        return {
          ok: j.status === 'failed' && Boolean(alert),
          summary: `The backup failed as it should: ${j.error_message} The Telegram message arrived ${secs} seconds after the backup was requested.`,
        };
      } finally {
        await setLink(s.branch, true);
        log('Network restored');
        const j = await backup(s, log);
        log(
          j.status === 'succeeded'
            ? 'The next backup succeeded; the alert resolves by itself'
            : `The next backup: ${j.status}`,
        );
      }
    },
  },
  crash: {
    shared: true,
    async run(s, log) {
      const { jobId } = await api('POST', `/instances/${instance(s)}/backups`, {
        policyId: state.slowPolicy,
        type: 'full',
      });
      let j: any;
      for (let i = 0; i < 60; i++) {
        j = await api('GET', `/jobs/${jobId}`);
        if (j.stage === 'copy') break;
        await sleep(400);
      }
      const victim = j.worker as string;
      log(`${victim} is copying data. Killing it with SIGKILL`, 'warn');
      await killWorker(victim);
      const r = await waitJob(jobId, follow(log));
      return {
        ok: r.status === 'succeeded' && r.attempt > 1,
        summary: `${victim} died without a word. Its lease expired, the job was taken over by ${r.worker === victim ? `${r.worker} after its restart` : r.worker} and finished on attempt ${r.attempt}. The half-written backup of the first attempt never became visible.`,
      };
    },
  },
  corruption: {
    shared: false,
    async run(s, log) {
      const id = need(s, 'backup', 'Take a backup in the guided scenario first').backupId;
      let b: any;
      for (let i = 0; i < 40; i++) {
        b = await api('GET', `/backups/${id}`);
        if (b.copies.filter((c: any) => c.status === 'available').length === 2) break;
        await sleep(1500);
      }
      const hit = await corrupt('storage-a', b.manifest.artifacts.base.key);
      log(
        `Inverted 64 bytes at offset ${hit.offset} of ${hit.size} in storage A. The object's size did not change`,
        'warn',
      );
      const v = await api('POST', `/backups/${id}/verify`, { storageId: state.storages['storage-a'] });
      const j = await waitJob(v.jobId, follow(log));
      if (j.status !== 'failed') throw new Error('The damage was not detected');
      log('Damage detected. Restoring the same backup with automatic storage selection');
      const r = await api('POST', `/instances/${instance(s)}/restores`, {
        backupId: id,
        recovery: { type: 'immediate' },
        target: { kind: 'sandbox' },
      });
      const ok = await waitJob(r.jobId, follow(log));
      let repaired = false;
      for (let i = 0; i < 40 && !repaired; i++) {
        repaired = (await api('GET', `/backups/${id}`)).copies.every((c: any) => c.status === 'available');
        if (!repaired) await sleep(1500);
      }
      return {
        ok: ok.result?.report?.ok === true && repaired,
        summary: `The test restore refused the damaged copy (${j.error_message}). The recovery then succeeded from ${ok.result?.report?.storageNames?.join(', ')}, and the damaged copy was ${repaired ? 'replaced by an intact one' : 'queued for repair'}.`,
      };
    },
  },
  verify: {
    shared: false,
    async run(s, log) {
      const id = need(s, 'backup', 'Take a backup in the guided scenario first').backupId;
      const v = await api('POST', `/backups/${id}/verify`, {});
      const j = await waitJob(v.jobId, follow(log));
      const r = j.result?.report;
      return {
        ok: r?.ok === true,
        summary: r
          ? `The backup was restored into an isolated PostgreSQL and passed ${r.checks.length} checks in ${r.timings.totalSeconds} seconds. It is now marked as verified for ${r.storageNames.join(', ')}.`
          : j.error_message,
        report: r,
      };
    },
  },
};

export function run(s: Session, name: string, fn: Step, input: any, isShared: boolean) {
  if (s.busy) throw Object.assign(new Error('Wait until the current step has finished'), { statusCode: 409 });
  if (isShared && shared)
    throw Object.assign(
      new Error(
        'Another visitor is running an exercise on the shared storage or workers. Try again in a minute',
      ),
      { statusCode: 409 },
    );
  if (Object.keys(s.done).length > 0 && s.log.length > 4000)
    throw Object.assign(new Error('This session reached its limit. Start a new one'), { statusCode: 429 });
  s.busy = name;
  s.error = null;
  if (isShared) shared = s.id;
  s.log.push({ at: new Date().toISOString(), level: 'step', text: name });
  const log = (text: string, level = 'info') =>
    void s.log.push({ at: new Date().toISOString(), level, text });
  void fn(s, log, input ?? {})
    .then((r) => {
      s.done[name] = r;
    })
    .catch((e) => {
      s.error = { step: name, message: e.message };
      log(e.message, 'error');
    })
    .finally(() => {
      s.busy = null;
      s.lastSeen = Date.now();
      if (shared === s.id) shared = null;
    });
}
