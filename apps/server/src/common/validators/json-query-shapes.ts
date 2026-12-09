/**
 * Review 8, CLASS C(i) / Z8: the shapes of the JSON-valued query parameters,
 * written ONCE as data. The validators of query-shapes.ts are derived from
 * these (`matchesShape`), and so is the route x parameter matrix
 * (e2e/helpers/structured-variants.ts walks the same shape to generate the
 * structured variants: empty object / array, missing keys, wrong arity, wrong
 * leaf types, extreme numbers). A JSON-valued parameter whose shape is not
 * here has no validator, and the matrix fails on a validator it cannot
 * classify (27-route-matrix.test.ts).
 *
 * No imports: the e2e suite loads this file as it is.
 *
 * What a shape promises the code that builds SQL from the value: every list
 * and map is non-empty unless its `min` says 0 (an empty `IN ()` is a syntax
 * error), a tuple has exactly its arity, a number is finite, a text is at
 * most `max` characters.
 */
export type JsonShape =
  | { kind: 'text'; max: number }
  | { kind: 'number' }
  | { kind: 'list'; of: JsonShape; min: number; max: number }
  | { kind: 'tuple'; of: readonly JsonShape[] }
  /** an object with caller-chosen keys (texts of at most `keyMax`) */
  | { kind: 'map'; value: JsonShape; min: number; max: number; keyMax: number }
  /** an object with these keys only; at least `minKeys` of them present */
  | {
      kind: 'record';
      fields: Readonly<Record<string, { shape: JsonShape; optional?: boolean }>>;
      minKeys?: number;
    };

const MAX_TRAIT_ENTRIES = 50;
const MAX_TRAIT_TEXT = 200;

const TEXT: JsonShape = { kind: 'text', max: MAX_TRAIT_TEXT };
const NUMBER: JsonShape = { kind: 'number' };

/** `{ stringTraits?: { [type]: string[] }, numberTraits?: { [type]: [min, max] } }`, at least one */
export const TRAIT_QUERY_SHAPE: JsonShape = {
  kind: 'record',
  minKeys: 1,
  fields: {
    stringTraits: {
      optional: true,
      shape: {
        kind: 'map',
        min: 1,
        max: MAX_TRAIT_ENTRIES,
        keyMax: MAX_TRAIT_TEXT,
        value: { kind: 'list', of: TEXT, min: 1, max: MAX_TRAIT_ENTRIES },
      },
    },
    numberTraits: {
      optional: true,
      shape: {
        kind: 'map',
        min: 1,
        max: MAX_TRAIT_ENTRIES,
        keyMax: MAX_TRAIT_TEXT,
        value: { kind: 'tuple', of: [NUMBER, NUMBER] },
      },
    },
  },
};

/** `[{ traitType, value }]` (strings), at most 50; an empty list is no filter */
export const TRAITS_QUERY_LIST_SHAPE: JsonShape = {
  kind: 'list',
  min: 0,
  max: MAX_TRAIT_ENTRIES,
  of: { kind: 'record', fields: { traitType: { shape: TEXT }, value: { shape: TEXT } } },
};

/** validator name (class-validator `ValidateBy` name, as route-matrix.json lists it) -> shape */
export const JSON_QUERY_SHAPES = {
  isTraitQuery: TRAIT_QUERY_SHAPE,
  isTraitsQueryList: TRAITS_QUERY_LIST_SHAPE,
} as const satisfies Record<string, JsonShape>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

/** `value` has `shape` (see JsonShape) */
export const matchesShape = (shape: JsonShape, value: unknown): boolean => {
  switch (shape.kind) {
    case 'text':
      return isText(value, shape.max);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'list':
      return (
        Array.isArray(value) &&
        value.length >= shape.min &&
        value.length <= shape.max &&
        value.every((item) => matchesShape(shape.of, item))
      );
    case 'tuple':
      return (
        Array.isArray(value) &&
        value.length === shape.of.length &&
        shape.of.every((item, i) => matchesShape(item, value[i]))
      );
    case 'map': {
      if (!isPlainObject(value)) return false;
      const entries = Object.entries(value);
      return (
        entries.length >= shape.min &&
        entries.length <= shape.max &&
        entries.every(([key, item]) => isText(key, shape.keyMax) && matchesShape(shape.value, item))
      );
    }
    case 'record': {
      if (!isPlainObject(value)) return false;
      const keys = Object.keys(value);
      if (!keys.every((k) => Object.prototype.hasOwnProperty.call(shape.fields, k))) return false;
      if (keys.length < (shape.minKeys ?? 0)) return false;
      return Object.entries(shape.fields).every(([key, field]) =>
        value[key] === undefined ? field.optional === true && !(key in value) : matchesShape(field.shape, value[key]),
      );
    }
  }
};
