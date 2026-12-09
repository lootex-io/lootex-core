/**
 * Review 8, CLASS C(iii) / Z7: every accessor of core/dao/castable.ts "never
 * raises" - proved by property, against Postgres, not by argument.
 *
 * fast-check generates texts (any Unicode, and a decimal grammar biased to
 * the edges: 9s, long fractions, 60-80 integer digits, a sign, `-0`, an
 * exponent, `NaN`) and byte strings; each run sends a batch as a COLUMN
 * (`unnest($1::text[])`: a per-row value the planner cannot fold, as in a
 * real table) through every accessor in one statement. A raise fails the
 * property and fast-check shrinks it to the smallest text.
 *
 * Red: the FORMER decimalOfTextSql (kept verbatim below) raises SQLSTATE
 * 22003 on `9`x61 + `.` + `9`x18 (numeric(78,17) rounds it up to 10^61);
 * the property finds it.
 */
import * as fc from 'fast-check';
import { Sequelize } from 'sequelize-typescript';
import { QueryTypes } from 'sequelize';
import { connectTestDb } from '@/test-support/db';
import {
  DECIMAL_TYPES,
  addressInSql,
  addressIsSql,
  addressOfSql,
  byteaTextSql,
  decimalOfTextSql,
  uintOfByteaSql,
  uintOfTextSql,
} from './castable';

declare const describe: any, it: any, expect: any, beforeAll: any, afterAll: any;

/** the as-found decimalOfTextSql (review 6), verbatim but for the name */
const FORMER_decimalOfTextSql = (expressionSql: string, kind: 'N78_17' | 'N78_0' | 'NUMERIC' = 'N78_17') => {
  const DIGITS = { N78_17: '{1,61}', N78_0: '{1,78}', NUMERIC: '+' }[kind];
  const TYPE = { N78_17: 'numeric(78,17)', N78_0: 'numeric(78)', NUMERIC: 'numeric' }[kind];
  return `(CASE WHEN length(${expressionSql}) <= 200 AND (${expressionSql}) ~ '^-?[0-9]${DIGITS}([.][0-9]+)?$' THEN (${expressionSql})::${TYPE} END)`;
};

const digitString = (min: number, max: number) =>
  fc.oneof(
    fc.stringMatching(new RegExp(`^[0-9]{${min},${max}}$`)),
    fc.integer({ min, max }).map((n) => '9'.repeat(n)),
    fc.integer({ min, max }).map((n) => (n > 0 ? `1${'0'.repeat(n - 1)}` : '')),
  );

/** texts that look like decimals, biased to the edges of the types */
const decimalish = fc
  .tuple(
    fc.constantFrom('', '-', '+', ' ', '--'),
    fc.oneof(digitString(0, 3), digitString(59, 62), digitString(76, 80), digitString(0, 200)),
    fc.oneof(
      fc.constant(''),
      fc.constant('.'),
      digitString(1, 30).map((d) => `.${d}`),
      fc.integer({ min: 15, max: 20 }).map((n) => `.${'9'.repeat(n)}`),
      fc.integer({ min: 0, max: 20 }).map((n) => `.${'4'.repeat(n)}5`),
    ),
    fc.constantFrom('', '', '', 'e5', 'e-400', ' ', 'x'),
  )
  .map(([sign, int, frac, tail]) => `${sign}${int}${frac}${tail}`);

const anyText = fc.oneof(
  decimalish,
  decimalish,
  fc.constantFrom('NaN', 'Infinity', '-Infinity', '-0', '0x10', '1_000', '١٢٣', '', ' 1'),
  fc.fullUnicodeString({ maxLength: 260 }),
  fc.string({ maxLength: 260 }),
);
// Postgres text cannot hold NUL (the statement would fail, not the accessor)
const pgText = anyText.map((t) => t.replace(/\u0000/g, ''));

const bytesOf = fc.oneof(
  fc.uint8Array({ maxLength: 120 }),
  pgText.map((t) => new TextEncoder().encode(t)),
);

/** each accessor over the text column `t.v` (and the bytea column `t.b`) */
const TEXT_ACCESSORS: [string, (column: string) => string][] = [
  ['uintOfTextSql', (c) => uintOfTextSql(c)],
  ...(Object.keys(DECIMAL_TYPES) as (keyof typeof DECIMAL_TYPES)[]).map(
    (kind) => [`decimalOfTextSql ${kind}`, (c: string) => decimalOfTextSql(c, kind)] as [string, (c: string) => string],
  ),
];
const BYTEA_ACCESSORS: [string, (column: string) => string][] = [
  ['byteaTextSql', byteaTextSql],
  ['addressOfSql', addressOfSql],
  ['addressIsSql', (c) => addressIsSql(c, `'0x00000000000000000000000000000000000000aa'`)],
  ['addressIsSql (param is text of the row)', (c) => addressIsSql(c, byteaTextSql(c))],
  ['addressInSql', (c) => addressInSql(c, `'0x00000000000000000000000000000000000000aa', '0xzz'`)],
  ['uintOfByteaSql', uintOfByteaSql],
  ['decimalOfTextSql over bytea text', (c) => decimalOfTextSql(byteaTextSql(c))],
];

describe('Z7: castable accessors never raise (property, real Postgres)', () => {
  let sequelize: Sequelize;

  beforeAll(async () => {
    sequelize = await connectTestDb();
  });
  afterAll(() => sequelize.close());

  const runText = (expression: (c: string) => string, texts: string[]) =>
    sequelize.query(`SELECT (${expression('t.v')})::text AS r FROM unnest($1::text[]) AS t(v)`, {
      bind: [texts],
      type: QueryTypes.SELECT,
    });
  const runBytes = (expression: (c: string) => string, bytes: Uint8Array[]) =>
    sequelize.query(
      `SELECT (${expression('t.b')})::text AS r FROM (SELECT decode(h, 'hex') AS b FROM unnest($1::text[]) AS u(h)) t`,
      { bind: [bytes.map((b) => Buffer.from(b).toString('hex'))], type: QueryTypes.SELECT },
    );

  const NUM_RUNS = Number(process.env.CASTABLE_PROPERTY_RUNS ?? 60);

  it.each(TEXT_ACCESSORS)('%s: any text', async (_name, expression) => {
    await fc.assert(
      fc.asyncProperty(fc.array(pgText, { minLength: 1, maxLength: 100 }), async (texts) => {
        await runText(expression, texts);
      }),
      { numRuns: NUM_RUNS, seed: Number(process.env.CASTABLE_PROPERTY_SEED ?? 20261208) },
    );
  });

  it.each(BYTEA_ACCESSORS)('%s: any bytes', async (_name, expression) => {
    await fc.assert(
      fc.asyncProperty(fc.array(bytesOf, { minLength: 1, maxLength: 100 }), async (bytes) => {
        await runBytes(expression, bytes);
      }),
      { numRuns: NUM_RUNS, seed: Number(process.env.CASTABLE_PROPERTY_SEED ?? 20261208) },
    );
  });

  it('the edges: a value that rounds over the type is NULL, the largest that does not is kept', async () => {
    const n17 = (t: string) => runText((c) => decimalOfTextSql(c, 'N78_17'), [t]);
    const n0 = (t: string) => runText((c) => decimalOfTextSql(c, 'N78_0'), [t]);
    expect(await n17(`${'9'.repeat(61)}.${'9'.repeat(18)}`)).toEqual([{ r: null }]);
    expect(await n17(`-${'9'.repeat(61)}.${'9'.repeat(17)}5`)).toEqual([{ r: null }]);
    expect(await n17(`${'9'.repeat(61)}.${'9'.repeat(17)}4`)).toEqual([
      { r: `${'9'.repeat(61)}.${'9'.repeat(17)}` },
    ]);
    expect(await n0(`${'9'.repeat(78)}.5`)).toEqual([{ r: null }]);
    expect(await n0(`${'9'.repeat(78)}.4`)).toEqual([{ r: '9'.repeat(78) }]);
    expect(await n17('-0')).toEqual([{ r: '0.00000000000000000' }]);
  });

  it('red: the FORMER decimalOfTextSql raises (22003) and the property finds it', async () => {
    let failure: unknown;
    let raised = '';
    try {
      await fc.assert(
        fc.asyncProperty(fc.array(pgText, { minLength: 1, maxLength: 100 }), async (texts) => {
          try {
            await runText((c) => FORMER_decimalOfTextSql(c, 'N78_17'), texts);
          } catch (error) {
            raised = (error as Error).message;
            throw error;
          }
        }),
        { numRuns: 400, seed: Number(process.env.CASTABLE_PROPERTY_SEED ?? 20261208) },
      );
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).toMatch(/Property failed/);
    expect(raised).toMatch(/numeric field overflow/);
  });
});
