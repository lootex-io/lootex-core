import { applyDecorators } from '@nestjs/common';
import { IsOptional, IsString, Matches } from 'class-validator';

/**
 * A price in currency units as a request carries it: digits, optionally a
 * dot and up to 18 decimals (`0.5`, `12`, `0.000000000000000001`). No sign,
 * exponent, spaces or hex. The one definition for every price field of a
 * request (review 5, V3: the explore price filter had its own
 * `IsNumberString({ no_symbols: true })`, which refused `0.5` from the
 * collection sidebar).
 */
export const PRICE = /^[0-9]{1,30}(\.[0-9]{1,18})?$/;
/** `low,high`, each a {@link PRICE} */
export const PRICE_RANGE = /^[0-9]{1,30}(\.[0-9]{1,18})?,[0-9]{1,30}(\.[0-9]{1,18})?$/;

/** An optional query price ({@link PRICE}); anything else is a 400. */
export const QueryPrice = () => applyDecorators(IsOptional(), IsString(), Matches(PRICE));

/** An optional query price range ({@link PRICE_RANGE}). */
export const QueryPriceRange = () =>
  applyDecorators(IsOptional(), IsString(), Matches(PRICE_RANGE));
