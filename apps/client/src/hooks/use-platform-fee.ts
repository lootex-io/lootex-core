import { apiClient } from '@/lib/lootex';
import { getPlatformFees } from '@/sdk/exports/order';
import { type QueryClient, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

export const platformFeeQuery = {
  queryKey: ['platform-fee'],
  queryFn: () => apiClient.orders.getPlatformFeeInfo(),
  staleTime: 60 * 1000,
};

/** Marketplace fee as configured on the server; `[]` when none is charged. */
export const fetchPlatformFees = async (queryClient: QueryClient) =>
  getPlatformFees(await queryClient.fetchQuery(platformFeeQuery));

/** The marketplace fee list (recipient and percentage), as new orders use it. */
export const usePlatformFees = () => {
  const { data } = useQuery(platformFeeQuery);
  return useMemo(() => data ? getPlatformFees(data) : undefined, [data]);
};

/** Marketplace fee rate in percent for price breakdowns (0 when none). */
export const usePlatformFeePercentage = () => {
  const { data } = useQuery(platformFeeQuery);
  return getPlatformFees(data)[0]?.percentage ?? 0;
};
