/**
 * Review 3, T6 / T8 / B6: fee recipients that coincide with the maker or with
 * each other, zero fees, a fee changed between signing and posting, and
 * canonical counter / salt. The builder below follows the client's
 * (apps/client/src/sdk/marketplace/helpers/seaport/fees.ts +
 * format-order-params.ts): no fee item to the maker, one item per recipient
 * (the sum of its fees, each rounded on its own), zero amounts left out,
 * items sorted by itemType then amount, descending.
 */
import * as fc from 'fast-check';
import {
  CheckedShape,
  ShapeContext,
  ShapeOrder,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  checkOrderShape,
  feeDue,
  fulfillerAmountsFor,
} from './order-shape';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const ALICE = addr(0xa11ce);
const BOB = addr(0xb0b);
const MARKET = addr(0xfee);
const CREATOR = addr(0xc0de);
const NFT = addr(0x721);
const WETH = addr(0x4200);
const NOW = 1_800_000_000;
const E = 10n ** 18n;

type Fee = { recipient: string; percent: string };

const ctxFor = (market: Fee | null, creator: Fee | null): ShapeContext => ({
  now: NOW,
  currencies: [ZERO_ADDRESS, WETH],
  fees: {
    marketplace: market,
    creator: (contract) => (contract === NFT ? creator : null),
  },
});

const amount = (a: bigint) => ({ startAmount: a.toString(), endAmount: a.toString() });

/** The client's fee items: none to the maker, merged per recipient, zero left out. */
const feeItemsLikeClient = (fees: Fee[], maker: string, total: bigint, quantity: bigint) => {
  const merged = new Map<string, bigint>();
  for (const fee of fees) {
    const recipient = fee.recipient.toLowerCase();
    if (recipient === maker.toLowerCase()) continue;
    merged.set(recipient, (merged.get(recipient) ?? 0n) + feeDue(total, quantity, fee.percent));
  }
  return [...merged].filter(([, a]) => a > 0n).map(([recipient, a]) => ({ recipient, amount: a }));
};

const sortLikeClient = <T extends { itemType: number; startAmount: string }>(items: T[]): T[] =>
  [...items].sort((a, b) =>
    a.itemType !== b.itemType
      ? b.itemType - a.itemType
      : BigInt(b.startAmount) > BigInt(a.startAmount)
        ? 1
        : BigInt(b.startAmount) < BigInt(a.startAmount)
          ? -1
          : 0,
  );

const base = (maker: string) => ({
  offerer: maker,
  zone: ZERO_ADDRESS,
  zoneHash: ZERO_BYTES32,
  conduitKey: ZERO_BYTES32,
  orderType: 1,
  startTime: String(NOW - 10),
  endTime: String(NOW + 86_400),
  counter: '0',
  salt: `0x${'ab'.repeat(32)}`,
});

const build = (
  kind: 'listing' | 'offer' | 'collection-offer',
  maker: string,
  fees: Fee[],
  unit = E / 100n,
  quantity = 1n,
): ShapeOrder => {
  const total = unit * quantity;
  const feeItems = feeItemsLikeClient(fees, maker, total, quantity);
  if (kind === 'listing') {
    const rest = total - feeItems.reduce((s, f) => s + f.amount, 0n);
    const consideration = sortLikeClient([
      { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(rest), recipient: maker },
      ...feeItems.map((f) => ({ itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(f.amount), recipient: f.recipient })),
    ]);
    return {
      ...base(maker),
      offer: [{ itemType: quantity > 1n ? 3 : 2, token: NFT, identifierOrCriteria: '7', ...amount(quantity) }],
      consideration,
      totalOriginalConsiderationItems: consideration.length,
    };
  }
  const collection = kind === 'collection-offer';
  const consideration = sortLikeClient([
    {
      itemType: (quantity > 1n ? 3 : 2) + (collection ? 2 : 0),
      token: NFT,
      identifierOrCriteria: collection ? '0' : '7',
      ...amount(quantity),
      recipient: maker,
    },
    ...feeItems.map((f) => ({ itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(f.amount), recipient: f.recipient })),
  ]);
  return {
    ...base(maker),
    offer: [{ itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(total) }],
    consideration,
    totalOriginalConsiderationItems: consideration.length,
  };
};

const check = (order: ShapeOrder, c: ShapeContext) => checkOrderShape(order, c);
const ok = (order: ShapeOrder, c: ShapeContext): CheckedShape => {
  const result = check(order, c);
  if (result.ok === false) throw new Error(`rejected: ${(result as { reason: string }).reason}`);
  return (result as { shape: CheckedShape }).shape;
};
const reason = (order: ShapeOrder, c: ShapeContext) => {
  const result = check(order, c);
  return result.ok ? 'accepted' : (result as { reason: string }).reason;
};

const market = (percent = '2.5', recipient = MARKET): Fee => ({ recipient, percent });
const creator = (percent = '5', recipient = CREATOR): Fee => ({ recipient, percent });

describe('T6: a maker who is also a fee recipient', () => {
  it.each(['offer', 'collection-offer'] as const)(
    'the creator-fee recipient makes an %s on its own collection (no fee to itself)',
    (kind) => {
      const fees = [market(), creator('5', ALICE)];
      const shape = ok(build(kind, ALICE, fees), ctxFor(fees[0], fees[1]));
      expect(shape.feeItems).toEqual([{ recipient: MARKET, amount: feeDue(E / 100n, 1n, '2.5') }]);
    },
  );

  it.each(['offer', 'collection-offer'] as const)('the marketplace fee recipient makes an %s', (kind) => {
    const fees = [market('2.5', ALICE), creator()];
    const shape = ok(build(kind, ALICE, fees), ctxFor(fees[0], fees[1]));
    expect(shape.feeItems.map((f) => f.recipient)).toEqual([CREATOR]);
  });

  it('a maker who receives both fees makes an offer with no fee item at all', () => {
    const fees = [market('2.5', ALICE), creator('5', ALICE)];
    const order = build('offer', ALICE, fees);
    expect((order.consideration as unknown[]).length).toBe(1);
    expect(ok(order, ctxFor(fees[0], fees[1])).fulfillerPays).toBe(0n);
  });

  it('an offer that pays its own maker a "fee" is still refused', () => {
    const fees = [market('2.5', ALICE), creator()];
    const order = build('offer', ALICE, fees);
    const selfPaid = JSON.parse(JSON.stringify(order));
    const fee = feeDue(E / 100n, 1n, '2.5');
    selfPaid.consideration.push({ itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(fee), recipient: ALICE });
    selfPaid.totalOriginalConsiderationItems = selfPaid.consideration.length;
    expect(reason(selfPaid, ctxFor(fees[0], fees[1]))).toMatch(/no fee to its own maker/);
  });

  it.each([
    ['the creator-fee recipient', [market(), creator('5', ALICE)]],
    ['the marketplace fee recipient', [market('2.5', ALICE), creator()]],
    ['both fee recipients', [market('2.5', ALICE), creator('5', ALICE)]],
  ])('%s lists: its own share stays in its proceeds', (_name, fees) => {
    const order = build('listing', ALICE, fees as Fee[], E / 1000n, 10n);
    const shape = ok(order, ctxFor((fees as Fee[])[0], (fees as Fee[])[1]));
    expect(shape.fulfillerPays).toBe(E / 100n);
    expect(shape.feeItems.every((f) => f.recipient !== ALICE)).toBe(true);
  });

  it('a listing by a fee recipient that still carries a fee item to itself is accepted (its own money; older clients built it)', () => {
    const fees = [market(), creator('5', ALICE)];
    const total = E / 100n;
    const own = feeDue(total, 1n, '5');
    const marketFee = feeDue(total, 1n, '2.5');
    const consideration = sortLikeClient([
      { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(total - own - marketFee), recipient: ALICE },
      { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(marketFee), recipient: MARKET },
      { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(own), recipient: ALICE },
    ]);
    const order = { ...build('listing', ALICE, fees), consideration, totalOriginalConsiderationItems: 3 };
    expect(ok(order, ctxFor(fees[0], fees[1])).fulfillerPays).toBe(total);
  });
});

describe('T6: one address receives both fees', () => {
  const fees = [market('2.5', BOB), creator('5', BOB)];
  const c = ctxFor(fees[0], fees[1]);

  it.each(['listing', 'offer', 'collection-offer'] as const)('%s: one merged item of both fees', (kind) => {
    const order = build(kind, ALICE, fees);
    const shape = ok(order, c);
    expect(shape.feeItems).toEqual([
      { recipient: BOB, amount: feeDue(E / 100n, 1n, '2.5') + feeDue(E / 100n, 1n, '5') },
    ]);
  });

  it('two separate items of the same sum are accepted as well (the check is on the sum)', () => {
    const order = JSON.parse(JSON.stringify(build('offer', ALICE, fees)));
    const one = feeDue(E / 100n, 1n, '2.5');
    const two = feeDue(E / 100n, 1n, '5');
    order.consideration.splice(1, 1,
      { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(two), recipient: BOB },
      { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(one), recipient: BOB });
    order.totalOriginalConsiderationItems = 3;
    expect(ok(order, c).fulfillerPays).toBe(one + two);
  });

  it('the due sum is each fee rounded on its own, not the summed percentage rounded once', () => {
    // 39 wei: 2.5 % → 0, 5 % → 1 (each rounded down), but 7.5 % → 2
    const unit = 39n;
    const separate = feeDue(unit, 1n, '2.5') + feeDue(unit, 1n, '5');
    const once = feeDue(unit, 1n, '7.5');
    expect(separate).not.toBe(once);
    const good = build('offer', ALICE, fees, unit);
    expect(ok(good, c).fulfillerPays).toBe(separate);
  });
});

describe('B6: zero fees and the fee-changed error', () => {
  it('zero percentages need no fee item', () => {
    const fees = [market('0'), creator('0')];
    const order = build('offer', ALICE, fees);
    expect((order.consideration as unknown[]).length).toBe(1);
    expect(ok(order, ctxFor(fees[0], fees[1])).feeItems).toEqual([]);
  });

  it('a creator fee raised after signing: "fee-changed", naming the fee and the new percentage', () => {
    const signed = build('offer', ALICE, [market(), creator('2.5')]);
    const why = reason(signed, ctxFor(market(), creator('5')));
    expect(why).toMatch(/^fee-changed: collection creator fee 5 % is now due to/);
    expect(why).toMatch(/less than its fee/);
    expect(why).toMatch(/sign again$/);
  });

  it('a fee recipient changed after signing: "fee-changed"', () => {
    const signed = build('listing', ALICE, [market(), creator()]);
    expect(reason(signed, ctxFor(market(), creator('5', BOB)))).toMatch(
      /^fee-changed: .*neither the maker nor a fee recipient now; sign again$/,
    );
  });

  it('a fee lowered after signing: "fee-changed", more than its fee', () => {
    const signed = build('offer', ALICE, [market(), creator('5')]);
    expect(reason(signed, ctxFor(market(), creator('1')))).toMatch(/^fee-changed: .*more than its fee/);
  });

  it.each(['1e-7', '-0', '2.555', '101', 'NaN'])(
    'a misconfigured fee percentage (%s) refuses every order (fee-policy), never a float guess',
    (percent) => {
      const order = build('listing', ALICE, []);
      const result = check(order, ctxFor(null, { recipient: CREATOR, percent }));
      expect(result.ok).toBe(false);
      expect((result as { rule: string }).rule).toBe('fee-policy');
      expect((result as { reason: string }).reason).toMatch(/misconfigured/);
    },
  );

  it('feeDue refuses what parseFeePercent refuses', () => {
    expect(() => feeDue(E, 1n, '1e-7')).toThrow();
    expect(() => feeDue(E, 1n, 0.1 + 0.2)).toThrow();
    expect(feeDue(E, 1n, '2.50')).toBe(feeDue(E, 1n, 2.5));
  });
});

describe('property: every combination of coinciding recipients the client builds is accepted, partial fills exact', () => {
  const who = fc.constantFrom(ALICE, BOB, MARKET, CREATOR);
  const percent = fc.integer({ min: 0, max: 1000 }).map((bps) => {
    const whole = Math.floor(bps / 100);
    const frac = String(bps % 100).padStart(2, '0').replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : `${whole}`;
  });
  it('accepted, no fee to the maker, each recipient paid exactly its due', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<('listing' | 'offer' | 'collection-offer')[]>('listing', 'offer', 'collection-offer'),
        who,
        fc.option(fc.record({ recipient: who, percent })),
        fc.option(fc.record({ recipient: who, percent })),
        fc.bigInt({ min: 1n, max: 10n ** 24n }),
        fc.bigInt({ min: 1n, max: 50n }),
        (kind, maker, m, cr, unit, quantity) => {
          const fees = [m, cr].filter((f): f is Fee => f !== null);
          const order = build(kind, maker, fees, unit, quantity);
          const shape = ok(order, ctxFor(m, cr));
          expect(shape.feeItems.some((f) => f.recipient === maker)).toBe(false);
          const due = new Map<string, bigint>();
          for (const f of fees) {
            if (f.recipient === maker) continue;
            due.set(f.recipient, (due.get(f.recipient) ?? 0n) + feeDue(unit * quantity, quantity, f.percent));
          }
          for (const f of shape.feeItems) expect(f.amount).toBe(due.get(f.recipient));
          for (let k = 1n; k <= quantity; k++) {
            const { pays, receives } = fulfillerAmountsFor(shape, k);
            expect(pays * quantity).toBe(shape.fulfillerPays * k);
            expect(receives * quantity).toBe(shape.fulfillerReceives * k);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('T8: counter and salt are canonical', () => {
  const order = build('listing', ALICE, []);
  const c = ctxFor(null, null);
  const withField = (field: 'counter' | 'salt', value: unknown) => ({ ...order, [field]: value });

  it.each(['0', '7', (2n ** 256n - 1n).toString()])('counter %s is accepted', (v) => {
    expect(check(withField('counter', v), c).ok).toBe(true);
  });
  it.each(['-0', '+0', '00', '01', '1e3', ' 1', '1 ', '0x1', '', (2n ** 256n).toString(), null, -1, 1.5])(
    'counter %p is refused',
    (v) => {
      const result = check(withField('counter', v), c);
      expect(result.ok).toBe(false);
      expect((result as { rule: string }).rule).toBe('uint256');
    },
  );
  it.each([`0x${'0'.repeat(64)}`, `0x${'Ab'.repeat(32)}`, '123', '0'])('salt %s is accepted', (v) => {
    expect(check(withField('salt', v), c).ok).toBe(true);
  });
  it.each(['-0', '+1', '0x12', `0x${'0'.repeat(65)}`, `0x${'g'.repeat(64)}`, '01', '', null])(
    'salt %p is refused',
    (v) => {
      expect(check(withField('salt', v), c).ok).toBe(false);
    },
  );
  it('property: any non-canonical decimal spelling of a counter is refused', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 2n ** 64n }), fc.constantFrom('-', '+', '0', ' '), (n, prefix) => {
        expect(check(withField('counter', `${prefix}${n}`), c).ok).toBe(false);
      }),
    );
  });
});
