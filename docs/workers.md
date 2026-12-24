---
title: Workers and pools
description: Run workers in other networks, isolate them and scale them.
order: 11
section: Operate
---

Workers move and check data. Servers only plan and record. With `WALQUOR_ROLE=all`, one process does both.

## Remote workers

A remote worker runs where the database is. It opens HTTPS connections _to_ Walquor. No inbound port is needed, and the control plane never needs access to your database network.

1. _Workers → Create pool_, for example `almaty-dc1`.
2. _Add worker_ (owners only) shows a command with a one-time token.
3. Assign instances to the pool.

The worker exchanges the token for its own credential and stores it in its volume. A server certificate from a private CA is accepted if you mount it and set `NODE_EXTRA_CA_CERTS`.

## What a worker can see

- only jobs of its own pool
- for each job only the credentials that this job needs, and only while the job is assigned to it
- no private encryption key for backups, copies or cleanup. Restores, verifications and imports do need it

Revoking a worker takes effect with its next request. It also cancels all open enrollment tokens of the pool. Credentials that it received earlier may still be known to whoever controls that machine: change the database password and the storage key if you suspect misuse.

Organizations can create their own pools. The shared pool `default` serves all organizations. **If organizations do not trust each other, give each one its own pool on its own machine**, because sandboxes start PostgreSQL on restored data under the same user as the worker.

Work without a particular server, such as the check of a new storage, goes to a pool that your servers use. Before the first server is registered, it goes to any pool with an active worker.

## Typical pools

- one per data centre or private network
- a pool with large disks for verification and restores
- a pool for a single customer

## Draining and updates

_Drain_ lets a worker finish its work without taking new jobs. When a worker is stopped normally, it hands running jobs and WAL streams back at once, and another worker continues. Jobs start again from the beginning. This does not count as a failed attempt.

## Sizing

| Setting | Default | Meaning |
|---|---|---|
| `WALQUOR_WORKER_CONCURRENCY` | 2 | backups, restores and verifications at the same time |
| `WALQUOR_WORKER_WAL_STREAMS` | 16 | servers whose WAL one worker receives |
| `WALQUOR_WORK_DIR` | in the data volume | temporary data of restores and WAL |

Backups need no temporary disk space. Verification needs the size of the cluster. WAL streams need up to 1 GiB each while storage is unavailable.
