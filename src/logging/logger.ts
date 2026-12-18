import { hostname } from 'node:os';
import pino, { type Logger, type LoggerOptions } from 'pino';
import { SERVICE_COMMIT, SERVICE_NAME, SERVICE_VERSION } from '../version.js';
import { currentTrace, runInSpan } from './context.js';
import { REDACT_CENSOR, REDACT_PATHS } from './redact.js';

export type { Logger };

/**
 * Один JSON-рядок на подію. Стабільні поля: time, level, msg, module, service;
 * у межах запиту чи джоби — traceId, requestId, spanId (з AsyncLocalStorage).
 *
 * Налаштування — лише змінними середовища:
 *   LOG_LEVEL   trace|debug|info|warn|error|fatal|silent (типово info)
 *   LOG_PRETTY  1 = людський формат (потрібен pino-pretty, тобто dev-залежності)
 *   LOG_FILE    шлях: дублювати рядки ще й у файл (для Docker, де журнал зникає з контейнером)
 *
 * Кореневий логер створюється при першому getLogger(): модулі оголошують свій логер
 * на верхньому рівні, а env на той момент уже прочитане (--env-file).
 */
let root: Logger | undefined;

const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']);
const truthy = (v: string | undefined) => ['1', 'true', 'yes', 'on'].includes((v ?? '').toLowerCase());

function buildRoot(): Logger {
  const envLevel = (process.env.LOG_LEVEL ?? 'info').toLowerCase();
  const level = LEVELS.has(envLevel) ? envLevel : 'info';

  const options: LoggerOptions = {
    level,
    base: {
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      commit: SERVICE_COMMIT,
      pid: process.pid,
      host: hostname(),
      // У pm2 cluster кожен воркер має свій номер; у Docker його немає
      instance: process.env.NODE_APP_INSTANCE,
    },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: REDACT_PATHS, censor: REDACT_CENSOR },
    serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
    // Контекст відстеження підмішується сам: жоден виклик не передає його руками.
    mixin() {
      const ctx = currentTrace();
      if (!ctx) return {};
      const out: Record<string, string> = { traceId: ctx.traceId, requestId: ctx.requestId };
      if (ctx.spanId) out.spanId = ctx.spanId;
      if (ctx.parentSpanId) out.parentSpanId = ctx.parentSpanId;
      if (ctx.client) out.client = ctx.client;
      return out;
    },
  };

  if (truthy(process.env.LOG_PRETTY)) {
    return pino(options, pino.transport({ target: 'pino-pretty', options: { colorize: true } }));
  }

  const file = process.env.LOG_FILE?.trim();
  if (!file) return pino(options);
  // level 'trace' у потоках: фільтрує сам логер, інакше multistream відкинув би debug.
  // append — щоб ротація через copytruncate не лишала дірок.
  return pino(options, pino.multistream([
    { level: 'trace', stream: process.stdout },
    { level: 'trace', stream: pino.destination({ dest: file, append: true, mkdir: true, sync: true }) },
  ]));
}

/** Логер компонента: поле `module` у кожному рядку. */
export function getLogger(module: string): Logger {
  root ??= buildRoot();
  return root.child({ module });
}

export interface OperationOptions {
  /** Успішне завершення писати на debug (для частих джоб, що зазвичай нічого не роблять). */
  quietOk?: boolean;
}

/**
 * Обгортка операції: власний span, старт (debug), завершення з тривалістю, помилка зі стеком.
 * Помилку прокидає далі — рішення, що з нею робити, лишається за викликачем.
 */
export async function withOperation<T>(
  log: Logger,
  op: string,
  meta: Record<string, unknown>,
  fn: (log: Logger) => Promise<T>,
  opts: OperationOptions = {},
): Promise<T> {
  return runInSpan(async () => {
    const scoped = log.child({ op });
    const startedAt = process.hrtime.bigint();
    scoped.debug({ ...meta, phase: 'start' }, `${op} start`);
    try {
      const result = await fn(scoped);
      const durationMs = ms(startedAt);
      scoped[opts.quietOk ? 'debug' : 'info']({ ...meta, phase: 'end', outcome: 'ok', durationMs }, `${op} ok`);
      return result;
    } catch (err) {
      scoped.error({ ...meta, phase: 'end', outcome: 'error', durationMs: ms(startedAt), err }, `${op} failed`);
      throw err;
    }
  });
}

export function ms(startedAt: bigint): number {
  return Math.round(Number(process.hrtime.bigint() - startedAt) / 1e3) / 1e3;
}
