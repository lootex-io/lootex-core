import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { env } from '@/configuration/env';

/** Header that carries the operator token. */
export const OPERATOR_TOKEN_HEADER = 'x-operator-token';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Is `presented` the configured operator token? Constant time (both sides are
 * hashed to the same length first). False when no token is configured.
 */
export const isOperatorToken = (
  presented: unknown,
  configured: string | undefined,
): boolean => {
  if (!configured || typeof presented !== 'string' || presented === '') {
    return false;
  }
  return timingSafeEqual(digest(presented), digest(configured));
};

/**
 * Operator-only HTTP views (second review S19: the poller dead letters were
 * public). Without OPERATOR_TOKEN the route does not exist (404); with it,
 * the request must carry the token in `X-Operator-Token` (401 otherwise).
 */
@Injectable()
export class OperatorTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const configured = env.operatorToken();
    if (!configured) {
      throw new NotFoundException();
    }
    const request = context.switchToHttp().getRequest();
    const raw = request?.headers?.[OPERATOR_TOKEN_HEADER];
    const presented = Array.isArray(raw) ? raw[0] : raw;
    if (!isOperatorToken(presented, configured)) {
      throw new UnauthorizedException('operator token required');
    }
    return true;
  }
}
