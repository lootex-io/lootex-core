import { ItemCell, PriceCell } from '@/components/data-cells';
import { useModal } from '@/components/modal-manager';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { useAuthGuard } from '@/hooks/use-auth-guard';
import { useToast } from '@/hooks/use-toast';
import { apiClient } from '@/lib/lootex';
import { PopoverClose } from '@radix-ui/react-popover';
import { useMutation } from '@tanstack/react-query';
import { ShoppingCartIcon, Trash2Icon, XIcon } from 'lucide-react';
import {
  maxSelectedItems,
  useSelectionStore,
} from '../collection-browser/selection-store';
import { isErc1155Asset } from '@/sdk/exports/asset';
import { cartTotals, listingsForCheckout } from './checkout';

export const Cart = () => {
  const {
    selectedItems,
    setSelectedItems,
    removeItemByOrderHash,
    removeItemsByOrderHashes,
  } = useSelectionStore();
  const { toast } = useToast();
  const { onOpen: onOpenPurchaseModal } = useModal('purchase');
  const authGuard = useAuthGuard();

  const mutation = useMutation({
    mutationFn: async () => {
      // the selection is shared with the owner's list / transfer mode: an
      // item without a listing has no order to buy
      const requested = new Set(
        selectedItems
          .map((item) => item.orderHash.toLowerCase())
          .filter((hash) => hash !== '0x'),
      );
      if (requested.size > maxSelectedItems) {
        throw new Error(
          `At most ${maxSelectedItems} items can be bought at once; remove ${requested.size - maxSelectedItems}.`,
        );
      }
      const { orders } = await apiClient.orders.getOrders({
        hashes: [...requested] as `0x${string}`[],
        limit: 20,
        page: 1,
      });

      const { listings, refused } = listingsForCheckout(orders, requested);
      return {
        listings,
        refused: refused + (selectedItems.length - requested.size),
      };
    },
    onSuccess: ({ listings, refused }) => {
      if (refused > 0) {
        removeItemsByOrderHashes(
          selectedItems
            .map((item) => item.orderHash)
            .filter(
              (hash) =>
                !listings.some(
                  (listing) => listing.hash.toLowerCase() === hash.toLowerCase(),
                ),
            ),
        );
        toast({
          title: `${refused} cart item(s) removed`,
          description: 'They are no longer listings that can be bought.',
          variant: 'destructive',
        });
      }
      if (listings.length > 0) {
        // what each cart line shows: its NFT and per-unit price (U11)
        onOpenPurchaseModal({
          orders: listings,
          shown: selectedItems
            .filter((item) => item.orderHash !== '0x')
            .map((item) => ({
              orderHash: item.orderHash,
              contract: item.contractAddress,
              tokenId: item.assetTokenId,
              unitPrice: item.perPrice,
              currencySymbol: item.priceSymbol,
            })),
        });
      }
    },
    onError: (error) => {
      toast({
        title: 'Unable to check out',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  // V15: Σ quantity × unit price, exact; each line counts the one unit the
  // purchase modal buys of it by default
  const totalPriceBreakdown = cartTotals(selectedItems);

  return (
    <div className="flex items-center gap-2">
      <Button
        onClick={() => {
          authGuard(() => {
            mutation.mutate();
          });
        }}
        isLoading={mutation.isPending}
        disabled={mutation.isPending || selectedItems.length === 0}
        className="min-w-[100px] h-auto"
      >
        {selectedItems.length === 0 ? (
          'Buy'
        ) : (
          <>
            <p>{`Buy ${selectedItems.length} items for`}</p>
            <div className="flex flex-col items-end">
              {totalPriceBreakdown.map((breakdown) => (
                <PriceCell
                  key={breakdown.priceSymbol}
                  price={breakdown.totalPrice}
                  symbol={breakdown.priceSymbol}
                  symbolClassName="text-primary-foreground"
                />
              ))}
            </div>
          </>
        )}
      </Button>
      <Popover>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="icon"
            className="relative hidden md:inline-flex"
          >
            <ShoppingCartIcon className="w-4 h-4" />
            {selectedItems.length > 0 && (
              <Badge className="bg-[#FFE9A8] hover:bg-[#FFE9A8] text-[#2C2C2C] text-xs h-4 px-1 py-0.5 absolute top-[-12px] right-[-12px]">
                {selectedItems.length}
              </Badge>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={6}>
          <div className="flex flex-col gap-2">
            <div className="flex justify-between items-center">
              <h2 className="text-lg font-brand flex items-center gap-1">
                Cart{' '}
                <Badge className="bg-[#FFE9A8] hover:bg-[#FFE9A8] text-[#2C2C2C]">
                  {selectedItems.length}
                </Badge>
              </h2>
              <div className="flex items-center gap-1">
                {selectedItems.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSelectedItems([])}
                  >
                    Clear all
                  </Button>
                )}
                <PopoverClose asChild>
                  <Button variant="ghost" size="icon-sm">
                    <XIcon className="w-4 h-4" />
                  </Button>
                </PopoverClose>
              </div>
            </div>
            <div className="flex flex-col gap-2 max-h-[460px] overflow-y-auto">
              {(selectedItems.length &&
                selectedItems?.map((item) => (
                  <ItemCell
                    key={item.orderHash}
                    imageUrl={item.assetImageUrl}
                    title={`#${item.assetTokenId}`}
                    className="flex gap-2 justify-between items-center"
                  >
                    <PriceCell
                      price={item.perPrice?.toString() ?? ''}
                      symbol={item.priceSymbol}
                      perUnit={isErc1155Asset(item)}
                      className="text-sm"
                    />
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => removeItemByOrderHash(item.orderHash)}
                    >
                      <Trash2Icon className="w-4 h-4" />
                    </Button>
                  </ItemCell>
                ))) || (
                <div className="text-sm text-gray-500">No items in cart</div>
              )}
            </div>
            <Separator />
            <div className="flex justify-between">
              <div className="text-sm">Total</div>
              {(totalPriceBreakdown.length > 0 && (
                <div className="flex flex-col items-end">
                  {totalPriceBreakdown.map((breakdown) => (
                    <PriceCell
                      key={breakdown.priceSymbol}
                      price={breakdown.totalPrice}
                      symbol={breakdown.priceSymbol}
                    />
                  ))}
                </div>
              )) ||
                '--'}
            </div>
            {/* <Button
              onClick={() => mutation.mutate()}
              isLoading={mutation.isPending}
              disabled={mutation.isPending || selectedItems.length === 0}
            >
              Checkout
            </Button> */}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
};
