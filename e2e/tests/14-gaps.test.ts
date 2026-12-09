import { parseEther } from 'viem';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  acceptOffer,
  addressOf,
  giveNft,
  makeOffer,
  offersShown,
  orderRow,
  orderStatus,
  ownerOf,
  sleep,
  transferWeth,
  viewAsset,
  waitFor,
  wallets,
  wethBalance,
  wrapEth,
} from '../helpers/harness';

const { seller, bidder2, stranger } = wallets;
const lower = (address: string) => address.toLowerCase();

describe('14. offers the bidder can no longer pay', () => {
  beforeAll(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('an offer is not shown while its bidder lacks the WETH, and returns with it', async () => {
    const tokenId = 30;
    await giveNft(tokenId, addressOf(seller));
    // exactly the offer amount, nothing more
    const balance = await wethBalance(addressOf(bidder2));
    if (balance > 0n) {
      await transferWeth(bidder2, addressOf(stranger), balance);
    }
    await wrapEth(bidder2, '0.02');
    const offer = await makeOffer(bidder2, { tokenId, price: '0.02' });
    await viewAsset(tokenId);
    expect((await offersShown(tokenId)).map((o) => o.hash)).toContain(
      offer.hash,
    );

    // the bidder spends the money elsewhere: no Seaport event, no NFT event
    await transferWeth(bidder2, addressOf(stranger), parseEther('0.02'));

    // the asset page re-checks the offers it is about to show
    await viewAsset(tokenId);
    await waitFor(
      'the offer to disappear from the asset page',
      async () => {
        await viewAsset(tokenId);
        return !(await offersShown(tokenId)).some((o) => o.hash === offer.hash);
      },
      { timeoutMs: 30_000, intervalMs: 2000 },
    );
    expect(orderRow(offer.hash)?.isFillable).toBe(false);
    expect(orderStatus(offer.hash)).toBe('unfunded');
    await expect(acceptOffer(seller, offer.hash)).rejects.toThrow();
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(seller)));

    // funded again: the same signed offer is acceptable again
    await wrapEth(bidder2, '0.02');
    await sleep(16_000); // the page check is rate-limited per order
    await waitFor(
      'the offer to be shown again',
      async () => {
        await viewAsset(tokenId);
        return (await offersShown(tokenId)).some((o) => o.hash === offer.hash);
      },
      { timeoutMs: 45_000, intervalMs: 2000 },
    );
    await acceptOffer(seller, offer.hash);
    expect(lower(await ownerOf(tokenId))).toBe(lower(addressOf(bidder2)));
  });
});
