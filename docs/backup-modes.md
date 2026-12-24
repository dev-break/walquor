---
title: Backup modes
description: Logical, physical and pgBackRest compared.
order: 3
section: Backup
---

| | Logical | Physical | pgBackRest |
|---|---|---|---|
| Tool | `pg_dump` | `pg_basebackup`, `pg_receivewal` | pgBackRest 2.60 |
| Unit | single database | whole cluster | whole cluster |
| Software on the database host | none | none | pgBackRest |
| Recover to any moment | no | yes, with WAL archiving | yes |
| Incremental | no | PostgreSQL 17 and newer | yes, plus differential |
| Move to a newer major version | yes | no | no |
| Tablespaces | contents only | not supported | supported |
| Parallel copy from the source | no | no, one stream | yes |
| Good for | small databases, single databases, migrations | most servers | multi-terabyte clusters |

Many installations use two policies: physical with WAL for recovery, logical once a week as a portable copy.

## Logical

One `pg_dump` in custom format per database, plus roles and grants from `pg_dumpall --globals-only`. Each dump is consistent in itself. Dumps of different databases start one after another and do not show the same moment.

A logical backup returns the state at the start of the dump. It can never return a later moment. Walquor says so instead of offering a time picker.

## Physical

`pg_basebackup` streams the cluster over the replication protocol. The stream is compressed with zstd, encrypted with age and uploaded in parts. Nothing is written to a local disk on the way. Memory use is limited to four upload parts of 8 to 64 MB, and more only for objects above 500 GB.

- **The WAL needed for consistency is part of every backup.** Each backup can be restored on its own, even if the WAL archive is lost.
- **Incremental backups** use the native mechanism of PostgreSQL 17+. PostgreSQL itself decides which blocks changed. Before a restore, `pg_combinebackup` builds a full backup from the chain. Versions before 17 have no such mechanism, and Walquor does not offer it for them.
- **WAL archiving** makes every moment between backups recoverable. See [WAL archiving](wal-archiving.md).

Limits: only the default tablespaces, and one data stream per backup. If a cluster is so large that one stream does not finish in your backup window, use pgBackRest.

## pgBackRest

pgBackRest and WAL-G were both considered. pgBackRest was chosen because it backs up in parallel, writes to several independent repositories, restores deltas, verifies page checksums, can be controlled from another host over TLS, and is packaged for every supported version in the PostgreSQL repositories.

**This mode is not agentless.** On the database host you need:

1. The same pgBackRest version as in the Walquor image (`docker run --rm --entrypoint pgbackrest IMAGE version`).
2. A configuration with the same repositories and cipher passphrase that Walquor uses. The repository path is `<storage>/walquor/pgbackrest/<instance id>`.
3. `archive_mode = on` and `archive_command = 'pgbackrest --stanza=main archive-push %p'`.
4. The pgBackRest TLS server, so that workers can start backups:

   ```ini
   # /etc/pgbackrest/pgbackrest.conf
   [global]
   repo1-type=s3
   repo1-path=/walquor/pgbackrest/<instance id>
   repo1-s3-bucket=…
   repo1-s3-endpoint=…
   repo1-s3-region=…
   repo1-s3-key=…
   repo1-s3-key-secret=…
   repo1-cipher-type=aes-256-cbc
   repo1-cipher-pass=…
   tls-server-address=*
   tls-server-ca-file=/etc/pgbackrest/ca.crt
   tls-server-cert-file=/etc/pgbackrest/server.crt
   tls-server-key-file=/etc/pgbackrest/server.key
   tls-server-auth=walquor-worker=main

   [main]
   pg1-path=/var/lib/postgresql/17/main
   ```

   Run `pgbackrest server` as a service. The name in `tls-server-auth` is the common name of the worker's client certificate.

pgBackRest reaches S3 only over HTTPS. It expires old backups itself, with the limits set on the instance. Walquor's retention rules do not apply. Walquor reports the end of the last backup as the recoverable point, although pgBackRest may be able to go further: Walquor does not claim what it has not checked.

The integration tests cover full and incremental backups to two repositories and point-in-time recovery from each, with the worker on the database host. The TLS mode is implemented but **not covered by automated tests yet**.
