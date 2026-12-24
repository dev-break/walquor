---
title: Мониторинг
description: Метрикалар, журналдар, Grafana және ескерту ережелері.
order: 17
section: Operate
source: 44f6a3a39752
---

Walquor-дың өз ескертулері бар, оған мониторинг жүйесі қажет емес. Сыртқы жүйе Walquor өзі істей алмайтын бір нәрсені қосады: Walquor-дың тоқтап қалғанын байқайды.

## Метрикалар

`WALQUOR_METRICS_TOKEN` мәнін орнатып, метрикаларды `/metrics` мекенжайынан жинаңыз:

```yaml
scrape_configs:
  - job_name: walquor
    authorization: { credentials: <token> }
    static_configs: [{ targets: ["walquor:8080"] }]
```

Токен орнатылмаса, эндпоинт өшірулі болады. `WALQUOR_METRICS_PUBLIC=true` оны токенсіз ашады.

| Метрика | Мағынасы |
|---|---|
| `walquor_rpo_estimated_seconds`, `walquor_rpo_target_seconds` | қалпына келтіруге болатыны дәлелденген соңғы сәттен бері өткен уақыт және мақсатты мән |
| `walquor_rto_measured_seconds`, `walquor_rto_target_seconds` | соңғы нақты қалпына келтірудің уақыты және мақсатты мән |
| `walquor_last_backup_timestamp_seconds`, `walquor_last_verified_timestamp_seconds` | соңғы сақтық көшірме, сынақ ретінде соңғы сәтті қалпына келтіру |
| `walquor_wal_streaming`, `walquor_wal_receive_lag_bytes`, `walquor_wal_archive_lag_bytes` | ағынның күйі; _қабылданған_ және _қоймаға жазылған_ WAL-ға дейінгі қашықтық |
| `walquor_wal_slot_retained_bytes`, `walquor_wal_pending_segments`, `walquor_wal_gaps` | бастапқы сервердегі WAL, күтіп тұрған сегменттер, үзіктер |
| `walquor_storage_up`, `walquor_storage_used_bytes`, `walquor_storage_free_bytes` | қойма |
| `walquor_worker_up`, `walquor_worker_jobs`, `walquor_worker_work_free_bytes` | воркерлер |
| `walquor_jobs`, `walquor_job_queue_oldest_seconds`, `walquor_jobs_finished_24h`, `walquor_job_duration_seconds` | кезек |
| `walquor_http_request_duration_seconds`, `walquor_process_*` | API және процесс |

Белгілерде (labels) ID-лер, воркерлер мен пулдардың атаулары болады. Оларда хост, дерекқор немесе пайдаланушы атаулары жоқ. Жалпы мәндер дерекқордан алынады, сондықтан әр сервер бірдей мәндерді береді: тек біреуінен жинаңыз немесе `max` арқылы біріктіріңіз.

Дайын файлдар: `deploy/monitoring/alerts.yaml` және `deploy/monitoring/grafana-dashboard.json`.

## Журналдар

Стандартты шығысқа әр жолда бір JSON нысаны жазылады. `requestId` жауаптың `x-request-id` тақырыбында, аудит журналында, сұраныс бастаған тапсырмаларда (`correlationId`) және воркердің журнал жолдарында болады. Осылайша бір әрекетті барлық құрамдас бөлік бойынша қадағалауға болады.

Әр жол жазылмай тұрып, одан белгілі құпиялар мен құпияға тән үлгілер алып тасталады.

OpenTelemetry арқылы үлестірілген трассалау (distributed tracing) іске асырылмаған.

## Хабарландырулар

_Alerts → Add channel_: Telegram, электрондық пошта (SMTP) немесе webhook.

- Бір мәселе қанша рет байқалса да, бір ғана ескерту ашылады. Әр 12 сағат сайын еске салу жіберіледі. Себебі жойылғанда, ескерту өздігінен жабылады және сізге хабар келеді.
- Бір арнаға минутына ең көбі 20 хабар жіберіледі. Қалғандары күтеді.
- Хабар жеткізілмесе, барлығы сегізге дейін әрекет жасалады. Жіберу тарихы әр ескертудің жанында көрсетіледі.
- Webhook сұраныстарына қол қойылады: `x-walquor-signature: sha256=<HMAC of the body>`.

Ескерту мына жағдайларда жіберіледі: сәтсіз сақтық көшірмелер, сәтсіз тексерулер, RPO немесе RTO мәнінің асып кетуі, WAL ағынының үзілуі, WAL-дың бастапқы серверде жиналып қалуы, WAL үзіктері, қайшы WAL, бүлінген көшірме даналары, көшірмені басқа қоймаға көшірудің сәтсіз аяқталуы, байланыс орнату мүмкін емес серверлер, қолжетімсіз қойма, дискідегі орынның аздығы, байланыста жоқ воркерлер және ешкім алмаған тапсырмалар.
