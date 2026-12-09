/**
 * The nestjs-pino configuration of every server process (core/core.module.ts:
 * the API, both pollers and any other Nest app that imports CoreModule).
 * Review 4, U21 / review 5, V2: redaction lives here, inside the logger,
 * and runs ONCE per line:
 *
 *   1. `hooks.logMethod`: every argument of every log call (the message,
 *      interpolation values, merging objects, Error objects at any depth) is
 *      shaped by prepareForLog (Errors to plain objects, credential-named
 *      fields masked, strings clipped), not redacted as text;
 *   2. the destination: the final line (after pino's serializers, pino-http's
 *      request / response objects, child bindings) goes through redactLine
 *      (the one text redaction, at most MAX_LOG_LINE characters) before it is
 *      written to stdout or to pino-pretty.
 *
 * Nest's own `new Logger(…)` instances route here once a process calls
 * `app.useLogger(app.get(AppLogger))` (main.ts, event-poller.ts,
 * event-poller-nft-transfer.ts; `bufferLogs: true` holds what is logged
 * before that).
 */
import type { Params } from 'nestjs-pino';
import { build as prettyStream } from 'pino-pretty';
import { MAX_LOG_STRING, clip, isError, prepareForLog, redactLine } from '@/core/log/redact';

/** what pino writes to (a pino DestinationStream) */
export type LogSink = { write: (line: string) => unknown };

/** A sink that writes each line, redacted, to `target`. */
export const redactingSink = (target: LogSink): LogSink => ({
  write: (line: string) => target.write(redactLine(String(line))),
});

/**
 * pino's logMethod hook: shapes every argument (prepareForLog; the sink
 * redacts the line). A leading Error becomes `{ err }` (pino's own
 * convention) with the error's message as the line's message when none is
 * given.
 */
export function redactingLogMethod(
  this: unknown,
  args: unknown[],
  method: (...a: unknown[]) => unknown,
) {
  const shaped = args.map(prepareForLog);
  const first = args[0];
  if (isError(first)) {
    shaped[0] = { err: shaped[0] };
    if (typeof shaped[1] !== 'string') {
      shaped.splice(1, 0, clip(String(first.message ?? ''), MAX_LOG_STRING));
    }
  }
  return method.apply(this, shaped);
}

export const loggerParams = ({
  production,
  sink,
}: {
  production: boolean;
  /** where lines go; default stdout (pino-pretty outside production) */
  sink?: LogSink;
}): Params => {
  const target: LogSink =
    sink ?? (production ? process.stdout : prettyStream({ destination: 1, sync: true }));
  return {
    // outside production the request context is taken from the existing
    // logger (as before this change)
    ...(!production && { useExisting: true as const }),
    pinoHttp: [
      {
        level: production ? 'info' : 'debug',
        hooks: { logMethod: redactingLogMethod as never },
      },
      redactingSink(target) as never,
    ],
  };
};
