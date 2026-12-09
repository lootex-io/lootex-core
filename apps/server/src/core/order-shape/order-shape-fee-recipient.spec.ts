/**
 * Review 4, U2 / B8 / U17: one rule for "a fee can be paid to this address"
 * (`isUsableFeeRecipient`) and one rule for a collection's creator fee
 * (`creatorFeeRule`), shared by the shape check and the client (the client's
 * order-shape.ts is a byte-identical copy).
 *
 * U2: the zero address was accepted as a fee recipient by checkFees while the
 * client's getCreatorFees treated it as "no fee": every UI order failed
 * `fee-changed`, and a hand-built order paying the fee to 0x0 was accepted.
 * Decided rule: an unusable recipient (missing, malformed, zero) is a
 * DISABLED fee on both sides; nothing may be paid to it.
 */
import * as fc from 'fast-check';
import {
  CREATOR_FEE_MAX_BPS,
  FeeRule,
  ShapeContext,
  ShapeOrder,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  checkOrderShape,
  creatorFeeRule,
  deniedFeeRecipient,
  feeDue,
  isUsableFeeRecipient,
} from './order-shape';
import { FeePercentError } from './fee-percent';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const MAKER = addr(0xa11ce);
const CREATOR = addr(0xc0de);
const NFT = addr(0x721);
const WETH = addr(0x4200);
const NOW = 1_800_000_000;
const PRICE = 10n ** 16n;

const hex40 = fc
  .array(fc.integer({ min: 0, max: 15 }), { minLength: 40, maxLength: 40 })
  .map((ds) => ds.map((d) => d.toString(16)).join(''));
const randomCase = (s: string, flips: boolean[]) =>
  [...s].map((c, i) => (flips[i % flips.length] ? c.toUpperCase() : c)).join('');

describe('isUsableFeeRecipient (B8)', () => {
  it('any non-zero 20-byte hex address, in any case, is usable', () => {
    fc.assert(
      fc.property(hex40, fc.array(fc.boolean(), { minLength: 1, maxLength: 40 }), (digits, flips) => {
        fc.pre(/[1-9a-f]/.test(digits));
        expect(isUsableFeeRecipient(`0x${randomCase(digits, flips)}`)).toBe(true);
      }),
    );
  });

  it.each([
    ['the zero address', ZERO_ADDRESS],
    ['the zero address, upper case X', `0X${'0'.repeat(40)}`],
    ['empty', ''],
    ['no 0x', 'c0de'.padStart(40, '0')],
    ['19 bytes', `0x${'1'.repeat(38)}`],
    ['21 bytes', `0x${'1'.repeat(42)}`],
    ['not hex', `0x${'g'.repeat(40)}`],
    ['padded', ` ${CREATOR}`],
    ['null', null],
    ['undefined', undefined],
    ['a number', 1],
    ['an object', { toLowerCase: () => CREATOR }],
  ])('%s is not usable', (_, value) => {
    expect(isUsableFeeRecipient(value)).toBe(false);
  });

  it('random strings are usable only when they are a non-zero address', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 50 }), (s) => {
        expect(isUsableFeeRecipient(s)).toBe(/^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0{40}$/i.test(s));
      }),
    );
  });
});

describe('creatorFeeRule (U2 / U17)', () => {
  const on = (creatorFee: unknown, creatorFeeAddress: unknown = CREATOR) => ({
    isCreatorFee: true,
    creatorFee,
    creatorFeeAddress,
  });

  it.each([
    ['no collection', undefined],
    ['switched off', { isCreatorFee: false, creatorFee: '5', creatorFeeAddress: CREATOR }],
    ['0 %', on('0')],
    ['0.00 % (numeric column)', on('0.00')],
    ['no percentage', on(null)],
    ['zero recipient (U2: disabled)', on('5', ZERO_ADDRESS)],
    ['no recipient', on('5', null)],
    ['malformed recipient', on('5', '0x1234')],
    ['zero recipient and a malformed percentage', on('-1', ZERO_ADDRESS)],
  ])('%s: no creator fee', (_, settings) => {
    expect(creatorFeeRule(settings as any)).toBeNull();
  });

  it.each([
    ['2.5', '2.5'],
    ['2.50', '2.5'],
    ['2.5000', '2.5'],
    [2.5, '2.5'],
    ['10', '10'],
    ['0.01', '0.01'],
  ])('%p with a usable recipient: the fee, canonical', (percent, canonical) => {
    expect(creatorFeeRule(on(percent, CREATOR.toUpperCase().replace('0X', '0x')))).toEqual({
      recipient: CREATOR,
      percent: canonical,
    });
  });

  // U17: `Number(creatorFee) > 0` took "-1" / "abc" as "no fee" and let
  // "1e-7" through; now each one fails closed
  it.each([['-1'], [-1], ['abc'], ['1e-7'], ['2.555'], ['10.01'], ['11'], ['100'], [NaN], [{}]])(
    '%p with a usable recipient: misconfigured (throws)',
    (percent) => {
      expect(() => creatorFeeRule(on(percent))).toThrow(FeePercentError);
    },
  );

  it('the cap is 10 % (1000 bp)', () => {
    expect(CREATOR_FEE_MAX_BPS).toBe(1000n);
  });
});

const amount = (a: bigint) => ({ startAmount: a.toString(), endAmount: a.toString() });
const listing = (fees: { recipient: string; amount: bigint }[]): ShapeOrder => {
  const rest = PRICE - fees.reduce((s, f) => s + f.amount, 0n);
  const consideration = [
    { itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(rest), recipient: MAKER },
    ...fees.map((f) => ({ itemType: 1, token: WETH, identifierOrCriteria: '0', ...amount(f.amount), recipient: f.recipient })),
  ];
  return {
    offerer: MAKER,
    zone: ZERO_ADDRESS,
    zoneHash: ZERO_BYTES32,
    conduitKey: ZERO_BYTES32,
    orderType: 1,
    startTime: String(NOW - 10),
    endTime: String(NOW + 86_400),
    counter: '0',
    salt: `0x${'ab'.repeat(32)}`,
    offer: [{ itemType: 2, token: NFT, identifierOrCriteria: '7', ...amount(1n) }],
    consideration,
    totalOriginalConsiderationItems: consideration.length,
  };
};
const ctxWithCreator = (rule: FeeRule | null): ShapeContext => ({
  now: NOW,
  currencies: [ZERO_ADDRESS, WETH],
  fees: { marketplace: null, creator: (c) => (c === NFT ? rule : null) },
});

describe('checkFees and a zero fee recipient (U2)', () => {
  const zeroRule = { recipient: ZERO_ADDRESS, percent: '5' };

  it('a hand-built order paying the fee to the zero address is refused', () => {
    const result = checkOrderShape(
      listing([{ recipient: ZERO_ADDRESS, amount: feeDue(PRICE, 1n, '5') }]),
      ctxWithCreator(zeroRule),
    );
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/fee-changed/);
  });

  it('the order the client builds (no fee: the fee is disabled) is accepted', () => {
    expect(checkOrderShape(listing([]), ctxWithCreator(zeroRule)).ok).toBe(true);
  });

  it('server and client agree: for any settings, the fee list the client builds from creatorFeeRule is accepted', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom('0', '0.5', '2.5', '5', '10', '7.25'),
        fc.constantFrom(CREATOR, ZERO_ADDRESS, '', null, '0x12'),
        (isCreatorFee, creatorFee, creatorFeeAddress) => {
          const rule = creatorFeeRule({ isCreatorFee, creatorFee, creatorFeeAddress });
          const fees = rule ? [{ recipient: rule.recipient, amount: feeDue(PRICE, 1n, String(rule.percent)) }] : [];
          // the server's context: the raw stored settings through the same rule
          expect(checkOrderShape(listing(fees.filter((f) => f.amount > 0n)), ctxWithCreator(rule)).ok).toBe(true);
          // and nothing is ever accepted that pays the zero address
          expect(
            checkOrderShape(
              listing([{ recipient: ZERO_ADDRESS, amount: 1n }]),
              ctxWithCreator(rule ?? { recipient: ZERO_ADDRESS, percent: creatorFee }),
            ).ok,
          ).toBe(false);
        },
      ),
    );
  });
});

// Review 5, decision 49 (extends 40; orchestrator default, NOT yet confirmed
// by the product owner): every supported currency contract of the configured
// chain is denied as a fee recipient, besides the exchange and the
// collection's own contract; the conduit and the marketplace fee address are
// not denied.
describe('deniedFeeRecipient (decision 49)', () => {
  const SEAPORT = addr(0x5ea);
  const USDC = addr(0x05dc);
  const CONDUIT = addr(0xc0d1);
  const deny = { exchanges: [SEAPORT], currencies: [WETH, USDC], collectionContract: NFT };

  it('the exchange, every currency contract and the collection contract are denied, in any letter case', () => {
    expect(deniedFeeRecipient(SEAPORT, deny)).toMatch(/exchange/);
    expect(deniedFeeRecipient(WETH, deny)).toMatch(/currency/);
    expect(deniedFeeRecipient(USDC.toUpperCase().replace('0X', '0x'), deny)).toMatch(/currency/);
    expect(deniedFeeRecipient(NFT, deny)).toMatch(/collection/);
  });

  it('anything else is not: a wallet, the conduit, the marketplace fee address', () => {
    expect(deniedFeeRecipient(CREATOR, deny)).toBeNull();
    expect(deniedFeeRecipient(CONDUIT, deny)).toBeNull();
    expect(deniedFeeRecipient(addr(0xfee), deny)).toBeNull();
    expect(deniedFeeRecipient(undefined, deny)).toBeNull();
    expect(deniedFeeRecipient(USDC, {})).toBeNull();
  });
});
