import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { cfg, pool } from '../config.js';
import { abs, hotRelPath, ensureDir } from '../storage.js';
import { extractMemberTo } from '../tarpack.js';
import { getLogger } from '../logging/logger.js';

const log = getLogger('restore');

const sh = promisify(exec);

/**
 * Обробляє версії у стані 'restoring'. Запускати кожні 30–60 секунд.
 * Дістає один член із пакета за (offset, length) — без розпакування всього пакета.
 */
export async function runRestoreWorker() {
  const { rows } = await pool.query(
    `select v.id, v.file_id, v.version, v.sha256, v.size_bytes,
            v.pack_offset, v.pack_length,
            p.name pack_name, p.location, b.root_path
       from file_versions v
       join archive_packs p on p.id = v.archive_pack_id
       join files f on f.id = v.file_id
       join buckets b on b.id = f.bucket_id
      where v.tier = 'restoring'
      order by v.id limit 5`);

  for (const r of rows) {
    try {
      const packPath = await ensurePackLocal(r.root_path, r.pack_name, r.location);

      const relPath = hotRelPath(r.file_id, r.version);
      const dest = abs(r.root_path, relPath);
      await ensureDir(dest);
      const tmp = `${dest}.restoring`;

      await extractMemberTo(packPath, Number(r.pack_offset), Number(r.pack_length), tmp);

      // звіряємо з контрольною сумою оригіналу
      const got = await sha256Of(tmp);
      if (!got.equals(r.sha256)) {
        await fsp.rm(tmp, { force: true });
        throw new Error('restored content checksum mismatch');
      }
      await fsp.rename(tmp, dest);

      await pool.query(
        `update file_versions
            set tier = 'hot', storage_path = $2,
                restore_expires_at = now() + ($3 || ' days')::interval
          where id = $1`,
        [r.id, relPath, cfg.restoreCacheDays]);

      log.info({ op: 'restore.version', outcome: 'ok', versionId: r.id, fileId: r.file_id, pack: r.pack_name }, 'version restored');
    } catch (e: any) {
      log.error({ op: 'restore.version', outcome: 'error', versionId: r.id, fileId: r.file_id, pack: r.pack_name, err: e }, 'restore failed');
      await pool.query(`update file_versions set tier = 'archived' where id = $1`, [r.id]);
    }
  }
  return rows.length;
}

/** Якщо пакета немає локально — тягнемо з offsite за командою з конфігу. */
async function ensurePackLocal(root: string, packName: string, location: string) {
  const local = path.join(root, 'archive', packName);
  try {
    await fsp.access(local);
    return local;
  } catch { /* немає — качаємо */ }

  const cold = path.join(cfg.coldRoot, packName);
  try {
    await fsp.access(cold);
    return cold;
  } catch { /* немає і там */ }

  const fetchCmd = process.env.OFFSITE_FETCH_CMD;
  if (!fetchCmd) throw new Error(`pack ${packName} not available locally and OFFSITE_FETCH_CMD unset`);
  await ensureDir(local);
  await sh(fetchCmd.replace('{name}', packName).replace('{dst}', local), { timeout: 3600_000 });
  return local;
}

async function sha256Of(p: string): Promise<Buffer> {
  const h = crypto.createHash('sha256');
  const fh = await fsp.open(p, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
    }
  } finally { await fh.close(); }
  return h.digest();
}

/** Прибирає з hot відновлені копії, термін кешу яких минув. */
export async function evictRestored() {
  const { rows } = await pool.query(
    `select v.id, v.storage_path, v.archive_pack_id, v.pack_offset, v.pack_length,
            p.name pack_name, b.root_path
       from file_versions v
       join archive_packs p on p.id = v.archive_pack_id
       join files f on f.id = v.file_id
       join buckets b on b.id = f.bucket_id
      where v.tier = 'hot' and v.restore_expires_at is not null
        and v.restore_expires_at < now()`);

  for (const r of rows) {
    await fsp.rm(abs(r.root_path, r.storage_path), { force: true });
    await pool.query(
      `update file_versions
          set tier = 'archived', restore_expires_at = null,
              storage_path = $2
        where id = $1`,
      [r.id, `archive/${r.pack_name}#${r.id}`]);
  }
  if (rows.length) log.info({ op: 'restore.evict', evicted: rows.length }, 'restored copies evicted');
  return rows.length;
}
