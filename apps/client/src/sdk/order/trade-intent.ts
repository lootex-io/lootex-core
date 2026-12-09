import { parseUnits } from 'viem';
import { fulfillerAmountsFor } from './order-shape';
import {
  type FeePolicy,
  OrderShapeError,
  assertOfferFeesWithinPolicy,
  getFulfillerSummary,
  getOrderShape,
  policyFeeDue,
  unitsOf,
} from './shape-check';
import type { LootexOrder } from './types';

/**
 * What the component the user clicked showed (review 4, U11 / B7): the NFT
 * and the per-unit price on the card, cart line, price box or table row —
 * carried into the modal so that the order fetched afterwards is compared
 * with what was clicked, not with itself. `unitPrice` is the decimal the
 * component rendered (for a listing: what one unit costs; for an offer: the
 * gross amount offered for one unit), in `currencySymbol`.
 */
export type ShownTrade = {
  /** the order the clicked element named, when it named one */
  orderHash?: string;
  /** the NFT contract shown; absent when the element showed no NFT (a collection offer) */
  contract?: string;
  /** the token id shown */
  tokenId?: string | bigint;
  unitPrice: string | number;
  currencySymbol: string;
};

/** The shown price of a line, as a decimal string and symbol. */
export type ShownPrice = Pick<ShownTrade, 'unitPrice' | 'currencySymbol'>;

/**
 * What the UI told the user one order line trades (review 3, B5 / T7): the
 * NFT it shows, the units, the currency and the amounts the user pays and
 * receives. The modals hand one intent per order to `buyListings` /
 * `acceptOffers`; the SDK compares it with what the order's own Seaport
 * parameters move (its checked shape) before anything is built, so a
 * mislinked or substituted order-book answer — another contract's token of
 * the same number, another quantity, another currency, another price — can
 * not reach the wallet under the picture the user saw.
 */
export type TradeIntent = {
  /** the order this line is for */
  orderHash: string;
  /** the NFT contract the UI shows */
  contract: string;
  /**
   * the token id the UI shows: for a collection offer, the token the user
   * picked to hand over (the order's `considerationCriteria`)
   */
  tokenId: string | bigint;
  /** NFT units the UI says are bought / sold */
  units: bigint;
  /** currency the UI shows (the zero address for the native currency) */
  currency: string;
  /** currency the UI says the user hands over (listing: the price; offer: the fees) */
  pays: bigint;
  /** currency the UI says the user receives (offer: the offered amount) */
  receives: bigint;
  /**
   * the per-unit price the user was shown for this line (where they clicked,
   * or the new price they accepted in the modal); compared with the order's
   * checked per-unit price at display precision (`priceDifference`)
   */
  shown?: ShownPrice;
};

export class TradeIntentError extends OrderShapeError {}

const UINT = /^(0|[1-9][0-9]*)$/;
const asId = (value: unknown): bigint | undefined => {
  if (typeof value === 'bigint') return value >= 0n ? value : undefined;
  if (typeof value === 'string' && UINT.test(value)) return BigInt(value);
  return undefined;
};

/**
 * Prices shown by lists come from the order book's float column (`real`,
 * decisions: known limitation), so a shown price is compared with the exact
 * checked price at this relative precision; anything further apart is a
 * different price.
 */
export const SHOWN_PRICE_PRECISION = 1_000_000n;

const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/**
 * A shown price as base units of a currency with `decimals`; undefined if
 * unreadable. A number (or a string in exponent form, "1e-7", as a float
 * prints) is a float from the order book: rounded to the currency's
 * decimals. A plain decimal string is taken digit by digit, and more
 * fraction digits than the currency has is not a price it can charge.
 */
const shownUnits = (value: string | number, decimals: number) => {
  const text = `${value}`.trim();
  if (typeof value === 'string' && DECIMAL.test(text)) {
    const [whole, fraction = ''] = text.split('.');
    if (fraction.replace(/0+$/, '').length > decimals) return undefined;
    return parseUnits(`${whole}.${fraction || '0'}`, decimals);
  }
  const float = typeof value === 'number' ? value : Number(text);
  if (text === '' || !Number.isFinite(float) || float < 0) return undefined;
  return parseUnits(
    float.toLocaleString('en-US', {
      useGrouping: false,
      maximumFractionDigits: Math.min(decimals, 20),
    }),
    decimals,
  );
};

/**
 * The checked per-unit price of an order line — what one unit costs the
 * buyer of a listing, or what one unit is offered by an offer (gross, the
 * price the lists show) — in the currency the order is paid in. What the
 * seller NETS is `priceDifference(...).checked.net` (X4).
 */
export const checkedUnitPrice = (order: LootexOrder) => {
  const summary = getFulfillerSummary(order);
  const total = summary.kind === 'listing' ? summary.pays : summary.receives;
  return {
    amount: total / summary.units,
    currency: summary.currency,
  };
};

/**
 * How the checked per-unit price of `order` differs from the price the user
 * was shown: undefined when it is the same (same currency symbol, amounts
 * equal at `SHOWN_PRICE_PRECISION`), otherwise the shown and the checked
 * price, for the modal to show both. Throws (like the shape check) for an
 * order whose shape is refused — and, when `policy` is given, for an offer
 * whose fees exceed it (review 6, X4).
 *
 * `needsAcceptance` (review 5 default, refined by review 6 X4): false only
 * for a change in the user's favour in the same currency symbol (a different
 * symbol ALWAYS needs acceptance, product default):
 *   listing  the buyer's total outflow per unit (the price paid, fees
 *            included) is LOWER than shown;
 *   offer    the gross offered is higher AND what the seller NETS per unit
 *            (the offer minus the fee items the order carries) is higher than
 *            the net the fee policy leaves of the shown price. Without a
 *            policy nothing can be judged: every change needs acceptance.
 * `checked.net` / `shown.net` are those per-unit amounts in base units (for
 * a listing: the outflow; `shown.net` undefined when it can not be read) —
 * the modal's banner states them. Either way the modal hands the SDK the
 * price it showed, and `assertTradeIntents` still refuses any other.
 */
export const priceDifference = (
  order: LootexOrder,
  shown: ShownPrice,
  policy?: FeePolicy,
) => {
  if (policy) assertOfferFeesWithinPolicy(order, policy);
  const checked = checkedUnitPrice(order);
  const summary = getFulfillerSummary(order);
  const kind = summary.kind;
  const checkedNet =
    kind === 'listing'
      ? summary.pays / summary.units
      : (summary.receives - summary.pays) / summary.units;
  const amount = sameSymbol(shown, checked.currency.symbol)
    ? shownUnits(shown.unitPrice, checked.currency.decimals)
    : undefined;
  const shownNet =
    amount === undefined
      ? undefined
      : kind === 'listing'
        ? amount
        : policy
          ? amount -
            policyFeeDue(policy, {
              nftContract: getOrderShape(order).nft.token,
              offerer: `${order.offerer}`,
              price: amount,
              quantity: 1n,
            })
          : undefined;
  const difference = (needsAcceptance: boolean) => ({
    shown: {
      price: `${shown.unitPrice}`,
      symbol: shown.currencySymbol,
      net: shownNet,
    },
    checked: {
      amount: checked.amount,
      net: checkedNet,
      symbol: checked.currency.symbol ?? '',
      decimals: checked.currency.decimals,
    },
    needsAcceptance,
  });
  if (!sameSymbol(shown, checked.currency.symbol)) return difference(true);
  if (amount === undefined) return difference(true);
  const delta =
    amount > checked.amount ? amount - checked.amount : checked.amount - amount;
  const larger = amount > checked.amount ? amount : checked.amount;
  if (delta * SHOWN_PRICE_PRECISION <= larger) return undefined;
  // in the user's favour: the buyer pays less, the seller nets more
  const favourable =
    kind === 'listing'
      ? checkedNet < amount
      : checked.amount > amount && shownNet !== undefined && checkedNet > shownNet;
  return difference(!favourable);
};

const sameSymbol = (shown: ShownPrice, symbol: string | undefined) =>
  `${shown.currencySymbol}`.trim().toLowerCase() === `${symbol}`.toLowerCase();

/**
 * Whether `order` is for the NFT the user clicked: the contract and token id
 * the checked shape moves (for a collection offer, the contract only — the
 * token is the one picked in the modal). An absent contract/token id in
 * `shown` (nothing was pictured) is not checked here.
 */
export const isShownAsset = (
  order: LootexOrder,
  shown: Pick<ShownTrade, 'contract' | 'tokenId' | 'orderHash'>,
) => {
  if (
    shown.orderHash !== undefined &&
    `${shown.orderHash}`.toLowerCase() !== `${order.hash}`.toLowerCase()
  ) {
    return false;
  }
  const shape = getOrderShape(order);
  if (
    shown.contract !== undefined &&
    `${shown.contract}`.toLowerCase() !== shape.nft.token
  ) {
    return false;
  }
  if (shown.tokenId !== undefined && shape.kind !== 'collection-offer') {
    const id = asId(shown.tokenId);
    if (id === undefined || id !== BigInt(shape.nft.identifier)) return false;
  }
  return true;
};


/**
 * Throws `TradeIntentError` unless, for every order (same position, same
 * hash), the intent names exactly what the order moves for the units being
 * filled: the NFT contract and token id, the units, the currency and the
 * amounts paid and received.
 */
export const assertTradeIntents = (
  orders: readonly LootexOrder[],
  intents: readonly TradeIntent[] | undefined,
  /**
   * `callerAsset` (accept path, review 6 X6): every intent must name the
   * contract and token id the CALLER shows — refused when either is missing,
   * before anything is compared
   */
  { callerAsset = false }: { callerAsset?: boolean } = {},
) => {
  if (!intents || intents.length !== orders.length) {
    throw new TradeIntentError(
      `Refusing: ${orders.length} order(s) but ${intents?.length ?? 0} described to the user`,
    );
  }
  orders.forEach((order, index) => {
    const intent = intents[index];
    const fail = (what: string): never => {
      throw new TradeIntentError(
        `Refusing order ${order.hash}: ${what} — not what is shown. Reload and review again.`,
      );
    };
    if (`${intent.orderHash}`.toLowerCase() !== `${order.hash}`.toLowerCase()) {
      fail(`it is shown as order ${intent.orderHash}`);
    }
    if (
      callerAsset &&
      (!intent.contract ||
        intent.tokenId === undefined ||
        intent.tokenId === null ||
        `${intent.tokenId}` === '')
    ) {
      fail('an offer is accepted only for the asset the caller shows, and none was given');
    }
    const shape = getOrderShape(order);
    const units = unitsOf(order, shape);
    if (`${intent.contract}`.toLowerCase() !== shape.nft.token) {
      fail(
        `it trades a token of ${shape.nft.token}, shown as ${intent.contract}`,
      );
    }
    const shownId = asId(intent.tokenId);
    let movedId: bigint | undefined;
    if (shape.kind === 'collection-offer') {
      const criteria = order.considerationCriteria ?? [];
      if (criteria.length !== 1)
        fail('a collection offer must name exactly one token to hand over');
      movedId = asId(`${criteria[0].identifier}`);
    } else {
      movedId = BigInt(shape.nft.identifier);
    }
    if (shownId === undefined || movedId === undefined || shownId !== movedId) {
      fail(`it trades token #${movedId ?? '?'}, shown as #${intent.tokenId}`);
    }
    if (intent.units !== units) {
      fail(`it fills ${units} unit(s), shown as ${intent.units}`);
    }
    if (`${intent.currency}`.toLowerCase() !== shape.currency.token) {
      fail(
        `it is paid in ${shape.currency.token}, shown as ${intent.currency}`,
      );
    }
    const { pays, receives } = fulfillerAmountsFor(shape, units);
    if (intent.pays !== pays)
      fail(`you would hand over ${pays}, shown as ${intent.pays}`);
    if (intent.receives !== receives) {
      fail(`you would receive ${receives}, shown as ${intent.receives}`);
    }
    if (intent.shown) {
      const difference = priceDifference(
        { ...order, unitsToFill: units },
        intent.shown,
      );
      if (difference) {
        fail(
          `one unit is priced ${difference.checked.amount} (base units of ${difference.checked.symbol}), shown as ${difference.shown.price} ${difference.shown.symbol}`,
        );
      }
    }
  });
};
