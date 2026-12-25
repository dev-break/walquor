# Release notes

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org). Before 1.0, minor versions may contain incompatible changes. They are marked.

## 0.1.1 (2026-12-25)

**Version 0.1.0 can restore too little data and still report success.** This affects physical backups that are restored to a moment in time. Update to 0.1.1, and repeat such restores if you made them with 0.1.0 and rely on the result.

It happens when the number of WAL segments since the server was created gains a digit between the backup and the newest stored WAL, for example from 9 to 10 or from 999 to 1000. The restored database then has the state of the backup, without later transactions. The stored backups and WAL are complete and need no repair. Restores to the latest state are not affected.

- Fixed: the WAL files of a restore are read in the right order
- New check: a restore to a moment in time fails if PostgreSQL has not read all WAL up to that moment
- Fixed: a cancelled restore or a lost connection to the storage no longer marks good copies as damaged
- Fixed: a failed copy of a WAL file on the worker, for example on a full disk, stops the restore

## 0.1.0 (2026-12-24)

First public version. It has not been used in production yet. Run it next to your existing backups, not instead of them.

- Logical backups with `pg_dump`, physical backups with `pg_basebackup`, incremental backups on PostgreSQL 17 and newer
- Continuous WAL archiving. The replication slot moves only after storage has confirmed
- Point-in-time recovery to a sandbox, a data directory, a database on another server or a portable dump
- Verification by real test restores, with SQL checks and measured recovery time
- pgBackRest as an engine for large systems
- S3-compatible storage and directories, replication between storages, detection and repair of damaged copies, Object Lock
- Encryption with age, offline recovery keys, a recovery kit, and a script that restores without Walquor
- Several servers and remote workers with leases and fencing
- Roles, organizations, API tokens, single sign-on, audit log with hash chain
- Alerts by Telegram, email and webhook, Prometheus metrics
- Console, HTTP API, command line, Helm chart, Disaster Recovery Lab

Known limitations are listed in the [documentation](https://github.com/dev-break/walquor/blob/main/docs/limitations.md).
