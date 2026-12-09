import { describe, expect, it } from 'vitest';
import { resolveTab } from '@/hooks/use-active-tab';
import {
  assetsQueryParams,
  normalizePrice,
  searchToAssetFilters,
} from './query-params';
import type { SearchParams } from './search';
import { parseSearchParam } from './search-param';

/**
 * Review 5, orchestrator default (NOT yet confirmed by the product owner):
 * the client drops unknown keys and values when it builds an API query or a
 * link; the API keeps answering 400 to undeclared fields.
 */
describe('the grid query keeps only declared keys and known values', () => {
  it('a hand-edited ?search= with unknown keys and values reaches the API without them', () => {
    const search = parseSearchParam(
      JSON.stringify({
        keywords: ' cat ',
        priceMin: '0.5',
        priceSymbol: 'ETH',
        sortBy: 'byMagic',
        orderStatus: ['listing', 'listed'],
        limit: 1000,
        walletAddress: '0x1',
      }),
    );
    expect(searchToAssetFilters(search)).toEqual({
      keywords: 'cat',
      priceMin: '0.5',
      priceSymbol: 'ETH',
      orderStatus: ['listing'],
    });
  });

  it('keys set on the search state by code are dropped too', () => {
    const state = { keywords: 'a', foo: 'bar', isCount: false } as SearchParams;
    const params = assetsQueryParams({ search: state, chainId: 1868, collectionSlug: 's' });
    expect(Object.keys(params).sort()).toEqual(
      ['chainId', 'collectionSlugs', 'isCount', 'keywords', 'limit', 'page', 'sortBy', 'walletAddress'].sort(),
    );
    expect(params.isCount).toBe(true);
  });

  it('traits and the collection filter become the declared keys', () => {
    expect(
      searchToAssetFilters({
        traits: [{ traitType: 'Hat', value: 'Red', extra: 1 } as never],
        collection: { slug: 's', name: 'S' },
      }),
    ).toEqual({
      traits: JSON.stringify([{ traitType: 'Hat', value: 'Red' }]),
      collectionSlugs: ['s'],
    });
  });

  it('a known sort replaces the default; an unknown one keeps it', () => {
    expect(assetsQueryParams({ search: { sortBy: '-rarityRanking' }, chainId: 1 }).sortBy).toBe(
      '-rarityRanking',
    );
    expect(assetsQueryParams({ search: { sortBy: 'x' }, chainId: 1 }).sortBy).toBe('bestListPrice');
  });
});

describe('V3: the sidebar price as the server decimal', () => {
  it.each([
    ['0.5', '0.5'],
    ['2.25', '2.25'],
    ['10', '10'],
    ['.5', '0.5'],
    ['2.', '2'],
    [' 3 ', '3'],
  ])('%j -> %j', (typed, sent) => {
    expect(normalizePrice(typed)).toBe(sent);
  });

  it.each(['', '-1', '1e3', 'abc', '.', '1.2.3'])('%j is not sent', (typed) => {
    expect(normalizePrice(typed)).toBeUndefined();
    expect(searchToAssetFilters({ priceMin: typed, priceSymbol: 'ETH' })).toEqual({});
  });
});

describe('a link to an unknown tab opens the default tab', () => {
  const tabs = ['items', 'offers', 'activity'];
  it.each([
    [null, 'items'],
    ['offers', 'offers'],
    ['stale-tab', 'items'],
    ['', 'items'],
  ])('?activeTab=%j -> %j', (fromUrl, tab) => {
    expect(resolveTab(fromUrl, tabs, 'items')).toBe(tab);
  });
});
