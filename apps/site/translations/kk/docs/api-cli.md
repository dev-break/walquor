---
title: API және командалық жол
description: Консоль істей алатынның бәрін автоматтандыру.
order: 19
section: Operate
source: c4555322072c
---

## API

Консоль де осы жалпыға ашық API-ді пайдаланады. OpenAPI құжаты `/api/docs/json` мекенжайында, ал оның браузерде қарауға арналған нұсқасы `/api/docs` мекенжайында орналасқан.

```bash
curl -H "Authorization: Bearer $TOKEN" https://walquor.example.com/api/v1/orgs/acme/instances
```

Токендерді _Members_ бөлімінде жасаңыз. Токен бір ұйымға тиесілі, оның рөлі мен жарамдылық мерзімі бар. Ол бір рет қана көрсетіледі және тек хэш түрінде сақталады.

Ұзақ операциялар `jobId` қайтарады. Күйі мен журналын білу үшін `/jobs/{id}?after=<last event id>` мекенжайына сұраныс жіберіп тұрыңыз.

Қателерде тұрақты `code`, түсінікті `message` және пайдалы болған жағдайда `hint` болады:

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

## Командалық жол

Клиент бейненің құрамына кіреді:

```bash
alias walquor='docker run --rm -it -e WALQUOR_URL -e WALQUOR_TOKEN -e WALQUOR_ORG ghcr.io/dev-break/walquor:0.1.0'
export WALQUOR_URL=https://walquor.example.com WALQUOR_TOKEN=wqt_… WALQUOR_ORG=acme

walquor status                       # бірдеңеге назар аудару керек болса, шығу коды 2
walquor backup orders --type incr    # тапсырманы соңына дейін бақылайды; сәтсіз болса, шығу коды 1
walquor verify <backup-id>
walquor timeline orders
walquor restore orders --time 2027-01-31T10:20:30Z --to sandbox --keep 60
walquor download <backup-id> --artifact db:shop -o shop.dump
walquor help
```

Скрипттер үшін `--json` қосыңыз.

Әкімшілік командалар сервер контейнерінің ішінде орындалады. Оларға токен емес, сол контейнердің орта айнымалылары керек:

```bash
docker compose exec walquor walquor admin reset-password you@example.com
docker compose exec walquor walquor admin verify-audit
```

## Экспорт

_Settings → Export_ немесе `/orgs/{org}/export/{backups|operations|reports|configuration}`: құпиялар қосылмаған JSON. Аудит журналын CSV түрінде де алуға болады.

## Серверді пайдаланудан шығару

_Instance → Decommission_ сақтық көшірмелер мен архивтеуді тоқтатады, репликация слотын босатады, ал сақтық көшірмелерді қалдырады немесе жояды. Әлі керек болатынның бәрін алдымен тасымалданатын дамп түрінде экспорттаңыз. Пайдаланудан шығару туралы есепте не жойылғаны, не қалғаны және неліктен қалғаны көрсетіледі.
