import * as fc from 'fast-check';
import {
  ALLOWED_ORDER_TYPES,
  CheckedShape,
  MAX_CONSIDERATION_ITEMS,
  ShapeContext,
  ShapeOrder,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  checkOrderShape,
  feeDue,
  fulfillerAmountsFor,
} from './order-shape';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const MAKER = addr(0xa11ce);
const TAKER_GETS = addr(0xbad);
const MARKET = addr(0xfee);
const CREATOR = addr(0xc0de);
const NFT = addr(0x721);
const WETH = addr(0x4200);
const NOW = 1_800_000_000;
const E = 10n ** 18n;

const ctx = (over: Partial<ShapeContext> = {}): ShapeContext => ({
  now: NOW,
  currencies: [ZERO_ADDRESS, WETH],
  fees: {
    marketplace: { recipient: MARKET, percent: '2.5' },
    creator: (contract) =>
      contract === NFT ? { recipient: CREATOR, percent: 5 } : null,
  },
  ...over,
});

const base = {
  offerer: MAKER,
  zone: ZERO_ADDRESS,
  zoneHash: ZERO_BYTES32,
  conduitKey: ZERO_BYTES32,
  orderType: 1,
  startTime: String(NOW - 10),
  endTime: String(NOW + 86_400),
};

const amount = (a: bigint) => ({ startAmount: a.toString(), endAmount: a.toString() });

/**
 * The client's `sortConsiderations` (format-order-params.ts): itemType, then
 * amount, both descending. The builders below return their items in this
 * order, as the client signs them (review 2, S2: the order is now checked).
 */
const sortLikeClient = <T extends { itemType: unknown; startAmount: string }>(items: T[]): T[] =>
  [...items].sort((a, b) =>
    a.itemType !== b.itemType
      ? Number(b.itemType) - Number(a.itemType)
      : BigInt(b.startAmount) > BigInt(a.startAmount)
        ? 1
        : BigInt(b.startAmount) < BigInt(a.startAmount)
          ? -1
          : 0,
  );

/** What the sell modal builds: price for one unit, quantity, fees on the unit price. */
const listing = (unit = E / 100n, quantity = 1n, currency = ZERO_ADDRESS): ShapeOrder => {
  const total = unit * quantity;
  const market = feeDue(total, quantity, '2.5');
  const creator = feeDue(total, quantity, 5);
  const itemType = currency === ZERO_ADDRESS ? 0 : 1;
  const consideration = sortLikeClient([
    { itemType, token: currency, identifierOrCriteria: '0', ...amount(total - market - creator), recipient: MAKER },
    { itemType, token: currency, identifierOrCriteria: '0', ...amount(market), recipient: MARKET },
    { itemType, token: currency, identifierOrCriteria: '0', ...amount(creator), recipient: CREATOR },
  ]);
  return {
    ...base,
    offer: [{ itemType: quantity > 1n ? 3 : 2, token: NFT, identifierOrCriteria: '7', ...amount(quantity) }],
    consideration,
    totalOriginalConsiderationItems: consideration.length,
  };
};

/** What the make-offer modal builds. */
const offer = (unit = E / 100n, quantity = 1n, collection = false): ShapeOrder => {
  const total = unit * quantity;
  const consideration = sortLikeClient([
    {
      itemType: (quantity > 1n ? 3 : 2) + (collection ? 2 : 0),
      token: NFT,
      identifierOrCriteria: collection ? '0' : '7',
      ...amount(quantity),
      recipient: MAKER,
    },
    { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(feeDue(total, quantity, '2.5')), recipient: MARKET },
    { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(feeDue(total, quantity, 5)), recipient: CREATOR },
  ]);
  return {
    ...base,
    offer: [{ itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(total) }],
    consideration,
    totalOriginalConsiderationItems: consideration.length,
  };
};

const ok = (order: ShapeOrder, c = ctx()) => {
  const result = checkOrderShape(order, c);
  if (result.ok === false) throw new Error(`rejected: ${(result as { reason: string }).reason}`);
  return (result as { shape: CheckedShape }).shape;
};
const reason = (order: ShapeOrder, c = ctx()) => {
  const result = checkOrderShape(order, c);
  return result.ok ? 'accepted' : (result as { reason: string }).reason;
};

type Mutable = { [k: string]: any };
const edit = (order: ShapeOrder, fn: (o: Mutable) => void): ShapeOrder => {
  const copy = JSON.parse(JSON.stringify(order));
  fn(copy);
  return copy;
};

describe('order shape: what the marketplace creates is accepted', () => {
  it.each([
    ['native listing', listing()],
    ['WETH listing', listing(E / 100n, 1n, WETH)],
    ['ERC-1155 listing of 10', listing(E / 1000n, 10n)],
    ['item offer', offer()],
    ['ERC-1155 item offer of 3', offer(E / 100n, 3n)],
    ['collection offer', offer(E / 100n, 1n, true)],
  ])('%s', (_name, order) => {
    expect(ok(order).price).toBeGreaterThan(0n);
  });

  it('a listing: the buyer pays the sum of the consideration and gives no NFT', () => {
    const shape = ok(listing(E, 1n));
    expect(shape.kind).toBe('listing');
    expect(shape.fulfillerPays).toBe(E);
    expect(shape.fulfillerReceives).toBe(0n);
    expect(shape.feeItems.map((f) => f.recipient)).toEqual([CREATOR, MARKET]);
  });

  it('an offer: the acceptor receives the offer and pays the fees out of it', () => {
    const shape = ok(offer(E, 1n));
    expect(shape.kind).toBe('offer');
    expect(shape.fulfillerReceives).toBe(E);
    expect(shape.fulfillerPays).toBe((E * 75n) / 1000n);
  });

  it('without a fee policy (client side) any recipient may be paid, fees are still in the order currency', () => {
    const order = edit(listing(), (o) => (o.consideration[1].recipient = TAKER_GETS));
    expect(reason(order)).toMatch(/neither the maker nor a fee recipient/);
    expect(ok(order, ctx({ fees: undefined })).fulfillerPays).toBe(E / 100n);
  });

  it('a creator who lists its own token may receive its fee as the maker', () => {
    const order = listing();
    const c = ctx({ fees: { marketplace: null, creator: () => ({ recipient: MAKER, percent: '5' }) } });
    expect(ok(edit(order, (o) => o.consideration.splice(1, 2) && (o.totalOriginalConsiderationItems = 1)), c).feeItems).toEqual([]);
  });

  it('fulfillerAmountsFor scales exactly and refuses 0 or too many units', () => {
    const shape = ok(listing(E / 1000n, 10n));
    expect(fulfillerAmountsFor(shape, 3n).pays).toBe((E / 1000n) * 3n);
    expect(() => fulfillerAmountsFor(shape, 0n)).toThrow();
    expect(() => fulfillerAmountsFor(shape, 11n)).toThrow();
  });
});

describe('order shape: everything else is refused', () => {
  const cases: [string, ShapeOrder, RegExp][] = [
    // R1: offer that charges the acceptor more than it pays
    ['R1 extra WETH to a stranger in an offer', edit(offer(), (o) => {
      o.consideration.push({ itemType: 1, token: WETH, identifierOrCriteria: '0', startAmount: '1', endAmount: '1', recipient: TAKER_GETS });
      o.consideration.splice(2, 1);
      o.totalOriginalConsiderationItems = 3;
    }), /neither the maker nor a fee recipient/],
    ['R1 fees above the offered amount', edit(offer(), (o) => {
      o.consideration[1].startAmount = o.consideration[1].endAmount = (E).toString();
    }), /fees exceed/],
    ['R1 fee in another token', edit(offer(), (o) => (o.consideration[1].token = addr(0xdead))), /not in the offered token/],
    ['R1 native fee in an offer', edit(offer(), (o) => {
      o.consideration[1].itemType = 0;
      o.consideration[1].token = ZERO_ADDRESS;
    }), /not in the offered token/],
    ['R1 a second NFT asked for', edit(offer(), (o) => {
      o.consideration[2] = { ...o.consideration[0], identifierOrCriteria: '8' };
    }), /exactly one NFT/],
    ['R1 NFT to someone else', edit(offer(), (o) => (o.consideration[0].recipient = TAKER_GETS)), /goes to the maker/],
    ['native offer', edit(offer(), (o) => {
      o.offer[0].itemType = 0;
      o.offer[0].token = ZERO_ADDRESS;
    }), /one NFT \(listing\) or one ERC-20/],
    ['fee paid to the offer maker', edit(offer(), (o) => (o.consideration[1].recipient = MAKER)), /no fee to its own maker|neither/],
    // R2
    ['R2a NFT in a listing consideration', edit(listing(), (o) => {
      o.consideration[2] = { itemType: 2, token: NFT, identifierOrCriteria: '9', startAmount: '1', endAmount: '1', recipient: MAKER };
    }), /one currency/],
    ['R2b rising amount', edit(listing(), (o) => (o.consideration[0].endAmount = (E * 100n).toString())), /amounts must be fixed/],
    ['R2b falling amount', edit(listing(), (o) => (o.consideration[0].startAmount = (E * 100n).toString())), /amounts must be fixed/],
    ['rising NFT amount', edit(listing(E / 1000n, 10n), (o) => (o.offer[0].endAmount = '20')), /amounts must be fixed/],
    // R7
    ['R7 two currencies', edit(listing(), (o) => {
      o.consideration[1].itemType = 1;
      o.consideration[1].token = WETH;
    }), /one currency/],
    ['unsupported currency', listing(E / 100n, 1n, addr(0xbeef)), /not a supported currency/],
    ['native with a token address', edit(listing(), (o) => o.consideration.forEach((c: Mutable) => (c.token = WETH))), /zero address/],
    // R6
    ['itemType as a string', edit(listing(), (o) => (o.offer[0].itemType = '2')), /integer 0-5/],
    ['itemType 6', edit(listing(), (o) => (o.offer[0].itemType = 6)), /integer 0-5/],
    ['itemType 2.5', edit(listing(), (o) => (o.offer[0].itemType = 2.5)), /integer 0-5/],
    ['negative amount', edit(listing(), (o) => (o.consideration[0].startAmount = o.consideration[0].endAmount = '-1')), /unsigned integer/],
    ['hex amount', edit(listing(), (o) => (o.consideration[0].startAmount = o.consideration[0].endAmount = '0x10')), /unsigned integer/],
    ['unknown item field', edit(listing(), (o) => (o.offer[0].extra = 1)), /unknown field/],
    // G4 / G16 / common
    ['zero amount', edit(offer(), (o) => (o.offer[0].startAmount = o.offer[0].endAmount = '0')), /amount is zero/],
    ['zero offerer', edit(listing(), (o) => (o.offerer = ZERO_ADDRESS)), /zero address|neither|maker receives/],
    ['a zone', edit(listing(), (o) => (o.zone = TAKER_GETS)), /zone must be/],
    ['a zone hash', edit(listing(), (o) => (o.zoneHash = `0x${'1'.repeat(64)}`)), /zoneHash must be zero/],
    ['a conduit', edit(listing(), (o) => (o.conduitKey = `0x${'1'.repeat(64)}`)), /conduitKey must be zero/],
    ...[0, 2, 3, 4].map((t) => [`orderType ${t}`, edit(listing(), (o) => (o.orderType = t)), /orderType/] as [string, ShapeOrder, RegExp]),
    ['future start', edit(listing(), (o) => (o.startTime = String(NOW + 3600))), /in the future/],
    ['expired', edit(listing(), (o) => (o.endTime = String(NOW - 1))), /expired/],
    ['end before start', edit(listing(), (o) => (o.endTime = String(NOW - 20))), /not after startTime|expired/],
    ['runs for years', edit(listing(), (o) => (o.endTime = String(NOW + 5 * 366 * 86_400))), /too long/],
    ['two offer items', edit(listing(), (o) => o.offer.push(o.offer[0])), /exactly one item/],
    ['no consideration', edit(listing(), (o) => {
      o.consideration = [];
      o.totalOriginalConsiderationItems = 0;
    }), /consideration must have/],
    ['four consideration items', edit(listing(), (o) => {
      o.consideration.push(o.consideration[2]);
      o.totalOriginalConsiderationItems = 4;
    }), /consideration must have/],
    ['tips (total original smaller)', edit(listing(), (o) => (o.totalOriginalConsiderationItems = 2)), /totalOriginal/],
    ['ERC-721 offered twice', edit(listing(), (o) => (o.offer[0].startAmount = o.offer[0].endAmount = '2')), /once/],
    ['ERC-721 asked for twice', edit(offer(), (o) => (o.consideration[0].startAmount = o.consideration[0].endAmount = '2')), /once/],
    ['criteria root', edit(offer(E / 100n, 1n, true), (o) => (o.consideration[0].identifierOrCriteria = '123')), /criteria 0/],
    ['criteria item in a listing', edit(listing(), (o) => (o.offer[0].itemType = 4)), /one NFT \(listing\)/],
    ['maker paid nothing', edit(listing(), (o) => (o.consideration[0].recipient = MARKET)), /maker receives nothing/],
    ['underpaid marketplace fee', edit(listing(E, 1n), (o) => {
      o.consideration[2].startAmount = o.consideration[2].endAmount = '1';
    }), /less than its fee/],
    ['not a multiple of the quantity', edit(listing(E / 1000n, 10n), (o) => {
      o.consideration[0].startAmount = o.consideration[0].endAmount = (BigInt(o.consideration[0].startAmount) + 1n).toString();
    }), /multiple of the quantity/],
    ['not an object', null as unknown as ShapeOrder, /not an order/],
  ];

  it.each(cases)('%s', (_name, order, expected) => {
    expect(reason(order)).toMatch(expected);
  });

  it('R18: a fee is computed exactly, not after float multiplication', () => {
    // 0.29 % of 1 ETH is 0.0029 ETH; the old code required 28 bps
    expect(feeDue(E, 1n, '0.29')).toBe(29n * 10n ** 14n);
    expect(feeDue(E, 1n, 0.57)).toBe(57n * 10n ** 14n);
    expect(feeDue(1000n, 1n, '2.5')).toBe(25n);
    const underpaid = edit(listing(E, 1n), (o) => {
      o.consideration[2].startAmount = o.consideration[2].endAmount = (28n * 10n ** 14n).toString();
    });
    expect(
      reason(underpaid, ctx({ fees: { marketplace: { recipient: MARKET, percent: '0.29' }, creator: () => ({ recipient: CREATOR, percent: 5 }) } })),
    ).toMatch(/less than its fee/);
  });
});

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const arbAddress = fc.constantFrom(MAKER, TAKER_GETS, MARKET, CREATOR, NFT, WETH, ZERO_ADDRESS, addr(0x1155));
const arbAmount = fc.oneof(fc.constant(0n), fc.bigInt({ min: 1n, max: 10n ** 20n }));
const arbItem = fc.record({
  itemType: fc.oneof(fc.integer({ min: 0, max: 5 }), fc.constantFrom<unknown>('2', 1.5, -1, 9)),
  token: arbAddress,
  identifierOrCriteria: fc.constantFrom('0', '7', '9'),
  start: arbAmount,
  end: arbAmount,
  sameAmount: fc.boolean(),
  recipient: arbAddress,
});
const arbOrder = fc
  .record({
    offer: fc.array(arbItem, { minLength: 0, maxLength: 2 }),
    consideration: fc.array(arbItem, { minLength: 0, maxLength: 4 }),
    orderType: fc.constantFrom(0, 1, 2, 3),
  })
  .map(({ offer: o, consideration: c, orderType }): ShapeOrder => {
    const toItem = (i: fc.RecordValue<any>, withRecipient: boolean) => ({
      itemType: i.itemType,
      token: i.token,
      identifierOrCriteria: i.identifierOrCriteria,
      startAmount: i.start.toString(),
      endAmount: (i.sameAmount ? i.start : i.end).toString(),
      ...(withRecipient ? { recipient: i.recipient } : {}),
    });
    return {
      ...base,
      orderType,
      offer: o.map((i) => toItem(i, false)),
      consideration: c.map((i) => toItem(i, true)),
      totalOriginalConsiderationItems: c.length,
    };
  });

/** What the fulfiller hands over, read from the raw order the way Seaport executes it. */
const seaportOutflow = (order: ShapeOrder) => {
  const consideration = order.consideration as Mutable[];
  return {
    nftsGiven: consideration.filter((c) => c.itemType >= 2).length,
    currencyGivenMax: consideration
      .filter((c) => c.itemType < 2)
      .reduce((sum, c) => sum + (BigInt(c.startAmount) > BigInt(c.endAmount) ? BigInt(c.startAmount) : BigInt(c.endAmount)), 0n),
    currencyTokens: new Set(consideration.filter((c) => c.itemType < 2).map((c) => c.token)),
  };
};

describe('order shape: properties', () => {
  it('whatever is accepted, the fulfiller never gives more than the shape says (random orders)', () => {
    fc.assert(
      fc.property(arbOrder, fc.boolean(), (order, withFees) => {
        const result = checkOrderShape(order, ctx(withFees ? {} : { fees: undefined }));
        if (!result.ok) return true;
        const shape = (result as { shape: CheckedShape }).shape;
        const out = seaportOutflow(order);
        expect(out.currencyGivenMax).toBe(shape.fulfillerPays);
        expect(out.currencyTokens.size).toBeLessThanOrEqual(1);
        if (shape.kind === 'listing') {
          // a buyer gives currency only
          expect(out.nftsGiven).toBe(0);
          expect(shape.fulfillerPays).toBe(shape.price);
        } else {
          // an acceptor gives exactly its NFT and never more currency than it receives
          expect(out.nftsGiven).toBe(1);
          expect(shape.fulfillerPays).toBeLessThanOrEqual(shape.fulfillerReceives);
          expect([...out.currencyTokens].every((t) => t === shape.currency.token)).toBe(true);
        }
        expect(ALLOWED_ORDER_TYPES).toContain(Number(order.orderType));
        expect((order.consideration as unknown[]).length).toBeLessThanOrEqual(MAX_CONSIDERATION_ITEMS);
        return true;
      }),
      { numRuns: 5000 },
    );
  });

  it('every order the client would build is accepted (random prices, quantities, fees)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 24n }),
        fc.bigInt({ min: 1n, max: 1000n }),
        fc.constantFrom('listing', 'offer', 'collection') as fc.Arbitrary<string>,
        fc.constantFrom(ZERO_ADDRESS, WETH),
        (unit, quantity, kind, currency) => {
          const built =
            kind === 'listing'
              ? listing(unit, quantity, currency)
              : offer(unit, quantity, kind === 'collection');
          // a fee of 0 is left out by the client (a zero item makes Seaport revert)
          built.consideration = (built.consideration as Mutable[]).filter((c) => c.startAmount !== '0');
          built.totalOriginalConsiderationItems = (built.consideration as unknown[]).length;
          const result = checkOrderShape(built, ctx());
          if (result.ok === false) throw new Error(`${kind} ${unit}x${quantity}: ${(result as { reason: string }).reason}`);
          return true;
        },
      ),
      { numRuns: 2000 },
    );
  });

  it('changing one field of a valid order to a value the client never builds is refused', () => {
    const mutations: ((o: Mutable) => void)[] = [
      (o) => (o.orderType = 0),
      (o) => (o.conduitKey = `0x${'2'.repeat(64)}`),
      (o) => (o.zone = MARKET),
      (o) => (o.consideration[0].endAmount = (BigInt(o.consideration[0].startAmount) + 1n).toString()),
      (o) => (o.offer[0].endAmount = (BigInt(o.offer[0].startAmount) * 2n).toString()),
      (o) => (o.consideration[0].itemType = String(o.consideration[0].itemType)),
      (o) => (o.consideration[0].recipient = TAKER_GETS),
      (o) => (o.totalOriginalConsiderationItems = 9),
      (o) => (o.startTime = String(NOW + 86_400)),
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(listing(), listing(E / 1000n, 10n, WETH), offer(), offer(E, 2n, true)),
        fc.integer({ min: 0, max: mutations.length - 1 }),
        (valid, m) => {
          expect(checkOrderShape(edit(valid, mutations[m]), ctx()).ok).toBe(false);
          return true;
        },
      ),
      { numRuns: 500 },
    );
  });
});

// ---------------------------------------------------------------------------
// Review round 2: S2 (NFT first, canonical order), S4 (exact fees), S13 (uint256)
// ---------------------------------------------------------------------------

/** The builders already sort like the client; kept as a name for the tests below. */
const canonical = (order: ShapeOrder): ShapeOrder => order;
const MAX_UINT256 = (1n << 256n) - 1n;

describe('order shape (review 2): S2, S4, S13', () => {
  it('S13: an amount above 2^256-1 is refused; 2^256-1 itself is an unsigned integer', () => {
    const huge = edit(canonical(listing()), (o) => (o.offer[0].identifierOrCriteria = '9'.repeat(78)));
    expect(reason(huge)).toMatch(/uint256/);
    const top = edit(canonical(listing()), (o) => (o.offer[0].identifierOrCriteria = MAX_UINT256.toString()));
    expect(ok(top).nft.identifier).toBe(MAX_UINT256.toString());
    const over = edit(canonical(listing()), (o) => (o.offer[0].identifierOrCriteria = (MAX_UINT256 + 1n).toString()));
    expect(reason(over)).toMatch(/uint256/);
    expect(reason(edit(canonical(listing()), (o) => (o.startTime = (MAX_UINT256 + 1n).toString())))).toMatch(/uint256/);
  });

  it('S2: the NFT of an offer is consideration[0]', () => {
    const feeFirst = edit(canonical(offer()), (o) => o.consideration.reverse());
    expect(reason(feeFirst)).toMatch(/consideration\[0\]/);
  });

  it('S2: consideration items come in the order the client signs them (itemType, then amount, descending)', () => {
    const o = canonical(offer());
    expect(ok(o).nft.index).toBe(0);
    const swapped = edit(o, (x) => ([x.consideration[1], x.consideration[2]] = [x.consideration[2], x.consideration[1]]));
    expect(reason(swapped)).toMatch(/order the client signs/);
    const l = canonical(listing());
    expect(reason(edit(l, (x) => x.consideration.reverse()))).toMatch(/order the client signs/);
  });

  it('S2: equal amounts may come in either order (the client breaks the tie by recipient)', () => {
    const c = ctx({ fees: { marketplace: { recipient: MARKET, percent: '5' }, creator: () => ({ recipient: CREATOR, percent: 5 }) } });
    const o = edit(canonical(offer()), (x) => {
      const fee = feeDue(BigInt(x.offer[0].startAmount), 1n, 5).toString();
      x.consideration[1].startAmount = x.consideration[1].endAmount = fee;
      x.consideration[2].startAmount = x.consideration[2].endAmount = fee;
    });
    expect(ok(o, c).feeItems).toHaveLength(2);
    expect(ok(edit(o, (x) => x.consideration.splice(1, 2, x.consideration[2], x.consideration[1])), c).feeItems).toHaveLength(2);
  });

  it('S4: an offer whose fee items pay more than the due fee is refused (bait offer: 100 % "fee")', () => {
    const o = canonical(offer(E, 1n));
    const bait = edit(o, (x) => {
      x.consideration[1].startAmount = x.consideration[1].endAmount = (E - feeDue(E, 1n, '2.5')).toString();
    });
    expect(reason(canonical(bait))).toMatch(/more than its fee|exactly/);
    const slightly = edit(o, (x) => {
      x.consideration[1].startAmount = x.consideration[1].endAmount = (BigInt(x.consideration[1].startAmount) + 1n).toString();
    });
    expect(reason(slightly)).toMatch(/more than its fee/);
  });

  it('S4: a listing whose fee items pay more than the due fee is refused too', () => {
    const l = canonical(listing(E, 1n));
    const over = edit(l, (x) => {
      x.consideration[0].startAmount = x.consideration[0].endAmount = (BigInt(x.consideration[0].startAmount) - 1n).toString();
      x.consideration[1].startAmount = x.consideration[1].endAmount = (BigInt(x.consideration[1].startAmount) + 1n).toString();
    });
    expect(reason(over)).toMatch(/more than its fee/);
  });

  it('legacy mode (stored rows): only the rules that protect the fulfiller', () => {
    // fees above the due fee, out of order, not a multiple of the quantity: refused for new orders, kept for stored ones
    const l = edit(canonical(listing(E / 1000n, 10n)), (x) => {
      x.consideration.reverse();
      x.consideration[0].startAmount = x.consideration[0].endAmount = (BigInt(x.consideration[0].startAmount) + 1n).toString();
    });
    expect(checkOrderShape(l, ctx()).ok).toBe(false);
    expect(checkOrderShape(l, ctx(), { legacy: true }).ok).toBe(true);
    // fulfiller-protecting rules still apply
    const feeAboveOffer = edit(canonical(offer()), (x) => {
      x.consideration[1].startAmount = x.consideration[1].endAmount = (E).toString();
    });
    expect(checkOrderShape(feeAboveOffer, ctx(), { legacy: true }).ok).toBe(false);
    const huge = edit(canonical(listing()), (o) => (o.offer[0].identifierOrCriteria = (MAX_UINT256 + 1n).toString()));
    expect(checkOrderShape(huge, ctx(), { legacy: true }).ok).toBe(false);
    const feeFirst = edit(canonical(offer()), (o) => o.consideration.reverse());
    expect(checkOrderShape(feeFirst, ctx(), { legacy: true }).ok).toBe(false);
  });

  it('the checked shape carries the NFT item position and its available amount (BigInt)', () => {
    const o = edit(canonical(offer(E / 100n, 3n)), (x) => (x.consideration[0].availableAmount = '2'));
    const shape = ok(o);
    expect(shape.nft.index).toBe(0);
    expect(shape.nft.available).toBe(2n);
    expect(ok(canonical(listing())).nft.available).toBeUndefined();
  });
});
