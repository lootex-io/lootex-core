import { PriceCell } from '@/components/data-cells';
import { DataTable } from '@/components/data-table';
import { Button } from '@/components/ui/button';
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { apiClient } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { useItemsQuery } from '@/lib/use-items-query';
import type { RowSelectionState } from '@tanstack/react-table';
import type { Asset } from '@/sdk/exports/asset';
import {
  type LootexOrder,
  getOrderShape,
  orderUnits,
} from '@/sdk/exports/order';
import { useMemo, useState } from 'react';
import { useConnection } from 'wagmi';
import { columns } from './columns';
import { offerPerUnit, selectedAssets, selectionKey } from './offer-breakdown';

export const SelectItemsStep = ({
  order,
  onSubmit,
}: {
  order?: LootexOrder;
  onSubmit: (assets: Asset[]) => void;
}) => {
  const { address } = useConnection();
  const account = address ? { address } : undefined;
  const collection = order?.collections?.[0];
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});

  const handleSelectAsset = () => {
    // row ids are contract/token id (U15): a refetch that reorders or
    // replaces rows between ticking and Sell can not swap the items sold
    onSubmit(selectedAssets(items, rowSelection));
  };

  const params = {
    isCount: true,
    sortBy: 'bestListPrice',
    chainId: collection?.chainId ?? defaultChain.id,
    collectionSlugs: [collection?.slug ?? ''],
    limit: 10,
    page: 1,
    walletAddress: account?.address,
  };

  const itemsQuery = useItemsQuery<
    typeof apiClient.explore.assets,
    Asset,
    'items'
  >({
    queryKey: ['instant-sell-items', params],
    queryFn: apiClient.explore.assets,
    itemsKey: 'items',
    params,
  });

  // the contract and per-unit offer from the order's own Seaport parameters:
  // the list is fetched by the order book's collection slug, which may name
  // another contract (T7) — such items are not offered for selection
  const offered = useMemo(() => {
    try {
      if (!order) return undefined;
      const shape = getOrderShape(order);
      const perUnit = offerPerUnit(order);
      if (shape.kind !== 'collection-offer' || !perUnit) return undefined;
      // what the seller receives per item: the offer less the fee items it
      // carries (U15: the gross "each for" overstated it)
      return {
        contract: shape.nft.token,
        perUnit: perUnit.net,
        symbol: perUnit.symbol,
      };
    } catch {
      return undefined;
    }
  }, [order]);

  const items = useMemo(
    () =>
      (itemsQuery.items ?? []).filter(
        (item) =>
          !!offered &&
          `${item.contractAddress}`.toLowerCase() === offered.contract,
      ),
    [itemsQuery.items, offered],
  );

  const maxSelection = useMemo(() => {
    if (!order) {
      return 0;
    }

    // unfilled units from the checked shape (S2), at most 10 per accept
    const available = orderUnits(order)?.available ?? 0n;
    return available < 10n ? Number(available) : 10;
  }, [order]);

  return (
    <>
      <DialogHeader>
        <DialogTitle>Select Items to Sell</DialogTitle>
        <DialogDescription>
          Select up to <span className="font-bold">{maxSelection}</span> items
          to sell instantly; you receive, for each,{' '}
          <PriceCell
            price={offered?.perUnit ?? ''}
            symbol={offered?.symbol ?? ''}
            exact
            className="inline"
          />
          .
        </DialogDescription>
      </DialogHeader>
      <div className="max-h-[400px] rounded-md bg-white p-2">
        <DataTable
          columns={[
            ...columns,
            {
              header: 'Price',
              cell: ({ row }) => {
                return offered ? (
                  <PriceCell
                    price={offered.perUnit}
                    symbol={offered.symbol}
                    exact
                  />
                ) : (
                  '--'
                );
              },
            },
          ]}
          data={items.map((item) => ({
            ...item,
            maxSelected: maxSelection,
          }))}
          rowSelection={rowSelection}
          setRowSelection={setRowSelection}
          getRowId={selectionKey}
          infiniteScrollProps={{
            hasNextPage: itemsQuery.hasNextPage,
            isFetching: itemsQuery.isFetching,
            fetchNextPage: itemsQuery.fetchNextPage,
            threshold: 0,
          }}
        />
      </div>
      <DialogFooter>
        <Button
          className="font-brand"
          disabled={selectedAssets(items, rowSelection).length === 0}
          onClick={handleSelectAsset}
        >
          Sell {selectedAssets(items, rowSelection).length} items
        </Button>
      </DialogFooter>
    </>
  );
};
