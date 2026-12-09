import { parseEther } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  ERC1155,
  addressOf,
  apiClient,
  apiOwners,
  assetId,
  erc1155Balance,
  ethBalance,
  fulfill,
  isOfferedByApi,
  list,
  loadOrders,
  buy,
  mintErc1155,
  orderRow,
  waitFor,
  wallets,
} from '../helpers/harness';

const { seller, buyer } = wallets;

describe('10. ERC-1155 listing with partial fills', () => {
  it('sells 3 of 10, then the remaining 7', async () => {
    // a fresh token id per run of the suite on the same fork
    const tokenId = BigInt(Date.now());
    await mintErc1155(addressOf(seller), tokenId, 10n);

    // the NFT poller picks the mint up; the UI can only list what the API knows
    const indexed = await waitFor('the API to know the minted token', () =>
      apiClient.assets.getAsset(assetId(tokenId, ERC1155)).catch(() => null),
    );
    console.log(`[scenario 10] ERC-1155 mint indexed after ${indexed.ms}ms`);
    expect(indexed.value.contractType).toBe('ERC1155');

    const order = await list(seller, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 10,
      price: '0.001',
    });
    expect(order.price).toBe(0.01);
    expect(order.perPrice).toBe(0.001);
    expect(order.seaportOrder.parameters.offer[0].startAmount).toBe('10');

    // 3 units
    const sellerBefore = await ethBalance(addressOf(seller));
    const [loaded] = await loadOrders([order.hash]);
    await fulfill(buyer, [{ ...loaded, unitsToFill: 3n }]);

    expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(3n);
    expect(await erc1155Balance(addressOf(seller), tokenId)).toBe(7n);
    expect((await ethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.003'),
    );

    const partial = await waitFor('the order to show 7 units left', async () => {
      const [current] = await loadOrders([order.hash]);
      return current?.seaportOrder.parameters.offer[0].availableAmount === '7'
        ? current
        : null;
    });
    expect(partial.value.isFillable).toBe(true);
    expect(await isOfferedByApi(order)).toBe(true);

    // the rest, through the purchase flow
    await buy(buyer, [order.hash]);
    expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(10n);
    expect(await erc1155Balance(addressOf(seller), tokenId)).toBe(0n);
    expect((await ethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.01'),
    );

    await waitFor('the order to be marked filled', async () => {
      const row = orderRow(order.hash);
      return row && !row.isFillable;
    });
    expect(await isOfferedByApi(order)).toBe(false);
    await waitFor('the API to show the buyer holding all 10', async () => {
      const owners = await apiOwners(tokenId, ERC1155);
      return (
        owners.length === 1 &&
        owners[0].address?.toLowerCase() === addressOf(buyer).toLowerCase() &&
        owners[0].quantity === '10'
      );
    });
  });
});
