---
title: API и командная строка
description: Как автоматизировать всё, что умеет консоль.
order: 19
section: Operate
source: c4555322072c
---

## API

Консоль использует тот же публичный API. Документ OpenAPI доступен по адресу `/api/docs/json`, версия для просмотра в браузере — по адресу `/api/docs`.

```bash
curl -H "Authorization: Bearer $TOKEN" https://walquor.example.com/api/v1/orgs/acme/instances
```

Токены создаются на странице _Members_. Токен принадлежит одной организации, у него есть роль и срок действия. Он показывается один раз, а хранится только его хеш.

Длительные операции возвращают `jobId`. Чтобы получать состояние и журнал, периодически запрашивайте `/jobs/{id}?after=<last event id>`.

У ошибок есть постоянный код `code`, понятное сообщение `message` и, где это полезно, подсказка `hint`:

```json
{
  "error": {
    "code": "time_not_covered",
    "message": "No backup and WAL chain covers 2027-01-31T10:20:30.000Z",
    "hint": "Pick a time inside one of the recovery windows shown on the timeline.",
    "requestId": "…"
  }
}
```

## Командная строка

Клиент входит в образ:

```bash
alias walquor='docker run --rm -it -e WALQUOR_URL -e WALQUOR_TOKEN -e WALQUOR_ORG ghcr.io/dev-break/walquor:0.1.0'
export WALQUOR_URL=https://walquor.example.com WALQUOR_TOKEN=wqt_… WALQUOR_ORG=acme

walquor status                       # код возврата 2, если что-то требует внимания
walquor backup orders --type incr    # следит за заданием; код возврата 1 при ошибке
walquor verify <backup-id>
walquor timeline orders
walquor restore orders --time 2027-01-31T10:20:30Z --to sandbox --keep 60
walquor download <backup-id> --artifact db:shop -o shop.dump
walquor help
```

Для скриптов добавьте `--json`.

Административные команды выполняются внутри контейнера сервера. Им нужны его переменные окружения, а не токен:

```bash
docker compose exec walquor walquor admin reset-password you@example.com
docker compose exec walquor walquor admin verify-audit
```

## Экспорт

_Settings → Export_ или `/orgs/{org}/export/{backups|operations|reports|configuration}`: JSON без секретов. Журнал аудита доступен также в формате CSV.

## Вывод сервера из эксплуатации

_Instance → Decommission_ прекращает резервное копирование и архивирование, освобождает слот репликации, а резервные копии сохраняет или удаляет — на ваш выбор. Сначала выгрузите в виде переносимого дампа всё, что вам ещё понадобится. В отчёте о выводе из эксплуатации указано, что удалено, что ещё существует и почему.
