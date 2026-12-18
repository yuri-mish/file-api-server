import fsp from 'node:fs/promises';
import path from 'node:path';
import { cfg, pool } from './config.js';

/** Назва бакета стає текою на диску, тому лише безпечні символи */
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{1,30}$/;
const INTERVAL_RE = /^\d{1,4} (day|days|week|weeks|month|months|year|years)$/i;

/** Поле API → колонка і приведення типу */
export const BUCKET_FIELDS: Record<string, { col: string; cast: string }> = {
  defaultTtl:     { col: 'default_ttl',      cast: '::interval' },
  keepVersions:   { col: 'keep_versions',    cast: '::int' },
  archiveAfter:   { col: 'archive_after',    cast: '::interval' },
  quotaBytes:     { col: 'quota_bytes',      cast: '::bigint' },
  maxObjectBytes: { col: 'max_object_bytes', cast: '::bigint' },
  allowedMime:    { col: 'allowed_mime',     cast: '::text[]' },
  client:         { col: 'client',           cast: '' },
};

/** Що дозволено міняти клієнту: простір на диску роздає адміністратор */
export const CLIENT_EDITABLE = ['defaultTtl', 'keepVersions'] as const;

const posInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;

/** Перевірка налаштувань; allowed — перелік дозволених полів. Повертає текст помилки або null. */
export function settingsError(body: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const field of Object.keys(body)) {
    if (field === 'name') continue;
    if (!allowed.includes(field)) return `field ${field} is not editable here`;
    const v = body[field];
    switch (field) {
      case 'quotaBytes':
        if (v !== null && !posInt(v)) return 'quotaBytes must be a positive integer or null (null = без квоти)';
        break;
      case 'maxObjectBytes':
        if (!posInt(v)) return 'maxObjectBytes must be a positive integer';
        break;
      case 'keepVersions':
        if (!Number.isInteger(v) || (v as number) < 1) return 'keepVersions must be an integer >= 1';
        break;
      case 'defaultTtl':
        if (v !== null && !(typeof v === 'string' && INTERVAL_RE.test(v)))
          return 'defaultTtl must look like "5 years" or null (null = безстроково)';
        break;
      case 'archiveAfter':
        if (!(typeof v === 'string' && INTERVAL_RE.test(v))) return 'archiveAfter must look like "12 months"';
        break;
      case 'allowedMime':
        if (v !== null && !(Array.isArray(v) && v.every((m) => typeof m === 'string')))
          return 'allowedMime must be an array of strings or null (null = будь-який тип)';
        break;
      case 'client':
        if (v !== null && !(typeof v === 'string' && v.trim() && v.length <= 60))
          return 'client must be a non-empty string up to 60 chars or null';
        break;
    }
  }
  return null;
}

/** Один вигляд бакета для обох API: з лічильниками файлів і версій */
export const bucketQuery = `
  select b.id, b.name, b.client, b.root_path, b.default_ttl, b.keep_versions, b.archive_after,
         b.quota_bytes, b.used_bytes, b.max_object_bytes, b.allowed_mime, b.created_at,
         (select count(*)::int from files f
           where f.bucket_id = b.id and f.deleted_at is null) files,
         (select count(*)::int from file_versions v join files f on f.id = v.file_id
           where f.bucket_id = b.id) versions
    from buckets b`;

/** Тека завжди всередині STORAGE_ROOT, інакше nginx не віддасть файли через X-Accel */
export function bucketRoot(name: string): string {
  return path.posix.join(cfg.storageRoot.replace(/\\/g, '/'), name);
}

export async function makeBucketDir(root: string): Promise<void> {
  await fsp.mkdir(path.join(root, 'tmp'), { recursive: true });
}

/**
 * Знищення бакета: рядки файлів (cascade прибирає версії й сесії), сам бакет і тека на диску.
 * Викликається вже ПІСЛЯ перевірки прав і того, чи дозволено видаляти непорожній.
 * Дедуплікація робить жорсткі посилання, тож спільні байти переживуть видалення теки.
 */
export async function destroyBucket(b: { id: number; root_path: string; files: number }) {
  let versions = 0;
  let bytes = 0;

  if (b.files > 0) {
    const agg = (await pool.query(
      `select count(*)::int n, coalesce(sum(v.size_bytes), 0)::bigint b
         from file_versions v join files f on f.id = v.file_id
        where f.bucket_id = $1`, [b.id])).rows[0];
    versions = agg.n;
    bytes = Number(agg.b);
    await pool.query(`delete from files where bucket_id = $1`, [b.id]);
  }
  await pool.query(`delete from buckets where id = $1`, [b.id]);

  // Теку зносимо, лише якщо вона справді всередині STORAGE_ROOT і не є ним самим
  const rel = path.relative(cfg.storageRoot, b.root_path);
  let dirRemoved = false;
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    await fsp.rm(b.root_path, { recursive: true, force: true });
    dirRemoved = true;
  }
  return { versions, bytes, dirRemoved };
}
