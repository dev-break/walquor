---
title: Coolify
description: Deploy the product, the lab and the website from the repository.
order: 14
section: Deploy
---

All three parts are separate Compose files and can run on different domains.

> These steps follow Coolify's documented behaviour for Compose resources. The Compose files are tested with Docker Compose; a deployment through a Coolify server is **not part of the automated tests**.

## Walquor

1. _New resource → Docker Compose_ (public or private repository), branch `main`, compose file `/compose.yaml`.
2. Environment variables:

 | Variable | Value |
|---|---|
 | `WALQUOR_DB_PASSWORD` | random, for example `openssl rand -hex 24` |
 | `WALQUOR_MASTER_KEY` | `openssl rand -base64 32`. Save it outside Coolify too |
 | `WALQUOR_SETUP_TOKEN` | random; needed once for the first login |
 | `WALQUOR_PUBLIC_URL` | `https://walquor.example.com` |
 | `WALQUOR_TRUST_PROXY` | `1` |

3. Assign the domain `https://walquor.example.com:8080` to the service `walquor`. The port tells Coolify's proxy where the container listens. Remove the `ports` entry if port 8080 is already used on the host.
4. Deploy and open `/setup`.

### Reach databases that Coolify manages

Enable _Connect to predefined network_ on the Walquor resource. The host name of a database is the container name shown in its internal URL. Do not make databases public for this.

Physical backups need a replication line in `pg_hba.conf`. The official images allow replication only from the container itself. Add:

```bash
docker exec <database-container> bash -c 'echo "host replication walquor all scram-sha-256" >> "$PGDATA/pg_hba.conf"'
docker exec <database-container> psql -U postgres -c 'select pg_reload_conf()'
```

If that is not possible, use a logical policy. It needs no change.

### Storage

A backup on the same machine as the database does not survive the loss of that machine. Use an S3 bucket at another provider as the first or second storage.

## Disaster Recovery Lab

1. _New resource → Docker Compose_, compose file `/deploy/lab/compose.yaml`, base directory `/`.
2. Set the variables from `deploy/lab/.env.example`, and `LAB_TRUST_PROXY=1`.
3. Assign a domain with port 8090 to `lab`, for example `https://lab.example.com:8090`.
4. Optional: a second domain with port 8080 for `walquor`, `LAB_WALQUOR_PUBLIC_URL` with the same address, and `LAB_VIEWER_PASSWORD` to show visitors the read-only console.

**Never connect the lab to your real installation, and never use real credentials in it.** See [the lab](../lab.md).

## Website

_New resource → Docker Compose_, compose file `/deploy/site/compose.yaml`, domain with port 8080 for the service `site`.
