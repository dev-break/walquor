---
title: Policies, schedules and retention
description: What is backed up, when, and how long it is kept.
order: 5
section: Backup
---

A policy connects servers or groups of servers with storage, a schedule and retention rules.

## Schedules

Full, incremental, differential (pgBackRest) and verification runs have separate schedules. Presets cover the usual cases. Any five-field cron expression works. Times follow the time zone of the policy, including daylight saving time.

- Any number of schedulers may run. A due run is created once, enforced by a unique key in the database.
- After an outage, only the most recent missed run is made up for, not every one of them.
- A maintenance window delays runs until it opens.
- Two backups of the same server never run at the same time. A limit per policy bounds how many servers are backed up at once.
- A failed run is repeated with increasing delay. The alert is sent at the first failure, not after the last attempt.

## Limiting the load on the source

| Setting | Effect |
|---|---|
| Bandwidth limit | passed to `pg_basebackup --max-rate` |
| Checkpoint: spread | the backup waits for a gentle checkpoint instead of forcing one |
| Compression threads and level | CPU of the worker, not of the source |
| Backups at the same time | total load of the policy |

The bandwidth limit applies to physical backups. `pg_dump` has no such option.

## Retention

Each storage has its own rules. They can be combined, and a backup is kept if at least one rule selects it:

- the last N backups
- one per day, week or month for N periods
- everything within N days
- **continuous recovery for N days**: any moment in this period stays recoverable

Without rules everything is kept.

### What is never removed

- the newest backup and the newest _verified_ backup
- backups on hold
- backups that a running or waiting restore, verification or copy needs
- parents of incremental backups that are kept
- backups that another storage of the policy has not received yet, because this may be the only copy

For continuous recovery over N days, a base backup from _before_ the period is needed, together with all WAL since. Walquor keeps both. WAL older than that is removed, unless a backup of another policy in the same storage, or another storage, still needs it.

The **Cleanup** tab of an instance shows what would be kept or removed and why, without changing anything. Cleanup runs every six hours and on request. Every deletion is recorded in the audit log.

### What deletion really means

| Storage | After deletion |
|---|---|
| Directory, bucket without versioning | the object is gone |
| Versioned bucket | the object is hidden, older versions remain until a lifecycle rule or the option _Remove all object versions_ deletes them |
| Object Lock | the storage refuses until the period ends. Walquor does not try to bypass the lock and reports the copy as _Kept by lock_ |

The database pages of Walquor and the retirement report show these cases separately. Copies outside Walquor, such as storage snapshots, are unknown to it.
