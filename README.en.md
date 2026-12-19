# File storage (a GCS/S3-style service on your own hardware)

[Українська](README.md) · **English**

Node.js/TypeScript + PostgreSQL + nginx. Metadata lives in Postgres, bytes on disk,
and links are signed HMAC tokens with no state in the database.

It is also used by [telegram-mcp-server](https://github.com/yuri-mish/telegram-mcp-server)
to send files to Telegram.

## Layout

```
001_schema.sql          database schema (002_migrate.sql is for old databases only)
src/config.ts           configuration, connection pool
src/signing.ts          signed tokens (key rotation, size limit, jti)
src/storage.ts          disk, sha256, MIME sniffing, deduplication, quotas, audit
src/tarpack.ts          archive packer with random access to members
src/routes.ts           HTTP API
src/jobs/archive.ts     monthly archiving
src/jobs/restore.ts     restore from archive + cache eviction
src/jobs/retention.ts   expiry, purge, version trimming, GC, quotas
src/index.ts            server + scheduler
src/logging/            structured logs (pino), traceId, secret masking
nginx.conf              X-Accel-Redirect, limits, rate limiting (template for install.sh)
web/                    client portal /v1/app and admin panel /v1/admin (React)
install.sh              one-command install on a clean server
Dockerfile, docker-compose.yml   image and container
deploy/                 deploy hook (post-receive), logrotate
```

## Key decisions

**A logical file is not a physical version.** `files` is what your ERP points to
(`owner_ref = 'order:8812'`). `file_versions` holds the actual bytes. Overwriting
does not destroy history: version N+1 is created and `files.current_ver` switches to it.

**Stateless links.** A `kid.payload.hmac` token carries the operation, file id,
expiry, size limit and a `jti`. Nothing is stored in the database and nothing needs
cleaning up. Keys rotate via `kid`: old links live out their term, new ones are
signed with the new key.

**nginx serves the bytes.** Node checks the token and sets `X-Accel-Redirect`.
Range requests, `sendfile` and keep-alive are all handled by nginx. Node does not
hold a socket open while 500 MB is being transferred.

**Random-access archive.** A pack is an uncompressed `tar` in which every member
is compressed with zstd on its own. A stock `tar -tvf` can read the pack, and a single
file is pulled out by `(offset, length)` with `fs.read`, without unpacking the rest.
The offset index is kept in `archive_packs.index_json`.

## File lifecycle

```
POST /v1/files → uploadUrl
        │
   PUT /v1/upload/:token          tmp → sha256 → MIME → quota → rename → INSERT
        │
     tier = hot                    served by nginx, milliseconds
        │
   12 months (bucket.archive_after)
        │
   1st of the month, 03:00         pack into tar, verify, offsite copy, free hot storage
        │
     tier = archived               GET returns 202 and queues a restore
        │
   runRestoreWorker                extract by offset, check sha256 → hot for 7 days
        │
   expires_at passed               deleted_at = now(), purge_after = +30 days
        │
   purgeDeleted                    physical deletion
```

## Installing on your own server

You need a clean Ubuntu 22.04 / 24.04 server, a regular user with sudo (uid 1000)
and a domain for the storage (`files.example.org` in the examples) whose A record
already points to the server.

```bash
bash <(curl -fsSL https://github.com/yuri-mish/file-api-server/raw/main/install.sh)
```

The script asks for the domain and does the rest: Docker, PostgreSQL, nginx and an HTTPS
certificate, a database with its own password and the schema, a link-signing key and an
admin password in `.env` (mode 0600), the `/srv/storage` directory, building and starting
the container, log rotation. At the end it prints the admin URL and password. Re-running it
is safe and is also how you update: finished steps are skipped and existing passwords
and keys are never overwritten.

Next: `https://files.example.org/v1/admin` is the admin panel (buckets, clients, keys);
`https://files.example.org/v1/app` is the portal where clients upload files and share links themselves.
Email to clients is optional: set `SMTP_*` in `~/file-api/.env`, then `docker restart file-api`.

How it fits together: the container runs on the host network at `127.0.0.1:32032`, so it can
reach PostgreSQL on `127.0.0.1` and is visible from outside only through nginx. Files live in
`/srv/storage` (the same path inside the container): bucket rows in the database point there,
and so does the nginx `alias` from which nginx serves the bytes itself (X-Accel-Redirect).
Logs: `docker logs file-api` and `~/file-api/logs/out.jsonl`.

Deploying from your workstation with `git push`, with checks and automatic rollback:
`deploy/post-receive` (a hook for a bare repository on the server; adjust its paths to your server).

## Logging

JSON lines on stdout (pino): `time`, `level`, `msg`, `module`, `op`, plus `traceId`,
`requestId` and `client` within a request. The level comes from `LOG_LEVEL` (default `info`).
The trace id is taken from `traceparent`, `x-trace-id` or `x-request-id` and returned
in the response (`x-trace-id`). Link tokens, keys, passwords and email addresses never
reach the log.

## Client keys

Every client of the service has its own key (`Authorization: Bearer <key>` on `/v1/files*`).
Only the key's sha256 is stored in the database. Keys can also be issued in the admin panel.

```sql
-- issue a key: it is shown ONCE, hand it to the client right away
select create_api_key('erp');

-- list
select id, client, key_prefix, created_at, revoked_at from api_keys order by client, id;

-- rotation: issue a new key, move the client to it, revoke the old one
select create_api_key('erp');
update api_keys set revoked_at = now() where id = <old id>;
```

A revoked key stops working within a minute (in-process cache).

## Examples

```bash
# create + upload
AUTH="Authorization: Bearer $API_KEY"   # required for all /v1/files*

ID=$(curl -s -XPOST host/v1/files -H "$AUTH" -H 'content-type: application/json' \
  -d '{"bucket":"docs","originalName":"Invoice 112.pdf","ownerRef":"order:8812",
       "tags":["invoice","2026"],"meta":{"counterparty":"Acme Logistics","amount":48200},
       "comment":"signed scan"}')
curl -T invoice.pdf "$(echo $ID | jq -r .uploadUrl)"

# a link valid for 15 minutes
curl -XPOST host/v1/files/<id>/sign -H "$AUTH" -H 'content-type: application/json' -d '{"ttlSeconds":900}'

# search by ERP reference and by meta
curl -H "$AUTH" "host/v1/files?ownerRef=order:8812"
psql -c "select id, original_name from files where meta @> '{\"counterparty\":\"Acme Logistics\"}'"
```

### In short: upload in one request

For server-to-server use and scripts (this is how telegram-mcp works): the file is created, the bytes
are accepted and the response carries a ready read link. Limits, quota, MIME checks and deduplication are the same.

```bash
curl -T invoice.pdf -H "$AUTH" --url-query "name=Invoice 112.pdf" --url-query link=86400 host/v1/buckets/docs/upload
# or the name in the path (URL-encoded UTF-8): host/v1/buckets/docs/upload/invoice-112.pdf?link=86400
# → 201 {"id":"…","size":48213,"sha256":"…","mime":"application/pdf","url":"host/v1/d/…",
#        "urlExpiresAt":"…","storedUntil":"…"}
```

- `?link=<sec>` sets the link lifetime (default `DOWNLOAD_TTL`, max 7 days), `?link=0` returns no link; `?inline=1` opens it in the browser.
- `Idempotency-Key: <string>`: repeating the same request (dropped connection, timeout) does not create a second file; the answer is 200 with the same `id` and a fresh link.
- A failed upload leaves no empty file in the bucket.

If the bytes are uploaded by someone without the key (a browser, Claude via `curl -T`), use `POST /v1/files` with
`"download":{"ttlSeconds":86400}`: the response then carries `downloadUrl` next to `uploadUrl`.
It answers 404 until the upload and serves the file after it; no separate `/sign` is needed.

## Operations

| What to check | Query |
|---|---|
| Quota usage | `select name, pg_size_pretty(used_bytes), pg_size_pretty(quota_bytes) from buckets` |
| Archive candidates | `runMonthlyArchive(true)` — dry run, writes nothing |
| Packs without an offsite copy | `select name from archive_packs where offsite_at is null` |
| Stuck in archiving | `select count(*) from file_versions where tier = 'archiving'` |
| Upload failures | `select error, count(*) from upload_sessions where state='failed' group by 1` |

**Test a restore once a quarter.** An archive nobody has ever restored from is not an
archive, it is an assumption. Pick a random `archived` file, request it, wait for `hot`,
compare the sha256.

## Deliberately left out

- **Resumable uploads of large files.** If you need them, put `@tus/server`
  on a separate route; the schema stays the same.
- **Antivirus.** A `clamdscan` hook goes into `receiveToTmp` before `commitTmp`.
