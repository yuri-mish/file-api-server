import express from 'express';
import path from 'node:path';
import { pool } from './config.js';
import { requireAdmin } from './auth.js';
import { audit } from './storage.js';
import { approvalMessage, send } from './mail.js';
import {
  NAME_RE, BUCKET_FIELDS, settingsError, bucketQuery, bucketRoot, makeBucketDir, destroyBucket,
} from './buckets.js';

export const adminApi = express.Router();
const json = express.json({ limit: '64kb' });

/**
 * Сторінку віддаємо без пароля: його вводять уже в ній. Усе нижче — тільки з ADMIN_PASS.
 * Це друга сторінка збірки web/ (vite, entry admin.html); js і css до неї
 * вантажаться з /v1/app, де лежить решта тієї самої збірки.
 */
adminApi.get('/', (_req, res) => {
  res.sendFile(path.join(import.meta.dirname, '..', 'public', 'app', 'admin.html'));
});

adminApi.use(requireAdmin);

// Адміну дозволено все, зокрема квоти й зміна власника
const ADMIN_EDITABLE = Object.keys(BUCKET_FIELDS);

// ------------------------------------------------------------
// Бакети
// ------------------------------------------------------------
adminApi.get('/buckets', async (_req, res) => {
  const { rows } = await pool.query(`${bucketQuery} order by b.client nulls last, b.name`);
  res.json({ items: rows });
});

adminApi.post('/buckets', json, async (req, res) => {
  const body = req.body ?? {};
  if (!NAME_RE.test(String(body.name ?? ''))) {
    return res.status(400).json({ error: 'name must match ^[a-z0-9][a-z0-9_-]{1,30}$', code: 'invalid_name' });
  }
  const err = settingsError(body, ADMIN_EDITABLE);
  if (err) return res.status(400).json({ error: err, code: 'validation' });

  const root = bucketRoot(body.name);
  try {
    await makeBucketDir(root);
  } catch (e: any) {
    return res.status(500).json({ error: `cannot create ${root}: ${e.message}`, code: 'storage_error' });
  }

  try {
    const { rows } = await pool.query(
      `insert into buckets (name, client, root_path, default_ttl, keep_versions, archive_after,
                            quota_bytes, max_object_bytes, allowed_mime)
       values ($1, $2, $3, $4::interval, coalesce($5::int, 3),
               coalesce($6::interval, interval '12 months'),
               $7::bigint, coalesce($8::bigint, 20971520), $9::text[])
       returning id`,
      [body.name, body.client ?? null, root, body.defaultTtl ?? null, body.keepVersions ?? null,
       body.archiveAfter ?? null, body.quotaBytes ?? null, body.maxObjectBytes ?? null,
       body.allowedMime ?? null]);
    const { rows: full } = await pool.query(`${bucketQuery} where b.id = $1`, [rows[0].id]);
    res.status(201).json(full[0]);
  } catch (e: any) {
    if (e.code === '23505') return res.status(409).json({ error: 'bucket already exists', code: 'bucket_exists' });
    throw e;
  }
});

adminApi.patch('/buckets/:name', json, async (req, res) => {
  const body = req.body ?? {};
  const err = settingsError(body, ADMIN_EDITABLE);
  if (err) return res.status(400).json({ error: err, code: 'validation' });

  const sets: string[] = [];
  const vals: unknown[] = [req.params.name];
  for (const field of Object.keys(body)) {
    vals.push(body[field]);
    sets.push(`${BUCKET_FIELDS[field].col} = $${vals.length}${BUCKET_FIELDS[field].cast}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'nothing to update', code: 'nothing_to_update' });

  const { rows } = await pool.query(
    `update buckets set ${sets.join(', ')} where name = $1 returning id`, vals);
  if (!rows.length) return res.status(404).json({ error: 'no such bucket', code: 'bucket_not_found' });

  const { rows: full } = await pool.query(`${bucketQuery} where b.id = $1`, [rows[0].id]);
  res.json(full[0]);
});

/**
 * Видалення бакета. Без ?force=1 — лише порожнього, і тека на диску лишається.
 * З ?force=1 — разом з усіма файлами, версіями й байтами: це незворотно.
 * Файли, видалені м'яко й ще не знищені, теж рахуються як наявні.
 */
adminApi.delete('/buckets/:name', async (req, res) => {
  const force = req.query.force === '1' || req.query.force === 'true';
  const b = (await pool.query(
    `select b.id, b.name, b.root_path,
            (select count(*)::int from files f where f.bucket_id = b.id) files
       from buckets b where b.name = $1`, [req.params.name])).rows[0];
  if (!b) return res.status(404).json({ error: 'no such bucket', code: 'bucket_not_found' });
  if (b.files > 0 && !force) {
    return res.status(409).json({
      error: `bucket is not empty: ${b.files} file(s). Use ?force=1 to delete them too`,
      code: 'bucket_not_empty', files: b.files,
    });
  }

  const r = await destroyBucket(b);
  await audit({
    op: 'edit', status: 200, ip: req.ip,
    note: `bucket ${b.name} deleted${force ? ` with ${b.files} file(s), ${r.versions} version(s)` : ''}`,
  });

  res.json({ deleted: true, files: b.files, ...r });
});

// ------------------------------------------------------------
// Облікові записи клієнтів: підтвердження й блокування
// ------------------------------------------------------------
adminApi.get('/clients', async (_req, res) => {
  const { rows } = await pool.query(
    `select c.id, c.name, c.email, c.status::text, c.lang, c.created_at, c.approved_at,
            (select count(*)::int from buckets b where b.client = c.name) buckets,
            (select count(*)::int from api_keys k
              where k.client = c.name and (k.revoked_at is null or k.revoked_at > now())) live_keys
       from clients c
      order by case c.status when 'pending' then 0 when 'active' then 1 else 2 end, c.created_at`);
  res.json({ items: rows });
});

const setStatus = (status: 'active' | 'blocked', stamp: boolean): express.RequestHandler =>
  async (req, res) => {
    const { rows } = await pool.query(
      `update clients set status = $2::client_status
            ${stamp ? ', approved_at = coalesce(approved_at, now())' : ''}
        where name = $1
        returning id, name, email, status::text, created_at, approved_at`,
      [req.params.name, status]);
    if (!rows.length) return res.status(404).json({ error: 'no such client', code: 'client_not_found' });
    res.json(rows[0]);
  };

/**
 * Повне видалення облікового запису разом з його ключами.
 * Бакети не чіпаємо: якщо вони є, спершу їх треба прибрати — інакше лишилися б
 * бакети з власником, якого не існує, і доступ до них зник би мовчки.
 */
adminApi.delete('/clients/:name', async (req, res) => {
  const c = (await pool.query(
    `select c.id, c.name,
            (select count(*)::int from buckets b where b.client = c.name) buckets
       from clients c where c.name = $1`, [req.params.name])).rows[0];
  if (!c) return res.status(404).json({ error: 'no such client', code: 'client_not_found' });
  if (c.buckets > 0) {
    return res.status(409).json({
      error: `client has ${c.buckets} bucket(s), delete them first`,
      code: 'client_has_buckets', buckets: c.buckets,
    });
  }

  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rowCount: keys } = await client.query(`delete from api_keys where client = $1`, [c.name]);
    await client.query(`delete from clients where id = $1`, [c.id]);
    await client.query('commit');
    res.json({ deleted: true, keysRemoved: keys });
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});

/** Підтвердження: клієнт одразу отримує лист із тим, що робити далі */
adminApi.post('/clients/:name/approve', async (req, res) => {
  const { rows } = await pool.query(
    `update clients set status = 'active', approved_at = coalesce(approved_at, now())
      where name = $1
      returning id, name, email, status::text, lang, created_at, approved_at`, [req.params.name]);
  if (!rows.length) return res.status(404).json({ error: 'no such client', code: 'client_not_found' });

  const mailSent = await send(rows[0].email, approvalMessage(rows[0]));
  res.json({ ...rows[0], mailSent });
});
adminApi.post('/clients/:name/block', setStatus('blocked', false));
adminApi.post('/clients/:name/unblock', setStatus('active', false));

// ------------------------------------------------------------
// Ключі
// ------------------------------------------------------------
adminApi.get('/keys', async (_req, res) => {
  const { rows } = await pool.query(
    `select k.id, k.client, k.key_prefix, k.created_at, k.revoked_at,
            (select count(*)::int from buckets b where b.client = k.client) buckets
       from api_keys k order by k.revoked_at nulls first, k.client, k.id`);
  res.json({ items: rows });
});

adminApi.post('/keys', json, async (req, res) => {
  const { client } = req.body ?? {};
  if (typeof client !== 'string' || !client.trim() || client.length > 60) {
    return res.status(400).json({ error: 'client must be a non-empty string up to 60 chars', code: 'invalid_client' });
  }
  const { rows } = await pool.query(`select create_api_key($1) key`, [client.trim()]);
  const key = rows[0].key;
  const row = (await pool.query(
    `select id, client, key_prefix, created_at from api_keys where key_prefix = $1
      order by id desc limit 1`, [key.slice(0, 8)])).rows[0];
  // Ключ показується ОДИН раз: у базі лише його sha256
  res.status(201).json({ ...row, key });
});

adminApi.post('/keys/:id/revoke', async (req, res) => {
  // api_keys.id — smallint; усе поза його діапазоном існувати не може, тож це одразу 404
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 32767) return res.status(404).json({ error: 'no such key', code: 'key_not_found' });
  const { rows } = await pool.query(
    `update api_keys set revoked_at = now() where id = $1 and revoked_at is null
      returning id, client, key_prefix, revoked_at`, [id]);
  if (!rows.length) {
    const exists = (await pool.query(`select 1 from api_keys where id = $1`, [id])).rowCount;
    return res.status(exists ? 409 : 404).json(exists
      ? { error: 'key already revoked', code: 'already_revoked' }
      : { error: 'no such key', code: 'key_not_found' });
  }
  res.json(rows[0]);
});
