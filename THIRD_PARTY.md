# Third-party software

Walquor's own code is under the MIT License. The container image also contains separate programs, which Walquor starts as external processes:

| Component | License |
|---|---|
| PostgreSQL 14–19 | PostgreSQL License |
| pgBackRest | MIT |
| age | BSD-3-Clause |
| Zstandard | BSD-3-Clause (dual with GPL-2.0) |
| Node.js | MIT and others |
| jq | MIT |
| tini | MIT |
| Debian packages, among them GNU tar and coreutils | their own licenses, see `/usr/share/doc/*/copyright` in the image |

npm dependencies: `npm ls --omit=dev -w packages/server -w apps/web`. Their licenses are in the packages. The interface uses the Inter typeface (SIL Open Font License 1.1) and Lucide icons (ISC).

The Disaster Recovery Lab additionally pulls SeaweedFS (Apache-2.0), VersityGW (Apache-2.0), Toxiproxy (MIT), Mailpit (MIT) and tgfake (MIT) as separate images.
