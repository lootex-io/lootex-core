import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { asUnavailable, isInfrastructureError } from '@/common/errors/infrastructure-errors';
import { genericMessage, publicMessage } from '@/core/exception/redact';
import { MAX_LOG_STRING, clip } from '@/core/log/redact';
import {
  StateStoreUnavailableError,
  isRedisUnavailable,
} from '@/common/cache/redis-errors';

/** Response header (and body field) that ties a failed request to its log line. */
export const CORRELATION_ID_HEADER = 'X-Correlation-Id';

/** What a client sees of any failed request. */
export type ErrorResponseBody = {
  statusCode: number;
  /** stable, machine-readable: the HttpStatus name ("BAD_REQUEST", "INTERNAL_SERVER_ERROR") */
  code: string;
  /** our own message, a validation message list, or the status's reason phrase */
  message: string | string[];
  error?: string;
  correlationId: string;
};

type ResponseLike = {
  headersSent?: boolean;
  status: (code: number) => { json: (body: unknown) => unknown };
  setHeader: (name: string, value: string) => unknown;
};

type RequestLike = { method?: string; path?: string; url?: string };

const codeOf = (status: number): string => HttpStatus[status] ?? 'ERROR';

/** Nest's answer to a request no route matches: "Cannot GET /api/…". */
const isUnknownRoute = (exception: unknown): boolean =>
  exception instanceof NotFoundException &&
  /^Cannot [A-Z]+ /.test(exception.message);

/** Fields of a node-postgres error worth an operator's eye (Sequelize keeps it as `original` / `parent`). */
const PG_FIELDS = ['code', 'message', 'detail', 'hint', 'position', 'where', 'schema', 'table', 'column', 'constraint', 'routine'] as const;

/**
 * What the log keeps of a client's request (a validation message list that
 * names the request's keys, Express's message): a few KB at most (V2).
 */
const ECHO_MAX = 2048;

/** the most messages of a validation list a response carries */
export const MAX_MESSAGES = 20;

/**
 * The detail of anything thrown, for the log only (SQL is fine here; the
 * logger's sink redacts the line once: URLs, keys, credentials, review 5 V2).
 * `name: message` first — a Sequelize error's stack starts with a bare
 * "Error" — then the stack frames, the Postgres fields and the SQL. At most
 * MAX_LOG_STRING characters.
 */
export const logDetail = (exception: unknown, depth = 0): string => {
  if (!(exception instanceof Error)) return clip(safeJson(exception), MAX_LOG_STRING);
  const parts = [`${exception.name}: ${exception.message}`];
  const frames = (exception.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at\s/.test(line));
  if (frames.length) parts.push(frames.join('\n'));
  const fields = exception as unknown as Record<string, unknown>;
  const pg = (fields.original ?? fields.parent) as Record<string, unknown> | undefined;
  if (pg && typeof pg === 'object') {
    const known = PG_FIELDS.filter((key) => pg[key] !== undefined && pg[key] !== '')
      .map((key) => `${key}=${safeJson(pg[key])}`);
    if (known.length) parts.push(`pg: ${known.join(' ')}`);
  }
  if (typeof fields.sql === 'string') parts.push(`sql: ${fields.sql}`);
  if (exception instanceof HttpException) {
    parts.push(`response=${clip(safeJson(exception.getResponse()), ECHO_MAX)}`);
  }
  // the detail an exception keeps for the log only (`new X(msg, { cause })`,
  // e.g. the read-only guard's handler and tables, review 4 U16)
  const cause = (exception as Error & { cause?: unknown }).cause;
  if (cause !== undefined && depth < 3) {
    parts.push(`cause: ${logDetail(cause, depth + 1)}`);
  }
  return clip(parts.join('\n'), MAX_LOG_STRING);
};

/**
 * A client error raised by Express / body-parser before any route ran
 * (http-errors: `expose: true`, a 4xx `status`, a `type` such as
 * `entity.too.large`, `entity.parse.failed`, `encoding.unsupported`): its
 * status stands, its text does not. Upstream errors that merely carry an HTTP
 * status (an RPC endpoint's 401 / 429 on an ethers error) are not this.
 */
const clientErrorStatus = (exception: unknown): number | undefined => {
  if (!(exception instanceof Error)) return undefined;
  const e = exception as Error & { expose?: unknown; status?: unknown; statusCode?: unknown; type?: unknown };
  const status = typeof e.status === 'number' ? e.status : e.statusCode;
  return e.expose === true &&
    typeof e.type === 'string' &&
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500
    ? status
    : undefined;
};

const safeJson = (value: unknown): string => {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return String(value);
  }
};

/**
 * The response body for an exception (third review T2 / B2). Never contains
 * upstream error text: a non-HttpException is a 500 with the reason phrase; an
 * HttpException keeps our message (and a ValidationPipe's message list, which
 * names the offending field) unless it looks like SQL, a stack, a path, an
 * ethers dump or is too long; any URL in it is replaced. Only `statusCode`,
 * `code`, `message`, `error`, `correlationId` are ever sent — an exception
 * built from an error object (`new HttpException(err, …)`) serialises nothing
 * of it.
 */
export const errorResponseBody = (
  exception: unknown,
  correlationId: string,
): ErrorResponseBody => {
  if (!(exception instanceof HttpException)) {
    const status = clientErrorStatus(exception) ?? HttpStatus.INTERNAL_SERVER_ERROR;
    return {
      statusCode: status,
      code: codeOf(status),
      message: genericMessage(status),
      correlationId,
    };
  }
  const status = exception.getStatus();
  const base = { statusCode: status, code: codeOf(status), correlationId };
  if (isUnknownRoute(exception)) {
    return { ...base, message: genericMessage(status) };
  }
  const response = exception.getResponse();
  if (typeof response === 'string') {
    return { ...base, message: publicMessage(response, status) };
  }
  const object = (response ?? {}) as { message?: unknown; error?: unknown };
  // a validation list names one entry per offending key: the first few (V2)
  const message = Array.isArray(object.message)
    ? object.message
        .slice(0, MAX_MESSAGES)
        .map((item) => publicMessage(String(item), status))
    : typeof object.message === 'string'
      ? publicMessage(object.message, status)
      : genericMessage(status);
  return {
    ...base,
    message,
    ...(typeof object.error === 'string' && {
      error: publicMessage(object.error, status),
    }),
  };
};

/**
 * The one global exception filter (registered as APP_FILTER in
 * core/core.module.ts). Every failed HTTP request gets
 * {@link errorResponseBody} and the {@link CORRELATION_ID_HEADER} header; the
 * detail goes to the log under the same id, clipped (the logger redacts the
 * line once: review 5 V2, core/log/redact.ts).
 */
@Catch()
export class AllExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpError');

  catch(thrown: unknown, host: ArgumentsHost): void {
    const correlationId = randomUUID();
    // review 7, Y1: a Redis failure (state store down, out of memory, a
    // command timed out) that reached here from any path - a lock, a queue
    // add - is "try again shortly" (503 + Retry-After), not a 500
    const exception =
      !(thrown instanceof HttpException) && isRedisUnavailable(thrown)
        ? new StateStoreUnavailableError('command', thrown)
        : // review 8, class A rule 2: any other infrastructure error (an RPC
          // node / network failure, Postgres unreachable) is a 503 too
          !(thrown instanceof HttpException) && isInfrastructureError(thrown)
          ? asUnavailable('request', thrown)
          : thrown;
    if (host.getType() !== 'http') {
      this.logger.error(`[${correlationId}] ${logDetail(exception)}`);
      return;
    }
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<RequestLike>();
    const response = ctx.getResponse<ResponseLike>();
    const body = errorResponseBody(exception, correlationId);

    const where = `${clip(String(request?.method ?? '?'), 16)} ${clip(
      String(request?.path ?? (request?.url ?? '').split('?')[0]),
      256,
    )}`;
    if (body.statusCode >= 500) {
      this.logger.error(
        `[${correlationId}] ${where} ${body.statusCode}: ${logDetail(exception)}`,
      );
    } else if (exception instanceof HttpException) {
      this.logger.warn(
        `[${correlationId}] ${where} ${body.statusCode}: ${clip(
          safeJson(exception.getResponse()),
          ECHO_MAX,
        )}`,
      );
    } else {
      // a body-parser / Express client error (413, 400 entity.parse.failed, 415)
      this.logger.warn(
        `[${correlationId}] ${where} ${body.statusCode}: ${clip(
          `${(exception as Error)?.name}: ${(exception as Error)?.message}`,
          ECHO_MAX,
        )}`,
      );
    }

    if (response.headersSent) return;
    response.setHeader(CORRELATION_ID_HEADER, correlationId);
    const retryAfter = (exception as StateStoreUnavailableError)?.retryAfterSeconds;
    if (body.statusCode === 503 && typeof retryAfter === 'number') {
      response.setHeader('Retry-After', String(retryAfter));
    }
    response.status(body.statusCode).json(body);
  }
}
