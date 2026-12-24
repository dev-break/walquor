---
title: Coolify
description: Развёртывание продукта, лаборатории и сайта из репозитория.
order: 14
section: Deploy
source: 47cad9014d6d
---

Все три части — это отдельные файлы Compose, и работать они могут на разных доменах.

> [Лаборатория](https://walquor-demo.devbreak.dev) и [сайт](https://walquor.devbreak.dev) развёрнуты именно так, с Coolify 4.7.13. Шаги для самого Walquor составлены по документации Coolify. Развёртывание через сервер Coolify **не входит в автоматические тесты**.

## Walquor

1. _New Resource → Public Git Repository_, build pack _Docker Compose_, базовый каталог `/`, файл Compose `/compose.yaml`.
2. Переменные окружения:

 | Переменная | Значение |
|---|---|
 | `WALQUOR_DB_PASSWORD` | случайное, например `openssl rand -hex 24` |
 | `WALQUOR_MASTER_KEY` | `openssl rand -base64 32`. Сохраните ключ ещё и вне Coolify |
 | `WALQUOR_SETUP_TOKEN` | случайное; понадобится один раз, при первом входе |
 | `WALQUOR_PUBLIC_URL` | `https://walquor.example.com` |
 | `WALQUOR_TRUST_PROXY` | `1` |

3. Назначьте сервису `walquor` домен `https://walquor.example.com:8080`. По порту прокси Coolify узнаёт, где слушает контейнер. Если порт 8080 на хосте уже занят, удалите раздел `ports`.
4. Запустите развёртывание и откройте `/setup`.

### Доступ к базам данных, которыми управляет Coolify

Включите _Connect to predefined network_ для ресурса Walquor. Имя хоста базы данных — это имя контейнера, оно указано в её внутреннем URL. Не открывайте ради этого базы данных в интернет.

Для физического резервного копирования нужна строка о репликации в `pg_hba.conf`. Официальные образы разрешают репликацию только из самого контейнера. Добавьте строку:

```bash
docker exec <database-container> bash -c 'echo "host replication walquor all scram-sha-256" >> "$PGDATA/pg_hba.conf"'
docker exec <database-container> psql -U postgres -c 'select pg_reload_conf()'
```

Если это невозможно, используйте политику с логическим резервным копированием. Для неё ничего менять не нужно.

### Хранилище

Резервная копия на той же машине, что и база данных, погибнет вместе с этой машиной. Используйте в качестве первого или второго хранилища бакет S3 у другого провайдера.

## Лаборатория (Disaster Recovery Lab)

1. _New Resource → Public Git Repository_, build pack _Docker Compose_, базовый каталог `/deploy/lab`, файл Compose `/compose.yaml`. С базовым каталогом `/` сборка не найдёт свои файлы.
2. Назначьте сервису `lab` домен `https://lab.example.com` с портом 8090. Если Coolify добавит адрес с `www`, удалите его.
3. Задайте для `LAB_TRUST_PROXY` значение `1`. Все пароли и ключи Coolify создаст сам.
4. По желанию: назначьте сервису `walquor` второй домен с портом 8080 и укажите его адрес в `LAB_WALQUOR_PUBLIC_URL`. Тогда посетители увидят консоль в режиме только для чтения и общий пароль к ней.
5. Разверните лабораторию и проверьте её: `node scripts/lab-e2e.mjs https://lab.example.com --one-by-one`

Coolify подключает каждый контейнер к дополнительной сети, из которой есть выход в интернет. Поэтому [изоляция](../lab.md#isolation) внутренних контейнеров там слабее, чем с обычным Docker Compose.

**Никогда не подключайте лабораторию к своей рабочей установке и никогда не используйте в ней настоящие учётные данные.** См. [описание лаборатории](../lab.md).

## Сайт

_New Resource → Public Git Repository_, build pack _Docker Compose_, базовый каталог `/deploy/site`, файл Compose `/compose.yaml`, домен с портом 8080 для сервиса `site`. Укажите в `SITE_URL` адрес сайта, а в `PUBLIC_LAB_URL` — адрес лаборатории, если на сайте нужна ссылка на неё.

На самом сайте аналитики нет. Если перед ним стоит Cloudflare и в нём включена Web Analytics, Cloudflare вставляет один скрипт. Политика безопасности содержимого (CSP) разрешает этот скрипт и никакие другие внешние скрипты.
