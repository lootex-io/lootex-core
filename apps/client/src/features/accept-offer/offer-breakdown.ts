import type { Asset } from '@/sdk/exports/asset';
import {
  type FulfillerSummary,
  type LootexOrder,
  type ShownPrice,
  type TradeIntent,
  checkedUnitPrice,
  getFulfillerSummary,
  orderUnits,
} from '@/sdk/exports/order';
import { formatUnits } from 'viem';
import type { Token } from '@/sdk/exports/token';
import { CurrencyAmount } from '@/sdk/exports/utils';

const WHOLE = /^[1-9][0-9]{0,8}$/;

/**
 * What accepting the offer for `quantities` (one per item handed over) gives
 * and pays the seller, read from the order's own checked shape: the offered
 * amount, the fee items it carries (paid out of it) and the net. Undefined
 * when it can not be computed — a quantity that is not a whole number of at
 * least 1, more units than the offer still wants, or a shape the marketplace
 * does not create. The accept modal's Continue is disabled then (S4): the
 * seller never confirms without seeing the net.
 */
export const offerBreakdown = (
  order: LootexOrder,
  quantities: (string | undefined)[],
) => {
  try {
    if (quantities.length === 0) return undefined;
    const units = quantities.map((quantity) => {
      const text = `${quantity ?? '1'}`.trim();
      if (!WHOLE.test(text)) throw new Error(`quantity ${text}`);
      return BigInt(text);
    });
    const available = orderUnits(order)?.available ?? 0n;
    if (units.reduce((sum, u) => sum + u, 0n) > available) return undefined;
    const summaries = units.map((unitsToFill) =>
      getFulfillerSummary({ ...order, unitsToFill }),
    );
    const currency = summaries[0].currency as Token;
    const sum = (pick: (s: FulfillerSummary) => bigint) =>
      summaries.reduce((total, s) => total + pick(s), 0n);
    return {
      currency,
      totalPrice: new CurrencyAmount(currency, sum((s) => s.receives)),
      fees: new CurrencyAmount(currency, sum((s) => s.pays)),
      revenue: new CurrencyAmount(currency, sum((s) => s.receives - s.pays)),
    };
  } catch {
    return undefined;
  }
};

/**
 * The orders the accept modal hands the SDK — one per item handed over, with
 * the units typed for it and, for a collection offer, that item as the token
 * the criteria resolves to — and the trade intent of each (B5, T7): the
 * contract and token id of the asset shown, its units, and the currency and
 * amounts the breakdown above shows. `acceptOffers` refuses the fulfilment
 * unless each is exactly what its order takes and pays.
 */
export const acceptOrdersAndIntents = <O extends LootexOrder>(
  order: O,
  assets: readonly Pick<Asset, 'contractAddress' | 'assetTokenId'>[],
  quantities: readonly (string | undefined)[],
  isCollectionOffer: boolean,
  /** the per-unit offer the user was shown (clicked, or accepted in the modal) */
  shown?: ShownPrice,
): { orders: O[]; intents: TradeIntent[] } => {
  // X6: the items handed over are the ones the caller shows; none is a refusal
  if (assets.length === 0) throw new OfferAssetMissingError();
  const orders = assets.map((asset, index) => ({
    ...order,
    unitsToFill: BigInt(quantities[index] ?? '1'),
    ...(isCollectionOffer
      ? { considerationCriteria: [{ identifier: asset.assetTokenId, proof: [] }] }
      : {}),
  }));
  const intents = orders.map((one, index) => {
    const summary = getFulfillerSummary(one);
    return {
      orderHash: one.hash,
      contract: assets[index].contractAddress,
      tokenId: assets[index].assetTokenId,
      units: BigInt(quantities[index] ?? '1'),
      currency: summary.currency.address,
      pays: summary.pays,
      receives: summary.receives,
      ...(shown ? { shown } : {}),
    };
  });
  return { orders, intents };
};

/**
 * The offer for one unit, from the checked shape (review 4, U11): gross (what
 * the offer states) and net (what the seller keeps after the fee items the
 * offer carries), as exact decimals in the offer's currency. Undefined when
 * the shape is refused.
 */
export const offerPerUnit = (order: LootexOrder) => {
  try {
    const one = { ...order, unitsToFill: 1n };
    const summary = getFulfillerSummary(one);
    const { amount } = checkedUnitPrice(one);
    return {
      gross: formatUnits(amount, summary.currency.decimals),
      net: formatUnits(summary.receives - summary.pays, summary.currency.decimals),
      symbol: summary.currency.symbol ?? '',
    };
  } catch {
    return undefined;
  }
};

/**
 * What each item handed over brings the seller, from the checked shape
 * (U11): the net for the units typed for it. The execute and success steps
 * show these, never the order book's `perPrice` / `priceSymbol`.
 */
export const offerLines = (
  order: LootexOrder,
  quantities: readonly (string | undefined)[],
) =>
  quantities.map((quantity) => {
    const line = offerBreakdown(order, [quantity]);
    return line
      ? { price: line.revenue.toFixed(18), symbol: line.currency.symbol ?? '' }
      : { price: '', symbol: '' };
  });

/** The selection key of an item in the instant-sell list: contract/token id (U15). */
export const selectionKey = (
  asset: Pick<Asset, 'contractAddress' | 'assetTokenId'>,
) => `${`${asset.contractAddress}`.toLowerCase()}/${asset.assetTokenId}`;

/**
 * The items ticked in the instant-sell list, by key (U15): only rows still
 * shown under the same contract and token id; a ticked row that disappeared
 * on a refetch is not sold.
 */
export const selectedAssets = <A extends Pick<Asset, 'contractAddress' | 'assetTokenId'>>(
  items: readonly A[],
  selection: Readonly<Record<string, boolean>>,
) => items.filter((item) => selection[selectionKey(item)] === true);

/**
 * The items an accepted offer hands over (review 6, X6): what the user
 * CLICKED, never the order book's own description of the order. An item
 * offer opened without the asset its row / button showed is refused — the
 * modal would otherwise compare the refetched order with itself. A
 * collection offer without a clicked asset goes to the select step ('pick').
 */
export class OfferAssetMissingError extends Error {
  constructor() {
    super(
      'This offer is for one item: open it from that item, so that the item you hand over is the one you clicked.',
    );
    this.name = 'OfferAssetMissingError';
  }
}

export const assetsToHandOver = <A>({
  isCollectionOffer,
  clicked,
}: {
  isCollectionOffer: boolean;
  clicked: readonly A[] | undefined;
  /** the order: its own `assets` are deliberately NOT a fallback */
  order?: unknown;
}): readonly A[] | 'pick' => {
  if (clicked && clicked.length > 0) return clicked;
  if (isCollectionOffer) return 'pick';
  throw new OfferAssetMissingError();
};
