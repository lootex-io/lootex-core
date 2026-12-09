# W2 handoff (Y1) - edits in files W2 does not own

Not applied, not run by W2. Apply each in full or not at all; each lists what
else must change with it.

## H1 (needed) `apps/server/src/core/order-state/order-state.service.ts`: best-order cache invalidations go to the cache store

The best listing / best offer / best collection offer per collection are now
cached in the cache store (`OrderDao` reads and writes them through
`ResponseCacheService`). The three `delCache` calls in `refreshDerived` /
`refreshBestCollectionOffer` still delete in the STATE store, i.e. nothing:
until H1 is applied a changed best order is served stale for up to the
cache TTL (60 s best listing / offer, BEST_COLLECTION_OFFER_CACHE_SECONDS for
the collection offer). Apply:

1. import:
   ```ts
   import { ResponseCacheService } from '@/common/cache/response-cache.service';
   ```
2. constructor, after `@Optional() private readonly pollerDeadLetterDao?: PollerDeadLetterDao,`:
   ```ts
    // review 7, Y1: the best-order caches live in the cache store; absent in
    // unit tests that build the service by hand (no invalidation needed)
    @Optional() private readonly responseCache?: ResponseCacheService,
   ```
3. replace (≈ lines 338-339)
   ```ts
      await this.cacheService.delCache(`${COLLECTION_BEST_LISTING_KEY}:${key}`);
      await this.cacheService.delCache(`${COLLECTION_BEST_OFFER_KEY}:${key}`);
   ```
   with
   ```ts
      // review 7, Y1: cached in the cache store (OrderDao); best effort there
      await this.responseCache?.delCache(`${COLLECTION_BEST_LISTING_KEY}:${key}`);
      await this.responseCache?.delCache(`${COLLECTION_BEST_OFFER_KEY}:${key}`);
   ```
4. replace (≈ line 375)
   ```ts
      await this.cacheService.delCache(`collection:best:collection_offer:${slug}`);
   ```
   with
   ```ts
      await this.responseCache?.delCache(`collection:best:collection_offer:${slug}`);
   ```
   (`cacheService` stays: `revalidateThrottled` uses `setIfAbsent`, a state lock.)

With it, `apps/server/src/public-endpoints.spec.ts` `REFRESH_DELETES` must
change its first entry (the static check then sees the delete through the
cache store's client):
```ts
      {
        via: 'ResponseCacheService.delCache',
        call: 'this.client.del',
        why: 'OrderStateService.refreshDerived drops the collection best-listing / best-offer cache entries (cache store, review 7 Y1) after a revalidation changed an order',
      },
```
Then run: `NODE_ENV=test npx jest src/public-endpoints.spec.ts src/test-support src/common/cache src/core/order-state` and the
order-state / best-collection-offer dbtests. Behaviour when the cache store
is down: the delete is dropped (logged once a minute); the stale entry
expires on its TTL (≤ 60 s for best listing / offer). Before Y1 a failed
delete in the state store was swallowed the same way.

## H2 (needed for the "state store holds only classified state" guard to stay honest) `apps/server/src/api/v3/order/order.service.ts`: order-history count per request -> cache store

`getOrderHistory` caches the slow count under `req:getOrderHistory:<md5 of the
request>:count` for 1 h: one key per distinct request, i.e. request input,
derived - it belongs in the cache store. Apply:

1. import `ResponseCacheService` from `@/common/cache/response-cache.service`.
2. constructor: add as the LAST parameter
   ```ts
    // review 7, Y1: counts per request are cached answers (cache store);
    // absent in unit tests that build the service by hand (= cache off)
    private readonly responseCache?: ResponseCacheService,
   ```
3. ≈ line 2304: `await this.cacheService.getCache<number>(requestCountKey);` ->
   `await this.responseCache?.getCache<number>(requestCountKey);`
4. ≈ line 2377: `this.cacheService.setCache<number>(` -> `this.responseCache?.setCache<number>(`
   (the `.then(...)` returns the promise of a boolean instead of the value;
   nothing reads it - check before applying).
5. delete the line
   `'api/v3/order/order.service.ts': 'order-history count per request (HANDOFF to the cache store, notes/W2-handoff.md H2)',`
   from `STATE_SITES` in `apps/server/src/common/cache/redis-roles.y1.spec.ts`
   (the guard fails on a stale entry otherwise - that is intended).

Until H2: the count keys stay in the state store (≤ 1 per distinct history
query per hour, a number each; bounded by the throttler per client address).

## H3 (info) evidence / change note

Red / green files: `red/Y1-*.txt`. The e2e red ran the as-found compiled
server (the normal `conch` stack's `server_dist` volume, copied READ-ONLY into
the W2 e2e stack's dist volume; the normal stack itself was not touched).
