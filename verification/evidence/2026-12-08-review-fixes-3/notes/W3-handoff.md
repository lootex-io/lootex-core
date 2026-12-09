# W3 handoff: requests for files W3 does not own

## H1 — DONE (W4 added `CacheService.redisClient()`, run-exclusive.ts uses it)

(original request kept for the record)

`common/utils/run-exclusive.ts` reaches the ioredis client through
`(cache as any).cacheManager.store.getClient()` (the same thing the private
`CacheService.redis` getter does). Please make it official so that the cast
can go:

```ts
// CacheService
/** The Redis client behind the cache store, or undefined (in-memory store). */
redisClient(): unknown {
  return (this.cacheManager as any).store?.getClient?.();
}
```

and then in `run-exclusive.ts` `jobLocksOf` W3 (or the coordinator) changes
`(source as { cacheManager?: any })?.cacheManager?.store?.getClient?.()` to
`(source as CacheService).redisClient?.()`. Nothing breaks meanwhile.
`CacheService.setIfAbsent` is no longer used by runExclusive (grep before deleting it).

## H2 (coordinator): the migration must ship with the poller code

`db/migrations/202612080030_poller_range_read.sql` creates `poller_range_read`.
Both pollers write it on every saved range: without the table every round
fails (logged as `poll failed: relation "poller_range_read" does not exist`)
and the pollers stop moving. `e2e/run.sh rebuild` runs `migrate` first, so the
normal rebuild is enough; a production deploy must run goose before starting
the new poller images (README operator note below).

## H3 (coordinator): `.env.example` — no new variable

No new env var. `EVENT_POLLER_CONFIRMATIONS` gains a second meaning; proposed
comment text for `apps/server/configs/.env.example` next to it:

```
# EVENT_POLLER_CONFIRMATIONS (default 5): blocks the pollers stay behind the
# head, AND how much deeper a block range must be before it is read a second
# time; only a range whose second read gives the same logs is final
# (poller_range_read). Must be larger than the lag of the slowest node behind
# the RPC endpoint.
```

## H4 (W2, order DTO / order-shape / order-state.service.ts cancelAllOf): T8 semantics

See notes/W3.md, section T8 "What the code must implement".

## H5 (coordinator, README "Operator notes")

```
### Range finality of the pollers (poller_range_read)

A poller applies a block range as soon as it has read it once
(`last_polled_block` = read checkpoint) and records the answer in
`poller_range_read`. Once the range is EVENT_POLLER_CONFIRMATIONS blocks
deeper it is read again; same logs -> the row is deleted (final), other logs
-> the read checkpoint goes back to the start of that range, the range is read
and applied again, and an ERROR "answered N ... on the second read" is logged.
Final checkpoint of a poller:

  SELECT p.chain_id, coalesce(min(r.from_block) - 1, p.last_polled_block) AS final_block
    FROM poller_progress p
    LEFT JOIN poller_range_read r
      ON r.poller = 'seaport' AND r.scope = p.chain_id::text AND r.from_block <= p.last_polled_block
   GROUP BY p.chain_id, p.last_polled_block;

(NFT poller: poller_progress_project / poller = 'nft-transfer', scope = project_name.)
Repeated "STALLED ... finality" errors: the second read keeps failing; the
read checkpoint goes on, the final one waits. Do not delete rows of
poller_range_read by hand: a missing row counts as final.

### Job locks

Every @Cron / setInterval job takes `job-lock:<name>` in Redis with a random
owner token, renewed every third of its TTL. A run whose lock was lost logs
`job lock lost while running` and stops at its next check. A lock of a crashed
replica disappears after its TTL (at most 30 min, the weekly/monthly view refresh).
```
