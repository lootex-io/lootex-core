import { describe, expect, it } from 'vitest';
import { isAssetOwner } from './is-owner';

const me = '0x00000000000000000000000000000000000000aA';

describe('isAssetOwner (price box)', () => {
  // regression: a balance / owner count of 0 used to leak into JSX as "0"
  it('is the boolean false, never 0, when nothing is owned', () => {
    expect(
      isAssetOwner({ isErc1155: true, erc1155Balance: 0n, address: me }),
    ).toBe(false);
    expect(
      isAssetOwner({ isErc1155: true, erc1155Balance: 0, address: me }),
    ).toBe(false);
    expect(
      isAssetOwner({ isErc1155: true, erc1155Balance: false, address: me }),
    ).toBe(false);
    expect(isAssetOwner({ isErc1155: false, owners: [], address: me })).toBe(
      false,
    );
    expect(isAssetOwner({ isErc1155: false, owners: [{ address: me }] })).toBe(
      false,
    );
  });

  it('recognises an ERC-1155 holder and the ERC-721 owner', () => {
    expect(
      isAssetOwner({ isErc1155: true, erc1155Balance: 3n, address: me }),
    ).toBe(true);
    expect(
      isAssetOwner({
        isErc1155: false,
        owners: [{ address: me.toLowerCase() }],
        address: me,
      }),
    ).toBe(true);
    expect(
      isAssetOwner({
        isErc1155: false,
        owners: [{ address: '0x01' }],
        address: me,
      }),
    ).toBe(false);
  });
});
