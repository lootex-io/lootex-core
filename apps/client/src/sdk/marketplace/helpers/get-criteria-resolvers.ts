import { getOrderShape } from '../../order/shape-check';
import type { LootexOrder } from '../../order/types';

/**
 * One criteria resolver per collection offer being accepted: it names the
 * token the acceptor hands over for the criteria item. The item's index and
 * whether the order is a collection offer come from the order's checked shape
 * (review 2, S2) — not from `offerType` or from assuming consideration[0].
 */
const getCriteriaResolvers = ({ orders }: { orders: LootexOrder[] }) =>
  orders.flatMap((order, orderIndex) => {
    const shape = getOrderShape(order);
    if (shape.kind !== 'collection-offer') return [];
    const criteria = order.considerationCriteria ?? [];
    if (criteria.length !== 1) {
      throw new Error(
        `Collection offer ${order.hash}: name exactly one token to hand over (got ${criteria.length})`,
      );
    }
    return [
      {
        orderIndex: BigInt(orderIndex),
        index: BigInt(shape.nft.index),
        side: 1, // Side.CONSIDERATION
        identifier: BigInt(criteria[0].identifier),
        criteriaProof: [],
      },
    ];
  });

export default getCriteriaResolvers;
