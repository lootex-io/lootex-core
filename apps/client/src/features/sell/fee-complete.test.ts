import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/lootex', () => ({ apiClient: { assets: {}, collections: {} } }));

import type { Asset } from '@/sdk/exports/asset';
import type { LootexCollection } from '@/sdk/exports/collection';
import { getAssetCreatorFees, getOfferFees } from '@/sdk/exports/order';
import { assetApiId, completeFeeAssets, completeFeeCollection, sameListingFees } from './fee-complete';

const recipient = '0x976EA74026E726554dB657fA54763abd0C3a0aa9';
const listed = {
  collectionChainShortName: 'soneium',
  contractAddress: '0x0721000000000000000000000000000000000721',
  assetTokenId: '7',
  // the asset-list answer: the rate only (U14)
  collectionCreatorFee: '5',
} as unknown as Asset;
const full = {
  ...listed,
  collectionCreatorFeeAddress: recipient,
  collectionIsCreatorFee: true,
} as Asset;

describe('U14: the sell / make-offer modal loads the full asset when the list answer lacks the fee triple', () => {
  it('a list-sourced asset is reloaded by its API id and then carries the creator fee', async () => {
    const getAsset = vi.fn(async (_id: string) => full);
    const [asset] = await completeFeeAssets([listed], getAsset);
    expect(getAsset).toHaveBeenCalledWith(assetApiId(listed));
    expect(assetApiId(listed)).toBe('soneium/0x0721000000000000000000000000000000000721/7');
    expect(getAssetCreatorFees(asset)).toEqual([{ percentage: 5, recipient }]);
    // what the modal used to build: no fee
    expect(getAssetCreatorFees(listed)).toEqual([]);
  });

  it('a full asset is not reloaded; an API that still lacks the triple stops the modal', async () => {
    const getAsset = vi.fn(async (_id: string) => listed);
    expect(await completeFeeAssets([full], getAsset)).toEqual([full]);
    expect(getAsset).not.toHaveBeenCalled();
    await expect(completeFeeAssets([listed], getAsset)).rejects.toThrow(/could not be read/);
  });

  it('a collection offer from a collection without the triple: reloaded by slug', async () => {
    const partial = { slug: 'c', creatorFee: '2' } as unknown as LootexCollection;
    const complete = { ...partial, creatorFeeAddress: recipient, isCreatorFee: true } as LootexCollection;
    const getCollection = vi.fn(async (_slug: string) => complete);
    const collection = await completeFeeCollection(partial, getCollection);
    expect(getCollection).toHaveBeenCalledWith('c');
    expect(getOfferFees({ platformFees: [], isCollectionOffer: true, collection })).toEqual([
      { percentage: 2, recipient },
    ]);
  });
});

it('requires a new preview for changed fees, recipients, flags or assets', () => {
  const same = (asset: Asset) => sameListingFees([full], [asset], [], []);
  expect(same({ ...full })).toBe(true);
  expect(same({ ...full, collectionCreatorFee: '10' })).toBe(false);
  expect(same({ ...full, collectionCreatorFeeAddress: listed.contractAddress })).toBe(false);
  expect(same({ ...full, collectionIsCreatorFee: false })).toBe(false);
  expect(same({ ...full, assetTokenId: '8' })).toBe(false);
  expect(sameListingFees([full], [full], [], [{ recipient, percentage: 1 }])).toBe(false);
});
