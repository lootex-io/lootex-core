import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { CacheService } from './cache.service';

/**
 * Review 7, Y1, upgrade step: before the split, `@CacheOrQueue` stored its
 * answers (asset and collection info, explore pages; 24 h TTL, one key per
 * distinct argument set - the growth Y1 found) in the state store. After an
 * upgrade those keys would sit in the `noeviction` store for up to a day
 * next to the locks and challenges. At every start of the API they are
 * deleted from the state store (SCAN `CacheOrQueue:*`, never a refresh lock
 * `...:lock`); the answers are cached again in the cache store on the next
 * request. Idempotent (after the first start there is nothing to delete),
 * best effort (a failure is logged, the API starts anyway), safe with two
 * replicas (DEL of a deleted key is a no-op). Other cached answers of the
 * old layout (`@Cacheable`, at most 1 h; best-order caches, 60 s) expire on
 * their own TTL.
 */
export const LEGACY_ANSWER_PATTERN = 'CacheOrQueue:*';

type ScanClient = {
  scan(cursor: string, ...args: (string | number)[]): Promise<[string, string[]]>;
  del(...keys: string[]): Promise<number>;
};

export const purgeLegacyCachedAnswers = async (
  client: ScanClient | undefined,
  logger: Pick<Logger, 'log' | 'warn'>,
): Promise<number> => {
  if (!client) return 0;
  let deleted = 0;
  try {
    let cursor = '0';
    do {
      const [next, keys] = await client.scan(cursor, 'MATCH', LEGACY_ANSWER_PATTERN, 'COUNT', 1000);
      cursor = next;
      const answers = keys.filter((key) => !key.endsWith(':lock'));
      if (answers.length) deleted += await client.del(...answers);
    } while (cursor !== '0');
    if (deleted > 0) {
      logger.log(
        `upgrade: ${deleted} cached answer(s) of the old single-Redis layout deleted from the state store (they are cached in redis-cache from now on)`,
      );
    }
  } catch (error) {
    logger.warn(
      `upgrade: cached answers of the old layout not deleted from the state store now (${(error as Error)?.message ?? error}); they expire within 24 h`,
    );
  }
  return deleted;
};

@Injectable()
export class LegacyCachePurge implements OnApplicationBootstrap {
  private readonly logger = new Logger('RedisRoles');

  constructor(private readonly cacheService: CacheService) {}

  onApplicationBootstrap() {
    // in the background: the API does not wait for it
    // never rejects (it logs its own failure); the catch is belt and braces
    purgeLegacyCachedAnswers(this.cacheService.redisClient() as ScanClient | undefined, this.logger).catch(
      () => undefined,
    );
  }
}
