import express from 'express';
import { cfg, pool } from './config.js';
import {
  NAME_RE, BUCKET_FIELDS, CLIENT_EDITABLE, settingsError, bucketQuery, bucketRoot, makeBucketDir,
  destroyBucket,
} from './buckets.js';
import { audit } from './storage.js';

/** Бакети клієнта: кожен бачить і чіпає лише свої. Монтується під requireApiKey. */
export const clientBuckets = express.Router();
const json = express.json({ limit: '64kb' });

const who = (res: express.Response): string => res.locals.client;

clientBuckets.get('/', async (_req, res) => {
  const { rows } = await pool.query(`${bucketQuery} where b.client = $1 order by b.name`, [who(res)]);
  res.json({ items: rows, limit: cfg.bucketsPerClient });
});

clientBuckets.post('/', json, async (req, res) => {
  const body = req.body ?? {};
  if (!NAME_RE.test(String(body.name ?? ''))) {
    return res.status(400).json({ error: 'name must match ^[a-z0-9][a-z0-9_-]{1,30}$', code: 'invalid_name' });
  }
  const err = settingsError(body, CLIENT_EDITABLE);
  if (err) return res.status(400).json({ error: err, code: 'validation' });

  const mine = (await pool.query(
    `select count(*)::int n from buckets where client = $1`, [who(res)])).rows[0].n;
  if (mine >= cfg.bucketsPerClient) {
    return res.status(409).json({
      error: `bucket limit reached: ${cfg.bucketsPerClient} per client`,
      code: 'bucket_limit', limit: cfg.bucketsPerClient,
    });
  }

  const root = bucketRoot(body.name);
  try {
    await makeBucketDir(root);
  } catch (e: any) {
    return res.status(500).json({ error: `cannot create ${root}: ${e.message}`, code: 'storage_error' });
  }

  try {
    const { rows } = await pool.query(
      `insert into buckets (name, client, root_path, default_ttl, keep_versions, quota_bytes)
       values ($1, $2, $3, $4::interval, coalesce($5::int, 3), $6::bigint)
       returning id`,
      [body.name, who(res), root, body.defaultTtl ?? null, body.keepVersions ?? null,
       cfg.defaultBucketQuota]);
    const { rows: full } = await pool.query(`${bucketQuery} where b.id = $1`, [rows[0].id]);
    res.status(201).json(full[0]);
  } catch (e: any) {
    // Назви глобально унікальні: тека на диску одна
    if (e.code === '23505') return res.status(409).json({ error: 'bucket name is already taken', code: 'bucket_exists' });
    throw e;
  }
});

clientBuckets.patch('/:name', json, async (req, res) => {
  const body = req.body ?? {};
  const err = settingsError(body, CLIENT_EDITABLE);
  if (err) return res.status(400).json({ error: err, code: 'validation' });

  const sets: string[] = [];
  const vals: unknown[] = [req.params.name, who(res)];
  for (const field of Object.keys(body)) {
    vals.push(body[field]);
    sets.push(`${BUCKET_FIELDS[field].col} = $${vals.length}${BUCKET_FIELDS[field].cast}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'nothing to update', code: 'nothing_to_update' });

  const { rows } = await pool.query(
    `update buckets set ${sets.join(', ')} where name = $1 and client = $2 returning id`, vals);
  if (!rows.length) return res.status(404).json({ error: 'no such bucket', code: 'bucket_not_found' });

  const { rows: full } = await pool.query(`${bucketQuery} where b.id = $1`, [rows[0].id]);
  res.json(full[0]);
});

/** Без ?force=1 — лише порожній бакет. З ним — разом з усіма файлами, незворотно. */
clientBuckets.delete('/:name', async (req, res) => {
  const force = req.query.force === '1' || req.query.force === 'true';
  const b = (await pool.query(
    `select b.id, b.name, b.root_path,
            (select count(*)::int from files f where f.bucket_id = b.id) files
       from buckets b where b.name = $1 and b.client = $2`, [req.params.name, who(res)])).rows[0];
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
    note: `bucket ${b.name} deleted by client${b.files ? ` with ${b.files} file(s)` : ''}`,
  });
  res.json({ deleted: true, files: b.files, ...r });
});
