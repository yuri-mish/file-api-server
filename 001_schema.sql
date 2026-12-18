-- ============================================================
-- Файлове сховище: схема БД
-- PostgreSQL 14+
-- ============================================================

create extension if not exists pgcrypto;
create extension if not exists pg_trgm;   -- для files_name_trgm (gin_trgm_ops)

create type storage_tier as enum ('hot', 'archiving', 'archived', 'restoring');
create type upload_state as enum ('pending', 'completed', 'failed');
create type access_op    as enum ('put', 'get', 'head', 'restore', 'denied', 'edit');
create type client_status as enum ('pending', 'active', 'blocked');

-- ------------------------------------------------------------
-- Клієнти: самостійна реєстрація, доступ вмикає адміністратор
-- ------------------------------------------------------------
create table clients (
  id           smallserial  primary key,
  name         text         not null unique,   -- слаг: він же api_keys.client і buckets.client
  email        text         not null unique,   -- зберігається в нижньому регістрі
  pass_hash    text         not null,          -- scrypt$сіль$хеш
  status       client_status not null default 'pending',
  lang         text          not null default 'uk',   -- мова листів: uk | en | de
  created_at   timestamptz  not null default now(),
  approved_at  timestamptz
);

-- ------------------------------------------------------------
-- Бакети
-- ------------------------------------------------------------
create table buckets (
  id                smallserial primary key,
  name              text        not null unique,        -- назва глобально унікальна: це тека на диску
  client            text,                               -- власник (api_keys.client); null = нічий, доступний лише адміну
  root_path         text        not null,               -- /srv/storage/docs
  default_ttl       interval,                           -- null = зберігати безстроково
  keep_versions     int         not null default 3 check (keep_versions >= 1),
  archive_after     interval    not null default interval '12 months',
  quota_bytes       bigint,                             -- null = без квоти
  used_bytes        bigint      not null default 0,
  max_object_bytes  bigint      not null default 20971520,     -- 20 МБ
  allowed_mime      text[],                             -- null = будь-який тип
  is_public         boolean     not null default false,
  created_at        timestamptz not null default now()
);

create index buckets_client_idx on buckets (client);

comment on column buckets.used_bytes is 'Підтримується тригером; рахує логічний обсяг (дедуплікація не зменшує квоту клієнта)';

-- ------------------------------------------------------------
-- Ключі клієнтів API (доступ до /v1/files*)
-- ------------------------------------------------------------
create table api_keys (
  id          smallserial primary key,
  client      text        not null,                   -- 'erp', 'site' — чий це ключ
  key_hash    bytea       not null unique,            -- sha256 ключа; сам ключ не зберігається
  key_prefix  text        not null,                   -- перші 8 символів — впізнати ключ у списку
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz                             -- відкликаний ключ перестає діяти протягом хвилини
);

create index api_keys_client_idx on api_keys (client);

-- ------------------------------------------------------------
-- Логічні файли
-- ------------------------------------------------------------
create table files (
  id             uuid        primary key default gen_random_uuid(),
  bucket_id      smallint    not null references buckets(id),
  key            text        not null,                  -- 'orders/2026/inv-123.pdf'
  original_name  text        not null,
  current_ver    int,                                   -- null = ще не завантажено (FK тоді не перевіряється)
  comment        text,
  meta           jsonb       not null default '{}',
  tags           text[]      not null default '{}',
  author_id      uuid,
  owner_ref      text,                                  -- зв'язок з ERP: 'order:8812'
  legal_hold     boolean     not null default false,    -- блокує будь-яке видалення
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  expires_at     timestamptz,                           -- термін зберігання
  deleted_at     timestamptz,                           -- м'яке видалення
  purge_after    timestamptz                            -- коли можна знищити фізично
);

create unique index files_key_uk on files (bucket_id, key) where deleted_at is null;
create index files_expires_idx  on files (expires_at) where deleted_at is null and legal_hold = false;
create index files_purge_idx    on files (purge_after) where deleted_at is not null and legal_hold = false;
create index files_owner_idx    on files (owner_ref);
create index files_author_idx   on files (author_id);
create index files_meta_idx     on files using gin (meta jsonb_path_ops);
create index files_tags_idx     on files using gin (tags);
create index files_name_trgm    on files using gin (original_name gin_trgm_ops);  -- потребує pg_trgm

-- ------------------------------------------------------------
-- Архівні пакети
-- ------------------------------------------------------------
create table archive_packs (
  id            bigserial   primary key,
  name          text        not null unique,            -- arc-202503-001.tar
  source_month  date        not null,                   -- місяць створення вихідних файлів
  location      text        not null,                   -- 'cold:/mnt/cold' | 's3://bucket/prefix'
  size_bytes    bigint      not null,
  member_count  int         not null,
  sha256        bytea       not null,                   -- контрольна сума пакета
  index_json    jsonb       not null,                   -- {version_id: {offset, length, sha256}}
  created_at    timestamptz not null default now(),
  verified_at   timestamptz,                            -- пройшов повну перевірку
  offsite_at    timestamptz                             -- скопійований у зовнішнє сховище
);

create index archive_packs_month_idx on archive_packs (source_month);

-- ------------------------------------------------------------
-- Фізичні версії
-- ------------------------------------------------------------
create table file_versions (
  id                bigserial    primary key,
  file_id           uuid         not null references files(id) on delete cascade,
  -- дублює files.bucket_id: при каскадному видаленні батьківський рядок уже зник,
  -- а лічильник квоти має знати, з якого бакета віднімати
  bucket_id         smallint     not null references buckets(id),
  version           int          not null,
  storage_path      text         not null,              -- відносний шлях від buckets.root_path
  size_bytes        bigint       not null,
  sha256            bytea        not null,
  declared_mime     text,                               -- те, що прислав клієнт
  detected_mime     text         not null,              -- визначено за сигнатурою
  tier              storage_tier not null default 'hot',
  is_linked         boolean      not null default false, -- hardlink на існуючий блоб
  archive_pack_id   bigint       references archive_packs(id),
  pack_offset       bigint,
  pack_length       bigint,
  restore_expires_at timestamptz,                       -- коли прибрати відновлену копію з hot
  created_at        timestamptz  not null default now(),
  author_id         uuid,
  unique (file_id, version)
);

create index fv_tier_age_idx  on file_versions (created_at) where tier = 'hot';
create index fv_sha_idx       on file_versions (sha256) where tier = 'hot';
create index fv_restore_idx   on file_versions (restore_expires_at) where tier = 'hot' and restore_expires_at is not null;
create index fv_pack_idx      on file_versions (archive_pack_id);
create index fv_bucket_idx    on file_versions (bucket_id);

alter table files add constraint files_curver_fk
  foreign key (id, current_ver) references file_versions (file_id, version)
  deferrable initially deferred;

-- ------------------------------------------------------------
-- Постійні посилання на скачування.
-- На відміну від підписаних токенів, живуть у базі: тому можуть не мати терміну
-- і їх можна відкликати поштучно, не чіпаючи решту.
-- ------------------------------------------------------------
create table share_links (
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

create index share_links_file_idx on share_links (file_id);

-- ------------------------------------------------------------
-- Сесії завантаження (ідемпотентність PUT)
-- ------------------------------------------------------------
create table upload_sessions (
  jti           uuid         primary key,               -- ідентифікатор з підписаного токена
  file_id       uuid         not null references files(id) on delete cascade,
  state         upload_state not null default 'pending',
  version       int,                                    -- заповнюється при успіху
  size_bytes    bigint,
  sha256        bytea,
  error         text,
  client_ip     inet,
  started_at    timestamptz  not null default now(),
  finished_at   timestamptz
);

create index upload_sessions_gc_idx on upload_sessions (started_at);

-- ------------------------------------------------------------
-- Аудит доступу (партиціонований помісячно)
-- ------------------------------------------------------------
create table access_log (
  id          bigserial,
  at          timestamptz not null default now(),
  file_id     uuid,
  version     int,
  op          access_op   not null,
  actor_id    uuid,
  client_ip   inet,
  user_agent  text,
  bytes_sent  bigint,
  status      int,
  token_jti   uuid,
  note        text
) partition by range (at);

create index access_log_file_idx on access_log (file_id, at desc);

-- Річні партиції: поточний і наступний рік (далі їх підтримує ensureLogPartitions).
-- Аудит зберігається назавжди — старі партиції не видаляються.
do $$
declare y int := extract(year from now())::int;
begin
  for i in 0..1 loop
    execute format(
      'create table if not exists access_log_%s partition of access_log for values from (%L) to (%L)',
      y + i, make_date(y + i, 1, 1), make_date(y + i + 1, 1, 1));
  end loop;
end $$;

-- Страховка: рядок без річної партиції не губиться. Має лишатися порожньою —
-- якщо в ній опиняться рядки за рік, створення партиції на цей рік впаде.
create table if not exists access_log_default partition of access_log default;

-- ------------------------------------------------------------
-- Облік квоти
-- ------------------------------------------------------------
-- Проставляємо бакет версії автоматично: жоден виклик не мусить про це пам'ятати
create or replace function fv_set_bucket() returns trigger language plpgsql as $$
begin
  if new.bucket_id is null then
    select bucket_id into new.bucket_id from files where id = new.file_id;
  end if;
  return new;
end $$;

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

create trigger fv_quota_ins after insert on file_versions
  for each row execute function fv_quota_sync();
create trigger fv_quota_del after delete on file_versions
  for each row execute function fv_quota_sync();

create or replace function files_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create trigger files_touch_tr before update on files
  for each row execute function files_touch();

-- ------------------------------------------------------------
-- Перерахунок квоти (звірка, запускати раз на добу)
-- ------------------------------------------------------------
create or replace function recalc_quota() returns void language sql as $$
  update buckets b set used_bytes = coalesce((
    select sum(v.size_bytes) from file_versions v
    join files f on f.id = v.file_id
    where f.bucket_id = b.id), 0);
$$;

-- ------------------------------------------------------------
-- Видача ключа клієнту: select create_api_key('erp');
-- Повертає ключ один раз — у БД лишається тільки sha256.
-- ------------------------------------------------------------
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
-- Зручні представлення
-- ------------------------------------------------------------
create view v_current_files as
select f.*, v.id as version_id, v.storage_path, v.size_bytes, v.sha256,
       v.detected_mime, v.tier, v.archive_pack_id, b.name as bucket, b.root_path
from files f
join buckets b on b.id = f.bucket_id
left join file_versions v on v.file_id = f.id and v.version = f.current_ver
where f.deleted_at is null;
