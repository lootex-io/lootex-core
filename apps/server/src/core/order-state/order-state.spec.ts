import {
  ALL_ORDER_STATES,
  ChainFacts,
  OrderState,
  canTransition,
  decideOpenState,
  flagsOf,
  isFullyFilled,
  remainingAmount,
  sourcesOf,
} from './order-state';

declare const describe: any, it: any, expect: any;

const { ACTIVE, UNFUNDED, EXPIRED, DISABLED, INVALIDATED, FILLED, CANCELLED } =
  OrderState;

describe('order statechart', () => {
  it('is exactly this table', () => {
    const allowed: Record<OrderState, OrderState[]> = {
      [ACTIVE]: [UNFUNDED, EXPIRED, DISABLED, INVALIDATED, FILLED, CANCELLED],
      [UNFUNDED]: [ACTIVE, EXPIRED, DISABLED, INVALIDATED, FILLED, CANCELLED],
      [EXPIRED]: [FILLED, CANCELLED],
      [DISABLED]: [FILLED, CANCELLED],
      [INVALIDATED]: [FILLED, CANCELLED],
      [FILLED]: [],
      [CANCELLED]: [],
    };
    for (const from of ALL_ORDER_STATES) {
      for (const to of ALL_ORDER_STATES) {
        expect([from, to, canTransition(from, to)]).toEqual([
          from,
          to,
          allowed[from].includes(to),
        ]);
      }
    }
  });

  // S1 / P1 / P2: whatever arrives, in whatever order, with whatever repeats
  it('never re-opens a closed order and never changes a final one', () => {
    let seed = 12345;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let run = 0; run < 2000; run++) {
      let state = ACTIVE;
      let wasClosed = false;
      let final: OrderState = null;
      for (let step = 0; step < 12; step++) {
        const to = ALL_ORDER_STATES[random(ALL_ORDER_STATES.length)];
        if (canTransition(state, to)) {
          state = to;
        }
        if (final) {
          expect(state).toBe(final);
        }
        if (wasClosed) {
          expect([ACTIVE, UNFUNDED]).not.toContain(state);
        }
        wasClosed = wasClosed || ![ACTIVE, UNFUNDED].includes(state);
        if (state === FILLED || state === CANCELLED) {
          final = state;
        }
      }
    }
  });

  it('sourcesOf is the inverse of canTransition, flags follow the state', () => {
    expect(sourcesOf(ACTIVE)).toEqual([UNFUNDED]);
    expect(sourcesOf(DISABLED).sort()).toEqual([ACTIVE, UNFUNDED].sort());
    expect(sourcesOf(FILLED).sort()).toEqual(
      [ACTIVE, UNFUNDED, EXPIRED, DISABLED, INVALIDATED].sort(),
    );
    for (const state of ALL_ORDER_STATES) {
      expect(flagsOf(state)).toEqual({
        isFillable: state === ACTIVE,
        isCancelled: state === CANCELLED,
        isExpired: state === EXPIRED,
      });
    }
  });
});

describe('remaining quantity (S4)', () => {
  const status = (totalFilled: string, totalSize: string) => ({
    isValidated: true,
    isCancelled: false,
    totalFilled,
    totalSize,
  });

  it('is start - floor(start * filled / size), within [0, start]', () => {
    expect(remainingAmount('10', status('0', '0'))).toBe('10');
    expect(remainingAmount('10', status('3', '10'))).toBe('7');
    expect(remainingAmount('10', status('10', '10'))).toBe('0');
    expect(remainingAmount('2', status('1', '2'))).toBe('1');
    // more filled than size can not make it negative
    expect(remainingAmount('10', status('20', '10'))).toBe('0');
    // amounts beyond 2^53
    expect(
      remainingAmount('1000000000000000000000', status('1', '4')),
    ).toBe('750000000000000000000');
  });

  it('never increases as fills accumulate', () => {
    for (const start of [1, 2, 7, 10, 1000]) {
      let previous = start;
      for (let filled = 0; filled <= start; filled++) {
        const remaining = +remainingAmount(
          `${start}`,
          status(`${filled}`, `${start}`),
        );
        expect(remaining).toBeLessThanOrEqual(previous);
        expect(remaining).toBeGreaterThanOrEqual(0);
        previous = remaining;
      }
    }
  });

  // C7: a zero-amount item must not make a partial fill look complete
  it('full fill is decided by Seaport figures, not by an item reaching 0', () => {
    expect(remainingAmount('0', status('1', '2'))).toBe('0');
    expect(isFullyFilled(status('1', '2'))).toBe(false);
    expect(isFullyFilled(status('2', '2'))).toBe(true);
    expect(isFullyFilled(status('0', '0'))).toBe(false);
  });
});

describe('decideOpenState', () => {
  const order = { endTime: 2000, counter: '0' };
  const facts = (overrides: Partial<ChainFacts> = {}): ChainFacts => ({
    status: {
      isValidated: false,
      isCancelled: false,
      totalFilled: '0',
      totalSize: '0',
    },
    counter: '0',
    now: 1000,
    offerItems: [
      { itemType: 2, startAmount: '1', ownsToken: true, approved: true },
    ],
    ...overrides,
  });
  const erc1155 = (balance: string, approved = true) => [
    { itemType: 3, startAmount: '2', balance, approved },
  ];

  it('active when everything holds', () => {
    expect(decideOpenState(order, facts())).toBe(ACTIVE);
  });

  it('chain facts first: filled, cancelled, counter bumped, expired', () => {
    const filled = { ...facts().status, totalFilled: '1', totalSize: '1' };
    expect(
      decideOpenState(order, facts({ status: { ...filled, isCancelled: true } })),
    ).toBe(FILLED); // decision 6
    expect(
      decideOpenState(
        order,
        facts({ status: { ...facts().status, isCancelled: true } }),
      ),
    ).toBe(CANCELLED);
    expect(decideOpenState(order, facts({ counter: '1' }))).toBe(CANCELLED);
    expect(decideOpenState(order, facts({ now: 2000 }))).toBe(EXPIRED);
  });

  it('an ERC-721 listing whose maker lost the token is invalidated (decision 2)', () => {
    expect(
      decideOpenState(
        order,
        facts({
          offerItems: [
            { itemType: 2, startAmount: '1', ownsToken: false, approved: true },
          ],
        }),
      ),
    ).toBe(INVALIDATED);
  });

  it('too few ERC-1155 units or a missing approval is unfunded, not final (decision 9)', () => {
    expect(decideOpenState(order, facts({ offerItems: erc1155('1') }))).toBe(
      UNFUNDED,
    );
    expect(decideOpenState(order, facts({ offerItems: erc1155('2') }))).toBe(
      ACTIVE,
    );
    expect(
      decideOpenState(order, facts({ offerItems: erc1155('2', false) })),
    ).toBe(UNFUNDED);
  });

  // F1b / F7: the balance is compared with what Seaport says is left
  it('after a partial fill the maker only needs the remaining units', () => {
    const half = { ...facts().status, totalFilled: '1', totalSize: '2' };
    expect(
      decideOpenState(order, facts({ status: half, offerItems: erc1155('1') })),
    ).toBe(ACTIVE);
    expect(
      decideOpenState(order, facts({ status: half, offerItems: erc1155('0') })),
    ).toBe(UNFUNDED);
  });

  it('an offer whose bidder lacks the currency is unfunded', () => {
    const weth = (balance: string, approved = true) => [
      { itemType: 1, startAmount: '100', balance, approved },
    ];
    expect(decideOpenState(order, facts({ offerItems: weth('99') }))).toBe(
      UNFUNDED,
    );
    expect(decideOpenState(order, facts({ offerItems: weth('100') }))).toBe(
      ACTIVE,
    );
    expect(
      decideOpenState(order, facts({ offerItems: weth('100', false) })),
    ).toBe(UNFUNDED);
  });
});
