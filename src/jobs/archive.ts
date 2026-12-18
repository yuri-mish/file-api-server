import fsp from 'node:fs/promises';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { cfg, pool } from '../config.js';
import { abs, blobRefCount } from '../storage.js';
import { PackWriter, readMember, sha256File } from '../tarpack.js';
import { getLogger } from '../logging/logger.js';

const log = getLogger('archive');

const sh = promisify(exec);

/**
 * Запускається 1-го числа щомісяця.
 * Бере версії, старші за bucket.archive_after, групує по місяцю створення,
 * пакує в tar-пакети ~1 ГБ, перевіряє, відправляє offsite, звільняє hot.
 */
export async function runMonthlyArchive(dryRun = false) {
  const started = Date.now();
  const buckets = (await pool.query(
    `select id, name, root_path, archive_after from buckets`)).rows;

  let packsMade = 0, bytesFreed = 0, filesMoved = 0;

  for (const b of buckets) {
    // Кандидати, згруповані по місяцю створення — пакет завжди однорідний
    const { rows: months } = await pool.query(
      `select date_trunc('month', v.created_at)::date m, count(*)::int n, sum(v.size_bytes)::bigint s
         from file_versions v
         join files f on f.id = v.file_id
        where f.bucket_id = $1
          and v.tier = 'hot'
          and v.restore_expires_at is null          -- не чіпаємо відновлені копії
          and v.created_at < now() - $2::interval
          and f.deleted_at is null
        group by 1 order by 1`,
      [b.id, b.archive_after]);

    for (const mo of months) {
      log.info({ op: 'archive.month', bucket: b.name, month: mo.m, versions: mo.n, bytes: Number(mo.s), dryRun },
        `${b.name} ${mo.m}: ${mo.n} versions, ${fmt(mo.s)}`);
      if (dryRun) continue;

      const { rows: candidates } = await pool.query(
        `select v.id, v.storage_path, v.size_bytes, v.sha256, v.is_linked
           from file_versions v
           join files f on f.id = v.file_id
          where f.bucket_id = $1 and v.tier = 'hot'
            and v.restore_expires_at is null
            and date_trunc('month', v.created_at)::date = $2
            and f.deleted_at is null
          order by v.id`,
        [b.id, mo.m]);

      let batch: typeof candidates = [];
      let batchBytes = 0;
      let seq = await nextSeq(mo.m);

      const flush = async () => {
        if (!batch.length) return;
        const r = await packBatch(b, mo.m, seq++, batch);
        packsMade++; filesMoved += r.moved; bytesFreed += r.freed;
        batch = []; batchBytes = 0;
      };

      for (const c of candidates) {
        batch.push(c);
        batchBytes += Number(c.size_bytes);
        if (batchBytes >= cfg.archive.targetPackBytes) await flush();
      }
      await flush();
    }
  }

  log.info({ op: 'archive.run', outcome: 'ok', durationMs: Date.now() - started, packsMade, filesMoved, bytesFreed, dryRun },
    `archive done: ${packsMade} packs, ${filesMoved} files, freed ${fmt(bytesFreed)}`);
  return { packsMade, filesMoved, bytesFreed };
}

async function nextSeq(month: Date): Promise<number> {
  const { rows } = await pool.query(
    `select count(*)::int n from archive_packs where source_month = $1`, [month]);
  return rows[0].n + 1;
}

async function packBatch(
  bucket: { id: number; name: string; root_path: string },
  month: Date,
  seq: number,
  items: Array<{ id: number; storage_path: string; size_bytes: string; sha256: Buffer; is_linked: boolean }>,
) {
  const ym = `${month.getUTCFullYear()}${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
  const name = `arc-${bucket.name}-${ym}-${String(seq).padStart(3, '0')}.tar`;
  const stagePath = path.join(bucket.root_path, 'archive', name);
  await fsp.mkdir(path.dirname(stagePath), { recursive: true });

  // --- позначаємо, що пакування почалось: ці версії тимчасово недоступні
  const ids = items.map((i) => i.id);
  await pool.query(
    `update file_versions set tier = 'archiving' where id = any($1::bigint[])`, [ids]);

  const w = new PackWriter(stagePath, cfg.archive.zstdLevel);
  const packed: number[] = [];

  try {
    for (const it of items) {
      const src = abs(bucket.root_path, it.storage_path);
      try {
        await w.add(it.id, src, it.sha256);
        packed.push(it.id);
      } catch (e: any) {
        // Один битий файл не має валити весь пакет
        log.error({ op: 'archive.member', versionId: it.id, pack: name, err: e }, 'version skipped');
        await pool.query(`update file_versions set tier = 'hot' where id = $1`, [it.id]);
      }
    }

    if (!packed.length) { await w.abort(); return { moved: 0, freed: 0 }; }

    const result = await w.finish();

    // --- ВЕРИФІКАЦІЯ: читаємо кожен член назад і звіряємо sha256
    for (const e of result.entries) {
      const back = await readMember(stagePath, e.offset, e.length);
      const { createHash } = await import('node:crypto');
      if (createHash('sha256').update(back).digest('hex') !== e.sha256) {
        throw new Error(`verify failed for version ${e.versionId}`);
      }
    }
    const onDisk = await sha256File(stagePath);
    if (!onDisk.equals(result.packSha256)) throw new Error('pack checksum mismatch after write');

    // --- реєструємо пакет
    const indexJson = Object.fromEntries(result.entries.map((e) => [
      e.versionId, { offset: e.offset, length: e.length, rawSize: e.rawSize, sha256: e.sha256 },
    ]));

    const pack = (await pool.query(
      `insert into archive_packs (name, source_month, location, size_bytes, member_count,
                                  sha256, index_json, verified_at)
       values ($1,$2,$3,$4,$5,$6,$7,now()) returning id`,
      [name, month, `local:${path.dirname(stagePath)}`, result.packSize,
       result.entries.length, result.packSha256, JSON.stringify(indexJson)],
    )).rows[0];

    // --- копія в зовнішнє сховище (S3/MinIO/Storage Box) до видалення оригіналів
    if (cfg.archive.offsiteCmd) {
      const cmd = cfg.archive.offsiteCmd.replace('{src}', stagePath).replace('{name}', name);
      await sh(cmd, { timeout: 3600_000 });
      await pool.query(`update archive_packs set offsite_at = now() where id = $1`, [pack.id]);
    } else {
      log.warn({ op: 'archive.offsite', pack: name }, 'OFFSITE_CMD not set, pack stays on local disk only');
    }

    // --- переносимо на холодний носій і звільняємо hot
    let freed = 0;
    const client = await pool.connect();
    try {
      await client.query('begin');
      for (const e of result.entries) {
        const it = items.find((i) => i.id === e.versionId)!;
        await client.query(
          `update file_versions
              set tier = 'archived', archive_pack_id = $2,
                  pack_offset = $3, pack_length = $4, storage_path = $5
            where id = $1`,
          [e.versionId, pack.id, e.offset, e.length, `archive/${name}#${e.versionId}`]);
        // storage_path зберігає посилання на пакет; size_bytes лишається логічним
        void it;
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // --- фізичне видалення з hot ПІСЛЯ коміту метаданих
    for (const e of result.entries) {
      const it = items.find((i) => i.id === e.versionId)!;
      const refs = await blobRefCount(pool, it.sha256, it.id);
      const hotRefs = (await pool.query(
        `select count(*)::int n from file_versions
          where sha256 = $1 and tier = 'hot' and id <> $2`, [it.sha256, it.id])).rows[0].n;
      if (hotRefs > 0) { void refs; continue; } // блоб ще потрібен комусь у hot
      try {
        await fsp.rm(abs(bucket.root_path, hotPathOf(it.storage_path)), { force: true });
        freed += Number(it.size_bytes);
      } catch (e2: any) {
        log.error({ op: 'archive.free', versionId: it.id, err: e2 }, 'could not remove hot copy');
      }
    }

    log.info({ op: 'archive.pack', outcome: 'ok', pack: name, members: result.entries.length, bytes: result.packSize, freed,
      ratio: ratio(items, result.packSize) }, `pack ${name} written`);

    return { moved: result.entries.length, freed };
  } catch (e: any) {
    log.error({ op: 'archive.pack', outcome: 'error', pack: name, err: e }, `pack ${name} failed`);
    await w.abort().catch(() => {});
    await pool.query(
      `update file_versions set tier = 'hot' where id = any($1::bigint[]) and tier = 'archiving'`,
      [ids]);
    return { moved: 0, freed: 0 };
  }
}

const hotPathOf = (p: string) => p.split('#')[0];
const fmt = (b: number | string) => `${(Number(b) / 1024 ** 3).toFixed(2)} ГБ`;
const ratio = (items: Array<{ size_bytes: string }>, packed: number) => {
  const raw = items.reduce((a, i) => a + Number(i.size_bytes), 0);
  return raw ? `${((1 - packed / raw) * 100).toFixed(0)}%` : '—';
};
