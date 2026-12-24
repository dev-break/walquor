---
title: Storage
description: S3-compatible buckets, directories, replication, versioning and Object Lock.
order: 6
section: Backup
---

## S3-compatible storage

Any server with multipart uploads and SigV4 works. Tested automatically: **SeaweedFS 4.59** and **VersityGW 1.12**. Amazon S3, Hetzner Object Storage, Ceph RGW and others use the same protocol but are not part of the automated tests.

| Provider | Endpoint | Path-style |
|---|---|---|
| Amazon S3 | empty | off |
| Hetzner Object Storage | `https://fsn1.your-objectstorage.com` | on |
| SeaweedFS, VersityGW, Ceph | your URL | on |

VersityGW stores metadata in file attributes by default. On ext4 they are too small for the part lists of large uploads, which then fail with an internal error. Start it with `--sidecar <directory>`.

Minimum permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:ListBucket",
        "s3:ListBucketMultipartUploads",
        "s3:GetBucketVersioning",
        "s3:GetBucketObjectLockConfiguration"
      ],
      "Resource": "arn:aws:s3:::BUCKET"
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": "arn:aws:s3:::BUCKET/PREFIX/*"
    }
  ]
}
```

Add `s3:ListBucketVersions` and `s3:DeleteObjectVersion` if Walquor should remove all versions, and `s3:PutObjectRetention` for Object Lock.

## Directories

A path below `/backups` (or another root in `WALQUOR_FS_ROOTS`). All workers of a pool must see the same directory, for example through NFS. The directory must already exist: if a mount is missing, Walquor reports an error instead of filling the container's disk.

Files are written under a temporary name, flushed to disk and then linked into place. A crash never leaves a partial file under a final name.

## Several storages

Backups go to the first storage that answers and are copied to the others by separate jobs. Copies are byte for byte and compared with the recorded SHA-256. A copy that turns out to be damaged or missing is replaced from an intact one.

Two entries for the same or a nested location are refused, because they would be one copy that looks like two.

Use storages in different failure domains. The _Site_ field is a label for people. Walquor cannot check where a bucket physically is.

### Keeping data in one country or region

Nothing in Walquor requires a particular provider or region, and no backup data is sent anywhere except to the storages you configure. To keep data within a country, run the servers, workers and storages there. **Walquor does not verify locations and makes no statement about legal compliance.** This also applies to data localisation rules and to medical data.

## Immutable backups

If a bucket has Object Lock, Walquor can set a retention period on every object it writes (_governance_ or _compliance_). This protects against ransomware and mistakes with administrator rights. In governance mode, accounts with the permission `s3:BypassGovernanceRetention` can still delete objects. Choose the period with care: compliance locks cannot be shortened by anyone.

Unfinished WAL segments are uploaded again and again, so with Object Lock superseded versions stay until their lock ends.

## Interrupted uploads

An object becomes visible only when its upload is complete. Parts of interrupted uploads are aborted immediately if possible, otherwise after 48 hours. A lifecycle rule for incomplete multipart uploads is a useful second line.

## Layout

```text
walquor/v1/<instance>/backups/<backup>/base.tar.zst.age       cluster as tar, zstd, age
                                       backup_manifest.zst.age PostgreSQL's own file list with checksums
                                       db-0.dump.age           logical: pg_dump custom format
                                       globals.sql.zst.age     logical: roles and grants
                                       backup.json             written last; describes the backup
walquor/v1/<instance>/wal/<timeline>/<segment>.<sha256>.<covers-until>.zst.age
```

The layout describes itself. The catalog can be rebuilt from it with **Import**, and the files can be opened without Walquor. See [Disaster recovery](disaster-recovery.md).
