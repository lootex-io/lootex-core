import { Injectable, LoggerService, LogLevel } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { MAX_LOG_STRING, clip, isError, prepareForLog } from '@/core/log/redact';

/**
 * The Nest LoggerService of every process (`app.useLogger(app.get(AppLogger))`
 * in main.ts and the poller entry points): Nest's `new Logger(…)` instances
 * write through it to pino. Every message and argument is shaped here
 * (prepareForLog: clipped, Errors to plain objects); the text is redacted
 * once, by the sink (core/log/pino-options.ts; review 4 U21, review 5 V2):
 * no call site has to remember it.
 */
@Injectable()
export class AppLogger implements LoggerService {
  constructor(private readonly logger: PinoLogger) {}

  private static text(message: unknown): string {
    if (typeof message === 'string') return message;
    if (isError(message)) return `${message.name}: ${message.message}`;
    try {
      return JSON.stringify(message);
    } catch {
      return String(message);
    }
  }

  /** "<context> message" (clipped); the rest as structured fields */
  private static line(message: unknown, params: unknown[]): [string, ...unknown[]] {
    const parts = params.filter((p) => p !== undefined);
    // Nest passes the context name last
    const context = typeof parts[parts.length - 1] === 'string' ? (parts.pop() as string) : undefined;
    const text = clip(`${context ? `${context} ` : ''}${AppLogger.text(message)}`, MAX_LOG_STRING);
    // a Nest `error(message, stack, context)` call: keep the stack
    const rest = parts.map((p) => prepareForLog(p));
    const error = isError(message) ? prepareForLog(message) : undefined;
    const extra = [
      ...(error ? [error] : []),
      ...rest.filter((p) => typeof p === 'string'),
    ];
    const fields = rest.filter((p) => typeof p !== 'string');
    return fields.length || extra.length
      ? [text, { details: [...extra, ...fields] }]
      : [text];
  }

  private write(level: 'error' | 'warn' | 'info' | 'debug', message: unknown, params: unknown[]) {
    const [text, fields] = AppLogger.line(message, params);
    if (fields) this.logger[level](fields as object, text);
    else this.logger[level](text);
  }

  error(message: unknown, ...params: unknown[]) {
    this.write('error', message, params);
  }

  warn(message: unknown, ...params: unknown[]) {
    this.write('warn', message, params);
  }

  info(message: unknown, ...params: unknown[]) {
    this.write('info', message, params);
  }

  debug(message: unknown, ...params: unknown[]) {
    this.write('debug', message, params);
  }

  log(message: unknown, ...params: unknown[]) {
    if (params.includes('RouterExplorer') || params.includes('RoutesResolver')) {
      return;
    }
    this.write('info', message, params);
  }

  verbose(message: unknown, ...params: unknown[]) {
    this.write('info', message, params);
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  setLogLevels(levels: LogLevel[]): void {}
}
