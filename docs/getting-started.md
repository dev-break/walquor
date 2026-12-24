---
title: Getting started
description: From an empty server to the first verified backup.
order: 1
section: Start
---

You need Docker with Compose and a PostgreSQL 14–19 server that the Walquor container can reach.

## Install

```bash
git clone https://github.com/dev-break/walquor.git && cd walquor
cp .env.example .env
echo "WALQUOR_DB_PASSWORD=$(openssl rand -hex 24)" >> .env
docker compose up -d
docker compose logs walquor | grep -A2 "setup token"
```

Open <http://localhost:8080/setup>, enter the setup token and create the first administrator. The token is printed only while no user exists, so nobody who merely finds the page can take over the installation.

The page is reachable only from the same machine until you put a reverse proxy with HTTPS in front of it. See [Docker](deployment/docker.md) and [Coolify](deployment/coolify.md).

## The first verified backup

The overview page guides you through these steps.

1. **Add storage.** An S3-compatible bucket, or a directory below `/backups`. Two storages in different places are better than one.
2. **Connect PostgreSQL.** Create a role for Walquor and enter its password:

   ```sql
   CREATE ROLE walquor LOGIN REPLICATION PASSWORD '…';
   GRANT pg_read_all_data, pg_monitor TO walquor;
   ```

   Walquor reads the version, databases and settings. It changes nothing. The **Requirements** tab lists what is missing for each backup mode, with the statements to run.
3. **Create a policy.** Choose _Physical_ with continuous WAL for recovery to any moment, or _Logical_ for simple dumps of single databases.
4. **Back up now** on the instance page.
5. **Verify** the backup. A worker restores it into an isolated PostgreSQL and checks it. Only then is the backup marked as verified.
6. **Save the recovery kit** under _Encryption_ and keep it away from this server. Without it, encrypted backups are worthless if the server is lost.

## Next

- [Connect PostgreSQL](connect-postgresql.md) in detail
- [Choose a backup mode](backup-modes.md)
- [Recover data](recovery.md)
- [Prepare for the loss of the Walquor server](disaster-recovery.md)
