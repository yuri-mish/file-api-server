import crypto from 'node:crypto';
import { cfg } from './config.js';

export type GrantOp = 'put' | 'get';

export interface Grant {
  v: 1;
  op: GrantOp;
  fid: string;          // file id
  ver?: number;         // конкретна версія (для get); відсутнє = поточна
  jti: string;          // ідентифікатор видачі — ключ ідемпотентності
  exp: number;          // unix seconds
  max?: number;         // ліміт розміру тіла, байт (для put)
  dl?: 0 | 1;           // 1 = attachment, 0 = inline
  act?: string;         // author_id (uuid), хто отримав посилання
}

const keyById = new Map(cfg.signKeys.map((k) => [k.kid, k.secret]));
const activeKid = cfg.signKeys[0].kid;

/** Токен: kid.payload.mac — kid зовні, щоб знайти ключ без розбору тіла. */
export function sign(g: Grant): string {
  const body = Buffer.from(JSON.stringify(g)).toString('base64url');
  const mac = hmac(cfg.signKeys[0].secret, `${activeKid}.${body}`);
  return `${activeKid}.${body}.${mac}`;
}

export class TokenError extends Error {
  constructor(msg: string, readonly code = 403) {
    super(msg);
  }
}

export function verify(token: string): Grant {
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('malformed token');
  const [kid, body, mac] = parts;

  const secret = keyById.get(kid);
  if (!secret) throw new TokenError('unknown key id');

  const expected = hmac(secret, `${kid}.${body}`);
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new TokenError('bad signature');
  }

  let g: Grant;
  try {
    g = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new TokenError('bad payload');
  }

  if (g.v !== 1) throw new TokenError('unsupported token version');
  if (g.exp < Math.floor(Date.now() / 1000)) throw new TokenError('token expired', 410);
  return g;
}

function hmac(secret: Buffer, data: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

export function newGrant(
  op: GrantOp,
  fid: string,
  ttlSec: number,
  extra: Partial<Grant> = {},
): Grant {
  return {
    v: 1,
    op,
    fid,
    jti: crypto.randomUUID(),
    exp: Math.floor(Date.now() / 1000) + ttlSec,
    ...extra,
  };
}
