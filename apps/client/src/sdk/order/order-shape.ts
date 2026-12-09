/**
 * The only order shapes this marketplace creates, as one pure function.
 *
 * Seaport executes whatever a maker signed; the marketplace must therefore
 * refuse to store (server) and refuse to fulfil (client) anything that is not
 * one of the shapes its own client builds (apps/client/src/sdk/marketplace/
 * helpers/seaport/format-order-params.ts):
 *
 *   listing           offer: one ERC-721 / ERC-1155 of the maker
 *                     consideration: one currency (native or ERC-20), to the
 *                     maker and to fee recipients only
 *   offer             offer: one ERC-20 (never native)
 *                     consideration: one ERC-721 / ERC-1155 to the maker AT
 *                     INDEX 0, then fee items in the offered token, together
 *                     no more than the offered amount
 *   collection offer  as an offer, with an ERC-721 / ERC-1155 criteria item
 *                     whose criteria is 0 (any token of the contract)
 *
 * Common: fixed amounts (start = end > 0), every number a uint256, open
 * partial order type, no zone, no conduit, sane times, a non-zero maker, every
 * amount a multiple of the NFT quantity (so that every partial fill is exact),
 * at most three consideration items, in the order the client signs them
 * (`sortConsiderations`: itemType descending, then amount descending; equal
 * amounts in either order, because the client breaks that tie by comparing
 * mixed-case address strings and either order is harmless).
 *
 * Fees (when `ctx.fees` is given, i.e. a new order reaching the server): the
 * consideration pays only the maker and the configured fee recipients, and
 * each recipient receives EXACTLY its due fee (`feeDue`) — no tolerance. The
 * client computes its fee items with this same `feeDue` from the same
 * configuration, so an exact match is what it always builds; anything more is
 * a bait (an offer whose "fee" eats the seller's proceeds, review 2 S4) or a
 * stale fee configuration (the maker re-signs). verification/decisions.md.
 *
 * Fee percentages are basis points (`./fee-percent.ts`), fee amounts integer
 * arithmetic. Coinciding recipients (review 3, T6): a fee whose recipient is
 * the maker is not due (the client builds no item for it; an offer that pays
 * its own maker a "fee" is refused); one address that is both the marketplace
 * and the creator fee recipient is due the sum of both fees, each rounded on
 * its own (the client merges them into one item). A fee-policy failure of a
 * new order starts with "fee-changed:" — the maker signed with a fee
 * configuration that is not the current one and has to sign again.
 *
 * `counter` and `salt`, when given (a new order, an order from the order
 * book), must be canonical: a uint256 as a decimal without sign or leading
 * zero (counter, salt) or a 0x-prefixed 32-byte hex word (salt, what the
 * client signs) — a "-0" counter escaped the counter-incremented cancellation
 * (review 3, T8).
 *
 * Every rule has an id (`ShapeRule`). `{ legacy: true }` skips the rules in
 * `LEGACY_EXEMPT_RULES` — those that protect only the maker, compatibility
 * or the fee policy, not the fulfiller — for orders stored before a rule
 * existed (OrderShapeSweepService).
 *
 * TWO FILES, EACH WITH TWO BYTE-IDENTICAL COPIES (no other imports, no
 * framework):
 *   apps/server/src/core/order-shape/{order-shape,fee-percent}.ts  (canonical)
 *   apps/client/src/sdk/order/{order-shape,fee-percent}.ts         (copies)
 * `apps/client/src/sdk/order/order-shape.test.ts` fails when they differ.
 */

import { FeePercentError, formatFeePercent, parseFeePercent } from './fee-percent';

export const ItemKind = {
  NATIVE: 0,
  ERC20: 1,
  ERC721: 2,
  ERC1155: 3,
  ERC721_WITH_CRITERIA: 4,
  ERC1155_WITH_CRITERIA: 5,
} as const;

/** Seaport OrderType.PARTIAL_OPEN: the only type the client signs. */
export const ALLOWED_ORDER_TYPES: readonly number[] = [1];
export const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
export const ZERO_BYTES32 = `0x${'0'.repeat(64)}`;
/** The client offers durations up to 120 days. */
export const MAX_ORDER_DURATION_SECONDS = 366 * 24 * 60 * 60;
/** Clock skew tolerated between the maker's machine and the server. */
export const MAX_START_SKEW_SECONDS = 10 * 60;
/** maker + marketplace fee + creator fee */
export const MAX_CONSIDERATION_ITEMS = 3;
/** Orders per `POST orders/bulk` (the sell modal lists a selection at once). */
export const MAX_BULK_ORDERS = 50;

export type ShapeItem = {
  itemType: unknown;
  token: unknown;
  identifierOrCriteria: unknown;
  startAmount: unknown;
  endAmount: unknown;
  recipient?: unknown;
};

export type ShapeOrder = {
  offerer: unknown;
  zone: unknown;
  zoneHash: unknown;
  conduitKey: unknown;
  orderType: unknown;
  startTime: unknown;
  endTime: unknown;
  offer: unknown;
  consideration: unknown;
  totalOriginalConsiderationItems: unknown;
  /** checked when present: canonical uint256 */
  counter?: unknown;
  /** checked when present: canonical uint256 or 0x + 64 hex digits */
  salt?: unknown;
};

/** A fee as configured: `percent` "2.5" is 2.5 % (`parseFeePercent`). */
export type FeeRule = { recipient: string; percent: string | number };

export type ShapeContext = {
  /** unix seconds */
  now: number;
  /** Lower-case token addresses that may be paid with (the zero address is native); undefined: any. */
  currencies?: readonly string[];
  /**
   * Fee policy. When given, consideration items may only go to the maker and
   * to these recipients, and each must receive at least its share.
   */
  fees?: {
    marketplace?: FeeRule | null;
    creator?: (nftContract: string) => FeeRule | null | undefined;
  };
  /** Accept an end time in the past (reading stored orders). */
  allowExpired?: boolean;
};

export type OrderKind = 'listing' | 'offer' | 'collection-offer';

/** The id of every rule the check applies. */
export type ShapeRule =
  | 'malformed' // not an order / item, unknown field, bad address / itemType
  | 'uint256' // every number an unsigned integer below 2^256
  | 'maker' // non-zero offerer
  | 'zone' // no zone, zone hash, conduit
  | 'order-type' // PARTIAL_OPEN only
  | 'start-skew' // start time not in the future
  | 'end-after-start'
  | 'max-duration'
  | 'expired'
  | 'item-count' // one offer item, 1-3 consideration items, no tips
  | 'fixed-amounts' // start = end > 0
  | 'one-nft' // one NFT, ERC-721 amount 1, criteria 0, NFT to the maker
  | 'one-currency' // one supported currency, native/ERC-20 consistent
  | 'quantity-multiple' // every amount a multiple of the NFT quantity
  | 'consideration-order' // the order the client signs in
  | 'offer-nft-first' // an offer's NFT is consideration[0]
  | 'maker-receives' // a listing pays its maker
  | 'offer-fees' // offer fees no more than the offer, none to its maker
  | 'fee-policy'; // recipients and exact amounts of ctx.fees

/**
 * Rules that do not protect the fulfiller (they protect the maker, the
 * client's indexing or the fee policy). Orders stored before a rule existed
 * are checked without these (`{ legacy: true }`).
 *   start-skew, max-duration   harmless to a fulfiller (Seaport enforces times)
 *   quantity-multiple          an inexact partial fill reverts in Seaport
 *   consideration-order        any order hashes and executes the same
 *   maker-receives             the maker's own loss
 *   fee-policy                 fees due when a stored order was made may
 *                              differ from today's configuration
 * `offer-nft-first` is NOT exempt: no client ever built anything else, and a
 * client older than this check indexes consideration[0] as the NFT.
 */
export const LEGACY_EXEMPT_RULES: readonly ShapeRule[] = [
  'start-skew',
  'max-duration',
  'quantity-multiple',
  'consideration-order',
  'maker-receives',
  'fee-policy',
];

export type ShapeOptions = {
  /** A stored order from before the current rule set: skip LEGACY_EXEMPT_RULES. */
  legacy?: boolean;
};

export type CheckedShape = {
  kind: OrderKind;
  currency: { itemType: 0 | 1; token: string };
  nft: {
    itemType: number;
    token: string;
    identifier: string;
    quantity: bigint;
    /** side of the NFT item: 0 offer (listing), 1 consideration (offers) */
    side: 0 | 1;
    /** index of the NFT item on its side (always 0) */
    index: number;
    /** `availableAmount` the order book added to the NFT item, if any */
    available?: bigint;
  };
  /** listing: what the buyer pays for the whole order; offer: the amount offered */
  price: bigint;
  /** consideration items that do not go to the maker, in the order currency */
  feeItems: { recipient: string; amount: bigint }[];
  /** currency the fulfiller hands over for the whole order */
  fulfillerPays: bigint;
  /** currency the fulfiller receives for the whole order */
  fulfillerReceives: bigint;
};

export type ShapeResult =
  | { ok: true; shape: CheckedShape }
  | { ok: false; reason: string; rule: ShapeRule };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const UINT = /^(0|[1-9][0-9]{0,77})$/;
const MAX_UINT256 = (BigInt(1) << BigInt(256)) - BigInt(1);

/**
 * Review 4, U2 / B8: THE rule for "a fee can be paid to this address": a
 * 20-byte hex address (any case; the checksum is not checked — this file has
 * no imports) that is not the zero address. Used by the shape check (a fee
 * whose recipient is not usable is a disabled fee), `creatorFeeRule`, the
 * client's fee lists, PUT collections/:slug and the boot check of
 * SERVICE_FEE_ADDRESS.
 */
export const isUsableFeeRecipient = (value: unknown): value is string =>
  typeof value === 'string' &&
  ADDRESS.test(value) &&
  value.toLowerCase() !== ZERO_ADDRESS;

/**
 * Review 5, decision 49 (extends 40; orchestrator default, NOT yet confirmed
 * by the product owner): contracts that can never receive a fee, because a
 * fee paid to them is lost —
 *   exchanges           the configured Seaport contracts;
 *   currencies          every supported currency contract of the configured
 *                       chain (the server's `currency` table; the native
 *                       currency is the zero address, already not usable);
 *   collectionContract  for a creator fee, the collection's own contract.
 * Not the conduit, not the marketplace fee address (which may also be the
 * creator fee recipient, T6). Used by PUT collections/:slug, the client's
 * creator-fee form and the boot check of SERVICE_FEE_ADDRESS.
 */
export type FeeRecipientDenyList = {
  exchanges?: readonly string[];
  currencies?: readonly string[];
  collectionContract?: string | null;
};

/** What denies `value` as a fee recipient under `deny` (for a message), or null when nothing does. */
export const deniedFeeRecipient = (
  value: unknown,
  deny: FeeRecipientDenyList,
): string | null => {
  if (typeof value !== 'string') return null;
  const address = value.toLowerCase();
  const listed = (list: readonly string[] | undefined) =>
    (list ?? []).some((entry) => typeof entry === 'string' && entry.toLowerCase() === address);
  if (listed(deny.exchanges)) return 'the exchange (Seaport) contract';
  if (listed(deny.currencies)) return 'a currency contract of the chain';
  if (typeof deny.collectionContract === 'string' && deny.collectionContract.toLowerCase() === address) {
    return "the collection's own contract";
  }
  return null;
};

/** The creator fee cap: 10 % (1000 basis points); the database CHECK has the same range. */
export const CREATOR_FEE_MAX_BPS = BigInt(1000);

/** A collection's creator fee settings as stored / as the API returns them. */
export type CreatorFeeSettings = {
  isCreatorFee?: boolean | null;
  creatorFee?: unknown;
  creatorFeeAddress?: unknown;
};

/**
 * Review 4, U2 / U17: the creator fee a collection charges — one rule for the
 * server's shape check and the client's order builder.
 *
 *   null (no creator fee) when the fee is switched off (`isCreatorFee ===
 *   false`), its percentage is missing or 0, or its recipient is not usable
 *   (missing, malformed, the zero address: a disabled fee, U2);
 *
 *   throws FeePercentError when the fee is on, has a usable recipient, and
 *   its percentage is not a canonical fee percentage between 0 and 10
 *   (malformed, negative, "1e-7", above the cap): fail closed, no order is
 *   built or accepted for the collection until its owner sets it again (U17);
 *
 *   otherwise the rule, recipient lower-case, percent canonical ("2.5").
 */
export const creatorFeeRule = (
  settings: CreatorFeeSettings | null | undefined,
): FeeRule | null => {
  if (!settings || settings.isCreatorFee === false) return null;
  if (!isUsableFeeRecipient(settings.creatorFeeAddress)) return null;
  const percent = settings.creatorFee;
  if (percent === null || percent === undefined) return null;
  const bps = parseFeePercent(percent);
  if (bps > CREATOR_FEE_MAX_BPS) {
    throw new FeePercentError(percent, `is above the creator fee cap of ${formatFeePercent(CREATOR_FEE_MAX_BPS)}`);
  }
  if (bps === BigInt(0)) return null;
  return {
    recipient: settings.creatorFeeAddress.toLowerCase(),
    percent: formatFeePercent(bps),
  };
};

class ShapeError extends Error {
  constructor(
    message: string,
    readonly rule: ShapeRule,
  ) {
    super(message);
  }
}

const fail = (reason: string, rule: ShapeRule = 'malformed'): never => {
  throw new ShapeError(reason, rule);
};

/** The rules skipped for the current check (set by checkOrderShape). */
let skipped: readonly ShapeRule[] = [];

/** Fails with `reason` when `broken` and the rule is not skipped. */
const rule = (id: ShapeRule, broken: boolean, reason: string) => {
  if (broken && !skipped.includes(id)) fail(reason, id);
};

const uint = (value: unknown, what: string): bigint => {
  const text =
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? String(value)
      : typeof value === 'bigint' && value >= BigInt(0)
        ? value.toString()
        : value;
  if (typeof text !== 'string' || !UINT.test(text)) {
    fail(`${what} is not an unsigned integer`, 'uint256');
  }
  const n = BigInt(text as string);
  if (n > MAX_UINT256) fail(`${what} is above the uint256 range`, 'uint256');
  return n;
};

const address = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !ADDRESS.test(value)) {
    fail(`${what} is not an address`);
  }
  return (value as string).toLowerCase();
};

const bytes32Zero = (value: unknown, what: string) => {
  if (
    typeof value !== 'string' ||
    !BYTES32.test(value) ||
    value.toLowerCase() !== ZERO_BYTES32
  ) {
    fail(`${what} must be zero`, 'zone');
  }
};

type Item = {
  available?: bigint;
  itemType: number;
  token: string;
  identifier: bigint;
  amount: bigint;
  recipient?: string;
};

const parseItem = (raw: unknown, what: string, withRecipient: boolean): Item => {
  if (typeof raw !== 'object' || raw === null) {
    return fail(`${what} is not an item`);
  }
  const item = raw as ShapeItem;
  const allowed = withRecipient
    ? ['itemType', 'token', 'identifierOrCriteria', 'startAmount', 'endAmount', 'recipient']
    : ['itemType', 'token', 'identifierOrCriteria', 'startAmount', 'endAmount'];
  for (const key of Object.keys(item)) {
    // amounts the order book adds when it returns an order
    if (!allowed.includes(key) && key !== 'availableAmount') {
      fail(`${what} has an unknown field ${key}`);
    }
  }
  if (
    typeof item.itemType !== 'number' ||
    !Number.isInteger(item.itemType) ||
    item.itemType < 0 ||
    item.itemType > 5
  ) {
    fail(`${what}.itemType must be an integer 0-5`);
  }
  const start = uint(item.startAmount, `${what}.startAmount`);
  const end = uint(item.endAmount, `${what}.endAmount`);
  if (start !== end) {
    fail(`${what}: start and end amount differ (amounts must be fixed)`, 'fixed-amounts');
  }
  if (start === BigInt(0)) {
    fail(`${what}: amount is zero`, 'fixed-amounts');
  }
  const available = (item as { availableAmount?: unknown }).availableAmount;
  return {
    available:
      available === undefined || available === null
        ? undefined
        : uint(available, `${what}.availableAmount`),
    itemType: item.itemType as number,
    token: address(item.token, `${what}.token`),
    identifier: uint(item.identifierOrCriteria, `${what}.identifierOrCriteria`),
    amount: start,
    recipient: withRecipient
      ? address(item.recipient, `${what}.recipient`)
      : undefined,
  };
};

const isCurrency = (item: Item) =>
  item.itemType === ItemKind.NATIVE || item.itemType === ItemKind.ERC20;

/** A fee in basis points: its share of the price of one unit, rounded down, times the quantity. */
const feeDueBps = (price: bigint, quantity: bigint, bps: bigint): bigint =>
  (((price / quantity) * bps) / BigInt(10000)) * quantity;

/**
 * What a fee recipient receives: its share of the price of one unit, rounded
 * down, times the quantity (the client computes it the same way, so that
 * every amount stays a multiple of the quantity and every partial fill is
 * exact). Integer arithmetic on basis points; throws FeePercentError for a
 * percentage `parseFeePercent` refuses.
 */
export const feeDue = (
  price: bigint,
  quantity: bigint,
  percent: string | number,
): bigint => feeDueBps(price, quantity, parseFeePercent(percent));

const checkCurrency = (item: Item, ctx: ShapeContext, what: string) => {
  if (item.identifier !== BigInt(0)) {
    fail(`${what}: a currency item has identifier 0`, 'one-currency');
  }
  if (item.itemType === ItemKind.NATIVE && item.token !== ZERO_ADDRESS) {
    fail(`${what}: the native currency has the zero address`, 'one-currency');
  }
  if (item.itemType === ItemKind.ERC20 && item.token === ZERO_ADDRESS) {
    fail(`${what}: an ERC-20 is not the zero address`, 'one-currency');
  }
  if (ctx.currencies && !ctx.currencies.includes(item.token)) {
    fail(`${what}: ${item.token} is not a supported currency`, 'one-currency');
  }
};

/**
 * The order `sortConsiderations` (client, format-order-params.ts) signs in:
 * itemType descending, then amount descending. Its last tie-break (recipient,
 * as mixed-case strings) is not checked: equal amounts may come either way.
 */
const checkConsiderationOrder = (consideration: Item[]) => {
  for (let i = 1; i < consideration.length; i++) {
    const a = consideration[i - 1];
    const b = consideration[i];
    rule(
      'consideration-order',
      a.itemType < b.itemType || (a.itemType === b.itemType && a.amount < b.amount),
      `consideration[${i}] is not in the order the client signs (itemType, then amount, descending)`,
    );
  }
};

const checkFees = (
  ctx: ShapeContext,
  offerer: string,
  nftContract: string,
  price: bigint,
  quantity: bigint,
  paid: Item[],
) => {
  if (!ctx.fees || skipped.includes('fee-policy')) return;
  const configured: { label: string; rule: FeeRule | null }[] = [
    { label: 'marketplace fee', rule: ctx.fees.marketplace ?? null },
    {
      label: 'collection creator fee',
      rule: ctx.fees.creator ? (ctx.fees.creator(nftContract) ?? null) : null,
    },
  ];
  // per recipient: the sum of its fees, each rounded on its own
  const due = new Map<string, { amount: bigint; what: string[] }>();
  for (const { label, rule } of configured) {
    // a fee without a usable recipient (missing, malformed, the zero
    // address) is a disabled fee — the same rule as creatorFeeRule and the
    // client's fee lists (U2): nothing may be paid to it
    if (rule === null || !isUsableFeeRecipient(rule.recipient)) continue;
    let bps = BigInt(0);
    try {
      bps = parseFeePercent(rule.percent);
    } catch (error) {
      const why = error instanceof FeePercentError ? error.message : String(error);
      fail(`the ${label} is misconfigured (${why}): no order can be checked`, 'fee-policy');
    }
    const recipient = rule.recipient.toLowerCase();
    // a fee due to the maker itself is not charged (T6): the client builds
    // no item for it
    if (recipient === offerer) continue;
    const entry = due.get(recipient) ?? { amount: BigInt(0), what: [] };
    entry.amount += feeDueBps(price, quantity, bps);
    entry.what.push(`${label} ${formatFeePercent(bps)} %`);
    due.set(recipient, entry);
  }
  for (const item of paid) {
    if (item.recipient !== offerer && !due.has(item.recipient as string)) {
      fail(
        `fee-changed: consideration pays ${item.recipient}, who is neither the maker nor a fee recipient now; sign again`,
        'fee-policy',
      );
    }
  }
  for (const [recipient, { amount, what }] of due) {
    const received = paid
      .filter((item) => item.recipient === recipient)
      .reduce((sum, item) => sum + item.amount, BigInt(0));
    if (received !== amount) {
      fail(
        `fee-changed: ${what.join(' + ')} is now due to ${recipient}: ${amount}; the order pays ${received}, ${
          received < amount ? 'less' : 'more'
        } than its fee ${amount}; sign again`,
        'fee-policy',
      );
    }
  }
};

const checkShape = (order: ShapeOrder, ctx: ShapeContext): CheckedShape => {
  if (typeof order !== 'object' || order === null) {
    return fail('not an order');
  }
  const offerer = address(order.offerer, 'offerer');
  if (offerer === ZERO_ADDRESS) fail('offerer is the zero address', 'maker');
  if (address(order.zone, 'zone') !== ZERO_ADDRESS) fail('zone must be the zero address', 'zone');
  bytes32Zero(order.zoneHash, 'zoneHash');
  bytes32Zero(order.conduitKey, 'conduitKey');
  const orderType = Number(uint(order.orderType, 'orderType'));
  if (!ALLOWED_ORDER_TYPES.includes(orderType)) {
    fail(`orderType ${orderType} is not one the marketplace creates`, 'order-type');
  }
  if (order.counter !== undefined) uint(order.counter, 'counter');
  if (
    order.salt !== undefined &&
    !(typeof order.salt === 'string' && BYTES32.test(order.salt))
  ) {
    uint(order.salt, 'salt');
  }

  const start = uint(order.startTime, 'startTime');
  const end = uint(order.endTime, 'endTime');
  const now = BigInt(Math.floor(ctx.now));
  rule('start-skew', start > now + BigInt(MAX_START_SKEW_SECONDS), 'startTime is in the future');
  if (end <= start) fail('endTime is not after startTime', 'end-after-start');
  rule('max-duration', end - start > BigInt(MAX_ORDER_DURATION_SECONDS), 'the order runs for too long');
  if (!ctx.allowExpired && end <= now) fail('the order has expired', 'expired');

  if (!Array.isArray(order.offer) || order.offer.length !== 1) {
    fail('offer must have exactly one item', 'item-count');
  }
  if (
    !Array.isArray(order.consideration) ||
    order.consideration.length === 0 ||
    order.consideration.length > MAX_CONSIDERATION_ITEMS
  ) {
    fail(`consideration must have 1-${MAX_CONSIDERATION_ITEMS} items`, 'item-count');
  }
  if (
    uint(order.totalOriginalConsiderationItems, 'totalOriginalConsiderationItems') !==
    BigInt((order.consideration as unknown[]).length)
  ) {
    fail('totalOriginalConsiderationItems differs from the consideration', 'item-count');
  }
  const offered = parseItem((order.offer as unknown[])[0], 'offer[0]', false);
  const consideration = (order.consideration as unknown[]).map((raw, i) =>
    parseItem(raw, `consideration[${i}]`, true),
  );

  if (offered.itemType === ItemKind.ERC721 || offered.itemType === ItemKind.ERC1155) {
    // listing
    if (offered.itemType === ItemKind.ERC721 && offered.amount !== BigInt(1)) {
      fail('an ERC-721 is offered once', 'one-nft');
    }
    const quantity = offered.amount;
    const first = consideration[0];
    if (!isCurrency(first)) fail('a listing is paid in a currency only', 'one-currency');
    consideration.forEach((item, i) => {
      if (item.itemType !== first.itemType || item.token !== first.token) {
        fail(`consideration[${i}] is not in the listing's one currency`, 'one-currency');
      }
      checkCurrency(item, ctx, `consideration[${i}]`);
      rule(
        'quantity-multiple',
        item.amount % quantity !== BigInt(0),
        `consideration[${i}] is not a multiple of the quantity`,
      );
    });
    checkConsiderationOrder(consideration);
    rule(
      'maker-receives',
      !consideration.some((item) => item.recipient === offerer),
      'the maker receives nothing',
    );
    const price = consideration.reduce((sum, item) => sum + item.amount, BigInt(0));
    checkFees(ctx, offerer, offered.token, price, quantity, consideration);
    const feeItems = consideration
      .filter((item) => item.recipient !== offerer)
      .map((item) => ({ recipient: item.recipient as string, amount: item.amount }));
    return {
      kind: 'listing',
      currency: { itemType: first.itemType as 0 | 1, token: first.token },
      nft: {
        itemType: offered.itemType,
        token: offered.token,
        identifier: offered.identifier.toString(),
        quantity,
        side: 0,
        index: 0,
        available: offered.available,
      },
      price,
      feeItems,
      fulfillerPays: price,
      fulfillerReceives: BigInt(0),
    };
  }

  if (offered.itemType !== ItemKind.ERC20) {
    return fail('offer must be one NFT (listing) or one ERC-20 (offer)', 'one-currency');
  }
  // offer / collection offer
  checkCurrency(offered, ctx, 'offer[0]');
  const nfts = consideration.filter((item) => !isCurrency(item));
  if (nfts.length !== 1) fail('an offer asks for exactly one NFT item', 'one-nft');
  const nft = nfts[0];
  rule(
    'offer-nft-first',
    consideration[0] !== nft,
    'the NFT of an offer must be consideration[0]',
  );
  if (nft.recipient !== offerer) fail('the NFT of an offer goes to the maker', 'one-nft');
  const isCriteria =
    nft.itemType === ItemKind.ERC721_WITH_CRITERIA ||
    nft.itemType === ItemKind.ERC1155_WITH_CRITERIA;
  if (isCriteria && nft.identifier !== BigInt(0)) {
    fail('a collection offer has criteria 0 (any token of the contract)', 'one-nft');
  }
  if (nft.itemType === ItemKind.ERC721 && nft.amount !== BigInt(1)) {
    fail('an ERC-721 is asked for once', 'one-nft');
  }
  const quantity = nft.amount;
  rule(
    'quantity-multiple',
    offered.amount % quantity !== BigInt(0),
    'the offered amount is not a multiple of the quantity',
  );
  const fees = consideration.filter((item) => isCurrency(item));
  fees.forEach((item, i) => {
    if (item.itemType !== offered.itemType || item.token !== offered.token) {
      fail(`fee item ${i} is not in the offered token`, 'one-currency');
    }
    checkCurrency(item, ctx, `fee item ${i}`);
    rule(
      'quantity-multiple',
      item.amount % quantity !== BigInt(0),
      `fee item ${i} is not a multiple of the quantity`,
    );
    if (item.recipient === offerer) fail('an offer pays no fee to its own maker', 'offer-fees');
  });
  checkConsiderationOrder(consideration);
  const feeTotal = fees.reduce((sum, item) => sum + item.amount, BigInt(0));
  if (feeTotal > offered.amount) {
    fail('the fees exceed the offered amount', 'offer-fees');
  }
  checkFees(ctx, offerer, nft.token, offered.amount, quantity, fees);
  return {
    kind: isCriteria ? 'collection-offer' : 'offer',
    currency: { itemType: ItemKind.ERC20, token: offered.token },
    nft: {
      itemType: nft.itemType,
      token: nft.token,
      identifier: nft.identifier.toString(),
      quantity,
      side: 1,
      index: consideration.indexOf(nft),
      available: nft.available,
    },
    price: offered.amount,
    feeItems: fees.map((item) => ({ recipient: item.recipient as string, amount: item.amount })),
    fulfillerPays: feeTotal,
    fulfillerReceives: offered.amount,
  };
};

/**
 * Accepts exactly the shapes listed at the top of this file. Never throws.
 * `{ legacy: true }`: a stored order, checked without LEGACY_EXEMPT_RULES.
 */
export const checkOrderShape = (
  order: ShapeOrder,
  ctx: ShapeContext,
  options: ShapeOptions = {},
): ShapeResult => {
  skipped = options.legacy ? LEGACY_EXEMPT_RULES : [];
  try {
    return { ok: true, shape: checkShape(order, ctx) };
  } catch (error) {
    if (error instanceof ShapeError) {
      // eslint-disable-next-line no-restricted-syntax -- ShapeError messages are written by order-shape.ts itself, never upstream text
      return { ok: false, reason: error.message, rule: error.rule };
    }
    return {
      ok: false,
      reason: `malformed order: ${(error as Error)?.message ?? error}`,
      rule: 'malformed',
    };
  } finally {
    skipped = [];
  }
};

/** What the fulfiller hands over and receives when filling `units` of the order. */
export const fulfillerAmountsFor = (shape: CheckedShape, units: bigint) => {
  if (units <= BigInt(0) || units > shape.nft.quantity) {
    throw new Error(`cannot fill ${units} of ${shape.nft.quantity} units`);
  }
  return {
    pays: (shape.fulfillerPays * units) / shape.nft.quantity,
    receives: (shape.fulfillerReceives * units) / shape.nft.quantity,
  };
};
