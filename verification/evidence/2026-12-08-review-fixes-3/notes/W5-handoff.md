# W5 handoff — changes needed in files W5 does not own

## W5-H1 (BLOCKING for the whole e2e suite) — `e2e/helpers/harness.ts`, `fulfill`

`Marketplace.buyListings` / `acceptOffers` now REQUIRE `intents` (one `TradeIntent` per order: what the
UI shows; B5/T7). The harness calls them without, so every e2e buy/accept now throws
`TradeIntentError: Refusing: N order(s) but 0 described to the user`. Pass what the modals pass
(the asset the order book links, the picked token of a collection offer, the units and the amounts).
The builder must not throw itself: a broken order has to reach the SDK, which throws the real error
(scenario 16 expects `/shape|refus/`, `/units/`).

```ts
// imports
import { getFulfillerSummary, getOrderShape } from '@/sdk/order/shape-check';
import type { TradeIntent } from '@/sdk/order/trade-intent';

/** What the purchase / accept-offer modals show for each order (B5): the SDK compares it with the order. */
const intentsOf = (orders: LootexOrder[]): TradeIntent[] =>
  orders.map((order) => {
    try {
      const summary = getFulfillerSummary(order);
      const shape = getOrderShape(order);
      const asset = order.assets?.[0];
      return {
        orderHash: order.hash,
        contract: asset?.contractAddress ?? shape.nft.token,
        tokenId:
          shape.kind === 'collection-offer'
            ? `${order.considerationCriteria?.[0]?.identifier ?? ''}`
            : (asset?.assetTokenId ?? shape.nft.identifier),
        units: summary.units,
        currency: summary.currency.address,
        pays: summary.pays,
        receives: summary.receives,
      };
    } catch {
      // the SDK refuses this order with its own message
      return { orderHash: order.hash, contract: '', tokenId: '', units: 0n, currency: '', pays: 0n, receives: 0n };
    }
  });

// in fulfill(): add `intents: intentsOf(orders)` to BOTH calls
      ? await marketplace.buyListings({ chainId, orders: orders.map(toListingOrder), accountAddress, intents: intentsOf(orders) })
      : await marketplace.acceptOffers({ chainId, orders: orders.map(toOfferOrder), accountAddress, intents: intentsOf(orders) });
```

Also (T13/T14): buying/accepting in WETH and making offers now throw `OpenOffersIncompleteError` when
the maker's open offers can not all be read (order book error, > 5,000 offers). No current scenario
should hit it; if one simulates an order-book outage while trading, pass
`acceptIncompleteOpenOffers: true` there.

## W5-H2 — `apps/server/src/configuration/env.ts` (~72) + `apps/server/src/common/utils/constants.ts` (~63-73): SERVICE_FEE_RATE through `parseFeePercent`

Today `serviceFeeRate = Number(process.env.SERVICE_FEE_RATE)`: "2.555" or "1e-1" pass, and every order is
then refused by the shape check ("the marketplace fee is misconfigured"). Fail at boot instead, and use
the canonical value everywhere (the platform-fee route then serves "2.5", the exact figure the client
builds with):

```ts
// env.ts
serviceFeeRate: (): string => process.env.SERVICE_FEE_RATE ?? '0',

// constants.ts
import { formatFeePercent, parseFeePercent, FEE_PERCENT_MAX_BPS } from 'core/order-shape/fee-percent';
// throws FeePercentError at boot for "2.555", "1e-1", "-0", "abc", > 100
const serviceFeeBps = parseFeePercent(env.serviceFeeRate().trim() || '0');
export const SERVICE_FEE_RATE =
  ETH_ADDRESS_REGEX.test(SERVICE_FEE_ADDRESS) &&
  SERVICE_FEE_ADDRESS !== CONTRACT_ADDRESS_UNKNOWN &&
  serviceFeeBps > 0n &&
  serviceFeeBps < FEE_PERCENT_MAX_BPS
    ? Number(formatFeePercent(serviceFeeBps))
    : 0;
```
`.env.example` text (apps/server/configs/.env.example, next to SERVICE_FEE_RATE):
`# Percent with at most 2 decimals, 0-100 ("2.5" = 2.5 %). Anything else ("2.555", "1e-1") stops the API at start.`

## W5-H3 — `apps/server/src/core/order-shape/order-shape-sweep.service.ts` `shapeOrderFromRow` (~47): check counter and salt (T8)

The shape check now validates `counter` / `salt` when present (canonical uint256 decimal; salt also
`0x` + 64 hex). Stored rows are checked only if the sweep passes them:
```ts
  totalOriginalConsiderationItems: order.totalOriginalConsiderationItems,
  counter: order.counter,
  salt: order.salt,
```
Caveat: a legacy row whose salt was stored in another spelling (shorter hex) would then be reported;
run the dry-run sweep and look before enabling enforcement (open question, not mine to decide).

## W5-H4 — `apps/server/src/api/v3/order/order.dto.ts` (~165, owner of the T8 DTO part)

`counter`: `@Matches(/^(0|[1-9][0-9]{0,77})$/)` instead of `@IsNumberString()`; `salt`:
`@Matches(/^(0x[0-9a-fA-F]{64}|0|[1-9][0-9]{0,77})$/)`. The shape check already refuses both for every
new order (it runs in `assertOrderShape`), the DTO only gives the earlier message.

## W5-H5 — whoever owns the T2 global exception filter

The client recognises a stale-fee refusal by the server's text: a 400 whose message contains
`fee-changed:` (`Order shape not accepted: fee-changed: collection creator fee 5 % is now due to 0x…; …
sign again`). That message is ours (thrown by `assertOrderShape` as `HttpException(…, 400)`), not
upstream text: the filter must keep returning it, or the make-offer / sell modals fall back to a
generic toast and do not send the maker back to re-sign.

## W5-H1 — APPLIED by W5 in wave 2 (coordinator gave ownership of e2e/helpers/harness.ts).

## W5-H6 (wave 2) — docker-compose*.yml (frontend + API services)

Pass `SSR_FORWARD_SECRET` to the frontend container as a RUNTIME environment variable (never a build arg,
never NEXT_PUBLIC_*), and the same value to the API under the name W6 chose. Unset/empty in dev and e2e
(no forwarding). The frontend must sit behind exactly one reverse proxy that appends the peer address to
X-Forwarded-For (or sets X-Real-IP) and must not be reachable directly.
