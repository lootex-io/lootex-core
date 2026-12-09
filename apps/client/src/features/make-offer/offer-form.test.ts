import { describe, expect, it } from 'vitest';
import { makeOfferFormSchema, priceString, quantityString } from './offer-form';

const base = { duration: '86400000', quantity: '1', unitPrice: '0.5' };

describe('make-offer / sell form values (review: what is typed is what is signed)', () => {
  it('quantity: whole numbers only', () => {
    for (const ok of ['1', '7', '100000'])
      expect(quantityString.safeParse(ok).success).toBe(true);
    for (const bad of [
      '0',
      '-1',
      '1.5',
      '1e3',
      '0x10',
      '',
      '100001',
      ' ',
      '01',
    ])
      expect(quantityString.safeParse(bad).success).toBe(false);
  });

  it('price: plain positive decimals, no exponent, at most 18 decimals', () => {
    for (const ok of ['0.25', '1', '0.000000000000000001', '100000'])
      expect(priceString.safeParse(ok).success).toBe(true);
    for (const bad of [
      '0',
      '0.0',
      '1e-7',
      '-1',
      '0.0000000000000000001',
      '100001',
      'abc',
      '',
    ])
      expect(priceString.safeParse(bad).success).toBe(false);
  });

  it('an offer on one ERC-721 token is for one unit; unlimited approval is off by default', () => {
    const single = makeOfferFormSchema({ singleUnit: true });
    expect(single.safeParse({ ...base, quantity: '2' }).success).toBe(false);
    const parsed = single.parse(base);
    expect(parsed.unlimitedApproval).toBe(false);
    expect(
      makeOfferFormSchema({ singleUnit: false }).safeParse({
        ...base,
        quantity: '2',
      }).success,
    ).toBe(true);
  });
});
