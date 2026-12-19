# Файлове сховище (аналог GCS/S3 на власному залізі)

**Українська** · [English](README.en.md)

Node.js/TypeScript + PostgreSQL + nginx. Метадані — в Postgres, байти — на диску,
посилання — підписані HMAC-токени без стану в БД.

Його ж використовує [telegram-mcp-server](https://github.com/yuri-mish/telegram-mcp-server)
для надсилання файлів у Telegram.

## Склад

```
001_schema.sql          схема БД (002_migrate.sql — лише для старих баз)
src/config.ts           конфігурація, пул підключень
src/signing.ts          підписані токени (ротація ключів, ліміт розміру, jti)
src/storage.ts          диск, sha256, MIME за сигнатурою, дедуплікація, квоти, аудит
src/tarpack.ts          пакувальник архіву з випадковим доступом до членів
src/routes.ts           HTTP API
src/jobs/archive.ts     місячне архівування
src/jobs/restore.ts     відновлення з архіву + витіснення кешу
src/jobs/retention.ts   терміни, знищення, обрізання версій, GC, квоти
src/index.ts            сервер + планувальник
src/logging/            структуровані логи (pino), traceId, маскування секретів
nginx.conf              X-Accel-Redirect, ліміти, rate limit (шаблон для install.sh)
web/                    кабінет клієнта /v1/app і адмінка /v1/admin (React)
install.sh              встановлення на чистий сервер одним запуском
Dockerfile, docker-compose.yml   образ і запуск контейнера
deploy/                 хук розгортання (post-receive), logrotate
```

## Ключові рішення

**Логічний файл ≠ фізична версія.** `files` — це те, на що посилається ERP
(`owner_ref = 'order:8812'`). `file_versions` — конкретні байти. Перезапис не
руйнує історію: створюється версія N+1, `files.current_ver` перемикається.

**Посилання без стану.** Токен `kid.payload.hmac` несе операцію, id файлу,
термін, ліміт розміру і `jti`. Нічого не зберігається в БД, нічого не треба
чистити. Ключ ротується через `kid` — старі посилання доживають свій термін,
нові підписуються новим ключем.

**Байти віддає nginx.** Node перевіряє токен і ставить `X-Accel-Redirect`.
Range-запити, `sendfile`, keep-alive — усе на nginx. Node не тримає сокет
під час передачі 500 МБ.

**Архів із випадковим доступом.** Пакет — це нестиснутий `tar`, у якому кожен
член окремо стиснутий zstd. Штатний `tar -tvf` пакет читає, а один файл
дістається за `(offset, length)` через `fs.read` без розпакування решти.
Індекс зміщень лежить у `archive_packs.index_json`.

## Життєвий цикл файлу

```
POST /v1/files → uploadUrl
        │
   PUT /v1/upload/:token          tmp → sha256 → MIME → квота → rename → INSERT
        │
     tier = hot                    віддача через nginx, мілісекунди
        │
   12 місяців (bucket.archive_after)
        │
   1-го числа о 03:00              пакування в tar, верифікація, offsite, звільнення hot
        │
     tier = archived               GET повертає 202 + ставить у чергу
        │
   runRestoreWorker                витяг за offset, звірка sha256 → hot на 7 днів
        │
   expires_at минув                deleted_at = now(), purge_after = +30 днів
        │
   purgeDeleted                    фізичне знищення
```

## Встановлення на свій сервер

Потрібні: чистий сервер з Ubuntu 22.04 / 24.04, звичайний користувач з sudo (id 1000)
і домен для сховища (у прикладі `files.example.org`), A-запис якого вже вказує на сервер.

```bash
bash <(curl -fsSL https://github.com/yuri-mish/file-api-server/raw/main/install.sh)
```

Скрипт питає домен і робить решту: Docker, PostgreSQL, nginx і сертифікат HTTPS,
база з паролем і схема, ключ підпису посилань і пароль адмінки в `.env` (0600),
тека `/srv/storage`, збірка і запуск контейнера, ротація логів. Наприкінці друкує
адресу адмінки і пароль. Повторний запуск безпечний — ним же сервіс і оновлюється:
зроблені кроки пропускаються, наявні паролі й ключі не перезаписуються.

Далі: `https://files.example.org/v1/admin` — адмінка (бакети, клієнти, ключі);
`https://files.example.org/v1/app` — кабінет, де клієнт сам заливає файли й ділиться посиланнями.
Пошта клієнтам — необов'язково: `SMTP_*` у `~/file-api/.env`, потім `docker restart file-api`.

Як усе влаштовано: контейнер працює в мережі хоста на `127.0.0.1:32032` — так він бачить
PostgreSQL на `127.0.0.1`, а назовні його видно лише через nginx. Файли лежать у `/srv/storage`
(той самий шлях усередині контейнера): на нього вказують бакети в БД і `alias` у nginx,
звідки nginx сам віддає байти (X-Accel-Redirect). Логи — `docker logs file-api` і `~/file-api/logs/out.jsonl`.

Розгортання з робочої машини через `git push` з перевіркою і автоматичним відкатом —
`deploy/post-receive` (хук bare-репозиторію на сервері; шляхи в ньому під свій сервер).

## Логування

JSON-рядки в stdout (pino): `time`, `level`, `msg`, `module`, `op`, а в межах запиту —
`traceId`, `requestId`, `client`. Рівень — `LOG_LEVEL` (типово `info`).
Ідентифікатор трасування приймається з `traceparent`, `x-trace-id` або `x-request-id`
і повертається у відповіді (`x-trace-id`). Токени посилань, ключі, паролі й адреси пошти
в лог не потрапляють.

## Ключі клієнтів

Кожен клієнт сервісу має власний ключ (`Authorization: Bearer <ключ>` на `/v1/files*`).
У БД зберігається лише sha256 ключа.

```sql
-- видати ключ: показується ОДИН раз — одразу передайте клієнту
select create_api_key('erp');

-- список
select id, client, key_prefix, created_at, revoked_at from api_keys order by client, id;

-- ротація: видати новий, перевести клієнта на нього, відкликати старий
select create_api_key('erp');
update api_keys set revoked_at = now() where id = <старий id>;
```

Відкликаний ключ перестає діяти протягом хвилини (кеш у процесі).

## Приклади

```bash
# створення + аплоад
AUTH="Authorization: Bearer $API_KEY"   # потрібен для всіх /v1/files*

ID=$(curl -s -XPOST host/v1/files -H "$AUTH" -H 'content-type: application/json' \
  -d '{"bucket":"docs","originalName":"Акт №112.pdf","ownerRef":"order:8812",
       "tags":["акт","2026"],"meta":{"контрагент":"ТОВ Логістик","сума":48200},
       "comment":"підписаний скан"}')
curl -T akt.pdf "$(echo $ID | jq -r .uploadUrl)"

# посилання на 15 хв
curl -XPOST host/v1/files/<id>/sign -H "$AUTH" -H 'content-type: application/json' -d '{"ttlSeconds":900}'

# пошук за зв'язком з ERP і за meta
curl -H "$AUTH" "host/v1/files?ownerRef=order:8812"
psql -c "select id, original_name from files where meta @> '{\"контрагент\":\"ТОВ Логістик\"}'"
```

### Коротко: заливка одним запитом

Для сервер-сервер і скриптів (так працює telegram-mcp): файл створюється, байти приймаються,
у відповіді — готове посилання на читання. Ліміти, квота, MIME і дедуплікація — ті самі.

```bash
curl -T akt.pdf -H "$AUTH" --url-query "name=Акт 112.pdf" --url-query link=86400 host/v1/buckets/docs/upload
# або ім'я в шляху (у URL-кодуванні UTF-8): host/v1/buckets/docs/upload/akt-112.pdf?link=86400
# → 201 {"id":"…","size":48213,"sha256":"…","mime":"application/pdf","url":"host/v1/d/…",
#        "urlExpiresAt":"…","storedUntil":"…"}
```

- `?link=<сек>` — термін посилання (типово `DOWNLOAD_TTL`, максимум 7 днів), `?link=0` — без посилання; `?inline=1` — відкривати в браузері.
- `Idempotency-Key: <рядок>` — повтор того самого запиту (обрив, таймаут) не створить другий файл: відповідь 200 з тим самим `id` і свіжим посиланням.
- Невдала заливка не лишає порожнього файлу в бакеті.

Якщо байти заливає не той, хто має ключ (браузер, Claude через `curl -T`), — `POST /v1/files` з
`"download":{"ttlSeconds":86400}`: у відповіді разом з `uploadUrl` прийде `downloadUrl`.
До заливки воно відповідає 404, після — віддає файл; окремий `/sign` не потрібен.

## Експлуатація

| Що перевіряти | Запит |
|---|---|
| Заповнення квот | `select name, pg_size_pretty(used_bytes), pg_size_pretty(quota_bytes) from buckets` |
| Кандидати на архів | `runMonthlyArchive(true)` — dry-run без запису |
| Непідтверджені пакети | `select name from archive_packs where offsite_at is null` |
| Застряглі в archiving | `select count(*) from file_versions where tier = 'archiving'` |
| Помилки аплоаду | `select error, count(*) from upload_sessions where state='failed' group by 1` |

**Тест відновлення раз на квартал.** Архів, з якого жодного разу не відновлювали,
— це не архів, а припущення. Візьміть випадковий `archived` файл, запросіть,
дочекайтесь `hot`, звірте sha256.

## Що навмисно не зроблено

- **Докачка великих файлів.** Якщо треба resumable — беріть `@tus/server`
  на окремий роут, схема не зміниться.
- **Антивірус.** Хук `clamdscan` вставляється в `receiveToTmp` перед `commitTmp`.
