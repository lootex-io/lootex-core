import { describe, expect, it } from 'vitest';
import { WETH9 } from './constants';
import { buildWrapTransaction } from './wrap';

describe('buildWrapTransaction', () => {
  const weth = WETH9[1868];

  it('sends the amount to the wrapped native token', () => {
    const tx = buildWrapTransaction(weth, 10n);
    expect(tx.to).toBe(weth.address);
    expect(tx.value).toBe(10n);
  });

  it('refuses a token that is not the wrapped native token', () => {
    expect(() =>
      buildWrapTransaction(
        { ...weth, address: '0x1000000000000000000000000000000000000001' },
        10n,
      ),
    ).toThrow(/not the wrapped native token/);
  });
});
