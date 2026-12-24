---
title: Several servers
description: Two or more control plane instances and remote workers with Docker.
order: 15
section: Deploy
---

`deploy/distributed/compose.yaml` shows two servers behind nginx, two workers and one metadata database.

```bash
cd deploy/distributed
cat > .env <<ENV
WALQUOR_DB_PASSWORD=$(openssl rand -hex 24)
WALQUOR_MASTER_KEY=$(openssl rand -base64 32)
WALQUOR_SETUP_TOKEN=$(openssl rand -hex 16)
ENV
docker compose up -d
```

Set up the administrator, create a pool, add a worker with _maximum uses = 2_ through the API (or use one token per worker), then:

```bash
echo "WALQUOR_WORKER_TOKEN=wqe_…" >> .env
docker compose --profile workers up -d
```

## Rules

- All servers use the same `WALQUOR_MASTER_KEY`, `WALQUOR_PUBLIC_URL` and database.
- Servers keep no state. Add or remove them at any time. Sticky sessions are not needed.
- Every server also runs the scheduler and the monitor. They coordinate through the database.
- Migrations run at startup under a lock. Servers started at the same time wait for each other.
- An older version refuses to start on a database that a newer one has already changed.
- Worker names must be unique within a pool.
- `/health/live` says that the process runs, `/health/ready` that it reaches the database. Use the second for load balancers.

## What is still a single point of failure

In this example: the metadata database, nginx, and the machine itself. For real availability, use a replicated PostgreSQL, run the servers on different machines and make the load balancer redundant. See [Architecture](../architecture.md#availability).
