import { apiClient } from '@/lib/lootex';
import type { Asset } from '@/sdk/exports/asset';
import type { LootexCollection } from '@/sdk/exports/collection';
import {
  assetCreatorFeeInfo,
  getAssetCreatorFees,
  withCompleteCreatorFee,
} from '@/sdk/exports/order';
import { useQuery } from '@tanstack/react-query';

/** The asset API id of an asset: chain short name / contract / token id. */
export const assetApiId = (
  asset: Pick<Asset, 'collectionChainShortName' | 'contractAddress' | 'assetTokenId'>,
) => `${asset.collectionChainShortName}/${asset.contractAddress}/${asset.assetTokenId}`;

/**
 * Review 4, U14: the assets the sell / make-offer modal builds orders for,
 * each with its collection's full creator-fee triple. An asset that came
 * from a list answer without the recipient / on-off flag is loaded again in
 * full; if even that lacks them, this throws and no order is built (it would
 * leave the fee out and be refused).
 */
export const completeFeeAssets = (
  assets: readonly Asset[],
  getAsset: (id: string) => Promise<Asset> = apiClient.assets.getAsset,
) =>
  Promise.all(
    assets.map((asset) =>
      withCompleteCreatorFee(asset, assetCreatorFeeInfo, () =>
        getAsset(assetApiId(asset)),
      ),
    ),
  );

/** Same, for the collection of a collection offer. */
export const completeFeeCollection = (
  collection: LootexCollection,
  getCollection: (slug: string) => Promise<LootexCollection> = apiClient
    .collections.getCollection,
) =>
  withCompleteCreatorFee(
    collection,
    (c) => c,
    () => getCollection(collection.slug),
  );

type Fees = ReturnType<typeof getAssetCreatorFees>;

export const feeAssetKey = (assets: readonly Asset[]) =>
  ['fee-complete-assets', assets.map(assetApiId)] as const;

/** A changed recipient matters even when the displayed total is unchanged. */
export const sameListingFees = (
  shown: readonly Asset[], fresh: readonly Asset[], platform: Fees, current: Fees,
) => {
  const same = (a: Fees, b: Fees) =>
    a.length === b.length && a.every((fee, i) =>
      fee.percentage === b[i].percentage &&
      fee.recipient.toLowerCase() === b[i].recipient.toLowerCase(),
    );
  return same(platform, current) && shown.length === fresh.length &&
    shown.every((asset, i) =>
      assetApiId(asset).toLowerCase() === assetApiId(fresh[i]).toLowerCase() &&
      same(getAssetCreatorFees(asset), getAssetCreatorFees(fresh[i])),
    );
};

/** The fee-complete assets, for what the modal shows before Continue. */
export const useFeeCompleteAssets = (assets: Asset[] | undefined, enabled: boolean) =>
  useQuery({
    queryKey: feeAssetKey(assets ?? []),
    queryFn: () => completeFeeAssets(assets ?? []),
    enabled: enabled && !!assets?.length,
  });
