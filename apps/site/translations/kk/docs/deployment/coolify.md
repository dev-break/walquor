---
title: Coolify
description: Өнімді, зертхананы және веб-сайтты репозиторийден орналастыру.
order: 14
section: Deploy
source: 4cc762add293
---

Бұл үш бөліктің әрқайсысының өз Compose файлы бар. Оларды әртүрлі домендерде іске қосуға болады.

> [Зертхана](https://walquor-demo.devbreak.dev) мен [веб-сайт](https://walquor.devbreak.dev) осылай, Coolify 4.7.13 арқылы орналастырылған. Walquor-дың өзіне арналған қадамдар Coolify құжаттамасына сүйеніп жазылған. Coolify сервері арқылы орналастыру **автоматты тесттерге кірмейді**.

## Walquor

1. _New Resource → Public Git Repository_, build pack — _Docker Compose_, base directory — `/`, compose file — `/compose.yaml`.
2. Орта айнымалылары:

 | Айнымалы | Мәні |
|---|---|
 | `WALQUOR_DB_PASSWORD` | кездейсоқ мән, мысалы, `openssl rand -hex 24` |
 | `WALQUOR_MASTER_KEY` | `openssl rand -base64 32`. Оны Coolify-дан тыс жерде де сақтаңыз |
 | `WALQUOR_SETUP_TOKEN` | кездейсоқ мән; алғашқы кіру үшін бір рет керек |
 | `WALQUOR_PUBLIC_URL` | `https://walquor.example.com` |
 | `WALQUOR_TRUST_PROXY` | `1` |

3. `walquor` сервисіне `https://walquor.example.com:8080` доменін тағайындаңыз. Порт Coolify проксиіне контейнердің қай портты тыңдап тұрғанын көрсетеді. Хостта 8080 порты бос болмаса, `ports` жазбасын алып тастаңыз.
4. Орналастырыңыз да, `/setup` бетін ашыңыз.

### Coolify басқаратын дерекқорларға қосылу

Walquor ресурсында _Connect to predefined network_ параметрін қосыңыз. Дерекқордың хост атауы — оның ішкі URL мекенжайында көрсетілген контейнер атауы. Бұл үшін дерекқорларды жалпыға ашық етпеңіз.

Физикалық көшірмелер үшін `pg_hba.conf` файлында репликацияға арналған жол керек. Ресми бейнелер репликацияға тек контейнердің өзінен рұқсат береді. Мына жолды қосыңыз:

```bash
docker exec <database-container> bash -c 'echo "host replication walquor all scram-sha-256" >> "$PGDATA/pg_hba.conf"'
docker exec <database-container> psql -U postgres -c 'select pg_reload_conf()'
```

Бұл мүмкін болмаса, логикалық саясатты пайдаланыңыз. Ол үшін ештеңе өзгертудің қажеті жоқ.

### Қойма

Сақтық көшірме дерекқормен бір машинада тұрса, машинамен бірге жоғалады. Бірінші немесе екінші қойма ретінде басқа провайдердегі S3 бакетін пайдаланыңыз.

## Disaster Recovery Lab

1. _New Resource → Public Git Repository_, build pack — _Docker Compose_, base directory — `/deploy/lab`, compose file — `/compose.yaml`. Base directory ретінде `/` көрсетілсе, жинау процесі өз файлдарын таппайды.
2. `lab` сервисіне 8090 портымен `https://lab.example.com` доменін қосыңыз. Coolify `www` бар мекенжай қосып қойса, оны алып тастаңыз.
3. `LAB_TRUST_PROXY` мәнін `1` етіп орнатыңыз. Барлық құпиясөз бен кілтті Coolify өзі жасайды.
4. Міндетті емес: `walquor` сервисіне 8080 портымен екінші домен қосыңыз және `LAB_WALQUOR_PUBLIC_URL` мәніне сол доменнің мекенжайын жазыңыз. Сонда келушілер тек оқуға арналған консольді және оның ортақ құпиясөзін көреді.
5. Орналастырыңыз да, тексеріңіз: `node scripts/lab-e2e.mjs https://lab.example.com --one-by-one`

Coolify әр контейнерді интернетке шығатын қосымша желіге қосады. Сондықтан ішкі контейнерлердің [оқшаулануы](../lab.md#isolation) мұнда кәдімгі Docker Compose-тағыдан әлсіз.

**Зертхананы нақты орнатылымыңызбен ешқашан байланыстырмаңыз және онда нақты тіркелгі деректерін ешқашан пайдаланбаңыз.** [Зертхана](../lab.md) бөлімін қараңыз.

## Веб-сайт

_New Resource → Public Git Repository_, build pack — _Docker Compose_, base directory — `/deploy/site`, compose file — `/compose.yaml`, `site` сервисі үшін 8080 портымен домен. `SITE_URL` мәніне сайттың мекенжайын жазыңыз. Зертханаға сілтеме көрсету үшін `PUBLIC_LAB_URL` мәнін орнатыңыз.

Жария Git көзі бар ресурс өздігінен жаңартылмайды: `main` тармағы өзгергеннен кейін _Redeploy_ батырмасын басыңыз. Әр өзгеріс автоматты түрде орналастырылуы үшін Coolify жүйесіне GitHub қолданбасын орнатыңыз (_Sources_), оны ресурстың _Git Source_ бөлімінде таңдаңыз және _Auto deploy_ параметрін қосулы қалдырыңыз. Жария репозиторий үшін _Preview Deployments_ мүмкіндігін қоспаңыз, сонда бөтен адамдардың pull request сұраулары сіздің серверіңізде ешқашан жиналмайды.

Веб-сайттың өзінде аналитика жоқ. Оның алдында Cloudflare тұрса және Cloudflare Web Analytics қосулы болса, Cloudflare бір скрипт кірістіреді. Контент қауіпсіздігі саясаты (Content Security Policy) сырттан келетін скрипттердің тек осыған рұқсат береді, басқаларына тыйым салады.
