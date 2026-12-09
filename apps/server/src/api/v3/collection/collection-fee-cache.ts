import type { ResponseCacheService } from '@/common/cache/response-cache.service';

/**
 * Review 8, Z13: the ONE invalidation of the cached answers that carry a
 * collection's fee settings (`isCreatorFee`, `creatorFee`,
 * `creatorFeeAddress`). Asset and collection answers are cached in the
 * response cache for up to 24 h (`@CacheOrQueue`, queues `Asset-Api` /
 * `Collection-Api`); a client builds its orders with the fee it reads there,
 * and the server refuses an order whose fee does not match the stored
 * settings. Every writer of those columns calls this after its write:
 *   - PUT collections/:slug (collection.controller.ts),
 *   - the start-up job that switches off a refused creator fee recipient
 *     (configuration/marketplace-contracts.ts, decision 58) - as found it
 *     did not purge, and the client kept offering the old fee for a day.
 * A static guard (collection-fee-cache.spec.ts) fails when a file writes
 * one of the fee columns without calling it.
 */
export const COLLECTION_FEE_ANSWER_PATTERNS = [
  'CacheOrQueue:Asset-Api:*',
  'CacheOrQueue:Collection-Api:*',
] as const;

export type FeeAnswerCache = Pick<ResponseCacheService, 'delByPattern' | 'healthCheck'> & {
  readonly enabled?: boolean;
};

/**
 * Deletes every cached answer that may carry collection fee settings.
 * `ok`: false when the cache store is configured but did not answer
 * (`delByPattern` is best effort and does not throw): the caller that must
 * not lose the purge (a start-up job) retries; a request handler answers
 * anyway (the entries expire within 24 h).
 */
export const purgeCollectionFeeAnswers = async (
  cache: FeeAnswerCache | undefined,
): Promise<{ deleted: number; ok: boolean }> => {
  if (!cache || cache.enabled === false) return { deleted: 0, ok: true };
  let deleted = 0;
  for (const pattern of COLLECTION_FEE_ANSWER_PATTERNS) {
    deleted += await cache.delByPattern(pattern);
  }
  // a failed SCAN / DEL is logged and swallowed by delByPattern: ask the
  // store whether it answers now
  const ok = typeof cache.healthCheck === 'function' ? await cache.healthCheck() : true;
  return { deleted, ok };
};
