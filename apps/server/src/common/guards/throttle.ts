import { ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { env } from '@/configuration/env';
import { throttleTracker } from './ssr-visitor';

/**
 * Rate limiting (review of the global throttler configuration, second round).
 *
 * The global limit (THROTTLER_LIMIT requests per THROTTLER_TTL seconds, per
 * client address and route) suits reads. Routes that make the server do
 * expensive or stateful work for a stranger — a sign-in challenge (Redis),
 * sign-in (signature check, account creation), order creation (several RPC
 * calls per order), chain imports and syncs — are marked `@StrictThrottle()`
 * and get THROTTLER_LIMIT / STRICT_THROTTLE_DIVISOR per THROTTLER_TTL.
 *
 * The client address is Express's `req.ip`, which depends on `trust proxy`
 * ({@link trustProxySetting}); it used to be `1` (believe one X-Forwarded-For
 * hop from any peer), so a client that reached the API directly chose the
 * address it was counted under and was never limited.
 */
export const STRICT_THROTTLE_METADATA = 'strict-throttle';
export const STRICT_THROTTLE_DIVISOR = 10;

/** The tighter limit for expensive / stateful public routes. */
export const StrictThrottle = () => SetMetadata(STRICT_THROTTLE_METADATA, true);

/**
 * Review 8 Z12(a): the strict limit for the requests of a route that do the
 * expensive / stateful part only (`GET orders/collection-offer?force=true`
 * writes a state-store key and re-checks offers on chain; without `force` it
 * is a cached read).
 */
export const STRICT_THROTTLE_WHEN_METADATA = 'strict-throttle-when';
export const StrictThrottleWhen = (when: (request: Record<string, any>) => boolean) =>
  SetMetadata(STRICT_THROTTLE_WHEN_METADATA, when);

/** The strict limit for a global limit (at least 1). */
export const strictLimit = (globalLimit: number) =>
  Math.max(1, Math.floor(globalLimit / STRICT_THROTTLE_DIVISOR));

@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  /**
   * `req.ip`, or the visitor address the frontend server forwarded with the
   * shared SSR_FORWARD_SECRET (decision of 2026-12-08, ssr-visitor.ts).
   */
  protected getTracker(req: Record<string, any>): string {
    return throttleTracker(req, env.ssrForwardSecret());
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const strict = this.reflector.getAllAndOverride<boolean>(
      STRICT_THROTTLE_METADATA,
      [context.getHandler(), context.getClass()],
    );
    const when = this.reflector.getAllAndOverride<((request: Record<string, any>) => boolean) | undefined>(
      STRICT_THROTTLE_WHEN_METADATA,
      [context.getHandler(), context.getClass()],
    );
    if (!strict && !(when && when(context.switchToHttp().getRequest()))) {
      return super.canActivate(context);
    }
    return this.handleRequest(
      context,
      strictLimit(Number(this.options.limit)),
      Number(this.options.ttl),
    );
  }
}

/** Express `trust proxy` for the API (THROTTLER_TRUST_PROXY, see env.ts). */
export const trustProxySetting = () => env.trustProxy();
