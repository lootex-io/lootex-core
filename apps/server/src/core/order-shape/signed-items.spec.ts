import { fulfilmentItems, hasSignedPositions, signedItems } from './signed-items';

const fee = (recipient: string, itemIndex: number | null, amount = '25') => ({
  side: 1,
  itemType: 0,
  token: '0x0',
  identifierOrCriteria: '0',
  startAmount: amount,
  endAmount: amount,
  recipient,
  itemIndex,
});

describe('signedItems (G13: items come back in the order the maker signed)', () => {
  it('two fee items of equal amount come back in their signed order, whatever order the rows are read in', () => {
    const maker = fee('maker', 0, '950');
    const market = fee('market', 1);
    const creator = fee('creator', 2);
    for (const rows of [
      [maker, market, creator],
      [creator, market, maker],
      [market, creator, maker],
    ]) {
      expect(signedItems(rows, 1).map((i) => i.recipient)).toEqual([
        'maker',
        'market',
        'creator',
      ]);
    }
  });

  it('X7 (review 6): rows without item_index are not re-sorted by a guess - they come back as read (the start-up repair recovers the signed order from the order hash, signed-order-repair.ts)', () => {
    const rows = [fee('a', null, '1'), { ...fee('nft', null, '1'), itemType: 2 }, fee('b', null, '5')];
    expect(signedItems(rows, 1).map((i) => i.recipient)).toEqual(['a', 'nft', 'b']);
    expect(hasSignedPositions(rows)).toBe(false);
    expect(hasSignedPositions([fee('a', 0), fee('b', 1)])).toBe(true);
  });

  it('offer items carry no recipient', () => {
    expect(signedItems([{ ...fee('x', 0), side: 0 }], 0)[0]).not.toHaveProperty('recipient');
  });
});

describe('fulfilmentItems (review 7 Y2: an order is served for filling only in its signed item order)', () => {
  it('an order every item of which has item_index: both sides, in signed order', () => {
    const served = fulfilmentItems([fee('0xb', 1), fee('0xa', 0)]);
    expect(served?.consideration.map((i) => i.recipient)).toEqual(['0xa', '0xb']);
    expect(served?.offer).toEqual([]);
  });

  it('an order with an item without item_index (not, or not yet, repaired): nothing is served (null), never the items in row order', () => {
    expect(fulfilmentItems([fee('0xb', 1), fee('0xa', null)])).toBeNull();
    expect(fulfilmentItems([fee('0xb', null), fee('0xa', null)])).toBeNull();
  });
});
