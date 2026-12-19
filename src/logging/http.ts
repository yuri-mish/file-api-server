import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { newId, runWithTrace, traceIdFromHeaders } from './context.js';
import { getLogger, ms } from './logger.js';
import { safePath } from './redact.js';

/**
 * Трасування: traceId з вхідного заголовка (traceparent / x-trace-id / x-request-id),
 * інакше новий; живе в AsyncLocalStorage весь час обробки
 * і повертається клієнту в `x-trace-id` та `x-request-id`.
 */
export function traceMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const traceId = traceIdFromHeaders(req.headers as Record<string, unknown>) ?? newId();
    const requestId = newId(8);
    res.setHeader('x-trace-id', traceId);
    res.setHeader('x-request-id', requestId);
    runWithTrace({ traceId, requestId, spanId: requestId }, () => next());
  };
}

/**
 * Один рядок на завершений (або обірваний) запит: метод, шлях без секретів, статус, тривалість.
 * Для віддачі через nginx (X-Accel-Redirect) тривалість — це лише робота Node, не передача байтів.
 */
export function requestLogMiddleware(): RequestHandler {
  const log = getLogger('http');
  return (req: Request, res: Response, next: NextFunction) => {
    const startedAt = process.hrtime.bigint();
    let done = false;
    const write = (aborted: boolean) => {
      if (done) return;
      done = true;
      const payload = {
        op: 'http.request',
        method: req.method,
        path: safePath(req.originalUrl.split('?')[0]),
        status: res.statusCode,
        durationMs: ms(startedAt),
        ip: req.ip,
        ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 120) : undefined,
        reqBytes: Number(req.headers['content-length'] ?? 0) || undefined,
        resBytes: Number(res.getHeader('content-length') ?? 0) || undefined,
        accel: res.getHeader('x-accel-redirect') ? true : undefined,
        aborted: aborted || undefined,
      };
      if (aborted) log.warn(payload, 'http request aborted');
      else if (res.statusCode >= 500) log.error(payload, 'http request failed');
      else if (res.statusCode >= 400) log.warn(payload, 'http request rejected');
      // healthz смикають Docker і деплой — на info це засмічувало б журнал
      else if (req.path === '/healthz') log.debug(payload, 'http request');
      else log.info(payload, 'http request');
    };
    res.on('finish', () => write(false));
    res.on('close', () => write(!res.writableFinished));
    next();
  };
}

/** Останній рубіж: неперехоплена помилка — рядок рівня error зі стеком і 500 без подробиць назовні. */
export function errorMiddleware() {
  const log = getLogger('http');
  return (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    // Помилки клієнта від express (зламане %-кодування в шляху, завеликий JSON) — не наш збій
    const status = (err as { status?: unknown })?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      if (!res.headersSent) res.status(status).json({ error: 'bad request', code: 'bad_request' });
      return;
    }
    log.error({ op: 'http.unhandled', err }, 'unhandled error');
    if (res.headersSent) return;
    res.status(500).json({ error: 'internal error', code: 'internal' });
  };
}
