import { Injectable, LoggerService } from '@nestjs/common';
import { getRequestContext } from './request-context';
import { redactSensitiveData, redactString } from './redactor.util';

export type LogLevelName = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const LEVEL_PRIORITY: Record<LogLevelName, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
};

export interface StructuredLogPayload {
  timestamp: string;
  level: Uppercase<LogLevelName>;
  service: string;
  env: string;
  module: string;
  action?: string;
  message: string;
  requestId?: string;
  userId?: string | number;
  userRole?: string;
  customerId?: string | number;
  method?: string;
  path?: string;
  statusCode?: number;
  durationMs?: number;
  error?: string;
  stack?: string;
  meta?: Record<string, any>;
}

@Injectable()
export class AppLoggerService implements LoggerService {
  private static readonly SERVICE_NAME = 'quickboom-crm-backend';

  private getMinLevel(): number {
    const envLevel = (process.env.LOG_LEVEL || '').toLowerCase() as LogLevelName;
    if (envLevel in LEVEL_PRIORITY) return LEVEL_PRIORITY[envLevel];
    return process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging'
      ? LEVEL_PRIORITY.info
      : LEVEL_PRIORITY.debug;
  }

  private getFormat(): 'pretty' | 'json' {
    const fmt = (process.env.LOG_FORMAT || '').toLowerCase();
    if (fmt === 'json') return 'json';
    if (fmt === 'pretty') return 'pretty';
    return process.env.NODE_ENV === 'production' ? 'json' : 'pretty';
  }

  private shouldLog(level: LogLevelName): boolean {
    return LEVEL_PRIORITY[level] >= this.getMinLevel();
  }

  private buildPayload(
    level: LogLevelName,
    message: any,
    moduleOrContext?: string,
    extra?: Partial<StructuredLogPayload>,
  ): StructuredLogPayload {
    const reqCtx = getRequestContext();
    const msgStr =
      typeof message === 'string'
        ? redactString(message)
        : JSON.stringify(redactSensitiveData(message));

    return {
      timestamp: new Date().toISOString(),
      level: level.toUpperCase() as Uppercase<LogLevelName>,
      service: AppLoggerService.SERVICE_NAME,
      env: process.env.NODE_ENV || 'development',
      module: moduleOrContext || 'App',
      action: extra?.action,
      message: msgStr,
      requestId: extra?.requestId || reqCtx?.requestId,
      userId: extra?.userId ?? reqCtx?.userId,
      userRole: extra?.userRole ?? reqCtx?.userRole,
      customerId: extra?.customerId ?? reqCtx?.customerId,
      method: extra?.method ?? reqCtx?.method,
      path: extra?.path ?? reqCtx?.path,
      statusCode: extra?.statusCode,
      durationMs: extra?.durationMs,
      error: extra?.error ? redactString(extra.error) : undefined,
      stack: extra?.stack ? redactString(extra.stack) : undefined,
      meta: extra?.meta ? redactSensitiveData(extra.meta) : undefined,
    };
  }

  private write(level: LogLevelName, payload: StructuredLogPayload) {
    if (!this.shouldLog(level)) return;

    const isError = level === 'error' || level === 'fatal';
    const stream = isError ? process.stderr : process.stdout;

    if (this.getFormat() === 'json') {
      stream.write(`${JSON.stringify(payload)}\n`);
      return;
    }

    const color =
      level === 'debug'
        ? ANSI.cyan
        : level === 'info'
        ? ANSI.green
        : level === 'warn'
        ? ANSI.yellow
        : level === 'error'
        ? ANSI.red
        : ANSI.magenta;

    const parts = [
      `${ANSI.dim}${payload.timestamp}${ANSI.reset}`,
      `${color}[${payload.level}]${ANSI.reset}`,
      `[${payload.module}]`,
      payload.action ? `(${payload.action})` : '',
      payload.message,
      payload.requestId ? `reqId=${payload.requestId}` : '',
      payload.userId !== undefined ? `user=${payload.userId}` : '',
      payload.statusCode !== undefined ? `status=${payload.statusCode}` : '',
      payload.durationMs !== undefined ? `duration=${payload.durationMs}ms` : '',
      payload.meta && Object.keys(payload.meta).length > 0 ? `meta=${JSON.stringify(payload.meta)}` : '',
    ].filter(Boolean);

    stream.write(`${parts.join(' ')}\n`);
    if (payload.stack && (isError || level === 'warn')) {
      stream.write(`${ANSI.dim}${payload.stack}${ANSI.reset}\n`);
    }
  }

  // NestJS LoggerService interface
  log(message: any, context?: string) {
    this.write('info', this.buildPayload('info', message, context));
  }

  error(message: any, stackOrContext?: string, context?: string) {
    const isStack = typeof stackOrContext === 'string' && stackOrContext.includes('\n');
    const mod = isStack ? context : stackOrContext || context;
    const stack = isStack ? stackOrContext : undefined;
    this.write('error', this.buildPayload('error', message, mod, { stack }));
  }

  warn(message: any, context?: string) {
    this.write('warn', this.buildPayload('warn', message, context));
  }

  debug(message: any, context?: string) {
    this.write('debug', this.buildPayload('debug', message, context));
  }

  verbose(message: any, context?: string) {
    this.write('debug', this.buildPayload('debug', message, context));
  }

  fatal(message: any, stackOrContext?: string, context?: string) {
    const isStack = typeof stackOrContext === 'string' && stackOrContext.includes('\n');
    const mod = isStack ? context : stackOrContext || context;
    const stack = isStack ? stackOrContext : undefined;
    this.write('fatal', this.buildPayload('fatal', message, mod, { stack }));
  }

  // Structured domain helpers
  event(
    level: LogLevelName,
    module: string,
    action: string,
    message: string,
    meta?: Record<string, any>,
    extra?: Partial<StructuredLogPayload>,
  ) {
    this.write(level, this.buildPayload(level, message, module, { action, meta, ...extra }));
  }
}

export const appLogger = new AppLoggerService();
