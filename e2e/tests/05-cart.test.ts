import { decodeFunctionData, parseEther } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  SEAPORT_1_6_ABI,
  SEAPORT_ADDRESS,
  addressOf,
  buy,
  cancel,
  ethBalance,
  fulfill,
  giveNft,
  isOfferedByApi,
  list,
  listMany,
  loadOrders,
  orderRow,
  ownerOf,
  publicClient,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller, seller2, buyer } = wallets;
const lower = (address: string) => address.toLowerCase();

const notFillable = (hash: `0x${string}`) =>
  waitFor(`order ${hash} to stop being fillable`, async () => {
    const row = orderRow(hash);
    return row && !row.isFillable;
  });

const calledFunction = async (txHash: `0x${string}`) => {
  const tx = await publicClient.getTransaction({ hash: txHash });
  expect(lower(tx.to as string)).toBe(lower(SEAPORT_ADDRESS));
  return decodeFunctionData({ abi: SEAPORT_1_6_ABI, data: tx.input })
    .functionName;
};

describe('5. cart: listings of two sellers bought in one transaction', () => {
  it('fills both with fulfillAvailableAdvancedOrders', async () => {
    await giveNft(6, addressOf(seller));
    await giveNft(7, addressOf(seller2));
    const a = await list(seller, { tokenId: 6, price: '0.011' });
    const b = await list(seller2, { tokenId: 7, price: '0.022' });

    const sellerBefore = await ethBalance(addressOf(seller));
    const seller2Before = await ethBalance(addressOf(seller2));
    const receipt = await buy(buyer, [a.hash, b.hash]);

    expect(await calledFunction(receipt.transactionHash)).toBe(
      'fulfillAvailableAdvancedOrders',
    );
    expect(lower(await ownerOf(6))).toBe(lower(addressOf(buyer)));
    expect(lower(await ownerOf(7))).toBe(lower(addressOf(buyer)));
    expect((await ethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.011'),
    );
    expect((await ethBalance(addressOf(seller2))) - seller2Before).toBe(
      parseEther('0.022'),
    );

    await notFillable(a.hash);
    await notFillable(b.hash);
    expect(await isOfferedByApi(a)).toBe(false);
    expect(await isOfferedByApi(b)).toBe(false);
  });

  it('still fills the available one when the other was cancelled before the transaction', async () => {
    await giveNft(8, addressOf(seller));
    await giveNft(9, addressOf(seller2));
    const a = await list(seller, { tokenId: 8, price: '0.011' });
    const b = await list(seller2, { tokenId: 9, price: '0.022' });

    // the cart is loaded, then one listing disappears
    const cart = await loadOrders([a.hash, b.hash]);
    expect(cart).toHaveLength(2);
    await cancel(seller2, [b]);

    const buyerBefore = await ethBalance(addressOf(buyer));
    const receipt = await fulfill(buyer, cart);

    expect(receipt.status).toBe('success');
    expect(await calledFunction(receipt.transactionHash)).toBe(
      'fulfillAvailableAdvancedOrders',
    );
    expect(lower(await ownerOf(8))).toBe(lower(addressOf(buyer)));
    expect(lower(await ownerOf(9))).toBe(lower(addressOf(seller2)));
    // Seaport returns the ETH sent for the cancelled order
    const gas = receipt.gasUsed * receipt.effectiveGasPrice;
    const l1Fee = BigInt((receipt as { l1Fee?: bigint }).l1Fee ?? 0n);
    expect(buyerBefore - (await ethBalance(addressOf(buyer))) - gas - l1Fee).toBe(
      parseEther('0.011'),
    );

    await notFillable(a.hash);
    expect(orderRow(a.hash)?.isCancelled).toBe(false);
    expect(orderRow(b.hash)).toEqual({
      isFillable: false,
      isCancelled: true,
      isExpired: false,
    });
  });

  it('two listings created with one bulk signature are both buyable', async () => {
    await giveNft(10, addressOf(seller));
    await giveNft(11, addressOf(seller));
    const [a, b] = await listMany(seller, [
      { tokenId: 10, price: '0.011' },
      { tokenId: 11, price: '0.012' },
    ]);
    // a bulk signature carries the merkle proof: longer than a plain 65 bytes
    expect(a.seaportOrder.signature.length).toBeGreaterThan(132);

    // one alone (fulfillAdvancedOrder with a bulk signature)...
    const single = await buy(buyer, [a.hash]);
    expect(await calledFunction(single.transactionHash)).toBe(
      'fulfillAdvancedOrder',
    );
    expect(lower(await ownerOf(10))).toBe(lower(addressOf(buyer)));
    await notFillable(a.hash);
    // ...and the other stays on offer until it is bought too
    expect(await isOfferedByApi(b)).toBe(true);
    await buy(buyer, [b.hash]);
    expect(lower(await ownerOf(11))).toBe(lower(addressOf(buyer)));
    await notFillable(b.hash);
  });
});
