import { BadRequestException, applyDecorators } from '@nestjs/common';
import { Transform, TransformFnParams } from 'class-transformer';
import { IsBoolean, IsEthereumAddress, IsOptional, IsString } from 'class-validator';

/**
 * The only @Transform helpers a request DTO uses to normalise a value
 * (fourth review U12). Request data is whatever Express's query parser and
 * JSON.parse made of it: a string, but also an array (`a=1&a=2`, `a[]=1`),
 * an object (`a[b]=1`), a number, a boolean or null in a JSON body. A
 * transform that calls a string method on such a value threw a TypeError,
 * which the exception filter answered with a 500.
 *
 * Every helper here either returns a value of the field's type, returns
 * `undefined` for an absent value, or throws a 400 that names the field. It
 * never calls a method of a value it has not type-checked.
 * `dto-wrong-types.spec.ts` drives every request DTO's every field with every
 * JSON / query shape and fails on anything but a 400.
 */

const absent = (value: unknown) => value === undefined || value === null;

const refuse = (key: string, what: string): never => {
  throw new BadRequestException([`${key} must be ${what}`]);
};

/** `value.toLowerCase()` for a string; absent stays absent; anything else is a 400 */
export const lowerCaseString = ({ value, key }: Pick<TransformFnParams, 'value' | 'key'>) => {
  if (absent(value)) return value;
  if (typeof value !== 'string') return refuse(key, 'a string');
  return value.toLowerCase();
};

/** `value.toUpperCase()` for a string; absent stays absent; anything else is a 400 */
export const upperCaseString = ({ value, key }: Pick<TransformFnParams, 'value' | 'key'>) => {
  if (absent(value)) return value;
  if (typeof value !== 'string') return refuse(key, 'a string');
  return value.toUpperCase();
};

const TRUE = new Set<unknown>([true, 'true', '1', 1]);
const FALSE = new Set<unknown>([false, 'false', '0', 0]);

/**
 * A boolean from `true` / `false` / `1` / `0` (string, JSON boolean or
 * number). Absent (or an empty query value) is `fallback`; anything else is a
 * 400. `'false'` was true where a handler tested truthiness (U20).
 */
export const parseBoolean =
  (fallback?: boolean) =>
  ({ value, key }: Pick<TransformFnParams, 'value' | 'key'>): boolean | undefined => {
    if (absent(value) || value === '') return fallback;
    if (TRUE.has(value)) return true;
    if (FALSE.has(value)) return false;
    return refuse(key, 'one of true, false, 1, 0');
  };

/**
 * A boolean field (query or body): true / false / 1 / 0, else a 400.
 * Without `default` the field is optional and absent stays undefined.
 */
export const BooleanField = (options: { default?: boolean } = {}) =>
  applyDecorators(
    ...(options.default === undefined ? [IsOptional()] : []),
    Transform(parseBoolean(options.default)),
    IsBoolean(),
  );

/** A string field lower-cased (a non-string is a 400, not a 500). */
export const LowerCaseString = () =>
  applyDecorators(Transform(lowerCaseString), IsString());

/**
 * An EVM address, lower-cased (the canonical form in the database; decision
 * (f) of the fourth review). Combine with @IsOptional() for an optional one.
 */
export const LowerCaseAddress = () =>
  applyDecorators(Transform(lowerCaseString), IsString(), IsEthereumAddress());

/**
 * A list of addresses (`a=x&a=y`, `a[]=x`, or one `a=x`), lower-cased. A
 * non-string element is a 400.
 */
export const lowerCaseAddressList = ({
  value,
  key,
}: Pick<TransformFnParams, 'value' | 'key'>) => {
  if (absent(value)) return value;
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list)) return refuse(key, 'a list of addresses');
  return list.map((item) =>
    typeof item === 'string' ? item.toLowerCase() : refuse(key, 'a list of addresses'),
  );
};
