# Release notes

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org). Before 1.0, minor versions may contain incompatible changes. They are marked.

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
