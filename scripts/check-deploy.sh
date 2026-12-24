#!/bin/sh
# Validates every compose file and renders the Helm chart in several configurations.
set -eu
cd "$(dirname "$0")/.."
export WALQUOR_DB_PASSWORD=x WALQUOR_MASTER_KEY=x WALQUOR_SETUP_TOKEN=x LAB_BRANCH_PASSWORD=x LAB_S3_SECRET_KEY=x LAB_SETUP_TOKEN=x LAB_ADMIN_PASSWORD=x LAB_MASTER_KEY=x ACCEPT_PASSWORD=x
for f in compose.yaml deploy/distributed/compose.yaml deploy/lab/compose.yaml deploy/site/compose.yaml deploy/acceptance/compose.yaml; do
  docker compose -f "$f" config -q && echo "ok  $f"
done
helm() { docker run --rm -v "$PWD/deploy/helm:/charts:ro" alpine/helm:3.19.0 "$@"; }
kubeconform() { docker run --rm -i ghcr.io/yannh/kubeconform:v0.7.0 -strict -summary -ignore-missing-schemas -; }
min="--set database.url=postgres://x --set secrets.masterKey=x --set secrets.setupToken=x"
helm lint /charts/walquor $min
helm template t /charts/walquor $min | kubeconform
helm template t /charts/walquor --set database.existingSecret=db --set secrets.existingSecret=keys --set ingress.enabled=true --set ingress.tlsSecret=tls --set metrics.serviceMonitor.enabled=true \
  --set workerPools[0].name=dc1,workerPools[0].replicas=2,workerPools[0].enrollmentSecret.name=w,workerPools[0].backupsClaim=nfs,workerPools[0].workDisk.size=200Gi | kubeconform
