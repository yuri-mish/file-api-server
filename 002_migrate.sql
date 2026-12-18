-- ============================================================
-- Доведення раніше розгорнутої бази до поточної схеми (001_schema.sql).
--
-- Для НОВОЇ бази цей файл не потрібен: достатньо 001_schema.sql.
-- Для вже робочої:
--   sudo -u postgres psql file_api < /шлях/002_migrate.sql
--
-- Виконувати від власника об'єктів. Повторний запуск безпечний.
-- Зведено з колишніх 002…006.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Аудит редагування метаданих (PATCH /v1/files/:id)
-- ------------------------------------------------------------
alter type access_op add value if not exists 'edit';

-- ------------------------------------------------------------
-- 2. Ключі: доступ до адмінки дає ADMIN_PASS із .env, ознака в ключі не потрібна
-- ------------------------------------------------------------
alter table api_keys drop column if exists is_admin;

drop function if exists create_api_key(text, boolean);

create or replace function create_api_key(p_client text) returns text language plpgsql as $$
declare
  -- 32 випадкові байти → base64url без '=' (43 символи)
  k text := translate(encode(gen_random_bytes(32), 'base64'), '+/=', '-_');
begin
  insert into api_keys (client, key_hash, key_prefix)
  values (p_client, sha256(convert_to(k, 'UTF8')), left(k, 8));
  return k;
end $$;

-- ------------------------------------------------------------
-- 3. Власник бакета та ізоляція клієнтів
-- ------------------------------------------------------------
alter table buckets add column if not exists client text;
create index if not exists buckets_client_idx on buckets (client);

comment on column buckets.client is
  'Власник бакета (api_keys.client). null = нічий: клієнти його не бачать, лишається доступним адміну';

-- УВАГА: бакети без власника стають недоступними клієнтам. Призначте власника вручну:
--   update buckets set client = '<назва клієнта>' where client is null;

-- ------------------------------------------------------------
-- 4. Облікові записи клієнтів: реєстрація, вхід, підтвердження адміністратором
-- ------------------------------------------------------------
do $$ begin
  create type client_status as enum ('pending', 'active', 'blocked');
exception when duplicate_object then null;
end $$;

create table if not exists clients (
  id           smallserial   primary key,
  name         text          not null unique,   -- слаг: він же api_keys.client і buckets.client
  email        text          not null unique,   -- зберігається в нижньому регістрі
  pass_hash    text          not null,          -- scrypt$сіль$хеш
  status       client_status not null default 'pending',
  created_at   timestamptz   not null default now(),
  approved_at  timestamptz
);

comment on table clients is
  'Клієнти сервісу. name збігається з api_keys.client і buckets.client; доступ діє лише у стані active';

-- мова листів клієнта
alter table clients add column if not exists lang text not null default 'uk';

-- ------------------------------------------------------------
-- 5. Постійні посилання на скачування (можна відкликати поштучно)
-- ------------------------------------------------------------
create table if not exists share_links (
  id          uuid        primary key default gen_random_uuid(),
  file_id     uuid        not null references files(id) on delete cascade,
  version     int,                                  -- null = завжди поточна версія
  inline      boolean     not null default false,   -- показати в браузері, а не завантажити
  comment     text,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz,                          -- null = безстроково
  revoked_at  timestamptz,
  author_id   uuid,
  hits        bigint      not null default 0,
  last_hit_at timestamptz
);

create index if not exists share_links_file_idx on share_links (file_id);

comment on table share_links is
  'Постійні посилання /v1/s/<id>. Перевіряються по базі, тому відкликаються поштучно';

-- ------------------------------------------------------------
-- 6. Лічильник квоти не має залежати від рядка files:
--    при каскадному видаленні батьківський рядок зникає раніше за версії
-- ------------------------------------------------------------
alter table file_versions add column if not exists bucket_id smallint references buckets(id);

update file_versions v set bucket_id = f.bucket_id
  from files f where f.id = v.file_id and v.bucket_id is null;

alter table file_versions alter column bucket_id set not null;

create index if not exists fv_bucket_idx on file_versions (bucket_id);

comment on column file_versions.bucket_id is
  'Дублює files.bucket_id: при каскадному видаленні батьківський рядок уже зник';

-- Проставляємо бакет версії автоматично: жоден виклик не мусить про це пам'ятати
create or replace function fv_set_bucket() returns trigger language plpgsql as $$
begin
  if new.bucket_id is null then
    select bucket_id into new.bucket_id from files where id = new.file_id;
  end if;
  return new;
end $$;

drop trigger if exists fv_bucket_bi on file_versions;
create trigger fv_bucket_bi before insert on file_versions
  for each row execute function fv_set_bucket();

create or replace function fv_quota_sync() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    update buckets set used_bytes = used_bytes + new.size_bytes where id = new.bucket_id;
    return new;
  else
    update buckets set used_bytes = greatest(0, used_bytes - old.size_bytes) where id = old.bucket_id;
    return old;
  end if;
end $$;

-- ------------------------------------------------------------
-- 7. Права сервісу на нові таблиці (їх створив власник, а не file_api_user)
-- ------------------------------------------------------------
grant select, insert, update, delete on clients, share_links to file_api_user;
grant usage, select on sequence clients_id_seq to file_api_user;

-- Звіряємо лічильники після зміни логіки
select recalc_quota();
