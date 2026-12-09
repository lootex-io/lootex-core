import {
  CallHandler,
  ExecutionContext,
  Injectable,
  InternalServerErrorException,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, catchError, map, throwError } from 'rxjs';
import {
  HTTP_SAFETY_METADATA,
  HttpSafety,
} from '@/common/decorators/http-safety.decorator';
import { readOnlyGuardMode } from '@/configuration/read-only-guard';
import { policyFor, runUnderPolicy, RequestScope } from './read-only-context';

/**
 * What the client sees when the guard refuses (review 4, U16): a constant
 * text. The handler and the tables / keys it wrote go to the log only: as
 * the exception's `cause`, which the global AllExceptionFilter logs under
 * the answer's correlation id (and each violation was logged when it
 * happened, read-only-context.ts).
 */
export const READ_ONLY_GUARD_PUBLIC_MESSAGE =
  'READ_ONLY_GUARD: this request wrote what its declaration does not allow; see the server log for the correlation id';

export const failure = (scope: RequestScope) =>
  new InternalServerErrorException(READ_ONLY_GUARD_PUBLIC_MESSAGE, {
    cause: new Error(
      `READ_ONLY_GUARD: ${scope.policy.handler} ${scope.violations.join('; ')}`,
    ),
  });

/**
 * Global interceptor (app.module.ts): runs every handler that carries
 * `@ReadOnly()` / `@Refreshes(...)` — the later interceptors, the handler,
 * and all work they start — under its write policy
 * (common/read-only/read-only-context.ts). In `throw` mode a request whose
 * handler tried a refused write answers 500 even when the handler caught
 * the error (CacheService swallows Redis errors; many handlers turn errors
 * into 400).
 */
@Injectable()
export class ReadOnlyInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const safety = this.reflector.get<HttpSafety | undefined>(
      HTTP_SAFETY_METADATA,
      context.getHandler(),
    );
    const mode = readOnlyGuardMode();
    if (!safety || mode === 'off') return next.handle();
    const policy = policyFor(
      safety,
      `${context.getClass().name}.${context.getHandler().name}`,
    );
    return new Observable((subscriber) =>
      runUnderPolicy(
        policy,
        (scope) =>
          next
            .handle()
            .pipe(
              map((value) => {
                scope.responded = true;
                if (scope.mode === 'throw' && scope.violations.length) {
                  throw failure(scope);
                }
                return value;
              }),
              catchError((err) => {
                scope.responded = true;
                return throwError(() =>
                  scope.mode === 'throw' && scope.violations.length
                    ? failure(scope)
                    : err,
                );
              }),
            )
            .subscribe(subscriber),
        mode,
      ),
    );
  }
}
