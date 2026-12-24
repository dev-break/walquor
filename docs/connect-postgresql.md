---
title: Connect PostgreSQL
description: Roles, permissions, network access and server settings.
order: 2
section: Start
---

## Role

| Purpose | Needed |
|---|---|
| Logical backup | `CONNECT` on the databases and membership in `pg_read_all_data` |
| Physical backup, WAL archiving | `REPLICATION` attribute |
| WAL monitoring, detection of WAL still on disk after a failover | membership in `pg_monitor` |
| Restoring a database _into_ this server | `CREATEDB` |

```sql
CREATE ROLE walquor LOGIN REPLICATION PASSWORD '…';
GRANT pg_read_all_data, pg_monitor TO walquor;
```

Superuser rights are not needed. A role without superuser rights cannot read password hashes, so logical backups then contain roles without passwords.

## Network access

Workers open the connection, so `pg_hba.conf` must admit the address of the worker. Replication connections need their own line:

```text
# TYPE    DATABASE      USER      ADDRESS        METHOD
hostssl   all           walquor   10.0.0.0/24    scram-sha-256
hostssl   replication   walquor   10.0.0.0/24    scram-sha-256
```

Reload with `SELECT pg_reload_conf();`.

Walquor refuses loopback, link-local and cloud metadata addresses, because a web application that connects to arbitrary addresses is a way into internal networks. An operator can allow an address with `WALQUOR_EGRESS_ALLOW`, or forbid more with `WALQUOR_EGRESS_DENY`.

### PostgreSQL in another Compose project or Coolify

Containers reach each other only on a shared network. Connect the Walquor container to the network of the database and use the database's service or container name as host:

```bash
docker network connect <database-network> walquor-walquor-1
```

## TLS

| Mode | Encrypted | Protects against an impostor |
|---|---|---|
| Verify certificate and host name | yes | yes |
| Verify certificate | yes | if you control the CA |
| Encrypt without verification | yes | no |
| Encrypt if the server supports it | if the server offers it | no |

Use the first mode in production and paste your CA certificate if it is not publicly trusted.

## Server settings for physical backups

| Setting | Value | Restart | Why |
|---|---|---|---|
| `wal_level` | `replica` or `logical` | yes | default since PostgreSQL 10 |
| `max_wal_senders` | at least 3 | yes | backup, WAL stream, spare |
| `max_replication_slots` | one free slot | yes | WAL archiving |
| `summarize_wal` | `on` | no | incremental backups, PostgreSQL 17+ |
| `max_slot_wal_keep_size` | for example `50GB` | no | protects the disk of the source, see [WAL archiving](wal-archiving.md) |

The **Requirements** tab of an instance checks all of this and shows the exact statements. Walquor never applies them itself.

## High availability clusters

Point Walquor at an address that follows the primary (a virtual IP, HAProxy, a Kubernetes service for the primary). After a promotion, the WAL receiver finds the new timeline, archives its history file and continues. If the replication slot does not exist on the new primary, Walquor creates it again and continues from its last position when the WAL is still there. If it is not, the gap is recorded and shown.
