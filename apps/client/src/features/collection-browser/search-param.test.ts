import { describe, expect, it } from 'vitest';
import { parseSearchParam } from './search-param';

describe('W6 H2: the ?search= URL parameter keeps only the known keys', () => {
  it('unknown keys and wrong types are dropped, known ones kept', () => {
    expect(
      parseSearchParam(
        JSON.stringify({
          keywords: 'cat',
          priceMin: '1',
          priceMax: 2,
          sortBy: 'bestListPrice',
          orderStatus: ['listed', 3],
          traits: [{ traitType: 'Hat', value: 'Red', extra: 1 }, { traitType: 'x' }],
          collection: { slug: 's', name: 'S', id: 9 },
          limit: 1000,
          walletAddress: '0x1',
        }),
      ),
    ).toEqual({
      keywords: 'cat',
      priceMin: '1',
      sortBy: 'bestListPrice',
      orderStatus: ['listed'],
      traits: [{ traitType: 'Hat', value: 'Red' }],
      collection: { slug: 's', name: 'S' },
    });
  });

  it('no parameter, broken JSON or a non-object is no search', () => {
    for (const text of [null, '', '{', '[1]', '"x"', 'null']) {
      expect(parseSearchParam(text)).toEqual({});
    }
  });
});
