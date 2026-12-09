import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { lootex } from '@/lib/lootex';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  createMarketplace,
  syncUntilApplied,
} from '@/sdk/exports/marketplace';
import { type LootexOrder, isUsableOrder } from '@/sdk/exports/order';
import { useSendTransaction } from '../wallet/use-send-transaction';

export const CancelListingModal = ({
  orders,
  category = 'listing',
  isOpen,
  setIsOpen,
}: {
  orders?: LootexOrder[];
  category?: 'listing' | 'offer';
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
}) => {
  const { toast } = useToast();

  const marketplace = createMarketplace({
    client: lootex,
  });

  const queryClient = useQueryClient();
  const { mutateAsync: sendTransactionAsync } = useSendTransaction();

  // Z3 (review 8): an unrepaired legacy order has no Seaport parameters, so
  // it cannot be cancelled by them; the maker is told so and offered the
  // counter increment, which cancels EVERY open order they signed
  const unusable = (orders ?? []).filter((order) => !isUsableOrder(order));
  const usableCount = (orders?.length ?? 0) - unusable.length;

  const cancelListingMutation = useMutation({
    mutationFn: async (mode: 'cancel' | 'incrementCounter' = 'cancel') => {
      if (!orders) {
        throw new Error('No orders provided');
      }

      const execution = await marketplace.cancelOrders({
        orders,
        chainId: orders[0].chainId,
      });

      if (mode === 'incrementCounter') {
        if (!execution.counterIncrement) {
          throw new Error(`This ${category} can be cancelled normally`);
        }
        const tx = await execution.counterIncrement.buildTransaction();
        const txReceipt = await sendTransactionAsync(tx);
        return { txReceipt, syncTxHashes: execution.syncTxHashes };
      }

      // B11: nothing left to cancel is said, not a TypeError on actions[0]
      const [action, ...more] = execution.actions;
      if (!action || more.length > 0) {
        throw new Error(
          action
            ? 'Refusing: the cancellation would need several transactions'
            : execution.refused.length > 0
              ? execution.refused[0].reason
              : `This ${category} is already cancelled`,
        );
      }

      const tx = await action.buildTransaction();

      const txReceipt = await sendTransactionAsync(tx);

      return { txReceipt, syncTxHashes: execution.syncTxHashes };
    },
    onSuccess: async ({ txReceipt, syncTxHashes }) => {
      setIsOpen(false);

      // the order book applies the cancel only after EVENT_POLLER_CONFIRMATIONS
      // blocks (default 5, about 10 s): say so instead of leaving the user
      // looking at a listing that seems still active
      const confirming = toast({
        title: 'Confirming the cancellation…',
        description:
          'The listing disappears once the transaction is confirmed on chain.',
      });
      try {
        await syncUntilApplied({
          sync: async () =>
            (
              (await syncTxHashes([txReceipt.transactionHash])) as unknown[]
            )[0],
        });
      } catch (error) {
        console.error(error);
      }
      confirming.dismiss();
      queryClient.invalidateQueries({ queryKey: ['my-items'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
      queryClient.invalidateQueries({ queryKey: ['nfts'] });
      queryClient.invalidateQueries({ queryKey: ['asset-listings'] });
      queryClient.invalidateQueries({ queryKey: ['listings'] });
      queryClient.invalidateQueries({ queryKey: ['offers'] });
      queryClient.invalidateQueries({ queryKey: ['offers-made'] });
      queryClient.invalidateQueries({ queryKey: ['offers-received'] });
    },
    onError: (error) => {
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Cancel {category}</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col items-start gap-4">
          {usableCount > 0 && (
            <p className="text-gray-600">
              Are you sure you want to cancel the {category}?
            </p>
          )}
          {unusable.length > 0 && (
            <p className="text-gray-600" data-testid="cancel-unrepaired">
              {unusable.length === 1 ? 'This' : `${unusable.length} of these`}{' '}
              {category}
              {unusable.length === 1 ? ' is an older order whose' : 's are older orders whose'}{' '}
              signed terms the marketplace could not recover, so{' '}
              {unusable.length === 1 ? 'it' : 'they'} cannot be cancelled on
              {unusable.length === 1 ? ' its' : ' their'} own. You can cancel
              {unusable.length === 1 ? ' it' : ' them'} by incrementing your
              Seaport counter: this cancels every open listing and offer you
              have signed on this marketplace, on every collection, and you
              would have to list or offer again.
            </p>
          )}
        </div>

        <DialogFooter>
          {unusable.length > 0 && (
            <Button
              variant="outline"
              onClick={() => cancelListingMutation.mutate('incrementCounter')}
              isLoading={cancelListingMutation.isPending}
              className="font-brand"
            >
              Cancel all my open orders
            </Button>
          )}
          {usableCount > 0 && (
            <Button
              variant="destructive"
              onClick={() => cancelListingMutation.mutate('cancel')}
              isLoading={cancelListingMutation.isPending}
              className="font-brand"
            >
              Cancel {category}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
