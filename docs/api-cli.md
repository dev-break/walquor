---
title: API and command line
description: Automate everything the console can do.
order: 19
section: Operate
---

## API

The console uses the same public API. The OpenAPI document is at `/api/docs/json`, a browsable version at `/api/docs`.

```bash
curl -H "Authorization: Bearer $TOKEN" https://walquor.example.com/api/v1/orgs/acme/instances
```

Create tokens under _Members_. A token belongs to one organization and has a role and an expiry date. It is shown once and stored only as a hash.

Long operations return a `jobId`. Poll `/jobs/{id}?after=<last event id>` for state and log.

Errors have a stable `code`, a readable `message` and, where useful, a `hint`:

```json
{
  "error": {
    "code": "time_not_covered",
    "message": "No backup and WAL chain covers 2027-01-31T10:20:30.000Z",
    "hint": "Pick a time inside one of the recovery windows shown on the timeline.",
    "requestId": "…"
  }
}
```

## Command line

The client is part of the image:

```bash
alias walquor='docker run --rm -it -e WALQUOR_URL -e WALQUOR_TOKEN -e WALQUOR_ORG ghcr.io/dev-break/walquor:0.1.1'
export WALQUOR_URL=https://walquor.example.com WALQUOR_TOKEN=wqt_… WALQUOR_ORG=acme

walquor status                       # exit code 2 if something needs attention
walquor backup orders --type incr    # follows the job; exit code 1 if it fails
walquor verify <backup-id>
walquor timeline orders
walquor restore orders --time 2027-01-31T10:20:30Z --to sandbox --keep 60
walquor download <backup-id> --artifact db:shop -o shop.dump
walquor help
```

Add `--json` for scripts.

Administrative commands run inside the server container and need its environment, not a token:

```bash
docker compose exec walquor walquor admin reset-password you@example.com
docker compose exec walquor walquor admin verify-audit
```

## Export

_Settings → Export_, or `/orgs/{org}/export/{backups|operations|reports|configuration}`: JSON without secrets. The audit log is also available as CSV.

## Retiring a server

_Instance → Decommission_ ends backups and archiving, releases the replication slot and keeps or deletes the backups. Export first what you still need, as a portable dump. The retirement report lists what was deleted, what still exists and why.
