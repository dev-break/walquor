---
title: Configuration reference
description: All environment variables.
order: 20
section: Reference
---

Variables marked with * can also be read from a file: `WALQUOR_MASTER_KEY_FILE=/run/secrets/key`.

| Variable | Default | Purpose |
|---|---|---|
| `WALQUOR_ROLE` | `all` | `all`, `server` or `worker` |
| `WALQUOR_DATABASE_URL`* | – | metadata PostgreSQL (servers) |
| `WALQUOR_MASTER_KEY`* | generated with role `all` | 32 bytes, base64 or hex |
| `WALQUOR_MASTER_KEYS_PREVIOUS` | – | old keys during rotation, separated by commas |
| `WALQUOR_SETUP_TOKEN`* | generated, printed in the log | token for the first administrator |
| `WALQUOR_PUBLIC_URL` | `http://localhost:8080` | address for users, cookies and notifications |
| `WALQUOR_HOST`, `WALQUOR_PORT` | `0.0.0.0`, `8080` | listening address |
| `WALQUOR_TRUST_PROXY` | – | number of proxies, or a list of networks |
| `WALQUOR_DATA_DIR` | `/var/lib/walquor` | persistent data |
| `WALQUOR_WORK_DIR` | `<data>/work` | temporary data of restores and WAL |
| `WALQUOR_RESTORE_DIR` | `<data>/restores` | recovered data directories |
| `WALQUOR_FS_ROOTS` | `/backups` | allowed roots for directory storage |
| `WALQUOR_EGRESS_ALLOW`, `WALQUOR_EGRESS_DENY` | – | addresses, networks or host names, separated by commas |
| `WALQUOR_SERVER_URL` | – | server address (workers) |
| `WALQUOR_WORKER_TOKEN`* | – | enrollment token (workers, first start) |
| `WALQUOR_WORKER_NAME` | host name | unique in the pool |
| `WALQUOR_WORKER_CONCURRENCY` | `2` | heavy jobs at the same time |
| `WALQUOR_WORKER_WAL_STREAMS` | `16` | WAL streams per worker |
| `WALQUOR_LEASE_SECONDS` | `45` | time until work of a silent worker is given to another one |
| `WALQUOR_METRICS_TOKEN`* | – | enables `/metrics` |
| `WALQUOR_METRICS_PUBLIC` | `false` | `/metrics` without a token |
| `WALQUOR_TELEGRAM_API_URL` | `https://api.telegram.org` | for a self-hosted Bot API server or tests |
| `WALQUOR_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`* | – | single sign-on |
| `WALQUOR_OIDC_DEFAULT_ROLE` | `none` | role for new users: `none`, `viewer`, `operator`, `admin` |
| `WALQUOR_SCHEDULER_TICK_MS`, `WALQUOR_MONITOR_TICK_MS` | `5000`, `15000` | intervals of the background loops |
| `WALQUOR_LOG_LEVEL` | `info` | `trace` to `fatal` |
| `WALQUOR_PG_BIN_ROOT` | `/usr/lib/postgresql` | directory with one subdirectory per major version |

Walquor sends no telemetry. It contacts only what you configure: databases, storages, notification channels and the identity provider.
