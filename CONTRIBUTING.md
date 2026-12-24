# Contributing

Bug reports, documentation fixes and code are welcome. For larger changes, open an issue first, so that nobody works in the wrong direction.

## Set up

Node.js 24 and Docker.

```bash
npm ci
npm run lint && npm run format:check && npm run typecheck
npm test                                  # unit tests; needs age and zstd in PATH
./scripts/integration.sh recovery         # one integration suite, runs in the container image
./scripts/integration.sh                  # all of them, about 15 minutes
```

Server and console during development:

```bash
docker compose up -d                      # API on port 8080
npm run dev -w apps/web                   # console on port 5173
```

## Rules for changes

- **Data safety first.** Code that deletes, overwrites or declares something safe needs a test that fails without the change.
- Recovery tests compare contents, not exit codes.
- Never report more than what is proven. If something is unknown, say "unknown".
- Work that a job performs must be harmless when repeated. Writes to the catalog go through `fenced()`.
- External programs are started through `lib/proc.ts`: no shell, no secrets in arguments.
- `domain/` stays free of input and output.
- Interface text is short, plain and specific. Errors say what happened and what to do.
- Documentation changes with behaviour, in the same pull request. The Russian and Kazakh texts are in [`apps/site/translations`](apps/site/translations/README.md). They may follow later: the website marks translations that are older than the English text.

## Automatic checks

Every pull request and every push to `main` runs these checks:

- lint, format, types, unit, integration and end-to-end tests
- translations: same structure, commands, links and numbers as the English text
- `npm audit` for production dependencies and gitleaks for secrets in the history
- Trivy for all four images. Fixable high and critical findings fail
- CodeQL for the code and the workflows. Findings appear under _Security → Code scanning_
- SonarQube with its quality gate. Pull requests from forks and from Dependabot are analysed after the merge

Scan an image on your own machine:

```bash
docker save walquor:dev -o /tmp/image.tar && ./scripts/scan-image.sh /tmp/image.tar
```

## Commits and pull requests

Small commits with a message that explains why. By contributing, you agree to license your work under the MIT License.
