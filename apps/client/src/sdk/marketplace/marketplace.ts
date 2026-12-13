import { encodeFunctionData, erc20Abi, erc721Abi } from 'viem';
import type { LootexOrder } from '../order/types';
import { EIP_712_ORDER_TYPE, SEAPORT_ADDRESS } from '../seaport/constants';
import { ItemType, type OrderComponents } from '../seaport/types';

import { createApiClient } from '../api/api-client';
import type { Client } from '../client/index';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import { checkBalancesAndApprovals } from '../seaport/check-balances-and-approvals';
import { formatOrder } from '../seaport/format-order';
import { getOrderHash } from '../seaport/get-order-hash';
import { buildSeaportApprovalTransaction } from './approval-transaction';
import { buildCancelTransaction, buildIncrementCounterTransaction } from './cancel-orders';
import { isUsableOrder, unusableReason } from '../order/usable';
import { getErc20Approvals, getOfferApprovals } from './offer-approval';
import { type TradeIntent, assertTradeIntents } from '../order/trade-intent';
import {
  assertOrdersOnSeaport,
  buildFulfillTransaction,
  getFulfillerItems,
} from './fulfill-orders';
import { batchValidateOrders } from './helpers/batch-validate-orders';
import {
  checkIsOrderFulfillable,
  simulateValidateOrder,
} from './helpers/check-is-order-fulfillable';
import { getBulkOrderTree } from './helpers/eip712/bulk-orders';
import { formatOrderParams } from './helpers/seaport/format-order-params';
import { readFeePolicy } from '../order/fee-policy';
import {
  type FeePolicy,
  type ListingOrder,
  type OfferOrder,
  assertOfferFeesWithinPolicy,
  assertOrderKind,
  getOrderShape,
} from '../order/shape-check';
import type {
  ApprovalAction,
  CancelOrdersParams,
  CreateOrderAction,
  CreateOrdersExecution,
  CreateOrdersParams,
  ExchangeAction,
  FulfillOrdersExecution,
  FulfillOrdersParams,
  QueryOrdersParams,
  ValidateOrdersParams,
} from './types';

export type CreateMarketplaceParams = {
  client: Client;
};

export const createMarketplace = (config: CreateMarketplaceParams) => {
  const { client } = config;

  return new Marketplace({
    client,
  });
};

export class Marketplace {
  private client: Client;

  constructor(config: { client: Client }) {
    const { client } = config;

    this.client = client;
  }

  public async queryOrders(params: QueryOrdersParams) {
    const apiClient = createApiClient({ client: this.client });
    return apiClient.orders.getOrders(params);
  }

  public async createOrders({
    chainId,
    walletClient,
    orders,
    accountAddress,
    unlimitedApproval = false,
    acceptIncompleteOpenOffers = false,
  }: CreateOrdersParams): Promise<CreateOrdersExecution> {
    const seaportAddress = SEAPORT_ADDRESS;

    if (!orders?.length) {
      throw new Error('No orders');
    }

    const offererCounter = await this.client
      .getPublicClient({ chainId })
      .readContract({
        address: seaportAddress,
        abi: SEAPORT_1_6_ABI,
        functionName: 'getCounter',
        args: [accountAddress],
      });

    // 2. prepare order params
    const createOrderInput = orders.map((order) => {
      return formatOrderParams({
        ...order,
        accountAddress,
      });
    });

    const allOrderComponents = createOrderInput.map((input) =>
      formatOrder({
        offerer: accountAddress,
        counter: input.counter ?? offererCounter,
        ...input,
      }),
    );

    const {
      balancesOfUniqueTokens,
      approvalsOfUniqueContracts,
      approvalActions,
    } = await checkBalancesAndApprovals({
      client: this.client,
      accountAddress,
      operator: seaportAddress,
      allOrderComponents,
      chainId,
      // an offer's ERC-20 approval covers the maker's open offers plus these,
      // unlimited only on the maker's explicit opt-in
      erc20Approvals: await getOfferApprovals({
        client: this.client,
        maker: accountAddress,
        chainId,
        operator: seaportAddress,
        newOrders: allOrderComponents,
        unlimited: unlimitedApproval,
        acceptIncomplete: acceptIncompleteOpenOffers,
      }),
    });

    const createOrdersAction: CreateOrderAction = {
      type: 'create',
      createOrders: async ({
        enableBulkOrder = true,
        createOrdersOnOrderbook = true,
        encodeSignature,
      } = {}) => {
        const domain = {
          name: 'Seaport',
          version: '1.6',
          chainId: chainId,
          verifyingContract: seaportAddress,
        };

        let signedOrders: {
          parameters: OrderComponents;
          signature: `0x${string}`;
          orderHash: `0x${string}`;
        }[] = [];

        if (allOrderComponents.length === 1 || !enableBulkOrder) {
          signedOrders = await Promise.all(
            allOrderComponents.map(async (orderComponents) => {
              const signature = await walletClient.signTypedData({
                domain,
                types: EIP_712_ORDER_TYPE,
                message: orderComponents,
                primaryType: 'OrderComponents',
              });

              return {
                parameters: orderComponents,
                signature,
                orderHash: getOrderHash(orderComponents),
              };
            }),
          );
        } else {
          const tree = getBulkOrderTree(allOrderComponents);
          const bulkOrderType = tree.types;
          const chunks = tree.getDataToSign();
          const value = { tree: chunks };

          const signature = await walletClient.signTypedData({
            domain,
            types: bulkOrderType,
            message: value,
            primaryType: 'BulkOrder',
          });

          signedOrders = allOrderComponents.map((parameters, i) => ({
            parameters,
            signature: tree.getEncodedProofAndSignature(
              i,
              signature,
            ) as `0x${string}`,
            orderHash: getOrderHash(parameters),
          }));
        }

        if (createOrdersOnOrderbook) {
          const params = signedOrders.map((order, index) => {
            return {
              ...order.parameters,
              signature: encodeSignature
                ? encodeSignature(order.signature)
                : order.signature,
              hash: order.orderHash,
              // exchange address has to be lowercased for some reason
              exchangeAddress: seaportAddress.toLowerCase() as `0x${string}`,
              // each order's own category: a bulk of offers used to be
              // posted as listings
              category:
                orders[index].orderType === 'LISTING' ? 'LISTING' : 'OFFER',
              chainId: chainId.toString(),
              counter: order.parameters.counter.toString(),
            };
          });
          const apiClient = createApiClient({ client: this.client });
          let lootexOrders: LootexOrder[] = [];
          if (signedOrders.length > 1) {
            lootexOrders = await apiClient.orders.createBulkOrders(params);
          } else {
            lootexOrders = [await apiClient.orders.createOrder(params[0])];
          }
          return { seaportOrders: signedOrders, lootexOrders };
        }

        return { seaportOrders: signedOrders, lootexOrders: [] };
      },
    };

    return {
      actions: [...approvalActions, createOrdersAction],
    };
  }

  /**
   * The buy path: listings only. The type admits only `ListingOrder`s
   * (sdk/order/shape-check.ts) and the kind is re-derived from each order's
   * Seaport parameters before anything is built, so an offer — whose
   * fulfilment hands over the fulfiller's NFT — can not be "bought" (S3).
   */
  public async buyListings(
    params: Omit<FulfillOrdersParams, 'orders'> & {
      orders: ListingOrder[];
      /** what the UI shows for each order, in the same order (B5) */
      intents: readonly TradeIntent[];
    },
  ): Promise<FulfillOrdersExecution> {
    assertOrderKind(params.orders, 'listing');
    assertTradeIntents(params.orders, params.intents);
    return this.fulfillOrders(params);
  }

  /**
   * The accept path: item and collection offers only (see buyListings). The
   * intent names the token the user hands over — for a collection offer the
   * one it picked — and must be what the order takes (T7); it is the
   * caller's asset, never the order's own description (X6: an intent without
   * a contract and token id is refused).
   *
   * Review 6, X4: an offer whose fee items exceed the fee policy (marketplace
   * + the collection's creator fee) is refused before anything is built — the
   * seller would net less than the offer shows. `feePolicy` is the one the
   * modal showed the net with; without it the policy is read from the API.
   */
  public async acceptOffers(
    params: Omit<FulfillOrdersParams, 'orders'> & {
      orders: OfferOrder[];
      /** what the UI shows for each order, in the same order (B5, T7) */
      intents: readonly TradeIntent[];
      /** the fee policy the UI used; read from the API when absent */
      feePolicy?: FeePolicy;
    },
  ): Promise<FulfillOrdersExecution> {
    assertOrderKind(params.orders, 'offer');
    assertTradeIntents(params.orders, params.intents, { callerAsset: true });
    const { feePolicy, ...fulfil } = params;
    for (const [index, order] of params.orders.entries()) {
      const policy =
        feePolicy ??
        (await readFeePolicy(createApiClient({ client: this.client }), {
          chainId: order.chainId,
          contract: params.intents[index].contract,
          tokenId: params.intents[index].tokenId,
        }));
      assertOfferFeesWithinPolicy(order, policy);
    }
    return this.fulfillOrders(fulfil);
  }

  /**
   * Kind-agnostic fulfilment (scripts, e2e harness). The UI uses buyListings
   * / acceptOffers; architecture.test.ts rejects `.fulfillOrders(` in features.
   */
  public async fulfillOrders({
    chainId,
    orders,
    accountAddress,
    maxOrdersPerTx,
    acceptIncompleteOpenOffers = false,
  }: FulfillOrdersParams): Promise<FulfillOrdersExecution> {
    if (!orders.length) throw new Error('No orders to fulfill');
    if (maxOrdersPerTx !== undefined &&
        (!Number.isSafeInteger(maxOrdersPerTx) || maxOrdersPerTx < 1)) {
      throw new Error('maxOrdersPerTx must be a positive safe integer');
    }
    const seaportAddress = SEAPORT_ADDRESS;
    const publicClient = this.client.getPublicClient({ chainId });

    // The fulfiller pays every consideration item straight to Seaport
    const fulfillerItems = getFulfillerItems(orders).filter(
      (item) => item.itemType !== ItemType.NATIVE,
    );

    // T14: the same allowance backs the fulfiller's own open offers in that
    // ERC-20, so the approval covers them plus this spend
    const erc20Plans = await getErc20Approvals({
      client: this.client,
      owner: accountAddress,
      chainId,
      operator: seaportAddress,
      spends: new Map(
        fulfillerItems
          .filter((item) => item.itemType === ItemType.ERC20)
          .map((item) => [item.token.toLowerCase(), item.amount]),
      ),
      acceptIncomplete: acceptIncompleteOpenOffers,
    });
    const planOf = (item: { token: string }) => {
      const plan = erc20Plans[item.token.toLowerCase()];
      if (!plan) throw new Error(`No approval plan for ${item.token}`);
      return plan;
    };

    const needApprovals = await Promise.all(
      fulfillerItems.map(async (item) => {
        if (item.itemType === ItemType.ERC20) {
          const allowance = await publicClient.readContract({
            address: item.token,
            abi: erc20Abi,
            functionName: 'allowance',
            args: [accountAddress, seaportAddress],
          });

          return allowance < planOf(item).required;
        }

        const isApprovedForAll = await publicClient.readContract({
          address: item.token,
          abi: erc721Abi,
          functionName: 'isApprovedForAll',
          args: [accountAddress, seaportAddress],
        });

        return !isApprovedForAll;
      }),
    );

    const approveActions = fulfillerItems
      .filter((_, index) => needApprovals[index])
      // one setApprovalForAll covers every token of a contract
      .filter(
        (item, index, items) =>
          item.itemType === ItemType.ERC20 ||
          items.findIndex(
            (other) => other.token.toLowerCase() === item.token.toLowerCase(),
          ) === index,
      )
      .map<ApprovalAction>((item) => ({
        type: 'approve',
        token: item.token,
        identifierOrCriteria: item.identifierOrCriteria,
        itemType: item.itemType,
        operator: seaportAddress,
        // a fulfilment approves what it spends plus what the fulfiller's own
        // open offers in that token commit (G3, T14), re-read right before
        // approving: no standing unlimited allowance, no open offer left
        // unfunded
        buildTransaction: async () => {
          let amount: bigint | undefined;
          if (item.itemType === ItemType.ERC20) {
            const plan = planOf(item);
            amount = await plan.approveNow();
            if (amount < plan.required) {
              throw new Error(
                `Refusing an approval of ${amount} ${item.token}: ${plan.required} is needed`,
              );
            }
          }
          return buildSeaportApprovalTransaction({
            token: item.token,
            itemType: item.itemType,
            operator: seaportAddress,
            amount,
          });
        },
      }));

    // Split orders into orderMaxPerTx orders per transaction
    const seperatedOrders = orders.reduce<LootexOrder[][]>(
      (acc, order, index) => {
        const perTx = maxOrdersPerTx ?? orders.length;
        const i = Math.floor(index / perTx);
        if (!acc[i]) {
          acc[i] = [];
        }
        acc[i].push(order);
        return acc;
      },
      [],
    );

    const exchangeActions: ExchangeAction[] = seperatedOrders.map((orders) => {
      return {
        type: 'exchange',
        orders,
        // target = configured Seaport, value = the orders' native price
        buildTransaction: async () =>
          buildFulfillTransaction({
            orders,
            accountAddress,
            seaportAddress,
          }),
      };
    });

    return {
      actions: [...approveActions, ...exchangeActions],
      syncTxHashes: (hashes: `0x${string}`[]) =>
        this.syncTxHashes({ chainId, hashes }),
    };
  }

  public async cancelOrders({ orders, chainId }: CancelOrdersParams) {
    const seaportAddress = SEAPORT_ADDRESS;
    // Only orders of the configured Seaport can be cancelled from here
    assertOrdersOnSeaport(orders, seaportAddress);

    // B11 (review 4): the status is read by the hash Seaport computes from
    // the parameters that the cancel sends, not by the order book's `hash`
    // (a claim: a wrong one used to skip a live order as "already
    // cancelled"); and every cancellable order goes in ONE action (grouping
    // by the `exchangeAddress` string split one Seaport into two actions on
    // a case difference, and the modal sent only the first)
    // Z3 (review 8): an order without parameters (an unrepaired legacy
    // order) cannot be cancelled by them: it is refused with the reason, the
    // others are cancelled as usual, and the counter increment (which cancels
    // EVERY open order of the maker) is offered for it
    const refused = orders
      .filter((order) => !isUsableOrder(order))
      .map((order) => ({ order, reason: unusableReason(order) }));
    const publicClient = this.client.getPublicClient({ chainId });
    const cancellableOrders = (
      await Promise.all(
        orders.filter(isUsableOrder).map(async (order) => {
          const hash = await publicClient.readContract({
            address: seaportAddress,
            abi: SEAPORT_1_6_ABI,
            functionName: 'getOrderHash',
            // @ts-ignore order parameters carry string amounts, the ABI wants bigint
            args: [order.seaportOrder.parameters],
          });
          const [, isCancelled] = await publicClient.readContract({
            address: seaportAddress,
            abi: SEAPORT_1_6_ABI,
            functionName: 'getOrderStatus',
            args: [hash],
          });

          return {
            isCancelled,
            order,
          };
        }),
      )
    )
      .filter(({ isCancelled }) => !isCancelled)
      .map(({ order }) => order);

    const cancelActions =
      cancellableOrders.length > 0
        ? [
            {
              type: 'cancel' as const,
              buildTransaction: async () =>
                buildCancelTransaction({
                  orders: cancellableOrders,
                  seaportAddress,
                }),
              ordersToCancel: cancellableOrders,
            },
          ]
        : [];

    const counterIncrement =
      refused.length > 0
        ? {
            type: 'incrementCounter' as const,
            explanation:
              'These orders have no Seaport parameters the marketplace can send in a cancel. ' +
              'Incrementing your Seaport counter cancels them, and also cancels every open listing and offer ' +
              'you have signed on this marketplace (on every collection); you would have to list or offer again.',
            buildTransaction: async () => buildIncrementCounterTransaction({ seaportAddress }),
          }
        : undefined;

    return {
      actions: cancelActions,
      refused,
      counterIncrement,
      syncTxHashes: (hashes: `0x${string}`[]) =>
        this.syncTxHashes({ chainId, hashes }),
    };
  }

  public async validateOrders({ orders, chainId }: ValidateOrdersParams) {
    return await Promise.all(
      orders.map((order) =>
        checkIsOrderFulfillable({
          order,
          chainId,
          client: this.client,
        }),
      ),
    );
  }

  public async validateOrdersSignatures({
    orders,
    chainId,
  }: ValidateOrdersParams) {
    // Z3 (review 8): an order without parameters has no signature to check
    if (!orders.every(isUsableOrder)) return false;
    const publicClient = this.client.getPublicClient({ chainId });

    try {
      await publicClient.call({
        to: SEAPORT_ADDRESS,
        data: encodeFunctionData({
          abi: SEAPORT_1_6_ABI,
          functionName: 'validate',
          //@ts-ignore order parameters carry string amounts, the ABI wants bigint
          args: [orders.map((order) => order.seaportOrder)],
        }),
      });

      return true;
    } catch (error) {
      return false;
    }
  }

  public async strictValidateOrders({
    orders,
    chainId,
  }: ValidateOrdersParams): Promise<
    {
      isValid: boolean;
      invalidReasons: string[];
    }[]
  > {
    // only shapes the marketplace creates (R1, R2), and only orders of the
    // configured Seaport (S13): anything else is never offered for
    // fulfilment, whatever the order book says. Checked FIRST (Z3, review 8):
    // an order without parameters (an unrepaired legacy order) is refused
    // here with the reason and never reaches the chain reads, which used to
    // dereference it and throw for the whole batch.
    const shapeResults = orders.map((order) => {
      if (!isUsableOrder(order)) return unusableReason(order);
      try {
        assertOrdersOnSeaport([order], SEAPORT_ADDRESS);
        getOrderShape(order);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    });
    const usable = orders.filter(isUsableOrder);

    const usableBalanceAndApproval = usable.length
      ? await batchValidateOrders({ client: this.client, orders: usable })
      : [];
    const balanceAndApprovalResults = orders.map((order) => {
      const i = usable.indexOf(order as (typeof usable)[number]);
      return i >= 0 && usableBalanceAndApproval[i];
    });

    const signatureAndStatusResults = await Promise.all(
      orders.map(async (order) => {
        if (!isUsableOrder(order)) return false;
        return simulateValidateOrder({
          client: this.client,
          order,
          chainId,
        });
      }),
    );

    const durationResults = orders.map((order) => {
      return order.endTime * 1000 > Date.now();
    });

    return orders.map((order, index) => {
      // nothing was read for it: its one reason is that it has no parameters
      if (!isUsableOrder(order)) {
        return { isValid: false, invalidReasons: [unusableReason(order)] };
      }
      const isValid =
        !shapeResults[index] &&
        balanceAndApprovalResults[index] &&
        signatureAndStatusResults[index] &&
        durationResults[index];

      const invalidReasons: string[] = [];

      if (shapeResults[index]) {
        invalidReasons.push(`Order shape not accepted: ${shapeResults[index]}`);
      }

      if (!balanceAndApprovalResults[index]) {
        invalidReasons.push('Insufficient balances or approvals');
      }

      if (!signatureAndStatusResults[index]) {
        invalidReasons.push('Invalid order signature or status');
      }

      if (!durationResults[index]) {
        invalidReasons.push('Order expired');
      }

      return { isValid, invalidReasons };
    });
  }

  public async syncTxHashes({
    chainId,
    hashes,
  }: {
    chainId: number;
    hashes: `0x${string}`[];
  }) {
    const apiClient = createApiClient({ client: this.client });

    return await Promise.all(
      hashes.map((hash) =>
        apiClient.misc.syncTxHash({
          chainId,
          txHash: hash,
        }),
      ),
    );
  }
}
