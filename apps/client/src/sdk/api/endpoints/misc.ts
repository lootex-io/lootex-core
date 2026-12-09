import { apiPath, segment } from '../path';
import type { createRequest } from '../request';

export type SyncTxHashParams = {
  chainId: number;
  txHash: `0x${string}`;
};

export type SyncOrderParams = {
  hash: `0x${string}`;
  chainId?: number;
  exchangeAddress: `0x${string}`;
};

export const createMiscEndpoints = (
  request: ReturnType<typeof createRequest>,
) => ({
  /**
   * Reports a mined transaction so the server re-reads its Seaport events.
   * The answer's shape depends on the transaction, hence the type parameter.
   */
  syncTxHash: async <Response = boolean>(params: SyncTxHashParams) => {
    return request<Response>({
      method: 'PUT',
      path: apiPath(
        'v3',
        'orders',
        'sync',
        segment.chainId(params.chainId),
        segment.txHash(params.txHash),
      ),
    });
  },
  syncOrder: async (params: SyncOrderParams) => {
    return request({
      method: 'GET',
      path: apiPath('v3', 'orders', 'sync'),
      query: params,
    });
  },
});
