import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { formatOrderParams } from '../marketplace/helpers/seaport/format-order-params';
import type { CreateOrderType, FeeConfig } from '../marketplace/types';
import { formatOrder } from '../seaport/format-order';
import { NATIVE, WETH9 } from '../token/constants';
import { CurrencyAmount } from '../utils/currency-amount';
import { type ShapeOrder, checkOrderShape } from './order-shape';
import { getFulfillerSummary } from './shape-check';
import type { LootexOrder } from './types';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('order-shape.ts and fee-percent.ts are each one file in two places', () => {
  it.each(['order-shape.ts', 'fee-percent.ts'])(
    'the client copy of %s is byte-identical to the server original',
    (file) => {
      const client = readFileSync(path.join(here, file), 'utf8');
      const server = readFileSync(
        path.join(here, '../../../../server/src/core/order-shape', file),
        'utf8',
      );
      expect(client).toBe(server);
    },
  );
});

const chainId = 1868;
const maker = '0x1000000000000000000000000000000000000001' as const;
const market = '0x3000000000000000000000000000000000000003' as const;
const creator = '0x6000000000000000000000000000000000000006' as const;
const nft = '0x0721000000000000000000000000000000000721' as const;

/** A small deterministic PRNG, so a failure can be replayed. */
const random = (() => {
  let seed = 20261207;
  return (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
})();

const prices = ['0.000000000000000001', '0.0001', '0.003', '0.01', '1', '1234.5678', '0.333333333333333333'];
const percents = [0, 0.1, 0.29, 0.5, 0.57, 1, 2, 2.5, 5, 7.77, 10];

/** Exactly what the sell / make-offer modals hand the SDK, through the SDK's own builders. */
const build = (orderType: CreateOrderType, native: boolean) => {
  const currency = native ? NATIVE[chainId] : WETH9[chainId];
  const tokenType = random(2) === 0 ? 'ERC721' : 'ERC1155';
  const quantity = tokenType === 'ERC721' && orderType !== 'COLLECTION_OFFER' ? 1 : 1 + random(20);
  const fees: FeeConfig[] = [
    { percentage: percents[random(percents.length)], recipient: market },
    { percentage: percents[random(percents.length)], recipient: creator },
  ].filter((fee) => fee.percentage > 0);
  const input = formatOrderParams({
    tokenAddress: nft,
    tokenId: orderType === 'COLLECTION_OFFER' ? '0' : String(1 + random(1000)),
    tokenType,
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, prices[random(prices.length)]),
    quantity,
    duration: new Date(Date.now() + 120 * 24 * 3600 * 1000),
    orderType,
    fees,
    accountAddress: maker,
  });
  const components = formatOrder({ ...input, offerer: maker, counter: '0' });
  return { components, fees };
};

describe('every order the client builds passes the validator the server applies', () => {
  const cases: [CreateOrderType, boolean][] = [
    ['LISTING', true],
    ['LISTING', false],
    ['OFFER', false],
    ['COLLECTION_OFFER', false],
  ];

  it.each(cases)('%s (native: %s), 300 random prices, quantities and fees', (orderType, native) => {
    for (let i = 0; i < 300; i++) {
      const { components, fees } = build(orderType, native);
      const total = (components.consideration as { startAmount: string }[]).length;
      const result = checkOrderShape(components as unknown as ShapeOrder, {
        now: Date.now() / 1000,
        currencies: [zeroAddress, WETH9[chainId].address.toLowerCase()],
        fees: {
          marketplace: fees.find((f) => f.recipient === market)
            ? { recipient: market, percent: fees.find((f) => f.recipient === market)?.percentage ?? 0 }
            : null,
          creator: () =>
            fees.find((f) => f.recipient === creator)
              ? { recipient: creator, percent: fees.find((f) => f.recipient === creator)?.percentage ?? 0 }
              : null,
        },
      });
      if (!result.ok) {
        throw new Error(`${orderType} #${i} (${total} items) rejected: ${result.reason}\n${JSON.stringify(components)}`);
      }
      expect(result.shape.kind).toBe(
        orderType === 'LISTING' ? 'listing' : orderType === 'OFFER' ? 'offer' : 'collection-offer',
      );
    }
  });

  it('what the purchase modal shows is what Seaport takes: the listing total, all of it in one currency', () => {
    const { components } = build('LISTING', true);
    const order = {
      hash: `0x${'11'.repeat(32)}`,
      chainId,
      category: 'listing',
      offerer: maker,
      seaportOrder: { parameters: components, signature: '0x' },
    } as unknown as LootexOrder;
    const summary = getFulfillerSummary(order);
    const sum = components.consideration.reduce((s, c) => s + BigInt(c.startAmount), 0n);
    expect(summary.pays).toBe(sum);
    expect(summary.receives).toBe(0n);
    expect(summary.currency.address).toBe(zeroAddress);
  });

  it('what the accept-offer modal shows: the offer minus the fees the order itself carries', () => {
    const { components } = build('OFFER', false);
    const order = {
      hash: `0x${'11'.repeat(32)}`,
      chainId,
      category: 'offer',
      offerer: maker,
      unitsToFill: 1n,
      seaportOrder: { parameters: components, signature: '0x' },
    } as unknown as LootexOrder;
    const summary = getFulfillerSummary(order);
    const quantity = BigInt(components.consideration[0].startAmount);
    const offered = BigInt(components.offer[0].startAmount);
    const fees = components.consideration.slice(1).reduce((s, c) => s + BigInt(c.startAmount), 0n);
    expect(summary.receives).toBe(offered / quantity);
    expect(summary.pays).toBe(fees / quantity);
    expect(summary.receives).toBeGreaterThanOrEqual(summary.pays);
  });
});
