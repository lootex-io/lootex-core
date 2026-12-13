'use client';

import { DataTable } from '@/components/data-table';
import { apiClient } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { useItemsQuery } from '@/lib/use-items-query';
import { Rankings } from './rankings';
import type {
  GetCollectionTradingBoardParams,
  GetCollectionTradingBoardResponse,
} from '@/sdk/exports/api/endpoints/collection';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { columns } from './columns';
import {
  TRADING_BOARD_TABS,
  type TradingBoardTab,
  tradingBoardQueryParams,
} from './query-params';
import { TimeRangeTabs } from './time-range-tabs';

export default function Collections() {
  const [bySales, setBySales] = useState(false);
  const router = useRouter();
  const [timeRange, setTimeRange] = useState<TradingBoardTab>('one_day');

  const params = tradingBoardQueryParams({
    timeRange,
    chainId: defaultChain.id,
  });

  const itemsQuery = useItemsQuery<
    typeof apiClient.collections.getTradingBoard,
    GetCollectionTradingBoardResponse['tradingBoard'][0],
    'tradingBoard',
    GetCollectionTradingBoardParams
  >({
    queryKey: ['collections', 'homepage', { timeRange, chainId: defaultChain.id }],
    queryFn: apiClient.collections.getTradingBoard,
    itemsKey: 'tradingBoard',
    refetchInterval: 20000,
    params,
  });

  const curated = itemsQuery.items.some((row) => row.indexing);
  return (
    <>
      <div className="flex items-end justify-between gap-2 border-b pb-4">
        <div className="flex gap-3 sm:gap-6 text-xl sm:text-[30px] leading-tight font-black tracking-tight">
          {curated || itemsQuery.isLoading ? (
            ['Top', 'Sales'].map((label) => (
              <button
                key={label}
                type="button"
                aria-pressed={bySales === (label === 'Sales')}
                onClick={() => setBySales(label === 'Sales')}
                className="uppercase tracking-tight text-neutral-400 aria-pressed:text-foreground hover:text-foreground"
              >
                {label}
              </button>
            ))
          ) : (
            <span>Collections</span>
          )}
        </div>
        <TimeRangeTabs
          value={timeRange}
          onValueChange={(value) => {
            const tab = TRADING_BOARD_TABS.find((t) => t.value === value);
            if (tab) setTimeRange(tab.value);
          }}
        />
      </div>
      {itemsQuery.isLoading ? (
        <div className="py-8 space-y-5">
          <output className="sr-only">Loading collections</output>
          {Array.from({ length: 8 }, (_, i) => i + 1).map((rank) => (
            <div key={rank} className="flex gap-3 items-center animate-pulse">
              <div className="size-9 bg-secondary rounded" />
              <div className="h-4 w-1/4 bg-secondary rounded" />
              <div className="h-4 w-16 bg-secondary rounded ml-auto" />
            </div>
          ))}
        </div>
      ) : itemsQuery.isError ? (
        <button
          type="button"
          className="my-8 underline"
          onClick={() => itemsQuery.refetch()}
        >
          Could not load collections. Retry
        </button>
      ) : !itemsQuery.items.length ? (
        <p className="py-10 text-muted-foreground">
          No collections indexed yet.
        </p>
      ) : curated ? (
        <Rankings rows={itemsQuery.items} bySales={bySales} />
      ) : (
        <DataTable
          columns={columns}
          data={itemsQuery.items}
          className="max-w-full max-h-[70vh] overflow-y-auto"
          fixedFirstColumn
          rowClassName="cursor-pointer"
          onRowClick={(row, event) => {
            if (event.ctrlKey || event.metaKey) {
              window.open(`/collections/${row.slug}`, '_blank');
            } else {
              router.push(`/collections/${row.slug}`);
            }
          }}
          infiniteScrollProps={{
            hasNextPage: itemsQuery.hasNextPage,
            isFetching: itemsQuery.isFetching,
            fetchNextPage: itemsQuery.fetchNextPage,
            threshold: 0,
          }}
        />
      )}
      {curated && itemsQuery.hasNextPage && (
        <button
          type="button"
          className="py-4 underline"
          onClick={() => itemsQuery.fetchNextPage()}
        >
          Show more
        </button>
      )}
    </>
  );
}
