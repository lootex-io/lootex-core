import {
  type LootexOrder,
  type ShownPrice,
  type ShownTrade,
  type TradeIntent,
  getFulfillerSummary,
  getOrderShape,
  isShownAsset,
  orderUnits,
  priceDifference,
} from '@/sdk/exports/order';
import type { Token } from '@/sdk/exports/token';
import type { CurrencyAmount } from '@/sdk/exports/utils';
import { formatUnits } from 'viem';

/**
 * Sends every approval the fulfilment needs, one after the other, and
 * returns the receipts. The modal used to send only the first one (S12): a
 * purchase in two currencies then failed at the exchange step.
 */
export const runApprovals = async <R>(
  actions: readonly { buildTransaction: () => Promise<unknown> }[],
  send: (tx: never) => Promise<R>,
): Promise<R[]> => {
  const receipts: R[] = [];
  for (const action of actions) {
    receipts.push(await send((await action.buildTransaction()) as never));
  }
  return receipts;
};

/**
 * The exact decimal amount (no rounding to 6 significant digits): what is
 * shown next to "You will pay" is what the transaction takes (S12).
 */
export const exactAmount = (amount: CurrencyAmount<Token>) =>
  formatUnits(BigInt(amount.quotient()), amount.currency.decimals);

/** Units shown for an order line: the units being filled, else all that remain. */
export const unitsShown = (order: LootexOrder) =>
  Number(order.unitsToFill ?? orderUnits(order)?.available ?? 0n);

const key = (hash: string) => hash.toLowerCase();

/** The shown entry of an order, by its hash (the clicked element named it). */
export const shownFor = (
  shown: readonly ShownTrade[] | undefined,
  order: LootexOrder,
) => shown?.find((s) => s.orderHash && key(s.orderHash) === key(order.hash));

/**
 * The orders of the purchase modal against what the user clicked (review 4,
 * U11 / B7), by order hash:
 * - `refused`: no clicked element named the order, or the order the book
 *   answered is for another NFT than the one clicked (a substituted or
 *   mislinked answer) — never bought, listed as refused;
 * - `changed`: the right NFT, but one unit now costs something else than the
 *   clicked element showed — shown with both prices; when the change
 *   `needsAcceptance` (anything but cheaper, review 5 default) the modal goes
 *   on only after the user accepts the new one;
 * - `kept`: as clicked.
 */
export const reconcileWithShown = <O extends LootexOrder>(
  orders: readonly O[],
  shown: readonly ShownTrade[] | undefined,
) => {
  const refused: O[] = [];
  const kept: O[] = [];
  const changed: {
    order: O;
    difference: NonNullable<ReturnType<typeof priceDifference>>;
  }[] = [];
  for (const order of orders) {
    const clicked = shownFor(shown, order);
    try {
      if (
        !clicked ||
        clicked.contract === undefined ||
        clicked.tokenId === undefined ||
        !isShownAsset(order, clicked)
      ) {
        refused.push(order);
        continue;
      }
      const difference = priceDifference(order, clicked);
      kept.push(order);
      if (difference) changed.push({ order, difference });
    } catch {
      refused.push(order);
    }
  }
  return { refused, kept, changed };
};

/**
 * The hashes (lowercase) of the changed lines whose checked price is what the
 * user has seen and goes on with: the ones they accepted, and — review 5,
 * orchestrator default, NOT yet confirmed by the product owner — the ones
 * that became cheaper, which the modal shows without asking.
 */
export const seenPriceChanges = (
  changed: readonly {
    order: LootexOrder;
    difference: { needsAcceptance: boolean };
  }[],
  accepted: ReadonlySet<string>,
): Set<string> =>
  new Set(
    changed
      .map(({ order, difference }) => ({ hash: key(order.hash), difference }))
      .filter(
        ({ hash, difference }) =>
          !difference.needsAcceptance || accepted.has(hash),
      )
      .map(({ hash }) => hash),
  );

/**
 * The price the user has now seen for a line: the clicked one, or — once
 * they accepted a change — the checked one the modal showed them.
 */
export const acceptedPrice = (
  order: LootexOrder,
  clicked: ShownPrice,
  accepted: boolean,
): ShownPrice => {
  if (!accepted) return clicked;
  const line = linePrice(order);
  return { unitPrice: line.price, currencySymbol: line.symbol };
};

/**
 * The SDK's trade intent of each order line (B5, U11): the NFT the user
 * CLICKED (contract and token id from the originating card / cart line /
 * row, not the order book's `assets[0]`), the units in the quantity field,
 * the amounts "You will pay" shows, and the per-unit price the user saw.
 * `buyListings` refuses the purchase unless every line is exactly what its
 * order moves, so an order substituted after the click cannot be bought.
 */
export const purchaseIntents = (
  orders: readonly LootexOrder[],
  shown: readonly ShownTrade[] | undefined,
  acceptedChanges: ReadonlySet<string> = new Set(),
): TradeIntent[] =>
  orders.map((order) => {
    const summary = getFulfillerSummary(order);
    const clicked = shownFor(shown, order);
    return {
      orderHash: clicked?.orderHash ?? '',
      contract: clicked?.contract ?? '',
      tokenId: clicked?.tokenId ?? '',
      units: BigInt(unitsShown(order)),
      currency: summary.currency.address,
      pays: summary.pays,
      receives: summary.receives,
      shown: clicked
        ? acceptedPrice(order, clicked, acceptedChanges.has(key(order.hash)))
        : { unitPrice: '', currencySymbol: '' },
    };
  });

/** The token id an order line moves, from its checked shape ('' if refused). */
export const lineTokenId = (order: LootexOrder) => {
  try {
    return getOrderShape(order).nft.identifier.toString();
  } catch {
    return '';
  }
};

/**
 * The price shown on an order line: per unit, exact, in the currency the
 * order is paid in — read from the order itself, not the order book's
 * `perPrice` / `priceSymbol` (which could disagree with what is charged).
 */
export const linePrice = (order: LootexOrder) => {
  try {
    const summary = getFulfillerSummary(order);
    return {
      price: formatUnits(summary.pays / summary.units, summary.currency.decimals),
      symbol: summary.currency.symbol,
    };
  } catch {
    return { price: '', symbol: '' };
  }
};
