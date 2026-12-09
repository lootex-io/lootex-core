import { describe, expect, it } from 'vitest';
import { ADVERSARIAL_INPUTS, assertLinearTime } from '../utils/linear-time.test-support';
import { checkOrderShape } from './order-shape';

/**
 * Review 5, GAP 2: the client's order shape check runs on orders from the
 * order book (anyone's signed data). Linear time on inputs built against its
 * patterns, up to 2 MB, in every field; it never throws.
 */
const ZERO = `0x${'0'.repeat(40)}`;
const ZERO32 = `0x${'0'.repeat(64)}`;

describe('order shape check takes linear time on any input', () => {
  for (const [shape, make] of Object.entries(ADVERSARIAL_INPUTS)) {
    it(shape, () => {
      assertLinearTime(
        `checkOrderShape(${shape})`,
        (s) => {
          const item = { itemType: 2, token: s, identifierOrCriteria: s, startAmount: s, endAmount: s, recipient: s };
          for (const order of [
            { offerer: s, zone: s, zoneHash: s, conduitKey: s, orderType: s, startTime: s, endTime: s, offer: [item], consideration: [item], totalOriginalConsiderationItems: s, salt: s, counter: s },
            {
              offerer: `0x${'1'.repeat(40)}`,
              zone: ZERO,
              zoneHash: ZERO32,
              conduitKey: ZERO32,
              orderType: 1,
              startTime: '1',
              endTime: '2',
              offer: [{ ...item, token: `0x${'2'.repeat(40)}`, identifierOrCriteria: s }],
              consideration: [{ ...item, startAmount: s }],
              totalOriginalConsiderationItems: 1,
            },
          ]) {
            expect(typeof checkOrderShape(order, { now: 1 }).ok).toBe('boolean');
          }
        },
        make,
      );
    });
  }
});
