import { OrderDetails } from '@/components/order-details';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ProgressStep, ProgressSteps } from '@/components/ui/progress-steps';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useToast } from '@/hooks/use-toast';
import { apiClient, lootex } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  type Asset,
  BURN_ADDRESS,
  batchTransfer,
  isErc1155Asset,
  transferRecipientError,
} from '@/sdk/exports/asset';
import { FlameIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useConnection } from 'wagmi';
import { useSelectionStore } from '../collection-browser/selection-store';
import { useGetErc1155Balance } from '../asset/use-get-erc1155-balance';
import { useSendTransaction } from '../wallet/use-send-transaction';
import { transferAmounts } from './transfer-amounts';

/**
 * The quantity field of one ERC-1155 item (review 5, orchestrator default
 * (b), NOT yet confirmed by the product owner): default 1, at most what the
 * connected wallet holds (read on chain).
 */
const TransferQuantity = ({
  asset,
  typed,
  value,
  onChange,
  onHeld,
}: {
  asset: Asset;
  /** what is typed, while typing */
  typed?: string;
  /** the units that will move; null: what is typed is not a valid quantity (X23) */
  value: bigint | null;
  onChange: (typed: string) => void;
  onHeld: (held: bigint) => void;
}) => {
  const { address } = useConnection();
  const { data: balance } = useGetErc1155Balance({
    asset,
    accountAddress: address,
  });
  const held = typeof balance === 'bigint' ? balance : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: onHeld is recreated on every render of the modal; only a new balance is news
  useEffect(() => {
    if (held !== undefined) onHeld(held);
  }, [held]);
  const id = `transfer-quantity-${asset.assetId}`;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <label htmlFor={id}>Quantity of #{asset.assetTokenId}</label>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          min={1}
          max={held?.toString()}
          step={1}
          className="w-24"
          value={typed ?? value?.toString() ?? ''}
          onChange={(event) => onChange(event.target.value)}
          // a valid number is shown as kept to what is held; an invalid one
          // stays, with its message below
          onBlur={() => value !== null && onChange(value.toString())}
        />
        {held !== undefined && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange(held.toString())}
          >
            max {held.toString()}
          </Button>
        )}
      </div>
      {value === null && (
        <p role="alert" className="w-full text-xs text-destructive">
          Enter a whole number of units, 1
          {held !== undefined ? ` to ${held.toString()}` : ' or more'}.
        </p>
      )}
    </div>
  );
};

export const TransferModal = ({
  isOpen,
  setIsOpen,
  assets,
}: {
  isOpen: boolean;
  setIsOpen: (isOpen: boolean) => void;
  assets?: Asset[];
}) => {
  const [type, setType] = useState<'transfer' | 'burn'>('transfer');
  const [toAddress, setToAddress] = useState('');
  const [isConfirmedTransfer, setIsConfirmedTransfer] = useState(false);
  const [isConfirmedBurn, setIsConfirmedBurn] = useState(false);
  // ERC-1155 items: typed quantities and the balances read, by asset id
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [held, setHeld] = useState<Record<string, bigint>>({});
  const amounts = useMemo(
    () => transferAmounts(assets ?? [], quantities, held),
    [assets, quantities, held],
  );
  // X23: an item whose typed quantity is invalid disables Transfer / Burn
  const invalidAmount = amounts.some((amount) => amount === null);

  const selectionStore = useSelectionStore();
  const { address } = useConnection();
  const account = address ? { address } : undefined;
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<'form' | 'execute' | 'success'>('form');
  const [executeStep, setExecuteStep] = useState(1);

  // B11: not the zero address, not the sender (the SDK refuses them too)
  const recipientError = useMemo(
    () => transferRecipientError(toAddress.trim(), address),
    [toAddress, address],
  );
  const isValidAddress = !recipientError;

  const prepareBatchTransferMutation = useMutation({
    mutationFn: async () => {
      if (!account?.address) {
        throw new Error('No account found');
      }

      if (!assets) {
        throw new Error('No assets found');
      }

      if (type === 'transfer' && recipientError) {
        throw new Error(recipientError);
      }

      if (invalidAmount) {
        throw new Error('Enter a whole number of units for every item first');
      }

      return await batchTransfer({
        client: lootex,
        chainId: defaultChain.id,
        from: account?.address as `0x${string}`,
        to:
          type === 'transfer'
            ? (toAddress.trim() as `0x${string}`)
            : BURN_ADDRESS,
        assets: assets,
        amounts: amounts as bigint[],
      });
    },
    onSuccess: (data) => {
      if (
        // If there are no approve actions, we can skip the approval step
        data.actions.filter((action) => action.type === 'approve').length === 0
      ) {
        setExecuteStep(2);
      } else {
        setExecuteStep(1);
      }

      setStep('execute');
    },
    onError: (error) => {
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const { mutateAsync: sendTransactionAsync } = useSendTransaction();

  const approveActions = prepareBatchTransferMutation.data?.actions.filter(
    (action) => action.type === 'approve',
  );

  const batchTransferAction = prepareBatchTransferMutation.data?.actions.find(
    (action) => action.type === 'batchTransfer',
  );

  const approveMutation = useMutation({
    mutationFn: async () => {
      const approveAction = approveActions?.[completedApprovals];
      if (!approveAction) {
        throw new Error('No approve action found');
      }

      const tx = await approveAction.buildTransaction();
      return await sendTransactionAsync(tx);
    },
    onSuccess: async () => {
      if (completedApprovals + 1 === approveActions?.length) {
        setExecuteStep(2);
      } else {
        setCompletedApprovals(completedApprovals + 1);
      }
    },
    onError: (error) => {
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const batchTransferMutation = useMutation({
    mutationFn: async () => {
      if (!batchTransferAction) {
        throw new Error('No batch transfer action found');
      }

      const tx = await batchTransferAction.buildTransaction();

      return await sendTransactionAsync(tx);
    },
    onSuccess: async (txReceipt) => {
      try {
        await apiClient.misc.syncTxHash({
          chainId: defaultChain.id,
          txHash: txReceipt.transactionHash,
        });
      } catch (error) {
        console.error(error);
      }

      queryClient.invalidateQueries({ queryKey: ['my-items'] });
      queryClient.invalidateQueries({ queryKey: ['nfts'] });
      selectionStore.clear();

      setStep('success');
    },
    onError: (error) => {
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const [completedApprovals, setCompletedApprovals] = useState(0);

  useEffect(() => {
    if (isOpen) {
      setStep('form');
      setType('transfer');
      setToAddress('');
      setCompletedApprovals(0);
      setExecuteStep(1);
      setIsConfirmedTransfer(false);
      setIsConfirmedBurn(false);
      setQuantities({});
      setHeld({});
    }
  }, [isOpen]);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogContent>
        {step === 'form' && (
          <>
            <DialogHeader>
              <DialogTitle>Create Transfer</DialogTitle>
            </DialogHeader>
            <OrderDetails
              items={assets?.map((asset) => ({
                id: asset.id,
                imageUrl: asset.assetImageUrl ?? '',
                subtitle: asset.assetName ?? '',
                title: `#${asset.assetTokenId}`,
                price: '',
                symbol: '',
              }))}
              isOpen={true}
            />
            {assets?.map((asset, index) =>
              isErc1155Asset(asset) ? (
                <TransferQuantity
                  key={asset.assetId}
                  asset={asset}
                  typed={quantities[asset.assetId]}
                  value={amounts[index] === undefined ? 1n : amounts[index]}
                  onChange={(typed) =>
                    setQuantities((previous) => ({
                      ...previous,
                      [asset.assetId]: typed,
                    }))
                  }
                  onHeld={(balance) =>
                    setHeld((previous) => ({
                      ...previous,
                      [asset.assetId]: balance,
                    }))
                  }
                />
              ) : null,
            )}

            <Tabs
              defaultValue={type}
              onValueChange={(value) => setType(value as 'transfer' | 'burn')}
            >
              <TabsList className="">
                <TabsTrigger value="transfer">Transfer</TabsTrigger>
                <TabsTrigger value="burn">Burn</TabsTrigger>
              </TabsList>
              <TabsContent value="transfer" className="flex flex-col gap-4">
                <div className="flex flex-col gap-1">
                  <span className="text-sm font-bold">Address</span>
                  <Input
                    placeholder="Enter recipient address"
                    type="text"
                    value={toAddress}
                    onChange={(e) => setToAddress(e.target.value)}
                  />
                  {toAddress.trim() !== '' && recipientError && (
                    <p className="text-xs text-destructive">{recipientError}</p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="transfer-confirm"
                    className="h-4 w-4"
                    onChange={(e) => setIsConfirmedTransfer(e.target.checked)}
                    checked={isConfirmedTransfer}
                  />
                  <label htmlFor="transfer-confirm" className="text-sm">
                    I understand this action is irreversible and confirm that
                    the recipient address is correct.
                  </label>
                </div>
                <DialogFooter>
                  <Button
                    onClick={() => prepareBatchTransferMutation.mutate()}
                    className="font-brand"
                    disabled={
                      !isValidAddress ||
                      !isConfirmedTransfer ||
                      invalidAmount ||
                      prepareBatchTransferMutation.isPending
                    }
                    isLoading={prepareBatchTransferMutation.isPending}
                  >
                    Transfer
                  </Button>
                </DialogFooter>
              </TabsContent>
              <TabsContent value="burn" className="flex flex-col gap-4">
                <Alert variant="destructive">
                  <AlertTitle className="text-base font-bold">
                    Warning
                  </AlertTitle>
                  <AlertDescription>
                    Once burned, these NFTs will be permanently destroyed and
                    cannot be recovered.
                  </AlertDescription>
                </Alert>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="burn-confirm"
                    className="h-4 w-4"
                    onChange={(e) => setIsConfirmedBurn(e.target.checked)}
                    checked={isConfirmedBurn}
                  />
                  <label htmlFor="burn-confirm" className="text-sm">
                    I confirm that I want to permanently burn these items
                  </label>
                </div>
                <DialogFooter>
                  <Button
                    type="submit"
                    className="font-brand"
                    variant="destructive"
                    onClick={() => prepareBatchTransferMutation.mutate()}
                    disabled={
                      !isConfirmedBurn ||
                      invalidAmount ||
                      prepareBatchTransferMutation.isPending
                    }
                    isLoading={prepareBatchTransferMutation.isPending}
                  >
                    Burn
                    <FlameIcon className="w-4 h-4" />
                  </Button>
                </DialogFooter>
              </TabsContent>
            </Tabs>
          </>
        )}
        {step === 'execute' && (
          <>
            <DialogHeader>
              <DialogTitle>Submit Transfer</DialogTitle>
            </DialogHeader>

            <ProgressSteps currentStep={executeStep}>
              <ProgressStep title="Approve Collection">
                <p>Approve collections for batch transfer (one-time only)</p>
                <Button
                  onClick={() => approveMutation.mutate()}
                  size="lg"
                  disabled={approveMutation.isPending}
                  isLoading={approveMutation.isPending}
                  className="font-brand"
                >
                  Approve ({completedApprovals + 1} / {approveActions?.length})
                </Button>
              </ProgressStep>
              <ProgressStep title="Transfer">
                <p>Sign with your wallet to confirm the transfer of your NFT</p>
                <Button
                  size="lg"
                  onClick={() => batchTransferMutation.mutate()}
                  disabled={batchTransferMutation.isPending}
                  isLoading={batchTransferMutation.isPending}
                  className="font-brand"
                >
                  Transfer
                </Button>
              </ProgressStep>
            </ProgressSteps>
          </>
        )}
        {step === 'success' && (
          <>
            <DialogHeader>
              <DialogTitle>Transfer Completed Successfully</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col items-stretch gap-4">
              <p className="text-gray-600">
                Congratulations! You have successfully transferred{' '}
                {assets?.length} items.
              </p>
              <OrderDetails
                items={assets?.map((asset) => ({
                  id: asset.id,
                  imageUrl: asset.assetImageUrl ?? '',
                  price: '',
                  symbol: '',
                  title: `#${asset.assetTokenId}`,
                  subtitle: asset.assetName ?? '',
                }))}
                isOpen={true}
              />
            </div>
            <DialogFooter>
              <Button
                size="lg"
                onClick={() => setIsOpen(false)}
                className="font-brand"
              >
                Done
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
