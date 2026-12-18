# Файлове сховище (аналог GCS/S3 на власному залізі)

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
nginx.conf              X-Accel-Redirect, ліміти, rate limit
web/                    кабінет клієнта /v1/app і адмінка /v1/admin (React)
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

## Встановлення на свій сервер (коротко)

Потрібні: сервер з Ubuntu 22.04 / 24.04, домен для сховища (у прикладі `files.example.org`),
Node.js 22.15+ і pm2 (`npm i -g pm2`).

```bash
# 1. Програми
sudo apt install -y git postgresql nginx certbot python3-certbot-nginx

# 2. Код і збірка (сервер + веб-кабінет)
git clone https://github.com/yuri-mish/file-api-server.git ~/file-api
cd ~/file-api
npm ci && npm run build
(cd web && npm ci && npm run build)

# 3. База
sudo -u postgres createuser files -P              # придумати пароль бази
sudo -u postgres createdb files -O files
psql "postgres://files:ПАРОЛЬ@127.0.0.1/files" -f 001_schema.sql

# 4. Теки для файлів
sudo mkdir -p /srv/storage /srv/storage-cold
sudo chown "$USER" /srv/storage /srv/storage-cold

# 5. Налаштування: DATABASE_URL, PUBLIC_BASE, SIGN_KEYS, ADMIN_PASS
cp .env.example .env && chmod 600 .env && nano .env

# 6. Запуск з автостартом
pm2 start dist/index.js --name file-api --node-args="--env-file=$PWD/.env"
pm2 save && pm2 startup                           # виконати команду, яку надрукує pm2 startup
curl -s http://127.0.0.1:8080/healthz

# 7. HTTPS
DOMAIN=files.example.org
sudo certbot certonly --nginx -d "$DOMAIN"
sed "s/files.example.com/$DOMAIN/g" nginx.conf | sudo tee /etc/nginx/sites-available/$DOMAIN >/dev/null
sudo ln -s /etc/nginx/sites-available/$DOMAIN /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Далі: `https://files.example.org/v1/admin` — адмінка (пароль `ADMIN_PASS`): бакети, клієнти, ключі.
`https://files.example.org/v1/app` — кабінет, де клієнт сам заливає файли й ділиться посиланнями.

Оновлення: `cd ~/file-api && git pull && npm ci && npm run build && (cd web && npm ci && npm run build) && pm2 restart file-api`.

Шлях до `.env` для pm2 — **абсолютний** (`$PWD/.env` вище): у cluster-режимі
(`pm2 start ... -i 2`) воркер стартує з теки демона pm2, і відносний шлях дає `node: .env: not found`.
Планувальник (архів, терміни, чистка) працює лише в інстансі 0.

## Docker

Замість pm2 можна запускати контейнером: `docker compose up -d --build` у теці проєкту
(потрібні `.env` і тека `/srv/storage`). Контейнер працює в мережі хоста — так він бачить
PostgreSQL на `127.0.0.1`, а nginx не потребує змін; файли монтуються за тим самим шляхом
`/srv/storage`, на який вказують бакети в БД і `alias` у nginx.
Розгортання з автоматичним відкатом — `deploy/post-receive` (хук bare-репозиторію на сервері).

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
