---
title: Kubernetes
description: Установка с помощью Helm.
order: 16
section: Deploy
source: 6445e80d40aa
---

Чарт разворачивает серверы и воркеры. PostgreSQL он не устанавливает. Используйте оператор, например CloudNativePG, или управляемую базу данных.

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

После первоначальной настройки создайте в консоли пул и сохраните его токен регистрации. Числа использований токена должно хватить на все реплики:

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

## Устройство

- Серверы — это Deployment с постепенным обновлением (rolling update), PodDisruptionBudget и тремя проверками состояния.
- Воркеры — это отдельный StatefulSet на каждый пул, потому что у воркера постоянное имя и собственный диск. При остановке они возвращают свою работу в течение 60 секунд, отведённых на завершение.
- Поды работают от имени пользователя 10001, с корневой файловой системой только для чтения, без capabilities и со стандартным профилем seccomp. Токена API Kubernetes у них нет.
- NetworkPolicy разрешает входящий трафик только на HTTP-порт серверов.
- `metrics.serviceMonitor.enabled` создаёт ServiceMonitor для Prometheus Operator.

## Что проверено

`scripts/helm-e2e.mjs` устанавливает чарт в k3s, небольшой, но полноценный Kubernetes, с двумя серверами и двумя воркерами. Скрипт создаёт резервную копию, принудительно завершает каждый под воркера, перезапускает серверы под нагрузкой и выполняет восстановление на момент времени. CI повторяет это при каждом изменении.

**Не проверено:** кластеры из нескольких узлов, управляемые сервисы Kubernetes, ingress-контроллеры и ServiceMonitor.
