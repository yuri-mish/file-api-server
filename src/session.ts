import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { Request, Response } from 'express';
import { cfg } from './config.js';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

// ------------------------------------------------------------
// Паролі: scrypt, формат "scrypt$<сіль>$<хеш>" (base64url)
// ------------------------------------------------------------
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, saltB64, hashB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64url');
  const got = await scrypt(password, Buffer.from(saltB64, 'base64url'), expected.length);
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// ------------------------------------------------------------
// Сесія браузера: підписаний cookie, без таблиці сесій.
// Стан клієнта (pending/active/blocked) усе одно читається з БД на кожному запиті,
// тому блокування діє негайно, попри те що cookie лишається на руках.
// ------------------------------------------------------------
interface SessionPayload { v: 1; cid: number; exp: number }

const keyById = new Map(cfg.signKeys.map((k) => [k.kid, k.secret]));
const activeKid = cfg.signKeys[0].kid;
const hmac = (secret: Buffer, data: string) =>
  crypto.createHmac('sha256', secret).update(data).digest('base64url');

export const COOKIE = 'fa_session';

export function makeSession(clientId: number): string {
  const payload: SessionPayload = {
    v: 1, cid: clientId, exp: Math.floor(Date.now() / 1000) + cfg.sessionTtl,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${activeKid}.${body}.${hmac(cfg.signKeys[0].secret, `${activeKid}.${body}`)}`;
}

export function readSession(token: string | undefined): number | null {
  if (!token) return null;
  const [kid, body, mac] = token.split('.');
  const secret = kid ? keyById.get(kid) : undefined;
  if (!secret || !body || !mac) return null;

  const expected = hmac(secret, `${kid}.${body}`);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const p: SessionPayload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p.v !== 1 || p.exp < Math.floor(Date.now() / 1000)) return null;
    return p.cid;
  } catch {
    return null;
  }
}

/** Мінімальний розбір Cookie: окремої залежності заради одного значення не варто */
export function cookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

// Secure лише під https: на локальному http браузер такий cookie просто не збереже
const secure = cfg.publicBase.startsWith('https://') ? ' Secure;' : '';

export function setSessionCookie(res: Response, token: string) {
  res.append('Set-Cookie',
    `${COOKIE}=${token}; Path=/v1; HttpOnly;${secure} SameSite=Strict; Max-Age=${cfg.sessionTtl}`);
}

export function clearSessionCookie(res: Response) {
  res.append('Set-Cookie', `${COOKIE}=; Path=/v1; HttpOnly;${secure} SameSite=Strict; Max-Age=0`);
}
