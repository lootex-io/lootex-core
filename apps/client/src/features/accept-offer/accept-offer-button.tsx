import { useModal } from '@/components/modal-manager';
import { Button, type ButtonProps } from '@/components/ui/button';
import { useAuthGuard } from '@/hooks/use-auth-guard';
import { useToast } from '@/hooks/use-toast';
import { apiClient } from '@/lib/lootex';
import { cn } from '@/lib/utils';
import { useMutation } from '@tanstack/react-query';
import type { Asset } from '@/sdk/exports/asset';
import { type ShownPrice, getOrderShape, toOfferOrder } from '@/sdk/exports/order';
import { OfferAssetMissingError } from './offer-breakdown';
import { useConnection } from 'wagmi';

/**
 * Accepts an OFFER. What the element it sits in shows — the per-unit offer
 * (`shown`) and the asset — goes into the modal with the order (review 4,
 * U11): another price must be accepted there, another item is refused.
 * `asset` is required (review 6, X6): the asset the row / button shows, or
 * `null` only where nothing is pictured because the user picks the items in
 * the modal (a collection offer); an ITEM offer reached with `null` is
 * refused here, never completed from the order's own description.
 */
export const AcceptOfferButton = ({
  orderHash,
  className,
  size,
  asset,
  shown,
  children = 'Accept Offer',
}: {
  orderHash: `0x${string}`;
  className?: string;
  size?: ButtonProps['size'];
  asset: Asset | null;
  /** the per-unit offer the row / button shows */
  shown: ShownPrice;
  children?: React.ReactNode;
}) => {
  const { address } = useConnection();
  const account = address ? { address } : undefined;
  const { toast } = useToast();
  const { mutate, isPending } = useMutation({
    mutationFn: async () => {
      const data = await apiClient.orders.getOrders({
        hash: orderHash,
        limit: 1,
        page: 1,
      });
      const fullOrder = data.orders.find(
        (order) => order.hash.toLowerCase() === orderHash.toLowerCase(),
      );

      if (!fullOrder) {
        throw new Error('Order not found');
      }

      if (fullOrder.offerer.toLowerCase() === account?.address?.toLowerCase()) {
        throw new Error('You cannot accept your own offer');
      }

      // only an offer (by its own Seaport parameters) can be accepted (S3)
      const order = toOfferOrder(fullOrder);
      // X6: an item offer is accepted only for the asset this element shows
      if (!asset && getOrderShape(order).kind !== 'collection-offer') {
        throw new OfferAssetMissingError();
      }
      return order;
    },
    onSuccess: (order) => {
      onOpenAcceptOfferModal({
        order,
        shown,
        ...(asset ? { assets: [asset] } : {}),
      });
    },
    onError: (error) => {
      toast({
        title: 'Unable to accept',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const { onOpen: onOpenAcceptOfferModal } = useModal('acceptOffer');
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
      {children}
    </Button>
  );
};
