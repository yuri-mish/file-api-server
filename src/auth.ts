import crypto from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import { cfg, pool } from './config.js';
import { COOKIE, cookie, readSession } from './session.js';
import { getLogger } from './logging/logger.js';
import { enrichTrace } from './logging/context.js';

/**
 * Ключі клієнтів лежать в api_keys як sha256. Валідний ключ кешується на хвилину,
 * щоб не ходити в БД на кожен запит — відкликання набирає чинності протягом цього часу.
 * Невалідні не кешуються: інакше перебір випадкових ключів роздував би кеш.
 */
const CACHE_MS = 60_000;
const cache = new Map<string, { until: number; client: string; status: string | null }>();

/**
 * Authorization: Bearer <api_key> — доступ до /v1/files* і /v1/buckets.
 * Клієнта з ключа кладемо в res.locals.client: далі за ним іде ізоляція даних.
 * Ключ, відкликаний «на майбутнє» (перегенерація), ще діє до вказаного моменту.
 */
export const requireApiKey: RequestHandler = async (req, res, next) => {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  if (!m) return deny(res);

  const hash = crypto.createHash('sha256').update(m[1].trim()).digest();
  const id = hash.toString('hex');

  let hit = cache.get(id);
  if (!hit || hit.until < Date.now()) {
    cache.delete(id);
    const { rows } = await pool.query(
      `select k.client, c.status::text
         from api_keys k
         left join clients c on c.name = k.client
        where k.key_hash = $1 and (k.revoked_at is null or k.revoked_at > now())`, [hash]);
    if (!rows.length) return deny(res);
    hit = { until: Date.now() + CACHE_MS, client: rows[0].client, status: rows[0].status };
    cache.set(id, hit);
  }

  // Ключі, видані до появи облікових записів, лишаються робочими (status = null)
  const bad = statusError(hit.status);
  if (bad) return res.status(403).json(bad);

  res.locals.client = hit.client;
  enrichTrace({ client: hit.client });
  next();
};

/**
 * Доступ клієнта двома шляхами: інтеграція присилає ключ у заголовку,
 * кабінет у браузері — cookie сесії. В обох випадках далі працює
 * та сама ізоляція за res.locals.client.
 *
 * Cookie має SameSite=Strict, тож запит із чужого сайту її не понесе —
 * окремий захист від підробки запитів тут не потрібен.
 */
export const clientAuth: RequestHandler = (req, res, next) => (
  req.headers.authorization ? requireApiKey(req, res, next) : requireSession(req, res, next)
);

/** Сесія браузера (cookie): лише перевірка входу. Стан не дивимось — щоб клієнт
 *  у стані «очікує підтвердження» міг зайти й побачити, що відбувається. */
export const requireLogin: RequestHandler = async (req, res, next) => {
  const cid = readSession(cookie(req, COOKIE));
  if (cid === null) return res.status(401).json({ error: 'not signed in', code: 'not_signed_in' });

  const { rows } = await pool.query(
    `select id, name, email, status::text, lang, created_at, approved_at
       from clients where id = $1`, [cid]);
  if (!rows.length) return res.status(401).json({ error: 'not signed in', code: 'not_signed_in' });

  res.locals.client = rows[0].name;
  enrichTrace({ client: rows[0].name });
  res.locals.account = rows[0];
  next();
};

/** Те саме, але дія дозволена тільки підтвердженому клієнту */
export const requireSession: RequestHandler = (req, res, next) => {
  requireLogin(req, res, () => {
    const bad = statusError(res.locals.account.status);
    if (bad) return res.status(403).json({ ...bad, status: res.locals.account.status });
    next();
  });
};

function statusError(status: string | null): { error: string; code: string } | null {
  if (status === 'pending') return { error: 'account is waiting for approval', code: 'account_pending' };
  if (status === 'blocked') return { error: 'account is blocked', code: 'account_blocked' };
  return null;
}

/**
 * Адмінка: один пароль із ADMIN_PASS, без таблиць і ключів.
 * Порівнюємо sha256, щоб довжина збігалася для timingSafeEqual.
 */
const adminHash = cfg.adminPass
  ? crypto.createHash('sha256').update(cfg.adminPass).digest()
  : null;

if (!adminHash) getLogger('auth').warn({ op: 'auth.config' }, 'ADMIN_PASS not set, /v1/admin disabled');

/** Authorization: Bearer <ADMIN_PASS> */
export const requireAdmin: RequestHandler = (req, res, next) => {
  if (!adminHash) {
    return res.status(503).json({ error: 'admin interface is disabled: ADMIN_PASS is not set', code: 'admin_disabled' });
  }
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  if (!m) return deny(res);

  const got = crypto.createHash('sha256').update(m[1].trim()).digest();
  if (!crypto.timingSafeEqual(got, adminHash)) return deny(res);
  next();
};

function deny(res: Response) {
  res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'invalid or missing credentials', code: 'invalid_credentials' });
}
