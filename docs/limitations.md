---
title: Known limitations
description: What Walquor cannot do, and what has not been tested.
order: 22
section: Reference
---

Version 0.1 is the first public release. It has not been proven in production. **Do not make it the only protection of critical data.** Run it next to your current backups until you trust it.

## By design

- Logical backups have no point-in-time recovery.
- Physical recovery works on whole clusters. Single databases are extracted afterwards.
- The streaming mode copies with one stream and supports only default tablespaces. Use pgBackRest otherwise.
- Jobs are delivered at least once, not exactly once. See [Architecture](architecture.md#delivery-guarantees).
- An interrupted backup or restore starts again from the beginning.
- `pg_dump` has no bandwidth limit.
- Browser downloads pass through the server.
- A kept sandbox can be reached only from inside its worker.
- Recoverable points of pgBackRest backups are reported conservatively, as the end of the last backup.

## Implemented, but not tested automatically

- pgBackRest over TLS with a remote host
- the Helm chart on clusters with several nodes or managed Kubernetes. It is tested on k3s with one node
- deployment of Walquor itself through Coolify (the lab and the website were deployed that way)
- Amazon S3, Hetzner Object Storage and other providers. Tests use SeaweedFS and VersityGW
- the real Telegram service, commercial mail servers and commercial identity providers. Tests use local stand-ins
- databases larger than about 20 GiB, and operation over weeks
- networks between sites. All measurements were made on one computer
- AMD64 (built by CI, developed on ARM64)
- WAL segment sizes other than 16 MB

## Not implemented

- OpenTelemetry tracing
- backups of standby servers
- WAL-G
- restoring single tables
- resuming interrupted transfers
- translations of the console. The website and the documentation exist in English, Russian and Kazakh

## Not verified by anyone

- location of data, legal compliance, certification
- independent security audit
