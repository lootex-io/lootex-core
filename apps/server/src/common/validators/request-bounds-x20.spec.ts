import { REQUEST_BOUNDS, queryOverBounds } from './request-bounds';

/**
 * Review 6, X20: the per-query-value bound refused a legitimate trait filter
 * (4 KB: ~50 ASCII or ~31 CJK `{ traitType, value }` entries in the one JSON
 * value of `traits`). Decision: one value may be as long as the whole query
 * (12 KB); the client caps a selection at 50 traits and 10 KB encoded
 * (apps/client/src/features/collection-browser/query-params.ts
 * TRAIT_FILTER_LIMITS) and e2e/tests/30-client-contract sends one at the cap.
 */
const traitsValue = (traits: { traitType: string; value: string }[]) =>
  encodeURIComponent(JSON.stringify(traits));

describe('X20: a legitimate trait filter fits the query value bound', () => {
  it('the per-value bound is the query bound', () => {
    expect(REQUEST_BOUNDS.queryValueChars).toBe(REQUEST_BOUNDS.queryChars);
  });

  it('50 CJK traits (the server maximum) and the rest of a grid query pass', () => {
    const traits = Array.from({ length: 50 }, (_, i) => ({
      traitType: '背景顏色',
      value: `藍色天空${i}`,
    }));
    const query = `collectionSlugs%5B0%5D=soneium%3A0x${'a'.repeat(40)}&sortBy=bestListPrice&traits=${traitsValue(traits)}&isCount=true&limit=20&page=1&chainId=1868`;
    expect(query.length).toBeGreaterThan(4 * 1024);
    expect(queryOverBounds(query)).toBeUndefined();
  });

  it('the client cap (10 KB encoded) passes; a value over the query bound is still refused', () => {
    expect(queryOverBounds(`traits=${'a'.repeat(10 * 1024)}&page=1`)).toBeUndefined();
    expect(queryOverBounds(`traits=${'a'.repeat(12 * 1024 + 1)}`)).toBeDefined();
  });
});
