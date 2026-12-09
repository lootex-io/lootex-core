import { describe, expect, it } from 'vitest';
import { COLLECTION, chainId } from '../helpers/harness';
import {
  type Answer,
  DISCLOSURE,
  type Probe,
  api,
  apiLogSince,
  hostilePathSegments,
  hostileVariants,
  send,
  sqlErrorsIn,
} from '../helpers/hostile';

/**
 * Review 3, SQL class (T1): every public read that takes free text, a sort,
 * a filter or pagination, driven with hostile values one parameter at a
 * time (the others stay valid). None may answer 5xx, disclose a database
 * error / SQL / stack, or make the API log a database error.
 *
 * Read-only: only GET routes, and only ones that do not create rows.
 */
const SLUG = `soneium:${COLLECTION}`;
const CHAIN = String(chainId);

type Route = {
  /** path with `{}` where a hostile path segment goes, if any */
  path: string;
  /** valid values of the other parameters */
  base?: Record<string, string>;
  /** query parameters to attack */
  params?: string[];
  /** the path segment `{}` is attacked too */
  pathParam?: boolean;
};

const KEYWORD_PARAMS = [
  'keywords',
  'priceMin',
  'priceMax',
  'priceSymbol',
  'platformType',
  'orderStatus',
  'traits',
  'username',
  'excludeUsername',
  'walletAddress',
  'collectionSlugs',
  'limit',
  'page',
  'chainId',
  'sortBy',
  'isVerified',
];

const ROUTES: Route[] = [
  // collections
  {
    path: 'collections',
    base: { limit: '2', page: '1' },
    params: ['username', 'contractAddress', 'name', 'slug', 'holderUsername', 'chainShortName', 'force', 'limit', 'page', 'sortBy'],
  },
  { path: 'collections/order/floor-price', base: { contractAddress: COLLECTION, chainId: CHAIN }, params: ['contractAddress', 'chainId'] },
  { path: 'collections/personal', base: { limit: '2', page: '1' }, params: KEYWORD_PARAMS },
  { path: 'collections/by-collection-slugs', base: { slugs: SLUG }, params: ['slugs'] },
  {
    path: 'collections/trading-board',
    base: { chainId: CHAIN, timeRange: 'one_day', limit: '2', page: '1', isAllCollection: 'true' },
    params: ['chainId', 'timeRange', 'limit', 'page', 'isAllCollection'],
  },
  { path: 'collections/{}', pathParam: true },
  { path: 'collections/{}/simple', pathParam: true },
  { path: 'collections/{}/all-assets', base: { chainId: CHAIN, limit: '2', page: '1' }, params: ['chainId', 'limit', 'page'], pathParam: true },
  // explore
  { path: 'explore/collections', base: { limit: '2', page: '1' }, params: [...KEYWORD_PARAMS, 'tradingDays', 'isSimple'] },
  { path: 'explore/assets', base: { chainId: CHAIN, limit: '2', page: '1' }, params: [...KEYWORD_PARAMS, 'isCount'] },
  { path: 'explore/assets/simple', base: { chainId: CHAIN, limit: '2', page: '1' }, params: [...KEYWORD_PARAMS, 'isCount'] },
  { path: 'explore/assets/test', base: { chainId: CHAIN, limit: '2', page: '1' }, params: KEYWORD_PARAMS },
  // traits
  { path: 'traits', base: { collectionSlug: SLUG }, params: ['collectionSlug', 'collectionId', 'ownerAddresses'] },
  { path: 'traits/account-owned', base: { collectionSlug: SLUG }, params: ['collectionSlug', 'collectionId', 'ownerAddresses'] },
  // assets
  {
    path: 'assets',
    base: { chainId: CHAIN, limit: '2', page: '1', collectionSlug: SLUG },
    params: ['ownerAddress', 'chainId', 'collectionSlug', 'limit', 'page', 'traits', 'sortBy'],
  },
  { path: 'assets/count', base: { username: 'nobody' }, params: ['username'] },
  { path: 'assets/{}', pathParam: true },
  { path: 'assets/username/{}', base: { chainId: CHAIN, limit: '2', page: '1' }, params: ['chainId', 'limit', 'page'], pathParam: true },
  {
    path: 'assets/user/holding',
    base: { contractAddress: COLLECTION, tokenId: '1', chainId: CHAIN },
    params: ['contractAddress', 'tokenId', 'ownerAddress', 'username', 'chainId'],
  },
  // wallets / accounts
  { path: 'wallets/{}', pathParam: true },
  { path: 'accounts/{}', pathParam: true },
  { path: 'accounts', base: { username: 'nobody' }, params: ['walletAddress', 'username'] },
  {
    path: 'accounts/list/by-asset',
    base: { chainId: CHAIN, contractAddress: COLLECTION, tokenId: '1', limit: '2', page: '1' },
    params: ['page', 'limit', 'chainId', 'contractAddress', 'tokenId'],
  },
  // contracts
  { path: `contracts/${CHAIN}/{}`, pathParam: true },
  { path: `contracts/{}/${COLLECTION}`, pathParam: true },
  {
    path: `contracts/${COLLECTION}/all-assets`,
    base: { chainId: CHAIN, limit: '2', page: '1' },
    params: ['chainId', 'limit', 'page', 'traits'],
  },
  // orders (read side)
  {
    path: 'orders',
    base: { chainId: CHAIN, limit: '2', page: '1' },
    params: [
      'hash', 'hashes', 'offerer', 'offererUsername', 'fulfiller', 'contractAddress', 'tokenId', 'tokenIds', 'traits',
      'chainId', 'category', 'offerType', 'orderType', 'startTimeLt', 'startTimeGt', 'endTimeLt', 'endTimeGt',
      'exchangeAddress', 'isFillable', 'isCancelled', 'isExpired', 'isFulfilled', 'currencySymbol', 'priceGt',
      'priceGte', 'priceLt', 'priceLte', 'priceBetween', 'priceNotBetween', 'sortBy', 'limit', 'page',
    ],
  },
  {
    path: 'orders/history',
    base: { chainId: CHAIN, limit: '2', page: '1' },
    params: ['contractAddress', 'tokenId', 'category', 'fromAddress', 'toAddress', 'userAddress', 'recentDays', 'startTimeLt', 'startTimeGt', 'chainId', 'platformType', 'limit', 'page'],
  },
  {
    path: 'orders/account/received-offer',
    base: { chainId: CHAIN, limit: '2', page: '1', userAddress: COLLECTION },
    params: ['userAddress', 'username', 'offerType', 'recentDays', 'chainId', 'limit', 'page'],
  },
  { path: 'orders/collection-offer', base: { slug: SLUG }, params: ['slug', 'force'] },
];

const query = (base: Record<string, string> | undefined, without: string, extra: string) => {
  const kept = Object.entries(base ?? {})
    .filter(([k]) => k !== without)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return [...kept, extra].filter(Boolean).join('&');
};

const probesOf = (route: Route): Probe[] => {
  const probes: Probe[] = [];
  const valid = route.path.replace('{}', encodeURIComponent(SLUG));
  for (const param of route.params ?? []) {
    for (const variant of hostileVariants(param)) {
      probes.push({
        method: 'GET',
        url: api(`${valid}?${query(route.base, param, variant.query)}`),
        label: `${route.path} ${param}: ${variant.label}`,
      });
    }
  }
  if (route.pathParam) {
    for (const variant of hostilePathSegments()) {
      const path = route.path.replace('{}', variant.query);
      probes.push({
        method: 'GET',
        url: api(`${path}${route.base ? `?${query(route.base, '', '')}` : ''}`),
        label: `${route.path} path: ${variant.label}`,
      });
    }
  }
  return probes;
};

const bad = (answers: Answer[]) =>
  answers
    .filter((a) => a.status >= 500 || DISCLOSURE.test(a.body))
    .map((a) => `${a.status} ${a.label} :: ${a.body.slice(0, 160)}`);

describe('21. hostile input: no 5xx, no SQL error, no disclosure', () => {
  for (const route of ROUTES) {
    it(`GET ${route.path}`, async () => {
      const since = new Date().toISOString();
      const answers = await send(probesOf(route));
      const logged = sqlErrorsIn(apiLogSince(since));
      expect({ route: route.path, responses: bad(answers), apiLog: logged }).toEqual({
        route: route.path,
        responses: [],
        apiLog: [],
      });
    });
  }
});
