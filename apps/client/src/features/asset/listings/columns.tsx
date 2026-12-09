'use client';

import { AddressCell, PriceCell } from '@/components/data-cells';
import { PurchaseButton } from '@/features/purchase/purchase-button';
import { formatRelativeTime } from '@/utils/format';
import type { ColumnDef } from '@tanstack/react-table';

import type { Asset } from '@/sdk/exports/asset';
import { type LootexOrder, orderUnits } from '@/sdk/exports/order';
import { useConnection } from 'wagmi';

const CustomPriceCell = ({
  order,
  asset,
}: {
  order?: LootexOrder;
  /** the asset of the page the table is on: the NFT the row is shown for */
  asset?: Pick<Asset, 'contractAddress' | 'assetTokenId'>;
}) => {
  const { address } = useConnection();
  const account = address ? { address } : undefined;

  const isOfferer = Boolean(
    account &&
      account?.address?.toLowerCase() === order?.offerer?.toLowerCase(),
  );

  if (!order || !asset) return '--';

  if (isOfferer) {
    return (
      <PriceCell
        price={order.perPrice?.toString() ?? ''}
        symbol={order.priceSymbol}
      />
    );
  }

  return (
    <PurchaseButton
      orderHash={order.hash}
      contract={asset.contractAddress}
      tokenId={asset.assetTokenId}
      price={order.perPrice?.toString() ?? ''}
      priceSymbol={order.priceSymbol}
    />
  );
};

export const columns: ColumnDef<
  LootexOrder & { listingAsset?: Pick<Asset, 'contractAddress' | 'assetTokenId'> }
>[] = [
  {
    accessorKey: 'perPrice',
    header: 'Unit Price',
    cell: ({ row }) => {
      return (
        <CustomPriceCell
          order={row.original}
          asset={row.original.listingAsset}
        />
      );
    },
  },
  {
    accessorFn: (row) => orderUnits(row)?.available.toString(),
    header: 'Quantity',
    cell: ({ row }) => {
      // from the checked shape (S2): what is still for sale
      return <div>{orderUnits(row.original)?.available.toString() ?? '--'}</div>;
    },
  },
  {
    accessorKey: 'from',
    header: 'From',
    cell: ({ row }) => {
      if (!row.original.offerer) return '--';
      return <AddressCell address={row.original.offerer} />;
    },
  },
  {
    accessorKey: 'endTime',
    header: 'Expire',
    cell: ({ row }) => {
      if (!row.original.endTime) return '--';

      return (
        <span className="text-sm whitespace-nowrap">
          {/* @ts-ignore */}
          {formatRelativeTime(row.original.endTime * 1000)}
        </span>
      );
    },
  },
];
