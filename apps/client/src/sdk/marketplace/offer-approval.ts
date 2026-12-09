import { erc20Abi, maxUint256 } from 'viem';
import { createApiClient } from '../api/api-client';
import type { Client } from '../client/index';
import { type ShapeOrder, checkOrderShape } from '../order/order-shape';
import { ItemType } from '../seaport/types';

/** What of an open offer the approval needs: the maker and the currency it offers. */
export type OpenOfferForApproval = {
  offerer: string;
  category: string;
  endTime?: number | string;
  /**
   * false for an order that is not `active` (e.g. `unfunded`): not counted.
   * Unfunded offers cannot be accepted, so the approval does not cover them
   * (product owner 2026-12-07, decisions.md).
   */
  isFillable?: boolean;
  /** null for an unrepaired legacy order (Z3, review 8): not counted */
  seaportOrder?: {
    /**
     * The signed Seaport parameters (offerer, zone, items, times, ...): an
     * open offer counts only when they pass the shape check (T13).
     */
    parameters?: Record<string, unknown> & {
      offer?: readonly {
        itemType: number;
        token: string;
        identifierOrCriteria?: string;
        startAmount: string;
        endAmount?: string;
        /** what Seaport still lets a fulfiller take (partial fills) */
        availableAmount?: string;
      }[];
    };
  } | null;
};

export type OfferApproval = {
  /** the allowance Seaport must have for every open offer plus the new ones */
  required: bigint;
  /** the amount the approval transaction grants */
  approve: bigint;
};

const UINT = /^(0|[1-9][0-9]{0,77})$/;
/** A canonical uint256 decimal, or undefined (never above 2^256 - 1). */
const toUint = (value: unknown): bigint | undefined => {
  if (typeof value !== 'string' || !UINT.test(value)) return undefined;
  const n = BigInt(value);
  return n <= maxUint256 ? n : undefined;
};

/**
 * The amount an open offer still commits, or undefined when it is not one
 * the marketplace creates (review 3, T13): the order-book answer is checked
 * against the shape rules (one ERC-20 offered, the maker's own NFT asked for,
 * canonical uint256 amounts) before it can raise an approval.
 */
const committedBy = (
  order: OpenOfferForApproval,
  maker: string,
  currency: string,
  now: number,
): bigint | undefined => {
  const parameters = order.seaportOrder?.parameters;
  if (!parameters) return undefined;
  const signer = (parameters as { offerer?: unknown }).offerer;
  if (signer !== undefined && `${signer}`.toLowerCase() !== maker) return undefined;
  const result = checkOrderShape(
    { ...parameters, offerer: order.offerer } as unknown as ShapeOrder,
    { now, allowExpired: true },
    // stored orders: only the rules that bound what is moved
    { legacy: true },
  );
  if (!result.ok || result.shape.kind === 'listing') return undefined;
  if (result.shape.currency.token !== currency) return undefined;
  const start = result.shape.price;
  const available = toUint(parameters.offer?.[0]?.availableAmount);
  return available !== undefined && available < start ? available : start;
};

/** Thrown when the open offers could not all be read and the caller did not accept that. */
export class OpenOffersIncompleteError extends Error {
  constructor() {
    super(
      'Your open offers could not all be read from the order book (it did not answer, or you have more than 5,000). ' +
        'The approval would cover only the offers that were read, so some of your open offers could become unfunded. ' +
        'Try again later, or continue knowingly.',
    );
    this.name = 'OpenOffersIncompleteError';
  }
}

/**
 * The ERC-20 allowance a maker's offers need: what is still payable on each of
 * the maker's open offers in `currency`, plus the offers being created.
 * Seaport draws every accepted offer from one allowance, so approving only the
 * new offer would leave the older ones unfundable; approving an unlimited
 * amount would leave a standing allowance nobody asked for. Unlimited only
 * when the maker opted in.
 *
 * Pure, BigInt only. Only active (fillable) offers count: an unfunded offer
 * is not acceptable, so it is left out. An open offer whose signed parameters
 * fail the shape check (not the maker's, not one ERC-20 for one NFT, an amount
 * that is not a canonical uint256) is skipped; one whose available amount
 * cannot be read counts its full offered amount. A total above 2^256 - 1 is
 * refused (T13).
 */
export const getOfferApprovalAmount = ({
  maker,
  currency,
  openOffers,
  newOffersAmount,
  unlimited = false,
  now = Math.floor(Date.now() / 1000),
}: {
  maker: string;
  currency: string;
  openOffers: readonly OpenOfferForApproval[];
  newOffersAmount: bigint;
  unlimited?: boolean;
  now?: number;
}): OfferApproval => {
  if (newOffersAmount < 0n) {
    throw new Error('the amount of the new offers is negative');
  }
  const makerLc = maker.toLowerCase();
  const currencyLc = currency.toLowerCase();
  let open = 0n;
  for (const order of openOffers) {
    if (`${order.offerer}`.toLowerCase() !== makerLc) continue;
    if (`${order.category}`.toLowerCase() !== 'offer') continue;
    if (order.isFillable === false) continue;
    if (order.endTime !== undefined && Number(order.endTime) <= now) continue;
    const committed = committedBy(order, makerLc, currencyLc, now);
    if (committed !== undefined) open += committed;
  }
  const required = open + newOffersAmount;
  // no allowance above uint256 exists: refuse rather than wrap or saturate
  if (required > maxUint256) {
    throw new Error(
      `Refusing an approval: your open offers and this order need ${required} ${currency}, more than any allowance can be`,
    );
  }
  return { required, approve: unlimited ? maxUint256 : required };
};

/** Orders per page when reading the maker's open offers (the server's maximum). */
const PAGE = 100;
/** More pages than this and the reading stops: the approval then covers what was read. */
const MAX_PAGES = 50;

/**
 * The maker's open (fillable, not expired) offers on `chainId`, read from the
 * order book page by page. Returns what it could read and whether that is all
 * of it; never throws — `complete: false` is surfaced by getErc20Approvals
 * (OpenOffersIncompleteError unless the user accepted it, T13).
 */
export const fetchOpenOffers = async ({
  client,
  maker,
  chainId,
}: {
  client: Client;
  maker: `0x${string}`;
  chainId: number;
}): Promise<{ offers: OpenOfferForApproval[]; complete: boolean }> => {
  const apiClient = createApiClient({ client });
  const offers: OpenOfferForApproval[] = [];
  // B11 (review 4): an offer seen on two pages is counted once
  const seen = new Set<string>();
  // Z16 (review 8): ONE bound for every page. Recomputed per page, an offer
  // expiring between two reads left the set, the later rows moved up one
  // place and one was skipped by the offset while the answer said complete
  const endTimeGt = Math.floor(Date.now() / 1000);
  // Z16: the total of the first page; a different total on a later page means
  // the set changed between the reads (created / filled / cancelled), so the
  // offset may have skipped a row: not "all of them" (fail closed)
  let total: number | undefined;
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await apiClient.orders.getOrders({
        chainId,
        offerer: maker,
        category: 'OFFER',
        isFillable: true,
        endTimeGt,
        // B11: a sort, so that the pages do not overlap or skip rows (the
        // server sorted nothing: LIMIT/OFFSET in no order)
        sortBy: [['createdAt', 'ASC']],
        page,
        limit: PAGE,
      } as Parameters<typeof apiClient.orders.getOrders>[0]);
      // B11: an answer without its orders or page count is not "all of them"
      const totalPage = result?.pagination?.totalPage;
      const count = result?.pagination?.count;
      if (!Array.isArray(result?.orders) || typeof totalPage !== 'number' || typeof count !== 'number') {
        return { offers, complete: false };
      }
      if (total === undefined) total = count;
      else if (count !== total) return { offers, complete: false };
      for (const offer of result.orders) {
        const hash = `${(offer as { hash?: unknown }).hash ?? ''}`.toLowerCase();
        if (hash && seen.has(hash)) continue;
        if (hash) seen.add(hash);
        offers.push(offer);
      }
      if (page >= totalPage || result.orders.length < PAGE) {
        // every row of the (unchanged) total was read once: a row seen twice
        // means the set shifted, and another row may have been skipped
        return { offers, complete: offers.length >= total };
      }
    }
    return { offers, complete: false };
  } catch {
    return { offers, complete: false };
  }
};

/** An ERC-20 approval plan: the figures read now, and the amount to approve when the approval is sent. */
export type Erc20ApprovalPlan = OfferApproval & {
  /**
   * Called right before the approval transaction is built (T13): re-reads
   * the owner's open offers and current allowance, and returns the largest of
   * the planned amount, what the open offers now need plus this spend, and
   * the current allowance — an approval never lowers what another tab or an
   * earlier order already relies on.
   */
  approveNow: () => Promise<bigint>;
};

/**
 * The ERC-20 allowances an owner needs for `spends` (per lower-case token:
 * what the new orders offer, or what a purchase / an accepted offer spends)
 * on top of everything its open offers in that token already commit (T13,
 * T14: Seaport draws every accepted offer and every fulfilment from one
 * allowance, so approving only the new spend would leave the open offers
 * unfunded). Unlimited only on the owner's explicit opt-in.
 *
 * When the open offers can not all be read (the order book did not answer,
 * or more than 5,000), this throws `OpenOffersIncompleteError` unless the
 * caller passes `acceptIncomplete` after the user confirmed it.
 */
export const getErc20Approvals = async ({
  client,
  owner,
  chainId,
  operator,
  spends,
  unlimited = false,
  acceptIncomplete = false,
}: {
  client: Client;
  owner: `0x${string}`;
  chainId: number;
  /** the spender the allowance is for (the configured Seaport) */
  operator: `0x${string}`;
  spends: ReadonlyMap<string, bigint>;
  unlimited?: boolean;
  acceptIncomplete?: boolean;
}): Promise<Record<string, Erc20ApprovalPlan>> => {
  if (spends.size === 0) return {};
  const first = await fetchOpenOffers({ client, maker: owner, chainId });
  if (!first.complete && !acceptIncomplete) {
    throw new OpenOffersIncompleteError();
  }
  const plan = (
    currency: string,
    spend: bigint,
  ): [string, Erc20ApprovalPlan] => {
    const planned = getOfferApprovalAmount({
      maker: owner,
      currency,
      openOffers: first.offers,
      newOffersAmount: spend,
      unlimited,
    });
    const approveNow = async () => {
      if (unlimited) return maxUint256;
      const fresh = await fetchOpenOffers({ client, maker: owner, chainId });
      if (!fresh.complete && !acceptIncomplete) {
        throw new OpenOffersIncompleteError();
      }
      const need = getOfferApprovalAmount({
        maker: owner,
        currency,
        openOffers: fresh.offers,
        newOffersAmount: spend,
      }).required;
      const allowance = await client
        .getPublicClient({ chainId })
        .readContract({
          address: currency as `0x${string}`,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [owner, operator],
        });
      return [planned.approve, need, allowance].reduce((a, b) =>
        a > b ? a : b,
      );
    };
    return [currency, { ...planned, approveNow }];
  };
  return Object.fromEntries(
    [...spends].map(([token, spend]) => plan(token.toLowerCase(), spend)),
  );
};

/**
 * The `erc20Approvals` argument of checkBalancesAndApprovals for a batch of
 * new orders: for each ERC-20 the new orders offer, the maker's open offers in
 * it plus the new ones (getErc20Approvals).
 */
export const getOfferApprovals = async ({
  client,
  maker,
  chainId,
  operator,
  newOrders,
  unlimited = false,
  acceptIncomplete = false,
}: {
  client: Client;
  maker: `0x${string}`;
  chainId: number;
  operator: `0x${string}`;
  newOrders: readonly {
    offer: readonly { itemType: number; token: string; startAmount: string }[];
  }[];
  unlimited?: boolean;
  acceptIncomplete?: boolean;
}): Promise<Record<string, Erc20ApprovalPlan>> => {
  const spends = new Map<string, bigint>();
  for (const order of newOrders) {
    for (const item of order.offer) {
      if (item.itemType !== ItemType.ERC20) continue;
      const token = item.token.toLowerCase();
      spends.set(token, (spends.get(token) ?? 0n) + BigInt(item.startAmount));
    }
  }
  return getErc20Approvals({
    client,
    owner: maker,
    chainId,
    operator,
    spends,
    unlimited,
    acceptIncomplete,
  });
};
