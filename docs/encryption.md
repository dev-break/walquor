---
title: Encryption and keys
description: What is encrypted with which key, rotation, and the recovery kit.
order: 7
section: Backup
---

## Backups

Workers encrypt with [age](https://age-encryption.org) before anything leaves them. age is a small, documented file format with several independent implementations. The stock `age` command opens every Walquor backup.

age uses key pairs. Creating backups needs only the **public** key. A worker that takes backups never receives a key that could read them. Private keys are handed only to the worker that performs a restore, a verification or an import, and only for that job.

`backup.json` is not encrypted, so the catalog can be rebuilt. It contains instance and database names, host names, sizes and checksums, but no data and no credentials. pgBackRest repositories use pgBackRest's own encryption (AES-256-CBC).

## Stored credentials

Passwords, access keys and private keys are encrypted in the metadata database with AES-256-GCM. The key is `WALQUOR_MASTER_KEY`, which is not in the database. A stolen database dump is therefore useless without it. Each secret is bound to its row and cannot be moved to another one.

With `WALQUOR_ROLE=all` and no key configured, a key is created in the data volume. Set it explicitly if you run more than one server.

## Recovery kit

_Encryption → Save recovery kit_ creates one file with all private keys, the location of every storage and the list of instances. It is encrypted with your passphrase, in age format.

- Save it again after every key rotation. The page warns you if the kit is older than the newest key.
- Keep the file and the passphrase apart from each other, and both away from the Walquor server and the backup storage.

Whoever has the kit and the passphrase can read all backups of the organization. With _Include storage access keys_, the kit also opens the storages.

## Offline recovery key

For a key that never touches Walquor, create a key pair on an offline machine and add only its public part:

```bash
age-keygen -o recovery.key     # keep this file offline
age-keygen -y recovery.key     # enter this value under "Add recovery recipient"
```

New backups can then be opened with either key.

## Rotation

**Backup keys:** _Rotate key_ creates a new key for new backups. Existing backups are not rewritten and need the old key, which stays available. After a suspected leak, rotation protects only new backups. Delete the old ones or restrict access to the storage.

**Master key:**

```bash
WALQUOR_MASTER_KEY=<new>
WALQUOR_MASTER_KEYS_PREVIOUS=<old>
# restart all servers, then:
docker compose exec walquor walquor admin rotate-master-key
# afterwards remove WALQUOR_MASTER_KEYS_PREVIOUS and restart
```
