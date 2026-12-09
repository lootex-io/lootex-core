/**
 * Review 6, X8 guard: no statement of apps/server/src casts or decodes a
 * stored value except through core/dao/castable.ts (why: castable.ts;
 * proof against Postgres: castable.dbtest.ts).
 *
 * Found in a source file (tests and test-support excluded):
 *   - `convert_from(`                      bytea -> text, raises on invalid UTF-8 / NUL
 *   - SQL `decode(`                        raises on bad input
 *   - `::numeric` / `::bigint` / `::int` / `::decimal` ...  (a cast that raises)
 *   - `CAST(x AS numeric | bigint | integer | decimal ...)`
 *   - Sequelize `cast(col(...), 'DECIMAL ...')`
 * A cast of a bind parameter (`:name::numeric`, `CAST(:name AS numeric)`,
 * `ARRAY[:name]::int[]`) is allowed: the value was validated in TypeScript.
 * Anything else must be in EXEMPT below with the reason it can not raise
 * (a typed integer column, an aggregate); review each new entry.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '../..');

/** file (relative to src) + a substring of the matched cast: why this cast can not raise */
const EXEMPT: { file: string; text: string; why: string }[] = [
  { file: 'core/dao/event-poller.dao.ts', text: 'from_block::int', why: 'poller_progress block columns are integers written by the poller' },
  { file: 'core/dao/event-poller.dao.ts', text: 'block::int', why: 'poller range target block: an integer column' },
  { file: 'core/dao/poller-dead-letter-dao.ts', text: 'block_number::int', why: 'poller_dead_letter.block_number: an integer column' },
  { file: 'core/dao/poller-dead-letter-dao.ts', text: 'd.attempts)::numeric', why: 'power(2, n) of an integer column' },
  { file: 'core/dao/poller-dead-letter-dao.ts', text: 'd.transient_failures)::numeric', why: 'power(2, n) of an integer column' },
  { file: 'core/order-state/order-state.service.ts', text: 'count(*)::int', why: 'an aggregate count' },
  { file: 'core/order-state/order-state.service.ts', text: ')::bigint', why: 'GREATEST of poller_progress integer columns' },
  { file: 'tasks/order-sync/order.sync.service.ts', text: 'now()))::bigint', why: 'the database clock' },
  { file: 'core/order-shape/net-price.ts', text: 'so.per_price::numeric', why: 'seaport_order.per_price is a real column' },
  { file: 'api/v3/order/order.service.ts', text: 'seaport_order_history.price::NUMERIC', why: 'seaport_order_history.price is a real column' },
]

const PATTERNS: [string, RegExp][] = [
  ['convert_from', /convert_from\s*\(/gi],
  ['SQL decode', /(?<![.\w])decode\s*\(/g],
  ['cast', /(\S{0,40})::\s*(numeric|decimal|bigint|int8|int4|integer|int|smallint|real|float\d*|double precision)\b/gi],
  ['CAST(.. AS number)', /CAST\s*\(\s*([^()]*?(?:\([^()]*\)[^()]*?)*)\s+AS\s+(numeric|decimal|bigint|int8|int4|integer|int|smallint|real|float\d*|double precision)\b/gi],
  ['Sequelize cast', /\bcast\s*\(\s*col\s*\(/g],
];

/** a bind parameter, or a value made of bind parameters only */
const isParameter = (operand: string) => /(\[:\w+\]|(^|[^:\w]):\w+)\)?$/.test(operand.trim());

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'test-support' ? [] : sourceFiles(full);
    return /\.ts$/.test(name) && !/\.(spec|dbtest|test)\.ts$/.test(name) ? [full] : [];
  });

/** every cast / decode outside castable.ts that is neither a parameter nor exempt */
export const unguardedCasts = (files = sourceFiles(SRC)): string[] => {
  const found: string[] = [];
  for (const full of files) {
    const file = relative(SRC, full);
    if (file === 'core/dao/castable.ts') continue;
    const lines = readFileSync(full, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return; // a comment
      for (const [kind, pattern] of PATTERNS) {
        for (const match of line.matchAll(pattern)) {
          if ((kind === 'cast' || kind === 'CAST(.. AS number)') && isParameter(match[1] ?? '')) continue;
          if (EXEMPT.some((e) => e.file === file && match[0].includes(e.text))) continue;
          found.push(`${file}:${index + 1} ${kind}: ${line.trim().slice(0, 140)}`);
        }
      }
    });
  }
  return found;
};

describe('X8: casts and decodes of stored values go through core/dao/castable.ts', () => {
  it('no source file casts or decodes a stored value by hand', () => {
    expect(unguardedCasts()).toEqual([]);
  });

  it('the guard sees each shape it is about (and lets parameters through)', () => {
    const { writeFileSync, mkdtempSync } = jest.requireActual('fs');
    const { tmpdir } = jest.requireActual('os');
    const dir = mkdtempSync(join(tmpdir(), 'castable-guard-'));
    const probe = join(dir, 'probe.ts');
    writeFileSync(
      probe,
      [
        "const a = `SELECT lower(convert_from(soa.token, 'utf8'))`;",
        'const b = `WHERE CAST(trim(counter) AS numeric) < CAST(:newCounter AS numeric)`;',
        'const c = `MAX(value::decimal)`;',
        "const d = `decode(x, 'hex')`;",
        "const e = cast(col('quantity'), 'DECIMAL(78, 0)');",
        'const ok1 = `AND x > :remaining::numeric`;',
        'const ok2 = `ARRAY[:ids]::int[]`;',
        'const ok3 = abi.decode(data);',
      ].join('\n'),
    );
    const hits = unguardedCasts([probe]).map((h) => h.replace(/^.*?:(\d+) ([^:]+):.*$/, '$1 $2'));
    expect(hits).toEqual(['1 convert_from', '2 CAST(.. AS number)', '3 cast', '4 SQL decode', '5 Sequelize cast']);
  });

  it('every EXEMPT entry still matches a line (no stale exemption)', () => {
    for (const e of EXEMPT) {
      expect([e.file, readFileSync(join(SRC, e.file), 'utf8').includes(e.text)]).toEqual([e.file, true]);
    }
  });
});
