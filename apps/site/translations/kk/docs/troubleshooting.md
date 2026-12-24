---
title: Ақауларды жою
description: Жиі кездесетін хабарлар және не істеу керек.
order: 24
section: Reference
source: bf9b9a9a078e
---

| Хабар | Себебі және шешімі |
|---|---|
| _Connections to … are not allowed by the egress policy_ | бұл — loopback, link-local немесе метадеректер сервисінің мекенжайы. Сервердің желідегі мекенжайын немесе `WALQUOR_EGRESS_ALLOW` айнымалысын пайдаланыңыз |
| *no pg_hba.conf entry for replication connection* | физикалық көшірмелерге бөлек `replication` жолы керек, [PostgreSQL-ді қосу](connect-postgresql.md) бөлімін қараңыз |
| _Host name … cannot be resolved_ | атауды мекенжайға браузеріңіз емес, воркер түрлендіреді. Екі контейнерді де бір Docker желісіне қосыңыз |
| _The source removed WAL that the backup still needed_ | WAL архивтеу болмаса, ұзақ көшірме аяқталмай тұрып, оған керек WAL бастапқы серверден жойылып кетуі мүмкін. Архивтеуді қосыңыз немесе `wal_keep_size` мәнін арттырыңыз |
| _The source has no complete WAL summaries_ | `summarize_wal` жақында ғана қосылған немесе WAL жиынтықтары (summaries) жойылған. Толық көшірме жасаңыз |
| _Replication slot … was invalidated_ | архивтеу үзілген кезде `max_slot_wal_keep_size` рұқсат еткеннен көп WAL жиналып қалған. Жаңа толық көшірме автоматты түрде басталады |
| _The server is a different PostgreSQL cluster_ | жүйелік идентификатор өзгерген, мысалы, `initdb` немесе `pg_upgrade` орындалғаннан кейін. Жаңа инстанс тіркеңіз |
| _Object … is damaged: decryption failed_ | қоймадағы байттар өзгерген. Көшірменің данасы басқа қоймада болса, Walquor соны пайдаланып, бүлінгенін жөндейді. Қойма біреу ғана болса, бұл көшірме жоғалды: жаңасын жасаңыз. Қойманы тексеріңіз |
| _The available private keys cannot decrypt …_ | сақтық көшірме басқа кілтпен жасалған. Бастапқы орнатылымның қалпына келтіру жинағын (recovery kit) импорттаңыз |
| _This worker has no PostgreSQL N binaries_ | бейнеде бұл негізгі нұсқа жоқ |
| _The worker needs about … of temporary space_ | тексеруге кластердің көлеміндей, ал инкременттік тізбектерге одан екі есе көп орын керек. `WALQUOR_WORK_DIR` орнын ұлғайтыңыз немесе басқа пул пайдаланыңыз |
| _database locale is incompatible with operating system_ | локаль деректері жоқ өзгертілген бейне. Ресми бейнеде glibc локальдарының бәрі бар |
| _Secret was encrypted with an unknown master key_ | `WALQUOR_MASTER_KEY` өзгерген. Ескі кілтті `WALQUOR_MASTER_KEYS_PREVIOUS` мәніне қойыңыз |
| _Jobs are waiting for a worker_ | пулдың бірде-бір воркері байланыста емес немесе воркер жаңа тапсырма алмау күйінде (draining) |
| _Missing request header x-walquor-request_ | скрипт браузер сессиясын пайдаланып тұр. API токенін пайдаланыңыз |

## Бастапқы баптау токені жоғалса

Әзірге бірде-бір пайдаланушы жоқ болса, токен әр іске қосу сайын жаңасымен ауыстырылады: `docker compose restart walquor` орындап, журналды оқыңыз. Coolify, бірнеше сервер және Kubernetes нұсқаулықтарындағыдай `WALQUOR_SETUP_TOKEN` орнатқан болсаңыз, токен — сол мән, журналда ол көрсетілмейді.

## Құпиясөз ұмытылса

`docker compose exec walquor walquor admin reset-password you@example.com`

## Бастапқы сервердің дискісі толып бара жатса

1. Инстанс бетіндегі _Held back on the source_ (бастапқы серверде жиналған WAL) мәнін тексеріңіз.
2. Мүмкін болса, қойманың немесе воркерлердің ақауын жойыңыз. Сонда слот алға жылжиды және PostgreSQL WAL-ды өзі жояды.
3. Төтенше жағдайда бастапқы сервердегі слотты жойыңыз. **Бұл келесі толық көшірмеге дейін үздіксіз қалпына келтіру мүмкіндігін тоқтатады:**

   ```sql
   SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name LIKE 'walquor_%' AND NOT active;
   CHECKPOINT;
   ```

   Бұл команда осы сервердегі Walquor-дың барлық белсенді емес слотын жояды. Сервермен Walquor-дың екінші орнатылымы да жұмыс істесе, өз слотыңызды толық атауы бойынша жойыңыз.

## Ақау туралы хабарлау

Нұсқаны, сұраныс немесе тапсырма ID-ін және тапсырма журналын қоса жіберіңіз. Журналдардан құпиялар алып тасталады, бірақ жарияламас бұрын оларды өзіңіз оқып шығыңыз.
