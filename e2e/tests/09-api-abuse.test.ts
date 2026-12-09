import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SEAPORT_ADDRESS,
  addressOf,
  apiClient,
  cancel,
  chainId,
  giveNft,
  list,
  orderRow,
  signOnly,
  statusOf,
  wallets,
} from '../helpers/harness';

const { seller, stranger } = wallets;

type Signed = Awaited<ReturnType<typeof signOnly>>['seaportOrder'];
type Body = Parameters<typeof apiClient.orders.createOrder>[0];

/** The body `Marketplace.createOrders` posts for a signed listing. */
const body = (signed: Signed, overrides: Partial<Body> = {}): Body => ({
  ...signed.parameters,
  signature: signed.signature,
  hash: signed.orderHash,
  exchangeAddress: SEAPORT_ADDRESS.toLowerCase() as `0x${string}`,
  category: 'LISTING',
  chainId: chainId.toString(),
  counter: signed.parameters.counter.toString(),
  ...overrides,
});

const post = (params: Body) =>
  statusOf(() => apiClient.orders.createOrder(params));
const postBulk = (params: Body[]) =>
  statusOf(() => apiClient.orders.createBulkOrders(params));

/** an item as it was signed (without the API's `availableAmount`) */
const withoutAvailable = <T extends object>(item: T): T => {
  const { availableAmount: _ignored, ...rest } = item as T & { availableAmount?: unknown };
  return rest as T;
};

const flipLastByte = (hex: `0x${string}`) =>
  `${hex.slice(0, -2)}${hex.endsWith('00') ? '01' : '00'}` as `0x${string}`;

describe('9. the order API rejects bad orders with a 4xx and stores nothing', () => {
  // the SDK's request helper logs every failed call; here they are all expected
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('a valid order is accepted (control)', async () => {
    await giveNft(22, addressOf(seller));
    const { seaportOrder } = await signOnly(seller, 'LISTING', {
      tokenId: 22,
      price: '0.03',
    });
    expect(await post(body(seaportOrder))).toBe(200);
    expect(orderRow(seaportOrder.orderHash)?.isFillable).toBe(true);
  });

  it('tampered signature', async () => {
    await giveNft(23, addressOf(seller));
    const { seaportOrder } = await signOnly(seller, 'LISTING', {
      tokenId: 23,
      price: '0.03',
    });
    const r = `0x${'ab'.repeat(32)}${seaportOrder.signature.slice(66)}` as const;
    // v = 0 / 1 instead of 27 / 28: the same signer for some libraries, a bad
    // signature for Seaport
    const lowV = `${seaportOrder.signature.slice(0, -2)}${
      seaportOrder.signature.toLowerCase().endsWith('1b') ? '00' : '01'
    }` as `0x${string}`;
    for (const signature of [
      r,
      flipLastByte(seaportOrder.signature),
      lowV,
      '0x' as const,
    ]) {
      expect(await post(body(seaportOrder, { signature }))).toBe(400);
    }
    // signed by somebody who is not the offerer
    const other = await signOnly(stranger, 'LISTING', { tokenId: 23, price: '0.03' });
    expect(
      await post(body(seaportOrder, { signature: other.seaportOrder.signature })),
    ).toBe(400);
    expect(orderRow(seaportOrder.orderHash)).toBeUndefined();
  });

  it('exchangeAddress that is not the configured Seaport', async () => {
    await giveNft(24, addressOf(seller));
    const { seaportOrder } = await signOnly(seller, 'LISTING', {
      tokenId: 24,
      price: '0.03',
    });
    for (const exchangeAddress of [
      // an address without code: every eth_call to it "succeeds"
      '0x00000000000000000000000000000000000000aa',
      // another real contract on the chain
      '0x4200000000000000000000000000000000000006',
      // canonical Seaport 1.6, not the one this marketplace is configured for
      '0x0000000000000068f116a894984e2db1123eb395',
    ] as const) {
      expect(await post(body(seaportOrder, { exchangeAddress }))).toBe(400);
      expect(await postBulk([body(seaportOrder, { exchangeAddress })])).toBe(400);
    }
    expect(orderRow(seaportOrder.orderHash)).toBeUndefined();
  });

  it('token the signer does not own', async () => {
    await giveNft(25, addressOf(seller));
    // correctly signed by the stranger, for the seller's token
    const { seaportOrder } = await signOnly(stranger, 'LISTING', {
      tokenId: 25,
      price: '0.0001',
    });
    expect(await post(body(seaportOrder))).toBe(400);
    expect(await postBulk([body(seaportOrder)])).toBe(400);
    expect(orderRow(seaportOrder.orderHash)).toBeUndefined();
  });

  it('replayed order', async () => {
    await giveNft(26, addressOf(seller));
    const { seaportOrder } = await signOnly(seller, 'LISTING', {
      tokenId: 26,
      price: '0.03',
    });
    expect(await post(body(seaportOrder))).toBe(200);
    expect(await post(body(seaportOrder))).toBe(400);
    expect(await postBulk([body(seaportOrder)])).toBe(400);

    // and it cannot be brought back after it was cancelled
    const order = await list(seller, { tokenId: 26, price: '0.031' });
    await cancel(seller, [order]);
    await expect(
      apiClient.orders.createOrder(
        body({
          // the stored order's items carry `availableAmount` (added by the
          // API); the create route takes declared keys only (review 4, W6
          // H3.2), so strip it to reach the check this case is about
          parameters: {
            ...order.seaportOrder.parameters,
            offer: order.seaportOrder.parameters.offer.map(withoutAvailable),
            consideration: order.seaportOrder.parameters.consideration.map(withoutAvailable),
            startTime: order.seaportOrder.parameters.startTime.toString(),
            endTime: order.seaportOrder.parameters.endTime.toString(),
          } as Signed['parameters'],
          signature: order.seaportOrder.signature,
          orderHash: order.hash,
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(orderRow(order.hash)).toEqual({
      isFillable: false,
      isCancelled: true,
      isExpired: false,
    });
  });

  it('different chain id', async () => {
    await giveNft(27, addressOf(seller));
    const { seaportOrder } = await signOnly(seller, 'LISTING', {
      tokenId: 27,
      price: '0.03',
    });
    for (const otherChain of ['1', '8453', '1946', '0', 'abc']) {
      expect(await post(body(seaportOrder, { chainId: otherChain }))).toBe(400);
    }
    expect(await postBulk([body(seaportOrder, { chainId: '1' })])).toBe(400);
    expect(orderRow(seaportOrder.orderHash)).toBeUndefined();
  });

  it('malformed bodies', async () => {
    expect(await post({} as Body)).toBe(400);
    expect(await postBulk([])).toBe(400);
    expect(await postBulk({} as unknown as Body[])).toBe(400);
  });
});
