import { apiClient } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { useQuery } from '@tanstack/react-query';
import type { Collection } from './columns';
import { tradingBoardQueryParams } from './query-params';

export type MarketRow = Collection & {
  openSeaFloor?: number | null;
  openSeaOwners?: number | null;
  imageCount?: number;
};

export const volumeText = (volume: number | undefined | null) =>
  volume == null
    ? '—'
    : `${volume.toLocaleString('en-US', { maximumFractionDigits: 5 })} ETH`;

export function useDirectory(enabled = true): MarketRow[] {
  return (
    useQuery({
      queryKey: ['collection-directory', defaultChain.id],
      queryFn: () =>
        apiClient.collections.getTradingBoard(
          tradingBoardQueryParams({
            timeRange: 'one_day',
            chainId: defaultChain.id,
          }),
        ),
      enabled,
      refetchInterval: (query) =>
        query.state.data?.tradingBoard.some((row) => row.indexing)
          ? 20000
          : false,
      staleTime: 15000,
    }).data?.tradingBoard.filter((row) => row.indexing) ?? []
  );
}

export function IndexProgress({
  state,
  detail = false,
}: {
  state: NonNullable<Collection['indexing']>;
  detail?: boolean;
}) {
  const {
    indexed,
    scanned,
    total,
    pendingChunks,
    lastScanAt,
    transferBlock,
    transferUpdatedAt,
  } = state;
  const n = (value: number) => value.toLocaleString('en-US');
  const status =
    scanned < total
      ? scanned
        ? 'Backfill'
        : 'Queued'
      : pendingChunks
        ? 'Retrying'
        : 'Scan complete';
  return (
    <div className="space-y-1 text-xs tabular-nums text-slate-600">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="font-semibold text-slate-900">
          {n(indexed)} NFTs indexed
        </span>
        <span>
          {status} · {n(scanned)} / {n(total)} IDs
        </span>
      </div>
      <progress
        aria-label="Token IDs scanned"
        className="block h-1 w-full overflow-hidden rounded-full accent-blue-600"
        max={total}
        value={scanned}
      />
      {pendingChunks > 0 && (
        <p className="text-amber-800">
          {n(pendingChunks)} batches pending retry
        </p>
      )}
      {detail && (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <span>
            Last scan{' '}
            {lastScanAt ? new Date(lastScanAt).toLocaleString() : 'pending'}
          </span>
          <span>
            Transfers through block{' '}
            {transferBlock ? n(transferBlock) : 'pending'}
            {transferUpdatedAt &&
              ` · ${new Date(transferUpdatedAt).toLocaleString()}`}
          </span>
        </div>
      )}
    </div>
  );
}
