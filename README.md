<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/logo-dark.svg">
    <img src="brand/logo-light.svg" alt="Walquor" width="400">
  </picture>
</p>

<p align="center"><b>Every backup. A proven recovery.</b><br>
Open-source, cloud-native PostgreSQL protection. From a single VPS to enterprise infrastructure.</p>

<p align="center">
  <a href="https://walquor.devbreak.dev">Website</a> ·
  <a href="https://walquor.devbreak.dev/docs/getting-started/">Documentation</a> ·
  <a href="https://walquor-demo.devbreak.dev">Live demo</a> ·
  <a href="docs/results.md">Results</a> ·
  <a href="docs/limitations.md">Limitations</a>
</p>

<p align="center">
  Website and documentation: <a href="https://walquor.devbreak.dev">English</a> · <a href="https://walquor.devbreak.dev/ru/">Русский</a> · <a href="https://walquor.devbreak.dev/kk/">Қазақша</a>
</p>

---

Backup jobs tell you that they have finished. They do not tell you that a file was damaged later, that a piece of the write-ahead log is missing, or that nobody has the key any more.

Walquor keeps **created** and **verified** apart. A backup becomes verified only after Walquor has restored it into an isolated PostgreSQL, replayed the log and run your checks.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/recover-dark.jpg">
  <img src="docs/assets/recover-light.jpg" alt="Recovery form with the timeline of a server and a choice of destinations">
</picture>

## What it does

- **Recovery to any moment.** Physical backups plus continuous WAL archiving. The timeline shows only moments that stored data can prove.
- **Test restores on a schedule.** With your own SQL checks, a report and the measured recovery time.
- **Agentless.** Standard replication protocol, no software on the database host. pgBackRest is available for very large clusters.
- **No silent gaps.** The replication slot moves only after storage has confirmed. If a worker dies, another one continues at the same position.
- **Several storages.** S3-compatible or directories, replicated, checked, and repaired from each other.
- **Encrypted with open tools.** [age](https://age-encryption.org) and zstd. A [shell script](tools/walquor-recover) restores without Walquor.
- **Scales out.** More servers behind a load balancer, workers in other networks. PostgreSQL is the only dependency.
- **Complete.** Roles, organizations, audit log, alerts by Telegram, email and webhook, Prometheus metrics, API and command line. No paid edition, no telemetry.

## Quick start

```bash
git clone https://github.com/dev-break/walquor.git && cd walquor
cp .env.example .env
echo "WALQUOR_DB_PASSWORD=$(openssl rand -hex 24)" >> .env
docker compose up -d
docker compose logs walquor | grep -A2 "setup token"
```

Open <http://localhost:8080/setup> and enter the token. The console then leads you to the first verified backup.

**Connect PostgreSQL**

```sql
CREATE ROLE walquor LOGIN REPLICATION PASSWORD '…';
GRANT pg_read_all_data, pg_monitor TO walquor;
```

```text
# pg_hba.conf: physical backups need a line for replication
hostssl  all          walquor  10.0.0.0/24  scram-sha-256
hostssl  replication  walquor  10.0.0.0/24  scram-sha-256
```

**Back up and recover from the command line**

```bash
walquor backup orders
walquor timeline orders
walquor restore orders --time 2027-01-31T10:20:30Z --to sandbox
walquor restore orders --time 2027-01-31T10:20:30Z --to database:staging/shop_restored --source-database shop
```

## Backup modes

| | Logical | Physical | pgBackRest |
|---|---|---|---|
| Any moment in time | no | yes | yes |
| Software on the database host | none | none | pgBackRest |
| Unit | database | cluster | cluster |
| Incremental | no | PostgreSQL 17+ | yes |
| Move to a newer major version | yes | no | no |

| PostgreSQL | 14 | 15 | 16 | 17 | 18 | 19 |
|---|---|---|---|---|---|---|
| Logical, physical, PITR | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Incremental, streaming mode | – | – | – | ✓ | ✓ | ✓ |

Details: [backup modes](docs/backup-modes.md), [compatibility](docs/compatibility.md).

## How it works

```mermaid
flowchart LR
  U[Console · CLI · API] -->|HTTPS| S[Servers 1…n]
  S <-->|catalog, queue, locks| M[(Metadata PostgreSQL)]
  W1[Workers, network A] -->|HTTPS, metadata only| S
  W2[Workers, network B] -->|HTTPS, metadata only| S
  P1[(PostgreSQL)] -->|backup, WAL| W1
  P2[(PostgreSQL)] -->|backup, WAL| W2
  W1 -->|encrypted| A[(Storage A)]
  W1 -->|encrypted| B[(Storage B)]
  W2 -->|encrypted| A
  W2 -->|encrypted| B
  W1 -.->|test restore| X[Isolated PostgreSQL]
```

Servers plan and record. Workers move the data directly between PostgreSQL and storage. Jobs are delivered at least once, and leases with fencing tokens make repetition harmless. [Read more](docs/architecture.md).

## Tested against real failures

The integration tests use real PostgreSQL servers, real S3 servers and real processes that are killed with `SIGKILL` or frozen. They check the contents of recovered databases, not exit codes. Among others:

- recovery to a moment between two transactions, on PostgreSQL 14 to 19
- a WAL worker killed under load: takeover without a gap
- a worker frozen beyond its lease: it is refused when it wakes up
- a promoted standby: recovery across the timeline switch
- lost WAL: the gap is shown, recovery into it refused, a new full backup started
- a damaged object: found, bypassed and repaired
- loss of the whole Walquor server: rebuilt from storage and the recovery kit
- Kubernetes: worker pods killed and servers restarted, without lost WAL or failed requests

<!-- results:start -->
**Measured** on a laptop with 10 CPUs and 7.7 GiB for all containers, without a real network: a 21.35 GiB database was backed up in 75.1 s and recovered to a point in time in 84.0 s, including reconstruction from an incremental backup and WAL replay. [All results and conditions](docs/results.md)
<!-- results:end -->

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/report-dark.jpg">
  <img src="docs/assets/report-light.jpg" alt="Report of a point-in-time recovery with checks and measured times">
</picture>

## Try it: Disaster Recovery Lab

**[walquor-demo.devbreak.dev](https://walquor-demo.devbreak.dev)**: take a real database with synthetic data, break it and recover the second before the mistake. Nothing is pre-recorded. The page also shows a read-only account for the [console](https://walquor-demo-console.devbreak.dev) of the installation behind it.

Everything there runs on one server, so its times say nothing about yours. To run the lab yourself:

```bash
cd deploy/lab && cp .env.example .env   # fill in random values
docker compose up -d --build            # http://localhost:8090
```

[About the lab](docs/lab.md)

## Deploy

[Docker Compose](docs/deployment/docker.md) · [Coolify](docs/deployment/coolify.md) · [Several servers](docs/deployment/distributed.md) · [Kubernetes](docs/deployment/kubernetes.md)

## Status

Version 0.1 is a first release without a history in production and without an external audit. **Run it next to your current backups until it has earned your trust.** What is missing or untested is listed under [known limitations](docs/limitations.md).

**Next:** automated tests for pgBackRest over TLS · tablespaces in the streaming mode · backups from standby servers · OpenTelemetry · console in Russian and Kazakh. Ideas and priorities are discussed in the issues.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md), not in public issues.

[MIT License](LICENSE). The container image contains third-party software under its own licenses, among them PostgreSQL, pgBackRest, age, zstd and Node.js: see [THIRD_PARTY.md](THIRD_PARTY.md).
