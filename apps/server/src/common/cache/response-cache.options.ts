import { Logger } from '@nestjs/common';
import { ResponseCacheOptions } from './response-cache.service';

/**
 * Review 7, Y1: the cache store's connection from the configuration
 * (REDIS_CACHE_HOST / REDIS_CACHE_PORT; the password is REDIS_PASSWORD, one
 * Redis password for both roles). Empty host: the response cache is off.
 *
 * The cache store must not be the state store: an allkeys-lru cache in the
 * state store would evict locks and sign-in challenges, and a noeviction
 * state store filled by cached answers is exactly what review 7 Y1 found.
 * A configuration that points both at the same host and port turns the
 * response cache off (logged at error level) rather than share the instance.
 */
export const responseCacheOptionsFrom = (
  get: (key: string) => string | undefined,
  logger: Pick<Logger, 'error'> = new Logger('ResponseCache'),
): ResponseCacheOptions => {
  const host = `${get('REDIS_CACHE_HOST') ?? ''}`.trim();
  const port = Number(get('REDIS_CACHE_PORT')) || 6379;
  if (!host) return {};
  const stateHost = `${get('REDIS_HOST') ?? ''}`.trim();
  const statePort = Number(get('REDIS_PORT')) || 6379;
  if (host.toLowerCase() === stateHost.toLowerCase() && port === statePort) {
    logger.error(
      `REDIS_CACHE_HOST:REDIS_CACHE_PORT (${host}:${port}) is the state store (REDIS_HOST:REDIS_PORT): the response cache is OFF. Run a second Redis for the cache (compose service redis-cache) and point REDIS_CACHE_* at it.`,
    );
    return {};
  }
  return { host, port, password: get('REDIS_PASSWORD') || undefined };
};
