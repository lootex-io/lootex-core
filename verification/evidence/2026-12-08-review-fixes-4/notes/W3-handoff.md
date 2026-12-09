# W3 handoff requests (U4 / B3 guard hits in files W3 does not own)

The guard `apps/server/src/core/dao/offerable-order.spec.ts` (test
"no query of seaport_order filters by state by hand") is RED until these are
applied. Each fix: import from `@/core/dao/offerable-order` and drop the
hand-written status / is_fillable / end_time / shape_failing conditions.
Re-run: `pnpm --filter @lootex-core/server test -- offerable-order.spec`.

Definitions (stable names): `OFFERABLE_SO_SQL` (alias `so`),
`OFFERABLE_TABLE_SQL`, `OFFERABLE_MODEL_SQL` (Sequelize default alias
`"SeaportOrder"`), `offerableSql(alias)` (any alias), and
`offerableWhere(extra, alias = 'SeaportOrder')` (Sequelize where = extra AND
offerable; for a nested include pass the include path alias, e.g.
`'SOA->SeaportOrder'`; for a top-level include its `as`).
Offerable = `status = 'active' AND end_time > EXTRACT(EPOCH FROM now()) AND shape_failing = false`.

## W2 — apps/server/src/api/v3/order/order.service.ts

1. `getOrder` (~1497): `const orderWhereCondition = { isFillable: true };`
   and later (~1595) `orderWhereCondition['isFillable'] = options.isFillable`
   plus the T17 block that adds `endTime > now` and
   `literal(NOT_SHAPE_FAILING_MODEL_SQL)` when isFillable.
   Change: keep a local boolean `fillable = options.isFillable ?? true`
   (`isFulfilled` sets it false as today); do not put `isFillable` in the
   where; at the end `where = fillable ? offerableWhere(orderWhereCondition) : orderWhereCondition`
   (and `fillable === false` explicitly → `{ ...where, status: { [Op.ne]: 'active' } }`
   if that filter is still wanted — then add an EXEMPT entry with the reason
   in offerable-order.spec.ts, or ask W3). The candidate block (~1660,
   `const { isFillable: _, ...candidateWhere }`) keys on the same boolean.
   Why: U4 — one definition; the hand-written variant compared end_time with
   the JS clock and duplicated the shape mark.
   Test: existing order.service tests + the guard.
2. `getCollectionCurrentOffer` (~1785) and `getCollectionCurrentListing`
   (~1806): `where: { chainId, category, isFillable: true, [Op.and]: [literal(NOT_SHAPE_FAILING_MODEL_SQL)] }`
   with an include on `SeaportOrderAsset.token = ethers.utils.getAddress(…)`.
   Change: replace both with `CollectionDao.offerableOrderCounts(contractAddress, chainId)`
   (new in core/dao/collection-dao.ts, returns `{ offers, listings }`: one
   COUNT … FILTER statement, offerable, token compared lowercase — U13: the
   checksummed `token =` missed lowercase-stored rows, and `count` with a
   hasMany include counted joined rows). If OrderService cannot take
   CollectionDao, use `offerableWhere({ chainId, category })` and a
   `lower(convert_from(token,'utf8')) = :lower` literal.

## W2 — apps/server/src/core/dao/order-dao.ts

3. best collection offer `findBest` (~510): `so.status = 'active' AND ${NOT_SHAPE_FAILING_SQL} AND so.is_fillable = true AND so.end_time > :now`
   → `${OFFERABLE_SO_SQL}` (drop `now` from replacements if unused).

## W2 — apps/server/src/tasks/order-sync/order.sync.service.ts

4. `_checkExtraOrder` (~64): `deadSql = (so.status <> 'active' OR so.end_time <= :now OR so.shape_failing)`
   → ``const deadSql = `NOT ${OFFERABLE_SO_SQL}`;`` (columns are NOT NULL, so
   NOT(a AND b AND c) is exactly the complement). Same semantics, one
   definition.

## W7 — apps/server/src/core/order-state/order-state.service.ts

5. `refreshBestCollectionOffer` (~260): the sub-select's
   `so.status = 'active' AND ${NOT_SHAPE_FAILING_SQL} AND so.end_time > :now`
   → `${OFFERABLE_SO_SQL}` (import from `@/core/dao/offerable-order`). This is
   a derived read (the stored best collection offer), not a transition.
   Already exempt (no change needed): `status IN (:sources)` (counter
   increment), `status = :current` (optimistic write), `so.status IN ('active','unfunded')`
   (T9 open listings of an asset), `SET shape_failing` (markShapeFailing),
   `is_fillable = :isFillable` (the writer).

## Entity mapping (owner of apps/server/src/model/entities, W4?)

6. Optional: `SeaportOrder` does not map `shape_failing`. Not needed by the
   offerable fragments (they are literal SQL), but mapping it as
   `@Column({ field: 'shape_failing' }) shapeFailing: boolean` (read-only by
   convention, written only by OrderStateService.markShapeFailing) lets the
   API show it. If mapped, the guard reports any `shapeFailing:` where-key
   outside offerable-order.ts.

STATUS at W3's last run: items 1–5 were already applied by their owners
(order.service.ts, order-dao.ts, order.sync.service.ts and
order-state.service.ts import from `@/core/dao/offerable-order`); the guard
is green (`offerable-order.spec.ts`, 4/4). The remaining exemptions in
order.service.ts (create payload, `isFulfilled` → FILLED, open-orders lists)
are listed with reasons in the spec's EXEMPT table.

## Coordinator (owner of api/v3/contract and api/v3/trait not in W3's list) — U6

7. `api/v3/contract/contract.service.ts` (~395-452, POST
   `assets/:chain/:contract/sync` background import): asset rows are built
   from `onchainNft.metadata` without bounds (`asset.name`, `description`,
   `imageUrl`, `traits = metadata.attributes` raw) and bulk-created; then
   `this.traitService.normalizeTraits` / `updateAssetsTraits`
   (`api/v3/trait/trait.service.ts` ~41, ~688: a second copy of
   TraitDao's code, without the U6 cap, and `JSON.stringify(assets)` of all
   traits into a debug log — the baseline TraitDao crashed with
   `RangeError: Invalid string length` on 250k attributes there).
   Change: build the columns with `boundedAssetMetadata(onchainNft.metadata, onchainNft.tokenUri)`
   (`core/dao/metadata-limits.ts`), store `traits` as
   `traitDao.normalizeTraits(metadata.attributes)`; make
   `TraitService.normalizeTraits` / `updateAssetsTraits` delegate to
   `TraitDao` (bounded) or delete them. Test: `core/dao/metadata-limits.spec.ts`
   pattern with 250k attributes through ContractService's import.

## NFT poller owner — U5 (optional)

8. `microservice/event-poller-nft-transfer/event-poller-nft-transfer.service.ts`
   ~957 (range sync) calls `assetDao.syncAssetOnChain(…, { rpcEnd, syncOwnerShip: false })`
   without `rethrowTransient`, so since U5 its metadata failures no longer
   count towards the 24 h collection suspension (only trusted callers count;
   default = `rethrowTransient === true`). If the operator wants the range
   sync to count, pass `countFailures: true` there.

## Order-shape owner

9. `core/order-shape/order-shape-sweep.service.dbtest.ts` ~27/~417 still
   imports `NOT_SHAPE_FAILING_SQL`; use `OFFERABLE_SO_SQL` (minus the
   end-time if the test needs it) so `core/order-state/shape-failing.ts` can
   be deleted (W3 owns it; it has no production importer left).

Original note: after 1–5 the guard should be green; when the last `NOT_SHAPE_FAILING_*`
import is gone, `core/order-state/shape-failing.ts` can be deleted (W3 owns
it; tell W3 / coordinator).
