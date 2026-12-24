# Translations of the website

`docs/` and `CHANGELOG.md` in English are the source. Every file has a translation in `ru/` and `kk/` under the same path.

When you change an English text, update the translations if you can. If not, nothing breaks: the website shows readers that the translation is older. `node scripts/translations.mjs` lists such files and checks the current ones. After updating a translation, run `node scripts/translations.mjs --stamp <file>`.

## Rules

- Translate the meaning, not the words. Write short, plain sentences for administrators and developers. Do not add, soften or drop a warning.
- Keep the structure: the same headings in the same order, the same lists, tables and rows, the same links and addresses.
- Keep code blocks, inline code, commands, file names, variables and error codes unchanged. Only comments in code blocks may be translated.
- The console of Walquor is in English. Keep the names of its pages, fields and buttons in English, exactly as the original writes them. Add a translation in brackets where it helps.
- Keep all numbers. Separate thousands with a non-breaking space (U+00A0) and use a decimal comma. Numbers in code stay as they are.
- In the front matter, translate `title` and `description`. Copy `order` and `section`.
- Product and technology names stay as they are: PostgreSQL, pgBackRest, Docker Compose, Object Lock, age.

## Terms

| English | Russian | Kazakh |
|---|---|---|
| backup (the result) | резервная копия | сақтық көшірме |
| to back up, backup (the process) | резервное копирование | сақтық көшірме жасау |
| full / incremental backup | полная / инкрементальная копия | толық / инкременттік көшірме |
| logical / physical | логический / физический | логикалық / физикалық |
| recovery, restore | восстановление | қалпына келтіру |
| point-in-time recovery | восстановление на момент времени | белгілі бір сәтке қалпына келтіру |
| test restore | тестовое восстановление | сынақ ретінде қалпына келтіру |
| verification, verified | проверка, проверена | тексеру, тексерілген |
| write-ahead log, WAL | журнал предзаписи, WAL | алдын ала жазу журналы, WAL |
| WAL archiving | архивирование WAL | WAL архивтеу |
| replication slot | слот репликации | репликация слоты |
| timeline (of the console) | шкала времени | уақыт шкаласы |
| timeline (of PostgreSQL) | линия времени | уақыт сызығы |
| gap | разрыв | үзік |
| storage | хранилище | қойма |
| copy, replica of a backup | экземпляр копии | көшірменің данасы |
| standby server | резервный сервер | резервтік сервер |
| source server | исходный сервер | бастапқы сервер |
| worker, pool | воркер, пул | воркер, пул |
| job | задание | тапсырма |
| lease, fencing token | аренда, fencing-токен | жалдау мерзімі (lease), fencing токені |
| policy | политика | саясат |
| schedule | расписание | іске қосу кестесі |
| retention | хранение, срок хранения | сақтау мерзімі |
| cleanup | очистка | тазалау |
| sandbox | изолированная среда (sandbox) | оқшауланған орта (sandbox) |
| recovery kit | аварийный комплект (recovery kit) | қалпына келтіру жинағы (recovery kit) |
| master key | главный ключ | басты кілт |
| encryption, decryption | шифрование, расшифровка | шифрлау, шифрын ашу |
| credentials | учётные данные | тіркелгі деректері |
| checksum | контрольная сумма | бақылау сомасы |
| alert, notification channel | оповещение, канал уведомлений | ескерту, хабарландыру арнасы |
| audit log | журнал аудита | аудит журналы |
| runbook | план действий при аварии | апат кезіндегі әрекет жоспары |
| lab | лаборатория | зертхана |
| load balancer | балансировщик нагрузки | жүктеме теңгергіш |
| deployment | развёртывание | орналастыру |
| to upgrade | обновить | жаңарту |

Address the reader formally: «вы» and «сіз».
