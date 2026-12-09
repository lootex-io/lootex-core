import { type LootexOrder, asOfferOrder } from '@/sdk/exports/order';

/**
 * What the price cell of an offer row may do (S3). An offer is never bought:
 * whoever fulfils it hands over an NFT. So:
 *   the viewer made it          plain price
 *   the viewer holds the NFT    Accept (the accept-offer modal)
 *   anyone else                 plain price
 * Anything that is not an offer by its own Seaport parameters: plain price.
 */
export const offerPriceAction = ({
  order,
  viewer,
  holds,
}: {
  order?: LootexOrder;
  viewer?: string;
  holds: boolean;
}): 'price' | 'accept' => {
  if (!order || !viewer || !asOfferOrder(order)) return 'price';
  if (viewer.toLowerCase() === `${order.offerer}`.toLowerCase()) return 'price';
  return holds ? 'accept' : 'price';
};
