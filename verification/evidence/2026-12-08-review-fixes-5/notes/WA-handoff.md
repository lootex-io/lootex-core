# WA handoff: requests for files WA does not own

## H1 decisions.md (coordinator) - proposed text, all "orchestrator default, NOT yet confirmed by product owner"

Row 40 (refines 37) | A stored order counter ABOVE the maker's on-chain counter |
A lower counter read is re-read at the head of a node, pinned to that block.
If the block's timestamp is at least COUNTER_SETTLE_SECONDS (120 s) after the
order's created_at, the answer is final: the order was stored with a counter
Seaport never had and is INVALIDATED (open -> invalidated). An earlier block
is still "a node behind" (decision 37: retried, never decided). Deterministic
convergence by block time, not by counting reads. A stored counter that is
not a canonical uint256 is invalidated without a chain read. Also checked
once at every start (per maker with counter != 0; aborts above
ORDER_SHAPE_SWEEP_MAX_SHARE). Caveat for the product owner: Seaport would
accept such an order again if the maker incremented to exactly its counter;
it stays closed (decision 2). | order-state.ts decideOpenState /
COUNTER_SETTLE_SECONDS; OrderStateService.revalidate, getCounterAtHead,
invalidateCounterAhead | counter-ahead.review5.spec.ts;
order-state.review5.dbtest.ts; TLA+ OrderLifecycle.ahead*.cfg

Row 41 | One order that can not be re-derived must not stall a poller |
Re-deriving the open listings of a transferred / sold token is a side effect
of the event. Each order is re-derived on its own; a failure is recorded in
poller_dead_letter (poller 'order-revalidate', key = order id), retried by
every Seaport poller round with backoff, STALLED after
EVENT_POLLER_STALL_ALERT_AFTER transient failures, parked after
EVENT_POLLER_MAX_ATTEMPTS deterministic ones, visible in GET
api/v3/orders/event-poller/dead-letters; the event is applied. Only a failure
to apply the event itself (or to record the side failure) holds the poller.
Outside a poller round (API request / GET) a side failure is only logged. |
OrderStateService.revalidateListingsOfAsset / recordRevalidationFailure /
retryFailedRevalidations; common/utils/side-failures.ts; both pollers |
TLA+ PollerProgress.sidestuck*.cfg (S7h, L_SideStuckDoesNotStall)

Row 42 | Orders quarantined by migration 202612080042 (impossible counter / salt) |
Invalidated through OrderStateService at every start (statechart T13c),
idempotent; rows quarantined for other reasons (202612080043) keep their
state and stay hidden: the shape sweep never unmarks a quarantined row. |
OrderStateService.invalidateQuarantinedOrders, markShapeFailing |
order-state.review5.dbtest.ts

## H2 poller-dead-letter-dao.ts (owner: coordinator / whoever owns core/dao/poller-dead-letter-dao.ts)
Add `'order-revalidate'` to `export type PollerName = 'seaport' | 'nft-transfer';`
WA uses `'order-revalidate' as PollerName` (REVALIDATE_DEAD_LETTER in
order-state.service.ts); remove the cast once the union has it. Also the
migration comment of 202612070002 lists the poller values ('seaport',
'nft-transfer'): the docs (README operator notes) should mention
'order-revalidate' (key = order id; re-queue it like any parked event).

## H3 verification/public-endpoints.md (WB) - no change needed now
The GET asset page path no longer writes poller_dead_letter: the record is
made only through the poller round's sink (side-failures.ts); outside a
poller the failure is logged only. public-endpoints.spec green requires the
tree to compile (see H5).

## H4 core/dao/offerable-order.ts (owner?) - optional defence in depth
Add `AND NOT so.legacy_quarantined` to OFFERABLE_SO_SQL (quarantined rows are
already shape_failing and never unmarked; this would make it independent of
the mark).

## H5 README (operator notes)
- dead letters with poller 'order-revalidate' are orders whose listing
  re-derivation failed; the Seaport poller retries them; re-queue parked ones
  as usual.
- at every start the API invalidates quarantined impossible-counter/salt
  orders and open orders whose counter is above their maker's (log lines
  "quarantined orders ..." and "counter check ...").
