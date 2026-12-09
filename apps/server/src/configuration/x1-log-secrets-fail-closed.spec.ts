/**
 * Review 6, X1: loading the secret list of the log redactor never fails
 * open. Before: `secretPartsOfUrl` called decodeURIComponent unguarded, so a
 * secret URL with a literal `%` (password `p%ssword…`) threw URIError out of
 * secretValuesOf; redact.ts's secretState() caught it and cached an EMPTY
 * list (refreshed every 5 s, failing again each time), so no env secret was
 * redacted by that process at all. Values were also comma-split whatever
 * the variable, so a secret with a `,` was only redacted in pieces.
 */
import {
  URL_LIST_ENV_NAMES,
  loadSecretList,
  secretPartsOfUrl,
  secretValuesOf,
} from './log-secrets';
import { REDACTED, redactText, setSecretSourceForTests } from '@/core/log/redact';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, afterEach: any;

const JWT = 'jwtSecretValue0123456789abcdef0123'; // test only
const PCT_URL = 'redis://:p%ssword-9876@cache.internal:6379';

afterEach(() => setSecretSourceForTests());

describe('X1: a `%` in a secret URL does not empty the secret list', () => {
  it('secretPartsOfUrl keeps a part it cannot decode, raw', () => {
    expect(() => secretPartsOfUrl(PCT_URL)).not.toThrow();
    expect(secretPartsOfUrl(PCT_URL)).toContain('p%ssword-9876');
  });

  it('a decodable part is listed raw AND decoded', () => {
    const parts = secretPartsOfUrl('postgres://u:p%40ss%2Cword12@db:5432/x');
    expect(parts).toEqual(expect.arrayContaining(['p%40ss%2Cword12', 'p@ss,word12']));
  });

  it('the other secrets of the process are still redacted (the reviewer scenario)', () => {
    const env = { REDIS_URL: PCT_URL, JWT_SECRET: JWT };
    setSecretSourceForTests(() => secretValuesOf(env));
    expect(redactText(`signing with ${JWT}`)).toBe(`signing with ${REDACTED}`);
    expect(redactText(`connect p%ssword-9876 failed`)).not.toContain('p%ssword-9876');
  });

  it('a source that throws is never cached as an empty list: the next line retries', () => {
    let calls = 0;
    setSecretSourceForTests(() => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return [JWT];
    });
    redactText('first line'); // the source throws here
    expect(redactText(`then ${JWT}`)).toBe(`then ${REDACTED}`);
  });

  it('a source that throws later keeps the last good list', () => {
    let fail = false;
    setSecretSourceForTests(() => {
      if (fail) throw new Error('boom');
      return [JWT];
    });
    expect(redactText(JWT)).toBe(REDACTED);
    fail = true;
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 60_000; // past the refresh interval
      expect(redactText(JWT)).toBe(REDACTED);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('X1: values are comma-split only for URL-list variables', () => {
  it('a secret with a `,` is redacted whole', () => {
    const secret = 'abc,defghijk12';
    setSecretSourceForTests(() => secretValuesOf({ JWT_SECRET: secret }));
    expect(redactText(`x ${secret} y`)).toBe(`x ${REDACTED} y`);
    expect(secretValuesOf({ JWT_SECRET: secret })).toContain(secret);
  });

  it('a URL-list variable is split (each URL and its key) and listed whole', () => {
    const value = 'https://a.example/v2/KEYaaaa1111,https://b.example/v2/KEYbbbb2222';
    const values = secretValuesOf({ CHAIN_RPC_URL_MAIN: value });
    expect(values).toEqual(
      expect.arrayContaining([
        value,
        'https://a.example/v2/KEYaaaa1111',
        'KEYaaaa1111',
        'KEYbbbb2222',
      ]),
    );
  });

  it('the URL-list variables are exactly those chain.config.ts reads as lists', () => {
    const source = readFileSync(join(__dirname, '../common/utils/chain.config.ts'), 'utf8');
    const listed = new Set<string>();
    for (const m of source.matchAll(/list\(\s*process\.env\.([A-Z0-9_]+)/g)) listed.add(m[1]);
    const secretNamed = [...listed].filter((name) => /URL/.test(name));
    expect(new Set(URL_LIST_ENV_NAMES)).toEqual(new Set(secretNamed));
  });
});

describe('X1: odd values', () => {
  it.each([
    ['unicode', 'pässwörd漢字😀-1'],
    ['lone surrogate', 'abc\uD800defgh1'],
    ['quotes and backslashes', `a"b'c\\d\\"e12`],
    ['URL-reserved', 'a/b?c#d@e:f&g=h+i;j'],
    ['percent', '100%sure%zz'],
    ['very long', 'L0ng'.repeat(10_000)],
  ])('%s: listed, and loading reports no problem', (_label: string, secret: string) => {
    const list = loadSecretList({ AUTH_COOKIE_SECRET: secret, DATABASE_URL: `postgres://u:${secret}@db/x` });
    expect(list.values).toContain(secret);
    expect(list.problems).toEqual([]);
  });

  it('a variable whose value can not be parsed is still listed raw (and reported)', () => {
    const list = loadSecretList({ JWT_SECRET: JWT }, () => {
      throw new Error('parser broke');
    });
    expect(list.values).toContain(JWT);
    expect(list.problems).toEqual(['JWT_SECRET']);
  });
});
