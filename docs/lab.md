---
title: Disaster Recovery Lab
description: A public demonstration where visitors break and recover real databases.
order: 26
section: Start
---

The lab runs three PostgreSQL servers of a fictional clinic group, two S3 servers, Walquor with two workers, and simulators for Telegram and email. Visitors take a backup, write records, cause a mistake and recover the moment before it. Five more exercises break storage, network, a worker and a backup.

**[Open the public lab](https://walquor-demo.devbreak.dev)**, or run it on your own machine as described below.

Everything is executed for real. The only simulated parts are the receivers of notifications and, of course, the data.

```bash
cd deploy/lab
cp .env.example .env     # fill in random values
docker compose up -d --build
open http://localhost:8090
```

## What it does not show

All containers run on one machine. The two storages are independent servers with different software, but **not two locations**. Measured times say nothing about other hardware.

## Isolation

- Each visitor reserves one of three databases for up to 20 minutes. When the time is over, or after six minutes without activity, the database returns to its original state.
- Visitors choose from fixed steps. There is no field for addresses, SQL, paths or commands.
- Internal containers are in a network without a route to the internet or the host. Coolify adds one, see [Coolify](deployment/coolify.md#disaster-recovery-lab).
- No container has the Docker socket or host directories. A small supervisor inside the worker containers of the lab can kill the worker process. The product itself contains no such function.
- Limits exist for memory, CPU and processes, the number of sessions and requests per address, the duration of jobs and the number of kept backups.
- The optional console account is read-only and shared: visitors cannot change its password or see each other's sessions.
- One address can hold one branch of the clinic, that is one database, at a time (`LAB_SESSIONS_PER_ADDRESS`).

Run the lab on its own machine if you can, and never with real credentials.

## Check it

```bash
node scripts/lab-e2e.mjs http://localhost:8090
```

runs three visitors at the same time through all steps and exercises. A public lab allows one visitor per address: add `--one-by-one` there.
