import { getOrderShape } from '../../order/shape-check';
import type { UsableOrder } from '../../order/usable';

import type { AdvancedOrder } from '../../seaport/types';

/** an order and the units of it to fill, as decided by unitsOf (shape-check.ts) */
export type OrderFill = { order: UsableOrder; units: bigint };

/**
 * Review fixes 9, S4: the encoder never decides the units itself. The caller
 * passes the units unitsOf decided — the same units the trade intent, the
 * summary, the native value and the approvals were computed for — and the
 * fraction is derived from them (an unset `unitsToFill` used to encode 1/1,
 * the whole original quantity, while unitsOf checked what was left).
 */
const getAdvancedOrder = ({ order, units }: OrderFill): AdvancedOrder => {
  const parameters = order.seaportOrder.parameters;
  // the NFT quantity of the checked shape (BigInt), never read by item index
  const totalSize = getOrderShape(order).nft.quantity;

  const { numerator, denominator } = getAdvancedOrderNumeratorDenominator(
    totalSize,
    units,
  );
  return {
    parameters: {
      offerer: order.offerer,
      zone: parameters.zone,
      offer: parameters.offer,
      consideration: parameters.consideration,
      orderType: parameters.orderType,
      startTime: parameters.startTime,
      endTime: parameters.endTime,
      zoneHash: parameters.zoneHash,
      salt: parameters.salt,
      conduitKey: parameters.conduitKey,
      totalOriginalConsiderationItems:
        parameters.totalOriginalConsiderationItems,
    },
    numerator,
    denominator,
    signature: order.seaportOrder.signature,
    extraData: '0x',
  };
};

const getAdvancedOrders = (fills: OrderFill[]): AdvancedOrder[] => {
  return fills.map((fill) => getAdvancedOrder(fill));
};

/** units / totalSize, reduced; `units` is required (no "whole order" default) */
export function getAdvancedOrderNumeratorDenominator(
  totalSize: bigint,
  units: bigint,
) {
  if (typeof units !== 'bigint' || units <= 0n || units > totalSize) {
    throw new Error(`Cannot fill ${units} of ${totalSize} units`);
  }
  const unitsGcd = gcd(units, totalSize);
  return { numerator: units / unitsGcd, denominator: totalSize / unitsGcd };
}

const gcd = (a: bigint, b: bigint): bigint => {
  const bnA = BigInt(a);
  const bnB = BigInt(b);

  if (bnA === 0n) {
    return bnB;
  }

  return gcd(bnB % bnA, bnA);
};

export default getAdvancedOrders;
