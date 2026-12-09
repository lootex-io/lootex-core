import { NATIVE, WETH9 } from '@/sdk/token/constants';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import { describe, expect, it } from 'vitest';
import { exactAmount, runApprovals } from './purchase-steps';

const chainId = 1868;

describe('S12: the purchase modal approves everything and shows the exact total', () => {
  it('runs every approval action, in order (a two-currency cart needs two)', async () => {
    const sent: string[] = [];
    const actions = ['WETH', 'USDC'].map((token) => ({
      buildTransaction: async () => ({ token }),
    }));
    const receipts = await runApprovals(actions, async (tx: never) => {
      sent.push((tx as { token: string }).token);
      return `receipt-${(tx as { token: string }).token}`;
    });
    expect(sent).toEqual(['WETH', 'USDC']);
    expect(receipts).toEqual(['receipt-WETH', 'receipt-USDC']);
  });

  it('stops at the first failed approval (nothing after it is sent)', async () => {
    const sent: number[] = [];
    const actions = [1, 2, 3].map((n) => ({ buildTransaction: async () => n }));
    await expect(
      runApprovals(actions, async (tx: never) => {
        if ((tx as number) === 2) throw new Error('rejected');
        sent.push(tx as number);
      }),
    ).rejects.toThrow('rejected');
    expect(sent).toEqual([1]);
  });

  it('the total is exact to the wei, where toSignificant() rounded to 6 digits', () => {
    const total = CurrencyAmount.fromRawAmount(NATIVE[chainId], 1_234_567_891_234_567_891n);
    expect(total.toSignificant()).not.toBe('1.234567891234567891');
    expect(exactAmount(total)).toBe('1.234567891234567891');
    expect(exactAmount(CurrencyAmount.fromRawAmount(WETH9[chainId], 1n))).toBe('0.000000000000000001');
  });
});
