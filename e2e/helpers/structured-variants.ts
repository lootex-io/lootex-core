import {
  JSON_QUERY_SHAPES,
  type JsonShape,
} from '../../apps/server/src/common/validators/json-query-shapes';

/**
 * Review 8, CLASS C(i) / Z8: STRUCTURED variants of a JSON-valued query
 * parameter, generated from the shape its validator is derived from
 * (apps/server/src/common/validators/json-query-shapes.ts), never written by
 * hand per route.
 *
 * Walks the shape and, at every node, replaces that node of a valid value
 * with: wrong leaf types (null, boolean, number, text, [], {}); for a list
 * or map: empty, one over the maximum; for a tuple: every wrong arity; for a
 * record: no keys, each key alone, an unknown key, each required key
 * missing; for a map key: empty, too long, `__proto__`; for a number: 1e308,
 * -1e308, -0, 5e-324, 2^53+1, a 79-digit integer literal, 1e400 (JSON.parse
 * makes it Infinity), "NaN" / "Infinity" / "1" as strings; for a text: empty,
 * one over the maximum, a quote. The valid value and a reversed number range
 * are included too.
 *
 * The server must answer none of them with a 5xx (a variant that is a valid
 * value may answer 2xx; one that is not is a 400).
 */

/** a JSON number written exactly as `text` (JSON.stringify cannot write 1e400 or 79 digits) */
class RawNumber {
  constructor(readonly text: string) {}
}

export type StructuredVariant = { label: string; json: string };

const toJson = (value: unknown): string =>
  JSON.stringify(value, (_k, v) => (v instanceof RawNumber ? `@@raw@@${v.text}` : v)).replace(
    /"@@raw@@([-+.0-9e]*)"/g,
    '$1',
  );

const WRONG_TYPES: [string, unknown][] = [
  ['null', null],
  ['true', true],
  ['number 0', 0],
  ['text', 'x'],
  ['empty array', []],
  ['empty object', {}],
];

const EXTREME_NUMBERS: [string, unknown][] = [
  ['1e308', 1e308],
  ['-1e308', -1e308],
  ['-0', new RawNumber('-0')],
  ['5e-324', 5e-324],
  ['2^53+1', new RawNumber(String(2 ** 53 + 1))],
  ['79-digit integer', new RawNumber('9'.repeat(79))],
  ['1e400 (Infinity after JSON.parse)', new RawNumber('1e400')],
  ['-1e400', new RawNumber('-1e400')],
  ['61 nines . 18 nines', new RawNumber(`${'9'.repeat(61)}.${'9'.repeat(18)}`)],
  ['"NaN"', 'NaN'],
  ['"Infinity"', 'Infinity'],
  ['"1" (a string)', '1'],
];

/** a valid value of `shape` */
export const sampleOf = (shape: JsonShape): unknown => {
  switch (shape.kind) {
    case 'text':
      return 'x';
    case 'number':
      return 1;
    case 'list':
      return Array.from({ length: Math.max(1, shape.min) }, () => sampleOf(shape.of));
    case 'tuple':
      return shape.of.map((s, i) => (s.kind === 'number' ? i + 1 : sampleOf(s)));
    case 'map':
      return Object.fromEntries(Array.from({ length: Math.max(1, shape.min) }, (_, i) => [`k${i}`, sampleOf(shape.value)]));
    case 'record':
      return Object.fromEntries(
        Object.entries(shape.fields)
          .filter(([, f]) => !f.optional)
          .map(([k, f]) => [k, sampleOf(f.shape)])
          .concat(
            // a record whose keys are all optional but which needs some: the first ones
            Object.entries(shape.fields)
              .filter(([, f]) => f.optional)
              .slice(0, Math.max(0, (shape.minKeys ?? 0) - Object.values(shape.fields).filter((f) => !f.optional).length))
              .map(([k, f]) => [k, sampleOf(f.shape)]),
          ),
      );
  }
};

/** replacements of a node of `shape` (as values), with labels */
const nodeMutations = (shape: JsonShape): [string, unknown][] => {
  const out: [string, unknown][] = WRONG_TYPES.filter(([label]) => {
    // the empty forms are listed per kind below
    if (shape.kind === 'list' || shape.kind === 'tuple') return label !== 'empty array';
    if (shape.kind === 'map' || shape.kind === 'record') return label !== 'empty object';
    if (shape.kind === 'text') return label !== 'text';
    if (shape.kind === 'number') return label !== 'number 0';
    return true;
  });
  switch (shape.kind) {
    case 'text':
      out.push(['empty text', ''], [`${shape.max + 1} chars`, 'x'.repeat(shape.max + 1)], ['quote', "'"], ['backslash', '\\']);
      break;
    case 'number':
      out.push(...EXTREME_NUMBERS);
      break;
    case 'list': {
      out.push(['empty array', []], [`${shape.max + 1} items`, Array.from({ length: shape.max + 1 }, () => sampleOf(shape.of))]);
      break;
    }
    case 'tuple': {
      const full = sampleOf(shape) as unknown[];
      for (let n = 0; n <= shape.of.length + 1; n++) {
        if (n === shape.of.length) continue;
        const value = n <= full.length ? full.slice(0, n) : [...full, sampleOf(shape.of[0])];
        out.push([`arity ${n}`, value]);
      }
      if (shape.of.every((s) => s.kind === 'number')) out.push(['reversed', [...full].reverse()]);
      break;
    }
    case 'map': {
      const v = sampleOf(shape.value);
      out.push(
        ['empty object', {}],
        [`${shape.max + 1} keys`, Object.fromEntries(Array.from({ length: shape.max + 1 }, (_, i) => [`k${i}`, v]))],
        ['empty key', { '': v }],
        [`${shape.keyMax + 1}-char key`, { ['x'.repeat(shape.keyMax + 1)]: v }],
        ['quote key', { "'": v }],
        // JSON.parse makes "__proto__" an own key (an object literal would set the prototype)
        ['__proto__ key', JSON.parse(`{"__proto__":${toJson(v)}}`)],
        ['an array instead', [v]],
      );
      break;
    }
    case 'record': {
      out.push(['empty object', {}], ['unknown key', { ...(sampleOf(shape) as object), zz: 1 }]);
      for (const [key, field] of Object.entries(shape.fields)) {
        out.push([`only ${key}`, { [key]: sampleOf(field.shape) }]);
        if (!field.optional) {
          const without = { ...(sampleOf(shape) as Record<string, unknown>) };
          delete without[key];
          out.push([`missing ${key}`, without]);
        }
      }
      out.push([
        'every key',
        Object.fromEntries(Object.entries(shape.fields).map(([k, f]) => [k, sampleOf(f.shape)])),
      ]);
      break;
    }
  }
  return out;
};

/** every variant: at each node of `shape`, each mutation, inside an otherwise valid value */
const variantsOf = (shape: JsonShape, path: string): [string, unknown][] => {
  const here = nodeMutations(shape).map(([label, v]) => [`${path || '$'}: ${label}`, v] as [string, unknown]);
  const inner: [string, unknown][] = [];
  const wrap = (children: [string, unknown][], put: (v: unknown) => unknown) =>
    children.forEach(([label, v]) => inner.push([label, put(v)]));
  switch (shape.kind) {
    case 'list':
      wrap(variantsOf(shape.of, `${path}[0]`), (v) => [v]);
      break;
    case 'tuple':
      shape.of.forEach((s, i) => {
        const full = sampleOf(shape) as unknown[];
        wrap(variantsOf(s, `${path}[${i}]`), (v) => full.map((x, j) => (j === i ? v : x)));
      });
      break;
    case 'map':
      wrap(variantsOf(shape.value, `${path}.k0`), (v) => ({ k0: v }));
      break;
    case 'record':
      for (const [key, field] of Object.entries(shape.fields)) {
        wrap(variantsOf(field.shape, `${path}.${key}`), (v) => ({
          ...(sampleOf(shape) as object),
          [key]: v,
        }));
      }
      break;
    default:
      break;
  }
  return [...here, ...inner];
};

/** the structured variants of a parameter checked by `validator`, or undefined when it is not JSON-valued */
export const structuredVariants = (validator: string): StructuredVariant[] | undefined => {
  const shape = (JSON_QUERY_SHAPES as Record<string, JsonShape>)[validator];
  if (!shape) return undefined;
  return [['valid', sampleOf(shape)] as [string, unknown], ...variantsOf(shape, '')].map(([label, value]) => ({
    label,
    json: toJson(value),
  }));
};

export const JSON_VALIDATORS = Object.keys(JSON_QUERY_SHAPES);

/**
 * Validators of scalar (or list-of-scalar) parameters, which the hostile and
 * wrong-type corpora cover. A validator in route-matrix.json that is in
 * neither this list nor JSON_QUERY_SHAPES fails the matrix: classify it.
 */
export const SCALAR_VALIDATORS = [
  'Function',
  'arrayMaxSize',
  'arrayMinSize',
  'conditionalValidation',
  'isArray',
  'isBoolean',
  'isCanonicalUint256',
  'isEnum',
  'isEthereumAddress',
  'isFeePercent',
  'isIn',
  'isInt',
  'isIso8601',
  'isNotEmpty',
  'isNumber',
  'isNumberString',
  'isObject',
  'isStoredUrl',
  'isString',
  'isUint256Salt',
  'matches',
  'max',
  'maxLength',
  'min',
  'nestedValidation',
];
