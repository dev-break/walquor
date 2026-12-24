#!/bin/sh
# Real S3 servers and notification receivers for integration tests, on a private Docker network.
set -eu
net=walquor-test
case "${1:-up}" in
  up)
    docker network inspect $net >/dev/null 2>&1 || docker network create $net >/dev/null
    run() { name=$1; shift; docker inspect "wqt-$name" >/dev/null 2>&1 || docker run -d --name "wqt-$name" --network $net --network-alias "$name" --label walquor.test=1 "$@" >/dev/null; }
    run seaweed -e AWS_ACCESS_KEY_ID=testaccess -e AWS_SECRET_ACCESS_KEY=testsecret123 chrislusf/seaweedfs:4.59 server -dir=/data -s3 -s3.port=8333 -master.volumeSizeLimitMB=128 -volume.max=100 -ip.bind=0.0.0.0
    run versity -e ROOT_ACCESS_KEY=testaccess -e ROOT_SECRET_KEY=testsecret123 -e VGW_PORT=:7070 --tmpfs /data --entrypoint sh versity/versitygw:v1.12.0 -c 'mkdir -p /data/s3 /data/versions && exec versitygw posix --versioning-dir /data/versions /data/s3'
    run tgfake ghcr.io/evilfreelancer/tgfake:1.8.0
    run mailpit axllent/mailpit:v1.27.4
    # Ready means that the port accepts connections.
    for target in seaweed:8333 versity:7070 tgfake:18790 mailpit:8025; do
      i=0
      until docker run --rm --network $net alpine:3 sh -c "nc -z -w 2 ${target%:*} ${target#*:}"; do
        i=$((i + 1)); [ $i -lt 40 ] || { echo "$target did not start" >&2; exit 1; }; sleep 1
      done
    done
    ;;
  down)
    docker ps -aq --filter label=walquor.test=1 | xargs -r docker rm -f >/dev/null
    docker network rm $net >/dev/null 2>&1 || true
    ;;
esac
