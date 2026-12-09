/**
 * Review 3, T6 / B6: the client builds no fee item to the maker, one item per
 * recipient (the sum of its fees, each rounded on its own), nothing for a
 * zero fee — and every such order passes the validator the server applies
 * with the same fee configuration. Seeded generator loop (no fast-check in
 * the client): a failure prints its case and replays.
 */
import { zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  type ShapeOrder,
  checkOrderShape,
  feeDue,
} from '../../../order/order-shape';
import { formatOrder } from '../../../seaport/format-order';
import { NATIVE, WETH9 } from '../../../token/constants';
import { CurrencyAmount } from '../../../utils/currency-amount';
import type { CreateOrderType, FeeConfig } from '../../types';
import { formatFeeConsiderations } from './fees';
import { formatOrderParams } from './format-order-params';

const chainId = 1868;
const ALICE = '0x1000000000000000000000000000000000000001' as const;
const BOB = '0x2000000000000000000000000000000000000002' as const;
const MARKET = '0x3000000000000000000000000000000000000003' as const;
const CREATOR = '0x6000000000000000000000000000000000000006' as const;
const NFT = '0x0721000000000000000000000000000000000721' as const;

const random = (() => {
  let seed = 20261208;
  return (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
})();

const build = (
  orderType: CreateOrderType,
  maker: `0x${string}`,
  fees: FeeConfig[],
  unit = '0.01',
  quantity = 1,
  native = false,
) => {
  const currency = native ? NATIVE[chainId] : WETH9[chainId];
  const input = formatOrderParams({
    tokenAddress: NFT,
    tokenId: orderType === 'COLLECTION_OFFER' ? '0' : '7',
    tokenType: quantity > 1 ? 'ERC1155' : 'ERC721',
    unitPrice: CurrencyAmount.fromFormattedAmount(currency, unit),
    quantity,
    duration: new Date(Date.now() + 24 * 3600 * 1000),
    orderType,
    fees,
    accountAddress: maker,
  });
  return formatOrder({ ...input, offerer: maker, counter: '0' });
};

const ctx = (
  market: FeeConfig | undefined,
  creator: FeeConfig | undefined,
) => ({
  now: Date.now() / 1000,
  currencies: [zeroAddress, WETH9[chainId].address.toLowerCase()],
  fees: {
    marketplace: market
      ? { recipient: market.recipient, percent: market.percentage }
      : null,
    creator: () =>
      creator
        ? { recipient: creator.recipient, percent: creator.percentage }
        : null,
  },
});

const recipients = (order: ReturnType<typeof build>) =>
  order.consideration.map((item) => item.recipient.toLowerCase());

describe('fee items when the maker is a fee recipient (T6)', () => {
  it.each(['OFFER', 'COLLECTION_OFFER'] as const)(
    'the creator-fee recipient makes a %s on its own collection: no item to itself, accepted by the server rules',
    (orderType) => {
      const fees = [
        { percentage: 2.5, recipient: MARKET },
        { percentage: 5, recipient: ALICE },
      ];
      const order = build(orderType, ALICE, fees);
      expect(recipients(order)).toEqual([ALICE, MARKET.toLowerCase()]);
      const result = checkOrderShape(
        order as unknown as ShapeOrder,
        ctx(fees[0], fees[1]),
      );
      expect(result.ok ? 'accepted' : result.reason).toBe('accepted');
    },
  );

  it('the marketplace fee recipient lists: its share stays in its proceeds', () => {
    const fees = [
      { percentage: 2.5, recipient: ALICE },
      { percentage: 5, recipient: CREATOR },
    ];
    const order = build('LISTING', ALICE, fees, '1');
    expect(recipients(order)).toEqual([ALICE, CREATOR.toLowerCase()]);
    const proceeds = BigInt(order.consideration[0].startAmount);
    expect(proceeds).toBe(10n ** 18n - feeDue(10n ** 18n, 1n, 5));
    const result = checkOrderShape(
      order as unknown as ShapeOrder,
      ctx(fees[0], fees[1]),
    );
    expect(result.ok ? 'accepted' : result.reason).toBe('accepted');
  });

  it('one address due both fees: one merged item, each fee rounded on its own', () => {
    const items = formatFeeConsiderations({
      fees: [
        { percentage: 2.5, recipient: BOB },
        { percentage: 5, recipient: BOB },
      ],
      totalPrice: CurrencyAmount.fromRawAmount(WETH9[chainId], 39n),
      maker: ALICE,
    });
    expect(items).toHaveLength(1);
    expect(items[0].amount).toBe(
      (feeDue(39n, 1n, 2.5) + feeDue(39n, 1n, 5)).toString(),
    );
  });

  it('a zero fee and a fee to the maker build nothing', () => {
    expect(
      formatFeeConsiderations({
        fees: [
          { percentage: 0, recipient: BOB },
          { percentage: 5, recipient: ALICE },
        ],
        totalPrice: CurrencyAmount.fromRawAmount(WETH9[chainId], 10n ** 18n),
        maker: ALICE.toUpperCase().replace('0X', '0x') as `0x${string}`,
      }),
    ).toEqual([]);
  });

  it('a percentage the parser refuses (1e-7) throws instead of being guessed', () => {
    expect(() =>
      formatFeeConsiderations({
        fees: [{ percentage: 1e-7, recipient: BOB }],
        totalPrice: CurrencyAmount.fromRawAmount(WETH9[chainId], 10n ** 18n),
        maker: ALICE,
      }),
    ).toThrow(/fee percentage/);
  });

  it('fees that take the whole price of a listing are refused when building', () => {
    expect(() =>
      build('LISTING', ALICE, [
        { percentage: 60, recipient: MARKET },
        { percentage: 40, recipient: CREATOR },
      ]),
    ).toThrow(/fees/);
  });
});

describe('property (seeded): every combination of coinciding recipients passes the server rules', () => {
  const who: `0x${string}`[] = [ALICE, BOB, MARKET, CREATOR];
  const percents = [0, 0.01, 0.1, 0.29, 0.5, 1, 2.5, 5, 7.77, 10];
  const units = [
    '0.000000000000000001',
    '0.000000000000000039',
    '0.003',
    '0.01',
    '1',
    '1234.5678',
  ];
  const types: CreateOrderType[] = ['LISTING', 'OFFER', 'COLLECTION_OFFER'];

  it('600 random orders', () => {
    for (let i = 0; i < 600; i++) {
      const orderType = types[random(types.length)];
      const maker = who[random(who.length)];
      const market: FeeConfig | undefined =
        random(4) === 0
          ? undefined
          : {
              percentage: percents[random(percents.length)],
              recipient: who[random(who.length)],
            };
      const creator: FeeConfig | undefined =
        random(4) === 0
          ? undefined
          : {
              percentage: percents[random(percents.length)],
              recipient: who[random(who.length)],
            };
      const fees = [market, creator].filter((f): f is FeeConfig => !!f);
      const quantity = 1 + random(12);
      const native = orderType === 'LISTING' && random(2) === 0;
      const label = JSON.stringify({
        i,
        orderType,
        maker,
        fees,
        quantity,
        native,
      });
      let order: ReturnType<typeof build>;
      try {
        order = build(
          orderType,
          maker,
          fees,
          units[random(units.length)],
          quantity,
          native,
        );
      } catch (error) {
        // only a listing whose fees take all of a 1-wei price may be refused
        expect((error as Error).message, label).toMatch(/fees/);
        continue;
      }
      const result = checkOrderShape(
        order as unknown as ShapeOrder,
        ctx(market, creator),
      );
      expect(result.ok ? 'accepted' : result.reason, label).toBe('accepted');
      const toMaker = order.consideration.filter(
        (c) => c.recipient.toLowerCase() === maker.toLowerCase(),
      );
      // the maker is paid once in a listing, never in an offer's fee items
      expect(toMaker.length, label).toBe(1);
      const feeRecipients = recipients(order).filter(
        (r) => r !== maker.toLowerCase(),
      );
      expect(new Set(feeRecipients).size, label).toBe(feeRecipients.length);
    }
  });
});
