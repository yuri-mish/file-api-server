# Збірка: компілятор, vite і dev-залежності лишаються в цій стадії.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
# Кабінет і адмінка (vite -> public/app; бере ../src/langs.ts через @shared), потім сервер
RUN npm --prefix web run build && npm run build && npm prune --omit=dev --no-audit --no-fund

# Робочий образ: скомпільований сервер, зібраний веб і prod-залежності. Секретів тут немає.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
# Схема — щоб розгорнути базу з образу: docker compose run --rm file-api cat 001_schema.sql
COPY 001_schema.sql 002_migrate.sql ./
# uid 1000 = користувач deploy на сервері: /srv/storage, logs/ і .env доступні без зміни прав.
USER node
# Номер версії вшиває хук розгортання; аргументи в кінці, щоб не скидати кеш шарів.
ARG APP_VERSION=
ARG APP_COMMIT=
ENV APP_VERSION=$APP_VERSION APP_COMMIT=$APP_COMMIT
CMD ["node", "--env-file=/run/file-api.env", "dist/index.js"]
