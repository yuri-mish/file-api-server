#!/usr/bin/env bash
# Розгортання file-api на example.com: git push у bare-репозиторій сервера.
#
#   npm run deploy               викотити закомічений main
#   npm run deploy -- --origin   після успішного деплою ще й запушити в GitHub (origin)
#
# Решту робить хук deploy/post-receive на сервері: образ file-api:<sha>, заміна контейнера,
# healthz, smoke-тест шляху telegram-mcp і автоматичний відкат. Його вивід видно тут.
# Викочується лише закомічене: незакомічені зміни на сервер не потрапляють.
set -euo pipefail

cd "$(dirname "$0")"

origin=0
for arg in "$@"; do
  case $arg in
    --origin) origin=1 ;;
    *) echo "невідомий аргумент: $arg" >&2; exit 2 ;;
  esac
done

branch=$(git rev-parse --abbrev-ref HEAD)
[[ $branch == main ]] || { echo "розгортається лише main, а зараз гілка $branch" >&2; exit 1; }

if [[ -n $(git status --porcelain --untracked-files=no) ]]; then
  echo 'є незакомічені зміни у відстежуваних файлах — спершу закомітьте (на сервер іде лише комміт)' >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

git remote get-url deploy >/dev/null 2>&1 \
  || { echo 'немає remote deploy: git remote add deploy example.com:/home/deploy/repos/file-api.git' >&2; exit 1; }

printf '== розгортання %s\n' "$(git log -1 --format='%h %s')"
# Хук завершується помилкою, якщо перевірка не пройшла (після відкату) — тоді й push неуспішний.
git push deploy main

if (( origin )); then
  printf '\n== GitHub (origin)\n'
  git push origin main
fi
