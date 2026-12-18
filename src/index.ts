import express from 'express';
import { cfg, pool } from './config.js';
import { api } from './routes.js';
import { runMonthlyArchive } from './jobs/archive.js';
import { runRestoreWorker, evictRestored } from './jobs/restore.js';
import {
  expireFiles, purgeDeleted, trimVersions, gcUploads,
  reconcileQuota, ensureLogPartitions,
} from './jobs/retention.js';
import { getLogger, withOperation } from './logging/logger.js';
import { errorMiddleware, requestLogMiddleware, traceMiddleware } from './logging/http.js';
import { SERVICE_VERSION } from './version.js';

const log = getLogger('boot');

// Обрив простійного з'єднання в пулі (рестарт PG) без обробника валить процес
pool.on('error', (err) => getLogger('db').error({ op: 'db.pool', err }, 'idle client error'));

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
// Трасування першим: усе, що далі, пише в лог уже з traceId
app.use(traceMiddleware());
app.use(requestLogMiddleware());
app.use('/v1', api);

app.get('/healthz', async (_req, res) => {
  try {
    await pool.query('select 1');
    res.json({ ok: true, version: SERVICE_VERSION });
  } catch (err) {
    getLogger('health').warn({ op: 'health.db', err }, 'database unavailable');
    res.status(503).json({ ok: false });
  }
});

app.use(errorMiddleware());

// ------------------------------------------------------------
// Планувальник: лише в одному інстансі (pm2 instance 0; у Docker змінної немає — один процес)
// ------------------------------------------------------------
const isScheduler = process.env.NODE_APP_INSTANCE === undefined
  || process.env.NODE_APP_INSTANCE === '0';

const jobLog = getLogger('scheduler');

/** Кожен запуск — окрема операція зі своїм traceId; успіх частих джоб іде на debug. */
function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let running = false;
  setInterval(async () => {
    if (running) return;               // джоба не наздоганяє сама себе
    running = true;
    try { await withOperation(jobLog, `job.${name}`, {}, fn, { quietOk: true }); }
    catch { /* уже записано withOperation */ }
    finally { running = false; }
  }, ms).unref();
}

if (isScheduler) {
  every(30_000, 'restore', runRestoreWorker);
  every(3600_000, 'expire', expireFiles);
  every(3600_000, 'gc', gcUploads);
  every(6 * 3600_000, 'evict', evictRestored);
  every(24 * 3600_000, 'purge', purgeDeleted);
  every(24 * 3600_000, 'trim', trimVersions);
  every(24 * 3600_000, 'quota', reconcileQuota);

  // --- архівування: 1-го числа о 03:00, з годинним інтервалом перевірки
  every(3600_000, 'archive-tick', async () => {
    const now = new Date();
    if (now.getDate() !== 1 || now.getHours() !== 3) return;
    await ensureLogPartitions();
    await runMonthlyArchive();
  });

  jobLog.info({ op: 'scheduler.start' }, 'scheduler active in this instance');
}

const server = app.listen(cfg.port, cfg.bindHost, () =>
  log.info({
    op: 'boot.listen', bindHost: cfg.bindHost, port: cfg.port, logLevel: process.env.LOG_LEVEL ?? 'info',
  }, 'file service listening'));

// ------------------------------------------------------------
// Коректне завершення: нові з'єднання не приймаємо, поточні аплоади й запити
// дочікуємо (до SHUTDOWN_GRACE_MS), потім закриваємо пул БД.
// ------------------------------------------------------------
const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 25_000);
let stopping = false;

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    const startedAt = Date.now();
    log.info({ op: 'boot.shutdown', signal: sig, graceMs }, 'shutting down');
    server.closeIdleConnections();
    const force = setTimeout(() => {
      log.warn({ op: 'boot.shutdown', outcome: 'forced' }, 'grace period over, closing remaining connections');
      server.closeAllConnections();
    }, graceMs);
    force.unref();
    server.close(async () => {
      await pool.end().catch(() => {});
      log.info({ op: 'boot.shutdown', outcome: 'ok', durationMs: Date.now() - startedAt }, 'stopped');
      process.exit(0);
    });
  });
}

process.on('unhandledRejection', (reason) => {
  log.error({ op: 'process.unhandledRejection', err: reason }, 'unhandled rejection');
});
process.on('uncaughtException', (err) => {
  log.fatal({ op: 'process.uncaughtException', err }, 'uncaught exception');
  process.exit(1);
});
