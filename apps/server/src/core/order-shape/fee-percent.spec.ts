import * as fc from 'fast-check';
import {
  FEE_PERCENT_DECIMALS,
  FEE_PERCENT_MAX_BPS,
  FEE_PERCENT_PATTERN,
  FeePercentError,
  formatFeePercent,
  parseFeePercent,
} from './fee-percent';

const bps = fc.bigInt({ min: 0n, max: FEE_PERCENT_MAX_BPS });

describe('fee-percent (basis points, no float)', () => {
  it('constants', () => {
    expect(FEE_PERCENT_DECIMALS).toBe(2);
    expect(FEE_PERCENT_MAX_BPS).toBe(10000n);
  });

  it.each([
    ['0', 0n],
    ['0.01', 1n],
    ['0.1', 10n],
    ['2.5', 250n],
    ['2.50', 250n],
    ['2.5000', 250n],
    ['2.000', 200n],
    ['7.77', 777n],
    ['10', 1000n],
    ['100', 10000n],
    ['100.00', 10000n],
  ])('parses %s', (text, expected) => {
    expect(parseFeePercent(text)).toBe(expected);
  });

  it.each([0, 0.01, 0.1, 0.29, 0.57, 2.5, 5, 7.77, 99.99, 100])('parses the number %s', (n) => {
    expect(parseFeePercent(n)).toBe(BigInt(Math.round(n * 100)));
  });

  it.each([
    '', ' 2', '2 ', '-0', '-1', '+1', '1e-7', '1E2', '0x10', '01', '00', '.5', '2.', '2.555',
    '2.501', '100.01', '101', '1000', 'NaN', 'Infinity', '2,5', '٢',
  ])('refuses the string %j', (text) => {
    expect(() => parseFeePercent(text)).toThrow(FeePercentError);
  });

  it.each([NaN, Infinity, -Infinity, -0, -1, 1e-7, 0.001, 0.1 + 0.2, 100.01, 1e21])(
    'refuses the number %s',
    (n) => {
      expect(() => parseFeePercent(n)).toThrow(FeePercentError);
    },
  );

  it.each([null, undefined, 1n, {}, [], true])('refuses %p (not a string or number)', (v) => {
    expect(() => parseFeePercent(v)).toThrow(FeePercentError);
  });

  it('property: format is canonical and parse(format(x)) = x for every 0-100 %', () => {
    fc.assert(
      fc.property(bps, (x) => {
        const text = formatFeePercent(x);
        expect(FEE_PERCENT_PATTERN.test(text)).toBe(true);
        expect(parseFeePercent(text)).toBe(x);
        // a JS number of the same text reads the same
        expect(parseFeePercent(Number(text))).toBe(x);
      }),
    );
  });

  it('property: trailing zeros of a numeric column read the same', () => {
    fc.assert(
      fc.property(bps, fc.integer({ min: 1, max: 6 }), (x, zeros) => {
        const text = formatFeePercent(x);
        const padded = text.includes('.') ? text + '0'.repeat(zeros) : `${text}.${'0'.repeat(zeros)}`;
        expect(parseFeePercent(padded)).toBe(x);
      }),
    );
  });

  it('property: anything parseFeePercent accepts is 0-10000 bp; arbitrary strings never throw anything else', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.stringMatching(/^[0-9.+\-eE]{0,8}$/)), (s) => {
        try {
          const x = parseFeePercent(s);
          expect(x >= 0n && x <= FEE_PERCENT_MAX_BPS).toBe(true);
        } catch (error) {
          expect(error).toBeInstanceOf(FeePercentError);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('property: arbitrary doubles either parse to their exact two-decimal value or throw', () => {
    fc.assert(
      fc.property(fc.double(), (n) => {
        try {
          const x = parseFeePercent(n);
          expect(formatFeePercent(x)).toBe(String(n));
        } catch (error) {
          expect(error).toBeInstanceOf(FeePercentError);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('formatFeePercent refuses out-of-range basis points', () => {
    expect(() => formatFeePercent(-1n)).toThrow(FeePercentError);
    expect(() => formatFeePercent(10001n)).toThrow(FeePercentError);
  });
});
