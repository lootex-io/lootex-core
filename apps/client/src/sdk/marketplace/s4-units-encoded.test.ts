/**
 * Review fixes 9, S4 (class A): the units checked against the trade intent and
 * shown to the user must be the units the Seaport transaction encodes. With
 * `unitsToFill` unset, unitsOf decided "all that is left" (the order book's
 * availableAmount) while the encoder signed 1/1 = the whole original quantity.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeFunctionData, zeroAddress, zeroHash } from 'viem';
import { describe, expect, it } from 'vitest';
import { getFulfillerSummary } from '../order/shape-check';
import { assertTradeIntents } from '../order/trade-intent';
import type { LootexOrder } from '../order/types';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import { ItemType } from '../seaport/types';
import { buildFulfillTransaction, getFulfillerItems } from './fulfill-orders';
import { getAdvancedOrderNumeratorDenominator } from './helpers/get-advanced-orders';

const seaport = '0xA313D4f11e69A320A68167E7aAfacEA8F3413593';
const seller = '0x1000000000000000000000000000000000000001';
const buyer = '0x2000000000000000000000000000000000000002';
const feeRecipient = '0x3000000000000000000000000000000000000003';
const nft = '0x7210000000000000000000000000000000000000';
const weth = '0x4200000000000000000000000000000000000006';

type Units = { quantity: bigint; available?: bigint; unitsToFill?: bigint };

const base = (
  category: 'listing' | 'offer',
  offerer: string,
  hash: string,
  offer: unknown[],
  consideration: unknown[],
  unitsToFill?: bigint,
) =>
  ({
    hash,
    chainId: 1868,
    exchangeAddress: seaport,
    category,
    offerer,
    offerType: 'Normal',
    considerationCriteria: [],
    ...(unitsToFill !== undefined ? { unitsToFill } : {}),
    seaportOrder: {
      signature: `0x${'ab'.repeat(65)}`,
      parameters: {
        offerer,
        zone: zeroAddress,
        zoneHash: zeroHash,
        conduitKey: zeroHash,
        orderType: 1,
        startTime: String(Math.floor(Date.now() / 1000) - 60),
        endTime: String(Math.floor(Date.now() / 1000) + 3600),
        salt: '1',
        counter: '0',
        offer,
        consideration,
        totalOriginalConsiderationItems: consideration.length,
      },
    },
  }) as unknown as LootexOrder;

const avail = (available?: bigint) =>
  available === undefined ? {} : { availableAmount: available.toString() };

/** ERC-1155 listing: `quantity` units for 98 wei each to the seller, 2 to a fee */
const listing1155 = (
  { quantity, available, unitsToFill }: Units,
  hash = `0x${'11'.repeat(32)}`,
) =>
  base(
    'listing',
    seller,
    hash,
    [
      {
        itemType: ItemType.ERC1155,
        token: nft,
        identifierOrCriteria: '1',
        startAmount: quantity.toString(),
        endAmount: quantity.toString(),
        ...avail(available),
      },
    ],
    [
      {
        itemType: ItemType.NATIVE,
        token: zeroAddress,
        identifierOrCriteria: '0',
        startAmount: (98n * quantity).toString(),
        endAmount: (98n * quantity).toString(),
        recipient: seller,
      },
      {
        itemType: ItemType.NATIVE,
        token: zeroAddress,
        identifierOrCriteria: '0',
        startAmount: (2n * quantity).toString(),
        endAmount: (2n * quantity).toString(),
        recipient: feeRecipient,
      },
    ],
    unitsToFill,
  );

/** WETH offer for `quantity` units of an ERC-1155, 100 wei each, 2 per unit fee */
const offer1155 = (
  { quantity, available, unitsToFill }: Units,
  hash = `0x${'22'.repeat(32)}`,
) =>
  base(
    'offer',
    buyer,
    hash,
    [
      {
        itemType: ItemType.ERC20,
        token: weth,
        identifierOrCriteria: '0',
        startAmount: (100n * quantity).toString(),
        endAmount: (100n * quantity).toString(),
      },
    ],
    [
      {
        itemType: ItemType.ERC1155,
        token: nft,
        identifierOrCriteria: '7',
        startAmount: quantity.toString(),
        endAmount: quantity.toString(),
        recipient: buyer,
        ...avail(available),
      },
      {
        itemType: ItemType.ERC20,
        token: weth,
        identifierOrCriteria: '0',
        startAmount: (2n * quantity).toString(),
        endAmount: (2n * quantity).toString(),
        recipient: feeRecipient,
      },
    ],
    unitsToFill,
  );

type Encoded = { numerator: bigint; denominator: bigint };

/** the numerator/denominator of each AdvancedOrder in the transaction */
const encodedFractions = (orders: LootexOrder[], accountAddress: `0x${string}`) => {
  const tx = buildFulfillTransaction({ orders, accountAddress, seaportAddress: seaport });
  const { functionName, args } = decodeFunctionData({ abi: SEAPORT_1_6_ABI, data: tx.data });
  const advanced =
    functionName === 'fulfillAdvancedOrder'
      ? [args?.[0] as Encoded]
      : (args?.[0] as unknown as Encoded[]);
  return { tx, advanced };
};

/** units the encoded fraction makes Seaport trade, for an order of `quantity` */
const unitsEncoded = ({ numerator, denominator }: Encoded, quantity: bigint) => {
  expect((numerator * quantity) % denominator).toBe(0n);
  return (numerator * quantity) / denominator;
};

describe('S4: units checked == units encoded (unitsToFill unset, partly filled ERC-1155)', () => {
  it('listing of 10 with 3 left: checks and charges 3, and encodes 3', () => {
    const order = listing1155({ quantity: 10n, available: 3n });
    const summary = getFulfillerSummary(order);
    expect(summary.units).toBe(3n);
    const { tx, advanced } = encodedFractions([order], buyer);
    expect(tx.value).toBe(300n);
    expect(unitsEncoded(advanced[0], 10n)).toBe(summary.units);
  });

  it('offer for 10 with 3 left: checks and hands over 3, and encodes 3', () => {
    const order = offer1155({ quantity: 10n, available: 3n });
    const summary = getFulfillerSummary(order);
    expect(summary.units).toBe(3n);
    const nftHandedOver = getFulfillerItems([order]).find(
      (item) => item.itemType === ItemType.ERC1155,
    )?.amount;
    expect(nftHandedOver).toBe(3n);
    const { advanced } = encodedFractions([order], seller);
    expect(unitsEncoded(advanced[0], 10n)).toBe(summary.units);
  });

  it('cart of two listings (10 with 3 left, 4 with 4 left): encodes 3 and 4', () => {
    const orders = [
      listing1155({ quantity: 10n, available: 3n }, `0x${'11'.repeat(32)}`),
      listing1155({ quantity: 4n }, `0x${'33'.repeat(32)}`),
    ];
    const { tx, advanced } = encodedFractions(orders, buyer);
    expect(tx.value).toBe(700n);
    expect(unitsEncoded(advanced[0], 10n)).toBe(3n);
    expect(unitsEncoded(advanced[1], 4n)).toBe(4n);
  });
});

// ---------------------------------------------------------------------------
// Property over an enumerated grid (fast-check is not a client devDependency,
// so every case of the grid is enumerated instead of sampled).
// ---------------------------------------------------------------------------

const MAX_QUANTITY = 6n;
const range = (from: bigint, to: bigint) => {
  const out: bigint[] = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
};
const grid = (maxQuantity: bigint): Units[] =>
  range(1n, maxQuantity).flatMap((quantity) =>
    [undefined, ...range(0n, quantity)].flatMap((available) =>
      [undefined, ...range(0n, quantity + 1n)].map((unitsToFill) => ({
        quantity,
        available,
        unitsToFill,
      })),
    ),
  );

/** the independent model: the units to fill, or undefined when refused */
const expectedUnits = ({ quantity, available, unitsToFill }: Units) => {
  const left = available !== undefined && available < quantity ? available : quantity;
  const units = unitsToFill ?? left;
  if (units <= 0n || units > quantity) return undefined;
  if (available !== undefined && units > available) return undefined;
  return units;
};

const intentFor = (order: LootexOrder, units: bigint) => {
  const listing = order.category === 'listing';
  return {
    orderHash: order.hash,
    contract: nft,
    tokenId: listing ? '1' : '7',
    units,
    currency: listing ? zeroAddress : weth,
    pays: listing ? 100n * units : 2n * units,
    receives: listing ? 0n : 100n * units,
  };
};

const shapes = [
  { name: 'listing', make: listing1155, account: buyer },
  { name: 'offer', make: offer1155, account: seller },
] as const;

describe('S4 property: encoded units == checked units == value / approval units', () => {
  for (const { name, make, account } of shapes) {
    it(`${name}: every (quantity, available, unitsToFill) of the grid`, () => {
      let accepted = 0;
      let refused = 0;
      for (const units of grid(MAX_QUANTITY)) {
        const order = make(units);
        const want = expectedUnits(units);
        const label = JSON.stringify(units, (_, v) => (typeof v === 'bigint' ? `${v}` : v));
        if (want === undefined) {
          // refused before anything is encoded
          expect(() => getFulfillerSummary(order), label).toThrow();
          expect(() => encodedFractions([order], account), label).toThrow();
          expect(() => assertTradeIntents([order], [intentFor(order, 1n)]), label).toThrow();
          refused++;
          continue;
        }
        const summary = getFulfillerSummary(order);
        expect(summary.units, label).toBe(want);
        // the trade-intent check accepts exactly these units
        expect(() => assertTradeIntents([order], [intentFor(order, want)]), label).not.toThrow();
        const { tx, advanced } = encodedFractions([order], account);
        expect(unitsEncoded(advanced[0], units.quantity), label).toBe(want);
        if (units.quantity === 1n) expect(advanced[0], label).toEqual({ ...advanced[0], numerator: 1n, denominator: 1n });
        const items = getFulfillerItems([order]);
        if (name === 'listing') {
          expect(tx.value, label).toBe(summary.pays);
          expect(tx.value, label).toBe(100n * want);
        } else {
          expect(tx.value, label).toBe(0n);
          // the NFT the fulfiller hands over (its approval) and the fees it pays
          expect(items.find((i) => i.itemType === ItemType.ERC1155)?.amount, label).toBe(want);
          expect(items.find((i) => i.itemType === ItemType.ERC20)?.amount, label).toBe(2n * want);
        }
        accepted++;
      }
      expect(accepted).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
    });

    it(`${name} cart: every pair of the grid (quantity <= 3)`, () => {
      const cases = grid(3n);
      for (const a of cases) {
        for (const b of cases) {
          const orders = [make(a, `0x${'aa'.repeat(32)}`), make(b, `0x${'bb'.repeat(32)}`)];
          const wantA = expectedUnits(a);
          const wantB = expectedUnits(b);
          if (wantA === undefined || wantB === undefined) {
            expect(() => encodedFractions(orders, account)).toThrow();
            continue;
          }
          const { tx, advanced } = encodedFractions(orders, account);
          expect(unitsEncoded(advanced[0], a.quantity)).toBe(wantA);
          expect(unitsEncoded(advanced[1], b.quantity)).toBe(wantB);
          expect(tx.value).toBe(name === 'listing' ? 100n * (wantA + wantB) : 0n);
          if (name === 'offer') {
            // same token id: the NFT items merge into one approval amount
            expect(
              getFulfillerItems(orders).find((i) => i.itemType === ItemType.ERC1155)?.amount,
            ).toBe(wantA + wantB);
          }
        }
      }
    });
  }
});

describe('S4 guard: the encoder never infers units', () => {
  it('getAdvancedOrderNumeratorDenominator requires units (type and run time)', () => {
    // @ts-expect-error -- units are a required argument
    expect(() => getAdvancedOrderNumeratorDenominator(10n)).toThrow(/Cannot fill/);
    expect(() =>
      getAdvancedOrderNumeratorDenominator(10n, undefined as unknown as bigint),
    ).toThrow(/Cannot fill/);
    expect(getAdvancedOrderNumeratorDenominator(10n, 4n)).toEqual({ numerator: 2n, denominator: 5n });
  });

  it('every call of the encoder in the SDK passes units decided by unitsOf', () => {
    const root = join(__dirname, '..', '..');
    const sources = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
      (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file),
    );
    const calls = sources.flatMap((file) => {
      const text = readFileSync(join(root, file), 'utf8');
      return [...text.matchAll(/\bgetAdvancedOrders\(([\s\S]*?)\);/g)]
        .filter((m) => !/=>|function/.test(text.slice(m.index - 30, m.index)))
        .map((m) => ({ file, args: m[1] }));
    });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.args, call.file).toMatch(/units:\s*unitsOf\(/);
  });
});
