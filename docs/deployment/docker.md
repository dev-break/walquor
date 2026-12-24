---
title: Docker Compose
description: One server, for a single developer or a small team.
order: 13
section: Deploy
---

```bash
cp .env.example .env       # set WALQUOR_DB_PASSWORD
docker compose up -d
```

This starts Walquor (`WALQUOR_ROLE=all`) and its metadata PostgreSQL. Images are pulled from the GitHub Container Registry. To build them yourself, run `docker compose build`.

| Volume | Contents | If it is lost |
|---|---|---|
| `walquor-metadata` | catalog, policies, users, encrypted credentials | restore a [metadata backup](../disaster-recovery.md), or import the repositories |
| `walquor-data` | generated master key, temporary data | without the master key, stored credentials must be entered again. Backups need the recovery kit |
| `walquor-backups` | backups, if you use directories | the backups are gone. Use a second storage elsewhere |

## HTTPS

The port is bound to `127.0.0.1`. Put a reverse proxy in front, for example Caddy:

```text
walquor.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

Set in `.env`:

```bash
WALQUOR_PUBLIC_URL=https://walquor.example.com
WALQUOR_TRUST_PROXY=1
```

With an `https://` address, cookies are marked _Secure_ and HSTS is sent. `WALQUOR_TRUST_PROXY` is the number of proxies. If it is too high, clients can fake their address in the audit log.

## Resources

An idle installation uses about 100 MB of memory plus PostgreSQL. A physical backup adds the tools `pg_basebackup`, `zstd` and `age`, and at most a few hundred MB. Verification needs as much disk space as the cluster and starts a PostgreSQL with 256 MB of shared buffers.

## Security of the containers

The container runs as user 10001 without capabilities and cannot gain privileges. It needs neither the Docker socket nor access to the host's files: recovery sandboxes are ordinary child processes of the worker.

## Updating

See [Upgrading](../upgrading.md).
