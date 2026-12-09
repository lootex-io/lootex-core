import { execFileSync } from 'node:child_process';
import { apiBaseUrl } from './harness';

/**
 * Hostile input for the public HTTP API (review 3, SQL class / T1).
 *
 * A request built from these must never be a 5xx and must never make the API
 * log a database error: a malformed value is a 4xx (validation) or an empty
 * result, and a value that reaches SQL is a bound value, never SQL text.
 */

/** strings an attacker puts where a string is expected */
export const HOSTILE_STRINGS: readonly [label: string, value: string][] = [
  ['quote', "'"],
  ['backslash-quote', "\\'"],
  ['two quotes', "''"],
  ['dollar quote', '$$'],
  ['dollar param', '$1'],
  ['line comment', '--'],
  ['block comment open', '/*'],
  ['block comment close', '*/'],
  ['semicolon', ';'],
  ['percent', '%'],
  ['underscore', '_'],
  ['backslash', '\\'],
  ['U+2018', '‘'],
  ['U+2019', '’'],
  ['U+201C', '“'],
  ['U+201D', '”'],
  ['U+FF07', '＇'],
  ['NUL', 'a\u0000b'],
  ['10k chars', 'x'.repeat(10_000)],
  ['breakout', "x') THEN 1 ELSE 2 END, (SELECT pg_sleep(0)) --"],
  ['empty', ''],
  ['comma only', ','],
  ['json', '{"a":1}'],
];

/** numbers out of range where a number / page / limit / chain id is expected */
export const HOSTILE_NUMBERS: readonly [label: string, value: string][] = [
  ['negative', '-1'],
  ['zero', '0'],
  ['huge', '99999999999999999999999999'],
  ['float', '1.5'],
  ['exponent', '1e309'],
  ['NaN', 'NaN'],
  ['hex', '0x10'],
];

export type Variant = { label: string; query: string };

/** every hostile form of one query parameter, as a query-string fragment */
export const hostileVariants = (param: string): Variant[] => {
  const e = encodeURIComponent;
  return [
    ...[...HOSTILE_STRINGS, ...HOSTILE_NUMBERS].map(([label, value]) => ({
      label,
      query: `${e(param)}=${e(value)}`,
    })),
    // an array where a string is expected
    { label: 'array', query: `${e(param)}=a&${e(param)}=b` },
    { label: 'array of hostile', query: `${e(param)}=${e("'")}&${e(param)}=${e('\\')}` },
    // an object where a string is expected
    { label: 'object', query: `${e(`${param}[a]`)}=1` },
    { label: 'nested object', query: `${e(`${param}[a][b]`)}=1&${e(`${param}[c]`)}=${e("'")}` },
  ];
};

/**
 * Wrong-type shapes of one query parameter (fourth review B2 / U12): what
 * Express's query parser (qs) turns into an array, an object, a nested
 * object, a number-looking or boolean-looking string, a duplicate. `valid` is
 * a valid value of the parameter, sent first in the duplicate.
 */
export const wrongTypeVariants = (param: string, valid = 'x'): Variant[] => {
  const e = encodeURIComponent;
  const p = e(param);
  return [
    { label: 'bracket array', query: `${p}[]=x&${p}[]=y` },
    { label: 'indexed array', query: `${p}[0]=x&${p}[1]=y` },
    { label: 'one-element array', query: `${p}[]=${e(valid)}` },
    { label: 'sparse array', query: `${p}[5]=x` },
    { label: 'long array', query: Array.from({ length: 100 }, (_, i) => `${p}=${i}`).join('&') },
    { label: 'object $or', query: `${p}[$or]=1` },
    { label: 'object __proto__', query: `${p}[__proto__][x]=1` },
    { label: 'object toString', query: `${p}[toString]=1` },
    { label: 'deep object', query: `${p}[a][b][c][d][e][f][g]=1` },
    { label: 'array of objects', query: `${p}[0][a]=1&${p}[1][b]=2` },
    { label: 'number', query: `${p}=1` },
    { label: 'boolean', query: `${p}=true` },
    { label: 'boolean false', query: `${p}=false` },
    { label: 'null', query: `${p}=null` },
    { label: 'undefined', query: `${p}=undefined` },
    { label: 'bare key', query: p },
    { label: 'duplicate key', query: `${p}=${e(valid)}&${p}=x` },
    { label: 'duplicate valid', query: `${p}=${e(valid)}&${p}=${e(valid)}` },
    { label: '10 kB', query: `${p}=${'x'.repeat(10_240)}` },
    { label: 'address 0x\\', query: `${p}=${e('0x\\')}` },
    { label: 'address 0x + 40 non-hex', query: `${p}=${e(`0x${'g'.repeat(40)}`)}` },
  ];
};

/** JSON values for a body field: the corpus as strings plus every JSON type */
export const HOSTILE_JSON_VALUES: readonly [label: string, value: unknown][] = [
  ...HOSTILE_STRINGS,
  ...HOSTILE_NUMBERS,
  ['number', 1],
  ['negative number', -1],
  ['float', 1.5],
  ['huge number', 1e308],
  ['unsafe integer', 2 ** 53 + 1],
  ['true', true],
  ['false', false],
  ['null', null],
  ['empty array', []],
  ['array of strings', ['x', 'y']],
  ['array of numbers', [1, 2]],
  ['nested array', [[['x']]]],
  ['empty object', {}],
  ['object', { a: 1 }],
  ['nested object', { a: { b: { c: 1 } } }],
  ['object $or', { $or: [1] }],
  ['object toString', { toString: 'x', toLowerCase: 'y' }],
  ['10 kB string', 'x'.repeat(10_240)],
  ['long array', Array.from({ length: 1000 }, (_, i) => i)],
];

/** hostile values for a path segment (no array / object forms) */
export const hostilePathSegments = (): Variant[] =>
  [...HOSTILE_STRINGS, ...HOSTILE_NUMBERS]
    // an empty segment, `.` or `..` is a different route, not a value
    .filter(([, value]) => value !== '')
    .map(([label, value]) => ({ label, query: encodeURIComponent(value) }));

/** `json`: the request body, sent as `application/json` (raw text, so it may be malformed) */
export type Probe = { method: string; url: string; label: string; json?: string };
export type Answer = Probe & { status: number; body: string };

export const api = (pathAndQuery: string) => `${apiBaseUrl}/v3/${pathAndQuery}`;

/** sends the probes, `concurrency` at a time */
export const send = async (probes: Probe[], concurrency = 8): Promise<Answer[]> => {
  const answers: Answer[] = [];
  let next = 0;
  const worker = async () => {
    while (next < probes.length) {
      const probe = probes[next++];
      try {
        const response = await fetch(probe.url, {
          method: probe.method,
          headers: {
            accept: 'application/json',
            ...(probe.json === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(probe.json === undefined ? {} : { body: probe.json }),
          signal: AbortSignal.timeout(30_000),
        });
        answers.push({ ...probe, status: response.status, body: await response.text() });
      } catch (error) {
        answers.push({ ...probe, status: 599, body: String(error) });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return answers;
};

/** the API container's log since `since` (ISO time) */
export const apiLogSince = (since: string): string => {
  try {
    return execFileSync('docker', ['logs', `${process.env.E2E_PROJECT ?? 'lootex-e2e'}-backend-api-1`, '--since', since], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error: any) {
    // docker logs writes the container's stderr to stderr
    return `${error?.stdout ?? ''}${error?.stderr ?? ''}`;
  }
};

/** what a database error looks like in the API log or in a response */
export const SQL_ERROR =
  /DatabaseError|syntax error at or near|unterminated (quoted|dollar)|invalid input syntax|invalid byte sequence|invalid message format|operator does not exist|out of range|must not be negative/i;

/** a response that discloses internals */
export const DISCLOSURE = /SequelizeDatabaseError|DatabaseError|"sql"\s*:|\bSELECT\b[\s\S]+\bFROM\b|"stack"\s*:|at \S+ \(\/app\//;

/** what in a log entry's text (header + stack) says the database or the code failed */
export const FAILURE_IN_ENTRY =
  /Query\.run|injectReplacements|Sequelize\w*Error|DatabaseError|TypeError|ReferenceError/;

/**
 * The log entries that report a database error or a 500 caused by one (or by
 * a TypeError): the global exception filter logs
 * `[time] ERROR (pid): [<correlationId>] GET … 500: Error` followed by the
 * stack, sometimes without the PostgreSQL message. Reported by their first
 * line, de-duplicated, at most `max`.
 */
export const sqlErrorsIn = (log: string, max = 40) => {
  const found = new Set<string>();
  const entries: { header: string; text: string[] }[] = [];
  for (const line of log.split('\n')) {
    const m = /^\[[\d:.]+\] [A-Z]+ \(\d+\): (.*)$/.exec(line);
    if (m) entries.push({ header: m[1], text: [line] });
    else entries[entries.length - 1]?.text.push(line);
  }
  for (const { header, text } of entries) {
    const body = text.join('\n');
    const is500 = / 500: /.test(header);
    if (SQL_ERROR.test(body) || (is500 && FAILURE_IN_ENTRY.test(body))) {
      found.add(header.slice(0, 300));
    }
  }
  return [...found].slice(0, max);
};
