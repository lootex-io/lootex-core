import { describe, expect, it } from 'vitest';
import { getAssetCreatorFees, getCreatorFees, getOfferFees } from './helpers';

const recipient = '0x976EA74026E726554dB657fA54763abd0C3a0aa9';

describe('getCreatorFees', () => {
  it('returns the fee of a collection that has one switched on', () => {
    expect(
      getCreatorFees({
        creatorFee: '5',
        creatorFeeAddress: recipient,
        isCreatorFee: true,
      }),
    ).toEqual([{ percentage: 5, recipient }]);
  });

  it('returns nothing without a recipient, with a zero rate or when switched off', () => {
    expect(getCreatorFees()).toEqual([]);
    // the default collection row: a rate, but no recipient
    expect(
      getCreatorFees({ creatorFee: '0.5', creatorFeeAddress: null }),
    ).toEqual([]);
    // "0" is a truthy string: it used to become a zero-amount consideration item
    expect(
      getCreatorFees({ creatorFee: '0', creatorFeeAddress: recipient }),
    ).toEqual([]);
    expect(
      getCreatorFees({
        creatorFee: '5',
        creatorFeeAddress: recipient,
        isCreatorFee: false,
      }),
    ).toEqual([]);
  });

  it('reads the collection fields of an asset', () => {
    expect(
      getAssetCreatorFees({
        collectionCreatorFee: '2.5',
        collectionCreatorFeeAddress: recipient,
        collectionIsCreatorFee: true,
      }),
    ).toEqual([{ percentage: 2.5, recipient }]);
  });
});

describe('getOfferFees (G18)', () => {
  const market = { percentage: 2, recipient: '0x3000000000000000000000000000000000000003' as const };
  const creatorFee = {
    collectionCreatorFee: '5',
    collectionCreatorFeeAddress: '0x6000000000000000000000000000000000000006',
    collectionIsCreatorFee: true,
  };
  it('an offer on one token carries the creator fee of its collection', () => {
    expect(
      getOfferFees({ platformFees: [market], isCollectionOffer: false, collection: undefined, asset: creatorFee }),
    ).toEqual([market, { percentage: 5, recipient: creatorFee.collectionCreatorFeeAddress }]);
  });
  it('a collection offer carries the collection creator fee', () => {
    expect(
      getOfferFees({
        platformFees: [],
        isCollectionOffer: true,
        collection: { creatorFee: '1', creatorFeeAddress: creatorFee.collectionCreatorFeeAddress, isCreatorFee: true },
      }),
    ).toEqual([{ percentage: 1, recipient: creatorFee.collectionCreatorFeeAddress }]);
  });
});
