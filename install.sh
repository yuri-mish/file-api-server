#!/usr/bin/env bash
# Встановлення file-api на чистий сервер Ubuntu (22.04 / 24.04) одним запуском:
#
#   bash <(curl -fsSL https://github.com/yuri-mish/file-api-server/raw/main/install.sh)
#
# Питає домен, решту робить сам: Docker, PostgreSQL, nginx, сертифікат HTTPS, база і схема,
# секрети в .env, збірка і запуск контейнера, ротація логів.
# Повторний запуск безпечний і ним же оновлюється: зроблені кроки пропускаються,
# заповнені налаштування (паролі, ключі підпису) не перезаписуються.
set -euo pipefail

APP=file-api
PORT=32032                      # зашитий у docker-compose.yml; назовні не видно, лише nginx
REPO_URL=https://github.com/yuri-mish/file-api-server.git
DIR="$HOME/$APP"
STORAGE=/srv/storage            # зашитий у docker-compose.yml і nginx.conf (alias для X-Accel-Redirect)
DB_NAME=file_api
DB_USER=file_api
TEMPLATE_DOMAIN=files.example.com

say()  { printf '\n\033[36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33m!!! %s\033[0m\n' "$*"; }
die()  { printf '\033[31mПомилка: %s\033[0m\n' "$*" >&2; exit 1; }
ask()  { local reply; read -rp "$1" reply </dev/tty; printf '%s' "$reply"; }
yes_no() { local a; a=$(ask "$1 [y/N]: "); [[ "$a" =~ ^[YyТт] ]]; }
# Docker без повторного входу: група docker щойно додана, sg підхоплює її одразу.
dock() { sg docker -c "$*"; }
# Випадковий рядок лише з літер і цифр — безпечний для .env, URL і sed.
rand() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | cut -c1-"$1"; }
env_get() { sed -n "s/^$1=//p" .env | head -1; }
env_set() { sed -i "s#^$1=.*#$1=$2#" .env; grep -q "^$1=" .env || printf '%s=%s\n' "$1" "$2" >> .env; }
psql_su() { sudo -u postgres psql -v ON_ERROR_STOP=1 -qtA "$@"; }

# --- 0. Користувач -------------------------------------------------------------
if [ "$(id -u)" = 0 ]; then
  die "запустіть під звичайним користувачем, не під root. Створити його:
    adduser files && usermod -aG sudo files && su - files
і запустити цю команду ще раз."
fi
if [ "$(id -u)" != 1000 ]; then
  die "контейнер працює від користувача з id 1000 (йому належать $STORAGE, logs і .env), а ви — $(id -un) з id $(id -u).
Увійдіть під користувачем $(getent passwd 1000 | cut -d: -f1 || echo '(немає — створіть: sudo adduser files)') і запустіть ще раз."
fi
say "Потрібні права адміністратора (sudo) — для програм, PostgreSQL і nginx"
sudo -v

# --- 1. Питання ----------------------------------------------------------------
cat <<'TXT'

Домен — адреса сховища, напр. files.mydomain.com.
Його A-запис у DNS уже має вказувати на IP цього сервера.
TXT
DOMAIN=$(ask "Домен: ")
DOMAIN=${DOMAIN#https://}; DOMAIN=${DOMAIN%%/*}
[[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "«$DOMAIN» не схоже на домен."

DNS_IP=$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}')
[ -n "$DNS_IP" ] || die "домен $DOMAIN ще не вказує на жоден IP. Додайте A-запис у DNS і зачекайте кілька хвилин."
if ! hostname -I | tr ' ' '\n' | grep -x "$DNS_IP" >/dev/null; then
  warn "Домен вказує на $DNS_IP, а в цього сервера адреси: $(hostname -I)"
  warn "Якщо IP не цього сервера, сертифікат HTTPS не видасться."
  yes_no "Продовжити все одно?" || exit 1
fi
EMAIL=$(ask "Email для сповіщень Let's Encrypt про сертифікат (Enter — без пошти): ")

# --- 2. Програми ---------------------------------------------------------------
say "Встановлюю Docker, PostgreSQL, nginx, certbot"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sudo sh
fi
sudo apt-get update -qq
sudo apt-get install -y -qq git postgresql nginx certbot python3-certbot-nginx openssl curl >/dev/null
id -nG | tr ' ' '\n' | grep -x docker >/dev/null || sudo usermod -aG docker "$USER"
if command -v ufw >/dev/null && sudo ufw status | grep 'Status: active' >/dev/null; then
  sudo ufw allow 'Nginx Full' >/dev/null
fi

# Контейнер працює в мережі хоста на 127.0.0.1:$PORT — порт має бути вільний (або вже наш).
if ss -ltnH "sport = :$PORT" | grep . >/dev/null && ! dock "docker ps -q --filter name=^$APP\$" | grep . >/dev/null; then
  die "порт $PORT уже зайнятий іншою програмою: $(sudo ss -ltnpH "sport = :$PORT" | head -1)"
fi

# --- 3. Код і налаштування -----------------------------------------------------
say "Код у $DIR"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull -q --ff-only
else
  git clone -q "$REPO_URL" "$DIR"
fi
cd "$DIR"
mkdir -p logs
[ -f .env ] || cp .env.example .env
chmod 600 .env

env_set PUBLIC_BASE "https://$DOMAIN"
env_set STORAGE_ROOT "$STORAGE"
# Ключ підпису посилань: лише якщо ще не задано (заміна зробила б недійсними всі видані посилання)
case "$(env_get SIGN_KEYS)" in ''|k1:) env_set SIGN_KEYS "k1:$(rand 48)" ;; esac
NEW_ADMIN_PASS=
if [ -z "$(env_get ADMIN_PASS)" ]; then
  NEW_ADMIN_PASS=$(rand 20)
  env_set ADMIN_PASS "$NEW_ADMIN_PASS"
fi

say "Тека для файлів $STORAGE"
sudo mkdir -p "$STORAGE"
sudo chown "$USER:$(id -gn)" "$STORAGE"
# nginx (www-data) читає файли напряму — каталог має бути доступний для читання
sudo chmod 755 "$STORAGE"

# --- 4. База даних -------------------------------------------------------------
say "PostgreSQL: база $DB_NAME"
sudo systemctl enable --now postgresql >/dev/null 2>&1 || true
DB_URL=$(env_get DATABASE_URL)
if [ -z "$DB_URL" ] || [[ "$DB_URL" == *ПАРОЛЬ* ]]; then
  DB_PASS=$(rand 32)
  if [ "$(psql_su -c "select 1 from pg_roles where rolname = '$DB_USER'")" = 1 ]; then
    psql_su -c "alter role $DB_USER with login password '$DB_PASS'"
  else
    psql_su -c "create role $DB_USER with login password '$DB_PASS'"
  fi
  env_set DATABASE_URL "postgres://$DB_USER:$DB_PASS@127.0.0.1:5432/$DB_NAME"
fi
if [ "$(psql_su -c "select 1 from pg_database where datname = '$DB_NAME'")" != 1 ]; then
  psql_su -c "create database $DB_NAME owner $DB_USER"
fi
# Розширення ставить суперкористувач; таблиці й функції — власник бази, від імені сервісу
psql_su -d "$DB_NAME" -c 'create extension if not exists pgcrypto; create extension if not exists pg_trgm;'
DB_URL=$(env_get DATABASE_URL)
if [ "$(psql "$DB_URL" -qtAc "select to_regclass('public.buckets') is not null")" = t ]; then
  echo "Схема вже є — пропускаю"
else
  psql "$DB_URL" -v ON_ERROR_STOP=1 -q -f 001_schema.sql >/dev/null
  echo "Схему створено"
fi

# --- 5. Збірка і запуск --------------------------------------------------------
say "Збираю образ (кілька хвилин)"
VERSION="$(sed -n 's/^ *"version": *"\([0-9]*\.[0-9]*\)\..*/\1/p' package.json | head -1).$(git rev-list --count HEAD)"
dock "cd '$DIR' && docker compose --env-file /dev/null build -q \
  --build-arg APP_VERSION='$VERSION' --build-arg APP_COMMIT='$(git rev-parse --short=8 HEAD)'"

say "Запускаю контейнер"
dock "cd '$DIR' && docker compose --env-file /dev/null up -d"
for _ in $(seq 1 30); do
  curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null && break
  sleep 1
done
curl -fs "http://127.0.0.1:$PORT/healthz" | grep '"ok":true' >/dev/null \
  || die "сервер не відповідає. Подивіться журнал: docker logs $APP --tail 50"

# --- 6. HTTPS ------------------------------------------------------------------
say "Сертифікат HTTPS і nginx для $DOMAIN"
if [ ! -d "/etc/letsencrypt/live/$DOMAIN" ]; then
  if [ -n "$EMAIL" ]; then MAIL_ARGS=(-m "$EMAIL"); else MAIL_ARGS=(--register-unsafely-without-email); fi
  sudo certbot certonly --nginx -d "$DOMAIN" --non-interactive --agree-tos "${MAIL_ARGS[@]}"
fi
sed -e "s/$TEMPLATE_DOMAIN/$DOMAIN/g" -e "s/127\.0\.0\.1:8080/127.0.0.1:$PORT/" -e "s#alias /srv/storage/;#alias $STORAGE/;#" nginx.conf \
  | sudo tee "/etc/nginx/sites-available/$DOMAIN" >/dev/null
sudo ln -sf "/etc/nginx/sites-available/$DOMAIN" /etc/nginx/sites-enabled/
sudo nginx -t -q
sudo systemctl reload nginx

# --- 7. Ротація логів ----------------------------------------------------------
sed -E -e "s#/home/[^/]+/$APP#$DIR#g" -e "s/su [^ ]+ [^ ]+/su $USER $(id -gn)/" "deploy/logrotate-$APP" \
  | sudo tee "/etc/logrotate.d/$APP" >/dev/null

# --- 8. Перевірка і підсумок ---------------------------------------------------
sleep 1
curl -fs "https://$DOMAIN/healthz" | grep '"ok":true' >/dev/null \
  || warn "https://$DOMAIN/healthz не відповідає — перевірте DNS і nginx (sudo nginx -t)."

cat <<TXT

$(printf '\033[32m')Готово.$(printf '\033[0m')

Адмінка (бакети, клієнти, ключі API):  https://$DOMAIN/v1/admin
TXT
if [ -n "$NEW_ADMIN_PASS" ]; then
  echo "  Пароль: $NEW_ADMIN_PASS"
  echo "  (збережіть його; він також лежить у $DIR/.env, рядок ADMIN_PASS)"
else
  echo "  Пароль: той, що вже записаний у $DIR/.env, рядок ADMIN_PASS"
fi
cat <<TXT
Кабінет клієнтів:                       https://$DOMAIN/v1/app

Далі в адмінці: створіть бакет і видайте клієнту ключ API.
Для telegram-mcp: бакет telegram, ключ клієнта telegram-mcp, а в .env telegram-mcp —
  TELEGRAM_FILE_STORE_URL=https://$DOMAIN і TELEGRAM_FILE_STORE_KEY=<ключ>.
Пошта клієнтам (необов'язково): SMTP_* у $DIR/.env, потім docker restart $APP.

Оновити пізніше:  bash <(curl -fsSL https://github.com/yuri-mish/file-api-server/raw/main/install.sh)
Журнал:           docker logs $APP --tail 50   або   $DIR/logs/out.jsonl
TXT
