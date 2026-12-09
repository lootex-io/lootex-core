/**
 * Logging of a process before and outside the Nest app (review 4, U21):
 * what a process writes before `app.useLogger(AppLogger)` takes over, when
 * the app fails to start, and what Node itself would print for an uncaught
 * error. All of it is redacted like every other line (core/log/redact.ts).
 */
import { ConsoleLogger } from '@nestjs/common';
import { redactForLog, redactText } from '@/core/log/redact';

/**
 * Nest's console logger with every message and argument redacted. Pass it as
 * `NestFactory.create(Module, { logger: new RedactingConsoleLogger(), bufferLogs: true })`:
 * the logs buffered while the app is created are flushed to it when the
 * creation fails (Nest's own default would print them as they are).
 */
export class RedactingConsoleLogger extends ConsoleLogger {
  private static r(args: unknown[]) {
    return args.map((a) => redactForLog(a));
  }
  log(message: unknown, ...rest: unknown[]) {
    super.log(redactForLog(message), ...RedactingConsoleLogger.r(rest));
  }
  error(message: unknown, ...rest: unknown[]) {
    super.error(redactForLog(message), ...RedactingConsoleLogger.r(rest));
  }
  warn(message: unknown, ...rest: unknown[]) {
    super.warn(redactForLog(message), ...RedactingConsoleLogger.r(rest));
  }
  debug(message: unknown, ...rest: unknown[]) {
    super.debug(redactForLog(message), ...RedactingConsoleLogger.r(rest));
  }
  verbose(message: unknown, ...rest: unknown[]) {
    super.verbose(redactForLog(message), ...RedactingConsoleLogger.r(rest));
  }
}

/** An error (or anything thrown) as one redacted text, stack included. */
export const redactedErrorText = (error: unknown): string => {
  const e = error as { stack?: unknown; message?: unknown } | undefined;
  return redactText(String(e?.stack ?? e?.message ?? error));
};

/**
 * Node prints an uncaught exception / unhandled rejection to stderr as it
 * is (an ethers error with its keyed URL) and exits. Same outcome, redacted:
 * one line on stderr (synchronous for files and pipes), exit code 1.
 */
export const installProcessErrorRedaction = (processName: string) => {
  const die = (kind: string) => (error: unknown) => {
    process.stderr.write(`${processName}: ${kind}: ${redactedErrorText(error)}\n`);
    process.exit(1);
  };
  process.on('uncaughtException', die('uncaught exception'));
  process.on('unhandledRejection', die('unhandled rejection'));
};
