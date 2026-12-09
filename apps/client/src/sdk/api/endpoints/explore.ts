import type { Account } from '../../account/types';
import type { Asset } from '../../asset/types';
import { apiPath } from '../path';
import type { createRequest } from '../request';

import type { GetAssetsParams, GetAssetsResponse } from './asset';
import type {
  GetCollectionsParams,
  GetCollectionsResponse,
} from './collection';
import type { PaginatedParams, PaginatedResponse } from './utils';

export type ExploreDailyAssetsResponse = {
  items: Asset[];
  pagination: {
    page: number;
    totalPage: number;
    limitPerPage: number;
    count: number;
  };
};

export const createExploreEndpoints = (
  request: ReturnType<typeof createRequest>,
) => ({
  assets: (params: GetAssetsParams) => {
    return request<GetAssetsResponse>({
      method: 'GET',
      path: apiPath('v3', 'explore', 'assets'),
      query: params,
    });
  },
  collections: (params: Partial<GetCollectionsParams>) => {
    return request<GetCollectionsResponse>({
      method: 'GET',
      path: apiPath('v3', 'explore', 'collections'),
      query: params,
    });
  },
  dailyAssets: () => {
    return request<ExploreDailyAssetsResponse>({
      method: 'GET',
      path: apiPath('v3', 'explore', 'assets-by-daily'),
    });
  },
});
