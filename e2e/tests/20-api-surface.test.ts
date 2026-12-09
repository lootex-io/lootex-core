/**
 * Scenario 20: the API surface after the second review (S1, S5, S15, S18,
 * S19). Plain HTTP where the attacker would use plain HTTP.
 *
 * - S1: `GET orders?sortBy=…` takes only allow-listed sorts (400 otherwise;
 *   before: any column, and 500s with database errors for the rest).
 * - S5: no GET acts on the session: `GET auth/web3/sign-out` is gone (POST),
 *   so a page on another site can not log the visitor out with an <img>.
 * - S15: a bulk with one order the API refuses stores none of them.
 * - S18: a collection offer for a contract that is no NFT collection is
 *   refused.
 * - S19: the dead-letter operator view is not public.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseEther, zeroAddress, zeroHash } from 'viem';
import { EIP_712_ORDER_TYPE } from '@/sdk/seaport/constants';
import { getOrderHash } from '@/sdk/seaport/get-order-hash';
import type { OrderComponents } from '@/sdk/seaport/types';
import {
  COLLECTION,
  ERC721_BURNABLE,
  SEAPORT_1_6_ABI,
  SEAPORT_ADDRESS,
  WETH,
  addressOf,
  apiBaseUrl,
  apiClient,
  burnErc721,
  chainId,
  freshErc721,
  frontendUrl,
  orderRow,
  publicClient,
  signOnly,
  sleep,
  wallets,
} from '../helpers/harness';

const { seller, bidder } = wallets;
type Wallet = typeof seller;
type Body = Parameters<typeof apiClient.orders.createOrder>[0];
const frontendOrigin = new URL(frontendUrl).origin;
const now = () => Math.floor(Date.now() / 1000);

const api = (path: string, init?: RequestInit) => fetch(`${apiBaseUrl}/v3/${path}`, init);

/** Signs in a fresh wallet; returns the session cookie. */
const sessionCookie = async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const query = `auth/challenge/get?address=${account.address}&chainFamily=ETH`;
  // POST since S5; the GET fallback lets this file run against the old server
  let response = await api(query, { method: 'POST' });
  if (response.status === 404) response = await api(query);
  const { challenge } = (await response.json()) as { challenge: string };
  const signIn = await api('auth/web3/sign-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: frontendOrigin },
    body: JSON.stringify({
      chainFamily: 'ETH',
      address: account.address,
      message: challenge,
      signature: await account.signMessage({ message: challenge }),
    }),
  });
  expect(signIn.status).toBeLessThan(300);
  return signIn.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
};

/** Signs arbitrary order components the way Seaport verifies them. */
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
    domain: { name: 'Seaport', version: '1.6', chainId, verifyingContract: SEAPORT_ADDRESS },
    types: EIP_712_ORDER_TYPE,
    primaryType: 'OrderComponents',
    message: components as never,
  });
  return { components, signature, hash: getOrderHash(components) };
};

const bodyOf = (signed: Awaited<ReturnType<typeof signRaw>>, category: 'LISTING' | 'OFFER'): Body =>
  ({
    ...signed.components,
    signature: signed.signature,
    hash: signed.hash,
    exchangeAddress: SEAPORT_ADDRESS.toLowerCase() as `0x${string}`,
    category,
    chainId: chainId.toString(),
    counter: signed.components.counter.toString(),
  }) as Body;

/** A collection offer of 0.0001 WETH for any token of `token`, valid for `seconds`. */
const collectionOffer = (token: `0x${string}`, seconds = 120) =>
  signRaw(bidder, {
    zone: zeroAddress,
    zoneHash: zeroHash,
    conduitKey: zeroHash,
    orderType: 1,
    startTime: (now() - 60).toString(),
    endTime: (now() + seconds).toString(),
    salt: generatePrivateKey(), // 32 random bytes, hex
    offer: [
      {
        itemType: 1,
        token: WETH.address,
        identifierOrCriteria: '0',
        startAmount: parseEther('0.0001').toString(),
        endAmount: parseEther('0.0001').toString(),
      },
    ],
    consideration: [
      {
        itemType: 4,
        token,
        identifierOrCriteria: '0',
        startAmount: '1',
        endAmount: '1',
        recipient: addressOf(bidder),
      },
    ],
  } as never);

const postOrder = (body: Body) =>
  api('orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('20. API surface (second review S1, S5, S15, S18, S19)', () => {
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('S1: sortBy takes only allow-listed sorts', async () => {
    const orders = (sortBy: string) =>
      api(`orders?chainId=${chainId}&limit=1&page=1&${sortBy}`);
    const q = encodeURIComponent;
    for (const hostile of [
      'sortBy[0][0]=signature&sortBy[0][1]=DESC', // any column: an ordering oracle
      `sortBy[0][0]=id&sortBy[0][1]=${q('ASC; SELECT pg_sleep(5)--')}`,
      `sortBy[0][0]=${q('id"; SELECT pg_sleep(5)--')}&sortBy[0][1]=ASC`,
      `sortBy[0][0][val]=${q('(SELECT 1)')}&sortBy[0][1]=ASC`,
      'sortBy[0][0][0]=id&sortBy[0][1]=desc',
    ]) {
      const started = Date.now();
      const response = await orders(hostile);
      expect(response.status, hostile).toBe(400);
      expect(Date.now() - started).toBeLessThan(4000);
    }
    // what the client sends still works
    expect(
      (await orders('sortBy[0][0]=perPrice&sortBy[0][1]=DESC&sortBy[1][0]=endTime&sortBy[1][1]=ASC')).status,
    ).toBe(200);
    expect((await orders('sortBy[0][0]=price&sortBy[0][1]=ASC')).status).toBe(200);
  });

  it('S5: a GET from another site can not log the visitor out', async () => {
    const cookie = await sessionCookie();
    // what <img referrerpolicy="no-referrer" src=".../sign-out"> sends
    const forged = await api('auth/web3/sign-out', { headers: { cookie } });
    expect(forged.status).toBe(404);
    expect(forged.headers.getSetCookie()).toEqual([]);
    expect((await api('auth/accounts/me', { headers: { cookie } })).status).toBe(200);

    // a forged POST without Origin / Referer is refused too
    const forgedPost = await api('auth/web3/sign-out', { method: 'POST', headers: { cookie } });
    expect(forgedPost.status).toBe(403);

    // the app signs out with a POST from its origin
    const fromApp = await api('auth/web3/sign-out', {
      method: 'POST',
      headers: { cookie, origin: frontendOrigin },
    });
    expect(fromApp.status).toBeLessThan(300);
    expect(fromApp.headers.getSetCookie().join(';')).toMatch(/expires=/i);
  });

  it('S15: a bulk with one order the API refuses stores none of them', async () => {
    const tokenA = await freshErc721(addressOf(seller));
    const tokenB = await freshErc721(addressOf(seller));
    const a = await signOnly(seller, 'LISTING', { tokenId: tokenA, price: '0.02', contract: ERC721_BURNABLE });
    const b = await signOnly(seller, 'LISTING', { tokenId: tokenB, price: '0.02', contract: ERC721_BURNABLE });
    // the seller no longer holds B when the bulk arrives
    await burnErc721(seller, tokenB);
    const body = [a.seaportOrder, b.seaportOrder].map((signed) => ({
      ...signed.parameters,
      signature: signed.signature,
      hash: signed.orderHash,
      exchangeAddress: SEAPORT_ADDRESS.toLowerCase(),
      category: 'LISTING',
      chainId: chainId.toString(),
      counter: signed.parameters.counter.toString(),
    }));
    const response = await api('orders/bulk', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    await sleep(3000); // the old code kept storing the others after answering
    expect(orderRow(a.seaportOrder.orderHash)).toBeUndefined();
    expect(orderRow(b.seaportOrder.orderHash)).toBeUndefined();
    await burnErc721(seller, tokenA);
  });

  it('S18: a collection offer for a contract that is no NFT collection is refused', async () => {
    for (const token of [WETH.address, `0x${'5e'.repeat(20)}`] as `0x${string}`[]) {
      const signed = await collectionOffer(token);
      expect((await postOrder(bodyOf(signed, 'OFFER'))).status, token).toBe(400);
      expect(orderRow(signed.hash)).toBeUndefined();
    }
    // control: the indexed collection takes collection offers (tiny, expires in 2 minutes)
    const ok = await collectionOffer(COLLECTION);
    expect((await postOrder(bodyOf(ok, 'OFFER'))).status).toBeLessThan(300);
  });

  it('S19: the dead-letter operator view is not public', async () => {
    const response = await api('orders/event-poller/dead-letters?status=parked');
    expect([401, 404]).toContain(response.status);
    const wrong = await api('orders/event-poller/dead-letters', {
      headers: { 'x-operator-token': 'x'.repeat(64) },
    });
    expect([401, 404]).toContain(wrong.status);
  });
});
