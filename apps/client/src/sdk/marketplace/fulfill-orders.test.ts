import { decodeFunctionData, zeroAddress, zeroHash } from 'viem';
import { describe, expect, it } from 'vitest';
import type { LootexOrder, LootexSeaportOrder } from '../order/types';
import type { UsableOrder } from '../order/usable';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import { ItemType } from '../seaport/types';
import {
  assertFulfillTransaction,
  buildFulfillTransaction,
  getFulfillerItems,
  sumNativeConsideration,
} from './fulfill-orders';
import { shapeCheckOrders } from '../order/shape-check';

const seaport = '0xA313D4f11e69A320A68167E7aAfacEA8F3413593';
const seller = '0x1000000000000000000000000000000000000001';
const buyer = '0x2000000000000000000000000000000000000002';
const feeRecipient = '0x3000000000000000000000000000000000000003';
const nft = '0x7210000000000000000000000000000000000000';
const weth = '0x4200000000000000000000000000000000000006';

const order = (overrides: {
  category: 'listing' | 'offer';
  offer: LootexSeaportOrder['parameters']['offer'];
  consideration: LootexSeaportOrder['parameters']['consideration'];
  offerer: `0x${string}`;
  hash?: `0x${string}`;
  unitsToFill?: bigint;
  offerType?: 'Normal' | 'Collection';
  considerationCriteria?: LootexOrder['considerationCriteria'];
}) =>
  ({
    hash: overrides.hash ?? `0x${'11'.repeat(32)}`,
    chainId: 1868,
    exchangeAddress: seaport,
    category: overrides.category,
    offerer: overrides.offerer,
    offerType: overrides.offerType ?? 'Normal',
    unitsToFill: overrides.unitsToFill,
    considerationCriteria: overrides.considerationCriteria ?? [],
    seaportOrder: {
      signature: `0x${'ab'.repeat(65)}`,
      parameters: {
        offerer: overrides.offerer,
        zone: zeroAddress,
        zoneHash: zeroHash,
        conduitKey: zeroHash,
        orderType: 1,
        startTime: String(Math.floor(Date.now() / 1000) - 60),
        endTime: String(Math.floor(Date.now() / 1000) + 3600),
        salt: '1',
        counter: '0',
        offer: overrides.offer,
        consideration: overrides.consideration,
        totalOriginalConsiderationItems: overrides.consideration.length,
      },
    },
  }) as unknown as UsableOrder;

const nativeListing = (tokenId: string, hash?: `0x${string}`) =>
  order({
    category: 'listing',
    offerer: seller,
    hash,
    offer: [
      {
        itemType: ItemType.ERC721,
        token: nft,
        identifierOrCriteria: tokenId,
        startAmount: '1',
        endAmount: '1',
      },
    ],
    consideration: [
      {
        itemType: ItemType.NATIVE,
        token: zeroAddress,
        identifierOrCriteria: '0',
        startAmount: '980',
        endAmount: '980',
        recipient: seller,
      },
      {
        itemType: ItemType.NATIVE,
        token: zeroAddress,
        identifierOrCriteria: '0',
        startAmount: '20',
        endAmount: '20',
        recipient: feeRecipient,
      },
    ],
  });

const wethOffer = order({
  category: 'offer',
  offerer: buyer,
  offer: [
    {
      itemType: ItemType.ERC20,
      token: weth,
      identifierOrCriteria: '0',
      startAmount: '1000',
      endAmount: '1000',
    },
  ],
  consideration: [
    {
      itemType: ItemType.ERC721,
      token: nft,
      identifierOrCriteria: '7',
      startAmount: '1',
      endAmount: '1',
      recipient: buyer,
    },
    {
      itemType: ItemType.ERC20,
      token: weth,
      identifierOrCriteria: '0',
      startAmount: '20',
      endAmount: '20',
      recipient: feeRecipient,
    },
  ],
});

describe('buildFulfillTransaction', () => {
  it('buys a single native listing with fulfillAdvancedOrder', () => {
    const tx = buildFulfillTransaction({
      orders: [nativeListing('1')],
      accountAddress: buyer,
      seaportAddress: seaport,
    });

    expect(tx.to).toBe(seaport);
    expect(tx.value).toBe(1000n);

    const { functionName, args } = decodeFunctionData({
      abi: SEAPORT_1_6_ABI,
      data: tx.data,
    });
    expect(functionName).toBe('fulfillAdvancedOrder');
    // [advancedOrder, criteriaResolvers, fulfillerConduitKey, recipient]
    expect(args?.[1]).toEqual([]);
    expect(args?.[2]).toBe(zeroHash);
    expect(args?.[3]).toBe(buyer);
  });

  it('sweeps several listings with fulfillAvailableAdvancedOrders', () => {
    const orders = [
      nativeListing('1', `0x${'11'.repeat(32)}`),
      nativeListing('2', `0x${'22'.repeat(32)}`),
    ];
    const tx = buildFulfillTransaction({
      orders,
      accountAddress: buyer,
      seaportAddress: seaport,
    });

    expect(tx.value).toBe(2000n);

    const { functionName, args } = decodeFunctionData({
      abi: SEAPORT_1_6_ABI,
      data: tx.data,
    });
    expect(functionName).toBe('fulfillAvailableAdvancedOrders');
    // one offer item and two consideration items per order, never aggregated
    expect((args?.[2] as unknown[]).length).toBe(2);
    expect((args?.[3] as unknown[]).length).toBe(4);
    expect(args?.[4]).toBe(zeroHash);
    expect(args?.[5]).toBe(buyer);
    expect(args?.[6]).toBe(2n);
  });

  it('accepts an offer without sending value', () => {
    const tx = buildFulfillTransaction({
      orders: [wethOffer],
      accountAddress: seller,
      seaportAddress: seaport,
    });

    expect(tx.value).toBe(0n);
    expect(
      decodeFunctionData({ abi: SEAPORT_1_6_ABI, data: tx.data }).args?.[3],
    ).toBe(seller);
  });

  it('resolves the token of a collection offer', () => {
    const collectionOffer = order({
      category: 'offer',
      offerer: buyer,
      offerType: 'Collection',
      considerationCriteria: [{ identifier: '42', proof: [] }],
      offer: wethOffer.seaportOrder.parameters.offer,
      consideration: [
        {
          itemType: ItemType.ERC721_WITH_CRITERIA,
          token: nft,
          identifierOrCriteria: '0',
          startAmount: '1',
          endAmount: '1',
          recipient: buyer,
        },
      ],
    });

    const { args } = decodeFunctionData({
      abi: SEAPORT_1_6_ABI,
      data: buildFulfillTransaction({
        orders: [collectionOffer],
        accountAddress: seller,
        seaportAddress: seaport,
      }).data,
    });

    expect(args?.[1]).toEqual([
      {
        orderIndex: 0n,
        side: 1,
        index: 0n,
        identifier: 42n,
        criteriaProof: [],
      },
    ]);
  });

  it('rejects orders of another exchange', () => {
    const foreign = {
      ...nativeListing('1'),
      exchangeAddress: '0x0000000000000068F116a894984e2DB1123eB395',
    } as LootexOrder;

    expect(() =>
      buildFulfillTransaction({
        orders: [foreign],
        accountAddress: buyer,
        seaportAddress: seaport,
      }),
    ).toThrow(/not on the configured Seaport/);
  });
});

describe('getFulfillerItems', () => {
  it('scales a partial fill and sums the native price', () => {
    const erc1155Listing = order({
      category: 'listing',
      offerer: seller,
      unitsToFill: 2n,
      offer: [
        {
          itemType: ItemType.ERC1155,
          token: nft,
          identifierOrCriteria: '1',
          startAmount: '10',
          endAmount: '10',
        },
      ],
      consideration: nativeListing('1').seaportOrder.parameters.consideration,
    });

    expect(sumNativeConsideration([erc1155Listing])).toBe(200n);
  });

  it('makes the seller provide the NFT and the fee currency of an offer', () => {
    expect(getFulfillerItems([wethOffer])).toEqual([
      {
        itemType: ItemType.ERC721,
        token: nft,
        identifierOrCriteria: '7',
        amount: 1n,
      },
      {
        itemType: ItemType.ERC20,
        token: weth,
        identifierOrCriteria: '0',
        amount: 20n,
      },
    ]);
  });
});

describe('assertFulfillTransaction', () => {
  const orders = shapeCheckOrders([nativeListing('1')]);

  it('passes for the transaction that was built', () => {
    const transaction = buildFulfillTransaction({
      orders,
      accountAddress: buyer,
      seaportAddress: seaport,
    });

    expect(() =>
      assertFulfillTransaction({ transaction, orders, seaportAddress: seaport }),
    ).not.toThrow();
  });

  it('refuses another target or another value', () => {
    expect(() =>
      assertFulfillTransaction({
        transaction: { to: buyer, value: 1000n },
        orders,
        seaportAddress: seaport,
      }),
    ).toThrow(/not the configured Seaport/);

    expect(() =>
      assertFulfillTransaction({
        transaction: { to: seaport, value: 999n },
        orders,
        seaportAddress: seaport,
      }),
    ).toThrow(/does not match/);
  });
});

describe('orders of a shape the marketplace does not create are refused (R1, R2, G13)', () => {
  const build = (o: LootexOrder, account: `0x${string}` = buyer) => () =>
    buildFulfillTransaction({
      orders: [o],
      accountAddress: account,
      seaportAddress: seaport,
    });
  const attacker = '0x9000000000000000000000000000000000000009';
  const consideration = wethOffer.seaportOrder.parameters.consideration;

  it('R1: an offer whose fees exceed what it pays, or that pays a second token, or asks for a second NFT', () => {
    const extra = (item: (typeof consideration)[number]) =>
      order({
        category: 'offer',
        offerer: buyer,
        offer: wethOffer.seaportOrder.parameters.offer,
        consideration: [consideration[0], item],
      });
    for (const bad of [
      extra({ ...consideration[1], startAmount: '50000', endAmount: '50000', recipient: attacker }),
      extra({ ...consideration[1], token: '0x5000000000000000000000000000000000000005' }),
      extra({ ...consideration[0], identifierOrCriteria: '8' }),
    ]) {
      expect(build(bad, seller)).toThrow(/shape/);
      expect(() => getFulfillerItems([bad])).toThrow(/shape/);
    }
  });

  it("R2a: a listing that also asks for one of the buyer's NFTs", () => {
    const bad = order({
      category: 'listing',
      offerer: seller,
      offer: nativeListing('1').seaportOrder.parameters.offer,
      consideration: [
        ...nativeListing('1').seaportOrder.parameters.consideration,
        { ...consideration[0], identifierOrCriteria: '99', recipient: seller },
      ],
    });
    expect(build(bad)).toThrow(/shape/);
  });

  it('R2b: a listing whose amount changes over time', () => {
    const listing = nativeListing('1');
    const [first, ...rest] = listing.seaportOrder.parameters.consideration;
    const bad = order({
      category: 'listing',
      offerer: seller,
      offer: listing.seaportOrder.parameters.offer,
      consideration: [{ ...first, endAmount: '1000000' }, ...rest],
    });
    expect(build(bad)).toThrow(/shape/);
  });

  it('a listing never asks the buyer for an NFT approval', () => {
    const items = getFulfillerItems([nativeListing('1')]);
    expect(items.every((item) => item.itemType === ItemType.NATIVE)).toBe(true);
  });

  it('an order stated to be the other category', () => {
    expect(build({ ...wethOffer, category: 'listing' } as LootexOrder, seller)).toThrow(/not a listing/);
  });

  it('G13: 0 units is not "everything"', () => {
    expect(build({ ...nativeListing('1'), unitsToFill: 0n } as LootexOrder)).toThrow(/units/);
    expect(build({ ...nativeListing('1'), unitsToFill: 2n } as LootexOrder)).toThrow(/units/);
  });

  it('the wallet transaction can only be built from shape-checked orders', () => {
    expect(() =>
      assertFulfillTransaction({
        transaction: { to: seaport, value: 1000n },
        // @ts-expect-error a plain LootexOrder[] is not ShapeCheckedOrder[]
        orders: [nativeListing('1')],
        seaportAddress: seaport,
      }),
    ).toThrow(/not shape-checked/);
  });
});
