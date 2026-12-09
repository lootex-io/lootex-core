import { applyDecorators } from '@nestjs/common';
import { Expose, Transform } from 'class-transformer';
import { RESTRICTED_LIMIT } from '@/common/utils/constants';
import { queryLimitUpTo } from '@/common/utils/utils.pure';
import { LowerCaseAddress } from './safe-transforms';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * Query-string fields that survive hostile input (review 3, SQL class):
 * a value that is not of the field's shape is a 400 from the validation pipe,
 * never a database error / 500 later (`invalid input syntax for type
 * integer`, `OFFSET must not be negative`, `bigint out of range`, a NUL that
 * breaks the wire protocol, `.toLowerCase` of an array).
 * e2e/tests/21-hostile-input.test.ts drives every public read with them.
 *
 * Transforms never throw a TypeError: anything that is not a string is passed
 * through unchanged, so the validator rejects it, or (the address helper of
 * safe-transforms.ts) refused with a 400 naming the field.
 */

/** the longest free-text value a query parameter may carry */
export const QUERY_TEXT_MAX = 200;
/** the last page a list may be asked for (offset = (page - 1) * limit) */
export const QUERY_PAGE_MAX = 10_000;
/** a PostgreSQL `integer` */
const INT4_MAX = 2_147_483_647;
/** text without NUL (PostgreSQL text can not hold it) */
const NO_NUL = /^[^\u0000]*$/;
const DIGITS = /^[0-9]{1,10}$/;

const digitsToInt = (fallback: number | undefined) =>
  Transform(({ value }) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'string' && DIGITS.test(value)) return Number(value);
    return typeof value === 'number' ? value : NaN;
  });

/**
 * The documented defaults of every paginated list (product default, review
 * 6): a request without `page` / `limit` gets page 1 and 20 items (clamped
 * to the route's maximum). The client SDK documents the same
 * (apps/client/src/sdk/api/endpoints/utils.ts PAGINATION_DEFAULTS).
 */
export const PAGINATION_DEFAULTS = { page: 1, limit: 20 } as const;

/**
 * `page`: an integer 1..QUERY_PAGE_MAX, default 1 when absent. `@Expose()`
 * makes class-transformer run the transform for a key the request does not
 * carry (otherwise an absent page skipped the default and failed @IsInt).
 */
export const QueryPage = () =>
  applyDecorators(
    Expose(),
    digitsToInt(PAGINATION_DEFAULTS.page),
    IsInt(),
    Min(1),
    Max(QUERY_PAGE_MAX),
  );

/**
 * `limit`: a page size 1..max, PAGINATION_DEFAULTS.limit when absent; a
 * value that is not a positive integer is a 400 (`queryLimitUpTo`, X23).
 * Replaces the per-DTO `@Transform(parseInt) @Transform(queryLimit) @IsInt()`
 * (which, being run only for a present key, made `limit` required).
 */
export const QueryLimit = (max: number = RESTRICTED_LIMIT) =>
  applyDecorators(
    Expose(),
    Transform(({ value }) =>
      value === undefined || value === null || value === ''
        ? PAGINATION_DEFAULTS.limit
        : queryLimitUpTo(max)({ value }),
    ),
    IsInt(),
    Min(1),
  );

/** a chain id: decimal digits that fit an `integer` (the value stays a string) */
export const QueryChainId = (options: { optional?: boolean } = {}) =>
  applyDecorators(
    ...(options.optional === false ? [] : [IsOptional()]),
    IsString(),
    Matches(DIGITS),
    Transform(({ value }) =>
      typeof value === 'string' && DIGITS.test(value) && Number(value) > INT4_MAX
        ? 'out-of-range'
        : value,
    ),
  );

/** free text: a string of at most `max` characters without NUL */
export const QueryText = (max = QUERY_TEXT_MAX) =>
  applyDecorators(IsString(), MaxLength(max), Matches(NO_NUL));

/** a list of free texts (`k=a&k=b`, or `k=a,b` when `commaSeparated`) */
export const QueryTextList = (
  options: { maxItems?: number; max?: number; commaSeparated?: boolean } = {},
) =>
  applyDecorators(
    Transform(({ value }) => {
      const split = (v: string) =>
        options.commaSeparated ? v.split(',').map((s) => s.trim()) : [v];
      if (typeof value === 'string') {
        return value.trim() === '' ? [] : split(value.trim());
      }
      if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        return value.flatMap(split);
      }
      return value;
    }),
    IsArray(),
    ArrayMaxSize(options.maxItems ?? 20),
    IsString({ each: true }),
    MaxLength(options.max ?? QUERY_TEXT_MAX, { each: true }),
    Matches(NO_NUL, { each: true }),
  );

/** an EVM address, lower-cased (common/validators/safe-transforms.ts) */
export const QueryAddress = () => LowerCaseAddress();

/**
 * A non-negative integer as canonical decimal digits (a token id, a uint256),
 * kept as a string: no leading zeros (W8 H3: `07` missed the stored `7` and
 * went to the import path).
 */
export const QueryUintString = () =>
  applyDecorators(IsString(), Matches(/^(0|[1-9][0-9]{0,77})$/));

/** a UUID (a row id) */
export const QUERY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const QueryUuid = () => applyDecorators(IsString(), Matches(QUERY_UUID));
