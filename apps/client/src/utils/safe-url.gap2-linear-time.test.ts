import { describe, it } from 'vitest';
import { ADVERSARIAL_INPUTS, assertLinearTime } from '@/sdk/utils/linear-time.test-support';
import { safeImageUrl, safeUrl } from './safe-url';

/**
 * Review 5, GAP 2: safeUrl / safeImageUrl run on every URL that came from
 * data (order book, collection and account fields, token metadata: anything
 * a user or a token contract could have written). Linear time on inputs
 * built against their patterns, up to 2 MB.
 */
describe('safe-url takes linear time on any input', () => {
  for (const [shape, make] of Object.entries(ADVERSARIAL_INPUTS)) {
    it(shape, () => {
      assertLinearTime(`safeUrl(${shape})`, (s) => [safeUrl(s), safeUrl(`/${s}`), safeUrl(`https://h/${s}`)], make);
      assertLinearTime(
        `safeImageUrl(${shape})`,
        (s) => [safeImageUrl(s), safeImageUrl(`data:image/svg+xml,${s}`), safeImageUrl(`data:image/png;${s}`)],
        make,
      );
    });
  }
});
