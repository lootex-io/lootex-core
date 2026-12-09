import { describe, expect, it } from 'vitest';
import { stringifyQuery } from '@/sdk/api/request';
import { TRAIT_FILTER_LIMITS, assetsQueryParams, traitSelectionProblem } from './query-params';

/**
 * Review 6, X20: a legitimate trait selection was refused by the API's
 * per-query-value bound (4 KB: ~50 ASCII or ~31 CJK traits in one JSON
 * value). Decision: the server's per-value bound is the query bound (12 KB),
 * and the client caps the selection (server MAX_TRAIT_ENTRIES = 50 traits,
 * the encoded value at TRAIT_FILTER_LIMITS.maxEncodedChars, which leaves
 * room for the other parameters) with a visible message instead of an
 * empty grid. e2e/tests/30-client-contract sends a selection at the cap.
 */
const ascii = (i: number) => ({ traitType: 'Background', value: `Blue Sky ${i}` });
const cjk = (i: number) => ({ traitType: '背景顏色', value: `藍色天空${i}` });
const huge = (i: number) => ({ traitType: '字'.repeat(200), value: `${'字'.repeat(190)}${i}` });

const encodedTraits = (traits: { traitType: string; value: string }[]) =>
  encodeURIComponent(JSON.stringify(traits)).length;

describe('X20: trait selections stay within what the API accepts', () => {
  it('50 ASCII or 50 CJK traits are a valid selection', () => {
    expect(traitSelectionProblem(Array.from({ length: 50 }, (_, i) => ascii(i)))).toBeUndefined();
    expect(traitSelectionProblem(Array.from({ length: 50 }, (_, i) => cjk(i)))).toBeUndefined();
  });

  it('a 51st trait, or a value over the encoded budget, is refused with a message', () => {
    expect(traitSelectionProblem(Array.from({ length: 51 }, (_, i) => ascii(i)))).toMatch(
      /at most 50 traits/,
    );
    const big = Array.from({ length: 4 }, (_, i) => huge(i));
    expect(encodedTraits(big)).toBeGreaterThan(TRAIT_FILTER_LIMITS.maxEncodedChars);
    expect(traitSelectionProblem(big)).toMatch(/too long/);
  });

  it('a selection the cap admits keeps the whole grid query within 12 KB', () => {
    // the largest admitted: as many max-length CJK entries as fit the budget
    const admitted: { traitType: string; value: string }[] = [];
    for (let i = 0; ; i++) {
      const next = [...admitted, huge(i)];
      if (traitSelectionProblem(next)) break;
      admitted.push(huge(i));
    }
    const query = stringifyQuery(
      assetsQueryParams({
        search: { traits: admitted, keywords: 'k'.repeat(200), priceMin: '1', priceMax: '2', priceSymbol: 'ETH' },
        chainId: 1868,
        collectionSlug: `soneium:0x${'a'.repeat(40)}`,
      }) as Record<string, unknown>,
    );
    expect(query.length).toBeLessThanOrEqual(12 * 1024);
  });
});
