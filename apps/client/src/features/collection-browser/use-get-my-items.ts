import { apiClient } from '@/lib/lootex';
import { useItemsQuery } from '@/lib/use-items-query';
import type { Asset } from '@/sdk/exports/asset';
import { myItemsQueryParams } from './query-params';

export const useGetMyItems = ({
  chainId,
  collectionSlug,
  walletAddress,
}: {
  chainId: number;
  collectionSlug?: string;
  walletAddress?: string;
}) => {
  const params = myItemsQueryParams({ chainId, collectionSlug, walletAddress });

  const itemsQuery = useItemsQuery<
    typeof apiClient.explore.assets,
    Asset,
    'items'
  >({
    queryKey: ['my-items', params],
    queryFn: apiClient.explore.assets,
    itemsKey: 'items',
    params,
    enabled: !!walletAddress && !!collectionSlug,
  });

  return itemsQuery;
};
