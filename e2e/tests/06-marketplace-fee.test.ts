import { parseEther } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  acceptOffer,
  addressOf,
  apiClient,
  buy,
  ethBalance,
  giveNft,
  list,
  makeOffer,
  orderRow,
  ownerOf,
  restartApiWithFee,
  signOnly,
  apiBaseUrl,
  chainId,
  SEAPORT_ADDRESS,
  waitFor,
  wallets,
  wethBalance,
  wrapEth,
} from '../helpers/harness';

const { seller, buyer, bidder, feeRecipient } = wallets;
const lower = (address: string) => address.toLowerCase();

describe('6. marketplace fee', () => {
  it('no fee configured: orders carry no fee item', async () => {
    const info = await apiClient.orders.getPlatformFeeInfo();
    expect(Number(info.platformFee)).toBe(0);

    await giveNft(12, addressOf(seller));
    const order = await list(seller, { tokenId: 12, price: '0.04' });
    const { consideration } = order.seaportOrder.parameters;
    expect(consideration).toHaveLength(1);
    expect(lower(consideration[0].recipient)).toBe(lower(addressOf(seller)));
    expect(consideration[0].startAmount).toBe(parseEther('0.04').toString());
  });

  describe('SERVICE_FEE_RATE=2.5', () => {
    beforeAll(() =>
      restartApiWithFee({ address: addressOf(feeRecipient), rate: '2.5' }),
    );
    afterAll(() => restartApiWithFee());

    it('a listing pays 2.5% to the fee recipient', async () => {
      const info = await apiClient.orders.getPlatformFeeInfo();
      expect(Number(info.platformFee)).toBe(2.5);
      expect(lower(info.platformFeeAddress)).toBe(
        lower(addressOf(feeRecipient)),
      );

      await giveNft(13, addressOf(seller));
      const order = await list(seller, { tokenId: 13, price: '0.04' });
      expect(order.price).toBe(0.04);
      const fee = order.seaportOrder.parameters.consideration.find(
        (item) => lower(item.recipient) === lower(addressOf(feeRecipient)),
      );
      expect(order.seaportOrder.parameters.consideration).toHaveLength(2);
      expect(fee?.startAmount).toBe(parseEther('0.001').toString());

      const sellerBefore = await ethBalance(addressOf(seller));
      const feeBefore = await ethBalance(addressOf(feeRecipient));
      await buy(buyer, [order.hash]);

      expect(lower(await ownerOf(13))).toBe(lower(addressOf(buyer)));
      expect((await ethBalance(addressOf(feeRecipient))) - feeBefore).toBe(
        parseEther('0.001'),
      );
      expect((await ethBalance(addressOf(seller))) - sellerBefore).toBe(
        parseEther('0.039'),
      );
      await waitFor('order to be marked filled', async () => {
        const row = orderRow(order.hash);
        return row && !row.isFillable;
      });
    });

    it('orders that leave the fee out, or pay less, are rejected', async () => {
      await giveNft(13, addressOf(seller));
      await wrapEth(bidder, '1');
      const post = async (
        category: 'LISTING' | 'OFFER',
        fees: { recipient: `0x${string}`; percentage: number }[],
        bulk = false,
      ) => {
        const { seaportOrder } = await signOnly(
          category === 'LISTING' ? seller : bidder,
          category,
          { tokenId: 13, price: '0.04', fees },
        );
        const body = {
          ...seaportOrder.parameters,
          signature: seaportOrder.signature,
          hash: seaportOrder.orderHash,
          exchangeAddress: SEAPORT_ADDRESS.toLowerCase(),
          category,
          chainId: chainId.toString(),
          counter: seaportOrder.parameters.counter.toString(),
        };
        const response = await fetch(
          `${apiBaseUrl}/v3/orders${bulk ? '/bulk' : ''}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(bulk ? [body] : body, (_, value) =>
              typeof value === 'bigint' ? value.toString() : value,
            ),
          },
        );
        return {
          status: response.status,
          stored: orderRow(seaportOrder.orderHash) !== undefined,
        };
      };
      const underpaid = [
        { recipient: addressOf(feeRecipient), percentage: 1 },
      ];
      for (const category of ['LISTING', 'OFFER'] as const) {
        expect(await post(category, [])).toEqual({ status: 400, stored: false });
        expect(await post(category, underpaid)).toEqual({
          status: 400,
          stored: false,
        });
        expect(await post(category, [], true)).toEqual({
          status: 400,
          stored: false,
        });
      }
    });

    it('an offer pays 2.5% to the fee recipient', async () => {
      await giveNft(14, addressOf(seller));
      await wrapEth(bidder, '1');
      const offer = await makeOffer(bidder, { tokenId: 14, price: '0.04' });
      expect(offer.price).toBe(0.04);
      const fee = offer.seaportOrder.parameters.consideration.find(
        (item) => lower(item.recipient) === lower(addressOf(feeRecipient)),
      );
      expect(fee?.startAmount).toBe(parseEther('0.001').toString());

      const sellerBefore = await wethBalance(addressOf(seller));
      const bidderBefore = await wethBalance(addressOf(bidder));
      const feeBefore = await wethBalance(addressOf(feeRecipient));
      await acceptOffer(seller, offer.hash);

      expect(lower(await ownerOf(14))).toBe(lower(addressOf(bidder)));
      expect((await wethBalance(addressOf(feeRecipient))) - feeBefore).toBe(
        parseEther('0.001'),
      );
      expect((await wethBalance(addressOf(seller))) - sellerBefore).toBe(
        parseEther('0.039'),
      );
      expect(bidderBefore - (await wethBalance(addressOf(bidder)))).toBe(
        parseEther('0.04'),
      );
      await waitFor('offer to be marked filled', async () => {
        const row = orderRow(offer.hash);
        return row && !row.isFillable;
      });
    });
  });

  it('fee switched off again: new orders carry no fee item', async () => {
    await giveNft(15, addressOf(seller));
    const order = await list(seller, { tokenId: 15, price: '0.04' });
    expect(order.seaportOrder.parameters.consideration).toHaveLength(1);
  });
});
