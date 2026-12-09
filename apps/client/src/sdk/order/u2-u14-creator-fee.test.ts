/**
 * Review 4, U2 (client): one rule for "a fee can be paid to this address"
 * (`isUsableFeeRecipient` of the shared order-shape module) in the fee lists
 * the order builder uses; a misconfigured rate fails closed.
 * U14: a creator-fee triple with a field absent (a list answer) is "not
 * known here": the full asset / collection is loaded, never "no fee".
 */
import { describe, expect, it, vi } from 'vitest';
import { zeroAddress } from 'viem';
import {
  CreatorFeeMisconfiguredError,
  assetCreatorFeeInfo,
  getAssetCreatorFees,
  getCreatorFees,
  getPlatformFees,
  isCreatorFeeInfoComplete,
  withCompleteCreatorFee,
} from './helpers';

const recipient = '0x976EA74026E726554dB657fA54763abd0C3a0aa9';

describe('U2: the zero address is never a fee recipient', () => {
  it('a creator fee switched on with the zero address (any case, padded or not) is no fee', () => {
    for (const address of [zeroAddress, `0x${'0'.repeat(40)}`, '0X0000000000000000000000000000000000000000']) {
      expect(getCreatorFees({ isCreatorFee: true, creatorFee: '5', creatorFeeAddress: address })).toEqual([]);
    }
    expect(getPlatformFees({ platformFee: '2.5', platformFeeAddress: zeroAddress })).toEqual([]);
  });

  it('a usable recipient is kept, checksummed, whatever case it was stored in', () => {
    expect(
      getCreatorFees({ isCreatorFee: true, creatorFee: '5', creatorFeeAddress: recipient.toLowerCase() }),
    ).toEqual([{ percentage: 5, recipient }]);
    expect(getPlatformFees({ platformFee: '2.5', platformFeeAddress: recipient.toLowerCase() })).toEqual([
      { percentage: 2.5, recipient },
    ]);
  });

  it('a rate the shared rule refuses (above the 10 % cap, 3 decimals) fails closed, not "no fee"', () => {
    for (const creatorFee of ['15', '2.555', 'abc']) {
      expect(() =>
        getCreatorFees({ isCreatorFee: true, creatorFee, creatorFeeAddress: recipient }),
      ).toThrow(CreatorFeeMisconfiguredError);
    }
    // off, or no usable recipient: nothing to misconfigure
    expect(getCreatorFees({ isCreatorFee: false, creatorFee: '15', creatorFeeAddress: recipient })).toEqual([]);
    expect(getCreatorFees({ isCreatorFee: true, creatorFee: '15', creatorFeeAddress: zeroAddress })).toEqual([]);
  });
});

describe('U14: a list answer without the full creator-fee triple is completed, not read as "no fee"', () => {
  const listAsset = { id: 'a', collectionCreatorFee: '5' } as {
    id: string;
    collectionCreatorFee?: string;
    collectionCreatorFeeAddress?: string | null;
    collectionIsCreatorFee?: boolean | null;
  };
  const fullAsset = {
    ...listAsset,
    collectionCreatorFeeAddress: recipient,
    collectionIsCreatorFee: true,
  };

  it('absent is incomplete, null is a value', () => {
    expect(isCreatorFeeInfoComplete(assetCreatorFeeInfo(listAsset))).toBe(false);
    expect(isCreatorFeeInfoComplete(assetCreatorFeeInfo(fullAsset))).toBe(true);
    expect(
      isCreatorFeeInfoComplete({ creatorFee: null, creatorFeeAddress: null, isCreatorFee: null }),
    ).toBe(true);
    expect(isCreatorFeeInfoComplete(undefined)).toBe(false);
  });

  it('the list asset alone would build no creator fee (the bug); completed it builds the fee', async () => {
    expect(getAssetCreatorFees(listAsset)).toEqual([]);
    const fetchFull = vi.fn(async () => fullAsset);
    const completed = await withCompleteCreatorFee(listAsset, assetCreatorFeeInfo, fetchFull);
    expect(fetchFull).toHaveBeenCalledTimes(1);
    expect(getAssetCreatorFees(completed)).toEqual([{ percentage: 5, recipient }]);
  });

  it('a complete asset is not fetched again; an answer still incomplete is refused', async () => {
    const fetchFull = vi.fn(async () => listAsset);
    expect(await withCompleteCreatorFee(fullAsset, assetCreatorFeeInfo, fetchFull)).toBe(fullAsset);
    expect(fetchFull).not.toHaveBeenCalled();
    await expect(withCompleteCreatorFee(listAsset, assetCreatorFeeInfo, fetchFull)).rejects.toThrow(
      /creator fee of this collection could not be read/,
    );
  });
});
