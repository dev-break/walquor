---
title: Recovery
description: Restore to a moment in time, to another server, or as a file.
order: 8
section: Recovery
---

A recovery never changes the source server. It always happens next to it.

## Choose the moment

The timeline shows what can be recovered, calculated from the backups and WAL that storage has confirmed. Hatched areas cannot be recovered. The stretch between the last confirmed point and now is hatched as well.

- **A point in time:** all transactions committed up to this moment are included. Choose a moment just _before_ the mistake.
- **Latest possible:** everything in storage.
- **End of the chosen backup:** without further WAL.

Times are stored in UTC. The form shows your time zone and UTC side by side.

## Choose the destination

| Destination | Result | Permission |
|---|---|---|
| Isolated sandbox | temporary PostgreSQL inside the worker, without network access, deleted afterwards or kept for a while | operator |
| Portable dump | one database as a `pg_dump` file for download | admin |
| Database on a server | one database loaded into a connected server under a new name | admin |
| Data directory | the whole cluster as files, cleanly shut down, for a new server | admin |

PostgreSQL can only recover a whole cluster to a moment in time. If you want a single database, Walquor recovers the cluster in isolation and takes only that database out of it.

### Replacing an existing database

1. The target server must not be marked as protected. New servers are protected by default.
2. You must type `server/database`.
3. The data is loaded into a temporary database first.
4. The number of tables is compared with the source.
5. Connections are ended and the names are switched. The previous database stays on the server as `<name>__before_<time>`. You drop it when you no longer need it.

If anything fails before step 5, the existing database was never touched. If step 5 itself fails, the old name is restored.

Ownership and grants are not transferred, because the roles may not exist on the target server.

### Starting a data directory

The directory is on the worker, below `WALQUOR_RESTORE_DIR`. It has been recovered and shut down cleanly:

```bash
docker run -d --name restored -p 5433:5432 -v /path/to/directory:/var/lib/postgresql/18/docker postgres:18
```

The files belong to user 10001; change the owner to the user of the target server. The configuration files of the source are restored if they were inside the data directory. Debian and Ubuntu keep them elsewhere. Walquor then writes a minimal configuration that listens on localhost only.

**If the new server takes the place of the source,** give it the address that Walquor knows. It has a new timeline, and archiving continues at the point where that timeline begins. The directory contains up to 1 GB of recent WAL for this purpose. If the server has removed that WAL before Walquor connects, the timeline shows a gap, and a new full backup starts by itself.

## Which copy is used

_Automatic_ reads from the first healthy storage. If a file is missing, unreadable or damaged, the same file is read from the next storage, the damaged copy is reported and replaced later. You can also force one storage, for example in a drill.

## What a sandbox does not do

A recovered copy must not act on the outside world. Walquor starts it without TCP, archiving, logical replication workers and preloaded libraries, and with its own configuration. Scheduled jobs of extensions such as `pg_cron` do not run.

## Extensions

Workers contain PostgreSQL with its contrib extensions. A _physical_ recovery also works with other extensions, but queries that need their library fail. _Logical_ restores fail if the extension is not installed. Build an image with the packages you need:

```dockerfile
FROM ghcr.io/dev-break/walquor:0.1.0
USER root
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-18-pgvector postgresql-18-postgis-3 && rm -rf /var/lib/apt/lists/*
USER walquor
```

## From the command line

```bash
walquor timeline orders
walquor restore orders --time 2027-01-31T10:20:30Z --to artifact:shop
walquor restore orders --time 2027-01-31T10:20:30Z --to database:staging/shop_restored --source-database shop
```
