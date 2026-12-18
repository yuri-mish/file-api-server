import express from 'express';
import { cfg, pool } from './config.js';
import { api } from './routes.js';
import { runMonthlyArchive } from './jobs/archive.js';
import { runRestoreWorker, evictRestored } from './jobs/restore.js';
import {
  expireFiles, purgeDeleted, trimVersions, gcUploads,
  reconcileQuota, ensureLogPartitions,
} from './jobs/retention.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use('/v1', api);

app.get('/healthz', async (_req, res) => {
  try {
    await pool.query('select 1');
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.use((err: any, _req: any, res: any, _next: any) => {
  console.error(err);
  res.status(500).json({ error: 'internal error', code: 'internal' });
});

// ------------------------------------------------------------
// Планувальник (запускати тільки в одному інстансі: pm2 instance 0)
// ------------------------------------------------------------
const isScheduler = process.env.NODE_APP_INSTANCE === undefined
  || process.env.NODE_APP_INSTANCE === '0';

function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let running = false;
  setInterval(async () => {
    if (running) return;               // джоба не наздоганяє сама себе
    running = true;
    try { await fn(); }
    catch (e) { console.error(`[job:${name}]`, e); }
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

  // --- архівування: 1-го числа о 03:00, з добовим інтервалом перевірки
  every(3600_000, 'archive-tick', async () => {
    const now = new Date();
    if (now.getDate() !== 1 || now.getHours() !== 3) return;
    await ensureLogPartitions();
    await runMonthlyArchive();
  });

  console.log('[scheduler] активний у цьому інстансі');
}

app.listen(cfg.port, cfg.bindHost, () =>
  console.log(`file service on ${cfg.bindHost}:${cfg.port}`));

// --- коректне завершення: pm2 reload не має рвати аплоади
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    console.log(`${sig} — зупиняюсь`);
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
