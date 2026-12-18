import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

/**
 * Формат пакета: НЕстиснутий ustar-tar, у якому кожен член — окремо
 * zstd-стиснутий файл. Це дає дві властивості одночасно:
 *   1) пакет читається штатним `tar -tvf`;
 *   2) будь-який файл дістається за (offset, length) без розпакування пакета.
 */

const BLOCK = 512;
const padTo = (n: number) => (n % BLOCK === 0 ? 0 : BLOCK - (n % BLOCK));

function ustarHeader(name: string, size: number, mtime: number): Buffer {
  if (Buffer.byteLength(name) > 99) throw new Error(`member name too long: ${name}`);
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  h.write(Math.floor(mtime).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');       // поле контрольної суми = пробіли
  h.write('0', 156, 1, 'ascii');              // звичайний файл
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

export interface PackEntry {
  versionId: number;
  offset: number;     // зміщення стиснутого тіла в пакеті
  length: number;     // довжина стиснутого тіла
  rawSize: number;    // розмір оригіналу
  sha256: string;     // hex, від ОРИГІНАЛУ
}

export interface PackResult {
  entries: PackEntry[];
  packSize: number;
  packSha256: Buffer;
}

export class PackWriter {
  private out: fs.WriteStream;
  private pos = 0;
  private packHash = crypto.createHash('sha256');
  readonly entries: PackEntry[] = [];

  constructor(private packPath: string, private zstdLevel: number) {
    this.out = fs.createWriteStream(packPath);
  }

  private async put(buf: Buffer) {
    this.packHash.update(buf);
    this.pos += buf.length;
    if (!this.out.write(buf)) {
      await new Promise<void>((r) => this.out.once('drain', () => r()));
    }
  }

  /** Стискає файл у пам'ять (члени ~одиниці МБ) і додає в пакет. */
  async add(versionId: number, srcPath: string, expectSha256: Buffer): Promise<void> {
    const raw = await fsp.readFile(srcPath);

    const actual = crypto.createHash('sha256').update(raw).digest();
    if (!actual.equals(expectSha256)) {
      throw new Error(`checksum mismatch before packing: version ${versionId}`);
    }

    const comp = zlib.zstdCompressSync(raw, {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: this.zstdLevel },
    });

    await this.put(ustarHeader(`${versionId}.zst`, comp.length, Date.now() / 1000));
    const offset = this.pos;
    await this.put(comp);
    const p = padTo(comp.length);
    if (p) await this.put(Buffer.alloc(p, 0));

    this.entries.push({
      versionId,
      offset,
      length: comp.length,
      rawSize: raw.length,
      sha256: actual.toString('hex'),
    });
  }

  get currentSize() {
    return this.pos;
  }

  async finish(): Promise<PackResult> {
    await this.put(Buffer.alloc(BLOCK * 2, 0)); // кінець архіву
    await new Promise<void>((res, rej) => {
      this.out.end((err?: Error) => (err ? rej(err) : res()));
    });
    // fsync, щоб пакет гарантовано лежав на диску перед видаленням оригіналів
    const fd = await fsp.open(this.packPath, 'r+');
    await fd.sync();
    await fd.close();
    return { entries: this.entries, packSize: this.pos, packSha256: this.packHash.digest() };
  }

  async abort() {
    this.out.destroy();
    await fsp.rm(this.packPath, { force: true });
  }
}

/** Дістає один член із пакета за зміщенням і розпаковує. */
export async function readMember(
  packPath: string,
  offset: number,
  length: number,
): Promise<Buffer> {
  const fd = await fsp.open(packPath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fd.read(buf, 0, length, offset);
    if (bytesRead !== length) throw new Error('short read from pack');
    return zlib.zstdDecompressSync(buf);
  } finally {
    await fd.close();
  }
}

/** Потокове відновлення великого члена у файл. */
export async function extractMemberTo(
  packPath: string,
  offset: number,
  length: number,
  destPath: string,
) {
  const src = fs.createReadStream(packPath, { start: offset, end: offset + length - 1 });
  await pipeline(src, zlib.createZstdDecompress(), fs.createWriteStream(destPath));
}

export async function sha256File(p: string): Promise<Buffer> {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(p), async function (s) {
    for await (const c of s) h.update(c as Buffer);
  });
  return h.digest();
}

export { Readable };
