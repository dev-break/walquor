---
title: Мониторинг
description: Метрики, журналы, Grafana и правила оповещений.
order: 17
section: Operate
source: 44f6a3a39752
---

В Walquor есть собственные оповещения, и отдельная система мониторинга ему не нужна. Внешняя система добавляет одно, чего Walquor сам не может: она заметит, что не работает сам Walquor.

## Метрики

Задайте `WALQUOR_METRICS_TOKEN` и собирайте метрики с `/metrics`:

```yaml
scrape_configs:
  - job_name: walquor
    authorization: { credentials: <token> }
    static_configs: [{ targets: ["walquor:8080"] }]
```

Без токена этот адрес отключён. `WALQUOR_METRICS_PUBLIC=true` открывает его без токена.

| Метрика | Что показывает |
|---|---|
| `walquor_rpo_estimated_seconds`, `walquor_rpo_target_seconds` | возраст последнего момента, на который доказуемо можно восстановиться, и целевое значение |
| `walquor_rto_measured_seconds`, `walquor_rto_target_seconds` | время последнего настоящего восстановления и целевое значение |
| `walquor_last_backup_timestamp_seconds`, `walquor_last_verified_timestamp_seconds` | последняя резервная копия, последнее успешное тестовое восстановление |
| `walquor_wal_streaming`, `walquor_wal_receive_lag_bytes`, `walquor_wal_archive_lag_bytes` | состояние потока; отставание по _принятому_ и по _сохранённому_ WAL |
| `walquor_wal_slot_retained_bytes`, `walquor_wal_pending_segments`, `walquor_wal_gaps` | WAL на исходном сервере, ожидающие сегменты, разрывы |
| `walquor_storage_up`, `walquor_storage_used_bytes`, `walquor_storage_free_bytes` | хранилище |
| `walquor_worker_up`, `walquor_worker_jobs`, `walquor_worker_work_free_bytes` | воркеры |
| `walquor_jobs`, `walquor_job_queue_oldest_seconds`, `walquor_jobs_finished_24h`, `walquor_job_duration_seconds` | очередь |
| `walquor_http_request_duration_seconds`, `walquor_process_*` | API и процесс |

Метки содержат идентификаторы, имена воркеров и имена пулов. Имён хостов, баз данных и пользователей в них нет. Общие значения берутся из базы данных, поэтому все серверы сообщают одно и то же: собирайте метрики с одного из них или агрегируйте с помощью `max`.

Готовые файлы: `deploy/monitoring/alerts.yaml` и `deploy/monitoring/grafana-dashboard.json`.

## Журналы

Walquor пишет в стандартный вывод по одному объекту JSON в строке. `requestId` есть в заголовке ответа `x-request-id`, в журнале аудита, в заданиях, которые запустил этот запрос (`correlationId`), и в строках журнала воркера. По нему можно проследить одно действие через все компоненты.

Известные секреты и типичные для них шаблоны удаляются из каждой строки до записи.

Распределённая трассировка с OpenTelemetry не реализована.

## Уведомления

_Alerts → Add channel_ (добавить канал): Telegram, электронная почта (SMTP) или webhook.

- Одна проблема открывает одно оповещение, сколько бы раз она ни обнаруживалась. Каждые 12 часов приходит напоминание. Когда причина устранена, оповещение закрывается само, и вы получаете об этом сообщение.
- В один канал уходит не больше 20 сообщений в минуту. Остальные ждут.
- Если доставка не удалась, делается всего до восьми попыток. История видна у каждого оповещения.
- Запросы webhook подписаны: `x-walquor-signature: sha256=<HMAC of the body>` (HMAC тела запроса).

Оповещения приходят в таких случаях: ошибка резервного копирования, неудачная проверка, превышение RPO или RTO, прерванное архивирование WAL, накопление WAL на исходном сервере, разрыв в WAL, конфликтующий WAL, повреждённый экземпляр копии, ошибка копирования между хранилищами, недоступный сервер, недоступное хранилище, нехватка места на диске, воркер не на связи и задания, которые никто не берёт.
