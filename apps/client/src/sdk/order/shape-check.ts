import { zeroAddress } from 'viem';
import { NATIVE, WETH9 } from '../token/constants';
import type { Token } from '../token/types';
import { FeePercentError } from './fee-percent';
import {
  type CheckedShape,
  type ShapeContext,
  type ShapeOrder,
  checkOrderShape,
  feeDue,
  fulfillerAmountsFor,
  isUsableFeeRecipient,
} from './order-shape';
import type { LootexOrder } from './types';
import type { UsableOrder } from './usable';

declare const shapeCheckedBrand: unique symbol;

/**
 * An order whose Seaport parameters were checked against the shapes the
 * marketplace creates (./order-shape.ts). The fulfilment builder only takes
 * this type, so an order the order book returned can not reach the wallet
 * without the check (review findings R1, R2).
 */
export type ShapeCheckedOrder = UsableOrder & {
  readonly [shapeCheckedBrand]: CheckedShape;
};

export class OrderShapeError extends Error {}

/** The currencies an order may be paid in: the chain's native currency and its wrapped token. */
const currenciesOf = (chainId: number): string[] =>
  [zeroAddress, WETH9[chainId]?.address]
    .filter((address): address is `0x${string}` => !!address)
    .map((address) => address.toLowerCase());

/**
 * The shape of an order as returned by the order book; throws
 * `OrderShapeError` for anything the marketplace does not create. No fee
 * policy here: whoever the fees go to, the amounts the fulfiller hands over
 * are bounded by the shape and shown to them.
 */
export const getOrderShape = (order: LootexOrder): CheckedShape => {
  const parameters = order.seaportOrder?.parameters;
  if (!parameters) {
    throw new OrderShapeError(`Order ${order.hash} has no Seaport parameters`);
  }
  if (
    parameters.offerer &&
    parameters.offerer.toLowerCase() !== `${order.offerer}`.toLowerCase()
  ) {
    throw new OrderShapeError(`Order ${order.hash}: two different makers`);
  }
  const result = checkOrderShape(
    { ...parameters, offerer: order.offerer } as unknown as ShapeOrder,
    {
      now: Date.now() / 1000,
      currencies: currenciesOf(order.chainId),
      // an expired order is refused by Seaport itself
      allowExpired: true,
    },
  );
  if (!result.ok) {
    throw new OrderShapeError(
      `Refusing order ${order.hash}: its shape is not one the marketplace creates (${result.reason})`,
    );
  }
  const expected = result.shape.kind === 'listing' ? 'listing' : 'offer';
  if (`${order.category}`.toLowerCase() !== expected) {
    throw new OrderShapeError(
      `Refusing order ${order.hash}: it is a ${result.shape.kind}, not a ${order.category}`,
    );
  }
  return result.shape;
};

/** Module-private key: only this module can attach a checked shape. */
const SHAPE = Symbol('lootex.order-shape');

export const shapeCheckOrders = (orders: LootexOrder[]): ShapeCheckedOrder[] =>
  orders.map(
    (order) =>
      ({ ...order, [SHAPE]: getOrderShape(order) }) as unknown as ShapeCheckedOrder,
  );

// ---------------------------------------------------------------------------
// Kinds (review 2, S3): a listing can only enter the buy path, an offer only
// the accept path. The brand is a compile-time type; `assertOrderKind`
// re-derives the kind from the Seaport parameters at run time, so a cast
// (or an `as any` prop) can not smuggle an offer into the purchase modal.
// ---------------------------------------------------------------------------

declare const kindBrand: unique symbol;

/** A shape-checked listing: the fulfiller pays currency and receives the NFT. */
export type ListingOrder = ShapeCheckedOrder & {
  readonly [kindBrand]: 'listing';
};
/** A shape-checked offer on one token: the fulfiller GIVES its NFT. */
export type ItemOfferOrder = ShapeCheckedOrder & {
  readonly [kindBrand]: 'offer';
};
/** A shape-checked offer on any token of a collection: the fulfiller GIVES an NFT. */
export type CollectionOfferOrder = ShapeCheckedOrder & {
  readonly [kindBrand]: 'collection-offer';
};
export type OfferOrder = ItemOfferOrder | CollectionOfferOrder;

export class OrderKindError extends OrderShapeError {}

type KindGroup = 'listing' | 'offer';
const groupOf = (kind: CheckedShape['kind']): KindGroup =>
  kind === 'listing' ? 'listing' : 'offer';

/**
 * Throws `OrderKindError` unless every order is, by its own Seaport
 * parameters (not by what the order book or a type says), of `group`.
 * The buy path and the accept path call it before anything else.
 */
export const assertOrderKind = (orders: readonly unknown[], group: KindGroup) => {
  for (const order of orders) {
    const shape = getOrderShape(order as LootexOrder);
    if (groupOf(shape.kind) !== group) {
      throw new OrderKindError(
        `Refusing order ${(order as LootexOrder).hash}: it is a ${shape.kind}, not a ${group}${
          group === 'listing' ? ' (filling it would hand over your NFT)' : ''
        }`,
      );
    }
  }
};

const brand = <T>(order: LootexOrder, group: KindGroup): T => {
  assertOrderKind([order], group);
  return { ...order, [SHAPE]: getOrderShape(order) } as unknown as T;
};

/** The order as a ListingOrder; throws OrderShapeError / OrderKindError otherwise. */
export const toListingOrder = (order: LootexOrder): ListingOrder =>
  brand<ListingOrder>(order, 'listing');

/** The order as an OfferOrder (item or collection offer); throws otherwise. */
export const toOfferOrder = (order: LootexOrder): OfferOrder =>
  brand<OfferOrder>(order, 'offer');

/** As toListingOrder, but undefined instead of throwing (rendering). */
export const asListingOrder = (order?: LootexOrder): ListingOrder | undefined => {
  try {
    return order ? toListingOrder(order) : undefined;
  } catch {
    return undefined;
  }
};

/** As toOfferOrder, but undefined instead of throwing (rendering). */
export const asOfferOrder = (order?: LootexOrder): OfferOrder | undefined => {
  try {
    return order ? toOfferOrder(order) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The NFT units of an order from its checked shape, as BigInt: `quantity`
 * signed, `available` still unfilled (the order book's `availableAmount` of
 * the NFT item, the whole quantity when it does not say). Undefined when the
 * shape is not one the marketplace creates (tables show "--").
 */
export const orderUnits = (
  order?: LootexOrder,
): { quantity: bigint; available: bigint } | undefined => {
  if (!order) return undefined;
  try {
    const shape = getOrderShape(order);
    const available = shape.nft.available ?? shape.nft.quantity;
    return {
      quantity: shape.nft.quantity,
      available: available > shape.nft.quantity ? shape.nft.quantity : available,
    };
  } catch {
    return undefined;
  }
};

/**
 * What accepting one unit of an offer nets the seller: the offered amount
 * minus the fee items the order itself carries, per unit (BigInt). Undefined
 * for a listing or a shape the marketplace does not create.
 */
export const offerNetPerUnit = (order?: LootexOrder): bigint | undefined => {
  if (!order) return undefined;
  try {
    const shape = getOrderShape(order);
    if (shape.kind === 'listing') return undefined;
    return (shape.fulfillerReceives - shape.fulfillerPays) / shape.nft.quantity;
  } catch {
    return undefined;
  }
};

/**
 * Offers ranked the way the seller is paid: by net per unit, highest first
 * (S4: a bait offer whose "fee" eats the price does not rank by its gross).
 * Ties keep the order-book order. Non-offers and refused shapes are dropped.
 */
export const rankOffersByNet = <T extends LootexOrder>(orders: readonly T[]): T[] =>
  orders
    .map((order, position) => ({ order, position, net: offerNetPerUnit(order) }))
    .filter((entry): entry is { order: T; position: number; net: bigint } => entry.net !== undefined)
    .sort((a, b) => (a.net === b.net ? a.position - b.position : a.net > b.net ? -1 : 1))
    .map((entry) => entry.order);

/**
 * A list of offers in the order the seller is paid (decision 6, product
 * owner 2026-12-08: offers sort by net-to-seller): rankOffersByNet first,
 * then — kept, not dropped, so a maker still sees its own — the orders
 * whose net can not be computed, in their original order.
 */
export const sortOffersByNet = <T extends LootexOrder>(orders: readonly T[]): T[] => {
  const ranked = rankOffersByNet(orders);
  const rest = orders.filter((order) => !ranked.includes(order));
  return [...ranked, ...rest];
};

/** The shape a ShapeCheckedOrder was checked against. */
export const shapeOf = (order: ShapeCheckedOrder): CheckedShape => {
  const shape = (order as unknown as Record<symbol, CheckedShape | undefined>)[
    SHAPE
  ];
  if (!shape) {
    throw new OrderShapeError(`Order ${order.hash} was not shape-checked`);
  }
  return shape;
};

/**
 * Units of the order being filled: `unitsToFill`, or all that is left when it
 * is not set. B11 (review 4): never more than the order book says is still
 * available — Seaport would fill only what is left, so the units and amounts
 * shown (and checked against the intent) would not be what is traded.
 */
export const unitsOf = (order: LootexOrder, shape: CheckedShape): bigint => {
  const left =
    shape.nft.available !== undefined && shape.nft.available < shape.nft.quantity
      ? shape.nft.available
      : shape.nft.quantity;
  const units =
    order.unitsToFill === undefined || order.unitsToFill === null
      ? left
      : BigInt(order.unitsToFill);
  if (units <= 0n || units > shape.nft.quantity) {
    throw new OrderShapeError(
      `Refusing order ${order.hash}: cannot fill ${units} of ${shape.nft.quantity} units`,
    );
  }
  const available = shape.nft.available;
  if (available !== undefined && units > available) {
    throw new OrderShapeError(
      `Refusing order ${order.hash}: cannot fill ${units} units, only ${available} of ${shape.nft.quantity} are left`,
    );
  }
  return units;
};

export type FulfillerSummary = {
  kind: CheckedShape['kind'];
  currency: Token;
  units: bigint;
  /** currency the fulfiller hands over (listing: the price; offer: the fees) */
  pays: bigint;
  /** currency the fulfiller receives (offer: the offered amount) */
  receives: bigint;
  /** fee items of the order for these units, as the order states them */
  fees: { recipient: string; amount: bigint }[];
};

const tokenOf = (order: LootexOrder, shape: CheckedShape): Token => {
  if (shape.currency.itemType === 0) return NATIVE[order.chainId];
  const known = [WETH9[order.chainId]].find(
    (token) => token?.address.toLowerCase() === shape.currency.token,
  );
  if (!known) {
    throw new OrderShapeError(
      `Refusing order ${order.hash}: unknown currency ${shape.currency.token}`,
    );
  }
  return known;
};

/**
 * What filling the order costs the fulfiller, read from the order itself — the
 * numbers the purchase / accept-offer modals show.
 */
export const getFulfillerSummary = (order: LootexOrder): FulfillerSummary => {
  const shape = getOrderShape(order);
  const units = unitsOf(order, shape);
  const { pays, receives } = fulfillerAmountsFor(shape, units);
  return {
    kind: shape.kind,
    currency: tokenOf(order, shape),
    units,
    pays,
    receives,
    fees: shape.feeItems.map((fee) => ({
      recipient: fee.recipient,
      amount: (fee.amount * units) / shape.nft.quantity,
    })),
  };
};

// ---------------------------------------------------------------------------
// Fee policy (review 6, X4): what the marketplace and the collection may take
// out of an offer today. A stored order needs not carry exactly today's fees
// (the server exempts `fee-policy` for stored orders: a fee changed after it
// was signed), but an order whose fees EXCEED what the policy allows is
// refused client-side — that is a bait offer whose "fee" eats the seller's
// proceeds, whatever its gross.
// ---------------------------------------------------------------------------

/** The fee configuration of the shape check (`ShapeContext['fees']`). */
export type FeePolicy = NonNullable<ShapeContext['fees']>;

/**
 * What the policy allows a fulfiller of `units` of an order to be charged:
 * the sum of the configured fees (`feeDue`, the shape check's arithmetic)
 * with a usable recipient other than the maker. Throws OrderShapeError for a
 * misconfigured percentage (fail closed).
 */
export const policyFeeDue = (
  policy: FeePolicy,
  {
    nftContract,
    offerer,
    price,
    quantity,
  }: { nftContract: string; offerer: string; price: bigint; quantity: bigint },
): bigint => {
  const rules = [
    policy.marketplace ?? null,
    policy.creator ? (policy.creator(nftContract.toLowerCase()) ?? null) : null,
  ];
  let due = 0n;
  for (const rule of rules) {
    if (rule === null || !isUsableFeeRecipient(rule.recipient)) continue;
    if (rule.recipient.toLowerCase() === offerer.toLowerCase()) continue;
    try {
      due += feeDue(price, quantity, rule.percent);
    } catch (error) {
      throw new OrderShapeError(
        `The fee policy is misconfigured (${error instanceof FeePercentError ? error.message : String(error)})`,
      );
    }
  }
  return due;
};

/**
 * Throws OrderShapeError when the offer carries more fees than the policy
 * allows on its offered amount. A listing's fees come out of the price the
 * buyer pays (its total outflow is what is compared), so only offers are
 * bounded here.
 */
export const assertOfferFeesWithinPolicy = (order: LootexOrder, policy: FeePolicy) => {
  const shape = getOrderShape(order);
  if (shape.kind === 'listing') return;
  const charged = shape.feeItems.reduce((sum, fee) => sum + fee.amount, 0n);
  const allowed = policyFeeDue(policy, {
    nftContract: shape.nft.token,
    offerer: `${order.offerer}`,
    price: shape.price,
    quantity: shape.nft.quantity,
  });
  if (charged > allowed) {
    throw new OrderShapeError(
      `Refusing order ${order.hash}: its fees (${charged}) exceed what the fee policy allows (${allowed}); the seller would net less than the offer shows`,
    );
  }
};
