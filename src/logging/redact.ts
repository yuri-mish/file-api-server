import crypto from 'node:crypto';

/**
 * Маскування секретів і персональних даних.
 * Правило: у логи не потрапляють ключі API, паролі, cookie, підписані токени,
 * id посилань «Поділитися» (вони самі є доступом до файлу) та адреси пошти.
 */

/** Поля, які pino вирізає повністю, де б вони не трапились на першому-другому рівні. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'authorization', '*.authorization',
  'cookie', '*.cookie',
  'password', '*.password',
  'pass', '*.pass',
  'secret', '*.secret',
  'token', '*.token',
  'key', '*.key',
  'apiKey', '*.apiKey',
  'api_key', '*.api_key',
  'email', '*.email',
];

export const REDACT_CENSOR = '[redacted]';

/** Короткий необоротний відбиток секрету — щоб зіставляти рядки, не розкриваючи значення. */
export function fingerprint(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/**
 * Шлях запиту для логу: токени в /v1/d/:token і /v1/upload/:token та id у /v1/s/:id
 * дають доступ до файлу самі по собі — замість них пишемо відбиток.
 * У /v1/buckets/:b/upload ім'я файлу (у шляху чи ?name=) — персональні дані: теж відбиток.
 */
export function safePath(p: string): string {
  return p
    .replace(/^(\/v1\/(?:d|upload|s))\/([^/]+)/, (_m, prefix: string, secret: string) => `${prefix}/~${fingerprint(secret)}`)
    .replace(/^(\/v1\/buckets\/[^/?]+\/upload)([/?].+)$/, (_m, prefix: string, rest: string) => `${prefix}/~${fingerprint(rest)}`);
}

/** Адреса пошти: перша літера і домен (a***@example.org). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}
