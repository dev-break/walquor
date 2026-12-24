---
title: Справочник по настройке
description: Все переменные окружения.
order: 20
section: Reference
source: 73949ab1202b
---

Значения переменных, отмеченных знаком *, можно также читать из файла: `WALQUOR_MASTER_KEY_FILE=/run/secrets/key`.

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `WALQUOR_ROLE` | `all` | `all`, `server` или `worker` |
| `WALQUOR_DATABASE_URL`* | – | PostgreSQL для метаданных (серверы) |
| `WALQUOR_MASTER_KEY`* | создаётся при роли `all` | 32 байта, base64 или hex |
| `WALQUOR_MASTER_KEYS_PREVIOUS` | – | прежние ключи на время смены, через запятую |
| `WALQUOR_SETUP_TOKEN`* | создаётся и выводится в журнал | токен для первого администратора |
| `WALQUOR_PUBLIC_URL` | `http://localhost:8080` | адрес для пользователей, cookie и уведомлений |
| `WALQUOR_HOST`, `WALQUOR_PORT` | `0.0.0.0`, `8080` | адрес, на котором принимаются соединения |
| `WALQUOR_TRUST_PROXY` | – | число прокси или список сетей |
| `WALQUOR_DATA_DIR` | `/var/lib/walquor` | постоянные данные |
| `WALQUOR_WORK_DIR` | `<data>/work` | временные данные восстановления и WAL |
| `WALQUOR_RESTORE_DIR` | `<data>/restores` | восстановленные каталоги данных |
| `WALQUOR_FS_ROOTS` | `/backups` | разрешённые корневые каталоги для хранилищ в файловой системе |
| `WALQUOR_EGRESS_ALLOW`, `WALQUOR_EGRESS_DENY` | – | адреса, сети или имена хостов через запятую |
| `WALQUOR_SERVER_URL` | – | адрес сервера (воркеры) |
| `WALQUOR_WORKER_TOKEN`* | – | токен регистрации (воркеры, первый запуск) |
| `WALQUOR_WORKER_NAME` | имя хоста | не должно повторяться внутри пула |
| `WALQUOR_WORKER_CONCURRENCY` | `2` | сколько тяжёлых заданий выполняется одновременно |
| `WALQUOR_WORKER_WAL_STREAMS` | `16` | число потоков WAL на один воркер |
| `WALQUOR_LEASE_SECONDS` | `45` | через сколько секунд работа замолчавшего воркера передаётся другому |
| `WALQUOR_METRICS_TOKEN`* | – | включает `/metrics` |
| `WALQUOR_METRICS_PUBLIC` | `false` | `/metrics` без токена |
| `WALQUOR_TELEGRAM_API_URL` | `https://api.telegram.org` | для собственного сервера Bot API или тестов |
| `WALQUOR_OIDC_ISSUER`, `_CLIENT_ID`, `_CLIENT_SECRET`* | – | единый вход (SSO) |
| `WALQUOR_OIDC_DEFAULT_ROLE` | `none` | роль для новых пользователей: `none`, `viewer`, `operator`, `admin` |
| `WALQUOR_SCHEDULER_TICK_MS`, `WALQUOR_MONITOR_TICK_MS` | `5000`, `15000` | интервалы фоновых циклов |
| `WALQUOR_LOG_LEVEL` | `info` | от `trace` до `fatal` |
| `WALQUOR_PG_BIN_ROOT` | `/usr/lib/postgresql` | каталог, в котором для каждой основной версии есть свой подкаталог |

Walquor не отправляет телеметрию. Он обращается только к тому, что вы настроили: к базам данных, хранилищам, каналам уведомлений и провайдеру удостоверений.
