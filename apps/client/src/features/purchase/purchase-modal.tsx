import { PriceCell } from '@/components/data-cells';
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
import { ViewTransactionLink } from '@/components/view-transaction-link';
import { useToast } from '@/hooks/use-toast';
import useWalletBalances from '@/hooks/use-wallet-balances';
import { apiClient, lootex } from '@/lib/lootex';
import { tokens } from '@/lib/tokens';
import { defaultChain } from '@/lib/wagmi';
import { summarizeOrders } from '@/utils/summarize-orders';
import { extractTransferedTokensFromLogs } from '@/utils/transaction';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ConfirmingNotice } from '@/components/confirming-notice';
import {
  type SyncUnconfirmed,
  createMarketplace,
  syncUntilApplied,
} from '@/sdk/exports/marketplace';
import {
  type ListingOrder,
  type ShownTrade,
  assertOrderKind,
} from '@/sdk/exports/order';
import { AlertCircle, BadgeInfoIcon } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { isAddressEqual } from 'viem';
import { useConnection } from 'wagmi';
import { useSelectionStore } from '../collection-browser/selection-store';
import { useSendTransaction } from '../wallet/use-send-transaction';
import {
  OpenOffersIncompleteAlert,
  isOpenOffersIncomplete,
} from '@/components/open-offers-incomplete-alert';
import { formatUnits } from 'viem';
import {
  exactAmount,
  lineTokenId,
  linePrice,
  purchaseIntents,
  reconcileWithShown,
  runApprovals,
  seenPriceChanges,
  unitsShown,
} from './purchase-steps';
import {
  DEFAULT_PURCHASE_UNITS,
  clampPurchaseQuantity,
  getAvailableUnits,
  isErc1155Listing,
} from './quantity';
import { config } from '@/lib/config';

export const PurchaseModal = ({
  orders,
  shown,
  isOpen,
  setIsOpen,
}: {
  /** listings only: the brand comes from the shape check (S3) */
  orders?: ListingOrder[];
  /**
   * what the clicked card / cart line / row / price box showed for each
   * order (review 4, U11): the NFT and the per-unit price. An order without
   * one, or for another NFT, is refused; another price must be accepted.
   */
  shown?: ShownTrade[];
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
}) => {
  const { address,  chainId: connectionChainId } = useConnection();
  const account = address ? { address } : undefined;
  const [step, setStep] = useState<
    'validate' | 'confirm' | 'execute' | 'success'
  >('validate');
  const queryClient = useQueryClient();
  const [executeStep, setExecuteStep] = useState(1);
  const { toast } = useToast();
  const { removeItemsByOrderHashes } = useSelectionStore();
  const [successTokenIds, setSuccessTokenIds] = useState<string[]>([]);
  // set while the order book waits for the sale's confirmations
  const [confirming, setConfirming] = useState<
    { progress?: SyncUnconfirmed } | undefined
  >();
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  // hashes (lowercase) of the lines whose new price the user accepted
  const [acceptedChanges, setAcceptedChanges] = useState<Set<string>>(
    new Set(),
  );
  const { mutateAsync: sendTransactionAsync } = useSendTransaction();

  const { data: balances, isSuccess: isLoadBalancesSuccess } =
    useWalletBalances({
      enabled: isOpen && !!orders,
    });

  const validateMutation = useMutation({
    mutationFn: async () => {
      if (!account) {
        throw new Error('No account found');
      }

      if (!orders || orders.length === 0) {
        return {
          orders: [],
          validationResults: [],
        };
      }

      // run-time backing of the ListingOrder type: an offer handed to this
      // modal by a cast is refused here, before anything is shown (S3)
      assertOrderKind(orders, 'listing');

      const chainId = orders[0].chainId;
      const marketplace = createMarketplace({
        client: lootex,
      });

      // First check ownership for all orders
      const validationResults: ('owned' | 'pending' | 'valid' | 'invalid')[] =
        orders.map((order) =>
          order.offerer.toLowerCase() === account.address?.toLowerCase()
            ? 'owned'
            : 'pending',
        );

      // Get orders that need validation (not owned)
      const ordersToValidate = orders.filter(
        (_, index) => validationResults[index] === 'pending',
      );

      if (ordersToValidate.length > 0) {
        const validations = await marketplace.strictValidateOrders({
          chainId,
          orders: ordersToValidate,
        });

        // Update validation results for non-owned orders
        let validationIndex = 0;
        validationResults.forEach((result, index) => {
          if (result === 'pending') {
            validationResults[index] = validations[validationIndex].isValid
              ? 'valid'
              : 'invalid';
            validationIndex++;
          }
        });
      }

      return {
        orders,
        validationResults,
      };
    },
    onSuccess: async ({ orders, validationResults }) => {
      try {
        await Promise.all(
          validationResults.map(async (result, index) => {
            if (result === 'invalid') {
              await apiClient.misc.syncOrder({
                hash: orders[index].hash,
                chainId: orders[index].chainId,
                exchangeAddress: orders[index].exchangeAddress,
              });
            }
          }),
        );
      } catch (error) {
        console.error(error);
      }

      removeItemsByOrderHashes(
        validationResults
          .map((result, index) =>
            result === 'invalid' ? orders[index].hash : undefined,
          )
          .filter((hash) => hash !== undefined),
      );

      setStep('confirm');
    },
    onError: (error) => {
      toast({
        title: 'Unable to purchase',
        description: error.message,
        variant: 'destructive',
      });
      setIsOpen(false);
    },
  });

  // the valid orders against what was clicked (U11 / B7): another NFT than
  // the one clicked is refused, another price is shown and must be accepted
  const reconciled = useMemo(
    () =>
      reconcileWithShown(
        validateMutation.data?.orders.filter(
          (_order, index) =>
            validateMutation.data?.validationResults[index] === 'valid',
        ) ?? [],
        shown,
      ),
    [validateMutation.data, shown],
  );

  // a dearer (or unreadable) price waits for the buyer's "Accept new price";
  // a cheaper one is shown and the purchase goes on at it (review 5,
  // orchestrator default, NOT yet confirmed by the product owner)
  const pendingChanges = reconciled.changed.filter(
    ({ order, difference }) =>
      difference.needsAcceptance &&
      !acceptedChanges.has(order.hash.toLowerCase()),
  );
  const cheaperChanges = reconciled.changed.filter(
    ({ difference }) => !difference.needsAcceptance,
  );
  // the lines whose checked price the buyer has seen and goes on with
  const seenChanges = useMemo(
    () => seenPriceChanges(reconciled.changed, acceptedChanges),
    [reconciled.changed, acceptedChanges],
  );

  // X23: a typed quantity that is not a whole number of at least one is not
  // bought as one unit: its line is named here and Continue is disabled
  const invalidQuantities = useMemo(
    () =>
      reconciled.kept.filter(
        (order) =>
          isErc1155Listing(order) &&
          clampPurchaseQuantity(quantities[order.hash], getAvailableUnits(order)) === null,
      ),
    [reconciled.kept, quantities],
  );

  const validOrders = useMemo(() => {
    if (!validateMutation.data) return undefined;
    return reconciled.kept.map((order) =>
      isErc1155Listing(order)
        ? {
            ...order,
            // an invalid line shows one unit but can not be bought (above)
            unitsToFill:
              clampPurchaseQuantity(
                quantities[order.hash],
                getAvailableUnits(order),
              ) ?? DEFAULT_PURCHASE_UNITS,
          }
        : order,
    );
  }, [validateMutation.data, reconciled.kept, quantities]);

  const prepareFulfillOrdersMutation = useMutation({
    mutationFn: async ({
      acceptIncompleteOpenOffers = false,
    }: { acceptIncompleteOpenOffers?: boolean } = {}) => {
      if (!account) {
        throw new Error('No account found');
      }

      if (!validOrders || validOrders.length === 0) {
        throw new Error('No orders found');
      }

      if (invalidQuantities.length > 0) {
        throw new Error('Enter a whole number of units for every item first');
      }

      const chainId = validOrders[0].chainId;

      if (connectionChainId !== chainId) {
        throw new Error('Please switch to the correct chain');
      }

      const marketplace = createMarketplace({
        client: lootex,
      });

      const execution = await marketplace.buyListings({
        chainId,
        orders: validOrders,
        accountAddress: account.address as `0x${string}`,
        // what was clicked and what the lines and "You will pay" show (B5,
        // U11): the SDK refuses a purchase that would move anything else
        intents: purchaseIntents(validOrders, shown, seenChanges),
        acceptIncompleteOpenOffers,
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
      // shown as an explicit choice below, not as a passing toast (T14)
      if (isOpenOffersIncomplete(error)) return;
      toast({
        title: 'Error',
        description: error.message,
        variant: 'destructive',
      });
    },
  });

  // every approval the fulfilment needs (one per currency), not only the
  // first: a cart in two currencies needs two (S12)
  const approveActions = useMemo(
    () =>
      prepareFulfillOrdersMutation.data?.actions.filter(
        (action) => action.type === 'approve',
      ) ?? [],
    [prepareFulfillOrdersMutation.data],
  );

  const approveCurrencies = useMemo(
    () =>
      approveActions.map(
        (action) =>
          tokens.find((t) => isAddressEqual(t.address, action.token))?.symbol ??
          action.token,
      ),
    [approveActions],
  );

  const approveMutation = useMutation({
    mutationFn: async () => {
      if (approveActions.length === 0) {
        throw new Error('No approve action found');
      }

      if (!validOrders || validOrders.length === 0) {
        throw new Error('No orders found');
      }

      return await runApprovals(approveActions, sendTransactionAsync);
    },
    onSuccess: async () => {
      setExecuteStep(2);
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
      if (!account) {
        throw new Error('No account found');
      }

      if (!exchangeAction) {
        throw new Error('No exchange action found');
      }

      if (!validOrders || validOrders.length === 0) {
        throw new Error('No orders found');
      }

      const chainId = validOrders[0].chainId;

      const tx = await exchangeAction.buildTransaction();

      return await sendTransactionAsync(tx);
    },
    onSuccess: async (txReceipt) => {
      // the order book applies the sale only after EVENT_POLLER_CONFIRMATIONS
      // blocks: show "confirming…" until then, not the stale listing
      setStep('success');
      setConfirming({});
      try {
        const outcome = await syncUntilApplied({
          sync: () =>
            apiClient.misc.syncTxHash<string[] | SyncUnconfirmed>({
              chainId: validOrders?.[0].chainId ?? defaultChain.id,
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
      queryClient.invalidateQueries({ queryKey: ['listings'] });
      queryClient.invalidateQueries({ queryKey: ['asset-listings'] });

      if (validOrders) {
        // Track purchase event
        const eventData = {
          number_of_items: validOrders.length,
          items: validOrders.map((order) => ({
            collection_slug: order.assets[0]?.collectionSlug,
            token_id: order.assets[0]?.assetTokenId,
            unit_price: Number(order.perPrice),
            currency: order.priceSymbol,
            quantity: 1,
          })),
          chain_id: validOrders[0].chainId,
          total_value: validOrders.reduce(
            (acc, order) => acc + Number(order.perPrice),
            0,
          ),
          wallet_address: account?.address,
        };
        removeItemsByOrderHashes(validOrders.map((order) => order.hash));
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

  const summary = useMemo(() => {
    return summarizeOrders(validOrders ?? []);
  }, [validOrders]);

  // unavailable or own orders (the refused ones are counted on their own)
  const skippedCount =
    (orders?.length ?? 0) -
    (validOrders?.length ?? 0) -
    reconciled.refused.length;
  const hasSkippedItems = !!validOrders && skippedCount > 0;

  const insufficientFunds = useMemo(() => {
    if (
      !summary.currencyAmounts.length ||
      !isLoadBalancesSuccess ||
      !balances
    ) {
      return [];
    }

    return summary.currencyAmounts.reduce<
      { formatted: string; symbol: string }[]
    >((acc, currencyAmount) => {
      const requiredAmount = BigInt(currencyAmount.quotient());
      const balance = balances.find(
        (b) => b.token.symbol === currencyAmount.currency.symbol,
      );

      if (!balance || balance.raw < requiredAmount) {
        acc.push({
          formatted: balance?.formatted ?? '0',
          symbol: currencyAmount.currency.symbol ?? 'Unknown',
        });
      }

      return acc;
    }, []);
  }, [isLoadBalancesSuccess, balances, summary.currencyAmounts]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: <explanation>
  useEffect(() => {
    if (isOpen && orders) {
      validateMutation.mutate();
      setStep('validate');
      setExecuteStep(1);
      setQuantities({});
      setAcceptedChanges(new Set());
    }
  }, [isOpen, orders]);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogContent>
        {step === 'validate' && (
          <>
            <DialogHeader>
              <DialogTitle>Validating Listing</DialogTitle>
            </DialogHeader>
            <p>Checking your orders...</p>
          </>
        )}
        {step === 'confirm' && (
          <>
            <DialogHeader>
              <DialogTitle>Review Purchase Details</DialogTitle>
            </DialogHeader>
            {hasSkippedItems && (
              <Alert>
                <BadgeInfoIcon className="h-4 w-4" />
                <AlertTitle className="text-base">
                  <span className="font-bold">
                    {skippedCount}
                  </span>{' '}
                  items were skipped as they are unavailable or already owned by
                  you.
                </AlertTitle>
              </Alert>
            )}
            {reconciled.refused.length > 0 && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle className="text-base">
                  <span className="font-bold">
                    {reconciled.refused.length}
                  </span>{' '}
                  item(s) refused: the order is not the item you clicked.
                </AlertTitle>
                <AlertDescription className="text-sm">
                  The order book answered with an order for another item.
                  Nothing is bought for it; reload the page and try again.
                </AlertDescription>
              </Alert>
            )}
            {cheaperChanges.length > 0 && (
              <Alert>
                <BadgeInfoIcon className="h-4 w-4" />
                <AlertTitle className="text-base font-semibold">
                  The price dropped since you clicked
                </AlertTitle>
                <AlertDescription className="text-sm">
                  <ul>
                    {cheaperChanges.map(({ order, difference }) => (
                      <li key={order.hash}>
                        #{lineTokenId(order)}: shown{' '}
                        {difference.shown.price} {difference.shown.symbol},
                        now{' '}
                        <span className="font-bold">
                          {formatUnits(
                            difference.checked.amount,
                            difference.checked.decimals,
                          )}{' '}
                          {difference.checked.symbol}
                        </span>{' '}
                        each — you pay the new price
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            {pendingChanges.length > 0 && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle className="text-base font-semibold">
                  The price changed since you clicked
                </AlertTitle>
                <AlertDescription className="text-sm flex flex-col gap-2">
                  <ul>
                    {pendingChanges.map(({ order, difference }) => (
                      <li key={order.hash}>
                        #{lineTokenId(order)}: shown{' '}
                        {difference.shown.price} {difference.shown.symbol},
                        now{' '}
                        <span className="font-bold">
                          {formatUnits(
                            difference.checked.amount,
                            difference.checked.decimals,
                          )}{' '}
                          {difference.checked.symbol}
                        </span>{' '}
                        each
                      </li>
                    ))}
                  </ul>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="self-start"
                    onClick={() =>
                      setAcceptedChanges(
                        (previous) =>
                          new Set([
                            ...previous,
                            ...pendingChanges.map(({ order }) =>
                              order.hash.toLowerCase(),
                            ),
                          ]),
                      )
                    }
                  >
                    Accept new price
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            <OrderDetails
              items={summary.orders.map((order) => ({
                id: order.id,
                imageUrl: order.assets[0].assetImageUrl ?? '',
                ...linePrice(order),
                title: `#${lineTokenId(order)}`,
                subtitle: order.assets[0].assetName ?? '',
                quantity: unitsShown(order),
              }))}
              isOpen={true}
            />
            {summary.orders.filter(isErc1155Listing).map((order) => {
              const available = getAvailableUnits(order).toString();

              return (
                <div
                  key={order.hash}
                  className="flex items-center justify-between gap-2 text-sm"
                >
                  <label htmlFor={`quantity-${order.hash}`}>
                    Quantity of #{lineTokenId(order)}
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      id={`quantity-${order.hash}`}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={available}
                      step={1}
                      className="w-24"
                      // V15: what is bought until the buyer asks for more (one unit)
                      value={
                        quantities[order.hash] ?? order.unitsToFill.toString()
                      }
                      onChange={(event) =>
                        setQuantities((previous) => ({
                          ...previous,
                          [order.hash]: event.target.value,
                        }))
                      }
                      onBlur={() =>
                        // a valid number is shown as kept to what is
                        // available; an invalid one stays, with its message
                        !invalidQuantities.includes(order) &&
                        setQuantities((previous) => ({
                          ...previous,
                          [order.hash]: order.unitsToFill.toString(),
                        }))
                      }
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        setQuantities((previous) => ({
                          ...previous,
                          [order.hash]: available,
                        }))
                      }
                    >
                      max {available}
                    </Button>
                  </div>
                </div>
              );
            })}
            {invalidQuantities.length > 0 && (
              <p role="alert" className="text-sm text-destructive">
                Enter a whole number of units, 1 to{' '}
                {invalidQuantities
                  .map((order) => `${getAvailableUnits(order)} for #${lineTokenId(order)}`)
                  .join(', ')}
                .
              </p>
            )}

            <div className="flex flex-col gap-1">
              <div className="flex justify-between font-bold">
                <div>You will pay</div>
                <div className="flex flex-col gap-1 items-end">
                  {summary.currencyAmounts.map((currencyAmount) => (
                    <PriceCell
                      key={currencyAmount.currency.symbol}
                      exact
                      price={exactAmount(currencyAmount)}
                      symbol={currencyAmount.currency.symbol}
                    />
                  ))}
                </div>
              </div>
              <div className="flex justify-between text-sm text-muted-foreground">
                <div>+ Estimated Gas Fee</div>
                <PriceCell
                  price="0.0000001"
                  symbol={defaultChain.nativeCurrency.symbol}
                />
              </div>
            </div>
            {insufficientFunds.length > 0 && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertTitle className="text-base font-semibold">
                  Not enough funds
                </AlertTitle>
                <AlertDescription className="text-sm">
                  Your balance{' '}
                  <span className="font-bold">
                    {insufficientFunds
                      .map((fund) => `${fund.formatted} ${fund.symbol}`)
                      .join(', ')}
                  </span>{' '}
                  is insufficient to complete this purchase or cover gas fees.
                </AlertDescription>
              </Alert>
            )}
            {isOpenOffersIncomplete(prepareFulfillOrdersMutation.error) && (
              <OpenOffersIncompleteAlert
                isPending={prepareFulfillOrdersMutation.isPending}
                onContinue={() =>
                  prepareFulfillOrdersMutation.mutate({
                    acceptIncompleteOpenOffers: true,
                  })
                }
              />
            )}
            <DialogFooter>
              <Button
                size="lg"
                onClick={() => prepareFulfillOrdersMutation.mutate({})}
                isLoading={
                  validateMutation.isPending ||
                  prepareFulfillOrdersMutation.isPending
                }
                className="font-brand"
                disabled={
                  validateMutation.isPending ||
                  insufficientFunds.length > 0 ||
                  pendingChanges.length > 0 ||
                  invalidQuantities.length > 0 ||
                  prepareFulfillOrdersMutation.isPending ||
                  validOrders?.length === 0
                }
              >
                Continue
              </Button>
            </DialogFooter>
          </>
        )}
        {step === 'execute' && (
          <>
            <DialogHeader>
              <DialogTitle>Purchase Items</DialogTitle>
            </DialogHeader>
            <OrderDetails
              items={summary.orders.map((order) => ({
                id: order.id,
                imageUrl: order.assets[0].assetImageUrl ?? '',
                ...linePrice(order),
                title: `#${lineTokenId(order)}`,
                subtitle: order.assets[0].assetName,
                quantity: unitsShown(order),
              }))}
              isOpen={false}
            />
            <ProgressSteps currentStep={executeStep}>
              <ProgressStep title="Approve Currency">
                <p>
                  Approve the {approveCurrencies.join(' and ')} this purchase
                  spends on {config.appName}, plus what your open offers in it
                  still need
                </p>
                <Button
                  onClick={() => approveMutation.mutate()}
                  size="lg"
                  isLoading={approveMutation.isPending}
                  className="font-brand"
                >
                  Approve
                </Button>
              </ProgressStep>
              <ProgressStep title="Purchase Items">
                <p>You'll only be charged for successful purchases</p>
                <Button
                  size="lg"
                  onClick={() => exchangeMutation.mutate()}
                  isLoading={exchangeMutation.isPending}
                  className="font-brand"
                >
                  Purchase
                </Button>
              </ProgressStep>
            </ProgressSteps>
          </>
        )}
        {step === 'success' && (
          <>
            <DialogHeader>
              <DialogTitle>Purchase Completed Successfully</DialogTitle>
            </DialogHeader>
            <div className="flex flex-col items-stretch gap-4">
              {confirming ? (
                <ConfirmingNotice progress={confirming.progress} />
              ) : (
                <p className="text-gray-600">
                  Congratulations! You have successfully purchased{' '}
                  <span className="font-bold">{successTokenIds?.length}</span>{' '}
                  items.
                </p>
              )}
              <OrderDetails
                items={summary.orders
                  .filter((order) =>
                    successTokenIds.includes(lineTokenId(order)),
                  )
                  .map((order) => ({
                    id: order.id,
                    imageUrl: order.assets[0].assetImageUrl ?? '',
                    ...linePrice(order),
                    title: `#${lineTokenId(order)}`,
                    subtitle: order.assets[0].assetName,
                    quantity: unitsShown(order),
                  }))}
                isOpen={true}
              />
              <ViewTransactionLink
                txHash={exchangeMutation.data?.transactionHash}
              />
            </div>
            <DialogFooter>
              <Button
                size="lg"
                variant="outline"
                onClick={() => setIsOpen(false)}
                className="font-brand"
              >
                Done
              </Button>
              <Link href={`/users/${account?.address}`}>
                <Button
                  size="lg"
                  className="font-brand"
                  asChild
                  onClick={() => setIsOpen(false)}
                >
                  View My Items
                </Button>
              </Link>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
