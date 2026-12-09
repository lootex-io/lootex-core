import type { Asset } from '@/sdk/exports/asset';
import { describe, expect, it } from 'vitest';
import { transferAmounts } from '../transfer/transfer-amounts';
import { clampPurchaseQuantity } from './quantity';

/**
 * Review 6, X23 (WG handoff H7; invalid input is an error, never a silent
 * default): a typed ERC-1155 quantity that is not a whole number of at least
 * one (`abc`, `0`, `-1`, `1.5`, `1e400`, empty typed text) is `null` — the
 * modal says why and disables Buy / Send — instead of quietly becoming one
 * unit. Nothing typed stays one unit (review 5 default); a valid number
 * above what is available / held is still kept to that.
 */
const semi = { assetId: 'a', contractType: 'ERC1155', assetTokenId: '5' } as unknown as Asset;

describe('X23: an invalid typed quantity is refused, not bought / sent as 1', () => {
  it('purchase', () => {
    for (const typed of ['abc', '0', '-1', '1.5', '1e400', '', ' ', '0x2', '07']) {
      expect([typed, clampPurchaseQuantity(typed, 7n)]).toEqual([typed, null]);
    }
    expect(clampPurchaseQuantity(0, 7n)).toBeNull();
    expect(clampPurchaseQuantity(1.5, 7n)).toBeNull();
    expect(clampPurchaseQuantity(0n, 7n)).toBeNull();
    // above 2^53: exact, no float
    expect(clampPurchaseQuantity('9007199254740993', 10n ** 18n)).toBe(9007199254740993n);
    expect(clampPurchaseQuantity(undefined, 7n)).toBe(1n);
    expect(clampPurchaseQuantity('8', 7n)).toBe(7n);
  });

  it('transfer', () => {
    for (const typed of ['abc', '0', '-1', '2.7', '', '1e3']) {
      expect([typed, transferAmounts([semi], { a: typed }, { a: 10n })]).toEqual([typed, [null]]);
    }
    expect(transferAmounts([semi], {}, { a: 10n })).toEqual([1n]);
    expect(transferAmounts([semi], { a: '40' }, { a: 10n })).toEqual([10n]);
  });
});
