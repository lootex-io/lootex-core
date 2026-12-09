import type { Asset } from '@/sdk/exports/asset';
import { describe, expect, it } from 'vitest';
import { transferAmounts } from './transfer-amounts';

/**
 * Review 5, orchestrator default (b), NOT yet confirmed by the product owner:
 * the transfer modal's quantity field of an ERC-1155 item — default 1, at
 * most what the user holds — is what the transfer moves.
 */
const semi = { assetId: 'a', contractType: 'ERC1155', assetTokenId: '5' } as unknown as Asset;
const single = { assetId: 'b', contractType: 'ERC721', assetTokenId: '7' } as unknown as Asset;

describe('transferAmounts', () => {
  it('one unit of each item until a quantity is typed', () => {
    expect(transferAmounts([semi, single], {}, { a: 10n })).toEqual([1n, 1n]);
  });

  it('the typed quantity, kept within [1, held]', () => {
    expect(transferAmounts([semi], { a: '4' }, { a: 10n })).toEqual([4n]);
    expect(transferAmounts([semi], { a: '40' }, { a: 10n })).toEqual([10n]);
    // review 6, X23 (WG H7): invalid typed text is no amount (null), not 1
    expect(transferAmounts([semi], { a: '0' }, { a: 10n })).toEqual([null]);
    expect(transferAmounts([semi], { a: 'x' }, { a: 10n })).toEqual([null]);
    expect(transferAmounts([semi], { a: '2.7' }, { a: 10n })).toEqual([null]);
  });

  it('an ERC-721 item is always one, whatever is typed', () => {
    expect(transferAmounts([single], { b: '3' }, {})).toEqual([1n]);
  });

  it('held unknown (not read yet): the typed quantity, the SDK checks the balance', () => {
    expect(transferAmounts([semi], { a: '4' }, {})).toEqual([4n]);
  });
});
