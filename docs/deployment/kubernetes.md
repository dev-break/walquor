---
title: Kubernetes
description: Install with Helm.
order: 16
section: Deploy
---

The chart deploys servers and workers. It does not install PostgreSQL. Use an operator such as CloudNativePG, or a managed database.

```bash
kubectl create namespace walquor
kubectl -n walquor create secret generic walquor-db --from-literal=url='postgres://walquor:…@metadata-rw:5432/walquor?sslmode=require'
kubectl -n walquor create secret generic walquor-keys \
  --from-literal=master-key="$(openssl rand -base64 32)" \
  --from-literal=setup-token="$(openssl rand -hex 16)" \
  --from-literal=metrics-token="$(openssl rand -hex 16)"

helm install walquor deploy/helm/walquor -n walquor \
  --set publicUrl=https://walquor.example.com \
  --set database.existingSecret=walquor-db \
  --set secrets.existingSecret=walquor-keys \
  --set ingress.enabled=true --set ingress.host=walquor.example.com --set ingress.tlsSecret=walquor-tls
```

After setup, create a pool in the console and store its enrollment token, with enough uses for all replicas:

```bash
kubectl -n walquor create secret generic walquor-worker-dc1 --from-literal=token='wqe_…'
```

```yaml
# values.yaml
workerPools:
  - name: dc1
    replicas: 2
    enrollmentSecret: { name: walquor-worker-dc1, key: token }
    workDisk: { size: 200Gi }
    resources:
      requests: { cpu: "1", memory: 1Gi }
      limits: { memory: 4Gi }
```

## Design

- Servers are a Deployment with rolling updates, a disruption budget and three probes.
- Workers are a StatefulSet per pool, because a worker has a stable name and its own disk. On termination, they hand their work back within the 60-second grace period.
- Pods run as user 10001 with a read-only root file system, no capabilities and the default seccomp profile. They have no Kubernetes API token.
- A NetworkPolicy allows inbound traffic only to the servers' HTTP port.
- `metrics.serviceMonitor.enabled` creates a ServiceMonitor for the Prometheus Operator.

## Status

`scripts/helm-e2e.mjs` installs the chart on k3s, a small but complete Kubernetes, with two servers and two workers. It makes a backup, kills each worker pod, restarts the servers under load and recovers to a point in time. CI repeats this for every change.

**Not tested:** clusters with several nodes, managed Kubernetes services, ingress controllers and the ServiceMonitor.
