#!/bin/sh
# Runs integration suites against real PostgreSQL, S3 and notification services.
#   scripts/integration.sh                 all suites
#   scripts/integration.sh recovery s3     selected suites
#   scripts/integration.sh engine-17       engine tests on one PostgreSQL version
set -eu
cd "$(dirname "$0")/.."
[ $# -gt 0 ] || set -- $(ls packages/server/test/integration | sed -n 's/\.test\.ts$//p' | grep -v '^engine$') engine-14 engine-15 engine-16 engine-17 engine-18 engine-19
case " $* " in *" s3 "*|*" notifications "*) ./scripts/test-services.sh up; trap './scripts/test-services.sh down' EXIT; sleep 5 ;; esac
status=0
for suite in "$@"; do
  echo "── $suite"
  file=$suite; major=""
  case "$suite" in engine-*) file=engine; major="-e PG_MAJORS=${suite#engine-}" ;; esac
  WALQUOR_TEST_TIMEOUT=300 WALQUOR_TEST_ARGS="$major" ./scripts/in-container.sh node --test --test-timeout=90000 --test-reporter=spec "test/integration/$file.test.ts" || status=1
done
exit $status
