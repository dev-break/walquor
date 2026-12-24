---
title: Kubernetes
description: Helm арқылы орнату.
order: 16
section: Deploy
source: 6445e80d40aa
---

Чарт серверлер мен воркерлерді орналастырады. Ол PostgreSQL-ді орнатпайды. CloudNativePG сияқты операторды немесе басқарылатын дерекқорды пайдаланыңыз.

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

Бастапқы баптаудан кейін консольде пул жасап, оның тіркеу токенін құпия (Secret) ретінде сақтаңыз. Токенді пайдалану саны барлық репликаға жетуі керек:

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

## Құрылымы

- Серверлер — Deployment. Олар бірінен соң бірі жаңартылады (rolling update). Оларға disruption budget пен үш тексеру (probe) бапталған.
- Воркерлер — әр пулға бір StatefulSet, себебі воркердің тұрақты атауы және өз дискісі бар. Тоқтатылған кезде олар 60 секундтық мерзім ішінде (grace period) жұмысын қайтарып береді.
- Подтар 10001 пайдаланушысының атынан жұмыс істейді. Түбірлік файлдық жүйе тек оқуға ашық, capabilities берілмеген, seccomp профилі — әдепкі. Оларда Kubernetes API токені жоқ.
- NetworkPolicy кіріс трафикті тек серверлердің HTTP портына өткізеді.
- `metrics.serviceMonitor.enabled` Prometheus Operator үшін ServiceMonitor жасайды.

## Күйі

`scripts/helm-e2e.mjs` чартты екі сервермен және екі воркермен k3s-ке орнатады. Бұл — шағын, бірақ толыққанды Kubernetes. Скрипт сақтық көшірме жасайды, әр воркердің подын күштеп тоқтатады, серверлерді жүктеме кезінде қайта іске қосады және деректерді белгілі бір сәтке қалпына келтіреді. CI мұны әр өзгеріс үшін қайталайды.

**Тексерілмеген:** бірнеше түйіні бар кластерлер, басқарылатын Kubernetes сервистері, ingress контроллерлері және ServiceMonitor.
