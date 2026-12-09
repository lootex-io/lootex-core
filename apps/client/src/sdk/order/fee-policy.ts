import type { ApiClient } from '../api/api-client';
import { getChain } from '../chains/constants';
import { assetCreatorFeeInfo } from './helpers';
import { type FeeRule, creatorFeeRule, isUsableFeeRecipient } from './order-shape';
import { type FeePolicy, OrderShapeError } from './shape-check';

/**
 * The fee policy of today (review 6, X4) from what the server says: the
 * marketplace fee (`GET orders/platform-fee`) and the creator fee of the
 * NFT's collection (the asset's collection fields, by THE rule of the shape
 * check, `creatorFeeRule`). A fee whose recipient is not usable is no fee.
 * A misconfigured creator fee fails closed (OrderShapeError).
 */
export const feePolicyOf = (
  platform: { platformFee?: string | number; platformFeeAddress?: string } | undefined,
  creator: Parameters<typeof assetCreatorFeeInfo>[0],
): FeePolicy => {
  const marketplace: FeeRule | null =
    platform && isUsableFeeRecipient(platform.platformFeeAddress) && platform.platformFee !== undefined
      ? { recipient: platform.platformFeeAddress.toLowerCase(), percent: platform.platformFee }
      : null;
  let creatorRule: FeeRule | null;
  try {
    creatorRule = creatorFeeRule(assetCreatorFeeInfo(creator));
  } catch (error) {
    throw new OrderShapeError(
      `The creator fee of this collection is misconfigured (${error instanceof Error ? error.message : String(error)}); no offer can be accepted until its owner fixes it`,
    );
  }
  return { marketplace, creator: () => creatorRule };
};

/** Reads the fee policy for one NFT (chain, contract, token id) from the API. */
export const readFeePolicy = async (
  api: Pick<ApiClient, 'orders' | 'assets'>,
  { chainId, contract, tokenId }: { chainId: number; contract: string; tokenId: string | bigint },
): Promise<FeePolicy> => {
  const [platform, asset] = await Promise.all([
    api.orders.getPlatformFeeInfo(),
    api.assets.getAsset({
      chainShortName: getChain(chainId).shortName,
      contractAddress: contract,
      tokenId: `${tokenId}`,
    }),
  ]);
  return feePolicyOf(platform, asset);
};
