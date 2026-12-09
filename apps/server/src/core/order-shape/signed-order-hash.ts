import { ethers } from 'ethers';

/**
 * Review 6, X7 — class "signed order parameters are immutable".
 * Invariant (verification/invariants.md, "Signed order hash"): for every
 * order row not in a closed state, the order parameters reconstructed from
 * storage hash (EIP-712 struct hash of Seaport 1.6 `OrderComponents`, what
 * Seaport's `getOrderHash` returns and what `OrderService.createOrder`
 * stores) to the stored order hash.
 *
 * The struct hash does not depend on the domain (chain, contract), only on
 * the parameters: addresses are hashed as 20-byte values (their spelling,
 * upper or lower case, does not matter), numbers as uint256 values (their
 * spelling — decimal, hex, leading zeros — does not matter). What does
 * matter is the ORDER of the offer and consideration items.
 */

/** Seaport 1.6 EIP-712 types (the same as api/v3/order/constants.ts EIP_712_ORDER_TYPE; a test keeps them equal). */
export const SEAPORT_ORDER_TYPES = {
  OrderComponents: [
    { name: 'offerer', type: 'address' },
    { name: 'zone', type: 'address' },
    { name: 'offer', type: 'OfferItem[]' },
    { name: 'consideration', type: 'ConsiderationItem[]' },
    { name: 'orderType', type: 'uint8' },
    { name: 'startTime', type: 'uint256' },
    { name: 'endTime', type: 'uint256' },
    { name: 'zoneHash', type: 'bytes32' },
    { name: 'salt', type: 'uint256' },
    { name: 'conduitKey', type: 'bytes32' },
    { name: 'counter', type: 'uint256' },
  ],
  OfferItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
  ],
  ConsiderationItem: [
    { name: 'itemType', type: 'uint8' },
    { name: 'token', type: 'address' },
    { name: 'identifierOrCriteria', type: 'uint256' },
    { name: 'startAmount', type: 'uint256' },
    { name: 'endAmount', type: 'uint256' },
    { name: 'recipient', type: 'address' },
  ],
};

export type HashItem = {
  itemType: number | string;
  token: string;
  identifierOrCriteria: string;
  startAmount: string;
  endAmount: string;
  recipient?: string | null;
};

export type HashOrder = {
  offerer: string;
  zone: string;
  orderType: number | string;
  startTime: number | string;
  endTime: number | string;
  zoneHash: string;
  salt: string;
  conduitKey: string;
  counter: string;
};

const encoder = ethers.utils._TypedDataEncoder.from(SEAPORT_ORDER_TYPES);
const ORDER_TYPEHASH = ethers.utils.keccak256(
  ethers.utils.toUtf8Bytes(encoder.encodeType('OrderComponents')),
);

/** a stored address as the hash reads it (20 bytes; case-insensitive) */
const address = (value: string | null | undefined): string => {
  const text = `${value ?? ''}`.trim();
  if (!/^0[xX][0-9a-fA-F]{40}$/.test(text)) throw new Error(`not an address: ${text.slice(0, 50)}`);
  return `0x${text.slice(2).toLowerCase()}`;
};

/**
 * A stored uint256 as the hash reads it: `0x` + hex digits (any number of
 * leading zeros: the same number) or decimal digits (leading zeros allowed).
 * Anything else (a sign, a fraction, junk) is not a number the maker signed.
 */
export const storedUint = (value: string | number): ethers.BigNumber => {
  const text = `${value}`.trim();
  let n: ethers.BigNumber;
  if (/^0[xX][0-9a-fA-F]+$/.test(text)) n = ethers.BigNumber.from(`0x${text.slice(2)}`);
  else if (/^[0-9]+$/.test(text)) n = ethers.BigNumber.from(text);
  else throw new Error(`not an unsigned integer: ${text.slice(0, 80)}`);
  if (n.gte(ethers.constants.Two.pow(256))) throw new Error('not a uint256 (>= 2^256)');
  return n;
};

const bytes32 = (value: string): string => {
  const text = `${value}`.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(text)) throw new Error(`not a bytes32: ${text.slice(0, 80)}`);
  return text.toLowerCase();
};

/** EIP-712 hash of one item (offer: no recipient) */
export const itemHash = (item: HashItem, side: 0 | 1): string =>
  encoder.hashStruct(side === 0 ? 'OfferItem' : 'ConsiderationItem', {
    itemType: storedUint(item.itemType),
    token: address(item.token),
    identifierOrCriteria: storedUint(item.identifierOrCriteria),
    startAmount: storedUint(item.startAmount),
    endAmount: storedUint(item.endAmount),
    ...(side === 1 ? { recipient: address(item.recipient) } : {}),
  });

const arrayHash = (hashes: string[]): string =>
  ethers.utils.keccak256(hashes.length === 0 ? '0x' : ethers.utils.concat(hashes));

/**
 * The order hash from precomputed item hashes, in the given order (lets the
 * repair try item orders without re-encoding the items).
 */
export const orderHashFromItemHashes = (
  order: HashOrder,
  offerItemHashes: string[],
  considerationItemHashes: string[],
): string =>
  ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(
      ['bytes32', 'address', 'address', 'bytes32', 'bytes32', 'uint8', 'uint256', 'uint256', 'bytes32', 'uint256', 'bytes32', 'uint256'],
      [
        ORDER_TYPEHASH,
        address(order.offerer),
        address(order.zone),
        arrayHash(offerItemHashes),
        arrayHash(considerationItemHashes),
        storedUint(order.orderType),
        storedUint(order.startTime),
        storedUint(order.endTime),
        bytes32(order.zoneHash),
        storedUint(order.salt),
        bytes32(order.conduitKey),
        storedUint(order.counter),
      ],
    ),
  );

/**
 * orderHashFromItemHashes with the order-level values parsed once (the
 * repair hashes up to MAX_ITEM_ORDERS item orders of one order).
 */
const orderHasher = (order: HashOrder) => {
  const coder = ethers.utils.defaultAbiCoder;
  const head = coder.encode(['bytes32', 'address', 'address'], [ORDER_TYPEHASH, address(order.offerer), address(order.zone)]);
  const tail = coder.encode(
    ['uint8', 'uint256', 'uint256', 'bytes32', 'uint256', 'bytes32', 'uint256'],
    [
      storedUint(order.orderType),
      storedUint(order.startTime),
      storedUint(order.endTime),
      bytes32(order.zoneHash),
      storedUint(order.salt),
      bytes32(order.conduitKey),
      storedUint(order.counter),
    ],
  );
  return (offerItemHashes: string[], considerationItemHashes: string[]): string =>
    ethers.utils.keccak256(
      ethers.utils.concat([head, arrayHash(offerItemHashes), arrayHash(considerationItemHashes), tail]),
    );
};

/** Seaport's order hash of stored parameters, items in the order given. Throws when a value is not hashable. */
export const seaportOrderHash = (order: HashOrder, offer: HashItem[], consideration: HashItem[]): string =>
  orderHashFromItemHashes(
    order,
    offer.map((item) => itemHash(item, 0)),
    consideration.map((item) => itemHash(item, 1)),
  );

/** two stored hashes are the same hash (text, any case) */
export const sameHash = (a: string, b: string): boolean =>
  `${a}`.trim().toLowerCase() === `${b}`.trim().toLowerCase();

/** every order of 0..n-1, the identity first (Heap's algorithm, lazily) */
export function* permutations(n: number): Generator<number[]> {
  const a = Array.from({ length: n }, (_, i) => i);
  const c = new Array(n).fill(0);
  yield [...a];
  let i = 1;
  while (i < n) {
    if (c[i] < i) {
      const j = i % 2 === 0 ? 0 : c[i];
      [a[j], a[i]] = [a[i], a[j]];
      yield [...a];
      c[i] += 1;
      i = 1;
    } else {
      c[i] = 0;
      i += 1;
    }
  }
}

const factorial = (n: number): number => (n <= 1 ? 1 : n * factorial(n - 1));

/** At most this many item orders are tried for one order (8! = 40320). */
export const MAX_ITEM_ORDERS = 40320;

/**
 * Review 7 Y7: the search runs on the API's event loop at start-up. It
 * yields (setImmediate) after every SEARCH_YIELD_EVERY item orders tried,
 * so requests are served meanwhile, and gives up after
 * SEARCH_BUDGET_MS of wall time per order ("deferred": not decided, looked
 * at again at the next start; never a no-match).
 */
export const SEARCH_YIELD_EVERY = 256;
export const SEARCH_BUDGET_MS = 30_000;

export type ItemOrderSearch =
  | { outcome: 'matched'; offer: number[]; consideration: number[]; tried: number }
  | { outcome: 'no-match'; tried: number }
  | { outcome: 'deferred'; tried: number; reason: string }
  | { outcome: 'unhashable'; reason: string };

/**
 * The orders of one side's items that the old code could have signed them
 * in, most likely first (review 7 Y7): the client signed every side sorted
 * by itemType, then startAmount, both descending (sortConsiderations;
 * HEAD's server sorted the same way); only items EQUAL under that key (a
 * tie group, e.g. two fees of the same amount) were left in an order the
 * key does not fix. So the candidates are that sorted order with every
 * permutation inside each tie group: prod(size_g!) orders, 1 or 2 for a
 * listing, instead of n!.
 */
export function* tieGroupOrders(items: HashItem[]): Generator<number[]> {
  const amount = (item: HashItem): bigint => {
    try {
      return storedUint(item.startAmount).toBigInt();
    } catch {
      return -1n;
    }
  };
  const key = (i: number) => [Number(items[i].itemType), amount(items[i])] as const;
  const sorted = items
    .map((_, i) => i)
    .sort((a, b) => {
      const [ta, aa] = key(a);
      const [tb, ab] = key(b);
      if (ta !== tb) return tb - ta;
      if (aa !== ab) return aa > ab ? -1 : 1;
      return a - b;
    });
  const groups: number[][] = [];
  for (const i of sorted) {
    const last = groups[groups.length - 1];
    const [t, a] = key(i);
    if (last && key(last[0])[0] === t && key(last[0])[1] === a) last.push(i);
    else groups.push([i]);
  }
  function* expand(g: number): Generator<number[]> {
    if (g === groups.length) {
      yield [];
      return;
    }
    for (const perm of permutations(groups[g].length)) {
      const head = perm.map((p) => groups[g][p]);
      for (const rest of expand(g + 1)) yield [...head, ...rest];
    }
  }
  yield* expand(0);
}

/**
 * Finds the order of the stored items (per side, as given) under which the
 * stored parameters hash to `storedHash`: positions into `offer` /
 * `consideration`, in signed order. Tries the given order first, then the
 * tie-group orders of the old sort (review 7 Y7), then every order of the
 * items of each side, at most MAX_ITEM_ORDERS combinations; a permutation
 * of items that are equal in every hashed field gives the same hash, so any
 * match is the signed order. Yields to the event loop while it searches and
 * stops after `deadlineMs` ("deferred").
 */
export const findSignedItemOrder = async (
  order: HashOrder,
  offer: HashItem[],
  consideration: HashItem[],
  storedHash: string,
  options: { deadlineMs?: number } = {},
): Promise<ItemOrderSearch> => {
  let offerHashes: string[];
  let considerationHashes: string[];
  try {
    offerHashes = offer.map((item) => itemHash(item, 0));
    considerationHashes = consideration.map((item) => itemHash(item, 1));
    orderHashFromItemHashes(order, [], []); // the order-level values are hashable
  } catch (error) {
    return { outcome: 'unhashable', reason: `${(error as Error).message}` };
  }
  const combinations = factorial(offer.length) * factorial(consideration.length);
  if (combinations > MAX_ITEM_ORDERS) {
    return {
      outcome: 'unhashable',
      reason: `${offer.length} offer and ${consideration.length} consideration items: ${combinations} item orders, more than ${MAX_ITEM_ORDERS}`,
    };
  }
  const deadline = Date.now() + (options.deadlineMs ?? SEARCH_BUDGET_MS);
  let tried = 0;
  const hashWith = orderHasher(order);
  const attempt = (o: number[], c: number[]) => {
    tried += 1;
    return sameHash(
      hashWith(
        o.map((i) => offerHashes[i]),
        c.map((i) => considerationHashes[i]),
      ),
      storedHash,
    );
  };
  const identity = (n: number) => Array.from({ length: n }, (_, i) => i);
  // 1. the order the rows were read in; 2. the old sort's tie groups
  const likely: [number[], number[]][] = [[identity(offer.length), identity(consideration.length)]];
  const offerTies = [...tieGroupOrders(offer)];
  for (const o of offerTies) {
    for (const c of tieGroupOrders(consideration)) {
      likely.push([o, c]);
      if (likely.length > MAX_ITEM_ORDERS) break;
    }
    if (likely.length > MAX_ITEM_ORDERS) break;
  }
  const phases: Iterable<[number[], number[]]>[] = [
    likely,
    (function* everyOrder(): Generator<[number[], number[]]> {
      for (const o of permutations(offer.length)) {
        for (const c of permutations(consideration.length)) yield [o, c];
      }
    })(),
  ];
  for (const phase of phases) {
    for (const [o, c] of phase) {
      if (attempt(o, c)) {
        return { outcome: 'matched', offer: o, consideration: c, tried };
      }
      if (tried % SEARCH_YIELD_EVERY === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (Date.now() >= deadline) {
          return {
            outcome: 'deferred',
            tried,
            reason: `search stopped after ${tried} item orders (time box ${options.deadlineMs ?? SEARCH_BUDGET_MS} ms); looked at again at the next start`,
          };
        }
      }
    }
  }
  return { outcome: 'no-match', tried };
};
