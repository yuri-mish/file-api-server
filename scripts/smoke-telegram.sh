#!/usr/bin/env bash
# Перевірка шляху, яким file-api користується telegram-mcp (send_file / prepare_upload):
# створення файлу -> PUT байтів -> підписане посилання -> завантаження -> посилання «Поділитися» -> видалення.
#
# Запуск із робочої машини (ключ береться з .env telegram-mcp на сервері й нікуди не друкується):
#   ssh example.com bash -s < scripts/smoke-telegram.sh
#
# Змінні: BASE (типово https://files.example.com), TG_ENV (типово ~/telegram-mcp/.env).
set -euo pipefail

BASE=${BASE:-https://files.example.com}
TG_ENV=${TG_ENV:-$HOME/telegram-mcp/.env}

KEY=$(sed -n 's/^TELEGRAM_FILE_STORE_KEY=//p' "$TG_ENV" | tr -d '"'"'"'\r')
BUCKET=$(sed -n 's/^TELEGRAM_FILE_STORE_BUCKET=//p' "$TG_ENV" | tr -d '"'"'"'\r')
BUCKET=${BUCKET:-telegram}
[ -n "$KEY" ] || { echo "немає TELEGRAM_FILE_STORE_KEY у $TG_ENV" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail=0
ok()  { printf '  ok    %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; fail=1; }
json() { python3 -c "import json,sys; print(json.load(sys.stdin).get('$1') or '')"; }

head -c 4096 /dev/urandom > "$tmp/payload.bin"
want=$(sha256sum "$tmp/payload.bin" | cut -d' ' -f1)
rid="smoke$(date +%s)"

echo "file-api smoke: $BASE, бакет $BUCKET, request id $rid"

code=$(curl -sS -o "$tmp/h" -w '%{http_code}' -D "$tmp/hh" -H "x-request-id: $rid" "$BASE/healthz")
[ "$code" = 200 ] && ok "healthz 200" || bad "healthz $code"
if grep -qi "^x-trace-id: $rid" "$tmp/hh"; then ok "trace id повернувся в x-trace-id"; else echo "  --    x-trace-id не повертається (до логування це очікувано)"; fi

code=$(curl -sS -o "$tmp/create" -w '%{http_code}' -XPOST "$BASE/v1/files" \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' -H "x-request-id: $rid" \
  -d "{\"bucket\":\"$BUCKET\",\"originalName\":\"smoke-test.bin\",\"ttlSeconds\":3600,\"maxBytes\":1048576}")
id=$(json id < "$tmp/create" 2>/dev/null || true)
up=$(json uploadUrl < "$tmp/create" 2>/dev/null || true)
[ "$code" = 201 ] && [ -n "$id" ] && [ -n "$up" ] && ok "POST /v1/files 201" || { bad "POST /v1/files $code"; exit 1; }

code=$(curl -sS -o /dev/null -w '%{http_code}' -T "$tmp/payload.bin" -H "x-request-id: $rid" "$up")
case $code in 200|201) ok "PUT upload $code" ;; *) bad "PUT upload $code" ;; esac

code=$(curl -sS -o "$tmp/sign" -w '%{http_code}' -XPOST "$BASE/v1/files/$id/sign" \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' -H "x-request-id: $rid" -d '{"ttlSeconds":300}')
url=$(json url < "$tmp/sign" 2>/dev/null || true)
[ "$code" = 200 ] && [ -n "$url" ] && ok "POST sign 200" || bad "POST sign $code"

if [ -n "$url" ]; then
  code=$(curl -sS -o "$tmp/got.bin" -w '%{http_code}' --max-redirs 0 -H "x-request-id: $rid" "$url")
  got=$(sha256sum "$tmp/got.bin" | cut -d' ' -f1)
  [ "$code" = 200 ] && [ "$got" = "$want" ] && ok "GET /v1/d/… 200, sha256 збігся" || bad "GET /v1/d/… $code, sha256 ${got:0:12} != ${want:0:12}"
fi

code=$(curl -sS -o "$tmp/share" -w '%{http_code}' -XPOST "$BASE/v1/files/$id/shares" \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' -H "x-request-id: $rid" -d '{"ttlSeconds":300}')
surl=$(json url < "$tmp/share" 2>/dev/null || true)
[ "$code" = 201 ] && [ -n "$surl" ] && ok "POST shares 201" || bad "POST shares $code"
if [ -n "$surl" ]; then
  code=$(curl -sS -o "$tmp/s.bin" -w '%{http_code}' --max-redirs 0 -H "x-request-id: $rid" "$surl")
  got=$(sha256sum "$tmp/s.bin" | cut -d' ' -f1)
  [ "$code" = 200 ] && [ "$got" = "$want" ] && ok "GET /v1/s/… 200, sha256 збігся" || bad "GET /v1/s/… $code"
fi

code=$(curl -sS -o /dev/null -w '%{http_code}' -XDELETE "$BASE/v1/files/$id" \
  -H "authorization: Bearer $KEY" -H "x-request-id: $rid")
[ "$code" = 200 ] && ok "DELETE 200 (тестовий файл прибрано)" || bad "DELETE $code"

fetch_ok() { # $1 — посилання, $2 — підпис: 200 і той самий sha256
  local c g
  c=$(curl -sS -o "$tmp/x.bin" -w '%{http_code}' --max-redirs 0 -H "x-request-id: $rid" "$1")
  g=$(sha256sum "$tmp/x.bin" | cut -d' ' -f1)
  [ "$c" = 200 ] && [ "$g" = "$want" ] && ok "$2: 200, sha256 збігся" || bad "$2: $c"
}
del() { curl -sS -o /dev/null -w '%{http_code}' -XDELETE "$BASE/v1/files/$1" -H "authorization: Bearer $KEY" -H "x-request-id: $rid"; }

# --- посилання на читання одразу при створенні (download: {...})
code=$(curl -sS -o "$tmp/create2" -w '%{http_code}' -XPOST "$BASE/v1/files" \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' -H "x-request-id: $rid" \
  -d "{\"bucket\":\"$BUCKET\",\"originalName\":\"smoke-test-2.bin\",\"download\":{\"ttlSeconds\":300}}")
id2=$(json id < "$tmp/create2" 2>/dev/null || true)
up2=$(json uploadUrl < "$tmp/create2" 2>/dev/null || true)
dl2=$(json downloadUrl < "$tmp/create2" 2>/dev/null || true)
if [ "$code" = 201 ] && [ -n "$dl2" ]; then
  ok "POST /v1/files з download: є downloadUrl"
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$dl2")
  [ "$code" = 404 ] && ok "downloadUrl до заливки: 404" || bad "downloadUrl до заливки: $code (чекали 404)"
  curl -sS -o /dev/null -T "$tmp/payload.bin" -H "x-request-id: $rid" "$up2"
  fetch_ok "$dl2" "downloadUrl після заливки"
else
  bad "POST /v1/files з download: $code, downloadUrl='${dl2:+є}'"
fi
[ -n "$id2" ] && { [ "$(del "$id2")" = 200 ] && ok "DELETE (2)" || bad "DELETE (2)"; }

# --- заливка одним запитом + повтор з тим самим Idempotency-Key
direct="$BASE/v1/buckets/$BUCKET/upload/smoke-direct.bin?link=300"
code=$(curl -sS -o "$tmp/d1" -w '%{http_code}' -T "$tmp/payload.bin" \
  -H "authorization: Bearer $KEY" -H "idempotency-key: $rid" -H "x-request-id: $rid" "$direct")
id3=$(json id < "$tmp/d1" 2>/dev/null || true)
url3=$(json url < "$tmp/d1" 2>/dev/null || true)
if [ "$code" = 201 ] && [ -n "$url3" ]; then
  ok "PUT /v1/buckets/…/upload/<name> 201, є url"
  fetch_ok "$url3" "url із заливки одним запитом"
  code=$(curl -sS -o "$tmp/d2" -w '%{http_code}' -T "$tmp/payload.bin" \
    -H "authorization: Bearer $KEY" -H "idempotency-key: $rid" -H "x-request-id: $rid" "$direct")
  [ "$code" = 200 ] && [ "$(json id < "$tmp/d2")" = "$id3" ] && ok "повтор з Idempotency-Key: 200, той самий id" || bad "повтор з Idempotency-Key: $code"
else
  bad "PUT /v1/buckets/…/upload/<name> $code"
fi
[ -n "$id3" ] && { [ "$(del "$id3")" = 200 ] && ok "DELETE (3)" || bad "DELETE (3)"; }

code=$(curl -sS -o /dev/null -w '%{http_code}' -T "$tmp/payload.bin" -H "authorization: Bearer $KEY" "$BASE/v1/buckets/$BUCKET/upload")
[ "$code" = 400 ] && ok "заливка без імені: 400" || bad "заливка без імені: $code"
code=$(curl -sS -o /dev/null -w '%{http_code}' -T "$tmp/payload.bin" "$BASE/v1/buckets/$BUCKET/upload/x.bin")
[ "$code" = 401 ] && ok "заливка без ключа: 401" || bad "заливка без ключа: $code"

if (( fail )); then echo 'РЕЗУЛЬТАТ: є збої'; exit 1; fi
echo 'РЕЗУЛЬТАТ: усе гаразд'
