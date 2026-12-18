import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Наскрізний контекст відстеження однієї операції.
 * traceId живе від вхідного HTTP-запиту (або запуску фонової джоби) до останнього запиту в БД,
 * spanId ідентифікує вкладену операцію.
 */
export interface TraceContext {
  /** Ідентифікатор усієї операції; приймається з заголовка або генерується. */
  traceId: string;
  /** Ідентифікатор конкретного HTTP-запиту (або запуску джоби). */
  requestId: string;
  spanId?: string;
  parentSpanId?: string;
  /** Клієнт сховища (ім'я з api_keys / сесії) — не персональні дані. */
  client?: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function newId(bytes: 16 | 8 = 16): string {
  const hex = randomUUID().replaceAll('-', '');
  return bytes === 16 ? hex : hex.slice(0, 16);
}

/** Що приймаємо з мережі як ідентифікатор: щоб не тягнути в логи сміття чи ін'єкції. */
const ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

/** traceId з W3C `traceparent` або з `x-trace-id` / `x-request-id` / `x-correlation-id`. */
export function traceIdFromHeaders(headers: Record<string, unknown>): string | undefined {
  const traceparent = headers['traceparent'];
  if (typeof traceparent === 'string') {
    const parts = traceparent.split('-');
    if (parts.length >= 3 && parts[1] && /^[0-9a-f]{32}$/.test(parts[1])) return parts[1];
  }
  for (const key of ['x-trace-id', 'x-request-id', 'x-correlation-id'] as const) {
    const value = headers[key];
    if (typeof value === 'string' && ID_RE.test(value)) return value;
  }
  return undefined;
}

export function runWithTrace<T>(ctx: TraceContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** Вкладений span, що успадковує traceId; поза запитом — нова операція. */
export function runInSpan<T>(fn: () => T): T {
  const parent = storage.getStore();
  if (!parent) {
    const id = newId(8);
    return storage.run({ traceId: newId(), requestId: id, spanId: id }, fn);
  }
  return storage.run({ ...parent, parentSpanId: parent.spanId, spanId: newId(8) }, fn);
}

export function currentTrace(): TraceContext | undefined {
  return storage.getStore();
}

/** Доповнює поточний контекст (напр. клієнтом після перевірки ключа). */
export function enrichTrace(patch: Partial<TraceContext>): void {
  const ctx = storage.getStore();
  if (ctx) Object.assign(ctx, patch);
}
