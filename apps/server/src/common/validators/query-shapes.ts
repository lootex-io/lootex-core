import { ValidateBy, ValidationOptions, buildMessage } from 'class-validator';

import {
  TRAITS_QUERY_LIST_SHAPE,
  TRAIT_QUERY_SHAPE,
  matchesShape,
} from './json-query-shapes';

/**
 * Validators for the JSON-in-a-query-string trait filters (second review S1,
 * dto-free-form.spec.ts): a request can not hand an arbitrarily shaped object
 * or array to the services that build queries from them.
 *
 * Review 8 (Z8): derived from the shapes of json-query-shapes.ts, which the
 * route x parameter matrix walks too. The former hand-written checks let
 * `{}`, `{"stringTraits":{"A":[]}}` and `{"numberTraits":{"A":[1]}}`
 * through, and the SQL built from them was invalid (500).
 */

/** `[{ traitType, value }]` (strings), at most 50. */
export const isTraitsQueryList = (value: unknown): boolean =>
  matchesShape(TRAITS_QUERY_LIST_SHAPE, value);

/**
 * `{ stringTraits?: { [type]: string[] }, numberTraits?: { [type]: [min, max] } }`:
 * at least one of the two, every map and list non-empty, a range exactly two
 * finite numbers.
 */
export const isTraitQuery = (value: unknown): boolean => matchesShape(TRAIT_QUERY_SHAPE, value);

/** JSON.parse for a query value; anything unparsable is left for validation to refuse. */
export const parseJsonQuery = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

export const IsTraitsQueryList = (options?: ValidationOptions): PropertyDecorator =>
  ValidateBy(
    {
      name: 'isTraitsQueryList',
      validator: {
        validate: isTraitsQueryList,
        defaultMessage: buildMessage(
          (each) => `${each}$property must be a list of { traitType, value } strings`,
          options,
        ),
      },
    },
    options,
  );

export const IsTraitQuery = (options?: ValidationOptions): PropertyDecorator =>
  ValidateBy(
    {
      name: 'isTraitQuery',
      validator: {
        validate: isTraitQuery,
        defaultMessage: buildMessage(
          (each) =>
            `${each}$property must be { stringTraits: { type: [string, ...] }, numberTraits: { type: [min, max] } } with at least one non-empty filter`,
          options,
        ),
      },
    },
    options,
  );
