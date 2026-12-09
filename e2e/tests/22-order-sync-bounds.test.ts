import { describe, expect, it } from 'vitest';
import {
  ERC1155,
  addressOf,
  buy,
  freshErc1155,
  list,
  syncTx,
  wallets,
} from '../helpers/harness';
import { airdropErc1155, rpcCounts } from '../helpers/w2';

const { seller, buyer, stranger } = wallets;

/**
 * Review 3, T5: `PUT orders/sync/:chainId/:txHash` is public. It used to work
 * through every log of whatever transaction it was handed: the hash of an
 * airdrop meant one ownership sync (several chain reads and DB writes) per
 * transfer, all at once. Now only the configured Seaport's events are
 * applied (at most 16 per request, 2 at a time) and the NFT transfers of the
 * tokens they name are reported from the receipt without further reads.
 *
 * Counted: the JSON-RPC calls the API process makes through the e2e
 * rpc-proxy while the request runs (the pollers have their own path).
 */
const AIRDROP = 100;
/** receipt + head block + a margin for the API's own background jobs */
const UNRELATED_TX_BOUND = 6;
/** one fill: receipt, block, Seaport status, owner/balance reads of one token, its listings */
const ONE_FILL_BOUND = 30;

const apiCallsDuring = async (work: () => Promise<unknown>) => {
  await rpcCounts.reset();
  const result = await work();
  const counts = await rpcCounts.get();
  return {
    result,
    calls: counts.api?.total ?? 0,
    methods: counts.api?.methods ?? {},
  };
};

describe('22. PUT orders/sync/:chainId/:txHash does bounded work', () => {
  it(`an airdrop of ${AIRDROP} ERC-1155 mints costs at most ${UNRELATED_TX_BOUND} chain reads`, async () => {
    const { receipt } = await airdropErc1155(stranger, AIRDROP);
    expect(receipt.logs.length).toBe(AIRDROP);

    const { result, calls, methods } = await apiCallsDuring(() =>
      syncTx(receipt.transactionHash),
    );
    console.log(
      `[scenario 22] airdrop sync: ${calls} RPC calls by the API ${JSON.stringify(methods)}`,
    );
    expect(result).toEqual([]);
    expect(calls).toBeLessThanOrEqual(UNRELATED_TX_BOUND);
  });

  it(`a marketplace sale is still applied, and reported with its transfer, in at most ${ONE_FILL_BOUND} chain reads`, async () => {
    const tokenId = await freshErc1155(addressOf(seller), 1n);
    const order = await list(seller, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 1,
      price: '0.001',
    });
    // the buyer's client does not sync; this test does, counted
    const receipt = await buy(buyer, [order.hash], { sync: false });

    const { result, calls, methods } = await apiCallsDuring(() =>
      syncTx(receipt.transactionHash),
    );
    console.log(
      `[scenario 22] sale sync: ${calls} RPC calls by the API ${JSON.stringify(methods)}`,
    );
    const lines = result as string[];
    expect(lines.some((line) => line.startsWith('[seaport:fulfilled]'))).toBe(
      true,
    );
    expect(
      lines.some(
        (line) =>
          line.startsWith('[ERC1155:transfer]') &&
          line.endsWith(`tokenId: ${tokenId}`),
      ),
    ).toBe(true);
    expect(calls).toBeLessThanOrEqual(ONE_FILL_BOUND);
  });
});
