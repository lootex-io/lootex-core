import { HardRefresh } from '../asset/hard-refresh';
import { PriceCell } from '@/components/data-cells';
import { Image } from '@/components/image';
import { useModal } from '@/components/modal-manager';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { type Asset, isErc1155Asset } from '@/sdk/exports/asset';
import { CheckIcon, PlusIcon, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { PurchaseButton } from '../purchase/purchase-button';

export const AssetCard = ({
  asset,
  isSelected,
  toggleItem,
  isOwner,
  isLoading,
  isToggleDisabled,
}: {
  asset?: Asset;
  isSelected?: boolean;
  toggleItem?: (asset: Asset) => void;
  isOwner?: boolean;
  isLoading?: boolean;
  isToggleDisabled?: boolean;
}) => {
  const card = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [imageAttempt, setImageAttempt] = useState(0);

  // Native lazy loading can download an entire page inside the scrolling
  // grid. Start image requests only when a card actually enters the viewport.
  useEffect(() => {
    if (!card.current || !asset?.assetImageUrl || visible) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true);
    });
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [asset?.assetImageUrl, visible]);

  const { onOpen: onOpenAssetModal } = useModal('asset');
  const { onOpen: onOpenSellModal } = useModal('sell');

  return (
    <div
      // the browser flows count and order the grid by these (e2e/browser)
      data-testid={asset ? 'asset-card' : 'asset-card-loading'}
      data-token-id={asset?.assetTokenId}
      ref={card}
      className={cn(
        'flex flex-col overflow-hidden rounded-lg border cursor-pointer group relative',
        isSelected && 'border-[#FFC64A] border-2',
      )}
      onClick={() => {
        if (asset) {
          onOpenAssetModal({
            asset,
          });
        }
      }}
      tabIndex={asset ? 0 : undefined}
      onKeyDown={(e) => {
        if (asset && e.target === e.currentTarget && e.key === 'Enter') {
          onOpenAssetModal({
            asset,
          });
        }
      }}
    >
      {isLoading || !asset ? (
        <div className="aspect-square relative overflow-hidden">
          <Skeleton className="w-full h-full rounded-none" />
        </div>
      ) : (
        <div className="aspect-square relative overflow-hidden">
          {asset.assetImageUrl && !visible ? (
            <div className="h-full bg-neutral-50" />
          ) : (
            <Image
              key={imageAttempt}
              src={asset.assetImageUrl}
              alt={asset.assetName || `#${asset.assetTokenId}`}
              fallback={
                <div className="flex h-full flex-col items-center justify-center gap-2 bg-neutral-50 p-2 text-center">
                  <span className="text-xs text-neutral-500">
                    {asset.assetImageUrl
                      ? 'Image unavailable'
                      : 'No preview yet'}
                  </span>
                  {asset.assetImageUrl ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-full bg-white"
                      onClick={(event) => {
                        event.stopPropagation();
                        setImageAttempt((value) => value + 1);
                      }}
                    >
                      <RefreshCw />
                      Retry image
                    </Button>
                  ) : (
                    <HardRefresh
                      compact
                      assetId={`${asset.collectionChainShortName}/${asset.contractAddress}/${asset.assetTokenId}`}
                    />
                  )}
                </div>
              }
              className="w-full h-full hoverable-bg-image"
            />
          )}
          <div
            className={cn(
              'absolute top-2 right-2 hidden',
              asset.order?.listing || isOwner ? 'md:block' : 'md:hidden',
            )}
          >
            <Button
              size="icon-sm"
              aria-label={`Select #${asset.assetTokenId}`}
              aria-pressed={!!isSelected}
              variant="outline"
              onClick={(e) => {
                e.stopPropagation();
                if (asset?.order?.listing || isOwner) {
                  toggleItem?.(asset);
                }
              }}
              className={cn(
                'hidden group-hover:inline-flex bg-muted/90',
                isSelected && 'inline-flex bg-[#FFC64A] hover:bg-[#FFC64A]',
              )}
              disabled={isToggleDisabled}
            >
              {isSelected ? <CheckIcon /> : <PlusIcon />}
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1 p-2">
        {isLoading ? (
          <Skeleton className="h-[14px] w-[60px]" />
        ) : (
          <span className="text-foreground text-sm font-bold">
            #{asset?.assetTokenId}
          </span>
        )}
        {(isLoading && <Skeleton className="w-full h-9" />) ||
          (asset?.order?.listing && (
            <div className="flex items-center gap-2">
              {isOwner ? (
                // per unit, labelled as such for an ERC-1155 item (V15)
                <PriceCell
                  price={
                    (
                      asset.order.listing.perPrice ?? asset.order.listing.price
                    )?.toString() ?? '0'
                  }
                  symbol={asset.order.listing.priceSymbol}
                  perUnit={isErc1155Asset(asset)}
                />
              ) : (
                <PurchaseButton
                  orderHash={asset.order.listing.hash}
                  contract={asset.contractAddress}
                  tokenId={asset.assetTokenId}
                  // per unit: what the purchase modal compares (U11)
                  price={
                    (
                      asset.order.listing.perPrice ?? asset.order.listing.price
                    )?.toString() ?? '0'
                  }
                  priceSymbol={asset.order.listing.priceSymbol}
                  perUnit={isErc1155Asset(asset)}
                  className="flex-1"
                />
              )}
            </div>
          )) ||
          (isOwner ? (
            <Button
              className="font-brand"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSellModal({
                  assets: asset ? [asset] : [],
                });
              }}
            >
              List Now
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground flex items-center h-5">
              Not for sale
            </span>
          ))}
      </div>
    </div>
  );
};
