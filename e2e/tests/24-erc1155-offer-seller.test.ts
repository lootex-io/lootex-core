import { describe, expect, it } from 'vitest';
import {
  ERC1155,
  addressOf,
  apiOwners,
  erc1155Balance,
  freshErc1155,
  loadOrders,
  makeOffer,
  sql,
  syncTx,
  waitFor,
  wallets,
  wrapEth,
} from '../helpers/harness';
import { acceptOfferPayingElsewhere } from '../helpers/w2';

const { seller, bidder, stranger } = wallets;
const lower = (address: string) => address.toLowerCase();

/** The SALE rows of an order: who the activity feed says sold and bought. */
const saleRows = (hash: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(`bad hash ${hash}`);
  return sql(
    `select convert_from(from_address, 'utf8'), convert_from(to_address, 'utf8')
       from seaport_order_history where hash = '${hash}' and category = 'sale'`,
  ).map(([from, to]) => ({ from, to }));
};

/**
 * Review 3, T4: when an ERC-1155 item offer is accepted, the seller is the
 * address that sent the NFT to the bidder. The server only looked for an
 * ERC-721 Transfer log and otherwise took the OrderFulfilled event's
 * `recipient` (who receives the payment) for the seller: a fulfiller who has
 * the payment sent to another address (a router, another wallet) was
 * recorded as a sale by that address, and the real seller's balance was not
 * re-read from the chain by the sale.
 */
describe('24. ERC-1155 item offer accepted, payment sent elsewhere', () => {
  it('records the seller and the buyer of the sale, and both balances', async () => {
    const tokenId = await freshErc1155(addressOf(seller), 2n);
    await wrapEth(bidder, '0.01');
    const offer = await makeOffer(bidder, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      quantity: 1,
      price: '0.001',
    });
    const [loaded] = await loadOrders([offer.hash]);
    if (!loaded) throw new Error('offer not in the order book');

    const receipt = await acceptOfferPayingElsewhere(
      seller,
      loaded,
      addressOf(stranger),
    );
    expect(await erc1155Balance(addressOf(seller), tokenId)).toBe(1n);
    expect(await erc1155Balance(addressOf(bidder), tokenId)).toBe(1n);
    await syncTx(receipt.transactionHash);

    await waitFor(
      'the sale in the activity feed',
      async () => saleRows(offer.hash).length > 0,
    );
    expect(saleRows(offer.hash)).toEqual([
      { from: lower(addressOf(seller)), to: lower(addressOf(bidder)) },
    ]);

    await waitFor(
      'the API to show the seller with 1 and the bidder with 1',
      async () => {
        const owners = await apiOwners(tokenId, ERC1155);
        const quantity = (address: string) =>
          owners.find((o) => o.address?.toLowerCase() === lower(address))
            ?.quantity;
        return (
          quantity(addressOf(seller)) === '1' &&
          quantity(addressOf(bidder)) === '1' &&
          quantity(addressOf(stranger)) === undefined
        );
      },
    );
  });
});
