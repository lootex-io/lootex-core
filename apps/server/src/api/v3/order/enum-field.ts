import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsNotEmpty, IsOptional } from 'class-validator';

/**
 * Review 6, X23: an enum field of a request (query or body). The value may be
 * sent as one of the `allowed` enum VALUES or as the KEY that names it, in any
 * case (`listing`, `LISTING`; `Collection`, `COLLECTION`): what the client
 * and older callers send. It becomes the enum value.
 *
 * Anything else is a 400 (`IsIn`), never `undefined`: the former transforms
 * looked the value up by key only (`OfferType[value]`), so the client's
 * `offerType=Collection` became `undefined`, `@IsOptional()` let it through
 * and the collection-offers tab listed every offer of the collection; a
 * misspelt `category` listed every order. api/dto-invalid-not-dropped.spec.ts
 * drives every request DTO field with a value no field means and fails on a
 * silent drop.
 */
export const enumValueOf = <E extends Record<string, string>>(
  enumObject: E,
  allowed: readonly E[keyof E][],
) => {
  const byName = new Map<string, E[keyof E]>();
  for (const [key, value] of Object.entries(enumObject) as [string, E[keyof E]][]) {
    if (!allowed.includes(value)) continue;
    byName.set(key.toLowerCase(), value);
    byName.set(String(value).toLowerCase(), value);
  }
  // absent stays absent; a string that names an allowed member becomes it;
  // anything else is returned as it came, for IsIn to refuse
  return ({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? (byName.get(value.toLowerCase()) ?? value) : value;
};

export const EnumField = <E extends Record<string, string>>(
  enumObject: E,
  allowed: readonly E[keyof E][],
  options: { optional: boolean },
) =>
  applyDecorators(
    options.optional ? IsOptional() : IsNotEmpty(),
    Transform(enumValueOf(enumObject, allowed)),
    IsIn(allowed as unknown[]),
  );
