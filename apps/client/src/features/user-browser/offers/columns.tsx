'use client';

import { AddressCell, ItemCell, PriceCell } from '@/components/data-cells';
import { useModal } from '@/components/modal-manager';
import { Button } from '@/components/ui/button';
import { AcceptOfferButton } from '@/features/accept-offer/accept-offer-button';
import { formatRelativeTime } from '@/utils/format';
import type { ColumnDef } from '@tanstack/react-table';
import { type LootexOrder, orderUnits } from '@/sdk/exports/order';
import { useConnection } from 'wagmi';
import { offerPriceAction } from './offer-price-action';
import { useHoldsOfferNft } from './use-holds-offer-nft';

/**
 * An offer row is never a purchase (S3: the "price" used to open the purchase
 * modal on someone's offer, whose fulfilment gives the clicker's NFT away).
 * The holder of what the offer asks for can accept it; everyone else sees the
 * price.
 */
const CustomPriceCell = ({ order }: { order?: LootexOrder }) => {
  const { address } = useConnection();
  const { data: holds = false } = useHoldsOfferNft(order, address);

  if (!order) return '--';

  const price = (
    <PriceCell
      price={order.perPrice?.toString() ?? ''}
      symbol={order.priceSymbol}
    />
  );

  if (offerPriceAction({ order, viewer: address, holds }) === 'accept') {
    return (
      <div className="flex items-center gap-2">
        {price}
        <AcceptOfferButton
          orderHash={order.hash}
          size="sm"
          // X6: the item this row shows (its Item column); a collection
          // offer row pictures none, its items are picked in the modal
          asset={order.offerType === 'Collection' ? null : (order.assets?.[0] ?? null)}
          shown={{ unitPrice: order.perPrice, currencySymbol: order.priceSymbol }}
        >
          Accept
        </AcceptOfferButton>
      </div>
    );
  }

  return price;
};

export const columns: ColumnDef<LootexOrder>[] = [
  {
    header: 'Type',
    cell: ({ row }) => {
      return (
        <span className="text-sm font-bold capitalize">
          {row.original.offerType === 'Collection' &&
          row.original.category === 'offer'
            ? 'Collection offer'
            : 'Offer'}
        </span>
      );
    },
  },
  {
    accessorKey: 'name',
    header: 'Item',
    cell: ({ row }) => {
      const { onOpen: openAssetModal } = useModal('asset');
      const isCollectionOffer = row.original.offerType === 'Collection';

      const itemImageUrl = isCollectionOffer
        ? row.original.collections?.[0].logoImageUrl
        : row.original.assets?.[0].assetImageUrl;

      const itemTitle = isCollectionOffer
        ? row.original.collections?.[0].name
        : `#${row.original.assets?.[0].assetTokenId}`;
      const itemSubtitle = !isCollectionOffer
        ? row.original.assets?.[0].collectionName
        : undefined;

      return (
        <ItemCell
          imageUrl={itemImageUrl ?? undefined}
          title={itemTitle}
          subtitle={itemSubtitle}
          className="cursor-pointer"
          onClick={() => openAssetModal({ asset: row.original.assets?.[0] })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              openAssetModal({ asset: row.original.assets?.[0] });
            }
          }}
        />
      );
    },
  },
  {
    accessorKey: 'perPrice',
    header: 'Unit Price',
    cell: ({ row }) => {
      return <CustomPriceCell order={row.original} />;
    },
  },
  {
    accessorKey: 'quantity',
    header: 'Quantity',
    cell: ({ row }) => {
      // from the checked shape, as BigInt (S2), not consideration[0]
      const units = orderUnits(row.original);

      if (!units) return '--';

      return `${units.quantity - units.available} / ${units.quantity}`;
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
  {
    id: 'actions',
    header: 'Action',
    cell: ({ row }) => {
      const { address } = useConnection();
      const account = address ? { address } : undefined;
      const { onOpen: onOpenCancelOfferModal } = useModal('cancelListing');

      const isOfferer = Boolean(
        account &&
          account?.address?.toLowerCase() ===
            row.original.offerer?.toLowerCase(),
      );

      if (isOfferer) {
        return (
          <Button
            onClick={() =>
              onOpenCancelOfferModal({
                category: 'offer',
                orders: [row.original],
              })
            }
            variant="secondary"
            size="sm"
          >
            Cancel Offer
          </Button>
        );
      }

      return null;
    },
  },
];
