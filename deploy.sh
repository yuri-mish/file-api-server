#!/usr/bin/env bash
# Збірка і викочування file-api на example.com.
#
#   npm run deploy              зібрати локально, доставити, перезібрати й перезапустити
#   npm run deploy -- --no-build    викотити те, що вже зібрано в public/app
#   npm run deploy -- --skip-npm    не чіпати залежності на сервері
#
# На Windows запускати з Git Bash (npm run deploy це робить сам).
set -euo pipefail

HOST=${FILE_API_HOST:-example.com}
SSH_PORT=${FILE_API_SSH_PORT:-22}
REMOTE_DIR=${FILE_API_DIR:-file-api}
NODE_VER=${FILE_API_NODE:-22.23.2}
PM2_APP=${FILE_API_PM2:-file-api}
BASE=${FILE_API_BASE:-https://files.example.com}

build=1
npm_install=1
for arg in "$@"; do
  case $arg in
    --no-build) build=0 ;;
    --skip-npm) npm_install=0 ;;
    *) echo "невідомий аргумент: $arg" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")"
step() { printf '\n== %s\n' "$1"; }
# 22-й порт закритий ззовні; HostKeyAlias — бо ключ записаний на ім'я хоста
ssh_() { ssh -p "$SSH_PORT" -o HostKeyAlias="$HOST" "$HOST" "$@"; }

if (( build )); then
  step 'збірка веб-інтерфейсу: кабінет і адмінка'
  ( cd web && npm run build )               # tsc -b && vite build → public/app
  step 'перевірка типів сервера'
  npm run build                             # на сервері збирається ще раз, тут — щоб не везти зламане
fi

for f in public/app/index.html public/app/admin.html; do
  [[ -f $f ]] || { echo "немає $f — зберіть веб-інтерфейс (без --no-build)" >&2; exit 1; }
done

step "доставка робочого дерева на $HOST:~/$REMOTE_DIR"
# public і dist спершу зносимо: tar лише накладає файли, а імена ассетів містять хеш —
# інакше від попередніх збірок накопичується смітник (і живуть видалені сторінки).
ssh_ "rm -rf ~/$REMOTE_DIR/public ~/$REMOTE_DIR/dist && mkdir -p ~/$REMOTE_DIR"
tar -czf - \
  --exclude=node_modules --exclude=dist --exclude=.git --exclude=.vscode \
  --exclude=.env --exclude='*.tsbuildinfo' . \
  | ssh_ "tar -xzf - -C ~/$REMOTE_DIR"

step 'збірка і перезапуск на сервері'
# pm2 встановлений під конкретною версією Node, тож спершу nvm use.
# Саме restart, а не reload: reload не перев'язує сокет при зміні адреси прослуховування.
ssh_ bash -s <<REMOTE
set -euo pipefail
export NVM_DIR="\$HOME/.nvm"
. "\$NVM_DIR/nvm.sh"
nvm use $NODE_VER > /dev/null
cd ~/$REMOTE_DIR
$( (( npm_install )) && echo 'npm install --no-audit --no-fund --no-progress' || echo ': залежності не чіпаємо' )
npm run build
pm2 restart $PM2_APP
REMOTE

step 'перевірка'
fail=0
code() { curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$1" || true; }

# pm2 restart повертає керування раніше, ніж воркери візьмуть сокет, — чекаємо на healthz
health=000
for _ in $(seq 20); do
  health=$(code "$BASE/healthz")
  [[ $health == 200 ]] && break
  sleep 1
done
echo "healthz           $health"
[[ $health == 200 ]] || fail=1

for page in /v1/app/ /v1/admin; do
  c=$(code "$BASE$page")
  echo "$(printf '%-17s' "$page") $c"
  [[ $c == 200 ]] || fail=1
done

# Сторінка посилається на js з хешем у назві: якщо ассети не доїхали, саме тут це видно
asset=$(curl -sS --max-time 20 "$BASE/v1/admin" | grep -o '/v1/app/assets/admin-[^"]*\.js' | head -1)
if [[ -z $asset ]]; then
  echo 'адмінка не посилається на свій бандл'; fail=1
else
  c=$(code "$BASE$asset")
  echo "$(printf '%-17s' "$asset") $c"
  [[ $c == 200 ]] || fail=1
fi

if (( fail )); then
  echo $'\nвикочено, але перевірка не пройшла — дивіться pm2 logs '"$PM2_APP" >&2
  exit 1
fi
printf '\nготово: %s\n' "$BASE/v1/admin"
