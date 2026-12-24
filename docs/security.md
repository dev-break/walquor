---
title: Security
description: Protections, trust boundaries and what they do not cover.
order: 18
section: Operate
---

Walquor can read your databases and your backups. Protect it like a database administrator's account.

## Access

| Role | May |
|---|---|
| Viewer | see everything except the audit log and members |
| Operator | also run backups, verifications and sandbox restores with the checks of the instance, cancel jobs, close alerts |
| Admin | also change configuration, download and delete backups, restore into servers, manage members and tokens, read the audit log |
| Owner | also manage encryption keys and the recovery kit, and enroll workers |

Workers receive credentials and, for restores, private keys. Enrolling one is therefore reserved for owners.

**New members** join through an invitation link that works once. Nobody can add an existing account, or set a password for somebody else.

Organizations are separated from each other. A request for a foreign resource gets the same answer as for one that does not exist. API, console and command line use the same checks.

**Sign-in.** Passwords have at least 12 characters and are stored with scrypt. After 10 failed attempts for an account or 30 from an address, sign-in is blocked for 15 minutes. Sessions end after 7 days, or 24 hours without use, and can be ended individually.

**Single sign-on.** Set `WALQUOR_OIDC_ISSUER`, `WALQUOR_OIDC_CLIENT_ID` and `WALQUOR_OIDC_CLIENT_SECRET`. The redirect address is `<public URL>/api/v1/sso/callback`. Existing accounts are linked only if the provider confirms the email address. Linking ends all sessions and removes a password that was set before. `WALQUOR_OIDC_DEFAULT_ROLE` admits new users; by default they need an account first. Automated tests use a simulated provider; no commercial provider has been tried.

## Threats considered

| Threat | Protection |
|---|---|
| Someone else sets up a new installation | one-time token from the server log |
| Cross-site requests | SameSite=Strict cookies, a required request header, a check of `Sec-Fetch-Site` |
| Script injection | strict Content Security Policy, no inline scripts, output is escaped |
| Connections to internal services (SSRF) | loopback, link-local and metadata addresses are refused. The address that was checked is the address that is used, so DNS tricks do not help |
| Redirecting stored passwords | changing a host requires the password again |
| Command injection | external programs are started without a shell, with a fixed list of arguments. Secrets go through private files |
| SQL checks that break out | role without superuser rights, read-only, one statement, time limit. Free SQL in a restore request needs the right to download backups, because results appear in the report |
| A dishonest worker | every storage, backup and object it names is checked against its job |
| Paths outside the backup directory | only below configured roots |
| Leaks in logs | redaction of known secrets and patterns |
| A stolen worker | access limited to its pool, revocable |
| A stolen metadata database | secrets are encrypted with a key that is not in it |
| Ransomware in backup storage | Object Lock, if the storage offers it |

## Audit log

Who did what, when, to what, from where, and with which result. The database refuses changes and deletions. Every entry contains a hash of the one before it, and _Verify chain_ finds altered, removed or inserted entries. Only an administrator of the installation sees this button.

**Limits:** somebody with full control of the database can turn off the protection, rewrite entries _and_ recompute all later hashes. Entries cut off at the end are not detected. If you need proof against administrators, export the log regularly to a system that they do not control.

## Trust boundaries

- **The metadata database and the master key** together open everything. Keep them apart.
- **Restored data runs in the worker.** A sandbox starts PostgreSQL on it, as the worker's user. Someone who can plant malicious objects in a database could try to attack the worker during a restore. Use separate pools for sources that you do not trust.
- **Downloads** are decrypted on the server.
- **Administrators of an organization** can restore any of its data. That is their task.

## Not claimed

Walquor has not been audited by a third party. It is not certified, and nothing here is a statement about compliance with laws on personal, medical or localised data.

Report vulnerabilities as described in [SECURITY.md](https://github.com/dev-break/walquor/blob/main/SECURITY.md).
