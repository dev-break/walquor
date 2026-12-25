---
title: Disaster recovery runbook
description: Step-by-step instructions for emergencies, including the loss of Walquor itself.
order: 25
section: Recovery
---

Print this page. In an emergency, the system that shows it may be the one that is down.

## Before anything happens

- [ ] Two storages in different failure domains
- [ ] Recovery kit saved after the last key rotation, stored away from server and storage
- [ ] Passphrase of the kit known to at least two people, kept apart from the file
- [ ] Storage access keys available without Walquor
- [ ] Backup of the metadata database configured (_Settings_)
- [ ] Notifications reach someone at night, tested with _Send test_
- [ ] Weekly verification scheduled, with SQL checks for your own data
- [ ] An external monitor watches Walquor itself
- [ ] This runbook was practised in the last quarter

## Decide first

1. **Stop the damage.** Take the application offline or make the database read-only. Do not delete or "clean up" anything.
2. **Write down the time** when the problem started, with time zone.
3. Choose the case:

| Situation | Case |
|---|---|
| Wrong data, deleted rows, dropped table; the server runs | A |
| The database server is lost | B |
| Walquor is lost, the databases run | C |
| Both are lost | D |
| Backup storage is lost or damaged | E |

## A. Wrong or deleted data

1. _Instance → Recover_. Choose a moment just before the mistake.
2. Destination _Isolated sandbox_, with a check that proves the data is right. This takes the guesswork out of the time.
3. Not right? Choose an earlier or later moment. The original is not touched.
4. When the moment is right: destination _Database on a server_ under a **new name**. A server marked as protected is refused as a destination: choose another server, or clear _Protect this server from being a restore target_ under _Edit_ and set it again afterwards.
5. Copy missing rows back with SQL, or switch the application to the recovered database. Prefer copying if valid data was written after the mistake.
6. Take a full backup.

## B. Lost database server

1. Provide a new PostgreSQL server of the same major version.
2. _Recover → Latest possible → Data directory_.
3. Copy the directory to the new server, set owner and permissions (`0700`), check `postgresql.conf` and `pg_hba.conf`, start PostgreSQL.
4. Check the data. Compare the recovered time in the report with the time of the failure. Everything after it is lost.
5. Switch the application.
6. Edit the instance in Walquor to the new address. The system identifier is the same, so the history continues on a new timeline.
7. Take a full backup and verify it.

## C. Walquor is lost, the databases run

Your databases are safe, but nothing is backed up, and their replication slots hold back WAL. **You have time until their disks are full.**

With a metadata backup:

```bash
# 1. New installation with the ORIGINAL master key. Start only the database.
docker compose up -d metadata

# 2. Fetch the newest object below walquor/v1/_metadata/ and decrypt it
age -d walquor-recovery-kit.age | jq -r '.ageIdentities[]' > keys.txt
age -d -i keys.txt 2027-01-31T02-00-00-000Z.dump.age > metadata.dump

# 3. Load it, then start Walquor
docker compose run --rm -v "$PWD/metadata.dump:/m.dump:ro" walquor admin restore-metadata --file /m.dump
docker compose up -d
```

Then run _Import_ on every storage to pick up backups made after the metadata backup.

Without a metadata backup:

1. Set up a new installation.
2. `walquor admin import-keys --file KIT --org ORG` (in the server container)
3. Add the storage with the same bucket and prefix. Run _Import_. Instances, backups and WAL appear again.
4. _Edit_ each instance and enter its password. Create the policies again, then _Resume protection_. Archiving continues with the existing slot.

The timeline may now end a little earlier than before. Periods in which nothing was written are recorded only in the metadata database, so storage alone proves time only up to the last change. No data is missing: _Latest possible_ returns everything.

## D. Restore without Walquor

All you need: the storage, the recovery kit, and standard tools. `walquor-recover` is a shell script from this repository (`tools/walquor-recover`) that uses `jq`, `age`, `zstd`, `tar` and PostgreSQL's own programs. The image contains all of them.

```bash
# 1. Keys
age -d walquor-recovery-kit.age | jq -r '.ageIdentities[]' > keys.txt && chmod 600 keys.txt

# 2. A local copy of the repository
aws s3 sync s3://BUCKET/PREFIX ./repo        # add --endpoint-url for other providers

# 3. What is there?
walquor-recover list --repo ./repo

# 4. Restore a backup, optionally to a moment (UTC offset is required)
walquor-recover restore --repo ./repo --keys keys.txt --backup ID --target ./data --time '2027-01-31 10:20:30+00'

# 5. Start PostgreSQL as shown by the script
```

With the image instead of installed tools:

```bash
docker run --rm -it -v "$PWD:/w" -w /w --user "$(id -u)" --entrypoint walquor-recover ghcr.io/dev-break/walquor:0.1.1 list --repo ./repo
```

By hand, a logical backup is even simpler:

```bash
jq -r '.databases[] | "\(.name)  \(.artifact.key)"' backup.json
age -d -i keys.txt db-0.dump.age | pg_restore --create -d postgres
```

And one physical backup without the script:

```bash
mkdir -m 700 data
age -d -i keys.txt base.tar.zst.age | zstd -dc | tar -xpf - -C data
pg_verifybackup -n data
# For PITR, better use the script. By hand, decrypt the WAL files the same way into one directory with these names:
#   SEGMENT.HASH…           the first 24 characters
#   TIMELINE.history.HASH…  the first 8 characters and .history, needed to follow a timeline switch
#   SEGMENT.partial.LSN…    the first 24 characters, only the one with the highest LSN and only without a full segment
# Then set restore_command and recovery_target_time, create recovery.signal, start PostgreSQL.
```

## E. Lost or damaged storage

1. The other storage still has everything. Recoveries use it automatically.
2. Replace the storage: add the new one, put it into the policies, remove the old one from them. Walquor copies the backups of these policies over. Backups made with pgBackRest are not copied, because it has its own repositories.
3. For a single damaged copy, do nothing: it is replaced automatically. Find out why it was damaged.

## Drills

| How often | Exercise | Proves |
|---|---|---|
| Weekly, automatic | verification of the newest backup | the backup can be restored |
| Monthly | case A on a copy, by someone who did not do it last time | people can do it |
| Quarterly | case B to a new machine, with a stopwatch | your real RTO |
| Twice a year | case D with the kit from the safe | you do not depend on Walquor |
| After every change of storage, keys or network | verification from each storage | the change broke nothing |

Record for each drill: date, person, requested moment, reached moment, duration, problems, and what was changed because of them. The recovery report contains the measured values.

## Afterwards

Note the time line, the loss of data and the duration. Compare them with RPO and RTO. Change the targets or the setup, not the numbers.
