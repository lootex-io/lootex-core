import { isTraitQuery, isTraitsQueryList, parseJsonQuery } from './query-shapes';

describe('trait filter shapes (S1 follow-up)', () => {
  it('accepts what the client sends', () => {
    expect(isTraitQuery({ stringTraits: { Clothing: ['Vest'] } })).toBe(true);
    expect(isTraitQuery({ numberTraits: { Level: [1, 5] } })).toBe(true);
    expect(isTraitsQueryList([{ traitType: 'Eyes', value: 'Blue' }])).toBe(true);
  });

  it('refuses other shapes', () => {
    for (const value of [
      null,
      [],
      'x',
      { stringTraits: { a: 'b' } },
      { stringTraits: { a: [{ $gt: 1 }] } },
      { numberTraits: { a: ['1; drop'] } },
      { other: {} },
      // review 8, Z8: these passed and built invalid SQL (500)
      {},
      { stringTraits: {} },
      { stringTraits: { A: [] } },
      { numberTraits: { A: [1] } },
      { numberTraits: { A: [] } },
      { numberTraits: { A: [1, 2, 3] } },
      { numberTraits: {} },
      { stringTraits: { A: ['x'] }, numberTraits: null },
    ]) {
      expect(isTraitQuery(value)).toBe(false);
    }
    for (const value of [{}, [{ traitType: 1, value: 'x' }], [{ traitType: 'a', value: 'b', x: 1 }], 'x']) {
      expect(isTraitsQueryList(value)).toBe(false);
    }
  });

  it('bad JSON is left for validation (400), not thrown (500)', () => {
    expect(parseJsonQuery({ value: '{bad' })).toBe('{bad');
    expect(parseJsonQuery({ value: '{"a":1}' })).toEqual({ a: 1 });
  });
});
