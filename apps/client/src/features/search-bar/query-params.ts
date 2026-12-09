import type { GetCollectionsParams } from '@/sdk/exports/api/endpoints/collection';

/**
 * The search bar's collection search (review 5, GAP 1a): an empty or blank
 * input sends no `keywords`. e2e/tests/30-client-contract sends it.
 */
export const searchCollectionsQueryParams = ({
  keywords,
  chainId,
}: {
  keywords?: string;
  chainId: number;
}): GetCollectionsParams => ({
  keywords: keywords?.trim() || undefined,
  page: 1,
  limit: 20,
  chainId,
});
