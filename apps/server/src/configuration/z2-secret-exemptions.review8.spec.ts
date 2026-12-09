/**
 * Review 8, Z2: `NOT_A_SECRET` exempted any letters+underscore value
 * (`[a-z]+_[a-z_]+`) and any 1-6 digit number from redaction, from the
 * too-short report and from the boot canary, whatever the variable was
 * called: `JWT_SECRET=correct_horse_battery_staple_prod_key` was written to
 * the logs in clear and the self-test never looked at it; `REDIS_PASSWORD=123456`
 * was neither redacted nor reported.
 *
 * Rule now: a variable whose NAME marks its value as a secret (key, secret,
 * password, token, private key, mnemonic, credentials) gets no "looks like
 * an identifier / a number / an origin" exemption, only the exact literals
 * true/false/yes/no/on/off/none/null/undefined. Every such variable with a
 * value is canary-tested at boot, or reported (production refuses to start);
 * a value of 1-7 characters is a boot error in production.
 *
 * Property test: fast-check (already a dev dependency), fixed seed.
 */
import * as fc from 'fast-check';
import { loadSecretList, secretValuesOf } from './log-secrets';
import { REDACTED, redactText, setSecretSourceForTests } from '@/core/log/redact';
import { enforceRedactionSelfTest, replacedWhole, runRedactionSelfTest } from '@/core/log/redaction-self-test';

declare const describe: any, it: any, expect: any, afterEach: any;

afterEach(() => setSecretSourceForTests());

const SECRET_NAMES = [
  'JWT_SECRET',
  'AUTH_COOKIE_SECRET',
  'SSR_FORWARD_SECRET',
  'POSTGRES_PASSWORD',
  'REDIS_PASSWORD',
  'PGPASSWORD',
  'ALCHEMY_API_KEY',
  'MORAILS_API_BACKUP_KEY',
  'OPERATOR_TOKEN',
  'PRIVATE_KEY',
  'WALLET_MNEMONIC',
  'GCP_CREDENTIALS',
];
const LITERALS = ['true', 'false', 'yes', 'no', 'on', 'off', 'none', 'null', 'undefined'];

/** the self-test and the redactor over `env`, as a process loads it */
const boot = (env: Record<string, string>) => {
  setSecretSourceForTests(() => secretValuesOf(env));
  return runRedactionSelfTest(env);
};
/** replaced whole, nothing of it left: no character of it in the line, one REDACTED */
const redactedWhole = (v: string) => {
  const line = redactText(`canary-prefix ${v} canary-suffix`);
  return replacedWhole(v) && !line.includes(v) && line.split(REDACTED).length === 2;
};

describe('Z2: a secret-named variable has no "looks like an identifier" exemption', () => {
  it('JWT_SECRET=correct_horse_battery_staple_prod_key is redacted and canary-tested', () => {
    const env = { JWT_SECRET: 'correct_horse_battery_staple_prod_key' };
    expect(secretValuesOf(env)).toContain(env.JWT_SECRET);
    const result = boot(env);
    expect(loadSecretList(env).byName.get('JWT_SECRET')).toEqual([env.JWT_SECRET]);
    expect(redactedWhole(env.JWT_SECRET)).toBe(true);
    expect(result.survived).toEqual([]);
  });

  it('a short numeric or identifier password is a boot error in production', () => {
    for (const value of ['123456', 'ab_cd', 'x', 'p_w']) {
      const env = { REDIS_PASSWORD: value };
      expect(boot(env).tooShort).toEqual(['REDIS_PASSWORD']);
      expect(() => enforceRedactionSelfTest('test', { nodeEnv: 'production', source: env })).toThrow(/REDIS_PASSWORD/);
    }
  });

  it('only the exact literals are exempt (not redacted, not reported)', () => {
    for (const literal of [...LITERALS, 'TRUE', 'False']) {
      const env = { ALCHEMY_API_KEY: literal };
      expect(secretValuesOf(env)).toEqual([]);
      expect(boot(env)).toEqual({ survived: [], unparsable: [], tooShort: [], uncovered: [] });
    }
  });

  it('every secret-named variable with a value is canary-tested, or production refuses to start', () => {
    // a parser that lists nothing for a value: the variable is not covered
    const env = { OPERATOR_TOKEN: 'op-token-0123456789abcdef' };
    const list = loadSecretList(env, () => []);
    expect((list as { uncovered?: string[] }).uncovered).toEqual(['OPERATOR_TOKEN']);
  });

  it('settings named like secrets but not secret-valued keep their exemptions (AUTH_*, URLs)', () => {
    const env = {
      AUTH_COOKIE_SAMESITE: 'lax',
      AUTH_LOCAL_COOKIE: 'false',
      AUTH_COOKIE_DOMAIN: 'none',
      APP_URL: 'https://app.example.com',
      AUTH_JWT_COOKIE_KEY: 'marketplace_auth',
    };
    expect(boot(env)).toEqual({ survived: [], unparsable: [], tooShort: [], uncovered: [] });
  });
});

/** generated secrets of every character class, length >= 8 */
const CLASSES: Record<string, string> = {
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  identifier: 'abcdefghijklmnopqrstuvwxyz_',
  upperIdentifier: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ_',
  hex: '0123456789abcdef',
  base64: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=',
  dashed: 'abc-_.~0123',
  punctuation: '!#$%&*+,-./:;<=>?@[]^_`{|}~',
  quotes: `"'\\ab1`,
  spaces: 'ab c\td9',
  unicode: 'é漢😀ñü',
};

const secretOf = (cls: string, min = 8, max = 48) =>
  fc
    .array(fc.constantFrom(...Array.from(CLASSES[cls])), { minLength: min, maxLength: max })
    .map((chars) => chars.join(''))
    .filter((v) => v.trim() === v && v.length >= min && v.length <= max && !LITERALS.includes(v.toLowerCase()));

const classArb = fc.constantFrom(...Object.keys(CLASSES));

describe('Z2 property: every generated secret of every class is redacted and canary-tested', () => {
  it('long enough: listed under its variable, replaced whole, no canary survives', () => {
    fc.assert(
      fc.property(
        classArb.chain((cls) => fc.tuple(fc.constant(cls), secretOf(cls))),
        fc.constantFrom(...SECRET_NAMES),
        ([, secret], name) => {
          const env = { [name]: secret };
          const result = boot(env);
          expect(loadSecretList(env).byName.get(name)).toContain(secret);
          expect(redactedWhole(secret)).toBe(true);
          expect(result).toEqual({ survived: [], unparsable: [], tooShort: [], uncovered: [] });
        },
      ),
      { seed: 20261208, numRuns: 120 },
    );
  });

  it('1-7 characters: reported too short (a boot error in production), whatever the class', () => {
    fc.assert(
      fc.property(
        classArb.chain((cls) => secretOf(cls, 1, 7)),
        fc.constantFrom(...SECRET_NAMES),
        (secret, name) => {
          const env = { [name]: secret };
          expect(loadSecretList(env).tooShort).toEqual([name]);
          expect(() => enforceRedactionSelfTest('test', { nodeEnv: 'production', source: env })).toThrow(
            new RegExp(name),
          );
        },
      ),
      { seed: 20261208, numRuns: 200 },
    );
  });
});
