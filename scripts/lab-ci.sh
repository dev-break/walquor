#!/bin/sh
# Builds the lab with throwaway secrets, runs its end-to-end check and removes it again.
set -eu
cd "$(dirname "$0")/.."
r() { openssl rand -hex 16; }
env=$(mktemp)
trap 'docker compose -f deploy/lab/compose.yaml --env-file "$env" down -v >/dev/null 2>&1; rm -f "$env"' EXIT
printf 'LAB_BRANCH_PASSWORD=%s\nLAB_S3_SECRET_KEY=%s\nLAB_SETUP_TOKEN=%s\nLAB_ADMIN_PASSWORD=%s\nLAB_MASTER_KEY=%s\nLAB_SESSIONS_PER_ADDRESS=3\n' "$(r)" "$(r)" "$(r)" "$(r)" "$(openssl rand -base64 32)" > "$env"
docker compose -f deploy/lab/compose.yaml --env-file "$env" up -d --build
i=0
until curl -fsS localhost:8090/health 2>/dev/null | grep -q ready; do i=$((i+1)); [ $i -lt 90 ] || { docker compose -f deploy/lab/compose.yaml --env-file "$env" logs --tail 100; exit 1; }; sleep 2; done
node scripts/lab-e2e.mjs
