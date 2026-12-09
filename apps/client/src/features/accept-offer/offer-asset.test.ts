import { describe, expect, it } from 'vitest';
import { OfferAssetMissingError, assetsToHandOver } from './offer-breakdown';

/**
 * Review 6, X6: the profile "Offers" Accept passed no asset and the modal
 * fell back to `order.assets` — the refetched order was compared with
 * itself. The items handed over are the ones the caller shows.
 */
const clicked = { contractAddress: '0xaa', assetTokenId: '7' };
const ownLink = { contractAddress: '0xbb', assetTokenId: '8' };

describe('X6: an accepted offer hands over the clicked asset, never the order book link', () => {
  it('an item offer without a clicked asset is refused', () => {
    expect(() =>
      assetsToHandOver({ isCollectionOffer: false, clicked: undefined, order: { assets: [ownLink] } }),
    ).toThrow(OfferAssetMissingError);
    expect(() =>
      assetsToHandOver({ isCollectionOffer: false, clicked: [], order: { assets: [ownLink] } }),
    ).toThrow(OfferAssetMissingError);
  });

  it('an item offer hands over what was clicked', () => {
    expect(
      assetsToHandOver({ isCollectionOffer: false, clicked: [clicked], order: { assets: [ownLink] } }),
    ).toEqual([clicked]);
  });

  it('a collection offer without a clicked asset goes to the select step', () => {
    expect(
      assetsToHandOver({ isCollectionOffer: true, clicked: undefined, order: { assets: [ownLink] } }),
    ).toBe('pick');
    expect(
      assetsToHandOver({ isCollectionOffer: true, clicked: [clicked], order: { assets: [] } }),
    ).toEqual([clicked]);
  });
});
