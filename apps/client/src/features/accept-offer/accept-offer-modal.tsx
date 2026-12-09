import { OrderDetails } from '@/components/order-details';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ProgressStep, ProgressSteps } from '@/components/ui/progress-steps';
import { ViewTransactionLink } from '@/components/view-transaction-link';
import { useToast } from '@/hooks/use-toast';
import { apiClient, lootex } from '@/lib/lootex';
import { defaultChain } from '@/lib/wagmi';
import { extractTransferedTokensFromLogs } from '@/utils/transaction';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ConfirmingNotice } from '@/components/confirming-notice';
import {
  type SyncUnconfirmed,
  createMarketplace,
  syncUntilApplied,
} from '@/sdk/exports/marketplace';
import type { Asset } from '@/sdk/exports/asset';
import {
  type OfferOrder,
  type ShownPrice,
  assertOfferFeesWithinPolicy,
  assertOrderKind,
  getOrderShape,
  isShownAsset,
  priceDifference,
  readFeePolicy,
} from '@/sdk/exports/order';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AlertCircle } from 'lucide-react';
import { formatUnits } from 'viem';
import { useEffect, useMemo, useState } from 'react';
import { useConnection } from 'wagmi';
import { useSelectionStore } from '../collection-browser/selection-store';
import { useSendTransaction } from '../wallet/use-send-transaction';
import {
  OpenOffersIncompleteAlert,
  isOpenOffersIncomplete,
} from '@/components/open-offers-incomplete-alert';
import {
  OfferAssetMissingError,
  acceptOrdersAndIntents,
  assetsToHandOver,
  offerBreakdown,
  offerLines,
  offerPerUnit,
} from './offer-breakdown';
import { ReviewItemsStep } from './review-items-step';
import { SelectItemsStep } from './select-items-step';
import { config } from '@/lib/config';

export const AcceptOfferModal = ({
  order,
  assets: initialAssets,
  shown,
  isOpen,
  setIsOpen,
}: {
  /** offers only: the brand comes from the shape check (S3) */
  order?: OfferOrder;
  assets?: Asset[];
  /**
   * the per-unit offer the clicked row / button / price box showed (review
   * 4, U11): another price than the order's own must be accepted first
   */
  shown?: ShownPrice;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
}) => {
  const { address, chainId: connectionChainId } = useConnection();
  const account = address ? { address } : undefined;
  const [step, setStep] = useState<
    'validate' | 'select' | 'confirm' | 'execute' | 'success'
  >('validate');
  const queryClient = useQueryClient();
  const [executeStep, setExecuteStep] = useState(1);
  const [assets, setAssets] = useState<Asset[]>(initialAssets ?? []);
  const [completedApprovals, setCompletedApprovals] = useState(0);
  // the user accepted the order's own price where it differs from `shown`
  const [acceptedChange, setAcceptedChange] = useState(false);

  const { toast } = useToast();
  const { removeItemsByOrderHashes } = useSelectionStore();
  const [successTokenIds, setSuccessTokenIds] = useState<string[]>([]);
  // set while the order book waits for the sale's confirmations
  const [confirming, setConfirming] = useState<
    { progress?: SyncUnconfirmed } | undefined
  >();
  const { mutateAsync: sendTransactionAsync } = useSendTransaction();
  // from the order's own Seaport parameters, not the order book's label (S2)
  const isCollectionOffer = useMemo(() => {
    try {
      return !!order && getOrderShape(order).kind === 'collection-offer';
    } catch {
      return false;
    }
  }, [order]);

  // the fee policy of today (review 6, X4): the marketplace fee and the
  // creator fee of the NFT's collection — for an item offer its token, for a
  // collection offer the item picked (none yet: no policy, every change needs
  // acceptance)
  const policyTarget = useMemo(() => {
    if (!order) return undefined;
    try {
      const shape = getOrderShape(order);
      const tokenId =
        shape.kind === 'collection-offer' ? assets[0]?.assetTokenId : shape.nft.identifier;
      return tokenId === undefined
        ? undefined
        : { chainId: order.chainId, contract: shape.nft.token, tokenId: `${tokenId}` };
    } catch {
      return undefined;
    }
  }, [order, assets]);
  const { data: feePolicy, error: feePolicyError } = useQuery({
    queryKey: ['fee-policy', policyTarget],
    queryFn: () => readFeePolicy(apiClient, policyTarget as NonNullable<typeof policyTarget>),
    enabled: !!policyTarget && isOpen,
    staleTime: 60 * 1000,
  });
  // X4: an offer whose fees exceed the policy is refused here, not only by
  // the SDK: the seller would net less than the offer shows
  const feeProblem = useMemo(() => {
    if (!order || !feePolicy) return undefined;
    try {
      assertOfferFeesWithinPolicy(order, feePolicy);
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }, [order, feePolicy]);

  // what the clicked element showed against the order's checked price (U11):
  // none shown counts as a change the user must accept; better is judged on
  // what the seller NETS (X4)
  const priceChange = useMemo(() => {
    if (!order || feeProblem) return undefined;
    try {
      return priceDifference(
        { ...order, unitsToFill: 1n },
        shown ?? { unitPrice: '', currencySymbol: '' },
        feePolicy,
      );
    } catch {
      return undefined;
    }
  }, [order, shown, feePolicy, feeProblem]);
  // a lower offer (or none readable shown) waits for "Accept new price"; a
  // higher one is shown and the sale goes on at it (review 5, orchestrator
  // default, NOT yet confirmed by the product owner)
  const pendingChange =
    priceChange?.needsAcceptance && !acceptedChange ? priceChange : undefined;
  const betterChange =
    priceChange && !priceChange.needsAcceptance ? priceChange : undefined;

  // the price the intent carries: the clicked one, or the checked one the
  // user accepted
  const seenPrice = useMemo((): ShownPrice | undefined => {
    if (!order) return undefined;
    if (!priceChange) return shown;
    const perUnit = offerPerUnit(order);
    return perUnit
      ? { unitPrice: perUnit.gross, currencySymbol: perUnit.symbol }
      : undefined;
  }, [order, shown, priceChange]);

  // the items handed over must be of the NFT the offer asks for: the asset
  // the clicked row stood for (an item offer) or the offer's contract
  const foreignAssets = useMemo(() => {
    if (!order) return [];
    return assets.filter((asset) => {
      try {
        return !isShownAsset(order, {
          contract: asset.contractAddress,
          ...(isCollectionOffer ? {} : { tokenId: asset.assetTokenId }),
        });
      } catch {
        return true;
      }
    });
  }, [order, assets, isCollectionOffer]);

  const validateMutation = useMutation({
    mutationFn: async () => {
      if (!account) {
        throw new Error('No account found');
      }

      if (!order) {
        return {
          order: undefined,
          validationResult: 'invalid' as const,
        };
      }

      // run-time backing of the OfferOrder type (S3)
      assertOrderKind([order], 'offer');

      const chainId = order.chainId;
      const marketplace = createMarketplace({
        client: lootex,
      });

      // First check if order is owned by the user
      if (order.offerer.toLowerCase() === account.address?.toLowerCase()) {
        return {
          order,
          validationResult: 'owned' as const,
        };
      }

      const validations = await marketplace.strictValidateOrders({
        chainId,
        orders: [order],
      });

      return {
        order,
        validationResult: validations[0].isValid
          ? ('valid' as const)
          : ('invalid' as const),
      };
    },
    onSuccess: async ({ order, validationResult }) => {
      try {
        if (validationResult === 'invalid' && order) {
          await apiClient.misc.syncOrder({
            hash: order.hash,
            chainId: order.chainId,
            exchangeAddress: order.exchangeAddress,
          });
          removeItemsByOrderHashes([order.hash]);
          toast({
            title: 'Offer is no longer available',
            description: 'This offer has expired or is no longer valid.',
            variant: 'destructive',
          });
          queryClient.invalidateQueries({ queryKey: ['offers'] });
          setIsOpen(false);
        } else if (validationResult === 'owned') {
          toast({
            title: 'Cannot accept your own offer',
            description: 'You cannot accept an offer that you created.',
            variant: 'destructive',
          });
          setIsOpen(false);
        } else {
          // X6: the items handed over are the ones clicked; an item offer
          // opened without its asset is refused (never `order.assets`)
          const handOver = assetsToHandOver({
            isCollectionOffer,
            clicked: initialAssets,
            order,
          });
          if (handOver === 'pick') {
            setAssets([]);
            setStep('select');
          } else {
            setAssets([...handOver]);
            setStep('confirm');
          }
        }
      } catch (error) {
        console.error(error);
        if (error instanceof OfferAssetMissingError) {
          toast({
            title: 'Unable to accept',
            description: error.message,
            variant: 'destructive',
          });
          setIsOpen(false);
        }
      }
    },
    onError: (error) => {
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
      setIsOpen(false);
    },
  });

  useEffect(() => {
    if (isOpen && order) {
      validateMutation.mutate();
      setStep('validate');
      setExecuteStep(1);
      setCompletedApprovals(0);
      setAcceptedChange(false);
    }
  }, [isOpen, order, validateMutation.mutate]);

  useEffect(() => {
    if (initialAssets) {
      setAssets(initialAssets);
    }
  }, [initialAssets]);

  const prepareFulfillOrdersMutation = useMutation({
    mutationFn: async ({
      offers,
      acceptIncompleteOpenOffers = false,
    }: {
      offers: { quantity?: string }[];
      acceptIncompleteOpenOffers?: boolean;
    }) => {
      if (!account) {
        throw new Error('No account found');
      }

      if (!order) {
        throw new Error('No orders found');
      }

      if (!assets.length && !isCollectionOffer) {
        throw new Error('No asset found');
      }

      if (foreignAssets.length > 0) {
        throw new Error('This offer is not for the item you clicked');
      }

      if (feeProblem) {
        throw new Error(feeProblem);
      }

      if (pendingChange || !seenPrice) {
        throw new Error('Accept the new price of the offer first');
      }

      const chainId = order.chainId;

      if (connectionChainId !== chainId) {
        throw new Error('Please switch to the correct chain');
      }

      const marketplace = createMarketplace({
        client: lootex,
      });

      // one order per item handed over, and what the review step showed for
      // it: the SDK refuses a token of another contract or id than the one
      // shown, other units or other amounts (B5, T7)
      const { orders: augmentedOrders, intents } = acceptOrdersAndIntents(
        order,
        assets,
        assets.map((_, index) => offers[index]?.quantity),
        isCollectionOffer,
        seenPrice,
      );

      const execution = await marketplace.acceptOffers({
        chainId,
        orders: augmentedOrders,
        accountAddress: account.address as `0x${string}`,
        intents,
        acceptIncompleteOpenOffers,
        // the policy the net was shown with (X4); the SDK reads it when absent
        ...(feePolicy ? { feePolicy } : {}),
      });

      return execution;
    },
    onSuccess: (execution) => {
      if (
        execution.actions.filter((action) => action.type === 'approve')
          .length === 0
      ) {
        setExecuteStep(2);
      } else {
        setExecuteStep(1);
      }
      setStep('execute');
    },
    onError: (error) => {
      // an explicit choice under the review step, not a passing toast (T14)
      if (isOpenOffersIncomplete(error)) return;
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  const approveActions = prepareFulfillOrdersMutation.data?.actions.filter(
    (action) => action.type === 'approve',
  );

  const approveMutation = useMutation({
    mutationFn: async () => {
      const approveAction = approveActions?.[completedApprovals];
      if (!approveAction) {
        throw new Error('No approve action found');
      }

      if (!account) {
        throw new Error('No account found');
      }

      if (!order) {
        throw new Error('No orders found');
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

  const exchangeAction = prepareFulfillOrdersMutation.data?.actions.filter(
    (action) => action.type === 'exchange',
  )?.[0];

  const exchangeMutation = useMutation({
    mutationFn: async () => {
      if (!exchangeAction) {
        throw new Error('No exchange action found');
      }

      if (!order) {
        throw new Error('No orders found');
      }

      const tx = await exchangeAction.buildTransaction();

      return await sendTransactionAsync(tx);
    },
    onSuccess: async (txReceipt) => {
      // the order book applies the sale only after EVENT_POLLER_CONFIRMATIONS
      // blocks: show "confirming…" until then, not the stale offer
      setStep('success');
      setConfirming({});
      try {
        const outcome = await syncUntilApplied({
          sync: () =>
            apiClient.misc.syncTxHash<string[] | SyncUnconfirmed>({
              chainId: order?.chainId ?? defaultChain.id,
              txHash: txReceipt.transactionHash,
            }),
          onProgress: (progress) => setConfirming({ progress }),
        });
        if (outcome.applied && Array.isArray(outcome.result)) {
          setSuccessTokenIds(extractTransferedTokensFromLogs(outcome.result));
        }
      } catch (error) {
        console.error(error);
      }
      setConfirming(undefined);

      queryClient.invalidateQueries({ queryKey: ['my-items'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
      queryClient.invalidateQueries({ queryKey: ['nfts'] });
      queryClient.invalidateQueries({ queryKey: ['offers'] });
      queryClient.invalidateQueries({ queryKey: ['offers-received'] });
      queryClient.invalidateQueries({ queryKey: ['instant-sell-items'] });
      queryClient.invalidateQueries({ queryKey: ['order', order?.hash] });

      if (order && assets.length > 0) {
        // Track accept offer event
        const eventData = {
          number_of_items: assets.length,
          items: assets.map((asset) => ({
            collection_slug: asset.collectionSlug,
            token_id: asset.assetTokenId,
            unit_price: Number(order.perPrice),
            quantity: 1,
          })),
          chain_id: order.chainId,
          total_value: Number(order.perPrice) * assets.length,
          currency: order.priceSymbol,
          wallet_address: account?.address,
          offer_type:
            order.offerType?.toLowerCase() === 'collection'
              ? 'collection_offer'
              : 'offer',
        };
        removeItemsByOrderHashes([order.hash]);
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

  // what each item brings the seller, from the checked shape (U11): the
  // quantities the review step submitted
  const submittedQuantities = assets.map(
    (_, index) => prepareFulfillOrdersMutation.variables?.offers[index]?.quantity,
  );
  const lines = order ? offerLines(order, submittedQuantities) : [];
  const checkedSymbol = order
    ? (offerBreakdown(order, ['1'])?.currency.symbol ?? '')
    : '';

  if (!order) {
    return null;
  }

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogContent>
        {step === 'validate' && (
          <>
            <DialogHeader>
              <DialogTitle>Validating Offer</DialogTitle>
            </DialogHeader>
            <p>Checking your orders...</p>
          </>
        )}
        {step === 'select' && (
          <SelectItemsStep
            order={order}
            onSubmit={(selectedAssets) => {
              setAssets(selectedAssets);
              setStep('confirm');
            }}
          />
        )}
        {step === 'confirm' && (
          <>
            {foreignAssets.length > 0 && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle className="text-base">
                  Refused: the offer is not the item you clicked
                </AlertTitle>
                <AlertDescription className="text-sm">
                  The order book answered with an offer for another item.
                  Nothing is sold; reload the page and try again.
                </AlertDescription>
              </Alert>
            )}
            {(feeProblem || feePolicyError) && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle className="text-base">
                  Refused: this offer's fees are not the marketplace's
                </AlertTitle>
                <AlertDescription className="text-sm">
                  {feeProblem ??
                    'The fee policy could not be read; reload and try again.'}
                </AlertDescription>
              </Alert>
            )}
            {betterChange && (
              <Alert>
                <AlertCircle className="h-4 w-4" />
                <AlertTitle className="text-base font-semibold">
                  The offer went up since you clicked
                </AlertTitle>
                <AlertDescription className="text-sm">
                  {/* X4: what the seller NETS, after the offer's fees */}
                  You receive{' '}
                  <span className="font-bold">
                    {formatUnits(
                      betterChange.checked.net,
                      betterChange.checked.decimals,
                    )}{' '}
                    {betterChange.checked.symbol}
                  </span>{' '}
                  per item after fees (shown{' '}
                  {betterChange.shown.net !== undefined
                    ? `${formatUnits(betterChange.shown.net, betterChange.checked.decimals)} ${betterChange.checked.symbol}`
                    : `${betterChange.shown.price} ${betterChange.shown.symbol}`}{' '}
                  after fees); offered{' '}
                  {formatUnits(
                    betterChange.checked.amount,
                    betterChange.checked.decimals,
                  )}{' '}
                  {betterChange.checked.symbol}, was{' '}
                  {betterChange.shown.price} {betterChange.shown.symbol}
                </AlertDescription>
              </Alert>
            )}
            {pendingChange && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle className="text-base font-semibold">
                  The price changed since you clicked
                </AlertTitle>
                <AlertDescription className="text-sm flex flex-col gap-2">
                  <p>
                    Shown{' '}
                    {pendingChange.shown.price
                      ? `${pendingChange.shown.price} ${pendingChange.shown.symbol}`
                      : 'no price'}
                    , now{' '}
                    <span className="font-bold">
                      {formatUnits(
                        pendingChange.checked.amount,
                        pendingChange.checked.decimals,
                      )}{' '}
                      {pendingChange.checked.symbol}
                    </span>{' '}
                    offered per item; you receive{' '}
                    <span className="font-bold">
                      {formatUnits(
                        pendingChange.checked.net,
                        pendingChange.checked.decimals,
                      )}{' '}
                      {pendingChange.checked.symbol}
                    </span>{' '}
                    after fees
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="self-start"
                    onClick={() => setAcceptedChange(true)}
                  >
                    Accept new price
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            <ReviewItemsStep
              order={order}
              assets={assets}
              blocked={
                !!pendingChange ||
                foreignAssets.length > 0 ||
                !!feeProblem ||
                !!feePolicyError
              }
              onSubmit={({ offers }) => {
                prepareFulfillOrdersMutation.mutate({ offers });
              }}
              isPending={prepareFulfillOrdersMutation.isPending}
            />
            {isOpenOffersIncomplete(prepareFulfillOrdersMutation.error) &&
              prepareFulfillOrdersMutation.variables && (
                <OpenOffersIncompleteAlert
                  isPending={prepareFulfillOrdersMutation.isPending}
                  onContinue={() =>
                    prepareFulfillOrdersMutation.mutate({
                      offers: prepareFulfillOrdersMutation.variables.offers,
                      acceptIncompleteOpenOffers: true,
                    })
                  }
                />
              )}
          </>
        )}
        {step === 'execute' && (
          <>
            <DialogHeader>
              <DialogTitle>Accept Offer</DialogTitle>
            </DialogHeader>
            <OrderDetails
              items={assets.map((asset, index) => ({
                id: asset.id,
                imageUrl: asset.assetImageUrl,
                ...lines[index],
                title: `#${asset.assetTokenId}`,
                subtitle: asset.assetName,
              }))}
              isOpen={false}
            />
            <ProgressSteps currentStep={executeStep}>
              <ProgressStep title="Approve">
                {/* say what each approval is for: the NFT, or the currency
                    the offer's fees are paid in (G3) */}
                {(approveActions?.[completedApprovals]?.itemType ?? 2) >= 2 ? (
                  <p>
                    Approve{' '}
                    <span className="font-bold">
                      {assets[0]?.collectionName}
                    </span>{' '}
                    for selling on {config.appName} (one-time only)
                  </p>
                ) : (
                  <p>
                    Approve{' '}
                    <span className="font-bold">{checkedSymbol}</span>:
                    the fees this offer carries are paid from what it pays you
                  </p>
                )}
                <Button
                  onClick={() => approveMutation.mutate()}
                  size="lg"
                  isLoading={approveMutation.isPending}
                  disabled={approveMutation.isPending}
                  className="font-brand"
                >
                  Approve ({completedApprovals + 1} / {approveActions?.length})
                </Button>
              </ProgressStep>
              <ProgressStep title="Accept Offer">
                <p>
                  You will sell the items to the offerer if they have sufficient
                  funds.
                </p>
                <Button
                  size="lg"
                  onClick={() => exchangeMutation.mutate()}
                  isLoading={exchangeMutation.isPending}
                  disabled={exchangeMutation.isPending}
                  className="font-brand"
                >
                  Accept Offer
                </Button>
              </ProgressStep>
            </ProgressSteps>
          </>
        )}
        {step === 'success' && (
          <>
            <DialogHeader>
              <DialogTitle>Offer Accepted Successfully</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col items-stretch gap-4">
              {confirming ? (
                <ConfirmingNotice progress={confirming.progress} />
              ) : (
                <p className="text-gray-600">
                  Congratulations! You have successfully accepted the offer.
                </p>
              )}
              <OrderDetails
                items={assets
                  .map((asset, index) => ({
                    id: asset.id,
                    imageUrl: asset.assetImageUrl,
                    ...lines[index],
                    title: `#${asset.assetTokenId}`,
                    subtitle: asset.assetName,
                    tokenId: asset.assetTokenId,
                  }))
                  .filter((line) => successTokenIds.includes(line.tokenId))}
                isOpen={true}
              />
              <ViewTransactionLink
                txHash={exchangeMutation.data?.transactionHash}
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
