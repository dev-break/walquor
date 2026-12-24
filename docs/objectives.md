---
title: RPO and RTO
description: How data loss and recovery time are targeted, measured and estimated.
order: 10
section: Recovery
---

**RPO** is how much data you can afford to lose. **RTO** is how long recovery may take. Set both for each server.

## Data loss (RPO)

The _estimated current RPO_ is the age of the latest moment that can provably be recovered:

- With WAL archiving: up to where stored WAL connects to a stored backup without a gap.
- Without WAL: the time of the last backup.

The age of the last backup alone would be wrong in both directions. It ignores WAL that makes later moments recoverable, and it hides an archive that is interrupted.

Moments are set back by three cycles of PostgreSQL's WAL writer (0.6 seconds by default), because an asynchronous commit can report success before it is written.

The value is an estimate because it describes what _would_ be lost if the source failed right now. It is sampled every minute. The chart shows the highest value of each 15 minutes.

## Recovery time (RTO)

The _measured_ value comes only from real restores and verifications. It is split into phases:

| Phase | Contents |
|---|---|
| Transfer | download, decryption, decompression and writing in one stream. Also shown: time spent waiting for storage |
| Integrity | `pg_verifybackup` |
| Reconstruction | `pg_combinebackup` for incremental backups |
| WAL replay | start of PostgreSQL and recovery |
| Loading | only for logical backups and restores into a server |
| Readiness | first queries against every database |

Your SQL checks are not counted.

The _expected_ time is an estimate: the median of the last seven measurements, scaled to today's database size. It appears only after something was measured.

## Shortening recovery

- More frequent full or incremental backups mean less WAL to replay.
- Faster storage, or storage closer to the worker, shortens the transfer.
- Longer chains of increments need more reconstruction and twice the disk space.

Measured results of this version are on the [results page](results.md).
