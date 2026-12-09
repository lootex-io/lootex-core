/**
 * Fee percentages as exact integers: basis points (1 bp = 0.01 %).
 *
 * A fee percentage is written as a canonical decimal string with at most two
 * decimals ("2.5" is 2.5 % = 250 bp, at most "100"). Everything that stores,
 * validates or charges a fee percentage — the collection creator fee, the
 * operator's SERVICE_FEE_RATE, the order-shape check and the client's order
 * builder — goes through `parseFeePercent`, so that "1e-7", "-0", NaN, a float
 * like 0.1 + 0.2 or a third decimal can never reach fee arithmetic, and fee
 * amounts are computed in integers: `amount * bps / 10000`, rounded down.
 *
 * ONE FILE, TWO BYTE-IDENTICAL COPIES (no imports, no framework):
 *   apps/server/src/core/order-shape/fee-percent.ts   (canonical)
 *   apps/client/src/sdk/order/fee-percent.ts          (copy)
 * `apps/client/src/sdk/order/order-shape.test.ts` fails when they differ.
 */

/** Decimals a fee percentage may have ("2.55" %). */
export const FEE_PERCENT_DECIMALS = 2;

/** 100 % in basis points: the largest fee percentage. */
export const FEE_PERCENT_MAX_BPS = 10000n;

/**
 * A canonical fee percentage: no sign, no exponent, no leading zero (except
 * "0" itself), at most FEE_PERCENT_DECIMALS decimals. (The range, 0-100, is
 * checked by `parseFeePercent`.)
 */
export const FEE_PERCENT_PATTERN = /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$/;

/** What a numeric database column may return: a canonical number with extra trailing zeros ("2.5000"). */
const WITH_TRAILING_ZEROS = /^(0|[1-9][0-9]{0,2})\.(?=[0-9]+$)([0-9]*?)0*$/;

export class FeePercentError extends Error {
  constructor(input: unknown, why: string) {
    let shown: string;
    try {
      shown = typeof input === 'string' ? JSON.stringify(input) : String(input);
    } catch {
      shown = typeof input;
    }
    super(`fee percentage ${shown} ${why}`);
    this.name = 'FeePercentError';
  }
}

const SCALE = 10n ** BigInt(FEE_PERCENT_DECIMALS);

/**
 * A fee percentage as basis points ("2.5" → 250n). Accepts a string matching
 * FEE_PERCENT_PATTERN (trailing zeros of a numeric column, "2.50" or
 * "2.5000", are accepted), or a JS number whose `String(n)` matches it.
 * Throws FeePercentError for anything else, including "1e-7", "-0", NaN, a
 * third non-zero decimal and anything above 100.
 */
export const parseFeePercent = (input: unknown): bigint => {
  let text: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || Object.is(input, -0)) {
      throw new FeePercentError(input, 'is not a finite non-negative number');
    }
    text = String(input);
  } else if (typeof input === 'string') {
    text = input;
  } else {
    throw new FeePercentError(input, 'is neither a string nor a number');
  }
  if (!FEE_PERCENT_PATTERN.test(text)) {
    const padded = WITH_TRAILING_ZEROS.exec(text);
    if (typeof input !== 'string' || !padded || padded[2].length > FEE_PERCENT_DECIMALS) {
      throw new FeePercentError(
        input,
        `is not a plain decimal with at most ${FEE_PERCENT_DECIMALS} decimals`,
      );
    }
    text = padded[2] ? `${padded[1]}.${padded[2]}` : padded[1];
  }
  const [whole, fraction = ''] = text.split('.');
  const bps =
    BigInt(whole) * SCALE + BigInt(fraction.padEnd(FEE_PERCENT_DECIMALS, '0'));
  if (bps > FEE_PERCENT_MAX_BPS) {
    throw new FeePercentError(input, 'is above 100');
  }
  return bps;
};

/** Basis points as the canonical percentage string (250n → "2.5"); throws outside 0-10000. */
export const formatFeePercent = (bps: bigint): string => {
  if (typeof bps !== 'bigint' || bps < 0n || bps > FEE_PERCENT_MAX_BPS) {
    throw new FeePercentError(bps, 'is not a basis-point amount between 0 and 10000');
  }
  const whole = bps / SCALE;
  const fraction = (bps % SCALE)
    .toString()
    .padStart(FEE_PERCENT_DECIMALS, '0')
    .replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : `${whole}`;
};
