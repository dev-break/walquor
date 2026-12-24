---
title: Monitoring
description: Metrics, logs, Grafana and alert rules.
order: 17
section: Operate
---

Walquor has its own alerts and needs no monitoring stack. An external system adds one thing that Walquor cannot do itself: notice that Walquor is down.

## Metrics

Set `WALQUOR_METRICS_TOKEN` and scrape `/metrics`:

```yaml
scrape_configs:
  - job_name: walquor
    authorization: { credentials: <token> }
    static_configs: [{ targets: ["walquor:8080"] }]
```

Without a token, the endpoint is disabled. `WALQUOR_METRICS_PUBLIC=true` opens it without one.

| Metric | Meaning |
|---|---|
| `walquor_rpo_estimated_seconds`, `walquor_rpo_target_seconds` | age of the latest provable point, and the target |
| `walquor_rto_measured_seconds`, `walquor_rto_target_seconds` | last real recovery, and the target |
| `walquor_last_backup_timestamp_seconds`, `walquor_last_verified_timestamp_seconds` | last backup, last successful test restore |
| `walquor_wal_streaming`, `walquor_wal_receive_lag_bytes`, `walquor_wal_archive_lag_bytes` | state of the stream; distance to _received_ and to _stored_ |
| `walquor_wal_slot_retained_bytes`, `walquor_wal_pending_segments`, `walquor_wal_gaps` | WAL on the source, waiting segments, gaps |
| `walquor_storage_up`, `walquor_storage_used_bytes`, `walquor_storage_free_bytes` | storage |
| `walquor_worker_up`, `walquor_worker_jobs`, `walquor_worker_work_free_bytes` | workers |
| `walquor_jobs`, `walquor_job_queue_oldest_seconds`, `walquor_jobs_finished_24h`, `walquor_job_duration_seconds` | queue |
| `walquor_http_request_duration_seconds`, `walquor_process_*` | API and process |

Labels contain IDs, worker names and pool names. They contain no host names, database names or user names. Global values come from the database, so every server reports the same ones: scrape one, or aggregate with `max`.

Ready to use: `deploy/monitoring/alerts.yaml` and `deploy/monitoring/grafana-dashboard.json`.

## Logs

One JSON object per line on standard output. `requestId` appears in the response header `x-request-id`, in the audit log, in jobs started by the request (`correlationId`) and in the worker's log lines. This follows one action through all components.

Known secrets and typical patterns are removed from every line before it is written.

Distributed tracing with OpenTelemetry is not implemented.

## Notifications

_Alerts → Add channel_: Telegram, email (SMTP) or webhook.

- A problem opens one alert, however often it is seen. A reminder follows every 12 hours. When the cause is gone, the alert closes by itself and you are told.
- At most 20 messages per minute go to one channel. The rest wait.
- A delivery that fails is tried up to eight times in all. The history is shown with each alert.
- Webhooks are signed: `x-walquor-signature: sha256=<HMAC of the body>`.

Alerts exist for: failed backups, failed verifications, exceeded RPO or RTO, interrupted WAL, WAL held back on the source, WAL gaps, conflicting WAL, damaged copies, failed copies, unreachable servers, unavailable storage, low disk space, offline workers and jobs that nobody picks up.
