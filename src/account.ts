import express from 'express';
import { cfg, pool } from './config.js';
import { requireLogin, requireSession } from './auth.js';
import {
  hashPassword, verifyPassword, makeSession, setSessionCookie, clearSessionCookie,
} from './session.js';
import { clientBuckets } from './clientBuckets.js';
import { isLang, LANGS } from './mail.js';

/** Кабінет клієнта: реєстрація, вхід, ключ, свої бакети. Працює на сесії-cookie. */
export const account = express.Router();
const json = express.json({ limit: '32kb' });

const NAME_RE = /^[a-z0-9][a-z0-9_-]{1,30}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;

const publicAccount = (a: any) => ({
  name: a.name, email: a.email, status: a.status, lang: a.lang,
  createdAt: a.created_at, approvedAt: a.approved_at,
});

// ------------------------------------------------------------
// Реєстрація і вхід
// ------------------------------------------------------------
account.post('/register', json, async (req, res) => {
  const { name, email, password, lang } = req.body ?? {};

  if (lang !== undefined && !isLang(lang)) {
    return res.status(400).json({ error: `lang must be one of ${LANGS.join(', ')}`, code: 'invalid_lang' });
  }

  if (!NAME_RE.test(String(name ?? ''))) {
    return res.status(400).json({ error: 'name must match ^[a-z0-9][a-z0-9_-]{1,30}$', code: 'invalid_name' });
  }
  if (typeof email !== 'string' || !EMAIL_RE.test(email) || email.length > 120) {
    return res.status(400).json({ error: 'email is not valid', code: 'invalid_email' });
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    return res.status(400).json({ error: 'password must be at least 8 characters', code: 'weak_password' });
  }

  // Назва вже може належати клієнту, заведеному вручну через адмінку — не даємо її перехопити
  const taken = await pool.query(`select 1 from api_keys where client = $1 limit 1`, [name]);
  if (taken.rowCount) return res.status(409).json({ error: 'name is already taken', code: 'name_taken' });

  try {
    const { rows } = await pool.query(
      `insert into clients (name, email, pass_hash, lang) values ($1, $2, $3, $4)
       returning id, name, email, status::text, lang, created_at, approved_at`,
      [name, email.toLowerCase().trim(), await hashPassword(password), lang ?? 'uk']);
    // Вхід одразу: клієнт бачить свій стан, але працювати зможе після підтвердження
    setSessionCookie(res, makeSession(rows[0].id));
    res.status(201).json(publicAccount(rows[0]));
  } catch (e: any) {
    if (e.code === '23505') return res.status(409).json({ error: 'name or email is already registered', code: 'account_exists' });
    throw e;
  }
});

account.post('/login', json, async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'email and password are required', code: 'credentials_required' });
  }
  const { rows } = await pool.query(
    `select id, name, email, pass_hash, status::text, lang, created_at, approved_at
       from clients where email = $1`, [email.toLowerCase().trim()]);

  // Однакова відповідь і на невідому пошту, і на невірний пароль
  const ok = rows.length && await verifyPassword(password, rows[0].pass_hash);
  if (!ok) return res.status(401).json({ error: 'wrong email or password', code: 'wrong_credentials' });

  setSessionCookie(res, makeSession(rows[0].id));
  res.json(publicAccount(rows[0]));
});

account.post('/logout', (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

// ------------------------------------------------------------
// Кабінет
// ------------------------------------------------------------
account.get('/me', requireLogin, async (_req, res) => {
  const name = res.locals.client;
  const keys = (await pool.query(
    `select id, key_prefix, created_at, revoked_at,
            (revoked_at is null or revoked_at > now()) as works
       from api_keys where client = $1 order by id desc limit 5`, [name])).rows;
  const buckets = (await pool.query(
    `select count(*)::int n from buckets where client = $1`, [name])).rows[0].n;

  res.json({
    ...publicAccount(res.locals.account),
    keys, buckets, bucketLimit: cfg.bucketsPerClient,
  });
});

/** Мова листів. Інтерфейс перемикається в браузері, а сюди пишемо вибір для розсилки. */
account.patch('/me', requireLogin, json, async (req, res) => {
  const { lang } = req.body ?? {};
  if (!isLang(lang)) {
    return res.status(400).json({ error: `lang must be one of ${LANGS.join(', ')}`, code: 'invalid_lang' });
  }
  const { rows } = await pool.query(
    `update clients set lang = $2 where id = $1
      returning id, name, email, status::text, lang, created_at, approved_at`,
    [res.locals.account.id, lang]);
  res.json(publicAccount(rows[0]));
});

/**
 * Перша генерація або перегенерація ключа. Ключ повертається ОДИН раз.
 * Старі ключі не вимикаються миттєво: діють ще cfg.keyGraceHours годин,
 * щоб інтеграція встигла переїхати без простою.
 */
account.post('/key', requireSession, async (_req, res) => {
  const name = res.locals.client;

  const { rows } = await pool.query(`select create_api_key($1) key`, [name]);
  const key = rows[0].key;

  const { rowCount: retired } = await pool.query(
    `update api_keys set revoked_at = now() + ($2 || ' hours')::interval
      where client = $1 and key_prefix <> $3 and revoked_at is null`,
    [name, cfg.keyGraceHours, key.slice(0, 8)]);

  const fresh = (await pool.query(
    `select id, key_prefix, created_at, revoked_at from api_keys where key_prefix = $1
      order by id desc limit 1`, [key.slice(0, 8)])).rows[0];

  res.status(201).json({
    ...fresh,
    key,                                   // показується один раз: у базі лише sha256
    retiredKeys: retired,
    graceHours: retired ? cfg.keyGraceHours : 0,
  });
});

// Свої бакети тим самим роутером, що й для машинного доступу за ключем
account.use('/buckets', requireSession, clientBuckets);
