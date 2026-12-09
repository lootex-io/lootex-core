import { parseEther } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ERC1155,
  acceptOffer,
  addressOf,
  apiClient,
  assetId,
  buy,
  erc1155Balance,
  ethBalance,
  freshErc1155,
  list,
  makeOffer,
  restartApiWithFee,
  sql,
  waitFor,
  wallets,
  wethBalance,
  wrapEth,
} from '../helpers/harness';

const { seller, buyer, bidder, creator } = wallets;
const lower = (address: string) => address.toLowerCase();

/**
 * Review 3, T6: a maker who is also a fee recipient. A fee due to the maker
 * itself is not charged: the client builds no item for it and the server
 * does not require one (before, a creator-fee or marketplace-fee recipient
 * could never make an offer: a fee item to itself was refused, leaving it out
 * failed the fee policy). One address due both fees gets one item of their
 * sum. Fresh ERC-1155 token ids per run; the fixture collection's creator fee
 * is set in the database and restored afterwards.
 */
describe('26. fee recipients who trade (T6)', () => {
  const contract = lower(ERC1155);
  let saved: string[] | undefined;

  const setCreatorFee = async (percent: number, recipient: `0x${string}`) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) throw new Error('bad address');
    sql(
      `update collections set is_creator_fee = true, creator_fee = ${Number(percent)}, creator_fee_address = '${lower(recipient)}' where contract_address = '${contract}'`,
    );
  };

  /** The fee the make-offer / sell modals read (the asset route caches its collection a moment). */
  const feeVisible = (tokenId: bigint, percent: number, recipient: string) =>
    waitFor('the asset API to show the creator fee', async () => {
      const asset = await apiClient.assets.getAsset(assetId(tokenId, ERC1155));
      return (
        asset.collectionIsCreatorFee === true &&
        Number(asset.collectionCreatorFee) === percent &&
        lower(`${asset.collectionCreatorFeeAddress}`) === lower(recipient)
      );
    });

  beforeAll(() => {
    [saved] = sql(
      `select is_creator_fee::text, coalesce(creator_fee::text, '0'), coalesce(creator_fee_address, '') from collections where contract_address = '${contract}'`,
    );
    if (!saved) throw new Error('the ERC-1155 fixture collection is not indexed');
  });

  afterAll(() => {
    if (!saved) return;
    const [isFee, fee, address] = saved;
    sql(
      `update collections set is_creator_fee = ${isFee === 'true'}, creator_fee = ${Number(fee)}, creator_fee_address = ${
        address ? `'${address.replace(/'/g, '')}'` : 'null'
      } where contract_address = '${contract}'`,
    );
  });

  it('the creator-fee recipient makes an offer on its own collection; accepting it pays the seller the whole offer', async () => {
    const tokenId = await freshErc1155(addressOf(seller), 1n);
    await setCreatorFee(5, addressOf(bidder));
    await feeVisible(tokenId, 5, addressOf(bidder));
    await wrapEth(bidder, '0.02');

    const offer = await makeOffer(bidder, {
      tokenId,
      contract: ERC1155,
      tokenType: 'ERC1155',
      price: '0.01',
    });
    // no marketplace fee on the default stack, the creator fee is the maker's
    // own: the offer asks for the NFT and pays no fee item
    const { consideration } = offer.seaportOrder.parameters;
    expect(consideration).toHaveLength(1);
    expect(lower(consideration[0].recipient)).toBe(lower(addressOf(bidder)));

    const sellerBefore = await wethBalance(addressOf(seller));
    await acceptOffer(seller, offer.hash);
    expect(await erc1155Balance(addressOf(bidder), tokenId)).toBe(1n);
    expect((await wethBalance(addressOf(seller))) - sellerBefore).toBe(
      parseEther('0.01'),
    );
  });

  describe('SERVICE_FEE_ADDRESS = the trader (2.5 %)', () => {
    beforeAll(() =>
      restartApiWithFee({ address: addressOf(seller), rate: '2.5' }),
    );
    afterAll(() => restartApiWithFee());

    it('the marketplace fee recipient lists: its share stays in its proceeds, the creator fee is paid', async () => {
      const tokenId = await freshErc1155(addressOf(seller), 1n);
      await setCreatorFee(5, addressOf(creator));
      await feeVisible(tokenId, 5, addressOf(creator));

      const order = await list(seller, {
        tokenId,
        contract: ERC1155,
        tokenType: 'ERC1155',
        price: '0.04',
      });
      const { consideration } = order.seaportOrder.parameters;
      expect(
        consideration.map((item) => [lower(item.recipient), item.startAmount]),
      ).toEqual([
        [lower(addressOf(seller)), parseEther('0.038').toString()],
        [lower(addressOf(creator)), parseEther('0.002').toString()],
      ]);

      const sellerBefore = await ethBalance(addressOf(seller));
      const creatorBefore = await ethBalance(addressOf(creator));
      await buy(buyer, [order.hash]);
      expect(await erc1155Balance(addressOf(buyer), tokenId)).toBe(1n);
      expect((await ethBalance(addressOf(seller))) - sellerBefore).toBe(
        parseEther('0.038'),
      );
      expect((await ethBalance(addressOf(creator))) - creatorBefore).toBe(
        parseEther('0.002'),
      );
    });

    it('the marketplace fee recipient makes an offer: only the creator fee item', async () => {
      const tokenId = await freshErc1155(addressOf(bidder), 1n);
      await setCreatorFee(5, addressOf(creator));
      await feeVisible(tokenId, 5, addressOf(creator));
      await wrapEth(seller, '0.02');

      const offer = await makeOffer(seller, {
        tokenId,
        contract: ERC1155,
        tokenType: 'ERC1155',
        price: '0.01',
      });
      const fees = offer.seaportOrder.parameters.consideration.slice(1);
      expect(fees.map((item) => lower(item.recipient))).toEqual([
        lower(addressOf(creator)),
      ]);
      expect(fees[0].startAmount).toBe(parseEther('0.0005').toString());

      await acceptOffer(bidder, offer.hash);
      expect(await erc1155Balance(addressOf(seller), tokenId)).toBe(1n);
    });

    it('one address due both fees (marketplace = creator recipient) is paid once, the sum, in one item', async () => {
      const tokenId = await freshErc1155(addressOf(bidder), 1n);
      await setCreatorFee(5, addressOf(seller));
      await feeVisible(tokenId, 5, addressOf(seller));
      await wrapEth(buyer, '0.02');

      const offer = await makeOffer(buyer, {
        tokenId,
        contract: ERC1155,
        tokenType: 'ERC1155',
        price: '0.01',
      });
      const fees = offer.seaportOrder.parameters.consideration.slice(1);
      expect(fees).toHaveLength(1);
      expect(lower(fees[0].recipient)).toBe(lower(addressOf(seller)));
      expect(fees[0].startAmount).toBe(
        (parseEther('0.00025') + parseEther('0.0005')).toString(),
      );
    });
  });
});
