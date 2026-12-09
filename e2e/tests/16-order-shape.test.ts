/**
 * Order shape (review findings R1, R2, G3–G6): the server stores, and the
 * client fulfils, only orders shaped like the ones this marketplace creates.
 *
 * Each attack is signed by the attacker exactly as Seaport expects (so the
 * signature and the order hash are valid), posted to the API, and then — as a
 * second line of defence — handed straight to the client's fulfilment code as
 * if the order book had returned it (a row inserted behind the API's back).
 * Before the fix the API stored the order and the victim lost funds through
 * the product's own fulfilment code.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  encodeFunctionData,
  erc20Abi,
  erc721Abi,
  maxUint256,
  parseEther,
  zeroAddress,
  zeroHash,
} from 'viem';

import { EIP_712_ORDER_TYPE } from '@/sdk/seaport/constants';
import { getOrderHash } from '@/sdk/seaport/get-order-hash';
import type { OrderComponents } from '@/sdk/seaport/types';
import type { LootexOrder } from '@/sdk/order/types';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import {
  ERC721_BURNABLE,
  SEAPORT_1_6_ABI,
  SEAPORT_ADDRESS,
  WETH,
  addressOf,
  apiClient,
  buy,
  chainId,
  freshErc721,
  fulfill,
  list,
  makeOffer,
  marketplace,
  publicClient,
  sendTransaction,
  statusOf,
  wallets,
  wethBalance,
  wrapEth,
  orderStatus,
  ERC1155,
  erc1155Balance,
  ethBalance,
  freshErc1155,
  loadOrders,
} from '../helpers/harness';

const { seller, buyer, bidder, bidder2, seller2, stranger } = wallets;
type Wallet = typeof seller;
type Body = Parameters<typeof apiClient.orders.createOrder>[0];

const now = () => Math.floor(Date.now() / 1000);

/** Signs arbitrary order components the way Seaport verifies them (no SDK shape rules). */
const signRaw = async (
  w: Wallet,
  parts: Omit<OrderComponents, 'offerer' | 'counter' | 'totalOriginalConsiderationItems'>,
) => {
  const counter = await publicClient.readContract({
    address: SEAPORT_ADDRESS,
    abi: SEAPORT_1_6_ABI,
    functionName: 'getCounter',
    args: [addressOf(w)],
  });
  const components: OrderComponents = {
    ...parts,
    offerer: addressOf(w),
    counter: counter.toString(),
    totalOriginalConsiderationItems: parts.consideration.length,
  };
  const signature = await w.signTypedData({
    domain: {
      name: 'Seaport',
      version: '1.6',
      chainId,
      verifyingContract: SEAPORT_ADDRESS,
    },
    types: EIP_712_ORDER_TYPE,
    primaryType: 'OrderComponents',
    message: components as never,
  });
  return { components, signature, hash: getOrderHash(components) };
};

const bodyOf = (
  signed: Awaited<ReturnType<typeof signRaw>>,
  category: 'LISTING' | 'OFFER',
): Body =>
  ({
    ...signed.components,
    signature: signed.signature,
    hash: signed.hash,
    exchangeAddress: SEAPORT_ADDRESS.toLowerCase() as `0x${string}`,
    category,
    chainId: chainId.toString(),
    counter: signed.components.counter.toString(),
  }) as Body;

/**
 * The malicious order as the order book would hand it to the purchase /
 * accept-offer modal: a real order of the API with its Seaport part replaced.
 */
const injected = (
  template: LootexOrder,
  signed: Awaited<ReturnType<typeof signRaw>>,
  offerer: Wallet,
): LootexOrder => ({
  ...template,
  hash: signed.hash,
  offerer: addressOf(offerer).toLowerCase() as `0x${string}`,
  seaportOrder: {
    parameters: {
      ...(signed.components as LootexOrder['seaportOrder']['parameters']),
    },
    signature: signed.signature,
  } as LootexOrder['seaportOrder'],
  unitsToFill: 1n,
});

const item = (
  itemType: number,
  token: `0x${string}`,
  identifierOrCriteria: string,
  start: bigint,
  end: bigint = start,
) => ({
  itemType,
  token,
  identifierOrCriteria,
  startAmount: start.toString(),
  endAmount: end.toString(),
});

const approveWethMax = async (w: Wallet) =>
  sendTransaction(w, {
    to: WETH.address,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SEAPORT_ADDRESS, maxUint256],
    }),
  });

const approveNftsForAll = async (w: Wallet) =>
  sendTransaction(w, {
    to: ERC721_BURNABLE,
    data: encodeFunctionData({
      abi: erc721Abi,
      functionName: 'setApprovalForAll',
      args: [SEAPORT_ADDRESS, true],
    }),
  });

const ownerOf721 = (tokenId: bigint) =>
  publicClient.readContract({
    address: ERC721_BURNABLE,
    abi: erc721Abi,
    functionName: 'ownerOf',
    args: [tokenId],
  });

const base = () => ({
  zone: zeroAddress,
  zoneHash: zeroHash,
  conduitKey: zeroHash,
  orderType: 1,
  startTime: (now() - 60).toString(),
  endTime: (now() + 3600).toString(),
  salt: `0x${Date.now().toString(16).padStart(64, '0')}`,
});

describe('16. orders the marketplace does not create are refused by the API and by the client', () => {
  // the SDK's request helper logs every failed call; here they are expected
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('R1: an offer whose consideration charges the acceptor extra WETH is refused, and the victim keeps its WETH', async () => {
    // the victim: holds an NFT, has WETH and a standing max approval to Seaport
    const tokenId = await freshErc721(addressOf(seller));
    await wrapEth(seller, '0.1');
    await approveWethMax(seller);
    await wrapEth(bidder, '0.01');
    await approveWethMax(bidder);

    // offer 0.001 WETH for the NFT, but the consideration also takes 0.05 WETH
    // from the acceptor and sends it to a second attacker address
    const signed = await signRaw(bidder, {
      ...base(),
      offer: [item(1, WETH.address, '0', parseEther('0.001'))],
      consideration: [
        { ...item(2, ERC721_BURNABLE, tokenId.toString(), 1n), recipient: addressOf(bidder) },
        { ...item(1, WETH.address, '0', parseEther('0.05')), recipient: addressOf(stranger) },
      ],
    });
    expect(await statusOf(() => apiClient.orders.createOrder(bodyOf(signed, 'OFFER')))).toBe(400);

    // the client refuses it too when it is handed the order directly
    const template = await makeOffer(bidder, {
      tokenId: await freshErc721(addressOf(seller)),
      price: '0.0001',
      contract: ERC721_BURNABLE,
    });
    const order = injected(template, signed, bidder);
    const before = await wethBalance(addressOf(seller));
    await expect(fulfill(seller, [order], { sync: false })).rejects.toThrow(/shape|refus/i);
    expect(await wethBalance(addressOf(seller))).toBe(before);
    expect((await ownerOf721(tokenId)).toLowerCase()).toBe(addressOf(seller).toLowerCase());
  });

  it("R2a: a listing that also takes one of the buyer's NFTs is refused, and the buyer keeps it", async () => {
    const listed = await freshErc721(addressOf(seller2));
    const victims = await freshErc721(addressOf(buyer));
    // the buyer has listed on this collection before: Seaport may move its NFTs
    await approveNftsForAll(buyer);
    await approveNftsForAll(seller2);

    const signed = await signRaw(seller2, {
      ...base(),
      offer: [item(2, ERC721_BURNABLE, listed.toString(), 1n)],
      consideration: [
        { ...item(0, zeroAddress, '0', parseEther('0.01')), recipient: addressOf(seller2) },
        { ...item(2, ERC721_BURNABLE, victims.toString(), 1n), recipient: addressOf(seller2) },
      ],
    });
    expect(await statusOf(() => apiClient.orders.createOrder(bodyOf(signed, 'LISTING')))).toBe(400);

    const template = await list(seller2, { tokenId: await freshErc721(addressOf(seller2)), price: '0.5', contract: ERC721_BURNABLE });
    const order = injected(template, signed, seller2);
    await expect(fulfill(buyer, [order], { sync: false })).rejects.toThrow(/shape|refus/i);
    expect((await ownerOf721(victims)).toLowerCase()).toBe(addressOf(buyer).toLowerCase());
  });

  it('R2b: a WETH listing whose price rises towards its end time is refused, and the buyer keeps its WETH', async () => {
    const listed = await freshErc721(addressOf(seller2));
    await approveNftsForAll(seller2);
    await wrapEth(buyer, '2');
    await approveWethMax(buyer);

    const start = now() - 3000;
    const signed = await signRaw(seller2, {
      ...base(),
      startTime: start.toString(),
      endTime: (now() + 60).toString(),
      offer: [item(2, ERC721_BURNABLE, listed.toString(), 1n)],
      consideration: [
        {
          ...item(1, WETH.address, '0', parseEther('0.01'), parseEther('1')),
          recipient: addressOf(seller2),
        },
      ],
    });
    expect(await statusOf(() => apiClient.orders.createOrder(bodyOf(signed, 'LISTING')))).toBe(400);

    const template = await list(seller2, { tokenId: await freshErc721(addressOf(seller2)), price: '0.5', contract: ERC721_BURNABLE });
    const order = injected(template, signed, seller2);
    const before = await wethBalance(addressOf(buyer));
    await expect(fulfill(buyer, [order], { sync: false })).rejects.toThrow(/shape|refus/i);
    expect(await wethBalance(addressOf(buyer))).toBe(before);
  });

  it('R7: a listing paid in two currencies is refused', async () => {
    const listed = await freshErc721(addressOf(seller2));
    const signed = await signRaw(seller2, {
      ...base(),
      offer: [item(2, ERC721_BURNABLE, listed.toString(), 1n)],
      consideration: [
        { ...item(1, WETH.address, '0', 1n), recipient: addressOf(seller2) },
        { ...item(0, zeroAddress, '0', parseEther('0.01')), recipient: addressOf(seller2) },
      ],
    });
    expect(await statusOf(() => apiClient.orders.createOrder(bodyOf(signed, 'LISTING')))).toBe(400);
  });

  it('R6: an itemType sent as a string is refused (nested validation)', async () => {
    const listed = await freshErc721(addressOf(seller2));
    const signed = await signRaw(seller2, {
      ...base(),
      offer: [item(2, ERC721_BURNABLE, listed.toString(), 1n)],
      consideration: [{ ...item(0, zeroAddress, '0', parseEther('0.01')), recipient: addressOf(seller2) }],
    });
    const body = bodyOf(signed, 'LISTING');
    const tampered = {
      ...body,
      offer: body.offer.map((o) => ({ ...o, itemType: '2' })),
    } as unknown as Body;
    expect(await statusOf(() => apiClient.orders.createOrder(tampered))).toBe(400);
  });

  it('G4/G16: zero-amount offers, future start times, conduit keys and zones are refused', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    const offer = (over: Partial<ReturnType<typeof base>>, amount = parseEther('0.001')) =>
      signRaw(bidder, {
        ...base(),
        ...over,
        offer: [item(1, WETH.address, '0', amount)],
        consideration: [
          { ...item(2, ERC721_BURNABLE, tokenId.toString(), 1n), recipient: addressOf(bidder) },
        ],
      });
    const cases = [
      await offer({}, 0n),
      await offer({ startTime: (now() + 7 * 24 * 3600).toString(), endTime: (now() + 8 * 24 * 3600).toString() }),
      await offer({ conduitKey: `0x${'11'.repeat(32)}` }),
      await offer({ zone: addressOf(stranger), orderType: 3 }),
      await offer({ orderType: 2 }),
    ];
    for (const signed of cases) {
      expect(await statusOf(() => apiClient.orders.createOrder(bodyOf(signed, 'OFFER')))).toBe(400);
    }
  });

  it('G5: three offers signed in one go each keep their own amount', async () => {
    const tokens = [
      await freshErc721(addressOf(seller)),
      await freshErc721(addressOf(seller)),
      await freshErc721(addressOf(seller)),
    ];
    await wrapEth(bidder, '0.05');
    const execution = await marketplace.createOrders({
      chainId,
      accountAddress: addressOf(bidder),
      walletClient: bidder,
      orders: tokens.map((tokenId) => ({
        tokenAddress: ERC721_BURNABLE,
        tokenId: tokenId.toString(),
        tokenType: 'ERC721' as const,
        quantity: 1,
        unitPrice: CurrencyAmount.fromFormattedAmount(WETH, '0.01'),
        duration: new Date(Date.now() + 3600_000),
        orderType: 'OFFER' as const,
        fees: [],
      })),
    });
    const create = execution.actions.find((action) => action.type === 'create');
    if (create?.type !== 'create') throw new Error('no create action');
    const { seaportOrders, lootexOrders } = await create.createOrders({
      createOrdersOnOrderbook: true,
      enableBulkOrder: true,
    });
    for (const signed of seaportOrders) {
      expect(signed.parameters.offer[0].startAmount).toBe(parseEther('0.01').toString());
    }
    // and they are stored as offers, not as listings
    expect(lootexOrders.map((order) => order.category)).toEqual(['offer', 'offer', 'offer']);
  });

  it('R11: an offer its bidder can not pay is stored unfunded, not offered', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    // bidder2 holds no WETH beyond what a scenario gives it
    const balance = await wethBalance(addressOf(bidder2));
    const offer = await makeOffer(bidder2, {
      tokenId,
      price: (Number(balance / 10n ** 18n) + 1000).toString(),
      contract: ERC721_BURNABLE,
    });
    expect(orderStatus(offer.hash)).toBe('unfunded');
  });

  it('R14: a zero offerer is refused whatever the signature', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    const signed = await signRaw(bidder, {
      ...base(),
      offer: [item(1, WETH.address, '0', parseEther('0.001'))],
      consideration: [
        { ...item(2, ERC721_BURNABLE, tokenId.toString(), 1n), recipient: zeroAddress },
      ],
    });
    const body = { ...bodyOf(signed, 'OFFER'), offerer: zeroAddress, signature: '0x1234' } as Body;
    expect(await statusOf(() => apiClient.orders.createOrder(body))).toBe(400);
  });

  it('G13: a partial fill of a price that does not divide evenly is exact, and 0 units is refused', async () => {
    const tokenId = await freshErc1155(addressOf(seller), 3n);
    const order = await list(seller, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 3,
      price: '0.0033333333333333333',
    });
    const unit = BigInt(order.seaportOrder.parameters.consideration[0].startAmount) / 3n;
    const [loaded] = await loadOrders([order.hash]);
    await expect(fulfill(buyer, [{ ...loaded, unitsToFill: 0n }], { sync: false })).rejects.toThrow(/units/);
    const before = await ethBalance(addressOf(seller));
    await fulfill(buyer, [{ ...loaded, unitsToFill: 2n }], { sync: false });
    expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(2n);
    expect((await ethBalance(addressOf(seller))) - before).toBe(unit * 2n);
  });

  it('control: an ordinary listing and offer of the product are still accepted and fulfilled', async () => {
    const tokenId = await freshErc721(addressOf(seller));
    const listing = await list(seller, { tokenId, price: '0.01', contract: ERC721_BURNABLE });
    await buy(buyer, [listing.hash]);
    expect((await ownerOf721(tokenId)).toLowerCase()).toBe(addressOf(buyer).toLowerCase());
  });
});
