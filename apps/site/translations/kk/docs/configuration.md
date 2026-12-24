---
title: Баптаулар анықтамалығы
description: Барлық орта айнымалылары.
order: 20
section: Reference
source: 73949ab1202b
---

Кестеде * белгісі қойылған айнымалыларды файлдан да оқуға болады: `WALQUOR_MASTER_KEY_FILE=/run/secrets/key`.

| Айнымалы | Әдепкі мәні | Мақсаты |
|---|---|---|
| `WALQUOR_ROLE` | `all` | `all`, `server` немесе `worker` |
| `WALQUOR_DATABASE_URL`* | – | метадеректер PostgreSQL-і (серверлер) |
| `WALQUOR_MASTER_KEY`* | `all` рөлінде автоматты түрде жасалады | 32 байт, base64 немесе hex |
| `WALQUOR_MASTER_KEYS_PREVIOUS` | – | кілтті ауыстыру кезіндегі ескі кілттер, үтірмен бөлінеді |
| `WALQUOR_SETUP_TOKEN`* | автоматты түрде жасалып, журналға шығарылады | бірінші әкімшіге арналған токен |
| `WALQUOR_PUBLIC_URL` | `http://localhost:8080` | пайдаланушыларға, cookie файлдарына және хабарландыруларға арналған мекенжай |
| `WALQUOR_HOST`, `WALQUOR_PORT` | `0.0.0.0`, `8080` | тыңдалатын мекенжай |
| `WALQUOR_TRUST_PROXY` | – | проксилер саны немесе желілер тізімі |
| `WALQUOR_DATA_DIR` | `/var/lib/walquor` | тұрақты деректер |
| `WALQUOR_WORK_DIR` | `<data>/work` | қалпына келтіру мен WAL-дың уақытша деректері |
| `WALQUOR_RESTORE_DIR` | `<data>/restores` | қалпына келтірілген деректер каталогтары |
| `WALQUOR_FS_ROOTS` | `/backups` | каталог түріндегі қоймаларға рұқсат етілген түбірлік каталогтар |
| `WALQUOR_EGRESS_ALLOW`, `WALQUOR_EGRESS_DENY` | – | мекенжайлар, желілер немесе хост атаулары, үтірмен бөлінеді |
| `WALQUOR_SERVER_URL` | – | сервердің мекенжайы (воркерлер) |
| `WALQUOR_WORKER_TOKEN`* | – | тіркеу токені (воркерлер, алғашқы іске қосу) |
| `WALQUOR_WORKER_NAME` | хост атауы | пул ішінде қайталанбауы керек |
| `WALQUOR_WORKER_CONCURRENCY` | `2` | бір мезгілде орындалатын ауыр тапсырмалар саны |
| `WALQUOR_WORKER_WAL_STREAMS` | `16` | бір воркерге келетін WAL ағындарының саны |
| `WALQUOR_LEASE_SECONDS` | `45` | жауап бермей қалған воркердің жұмысы басқасына берілгенге дейінгі уақыт |
| `WALQUOR_METRICS_TOKEN`* | – | `/metrics` эндпоинтін қосады |
| `WALQUOR_METRICS_PUBLIC` | `false` | токенсіз `/metrics` |
| `WALQUOR_TELEGRAM_API_URL` | `https://api.telegram.org` | өзіңіз орнатқан Bot API серверіне немесе тесттерге арналған |
| `WALQUOR_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`* | – | бірыңғай кіру (single sign-on) |
| `WALQUOR_OIDC_DEFAULT_ROLE` | `none` | жаңа пайдаланушылардың рөлі: `none`, `viewer`, `operator`, `admin` |
| `WALQUOR_SCHEDULER_TICK_MS`, `WALQUOR_MONITOR_TICK_MS` | `5000`, `15000` | фондық циклдердің аралығы |
| `WALQUOR_LOG_LEVEL` | `info` | `trace` деңгейінен `fatal` деңгейіне дейін |
| `WALQUOR_PG_BIN_ROOT` | `/usr/lib/postgresql` | әр негізгі нұсқаға бір ішкі каталогы бар каталог |

Walquor телеметрия жібермейді. Ол тек сіз баптаған жерлерге қосылады: дерекқорларға, қоймаларға, хабарландыру арналарына және сәйкестендіру провайдеріне.
