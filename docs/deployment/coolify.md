---
title: Coolify
description: Deploy the product, the lab and the website from the repository.
order: 14
section: Deploy
---

All three parts are separate Compose files and can run on different domains.

> The [lab](https://walquor-demo.devbreak.dev) and the [website](https://walquor.devbreak.dev) were deployed this way with Coolify 4.7.13. The steps for Walquor itself follow Coolify's documented behaviour. A deployment through a Coolify server is **not part of the automated tests**.

## Walquor

1. _New Resource → Public Git Repository_, build pack _Docker Compose_, base directory `/`, compose file `/compose.yaml`.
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

1. _New Resource → Public Git Repository_, build pack _Docker Compose_, base directory `/deploy/lab`, compose file `/compose.yaml`. With the base directory `/` the build does not find its files.
2. Add the domain `https://lab.example.com` with port 8090 to the service `lab`. Remove the address with `www` if Coolify adds one.
3. Set `LAB_TRUST_PROXY` to `1`. Coolify generates all passwords and keys itself.
4. Optional: add a second domain with port 8080 to the service `walquor` and set `LAB_WALQUOR_PUBLIC_URL` to its address. Visitors then see the read-only console and its shared password.
5. Deploy, then check it: `node scripts/lab-e2e.mjs https://lab.example.com --one-by-one`

Coolify connects every container to an additional network that has a route to the internet. The [isolation](../lab.md#isolation) of the internal containers is weaker there than with plain Docker Compose.

**Never connect the lab to your real installation, and never use real credentials in it.** See [the lab](../lab.md).

## Website

_New Resource → Public Git Repository_, build pack _Docker Compose_, base directory `/deploy/site`, compose file `/compose.yaml`, domain with port 8080 for the service `site`. Set `SITE_URL` to the address, and `PUBLIC_LAB_URL` to show a link to the lab.

A public Git source is never updated on its own: after a change in `main`, press _Redeploy_. To deploy every change automatically, install a GitHub App in Coolify (_Sources_), select it under _Git Source_ of the resource and keep _Auto deploy_ on. Leave _Preview Deployments_ off for a public repository, so that pull requests from strangers are never built on your server.

The website itself contains no analytics. If Cloudflare is in front of it and its Web Analytics are turned on, Cloudflare inserts one script. The content security policy allows this script and no other from outside.
