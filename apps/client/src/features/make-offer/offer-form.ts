import { z } from 'zod';

/**
 * A quantity as typed into an order form: a whole number of units, 1 to
 * 100000, digits only. `Number()` / `type="number"` accept "1.5", "1e3",
 * "-1" and "0x10"; the order builder then fails on `BigInt()` or signs a
 * quantity the maker did not mean, so the form refuses them first.
 */
export const quantityString = z
  .string()
  .trim()
  .regex(/^[1-9][0-9]{0,5}$/, 'Enter a whole number of at least 1')
  .refine(
    (value) => !/^[0-9]+$/.test(value) || BigInt(value) <= 100000n,
    'At most 100000',
  );

/** A unit price as typed: a plain positive decimal (no exponent), at most 18 decimals. */
export const priceString = z
  .string()
  .trim()
  .regex(/^[0-9]{1,6}(\.[0-9]{1,18})?$/, 'Enter a price such as 0.25')
  .refine((value) => /[1-9]/.test(value), 'The price must be more than 0')
  .refine((value) => Number(value) <= 100000, 'At most 100000');

/**
 * The make-offer form. An offer on one ERC-721 token is for exactly one unit;
 * a collection offer or an ERC-1155 offer may ask for more.
 */
export const makeOfferFormSchema = ({ singleUnit }: { singleUnit: boolean }) =>
  z.object({
    duration: z.string().regex(/^[1-9][0-9]*$/),
    quantity: singleUnit
      ? quantityString.refine(
          (value) => value === '1',
          'One ERC-721 token is one unit',
        )
      : quantityString,
    unitPrice: priceString,
    /** approve an unlimited amount instead of what the open offers need (opt-in) */
    unlimitedApproval: z.boolean().default(false),
  });

export type MakeOfferForm = z.infer<ReturnType<typeof makeOfferFormSchema>>;
