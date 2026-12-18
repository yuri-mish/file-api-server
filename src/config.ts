import { Pool } from 'pg';

export const cfg = {
  port: Number(process.env.PORT ?? 8080),
  /** Слухати лише локально: назовні сервіс доступний через nginx. 0.0.0.0 — тільки для dev. */
  bindHost: process.env.BIND_HOST ?? '127.0.0.1',

  /** Пароль до /v1/admin/*. Порожньо — адмінка вимкнена. */
  adminPass: process.env.ADMIN_PASS ?? '',

  /** Пошта: ті самі SMTP-налаштування, що й в основному сервісі. Порожній host — листи вимкнені. */
  mail: {
    host: process.env.SMTP_HOST ?? '',
    port: Number(process.env.SMTP_PORT ?? 587),
    secure: process.env.SMTP_SECURE === '1',
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
    from: process.env.MAIL_FROM ?? '',
    /** 1 = нічого не надсилати назовні (для тестів) */
    dry: process.env.MAIL_DRY === '1',
  },

  /** Скільки живе сесія в адмінці клієнта, секунд */
  sessionTtl: Number(process.env.SESSION_TTL ?? 12 * 3600),
  /** Скільки старий ключ ще діє після перегенерації, годин */
  keyGraceHours: Number(process.env.KEY_GRACE_HOURS ?? 24),

  /** Скільки бакетів клієнт може створити сам */
  bucketsPerClient: Number(process.env.BUCKETS_PER_CLIENT ?? 3),
  /** Квота бакета, створеного клієнтом; адмін може підняти */
  defaultBucketQuota: Number(process.env.DEFAULT_BUCKET_QUOTA ?? 1_073_741_824),
  publicBase: process.env.PUBLIC_BASE ?? 'https://files.example.com',

  /** Ключі підпису: "kid1:secret1,kid2:secret2". Перший — активний. */
  signKeys: (process.env.SIGN_KEYS ?? 'k1:change-me-32-bytes-minimum-secret')
    .split(',')
    .map((p) => {
      const i = p.indexOf(':');
      return { kid: p.slice(0, i), secret: Buffer.from(p.slice(i + 1)) };
    }),

  storageRoot: process.env.STORAGE_ROOT ?? '/srv/storage',
  coldRoot: process.env.COLD_ROOT ?? '/mnt/cold',

  /** internal-location у nginx для X-Accel-Redirect */
  accelPrefix: process.env.ACCEL_PREFIX ?? '/internal-files',
  /** Віддавати файли самим Node (для dev, без nginx) */
  directServe: process.env.DIRECT_SERVE === '1',

  uploadTtl: Number(process.env.UPLOAD_TTL ?? 3600),
  downloadTtl: Number(process.env.DOWNLOAD_TTL ?? 900),

  /** Скільки тримати відновлений з архіву файл у hot */
  restoreCacheDays: Number(process.env.RESTORE_CACHE_DAYS ?? 7),
  /** Відстрочка фізичного знищення після м'якого видалення */
  purgeGraceDays: Number(process.env.PURGE_GRACE_DAYS ?? 30),

  archive: {
    targetPackBytes: Number(process.env.PACK_BYTES ?? 1_073_741_824), // 1 ГБ
    zstdLevel: Number(process.env.ZSTD_LEVEL ?? 10),
    /** Команда синхронізації в зовнішнє сховище. {src} і {name} підставляються. */
    offsiteCmd: process.env.OFFSITE_CMD ?? '',
  },
};

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL ?? 10),
});

export type Tx = Pick<Pool, 'query'>;
