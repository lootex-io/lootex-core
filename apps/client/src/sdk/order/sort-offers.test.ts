/**
 * Decision 6 (product owner 2026-12-08): listings sort by the gross price
 * (what the buyer pays), offers by what they net the seller. The client's own
 * offer lists go through sortOffersByNet.
 */
import { describe, expect, it } from 'vitest';
import { formatOrderParams } from '../marketplace/helpers/seaport/format-order-params';
import { SEAPORT_ADDRESS } from '../seaport/constants';
import { formatOrder } from '../seaport/format-order';
import { WETH9 } from '../token/constants';
import { CurrencyAmount } from '../utils/currency-amount';
import { offerNetPerUnit, sortOffersByNet } from './shape-check';
import type { LootexOrder } from './types';

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const fee = '0x3000000000000000000000000000000000000003' as const;

const offer = (
  hash: string,
  price: string,
  feePercent: number,
): LootexOrder => {
  const input = formatOrderParams({
    tokenAddress: '0x0721000000000000000000000000000000000721',
    tokenId: '7',
    tokenType: 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(WETH9[chainId], price),
    quantity: 1,
    duration: new Date(Date.now() + 3600_000),
    orderType: 'OFFER',
    fees: feePercent ? [{ percentage: feePercent, recipient: fee }] : [],
    accountAddress: maker,
  });
  return {
    hash,
    chainId,
    exchangeAddress: SEAPORT_ADDRESS,
    category: 'offer',
    offerer: maker,
    perPrice: Number(price),
    seaportOrder: {
      parameters: formatOrder({ ...input, offerer: maker, counter: '0' }),
      signature: '0x',
    },
  } as unknown as LootexOrder;
};

describe('offers sort by net to the seller (decision 6)', () => {
  it('a higher gross offer that carries more fee ranks below a lower gross one that nets more', () => {
    const grossHigh = offer('0xa', '1', 50); // nets 0.5
    const grossLow = offer('0xb', '0.9', 0); // nets 0.9
    expect(offerNetPerUnit(grossHigh)).toBeLessThan(
      offerNetPerUnit(grossLow) as bigint,
    );
    expect(sortOffersByNet([grossHigh, grossLow]).map((o) => o.hash)).toEqual([
      '0xb',
      '0xa',
    ]);
  });

  it('orders whose net can not be computed are kept, after the ranked ones, in their order', () => {
    const good = offer('0xa', '1', 0);
    const broken = {
      ...offer('0xc', '2', 0),
      seaportOrder: undefined,
    } as unknown as LootexOrder;
    const broken2 = {
      ...offer('0xd', '3', 0),
      seaportOrder: undefined,
    } as unknown as LootexOrder;
    expect(sortOffersByNet([broken, good, broken2]).map((o) => o.hash)).toEqual(
      ['0xa', '0xc', '0xd'],
    );
  });

  it('equal nets keep the order-book order (stable)', () => {
    const a = offer('0xa', '1', 0);
    const b = offer('0xb', '1', 0);
    expect(sortOffersByNet([b, a]).map((o) => o.hash)).toEqual(['0xb', '0xa']);
  });
});
