import { PriceCell } from '@/components/data-cells';
import { useModal } from '@/components/modal-manager';
import { Button, type ButtonProps } from '@/components/ui/button';
import { useAuthGuard } from '@/hooks/use-auth-guard';
import { useToast } from '@/hooks/use-toast';
import { apiClient } from '@/lib/lootex';
import { cn } from '@/lib/utils';
import { toListingOrder } from '@/sdk/exports/order';
import { useMutation } from '@tanstack/react-query';
import { SparkleIcon } from 'lucide-react';
import { useConnection } from 'wagmi';

/**
 * Buys a LISTING. Give it a listing's hash only: the order it fetches is
 * branded `ListingOrder` (or refused) before the purchase modal sees it.
 * What the button shows — the NFT it sits on and the per-unit `price` — goes
 * into the modal with the order (review 4, U11): the modal refuses an order
 * for another NFT and makes the user accept another price.
 */
export const PurchaseButton = ({
  orderHash,
  contract,
  tokenId,
  price,
  priceSymbol,
  className,
  size,
  perUnit,
}: {
  orderHash: `0x${string}`;
  /** the NFT the button is shown for */
  contract: string;
  tokenId: string;
  /** the per-unit price the button shows */
  price: string;
  priceSymbol: string;
  className?: string;
  size?: ButtonProps['size'];
  /** an ERC-1155 item: `price` is labelled as the price of one unit (V15) */
  perUnit?: boolean;
}) => {
  const { address } = useConnection();
  const { toast } = useToast();
  const { mutate, isPending } = useMutation({
    mutationFn: async () => {
      const data = await apiClient.orders.getOrders({
        hash: orderHash,
        limit: 1,
        page: 1,
      });
      // the answer must be the order asked for, not whatever came first
      const fullOrder = data.orders.find(
        (order) => order.hash.toLowerCase() === orderHash.toLowerCase(),
      );

      if (!fullOrder) {
        throw new Error('Order not found');
      }

      if (fullOrder.offerer.toLowerCase() === address?.toLowerCase()) {
        throw new Error('You cannot purchase your own order');
      }

      // only a listing (by its own Seaport parameters) can be bought: an
      // offer's fulfilment would hand over the buyer's NFT (S3)
      return toListingOrder(fullOrder);
    },
    onSuccess: (order) => {
      onOpenPurchaseModal({
        orders: [order],
        shown: [
          {
            orderHash,
            contract,
            tokenId,
            unitPrice: price,
            currencySymbol: priceSymbol,
          },
        ],
      });
    },
    onError: (error) => {
      toast({
        title: 'Unable to purchase',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const { onOpen: onOpenPurchaseModal } = useModal('purchase');
  const authGuard = useAuthGuard();

  return (
    <Button
      variant="secondary"
      onClick={(e) => {
        e.stopPropagation();
        authGuard(() => {
          mutate();
        });
      }}
      disabled={isPending}
      className={cn(className)}
      isLoading={isPending}
      size={size}
    >
      <PriceCell
        price={price?.toString() ?? '0'}
        symbol={priceSymbol}
        perUnit={perUnit}
      />
      <SparkleIcon className="w-4 h-4" />
    </Button>
  );
};
