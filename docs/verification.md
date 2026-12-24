---
title: Verification
description: What a test restore proves, and what it does not.
order: 9
section: Recovery
---

A backup job that ended without an error proves only that. Walquor calls a backup _verified_ after it was restored and checked.

## What happens

1. The worker reads every object from **one chosen storage**.
2. It compares the SHA-256 of the stored bytes and decrypts them. age detects any change.
3. `pg_verifybackup` checks every file against PostgreSQL's own manifest.
4. For incremental backups, the chain is combined into a full backup.
5. PostgreSQL of the same major version starts on the data and replays all available WAL. The position it reached is compared with the end of the stored WAL, because PostgreSQL stops silently at the first record it cannot read.
6. The system identifier is compared with the source.
7. The catalogs of every database are read.
8. Your own SQL checks run.
9. The report is saved, PostgreSQL is stopped and all files are deleted.

The result applies to the storage that was read and to all backups of the chain. Scheduled verifications alternate between storages, so that each copy is proven over time.

## Your own checks

PostgreSQL can start perfectly on data that is a week too old. Define what must be true, on the **Recovery checks** tab:

| Check | Query | Expected |
|---|---|---|
| Recent orders exist | `select count(*) from orders where created_at > now() - interval '2 days'` | > 0 |
| No orphans | `select count(*) from items i left join orders o on o.id = i.order_id where o.id is null` | = 0 |

Checks run as a role that can read everything but is not a superuser, in a read-only transaction with a two-minute limit, one statement each. They cannot write files or run programs.

## Schedule

Weekly is a reasonable start. Verification needs temporary disk space on the worker: about 1.1 times the cluster size, or 2.1 times for incremental chains. Use a separate [worker pool](workers.md) if this disturbs backups.

## What it does not prove

- That the data was correct when it was backed up. Checksums and SQL checks find some problems, not all.
- That your applications work with it.
- That _you_ know what to do. Practise with the [runbook](disaster-recovery.md).
- That another machine is as fast. The measured time is that of this worker, this storage and this network.
