#!/bin/sh
# Scans an image archive made by `docker save`. Fixable high and critical findings fail.
# Usage: scripts/scan-image.sh /tmp/image.tar
set -eu
cd "$(dirname "$0")/.."
exec docker run --rm -v "$1:/image.tar:ro" -v "$PWD/.trivyignore:/.trivyignore:ro" aquasec/trivy:0.68.1 \
  image --input /image.tar --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --scanners vuln
