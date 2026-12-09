/**
 * The text forms of the uint256 fields of a stored order (review 3, T8).
 *
 * `counter` is compared numerically when Seaport's `CounterIncremented`
 * cancels every older order of an offerer (OrderStateService.cancelAllOf).
 * A row whose counter is written "-0", "+0", "00" or " 1" means the same
 * number to Seaport (ethers parses it) but not to a text comparison, so it
 * could escape that cancel. A stored counter is therefore exactly one text:
 * the canonical unsigned decimal (no sign, no leading zero, no space),
 * at most 2^256-1. The database refuses anything else
 * (db/migrations/202612080020_order_uint_text.sql, CHECK
 * seaport_order_counter_canonical).
 *
 * `salt` is never compared, only hashed; the client sends it as 0x-hex
 * (apps/client/src/sdk/seaport/format-order.ts). It is a uint256 written as
 * the canonical decimal or as 0x followed by 1-64 hex digits, nothing else
 * (CHECK seaport_order_salt_uint256).
 */
export const UINT256_MAX = (1n << 256n) - 1n;

const CANONICAL_DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const HEX_UINT256 = /^0x[0-9a-fA-F]{1,64}$/;

/** "0", "1", "42" … up to 2^256-1; never "-0", "+0", "00", "1e3", " 1", "0x1". */
export const isCanonicalUint256Decimal = (value: unknown): value is string =>
  typeof value === 'string' &&
  CANONICAL_DECIMAL.test(value) &&
  BigInt(value) <= UINT256_MAX;

/** A salt: canonical decimal uint256, or 0x and 1-64 hex digits. */
export const isUint256Salt = (value: unknown): value is string =>
  typeof value === 'string' &&
  (isCanonicalUint256Decimal(value) || HEX_UINT256.test(value));
