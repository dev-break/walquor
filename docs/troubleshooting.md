---
title: Troubleshooting
description: Common messages and what to do.
order: 24
section: Reference
---

| Message | Cause and solution |
|---|---|
| _Connections to … are not allowed by the egress policy_ | the address is loopback, link-local or a metadata service. Use the network address of the server, or `WALQUOR_EGRESS_ALLOW` |
| *no pg_hba.conf entry for replication connection* | physical backups need a separate `replication` line, see [Connect PostgreSQL](connect-postgresql.md) |
| _Host name … cannot be resolved_ | the worker, not your browser, resolves the name. Connect both containers to one Docker network |
| _The source removed WAL that the backup still needed_ | without WAL archiving, a long backup can outlive the WAL on the source. Enable archiving or raise `wal_keep_size` |
| _The source has no complete WAL summaries_ | `summarize_wal` was turned on only recently, or summaries were removed. Take a full backup |
| _Replication slot … was invalidated_ | more WAL piled up during an interruption of archiving than `max_slot_wal_keep_size` allows. A new full backup starts automatically |
| _The server is a different PostgreSQL cluster_ | the system identifier changed, for example after `initdb` or `pg_upgrade`. Register a new instance |
| _Object … is damaged: decryption failed_ | bytes in storage have changed. If another storage has a copy, Walquor uses it and repairs this one. With only one storage, this backup is lost: take a new one. Check the storage |
| _The available private keys cannot decrypt …_ | the backup was made with another key. Import the recovery kit of the original installation |
| _This worker has no PostgreSQL N binaries_ | the image does not contain this major version |
| _The worker needs about … of temporary space_ | verification needs the size of the cluster, incremental chains twice that. Enlarge `WALQUOR_WORK_DIR` or use another pool |
| _database locale is incompatible with operating system_ | a custom image without locale data. The official image contains all glibc locales |
| _Secret was encrypted with an unknown master key_ | `WALQUOR_MASTER_KEY` changed. Put the old one into `WALQUOR_MASTER_KEYS_PREVIOUS` |
| _Jobs are waiting for a worker_ | no worker of the pool is online, or it is draining |
| _Missing request header x-walquor-request_ | a script uses a browser session. Use an API token |

## The setup token was lost

It is replaced at every start while no user exists: `docker compose restart walquor`, then read the log. If you have set `WALQUOR_SETUP_TOKEN`, as the guides for Coolify, several servers and Kubernetes do, that value is the token and the log does not show it.

## Forgotten password

`docker compose exec walquor walquor admin reset-password you@example.com`

## The disk of a source is filling up

1. Check _Held back on the source_ on the instance page.
2. Fix storage or workers if possible. The slot then moves on and PostgreSQL removes the WAL.
3. In an emergency, drop the slot on the source. **This ends continuous recovery until the next full backup:**

   ```sql
   SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name LIKE 'walquor_%' AND NOT active;
   CHECKPOINT;
   ```

   This drops all inactive slots of Walquor on this server. If a second installation of Walquor uses the server, drop your slot by its full name instead.

## Reporting a problem

Include the version, the request or job ID and the job log. Secrets are removed from logs, but read them before you publish them.
