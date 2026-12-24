---
title: Architecture
description: Components, data paths, and how concurrent work stays correct.
order: 12
section: Operate
---

```text
             browser · CLI · API clients
                        │ HTTPS
              ┌─────────▼──────────┐        ┌──────────────────────┐
              │ server (1…n)       │◄──────►│ metadata PostgreSQL  │
              │ API · UI · planner │  SQL   │ catalog, queue, locks│
              └─────────▲──────────┘        └──────────────────────┘
                        │ HTTPS, opened by the worker; metadata only
       ┌────────────────┴───────────────┐
┌──────┴───────┐                 ┌──────┴───────┐
│ worker pool A│                 │ worker pool B│
└──┬────────┬──┘                 └──┬────────┬──┘
   │ SQL,   │ S3 or files           │        │      backup data never passes
   │ repl.  │ (encrypted)           │        │      through the server
┌──▼───┐ ┌──▼──────┐             ┌──▼───┐ ┌──▼──────┐
│ PG 1 │ │storage 1│             │ PG 2 │ │storage 2│
└──────┘ └─────────┘             └──────┘ └─────────┘
```

One image contains everything. `WALQUOR_ROLE` selects `all`, `server` or `worker`.

The one exception to the data path: **browser and API downloads** are read from storage and decrypted by the server.

## Why only PostgreSQL

The metadata database also carries the queue, the locks and the schedules. Row locks, unique indexes and transactions give the guarantees needed here, and the state of a job changes in the same transaction as its result. Redis or a message broker would add a second system that has to be kept consistent, monitored and backed up. The queue handles a few jobs per second at most, which is far from any limit.

## Delivery guarantees

Jobs are delivered **at least once**. Walquor does not claim exactly-once execution. It makes repetition harmless:

| Problem | Mechanism |
|---|---|
| Two schedulers see the same due run | unique key made of schedule and due time |
| Two workers want the same job | claims are serialized in the database |
| Conflicting work on one server | unique index: one _running_ job per conflict key |
| A worker dies | the lease expires, the job is given out again |
| A worker was only frozen and continues | every claim increments a fencing token. Writes with an old token are rejected. The worker also stops itself when it cannot renew its lease in time |
| A repeated backup meets remains of the first try | every attempt has its own backup ID and its own object names |
| Cleanup and restore at the same time | both take the same lock per instance. A backup is either reserved by the restore or already marked for deletion |
| A crash during cleanup | deletions are stored as a list and continue where they stopped |

A missing heartbeat does not prove that a worker has stopped. No step relies on that assumption. The final step of a restore into a server checks the token again immediately before the names are switched. Between this check and the switch, a very small window remains, because the target server knows nothing about Walquor's tokens.

## Backups

```text
pg_basebackup → capture manifest → SHA-256 → zstd → age → SHA-256 → multipart upload
```

End of stream is passed on only after the producing process has exited successfully. A crashed `pg_basebackup` therefore never looks like a short but complete backup. `backup.json` is written last. Without it, nothing in the directory counts as a backup.

## WAL

See [WAL archiving](wal-archiving.md). The state of a stream is one row with an owner, a lease and an epoch.

## Recovery

Before a recovery starts, the exact list of objects is fixed. The backups are reserved. PostgreSQL asks for WAL files through a small `restore_command`. The worker downloads, decrypts and verifies them ahead of time and keeps only a window on disk. This way, recovery over many days of WAL does not need space for all of it.

If the requested time lies after the last transaction, PostgreSQL reports an error, although the state is exactly the requested one. Walquor recognises this case. It accepts it only if stored WAL provably covers the requested time.

## Availability

Servers and workers can be replicated and replaced while running. **This alone does not make the installation highly available.** You also need:

- a replicated metadata PostgreSQL with automatic failover
- backup storage that is itself redundant, or two storages
- a load balancer that is not a single point of failure

If the control plane is down, running jobs stop when their lease ends, and no new backups start. WAL stays on the sources, protected by the slots.

## Repository

| Path | Contents |
|---|---|
| `packages/server/src/domain` | pure rules: WAL coverage, retention, schedules, compatibility |
| `packages/server/src/engine` | backup, WAL, restore and sandbox, without any knowledge of the catalog |
| `packages/server/src/control` | catalog, queue, scheduler, monitor, gateway for workers |
| `packages/server/src/worker` | job execution |
| `packages/server/src/api`, `cli` | HTTP API and command line |
| `apps/web`, `apps/site`, `apps/lab` | console, website, Disaster Recovery Lab |
