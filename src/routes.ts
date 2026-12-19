import express, { Request, Response } from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { cfg, pool } from './config.js';
import { sign, verify, newGrant, TokenError, Grant } from './signing.js';
import {
  hotRelPath, abs, receiveToTmp, commitTmp, tryDedupe, reserveQuota,
  checkMimeAllowed, audit, SizeLimitError, QuotaError,
} from './storage.js';
import { clientAuth } from './auth.js';
import { adminApi } from './admin.js';
import { clientBuckets } from './clientBuckets.js';
import { account } from './account.js';
import { getLogger } from './logging/logger.js';

const log = getLogger('routes');

export const api = express.Router();
// Адміністрування бакетів і ключів — окремим роутером, під паролем ADMIN_PASS
api.use('/admin', adminApi);
// Керування файлами — лише клієнти з ключем з api_keys. /upload/:token і /d/:token лишаються публічними.
// Клієнт бачить тільки бакети, де buckets.client = його ім'я з ключа (res.locals.client).
api.use('/files', clientAuth);
// Заливка одним запитом: створити файл, прийняти байти, повернути посилання (до роутера бакетів)
api.put('/buckets/:bucket/upload{/:name}', clientAuth, (req, res) => directUpload(req, res));
api.use('/buckets', clientAuth, clientBuckets);
// Кабінет клієнта в браузері: реєстрація, вхід, ключ, свої бакети (сесія в cookie)
api.use('/account', account);

// Зібраний React-застосунок кабінету: /v1/app
const appDir = path.join(import.meta.dirname, '..', 'public', 'app');
api.use('/app', express.static(appDir));
// Будь-який інший шлях усередині застосунку віддає index.html — маршрутизація на боці браузера
api.get('/app/*splat', (_req, res) => res.sendFile(path.join(appDir, 'index.html')));
const json = express.json({ limit: '256kb' });

const ip = (r: Request) => (r.headers['x-forwarded-for'] as string)?.split(',')[0].trim() ?? r.ip;
const ua = (r: Request) => (r.headers['user-agent'] as string | undefined)?.slice(0, 300);

/**
 * Один прохід по req.query: ?tag=a&tag=b приходить масивом, і така умова перестає
 * збігатися з чим-небудь. Лишаємо перше значення, далі в коді — звичайні рядки.
 */
const flat = (query: Request['query']): Record<string, string | undefined> => {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(query)) {
    const first = Array.isArray(v) ? v[0] : v;
    if (typeof first === 'string') out[k] = first;
  }
  return out;
};

/** Ціле число в межах [min, max]; сміття на кшталт ?limit=abc не має валити запит у БД */
const int = (v: string | undefined, def: number, min: number, max: number): number => {
  const n = Math.trunc(Number(v));
  return v !== undefined && Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Не передано — можна; передано — має бути uuid. Перевіряємо до БД і до підпису посилання. */
const uuidOrEmpty = (v: unknown) => v == null || (typeof v === 'string' && UUID_RE.test(v));

// ============================================================
// 1. Створення логічного файлу + посилання на завантаження
// ============================================================
interface CreatedFile { id: string; key: string; expires_at: Date | null; max_object_bytes: string }

/**
 * Порожній логічний файл у бакеті клієнта. Немає такого бакета (або він чужий) — null.
 * Один запит замість begin/select/insert/commit: вставка одна, транзакція нічого не додає.
 */
async function createFile(client: string, p: {
  bucket: string; originalName: string; key?: string; comment?: string; meta?: unknown; tags?: unknown;
  ownerRef?: string; authorId?: string; expiresAt?: string;
}): Promise<CreatedFile | null> {
  const logicalKey = p.key ?? `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}`;
  // Немає такого бакета → CTE b порожній → insert не спрацьовує → нуль рядків.
  const { rows } = await pool.query(
    `with b as (
       select id, default_ttl, max_object_bytes from buckets
        where name = $1 and client = $10
     ), ins as (
       insert into files (bucket_id, key, original_name, comment, meta, tags,
                          owner_ref, author_id, expires_at)
       select b.id, $2, $3, $4, coalesce($5::jsonb,'{}'), coalesce($6::text[],'{}'), $7, $8,
              coalesce($9::timestamptz,
                       case when b.default_ttl is null then null else now() + b.default_ttl end)
         from b
       returning id, key, expires_at
     )
     select ins.id, ins.key, ins.expires_at, b.max_object_bytes from ins, b`,
    [p.bucket, logicalKey, p.originalName, p.comment ?? null, p.meta ?? null, p.tags ?? null,
     p.ownerRef ?? null, p.authorId ?? null, p.expiresAt ?? null, client],
  );
  return rows[0] ?? null;
}

const MAX_DOWNLOAD_TTL = 86400 * 7;

/**
 * Підписане посилання на читання. Посилання не зберігається ніде, тож його можна
 * видати й до заливки: поки байтів немає, воно відповідає 404.
 */
function downloadLink(fid: string, ttlSec: number, o: { ver?: number; inline?: boolean; act?: string } = {}) {
  const g = newGrant('get', fid, Math.min(ttlSec, MAX_DOWNLOAD_TTL), {
    ver: o.ver ?? undefined, dl: o.inline ? 0 : 1, act: o.act,
  });
  return { url: `${cfg.publicBase}/v1/d/${sign(g)}`, expiresAt: new Date(g.exp * 1000).toISOString() };
}

const validTtl = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) >= 1);

api.post('/files', json, async (req: Request, res: Response) => {
  const {
    bucket, key, originalName, comment, meta, tags, ownerRef, authorId,
    ttlSeconds, maxBytes, expiresAt, download,
  } = req.body ?? {};

  if (!bucket || !originalName) {
    return res.status(400).json({ error: 'bucket and originalName are required', code: 'fields_required' });
  }
  if (!uuidOrEmpty(authorId)) return res.status(400).json({ error: 'authorId must be a uuid', code: 'invalid_author' });
  if (download != null && (typeof download !== 'object' || !validTtl(download.ttlSeconds))) {
    return res.status(400).json({ error: 'download.ttlSeconds must be a positive integer (max 604800)', code: 'invalid_ttl' });
  }

  let f;
  try {
    f = await createFile(res.locals.client, {
      bucket, key, originalName, comment, meta, tags, ownerRef, authorId, expiresAt,
    });
  } catch (e: any) {
    if (e.code === '23505') return res.status(409).json({ error: 'key already exists', code: 'object_key_exists' });
    throw e;
  }
  if (!f) return res.status(404).json({ error: 'no such bucket', code: 'bucket_not_found' });

  const limit = Math.min(Number(maxBytes ?? f.max_object_bytes), Number(f.max_object_bytes));
  const g = newGrant('put', f.id, Number(ttlSeconds ?? cfg.uploadTtl), { max: limit, act: authorId });

  // download: {} — одразу й посилання на читання, щоб не робити окремий /sign після заливки
  const dl = download != null
    ? downloadLink(f.id, Number(download.ttlSeconds ?? cfg.downloadTtl), { inline: !!download.inline, act: authorId })
    : null;

  res.status(201).json({
    id: f.id,
    key: f.key,
    expiresAt: f.expires_at,
    uploadUrl: `${cfg.publicBase}/v1/upload/${sign(g)}`,
    maxBytes: limit,
    expiresIn: g.exp - Math.floor(Date.now() / 1000),
    ...(dl ? { downloadUrl: dl.url, downloadExpiresAt: dl.expiresAt } : {}),
  });
});

// ============================================================
// 1а. Заливка одним запитом (сервер-сервер, скрипти):
//     PUT /v1/buckets/:bucket/upload/:name  або  .../upload?name=...
//     тіло — байти; ?link=<сек> (0 — без посилання), ?inline=1; Idempotency-Key — повтор без дубля
// ============================================================
const IDEM_RE = /^[\x21-\x7e]{1,200}$/;

/** Стабільний uuid з рядка: той самий Idempotency-Key того самого клієнта → той самий jti. */
function uuidFrom(s: string): string {
  const h = crypto.createHash('sha256').update(s).digest();
  h[6] = (h[6] & 0x0f) | 0x80; // версія 8 (власна схема)
  h[8] = (h[8] & 0x3f) | 0x80; // варіант RFC 4122
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/** Порожній файл, що так і не отримав байтів, — прибираємо, щоб не висів у бакеті. */
const dropEmpty = (fid: string) =>
  pool.query(`delete from files where id = $1 and current_ver is null`, [fid]).catch((err) => {
    log.warn({ err, fileId: fid }, 'empty file cleanup failed');
  });

async function directUpload(req: Request, res: Response) {
  const q = flat(req.query);
  const name = String(req.params.name ?? q.name ?? '').trim();
  if (!name || name.length > 255 || /[\u0000-\u001f\u007f/\\]/.test(name)) {
    return res.status(400).json({ error: 'file name is required (path /upload/<name> or ?name=), up to 255 chars, no slashes', code: 'invalid_name' });
  }
  const linkTtl = int(q.link, cfg.downloadTtl, 0, MAX_DOWNLOAD_TTL);
  const inline = q.inline === '1' || q.inline === 'true';
  const client: string = res.locals.client;
  const withLink = (fid: string) => {
    if (!linkTtl) return {};
    const l = downloadLink(fid, linkTtl, { inline });
    return { url: l.url, urlExpiresAt: l.expiresAt };
  };

  let jti: string = crypto.randomUUID();
  const idem = req.headers['idempotency-key'];
  if (idem !== undefined) {
    if (typeof idem !== 'string' || !IDEM_RE.test(idem)) {
      return res.status(400).json({ error: 'Idempotency-Key: 1-200 printable ASCII chars', code: 'invalid_idempotency_key' });
    }
    jti = uuidFrom(`${client}\n${idem}`);
    const s = (await pool.query(
      `select s.state, s.file_id, s.version, s.size_bytes, s.sha256, f.expires_at
         from upload_sessions s join files f on f.id = s.file_id
        where s.jti = $1 and f.deleted_at is null`, [jti])).rows[0];
    if (s?.state === 'completed') {
      return res.status(200).json({
        id: s.file_id, version: s.version, size: Number(s.size_bytes), sha256: s.sha256.toString('hex'),
        idempotent: true, storedUntil: s.expires_at, ...withLink(s.file_id),
      });
    }
    if (s?.state === 'pending') return res.status(409).json({ error: 'upload already in progress', code: 'upload_in_progress' });
    // failed-сесій не лишається: їхній порожній файл видаляється разом із сесією (cascade)
  }

  const f = await createFile(client, { bucket: req.params.bucket as string, originalName: name });
  if (!f) return res.status(404).json({ error: 'no such bucket', code: 'bucket_not_found' });

  const g = newGrant('put', f.id, cfg.uploadTtl, { jti, max: Number(f.max_object_bytes) });
  let r: UploadResult;
  try {
    r = await acceptUpload(req, g);
  } catch (e) {
    await dropEmpty(f.id);
    throw e;
  }
  if (r.status >= 300 || r.body.idempotent) {
    // помилка — або паралельний запит з тим самим ключем устиг першим: наш файл зайвий
    await dropEmpty(f.id);
    if (r.status >= 300) return res.status(r.status).json(r.body);
  }
  const fid = r.body.id as string;
  res.status(r.status).json({
    ...r.body,
    storedUntil: fid === f.id ? f.expires_at : undefined,
    ...withLink(fid),
  });
}

// ============================================================
// 2. Посилання на перезапис існуючого файлу
// ============================================================
api.post('/files/:id/upload-url', json, async (req, res) => {
  if (!uuidOrEmpty(req.body?.authorId)) return res.status(400).json({ error: 'authorId must be a uuid', code: 'invalid_author' });
  const { rows } = await pool.query(
    `select f.id, b.max_object_bytes from files f join buckets b on b.id = f.bucket_id
      where f.id = $1 and f.deleted_at is null and b.client = $2`,
    [req.params.id, res.locals.client]);
  if (!rows.length) return res.status(404).json({ error: 'not found', code: 'not_found' });

  const limit = Math.min(Number(req.body?.maxBytes ?? rows[0].max_object_bytes),
                         Number(rows[0].max_object_bytes));
  const g = newGrant('put', rows[0].id, Number(req.body?.ttlSeconds ?? cfg.uploadTtl),
                     { max: limit, act: req.body?.authorId });
  res.json({ uploadUrl: `${cfg.publicBase}/v1/upload/${sign(g)}`, maxBytes: limit });
});

// ============================================================
// 3. Завантаження — ідемпотентне за jti токена
// ============================================================
api.put('/upload/:token', async (req, res) => {
  let g: Grant;
  try { g = verify(req.params.token); }
  catch (e: any) {
    await audit({ op: 'denied', ip: ip(req), ua: ua(req), status: e.code ?? 403, note: e.message });
    return res.status(e.code ?? 403).json({ error: e.message, code: 'invalid_token' });
  }
  if (g.op !== 'put') return res.status(403).json({ error: 'token is not an upload grant', code: 'wrong_token_op' });
  const r = await acceptUpload(req, g);
  res.status(r.status).json(r.body);
});

type UploadResult = { status: number; body: Record<string, unknown> };

/**
 * Приймає тіло запиту як нову версію файлу g.fid. Спільне для /upload/:token і заливки
 * одним запитом. Та сама сесія (jti) не створює другу версію.
 */
async function acceptUpload(req: Request, g: Grant): Promise<UploadResult> {
  // --- ідемпотентність: та сама сесія не створює другу версію
  const claim = await pool.query(
    `insert into upload_sessions (jti, file_id, client_ip) values ($1,$2,$3)
     on conflict (jti) do nothing returning jti`,
    [g.jti, g.fid, ip(req)],
  );
  if (!claim.rows.length) {
    const s = (await pool.query(`select * from upload_sessions where jti = $1`, [g.jti])).rows[0];
    if (s.state === 'completed') {
      return { status: 200, body: {
        id: s.file_id, version: s.version, size: Number(s.size_bytes),
        sha256: s.sha256.toString('hex'), idempotent: true,
      } };
    }
    if (s.state === 'pending') return { status: 409, body: { error: 'upload already in progress', code: 'upload_in_progress' } };
    return { status: 409, body: { error: 'this upload token was already used and failed', code: 'upload_failed_before' } };
  }

  const meta = (await pool.query(
    `select f.id, f.original_name, f.current_ver, b.id bucket_id, b.root_path,
            b.allowed_mime, b.max_object_bytes
       from files f join buckets b on b.id = f.bucket_id
      where f.id = $1 and f.deleted_at is null`, [g.fid])).rows[0];

  if (!meta) {
    await fail(g.jti, 'file not found');
    return { status: 404, body: { error: 'file not found', code: 'file_not_found' } };
  }

  const hardMax = Math.min(g.max ?? Infinity, Number(meta.max_object_bytes));

  // --- ранній відсів за Content-Length, до запису байтів
  const declaredLen = Number(req.headers['content-length'] ?? 0);
  if (declaredLen && declaredLen > hardMax) {
    await fail(g.jti, 'content-length exceeds limit');
    return { status: 413, body: { error: `max ${hardMax} bytes`, code: 'too_large', maxBytes: hardMax } };
  }

  let received;
  try {
    received = await receiveToTmp(req, meta.root_path, meta.original_name, hardMax);
  } catch (e: any) {
    await fail(g.jti, e.message);
    if (e instanceof SizeLimitError) {
      return { status: 413, body: { error: e.message, code: 'too_large', maxBytes: hardMax } };
    }
    throw e;
  }

  const declaredMime = (req.headers['content-type'] as string | undefined) ?? null;
  const nextVer = (meta.current_ver ?? 0) + 1;
  const relPath = hotRelPath(meta.id, nextVer);
  const finalAbs = abs(meta.root_path, relPath);

  const client = await pool.connect();
  try {
    await client.query('begin');

    checkMimeAllowed(meta.allowed_mime, received.detectedMime);
    await reserveQuota(client, meta.bucket_id, received.size);

    const linked = await tryDedupe(client, received.sha256, received.size, finalAbs, meta.root_path);
    if (linked) {
      await fsp.rm(received.tmpPath, { force: true });
    } else {
      await commitTmp(received.tmpPath, finalAbs);
    }

    await client.query(
      `insert into file_versions (file_id, version, storage_path, size_bytes, sha256,
                                  declared_mime, detected_mime, is_linked, author_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [meta.id, nextVer, relPath, received.size, received.sha256,
       declaredMime, received.detectedMime, linked, g.act ?? null],
    );

    await client.query(`update files set current_ver = $2 where id = $1`, [meta.id, nextVer]);

    await client.query(
      `update upload_sessions set state = 'completed', version = $2, size_bytes = $3,
              sha256 = $4, finished_at = now() where jti = $1`,
      [g.jti, nextVer, received.size, received.sha256],
    );

    await client.query('commit');

    await audit({ fileId: meta.id, version: nextVer, op: 'put', actorId: g.act,
                  ip: ip(req), ua: ua(req), bytes: received.size, status: 201, jti: g.jti });

    return { status: 201, body: {
      id: meta.id, version: nextVer, size: received.size,
      sha256: received.sha256.toString('hex'),
      mime: received.detectedMime, deduplicated: linked,
    } };
  } catch (e: any) {
    await client.query('rollback').catch(() => {});
    await fsp.rm(received.tmpPath, { force: true });
    await fsp.rm(finalAbs, { force: true }).catch(() => {});
    await fail(g.jti, e.message);
    if (e instanceof QuotaError) return { status: 413, body: { error: e.message, code: 'quota_exceeded' } };
    throw e;
  } finally {
    client.release();
  }
}

async function fail(jti: string, error: string) {
  await pool.query(
    `update upload_sessions set state = 'failed', error = $2, finished_at = now() where jti = $1`,
    [jti, error.slice(0, 500)],
  );
}

// ============================================================
// 4. Посилання на скачування
// ============================================================
api.post('/files/:id/sign', json, async (req, res) => {
  if (!uuidOrEmpty(req.body?.authorId)) return res.status(400).json({ error: 'authorId must be a uuid', code: 'invalid_author' });
  const { rows } = await pool.query(
    `select f.id, f.current_ver from files f join buckets b on b.id = f.bucket_id
      where f.id = $1 and f.deleted_at is null and b.client = $2`,
    [req.params.id, res.locals.client]);
  if (!rows.length) return res.status(404).json({ error: 'not found', code: 'not_found' });

  const asked = req.body?.ttlSeconds;
  if (!validTtl(asked)) {
    return res.status(400).json({ error: 'ttlSeconds must be a positive integer (max 604800)', code: 'invalid_ttl' });
  }
  res.json(downloadLink(rows[0].id, Number(asked ?? cfg.downloadTtl), {
    ver: req.body?.version ?? undefined, inline: !!req.body?.inline, act: req.body?.authorId,
  }));
});

// ============================================================
// 5. Віддача файлу
// ============================================================
api.get('/d/:token', async (req, res) => {
  let g: Grant;
  try { g = verify(req.params.token); }
  catch (e: any) {
    await audit({ op: 'denied', ip: ip(req), ua: ua(req), status: e.code ?? 403, note: e.message });
    return res.status(e.code ?? 403).json({ error: e.message, code: 'invalid_token' });
  }
  if (g.op !== 'get') return res.status(403).json({ error: 'token is not a download grant', code: 'wrong_token_op' });
  await serveVersion(req, res, { fid: g.fid, ver: g.ver ?? null, inline: g.dl === 0, act: g.act, jti: g.jti });
});

/**
 * Спільна віддача версії файлу: для підписаних посилань (/d/:token)
 * і для постійних (/s/:id). Сам доступ перевіряється до виклику.
 */
async function serveVersion(req: Request, res: Response, o: {
  fid: string; ver: number | null; inline: boolean; act?: string | null; jti?: string;
}) {
  const { rows } = await pool.query(
    `select f.id, f.original_name, f.deleted_at, v.id vid, v.version, v.storage_path,
            v.size_bytes, v.sha256, v.detected_mime, v.tier, b.root_path
       from files f
       join buckets b on b.id = f.bucket_id
       join file_versions v on v.file_id = f.id
                           and v.version = coalesce($2::int, f.current_ver)
      where f.id = $1`, [o.fid, o.ver]);

  const row = rows[0];
  if (!row || row.deleted_at) {
    await audit({ fileId: o.fid, op: 'denied', ip: ip(req), status: 404, jti: o.jti });
    return res.status(404).json({ error: 'not found', code: 'not_found' });
  }

  // --- файл у холодному шарі: ставимо в чергу відновлення
  if (row.tier !== 'hot') {
    if (row.tier === 'archived') {
      await pool.query(
        `update file_versions set tier = 'restoring' where id = $1 and tier = 'archived'`,
        [row.vid]);
    }
    await audit({ fileId: row.id, version: row.version, op: 'restore',
                  ip: ip(req), status: 202, jti: o.jti });
    return res.status(202)
      .set('Retry-After', '60')
      .json({ status: 'restoring', statusUrl: `${cfg.publicBase}/v1/files/${row.id}` });
  }

  // storage_path — від кореня бакета, а alias у nginx — від STORAGE_ROOT: шлях рахуємо від нього.
  // До заголовків і аудиту: помилка конфігурації не має віддати «файл» із JSON усередині.
  let accelPath: string | undefined;
  if (!cfg.directServe) {
    const rel = path.relative(cfg.storageRoot, abs(row.root_path, row.storage_path));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`bucket root ${row.root_path} is outside STORAGE_ROOT ${cfg.storageRoot}`);
    }
    accelPath = `${cfg.accelPrefix}/${encodeURI(rel.split(path.sep).join('/'))}`;
  }

  const filename = encodeURIComponent(row.original_name);
  res.set('Content-Type', row.detected_mime);
  res.set('Content-Disposition',
    `${o.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`);
  res.set('ETag', `"${row.sha256.toString('hex')}"`);
  res.set('Cache-Control', 'private, max-age=300');
  res.set('X-Content-Type-Options', 'nosniff');

  await audit({ fileId: row.id, version: row.version, op: 'get', actorId: o.act ?? undefined,
                ip: ip(req), ua: ua(req), bytes: Number(row.size_bytes), status: 200, jti: o.jti });

  if (cfg.directServe) {
    return fs.createReadStream(abs(row.root_path, row.storage_path)).pipe(res);
  }
  // nginx віддає байти сам: Range, keep-alive, sendfile
  res.set('X-Accel-Redirect', accelPath!);
  res.end();
}

// ============================================================
// 5a. Постійні посилання: живуть у базі, тому їх можна відкликати поштучно
// ============================================================
api.post('/files/:id/shares', json, async (req, res) => {
  const { version, inline, ttlSeconds, expiresAt, comment, authorId } = req.body ?? {};
  if (!uuidOrEmpty(authorId)) return res.status(400).json({ error: 'authorId must be a uuid', code: 'invalid_author' });
  if (ttlSeconds !== undefined && ttlSeconds !== null && (!Number.isInteger(ttlSeconds) || ttlSeconds < 1)) {
    return res.status(400).json({ error: 'ttlSeconds must be a positive integer or null (null = назавжди)', code: 'invalid_ttl' });
  }
  if (expiresAt !== undefined && expiresAt !== null
      && !(typeof expiresAt === 'string' && !Number.isNaN(Date.parse(expiresAt)))) {
    return res.status(400).json({ error: 'expiresAt must be an ISO date or null', code: 'invalid_expires' });
  }
  if (version !== undefined && version !== null && !Number.isInteger(version)) {
    return res.status(400).json({ error: 'version must be an integer or null (null = поточна)', code: 'invalid_version' });
  }

  const own = await pool.query(
    `select f.id from files f join buckets b on b.id = f.bucket_id
      where f.id = $1 and f.deleted_at is null and b.client = $2`,
    [req.params.id, res.locals.client]);
  if (!own.rowCount) return res.status(404).json({ error: 'not found', code: 'not_found' });

  const { rows } = await pool.query(
    `insert into share_links (file_id, version, inline, comment, author_id, expires_at)
     values ($1, $2::int, coalesce($3::boolean, false), $4, $5::uuid,
             case when $6::timestamptz is not null then $6::timestamptz
                  when $7::int is not null then now() + ($7 || ' seconds')::interval
                  else null end)
     returning id, version, inline, comment, created_at, expires_at`,
    [req.params.id, version ?? null, inline ?? null, comment ?? null, authorId ?? null,
     expiresAt ?? null, ttlSeconds ?? null]);

  res.status(201).json({ ...rows[0], url: `${cfg.publicBase}/v1/s/${rows[0].id}` });
});

api.get('/files/:id/shares', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'id must be a uuid', code: 'invalid_id' });
  const { rows } = await pool.query(
    `select s.id, s.version, s.inline, s.comment, s.created_at, s.expires_at, s.revoked_at,
            s.hits, s.last_hit_at,
            (s.revoked_at is null and (s.expires_at is null or s.expires_at > now())) as works
       from share_links s
       join files f on f.id = s.file_id
       join buckets b on b.id = f.bucket_id
      where s.file_id = $1 and b.client = $2
      order by s.created_at desc`, [req.params.id, res.locals.client]);
  res.json({ items: rows.map((r) => ({ ...r, url: `${cfg.publicBase}/v1/s/${r.id}` })) });
});

api.post('/files/:id/shares/:shareId/revoke', async (req, res) => {
  if (!UUID_RE.test(req.params.shareId)) return res.status(404).json({ error: 'no such link', code: 'link_not_found' });
  const { rows } = await pool.query(
    `update share_links s set revoked_at = now()
       from files f join buckets b on b.id = f.bucket_id
      where s.id = $1 and s.file_id = f.id and f.id = $2 and b.client = $3 and s.revoked_at is null
      returning s.id, s.revoked_at`,
    [req.params.shareId, req.params.id, res.locals.client]);
  if (!rows.length) {
    const gone = await pool.query(
      `select s.revoked_at from share_links s
         join files f on f.id = s.file_id join buckets b on b.id = f.bucket_id
        where s.id = $1 and b.client = $2`, [req.params.shareId, res.locals.client]);
    if (gone.rowCount) return res.status(409).json({ error: 'link is already revoked', code: 'already_revoked' });
    return res.status(404).json({ error: 'no such link', code: 'link_not_found' });
  }
  res.json({ revoked: true, ...rows[0] });
});

// Саме посилання: ключ не потрібен, перевірка — по базі
api.get('/s/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'not found', code: 'not_found' });
  const s = (await pool.query(
    `select id, file_id, version, inline, author_id, expires_at, revoked_at
       from share_links where id = $1`, [req.params.id])).rows[0];

  if (!s) {
    await audit({ op: 'denied', ip: ip(req), ua: ua(req), status: 404, note: 'unknown share link' });
    return res.status(404).json({ error: 'not found', code: 'not_found' });
  }
  if (s.revoked_at) {
    await audit({ fileId: s.file_id, op: 'denied', ip: ip(req), status: 410, note: 'share link revoked' });
    return res.status(410).json({ error: 'link revoked', code: 'link_revoked' });
  }
  if (s.expires_at && new Date(s.expires_at) < new Date()) {
    await audit({ fileId: s.file_id, op: 'denied', ip: ip(req), status: 410, note: 'share link expired' });
    return res.status(410).json({ error: 'link expired', code: 'link_expired' });
  }

  // лічильник звернень не має впливати на віддачу
  pool.query(`update share_links set hits = hits + 1, last_hit_at = now() where id = $1`, [s.id])
    .catch((err) => log.error({ op: 'share.hits', err }, 'share hit counter failed'));

  await serveVersion(req, res, {
    fid: s.file_id, ver: s.version, inline: s.inline, act: s.author_id,
  });
});

// ============================================================
// 6. Метадані, пошук, редагування, видалення
// ============================================================
api.get('/files/:id', async (req, res) => {
  const f = (await pool.query(
    `select f.*, b.name bucket from files f join buckets b on b.id = f.bucket_id
      where f.id = $1 and b.client = $2`, [req.params.id, res.locals.client])).rows[0];
  if (!f) return res.status(404).json({ error: 'not found', code: 'not_found' });

  const versions = (await pool.query(
    `select version, size_bytes, encode(sha256,'hex') sha256, detected_mime, tier,
            is_linked, created_at, author_id
       from file_versions where file_id = $1 order by version desc`, [req.params.id])).rows;

  res.json({ ...f, sha256: undefined, versions });
});

api.get('/files', async (req, res) => {
  const { bucket, ownerRef, tag, author, q, limit, offset } = flat(req.query);
  if (!uuidOrEmpty(author)) return res.status(400).json({ error: 'author must be a uuid', code: 'invalid_author' });
  const { rows } = await pool.query(
    `select f.id, f.key, f.original_name, f.comment, f.tags, f.owner_ref, f.author_id,
            f.created_at, f.updated_at, f.expires_at, v.size_bytes, v.detected_mime, v.tier,
            (select count(*)::int from share_links s
              where s.file_id = f.id and s.revoked_at is null
                and (s.expires_at is null or s.expires_at > now())) shares
       from files f
       join buckets b on b.id = f.bucket_id
       left join file_versions v on v.file_id = f.id and v.version = f.current_ver
      where f.deleted_at is null
        and b.client = $8
        and ($1::text is null or b.name = $1)
        and ($2::text is null or f.owner_ref = $2)
        and ($3::text is null or f.tags @> array[$3])
        and ($4::uuid is null or f.author_id = $4)
        and ($5::text is null or f.original_name ilike '%' || $5 || '%')
      order by f.created_at desc limit $6 offset $7`,
    [bucket ?? null, ownerRef ?? null, tag ?? null, author ?? null, q ?? null,
     int(limit, 50, 1, 500), int(offset, 0, 0, Number.MAX_SAFE_INTEGER), res.locals.client]);
  res.json({ items: rows });
});

/** Що можна редагувати: поле API → колонка і приведення типу */
const PATCHABLE: Record<string, { col: string; cast: string }> = {
  comment:   { col: 'comment',    cast: '' },
  ownerRef:  { col: 'owner_ref',  cast: '' },
  tags:      { col: 'tags',       cast: '::text[]' },
  meta:      { col: 'meta',       cast: '::jsonb' },
  expiresAt: { col: 'expires_at', cast: '::timestamptz' },
  legalHold: { col: 'legal_hold', cast: '::boolean' },
};

/** Текст помилки або null, якщо значення придатне. tags і meta не можуть бути null — колонки not null. */
function patchError(field: string, v: unknown): string | null {
  switch (field) {
    case 'comment':
    case 'ownerRef':
      return v === null || typeof v === 'string' ? null : `${field} must be a string or null`;
    case 'tags':
      return Array.isArray(v) && v.every((t) => typeof t === 'string')
        ? null : `${field} must be an array of strings (use [] to clear)`;
    case 'meta':
      return v !== null && typeof v === 'object' && !Array.isArray(v)
        ? null : `${field} must be an object (use {} to clear)`;
    case 'expiresAt':
      return v === null || (typeof v === 'string' && !Number.isNaN(Date.parse(v)))
        ? null : `${field} must be an ISO date or null`;
    case 'legalHold':
      return typeof v === 'boolean' ? null : `${field} must be true or false`;
    default:
      return `field ${field} is not editable`;
  }
}

/** Назовні віддаємо лише це: bucket_id, purge_after і решта службових полів клієнта не стосуються */
const PUBLIC_FILE_COLS = `id, key, original_name, comment, meta, tags, owner_ref,
         author_id, current_ver, legal_hold, expires_at, created_at, updated_at`;

// null = очистити поле, відсутнє поле = не чіпати
api.patch('/files/:id', json, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'id must be a uuid', code: 'invalid_id' });

  const body = req.body ?? {};
  const sets: string[] = [];
  const vals: unknown[] = [req.params.id];

  for (const field of Object.keys(body)) {
    const err = patchError(field, body[field]);
    if (err) return res.status(400).json({ error: err, code: 'validation' });
    vals.push(body[field]);
    sets.push(`${PATCHABLE[field].col} = $${vals.length}${PATCHABLE[field].cast}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'nothing to update', code: 'nothing_to_update' });

  vals.push(res.locals.client);
  const { rows } = await pool.query(
    `update files set ${sets.join(', ')}
      where id = $1 and deleted_at is null
        and bucket_id in (select id from buckets where client = $${vals.length})
      returning ${PUBLIC_FILE_COLS}`, vals);
  if (!rows.length) return res.status(404).json({ error: 'not found', code: 'not_found' });

  await audit({ fileId: req.params.id, op: 'edit', ip: ip(req), ua: ua(req), status: 200,
                note: Object.keys(body).join(', ').slice(0, 200) });
  res.json(rows[0]);
});

api.delete('/files/:id', async (req, res) => {
  const { rows } = await pool.query(
    `update files set deleted_at = now(),
            purge_after = now() + ($2 || ' days')::interval
      where id = $1 and deleted_at is null and legal_hold = false
        and bucket_id in (select id from buckets where client = $3)
      returning id, purge_after`,
    [req.params.id, cfg.purgeGraceDays, res.locals.client]);
  if (!rows.length) {
    const held = (await pool.query(
      `select f.legal_hold from files f join buckets b on b.id = f.bucket_id
        where f.id = $1 and b.client = $2`, [req.params.id, res.locals.client])).rows[0];
    if (held?.legal_hold) return res.status(423).json({ error: 'file is under legal hold', code: 'legal_hold' });
    return res.status(404).json({ error: 'not found', code: 'not_found' });
  }
  await audit({ fileId: req.params.id, op: 'denied', ip: ip(req), status: 200, note: 'soft delete' });
  res.json({ deleted: true, purgeAfter: rows[0].purge_after });
});

/** Відновлення помилково видаленого в межах grace-періоду. */
api.post('/files/:id/undelete', async (req, res) => {
  const { rows } = await pool.query(
    `update files set deleted_at = null, purge_after = null
      where id = $1 and deleted_at is not null
        and bucket_id in (select id from buckets where client = $2)
      returning id`, [req.params.id, res.locals.client]);
  if (!rows.length) return res.status(404).json({ error: 'not found or already purged', code: 'not_found' });
  res.json({ restored: true });
});
