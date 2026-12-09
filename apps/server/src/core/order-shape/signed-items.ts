type StoredItem = {
  side: number;
  itemType: number;
  token: string;
  identifierOrCriteria: string;
  startAmount: string;
  endAmount: string;
  availableAmount?: string;
  recipient?: string;
  itemIndex?: number | null;
};

/** every item of the order carries its signed position (`item_index`) */
export const hasSignedPositions = (assets: Pick<StoredItem, 'itemIndex'>[]): boolean =>
  assets.every((item) => item.itemIndex !== null && item.itemIndex !== undefined);

/**
 * The items of one side of a stored order, in the order the maker signed them
 * (Seaport's order hash depends on it): by `item_index`, written by
 * `OrderService.createOrder` since 202612070004 and recovered for older rows
 * by the start-up repair (signed-order-repair.ts: the item order under which
 * the stored parameters hash to the stored order hash).
 *
 * Review 6, X7: there is no "legacy order" guess any more. The guess (the
 * client's sort, recipients compared as case-sensitive strings) was wrong
 * once migration 202612080043 had lowercased the recipients: two fee items
 * of equal amount could swap, the hash changed and the order became
 * unfillable. An order whose items have no signed position (the repair could
 * not recover it: it is invalidated when open, or a closed order kept for its
 * history) has its items returned in the order they were read; such an order
 * is never offered for filling (the repair invalidates it; the hash check
 * reports it).
 */
export const signedItems = (assets: StoredItem[], side: 0 | 1) => {
  const items = assets.filter((asset) => asset.side === side);
  const sorted = hasSignedPositions(items)
    ? [...items].sort((a, b) => (a.itemIndex as number) - (b.itemIndex as number))
    : items;
  return sorted.map((asset) => ({
    token: asset.token,
    identifierOrCriteria: asset.identifierOrCriteria,
    startAmount: asset.startAmount,
    endAmount: asset.endAmount,
    availableAmount: asset.availableAmount,
    itemType: asset.itemType,
    ...(side === 1 ? { recipient: asset.recipient } : {}),
  }));
};

/**
 * Review 7 Y2: the items of an order as they are served to a buyer for
 * filling (the order's Seaport parameters in API answers), or null when an
 * item has no signed position. As found such an order was served with its
 * items in the order its rows were read: the parameters hashed to another
 * order and the buyer's fill reverted (gas lost). An order is served for
 * filling only in the order its maker signed. Model:
 * specs/SignedOrderRepair.tla "serveNeedsIndex".
 */
export const fulfilmentItems = (assets: StoredItem[]) =>
  hasSignedPositions(assets)
    ? { offer: signedItems(assets, 0), consideration: signedItems(assets, 1) }
    : null;
