#!/bin/sh
# Runs a command in the Walquor runtime image with the repository mounted read-only-ish at /repo.
# Joins the test network when scripts/test-services.sh has created it.
# The entrypoint is replaced, because CI uses the finished image, which starts Walquor.
# Integration tests need real PostgreSQL binaries of every supported version, which the image provides.
set -eu
cd "$(dirname "$0")/.."
image="${WALQUOR_TEST_IMAGE:-walquor-runtime:dev}"
docker image inspect "$image" >/dev/null 2>&1 || docker build -q -f docker/Dockerfile --target runtime -t "$image" . >/dev/null
if [ -z "${WALQUOR_TEST_NET:-}" ] && docker network inspect walquor-test >/dev/null 2>&1; then WALQUOR_TEST_NET=walquor-test; fi
exec docker run --rm --init --user 10001:10001 ${WALQUOR_TEST_NET:+--network "$WALQUOR_TEST_NET"} \
  ${WALQUOR_TEST_ARGS:-} -v "$PWD:/repo:ro" --tmpfs /var/lib/walquor:uid=10001,gid=10001,mode=0700 --tmpfs /small:uid=10001,gid=10001,mode=0700,size=3m \
  -e WALQUOR_LOG_LEVEL="${WALQUOR_LOG_LEVEL:-fatal}" -e HOME=/tmp -w /repo/packages/server --entrypoint timeout "$image" -k 5 "${WALQUOR_TEST_TIMEOUT:-90}" "$@"
