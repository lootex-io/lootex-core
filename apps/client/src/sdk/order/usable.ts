import type { LootexOrder, LootexSeaportOrder } from './types';

/**
 * Review 8, Z3: an order whose signed Seaport parameters the API returned.
 * The API answers `seaportOrder: null` for a legacy order whose parameters it
 * could not repair (review 7); such an order can be neither checked on chain,
 * nor filled, nor cancelled by its parameters. Every SDK function that reads
 * the parameters takes this type, so the compiler finds a new call site that
 * forgot the check.
 */
export type UsableOrder = LootexOrder & { seaportOrder: LootexSeaportOrder };

/** why an order without parameters is refused (shown to the user) */
export const unusableReason = (order: Pick<LootexOrder, 'hash'>) =>
  `Order ${order.hash} has no Seaport parameters: it is a legacy order whose parameters could not be repaired, so it cannot be checked, filled or cancelled by its parameters`;

export const isUsableOrder = (order: LootexOrder): order is UsableOrder =>
  !!order.seaportOrder &&
  typeof order.seaportOrder === 'object' &&
  !!order.seaportOrder.parameters;

export class UnusableOrderError extends Error {}

/** throws UnusableOrderError (with the reason) for an order without parameters */
export function assertUsableOrders(
  orders: LootexOrder[],
): asserts orders is UsableOrder[] {
  for (const order of orders) {
    if (!isUsableOrder(order))
      throw new UnusableOrderError(unusableReason(order));
  }
}
