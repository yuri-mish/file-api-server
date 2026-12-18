import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { cfg, pool, Tx } from './config.js';
import { getLogger } from './logging/logger.js';

const log = getLogger('storage');

// ------------------------------------------------------------
// Розкладка на диску
// ------------------------------------------------------------
// hot/<yyyy>/<mm>/<fileId>.v<n>   — ~30 тис. файлів на місяць, ext4/XFS тримають спокійно
export function hotRelPath(fileId: string, version: number, when = new Date()): string {
  const y = when.getUTCFullYear();
  const m = String(when.getUTCMonth() + 1).padStart(2, '0');
  return path.posix.join('hot', String(y), m, `${fileId}.v${version}`);
}

export const abs = (root: string, rel: string) => path.join(root, rel);

export async function ensureDir(file: string) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
}

// ------------------------------------------------------------
// Визначення MIME за сигнатурою (без довіри до клієнта)
// ------------------------------------------------------------
const MAGIC: Array<[string, number[], string]> = [
  ['pdf',  [0x25, 0x50, 0x44, 0x46], 'application/pdf'],
  ['png',  [0x89, 0x50, 0x4e, 0x47], 'image/png'],
  ['jpg',  [0xff, 0xd8, 0xff], 'image/jpeg'],
  ['gif',  [0x47, 0x49, 0x46, 0x38], 'image/gif'],
  ['zip',  [0x50, 0x4b, 0x03, 0x04], 'application/zip'],   // також docx/xlsx/odt
  ['gz',   [0x1f, 0x8b], 'application/gzip'],
  ['zst',  [0x28, 0xb5, 0x2f, 0xfd], 'application/zstd'],
  ['7z',   [0x37, 0x7a, 0xbc, 0xaf], 'application/x-7z-compressed'],
  ['rar',  [0x52, 0x61, 0x72, 0x21], 'application/vnd.rar'],
  ['ole',  [0xd0, 0xcf, 0x11, 0xe0], 'application/vnd.ms-office'], // старі doc/xls
  ['tiff', [0x49, 0x49, 0x2a, 0x00], 'image/tiff'],
  ['bmp',  [0x42, 0x4d], 'image/bmp'],
  ['xml',  [0x3c, 0x3f, 0x78, 0x6d], 'application/xml'],
];

const OOXML: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** Визначає тип за першими байтами. ZIP уточнюється за розширенням оригінальної назви. */
export function sniffMime(head: Buffer, originalName: string): string {
  for (const [, sig, mime] of MAGIC) {
    if (head.length >= sig.length && sig.every((b, i) => head[i] === b)) {
      if (mime === 'application/zip') {
        const ext = path.extname(originalName).toLowerCase();
        return OOXML[ext] ?? mime;
      }
      return mime;
    }
  }
  // Текст? Немає нульових байтів і валідний UTF-8
  const probe = trimToCharBoundary(head.subarray(0, 512));
  if (!probe.includes(0) && isUtf8(probe)) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

/**
 * Проба обрізається на фіксованій довжині, тож останній символ може бути розрізаний
 * навпіл — і тоді текст помилково виглядає як двійкові дані. Відкидаємо недописаний хвіст.
 */
function trimToCharBoundary(b: Buffer): Buffer {
  for (let back = 1; back <= 3 && back <= b.length; back++) {
    const c = b[b.length - back];
    if ((c & 0xc0) === 0x80) continue;                       // байт-продовження
    const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    return need > back ? b.subarray(0, b.length - back) : b; // символу бракує байтів — відрізаємо
  }
  return b;
}

function isUtf8(b: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------
// Приймання потоку з контролем ліміту
// ------------------------------------------------------------
export class SizeLimitError extends Error {}

export interface ReceiveResult {
  size: number;
  sha256: Buffer;
  detectedMime: string;
  tmpPath: string;
}

export async function receiveToTmp(
  src: Readable,
  root: string,
  originalName: string,
  maxBytes: number,
): Promise<ReceiveResult> {
  const tmpPath = path.join(root, 'tmp', `${crypto.randomUUID()}.part`);
  await ensureDir(tmpPath);

  const hash = crypto.createHash('sha256');
  let size = 0;
  let head = Buffer.alloc(0);

  const sink = fs.createWriteStream(tmpPath);

  try {
    await pipeline(
      src,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > maxBytes) throw new SizeLimitError(`body exceeds ${maxBytes} bytes`);
          hash.update(chunk);
          if (head.length < 4096) head = Buffer.concat([head, chunk]).subarray(0, 4096);
          yield chunk;
        }
      },
      sink,
    );
  } catch (e) {
    await fsp.rm(tmpPath, { force: true });
    throw e;
  }

  return { size, sha256: hash.digest(), detectedMime: sniffMime(head, originalName), tmpPath };
}

/** Атомарне переміщення tmp → фінальний шлях. */
export async function commitTmp(tmpPath: string, finalAbs: string) {
  await ensureDir(finalAbs);
  await fsp.rename(tmpPath, finalAbs);
}

// ------------------------------------------------------------
// Дедуплікація: якщо такий sha256 уже лежить у hot — робимо hardlink
// ------------------------------------------------------------
export async function tryDedupe(
  db: Tx,
  sha256: Buffer,
  size: number,
  finalAbs: string,
  root: string,
): Promise<boolean> {
  const { rows } = await db.query(
    `select storage_path from file_versions
      where sha256 = $1 and size_bytes = $2 and tier = 'hot' and is_linked = false
      limit 1`,
    [sha256, size],
  );
  if (!rows.length) return false;
  const srcAbs = abs(root, rows[0].storage_path);
  try {
    await fsp.access(srcAbs);
    await ensureDir(finalAbs);
    await fsp.link(srcAbs, finalAbs);
    return true;
  } catch {
    return false; // блоб зник або інша ФС — пишемо звичайну копію
  }
}

/** Кількість посилань на цей блоб у БД — перед фізичним unlink. */
export async function blobRefCount(db: Tx, sha256: Buffer, exceptVersionId?: number) {
  const { rows } = await db.query(
    `select count(*)::int n from file_versions
      where sha256 = $1 and ($2::bigint is null or id <> $2)`,
    [sha256, exceptVersionId ?? null],
  );
  return rows[0].n as number;
}

// ------------------------------------------------------------
// Квоти
// ------------------------------------------------------------
export class QuotaError extends Error {}

/** Резервує місце під запис у транзакції (блокує рядок бакета). */
export async function reserveQuota(db: Tx, bucketId: number, bytes: number) {
  const { rows } = await db.query(
    `select quota_bytes, used_bytes, max_object_bytes from buckets where id = $1 for update`,
    [bucketId],
  );
  const b = rows[0];
  if (!b) throw new QuotaError('bucket not found');
  if (bytes > Number(b.max_object_bytes)) {
    throw new QuotaError(`object exceeds bucket limit of ${b.max_object_bytes} bytes`);
  }
  if (b.quota_bytes !== null && Number(b.used_bytes) + bytes > Number(b.quota_bytes)) {
    throw new QuotaError('bucket quota exceeded');
  }
}

export function checkMimeAllowed(allowed: string[] | null, mime: string) {
  if (!allowed || allowed.length === 0) return;
  const base = mime.split(';')[0].trim();
  const ok = allowed.some((a) =>
    a.endsWith('/*') ? base.startsWith(a.slice(0, -1)) : a === base,
  );
  if (!ok) throw new QuotaError(`mime type ${base} is not allowed in this bucket`);
}

// ------------------------------------------------------------
// Аудит
// ------------------------------------------------------------
export async function audit(entry: {
  fileId?: string; version?: number; op: string; actorId?: string | null;
  ip?: string; ua?: string; bytes?: number; status?: number; jti?: string; note?: string;
}) {
  try {
    await pool.query(
      `insert into access_log (file_id, version, op, actor_id, client_ip, user_agent,
                               bytes_sent, status, token_jti, note)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [entry.fileId ?? null, entry.version ?? null, entry.op, entry.actorId ?? null,
       entry.ip ?? null, entry.ua ?? null, entry.bytes ?? null, entry.status ?? null,
       entry.jti ?? null, entry.note ?? null],
    );
  } catch (e) {
    log.error({ op: 'audit.write', auditOp: entry.op, fileId: entry.fileId, err: e }, 'audit write failed'); // аудит не має ламати основний потік
  }
}

export const cfgRoot = cfg.storageRoot;
