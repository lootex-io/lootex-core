import { describe, expect, it } from 'vitest';
import { assetsQueryParams } from './query-params';
import { parseSearchParam } from './search-param';

/**
 * Review 6, X5: `?search=` is URL state anybody can write into a link.
 * `/collections/<verified>?search={"collection":{"slug":"<other>"}}` showed
 * the other collection's NFTs under the verified collection's header, badge
 * and floor. The filters the PAGE owns — the collection of a collection page,
 * the chain, the wallet of an account page — are applied last and can not be
 * expressed in `?search=` on a page that owns them.
 */
const crafted = JSON.stringify({
  collection: { slug: 'other-collection', name: 'Verified Name' },
  collectionSlugs: ['other-collection'],
  chainId: 1,
  walletAddress: '0x000000000000000000000000000000000000dead',
  keywords: 'cat',
});

describe('X5: URL state never overrides page-owned filters', () => {
  it('a collection page strips the collection from ?search= when parsing it', () => {
    const search = parseSearchParam(crafted, { pageOwns: ['collection'] });
    expect(search.collection).toBeUndefined();
    expect(search).toEqual({ keywords: 'cat' });
  });

  it("a collection page's grid asks for its own collection whatever the search state says", () => {
    // even when the state was set by code, not parsed from the URL
    const params = assetsQueryParams({
      search: { collection: { slug: 'other-collection' }, keywords: 'cat' },
      chainId: 1868,
      collectionSlug: 'verified-collection',
    });
    expect(params.collectionSlugs).toEqual(['verified-collection']);
    expect(params.chainId).toBe(1868);
    expect(params.keywords).toBe('cat');
  });

  it("an account page's grid keeps its wallet and chain; the collection is the user's own filter there", () => {
    const search = parseSearchParam(crafted);
    const params = assetsQueryParams({
      search,
      chainId: 1868,
      accountAddress: '0x00000000000000000000000000000000000000aa',
    });
    expect(params.walletAddress).toBe('0x00000000000000000000000000000000000000aa');
    expect(params.chainId).toBe(1868);
    expect(params.collectionSlugs).toEqual(['other-collection']);
  });

  it('the page-owned keys are the last ones of the query (nothing spread after them)', () => {
    const params = assetsQueryParams({
      search: { collection: { slug: 'x' } },
      chainId: 1868,
      collectionSlug: 'mine',
    });
    const keys = Object.keys(params);
    expect(keys.slice(-3)).toEqual(['collectionSlugs', 'chainId', 'walletAddress']);
  });
});
