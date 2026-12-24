---
title: Compatibility
description: PostgreSQL versions, features and platforms.
order: 21
section: Reference
---

## PostgreSQL

| Version | Logical | Physical and PITR | Incremental | Automated tests |
|---|---|---|---|---|
| 19 | yes | yes | yes | engine, logical |
| 18 | yes | yes | yes | all suites |
| 17 | yes | yes | yes | engine, pgBackRest |
| 16 | yes | yes | not available in PostgreSQL | engine |
| 15 | yes | yes | not available in PostgreSQL | engine |
| 14 | yes | yes | not available in PostgreSQL | engine, logical |

_Engine_ means: full backup, WAL archiving, slot handling and recovery to a point in time on a real server, plus incremental chains from version 17. PostgreSQL 14 has received no fixes since November 2026. Other versions are refused with an explanation.

## Requirements of the source

- Physical backups need the replication protocol. Many managed services (Amazon RDS, Cloud SQL, Azure Database and others) do not offer it to customers. Use logical backups there.
- Physical backups and their recovery need the same processor architecture and a compatible operating system library. **Text index order depends on the C library.** The image uses glibc 2.41 (Debian 13). A cluster created on Alpine Linux (musl) or with an older glibc starts and can be read, but text indexes may be sorted differently from what the running library expects. Recovery as a dump or into another server rebuilds all indexes and is not affected. A recovered _data directory_ should be started with the same kind of image as the source, or be reindexed.
- WAL segment sizes other than 16 MB are supported in the code but not covered by tests.

## Platforms

Linux on AMD64 and ARM64. The release workflow builds both. Tests during development ran on ARM64.

## Storage

See [Storage](storage.md).
