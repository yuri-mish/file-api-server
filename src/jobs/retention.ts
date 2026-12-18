import fsp from 'node:fs/promises';
import { cfg, pool } from '../config.js';
import { abs } from '../storage.js';
import { getLogger } from '../logging/logger.js';

const log = getLogger('retention');

/** 1. Термін зберігання минув → м'яке видалення. Щогодини. */
export async function expireFiles() {
  const { rowCount } = await pool.query(
    `update files
        set deleted_at = now(),
            purge_after = now() + ($1 || ' days')::interval
      where expires_at is not null and expires_at < now()
        and deleted_at is null and legal_hold = false`,
    [cfg.purgeGraceDays]);
  if (rowCount) log.info({ op: 'retention.expire', expired: rowCount }, 'files expired');
  return rowCount;
}

/** 2. Фізичне знищення після grace-періоду. Щодоби. */
export async function purgeDeleted() {
  const { rows } = await pool.query(
    `select f.id, b.root_path from files f
       join buckets b on b.id = f.bucket_id
      where f.deleted_at is not null and f.purge_after < now() and f.legal_hold = false
      limit 500`);

  let n = 0;
  for (const f of rows) {
    const versions = (await pool.query(
      `select id, storage_path, sha256, tier from file_versions where file_id = $1`, [f.id])).rows;

    for (const v of versions) {
      if (v.tier !== 'hot') continue; // архівні члени прибираються при переупаковці пакета
      const others = (await pool.query(
        `select count(*)::int n from file_versions
          where sha256 = $1 and id <> $2 and tier = 'hot'`, [v.sha256, v.id])).rows[0].n;
      if (others > 0) continue;       // блоб спільний — не чіпаємо
      await fsp.rm(abs(f.root_path, v.storage_path), { force: true });
    }
    await pool.query(`delete from files where id = $1`, [f.id]); // cascade → file_versions → квота
    n++;
  }
  if (n) log.info({ op: 'retention.purge', purged: n }, 'files purged');
  return n;
}

/** 3. Обрізання старих версій понад bucket.keep_versions. Щодоби. */
export async function trimVersions() {
  const { rows } = await pool.query(
    `with ranked as (
       select v.id, v.file_id, v.storage_path, v.sha256, v.tier, b.root_path,
              row_number() over (partition by v.file_id order by v.version desc) rn,
              b.keep_versions
         from file_versions v
         join files f on f.id = v.file_id
         join buckets b on b.id = f.bucket_id
        where f.deleted_at is null and f.legal_hold = false
     )
     select * from ranked where rn > keep_versions limit 1000`);

  let n = 0;
  for (const v of rows) {
    if (v.tier === 'hot') {
      const others = (await pool.query(
        `select count(*)::int n from file_versions
          where sha256 = $1 and id <> $2 and tier = 'hot'`, [v.sha256, v.id])).rows[0].n;
      if (others === 0) await fsp.rm(abs(v.root_path, v.storage_path), { force: true });
    }
    await pool.query(`delete from file_versions where id = $1`, [v.id]);
    n++;
  }
  if (n) log.info({ op: 'retention.trim', trimmed: n }, 'old versions trimmed');
  return n;
}

/** 4. Прибирання покинутих tmp-файлів і мертвих сесій. Щогодини. */
export async function gcUploads() {
  const buckets = (await pool.query(`select distinct root_path from buckets`)).rows;
  let files = 0;
  for (const b of buckets) {
    const dir = `${b.root_path}/tmp`;
    let entries: string[] = [];
    try { entries = await fsp.readdir(dir); } catch { continue; }
    for (const e of entries) {
      const p = `${dir}/${e}`;
      const st = await fsp.stat(p).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 24 * 3600_000) {
        await fsp.rm(p, { force: true });
        files++;
      }
    }
  }
  const { rowCount } = await pool.query(
    `update upload_sessions set state = 'failed', error = 'abandoned', finished_at = now()
      where state = 'pending' and started_at < now() - interval '24 hours'`);
  await pool.query(`delete from upload_sessions where started_at < now() - interval '30 days'`);
  if (files || rowCount) log.info({ op: 'retention.gc', tmpFiles: files, abandonedSessions: rowCount }, 'uploads gc');
  return { files, sessions: rowCount };
}

/** 5. Звірка лічильника квоти з фактом. Щодоби. */
export async function reconcileQuota() {
  await pool.query(`select recalc_quota()`);
}

/** 6. Річні партиції аудиту: поточний і наступний рік + default-страховка. Щомісяця. */
export async function ensureLogPartitions() {
  await pool.query(`
    do $$
    declare y int := extract(year from now())::int;
    begin
      for i in 0..1 loop
        execute format(
          'create table if not exists access_log_%s partition of access_log
             for values from (%L) to (%L)',
          y + i, make_date(y + i, 1, 1), make_date(y + i + 1, 1, 1));
      end loop;
    end $$;
    create table if not exists access_log_default partition of access_log default;`);
}
