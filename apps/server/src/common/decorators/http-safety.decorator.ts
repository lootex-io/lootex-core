import { SetMetadata } from '@nestjs/common';

/**
 * What a GET handler does besides reading (second review S5). Every `@Get`
 * handler carries exactly one of these; `public-endpoints.spec.ts` fails
 * otherwise, and fails when a `@ReadOnly()` handler calls a write-capable
 * method (see that test). A handler that acts on a user's behalf or changes
 * state a user owns is not a GET at all: make it POST / PUT / DELETE.
 * See verification/public-endpoints.md, "GET handlers".
 */
export const HTTP_SAFETY_METADATA = 'http-safety';

/**
 * What a `@Refreshes` handler may write, enforced at runtime by the read-only
 * guard (common/read-only/, READ_ONLY_GUARD) during the request and the
 * background work it starts (third review T3):
 *   tables     Postgres tables it may INSERT / UPDATE / DELETE rows of
 *   redisKeys  Redis keys it may write besides cache population (e.g. a lock,
 *              a bull queue's keys `LootexQueue:<queue>:`)
 *   maxRows    at most this many rows written per request (rows reported by
 *              Postgres; a statement whose count is unknown counts as 1)
 * Cache population (CacheService.setCache of a key with a TTL) is allowed
 * to every GET and need not be declared.
 */
export type RefreshWrites = {
  tables: readonly string[];
  redisKeys?: readonly RegExp[];
  maxRows: number;
};

export type HttpSafety =
  | { kind: 'read-only' }
  | { kind: 'refreshes'; what: string; writes?: RefreshWrites };

/** The handler reads only (caching of its own response aside). */
export const ReadOnly = () =>
  SetMetadata<string, HttpSafety>(HTTP_SAFETY_METADATA, { kind: 'read-only' });

/**
 * The handler may recompute derived state from the chain or the database
 * (a cache entry, a best-offer pointer, an order's status read from Seaport,
 * an asset imported from an importable contract): the same request repeated
 * gives the same result, it acts on nobody's behalf, and a forged cross-site
 * request can make it do nothing the server would not do on its own.
 * `what` says which state, for the reader; `writes` bounds it for the
 * runtime guard. Without `writes` the handler may write nothing but cache
 * entries (public-endpoints.spec.ts requires `writes` on every @Refreshes).
 */
export const Refreshes = (what: string, writes?: RefreshWrites) =>
  SetMetadata<string, HttpSafety>(HTTP_SAFETY_METADATA, {
    kind: 'refreshes',
    what,
    ...(writes ? { writes } : {}),
  });
