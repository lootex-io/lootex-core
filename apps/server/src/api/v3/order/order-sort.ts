import { literal, type OrderItem } from 'sequelize';
import type { Literal } from 'sequelize/types/utils';
import { OFFER_NET_PER_UNIT_SQL } from '@/core/order-shape/net-price';

/**
 * The sorts `GET api/v3/orders` accepts (second review S1). A request names
 * sorts only by these keys; the Sequelize `order` is built from the constant
 * pairs below, never from request text, so a request can neither sort by an
 * arbitrary column (an ordering oracle on e.g. `signature`) nor reach the
 * database with a malformed `order` (500s with database error text).
 * What Sequelize 6 did with the old free-form value is recorded in
 * order-sort.dbtest.ts.
 *
 * The key is `<attribute>:<ASC|DESC>`. The client's query-string form
 * `sortBy[0][0]=price&sortBy[0][1]=ASC` is still accepted: {@link toOrderSortKeys}
 * turns each pair into its key, and anything that is not a known key fails
 * validation (400).
 */
export const ORDER_SORTS = {
  'price:ASC': ['price', 'ASC'],
  'price:DESC': ['price', 'DESC'],
  'perPrice:ASC': ['perPrice', 'ASC'],
  'perPrice:DESC': ['perPrice', 'DESC'],
  'endTime:ASC': ['endTime', 'ASC'],
  'endTime:DESC': ['endTime', 'DESC'],
  'createdAt:ASC': ['createdAt', 'ASC'],
  'createdAt:DESC': ['createdAt', 'DESC'],
} as const satisfies Record<string, readonly [string, 'ASC' | 'DESC']>;

export type OrderSortKey = keyof typeof ORDER_SORTS;
export const ORDER_SORT_KEYS = Object.keys(ORDER_SORTS) as OrderSortKey[];
/** At most this many sort keys in one request. */
export const ORDER_SORT_MAX_KEYS = 4;

/**
 * class-transformer step of the DTO: the query value (string, list of
 * strings, or list of [attribute, direction] pairs) → list of candidate keys.
 * Values of any other shape are passed through unchanged so that validation
 * rejects them.
 */
export const toOrderSortKeys = (value: unknown): unknown => {
  if (value === undefined || value === null || value === '') return undefined;
  const one = (item: unknown): unknown => {
    if (typeof item === 'string') return item;
    if (
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'string' &&
      typeof item[1] === 'string'
    ) {
      return `${item[0]}:${item[1].toUpperCase()}`;
    }
    return item;
  };
  if (typeof value === 'string') return value.split(',').map(one);
  if (Array.isArray(value)) return value.map(one);
  return value;
};

/**
 * Decision (6), product owner 2026-12-08: a list of OFFERS sorted by price is
 * sorted by what the offer nets the seller (OFFER_NET_PER_UNIT_SQL: the
 * offered amount minus the fee items the order carries), per unit for
 * `perPrice`, for the whole order for `price`. LISTINGS (and a list that is
 * not limited to offers) sort by the gross price, what the buyer pays: the
 * `price` / `per_price` columns. Both expressions are constants on the
 * alias Sequelize gives the SeaportOrder model.
 */
// Only `"SeaportOrder".id` is referenced: with included rows and a limit,
// Sequelize sorts inside and again outside a sub-query whose columns carry the
// attribute names (`perPrice`), not the column names (`per_price`); `id` is
// the same in both. The price columns are read back by id.
const PRICE_COLUMN = { per_price: 'per_price', price: 'price' } as const;
const ON_MODEL = (column: keyof typeof PRICE_COLUMN) =>
  OFFER_NET_PER_UNIT_SQL.replace(
    /\bso\.per_price\b/g,
    `(SELECT o.${PRICE_COLUMN[column]} FROM seaport_order o WHERE o.id = "SeaportOrder".id)`,
  ).replace(/\bso\.id\b/g, '"SeaportOrder".id');
const OFFER_NET_PER_UNIT_ON_MODEL = ON_MODEL('per_price');
const OFFER_NET_TOTAL_ON_MODEL = ON_MODEL('price');
const OFFER_NET_SORT: Partial<Record<string, Literal>> = {
  perPrice: literal(OFFER_NET_PER_UNIT_ON_MODEL),
  price: literal(OFFER_NET_TOTAL_ON_MODEL),
};

/**
 * The last ORDER BY item of every list (W5 H3, review 4): `GET orders` pages
 * with LIMIT / OFFSET, and rows tied on the requested keys (one bulk post
 * shares created_at and price) could otherwise appear on two pages or on
 * none. `id` is unique and the same inside and outside Sequelize's sub-query.
 */
const UNIQUE_LAST: OrderItem = ['id', 'ASC'];

/**
 * The Sequelize `order` for validated keys (constants only), always ending
 * with `id ASC` (alone when no key is given). `category`: the `category`
 * filter of the request (decision 6: offers by net).
 */
export const orderSortOf = (
  keys: OrderSortKey | readonly OrderSortKey[] | undefined,
  category?: string,
): OrderItem[] => {
  const list = (
    keys === undefined ? [] : Array.isArray(keys) ? keys : [keys]
  ) as OrderSortKey[];
  return [
    ...list.map((key) => {
      const pair = ORDER_SORTS[key];
      if (!pair) throw new Error(`unknown order sort ${String(key)}`);
      const net = category === 'offer' ? OFFER_NET_SORT[pair[0]] : undefined;
      return (net ? [net, `${pair[1]} NULLS LAST`] : [pair[0], pair[1]]) as OrderItem;
    }),
    [...(UNIQUE_LAST as [string, string])] as OrderItem,
  ];
};
