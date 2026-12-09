import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COLLECTION, SEAPORT_ADDRESS, apiBaseUrl, chainId } from '../helpers/harness';

/**
 * Review 8 (the collection-controls browser flake, step 7 "infinite scroll"):
 * `GET explore/assets` sorted by keys that tie (created at, price, nothing at
 * all for a keyword search) and read with LIMIT / OFFSET answered page 2 with
 * a row of page 1 and never showed another: Postgres orders tied rows
 * arbitrarily, differently per LIMIT / OFFSET.
 *
 * The rule, for EVERY public paginated GET of the route matrix (a route with
 * `page` and `limit` query fields, e2e/fixtures/route-matrix.json), and for
 * `explore/assets` under every sort the collection page offers: reading the
 * list 3 at a time gives exactly the rows, in the same order, of reading it
 * in one page. Runs after the other scenarios, on a database with ties.
 */
type Field = { name: string; in: 'query' | 'path' | 'body'; required: boolean };
type Route = { key: string; verb: string; path: string; guarded: boolean; fields: Field[] };

const MATRIX: { routes: Route[] } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../fixtures/route-matrix.json'), 'utf8'),
);
const SHORT_NAME = process.env.NEXT_PUBLIC_CHAIN_SHORT_NAME ?? 'soneium';
const SLUG = `${SHORT_NAME}:${COLLECTION}`;
const SAMPLES: Record<string, string> = {
  chainId: String(chainId),
  chainShortName: SHORT_NAME,
  contractAddress: COLLECTION,
  collectionSlug: SLUG,
  collectionSlugs: SLUG,
  slug: SLUG,
  slugs: SLUG,
  tokenId: '1',
  username: 'nobody',
  timeRange: 'one_day',
  exchangeAddress: SEAPORT_ADDRESS.toLowerCase(),
};
const origin = new URL(apiBaseUrl).origin;
const e = encodeURIComponent;

/** paginated public GETs that read the list (not import or refresh it) */
const PAGED = MATRIX.routes.filter(
  (r) =>
    !r.guarded &&
    r.verb === 'GET' &&
    r.fields.some((f) => f.in === 'query' && f.name === 'page') &&
    r.fields.some((f) => f.in === 'query' && f.name === 'limit'),
);

const BIG = 30;
const SMALL = 3;

/** the identity of a list item, whatever the route returns */
const identity = (item: unknown): string => {
  if (item === null || typeof item !== 'object') return JSON.stringify(item);
  const o = item as Record<string, unknown>;
  for (const key of ['id', 'hash', 'assetId', 'orderHash', 'slug', 'collectionSlug', 'username', 'address', 'accountAddress']) {
    if (typeof o[key] === 'string' || typeof o[key] === 'number') {
      const extra = o.assetTokenId ?? o.tokenId ?? '';
      return `${key}=${o[key]}${extra !== '' ? `#${extra}` : ''}`;
    }
  }
  if (o.assetContractAddress && o.assetTokenId) return `${o.assetContractAddress}#${o.assetTokenId}`;
  if (o.contractAddress && o.tokenId) return `${o.contractAddress}#${o.tokenId}`;
  return JSON.stringify(o);
};

/** the first top-level array of the answer (items, orders, accounts, ...) */
const listOf = (body: unknown): unknown[] | undefined => {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') {
    for (const value of Object.values(body)) if (Array.isArray(value)) return value;
  }
  return undefined;
};

const urlOf = (route: Route, query: Record<string, string>) => {
  const p = route.path
    .split('/')
    .map((s) => (s.startsWith(':') ? e(SAMPLES[s.slice(1)] ?? 'x') : s))
    .join('/');
  const required = route.fields
    .filter((f) => f.in === 'query' && f.required && SAMPLES[f.name] !== undefined && !(f.name in query))
    .map((f) => `${e(f.name)}=${e(SAMPLES[f.name])}`);
  const extra = Object.entries(query).map(([k, v]) => `${e(k)}=${e(v)}`);
  return `${origin}/${p}?${[...required, ...extra].join('&')}`;
};

const read = async (url: string) => {
  const response = await fetch(url);
  const text = await response.text();
  if (response.status !== 200) return { status: response.status, list: undefined };
  return { status: 200, list: listOf(JSON.parse(text))?.map(identity) };
};

/** one page of BIG vs the same rows read SMALL at a time; '' when they agree */
const compare = async (route: Route, query: Record<string, string>) => {
  const whole = await read(urlOf(route, { ...query, limit: String(BIG), page: '1' }));
  if (whole.status !== 200 || !whole.list) {
    // a route whose sample the API refuses is not checked (27 covers refusals); an explicit query must work
    return { checked: false, problem: Object.keys(query).length > 0 ? `one page: ${whole.status}` : '', rows: 0 };
  }
  const paged: string[] = [];
  for (let page = 1; page <= Math.ceil(whole.list.length / SMALL); page += 1) {
    const part = await read(urlOf(route, { ...query, limit: String(SMALL), page: String(page) }));
    if (part.status !== 200 || !part.list) return { checked: true, problem: `page ${page}: ${part.status}`, rows: whole.list.length };
    paged.push(...part.list);
  }
  const want = whole.list;
  const got = paged.slice(0, want.length);
  if (JSON.stringify(got) === JSON.stringify(want)) return { checked: true, problem: '', rows: want.length };
  const repeated = got.filter((id, i) => got.indexOf(id) !== i);
  const missing = want.filter((id) => !got.includes(id));
  const first = want.findIndex((id, i) => got[i] !== id);
  return {
    checked: true,
    rows: want.length,
    problem: `${SMALL} at a time differs from one page of ${want.length}: repeated [${repeated.join(' ')}], missing [${missing.join(' ')}], first difference at row ${first} (${want[first]} vs ${got[first]})`,
  };
};

const ASSET_SORTS = ['', 'createdAt', 'bestListPrice', '-bestListPrice', 'bestOfferPrice', '-bestOfferPrice', 'rarityRanking', '-rarityRanking', 'viewCount', 'lastCreatedListingAt'];

describe('34. paging is stable: a list read a few rows at a time is the list', () => {
  it('the matrix has paginated public GETs, explore/assets among them', () => {
    expect(PAGED.map((r) => r.key)).toContain('GET api/v3/explore/assets');
    expect(PAGED.length).toBeGreaterThan(5);
  });

  it('explore/assets of the collection, every sort of the collection page, and a keyword search', async () => {
    const route = PAGED.find((r) => r.key === 'GET api/v3/explore/assets') as Route;
    const problems: string[] = [];
    let rows = 0;
    for (const sortBy of ASSET_SORTS) {
      // the SDK's array encoding (`a[0]=x`), as the collection page sends it
      const query: Record<string, string> = { chainId: String(chainId), 'collectionSlugs[0]': SLUG, isCount: 'true' };
      if (sortBy) query['sortBy[0]'] = sortBy;
      const r = await compare(route, query);
      rows = Math.max(rows, r.rows);
      if (r.problem) problems.push(`sortBy=${sortBy || '(default)'}: ${r.problem}`);
    }
    const keyword = await compare(route, { chainId: String(chainId), 'keywords[0]': 'a' });
    if (keyword.problem) problems.push(`keywords=a: ${keyword.problem}`);
    expect(rows).toBeGreaterThanOrEqual(BIG);
    expect(problems).toEqual([]);
  });

  for (const route of PAGED) {
    it(`${route.key}: ${SMALL} at a time = one page`, async () => {
      const r = await compare(route, {});
      expect(r.problem).toBe('');
    });
  }
});
