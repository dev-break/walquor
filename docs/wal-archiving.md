---
title: WAL archiving
description: How continuous archiving works, how it survives failures, and how it protects the source.
order: 4
section: Backup
---

PostgreSQL writes every change to the write-ahead log (WAL) first. A base backup plus all WAL after it can recreate any later moment.

## Four positions

| Position | Meaning |
|---|---|
| Written | the source has flushed it to its own disk |
| Received | a worker has flushed it to its local disk |
| Stored | backup storage has acknowledged it |
| Recoverable until | the source time up to which stored backups and WAL are proven complete |

Only the last two protect you. Walquor shows them separately and calculates the possible data loss from the last one.

## The replication slot moves only after storage confirmed

`pg_receivewal` can use a replication slot itself. It then tells the source that WAL is safe as soon as it is on the _receiver's_ disk. If that machine dies before the upload, the WAL is gone everywhere, and the archive has a permanent gap.

Walquor therefore runs `pg_receivewal` without a slot. It holds a separate slot named `walquor_…` and advances it only past segments that storage has acknowledged. Whatever happens to a worker, the source still has everything that is not stored.

## Quiet servers

A WAL segment is 16 MB. A quiet server may need hours to fill one. Walquor copies the unfinished segment to storage at an interval you choose (60 seconds by default) as soon as it contains something new. The interval limits the possible data loss. If nothing was written, the last stored position also covers the present moment, and Walquor records that.

## When a worker fails

Each stream belongs to one worker through a lease. If the lease is not renewed, another worker takes over and resumes at the slot position. Every takeover increases a counter that must accompany each write to the catalog. A worker that was only frozen and wakes up later is refused, and stops.

WAL object names contain the SHA-256 of their content. Two workers that briefly overlap cannot overwrite each other with different data. If two different contents ever arrive for the same position, Walquor stops and raises a critical alert, because this means that two primaries were active.

## When the server branches off

After a failover to a standby that lagged behind, or after replacing the server with an earlier recovery, the new timeline starts *before* the end of the archive. Walquor reads the timeline history and continues at the branch. The archive then contains both histories, and the recovery timeline follows the current one.

## When storage fails

WAL is uploaded to all storages of the policy at the same time. One confirmation is enough to continue. Missing copies are created as soon as the other storage works again. If no storage works, the worker keeps up to 64 segments and then stops receiving. The source keeps the rest.

## Protecting the source

A slot prevents PostgreSQL from deleting WAL. If archiving stops for a long time, the disk of the source fills up, and a full disk stops the database.

- Set `max_slot_wal_keep_size` on the source. PostgreSQL then gives up the slot before the disk is full. The result is a gap in the archive instead of an outage.
- Walquor alerts when the slot holds back more than the limit in the policy (10 GiB by default).
- Pausing an instance leaves the slot in place, and Walquor warns about it. Release the slot if the pause is long.
- Walquor never drops a working slot on its own. It replaces a slot only when PostgreSQL has already invalidated or somebody has removed it, and raises an alert.

## Gaps

If WAL was lost, Walquor records the range, raises a critical alert and shows two separate recovery windows. Times inside the gap cannot be selected. By default, a new full backup starts at once, so that a new window begins.

## PostgreSQL settings to be aware of

- `idle_replication_slot_timeout` (PostgreSQL 18+) can invalidate the slot, because Walquor does not stay attached to it. Leave it at 0, or well above the time between two WAL segments.
- `synchronous_standby_names = '*'` could select the WAL receiver as synchronous standby. List real names.
