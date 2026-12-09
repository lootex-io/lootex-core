import { encodeFunctionData, isAddressEqual, zeroHash } from 'viem';
import { fulfillerAmountsFor } from '../order/order-shape';
import {
  type ShapeCheckedOrder,
  getOrderShape,
  shapeCheckOrders,
  shapeOf,
  unitsOf,
} from '../order/shape-check';
import type { LootexOrder } from '../order/types';
import { SEAPORT_1_6_ABI } from '../seaport/abi';
import { ItemType } from '../seaport/types';
import getAdvancedAvailableParams from './helpers/get-advanced-avalaible-params';
import getAdvancedOrders from './helpers/get-advanced-orders';
import getCriteriaResolvers from './helpers/get-criteria-resolvers';
import {
  type CheckedTransaction,
  checkTransaction,
} from './checked-transaction';

export type FulfillerItem = {
  itemType: ItemType;
  token: `0x${string}`;
  identifierOrCriteria: string;
  amount: bigint;
};

/**
 * What the fulfiller hands over to Seaport, derived from the shape of each
 * order (sdk/order/order-shape.ts) for the units being filled, merged per
 * token. A listing costs its currency only — never an NFT; an offer costs the
 * NFT asked for plus the fee items, which are paid in the offered token out of
 * what the offer pays (Seaport takes every consideration item from the
 * fulfiller). Throws for an order of any other shape.
 */
export const getFulfillerItems = (orders: LootexOrder[]): FulfillerItem[] => {
  const items: FulfillerItem[] = [];
  const add = (item: FulfillerItem) => {
    if (item.amount === 0n) return;
    const isCurrency =
      item.itemType === ItemType.NATIVE || item.itemType === ItemType.ERC20;
    const existing = items.find(
      (other) =>
        other.itemType === item.itemType &&
        other.token.toLowerCase() === item.token.toLowerCase() &&
        (isCurrency || other.identifierOrCriteria === item.identifierOrCriteria),
    );
    if (existing) existing.amount += item.amount;
    else items.push({ ...item });
  };

  for (const order of orders) {
    const shape = getOrderShape(order);
    const units = unitsOf(order, shape);
    const { pays } = fulfillerAmountsFor(shape, units);
    const currency = {
      itemType: shape.currency.itemType as ItemType,
      token: shape.currency.token as `0x${string}`,
      identifierOrCriteria: '0',
    };
    if (shape.kind === 'listing') {
      add({ ...currency, amount: pays });
    } else {
      add({
        itemType: shape.nft.itemType as ItemType,
        token: shape.nft.token as `0x${string}`,
        identifierOrCriteria: shape.nft.identifier,
        amount: units,
      });
      add({ ...currency, amount: pays });
    }
  }

  return items;
};

/** Native currency the fulfiller has to send along with the transaction. */
export const sumNativeConsideration = (orders: LootexOrder[]): bigint =>
  getFulfillerItems(orders)
    .filter((item) => item.itemType === ItemType.NATIVE)
    .reduce((sum, item) => sum + item.amount, 0n);

/** Throws unless every order was created on the configured Seaport. */
export const assertOrdersOnSeaport = (
  orders: LootexOrder[],
  seaportAddress: `0x${string}`,
) => {
  for (const order of orders) {
    if (!isAddressEqual(order.exchangeAddress, seaportAddress)) {
      throw new Error(
        `Order ${order.hash} was created on ${order.exchangeAddress}, not on the configured Seaport ${seaportAddress}`,
      );
    }
  }
};

/**
 * Encodes a direct Seaport 1.6 fulfilment: `fulfillAdvancedOrder` for a single
 * order, `fulfillAvailableAdvancedOrders` for several.
 * The fulfiller uses no conduit, so its approvals go to Seaport itself.
 */
export const buildFulfillTransaction = ({
  orders,
  accountAddress,
  seaportAddress,
}: {
  orders: LootexOrder[];
  accountAddress: `0x${string}`;
  seaportAddress: `0x${string}`;
}): CheckedTransaction => {
  if (!orders.length) {
    throw new Error('No orders to fulfill');
  }

  assertOrdersOnSeaport(orders, seaportAddress);
  // refuses any order whose shape the marketplace does not create (R1, R2)
  const checked = shapeCheckOrders(orders);
  // the checked orders carry their parameters (UsableOrder): an order without
  // them was refused by the shape check above (Z3, review 8)
  for (const order of checked) {
    if (!order.seaportOrder.signature) {
      throw new Error(`Order ${order.hash} has no signature`);
    }
  }

  // S4 (review fixes 9): the units of each order are decided once, by unitsOf
  // — the function the trade intent, the summary, getFulfillerItems (approval
  // amounts) and sumNativeConsideration (value) use — and handed to the
  // encoder, which never infers them
  const advancedOrders = getAdvancedOrders(
    checked.map((order) => ({ order, units: unitsOf(order, shapeOf(order)) })),
  );
  const criteriaResolvers = getCriteriaResolvers({ orders });

  let data: `0x${string}`;

  if (advancedOrders.length > 1) {
    const { offerFulfillments, considerationFulfillments, maximumFulfilled } =
      getAdvancedAvailableParams(checked);

    data = encodeFunctionData({
      abi: SEAPORT_1_6_ABI,
      functionName: 'fulfillAvailableAdvancedOrders',
      args: [
        // @ts-ignore
        advancedOrders,
        criteriaResolvers,
        offerFulfillments,
        considerationFulfillments,
        zeroHash,
        accountAddress,
        maximumFulfilled,
      ],
    });
  } else {
    data = encodeFunctionData({
      abi: SEAPORT_1_6_ABI,
      functionName: 'fulfillAdvancedOrder',
      args: [
        // @ts-ignore
        advancedOrders[0],
        criteriaResolvers,
        zeroHash,
        accountAddress,
      ],
    });
  }

  return assertFulfillTransaction({
    transaction: {
      to: seaportAddress,
      data,
      value: sumNativeConsideration(checked),
    },
    orders: checked,
    seaportAddress,
  });
};

/**
 * Last check before a fulfilment is handed to the wallet: it must target the
 * configured Seaport and carry exactly the native consideration of the orders.
 */
export const assertFulfillTransaction = ({
  transaction,
  orders,
  seaportAddress,
}: {
  transaction: { to: `0x${string}`; data?: `0x${string}`; value?: bigint };
  /** only orders that passed the shape check (shapeCheckOrders) */
  orders: ShapeCheckedOrder[];
  seaportAddress: `0x${string}`;
}): CheckedTransaction => {
  // the brand is checked at run time too: a cast can not skip the shape check
  for (const order of orders) shapeOf(order);
  return checkTransaction(
    { ...transaction, data: transaction.data ?? '0x' },
    {
      to: seaportAddress,
      value: sumNativeConsideration(orders),
      label: 'configured Seaport',
    },
  );
};
