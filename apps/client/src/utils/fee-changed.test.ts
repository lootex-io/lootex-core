import { ApiResponseError } from '@/sdk/api/errors';
import { formatOrderParams } from '@/sdk/marketplace/helpers/seaport/format-order-params';
import { type ShapeOrder, checkOrderShape } from '@/sdk/order/order-shape';
import { formatOrder } from '@/sdk/seaport/format-order';
import { WETH9 } from '@/sdk/token/constants';
import { CurrencyAmount } from '@/sdk/utils/currency-amount';
import { describe, expect, it } from 'vitest';
import { isFeeChanged } from './fee-changed';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const creator = '0x6000000000000000000000000000000000000006' as const;

describe('the modals recognise the server refusing a stale fee', () => {
  it('matches the reason the validator gives (as the API error carries it)', () => {
    const input = formatOrderParams({
      tokenAddress: '0x0721000000000000000000000000000000000721',
      tokenId: '7',
      tokenType: 'ERC721',
      unitPrice: CurrencyAmount.fromFormattedAmount(WETH9[chainId], '1'),
      quantity: 1,
      duration: new Date(Date.now() + 3600_000),
      orderType: 'OFFER',
      fees: [{ percentage: 2.5, recipient: creator }],
      accountAddress: maker,
    });
    const order = formatOrder({ ...input, offerer: maker, counter: '0' });
    const result = checkOrderShape(order as unknown as ShapeOrder, {
      now: Date.now() / 1000,
      fees: { creator: () => ({ recipient: creator, percent: '5' }) },
    });
    expect(result.ok).toBe(false);
    const reason = result.ok ? '' : result.reason;
    const apiError = new ApiResponseError({
      message: `Order shape not accepted: ${reason}`,
      status: 400,
      url: 'orders',
    });
    expect(isFeeChanged(apiError)).toBe(true);
    expect(apiError.message).toMatch(/collection creator fee 5 %/);
    expect(
      isFeeChanged(
        new Error('Order shape not accepted: the order has expired'),
      ),
    ).toBe(false);
  });
});
