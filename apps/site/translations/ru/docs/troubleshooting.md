---
title: Устранение неполадок
description: Частые сообщения и что с ними делать.
order: 24
section: Reference
source: bf9b9a9a078e
---

| Сообщение | Причина и решение |
|---|---|
| _Connections to … are not allowed by the egress policy_ | это адрес loopback, link-local или службы метаданных. Укажите сетевой адрес сервера или используйте `WALQUOR_EGRESS_ALLOW` |
| *no pg_hba.conf entry for replication connection* | для физического резервного копирования нужна отдельная строка `replication`, см. [Подключение PostgreSQL](connect-postgresql.md) |
| _Host name … cannot be resolved_ | имя преобразует в адрес воркер, а не ваш браузер. Подключите оба контейнера к одной сети Docker |
| _The source removed WAL that the backup still needed_ | без архивирования WAL исходный сервер может удалить WAL раньше, чем закончится долгое резервное копирование. Включите архивирование или увеличьте `wal_keep_size` |
| _The source has no complete WAL summaries_ | параметр `summarize_wal` включён совсем недавно, или файлы сводок удалены. Создайте полную копию |
| _Replication slot … was invalidated_ | за время перерыва в архивировании накопилось больше WAL, чем допускает `max_slot_wal_keep_size`. Новая полная копия начнёт создаваться автоматически |
| _The server is a different PostgreSQL cluster_ | системный идентификатор изменился, например после `initdb` или `pg_upgrade`. Зарегистрируйте новый сервер |
| _Object … is damaged: decryption failed_ | байты в хранилище изменились. Если экземпляр есть в другом хранилище, Walquor использует его и исправляет повреждённый. Если хранилище одно, эта копия потеряна: создайте новую. Проверьте хранилище |
| _The available private keys cannot decrypt …_ | резервная копия создана с другим ключом. Импортируйте аварийный комплект (recovery kit) той установки, где она создана |
| _This worker has no PostgreSQL N binaries_ | в образе нет этой основной версии |
| _The worker needs about … of temporary space_ | для проверки нужно место, равное размеру кластера, а для инкрементальных цепочек — вдвое больше. Увеличьте `WALQUOR_WORK_DIR` или используйте другой пул |
| _database locale is incompatible with operating system_ | в собственном образе нет данных локалей. Официальный образ содержит все локали glibc |
| _Secret was encrypted with an unknown master key_ | `WALQUOR_MASTER_KEY` изменился. Укажите прежний ключ в `WALQUOR_MASTER_KEYS_PREVIOUS` |
| _Jobs are waiting for a worker_ | ни один воркер пула не на связи, или воркер выводится из работы (_Drain_) |
| _Missing request header x-walquor-request_ | скрипт использует сессию браузера. Используйте токен API |

## Токен первоначальной настройки потерян

Пока нет ни одного пользователя, токен заменяется при каждом запуске: выполните `docker compose restart walquor` и прочитайте журнал. Если вы задали `WALQUOR_SETUP_TOKEN`, как в инструкциях для Coolify, нескольких серверов и Kubernetes, токеном служит это значение, и в журнале его нет.

## Забыт пароль

`docker compose exec walquor walquor admin reset-password you@example.com`

## На исходном сервере заканчивается место на диске

1. Проверьте значение _Held back on the source_ (удерживается на исходном сервере) на странице сервера.
2. Если возможно, устраните проблему с хранилищем или воркерами. Тогда слот сдвинется вперёд, и PostgreSQL удалит WAL.
3. В крайнем случае удалите слот на исходном сервере. **Это прервёт непрерывное восстановление до следующей полной копии:**

   ```sql
   SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name LIKE 'walquor_%' AND NOT active;
   CHECKPOINT;
   ```

   Команда удаляет на этом сервере все неактивные слоты Walquor. Если с сервером работает и вторая установка Walquor, удалите свой слот по его полному имени.

## Как сообщить о проблеме

Укажите версию, идентификатор запроса или задания и приложите журнал задания. Секреты удаляются из журналов, но прочитайте их, прежде чем публиковать.
