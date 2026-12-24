---
title: Upgrading
description: Update safely, and go back if necessary.
order: 23
section: Operate
---

1. Read the [release notes](https://github.com/dev-break/walquor/blob/main/CHANGELOG.md).
2. Back up the metadata database: _Settings → Back up now_, or `docker compose exec walquor walquor admin backup-metadata`.
3. Change the image tag. Use exact versions such as `0.1.0`, not `latest`.
4. `docker compose pull && docker compose up -d`

Migrations run automatically and only forward. Running jobs are handed back and start again on the new version. WAL archiving resumes where it stopped.

**Order with several components:** servers first, then workers. Replace servers one at a time. During the change, old servers keep working on the new schema as long as the release notes do not say otherwise.

**Going back:** an older version does not start on a newer schema. Restore the metadata backup from step 2 into an empty database, start the old version, and run _Import_ on each storage to pick up backups made in between.

**PostgreSQL of the metadata database:** update it like any PostgreSQL. Walquor needs version 14 or newer for it. The Compose file uses 18.

**Protected servers:** after a major upgrade with `pg_upgrade`, the cluster has a new system identifier. Register it as a new instance. Backups of the old one stay available, but the retention of their policy still applies. Put backups that you want to keep longer _On hold_, or decommission the old instance and keep its backups.
