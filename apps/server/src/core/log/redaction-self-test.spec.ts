/**
 * Review 6 (X1 / X10 class): the boot self-test of log redaction
 * (redaction-self-test.ts) and the guard that every process entry point
 * runs it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { secretValuesOf } from '@/configuration/log-secrets';
import { setSecretSourceForTests } from './redact';
import { enforceRedactionSelfTest, runRedactionSelfTest } from './redaction-self-test';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, afterEach: any;

afterEach(() => setSecretSourceForTests());

const SECRET = 'selfTestSecret-0123456789abcdef'; // test only
const env = { JWT_SECRET: SECRET, CHAIN_RPC_URL_MAIN: `https://rpc.example/v2/KEYabc12345678` };

describe('redaction self-test', () => {
  it('a working redactor: no problem, no warning', () => {
    setSecretSourceForTests(() => secretValuesOf(env));
    const warnings: string[] = [];
    const result = enforceRedactionSelfTest('test', { nodeEnv: 'production', source: env, warn: (m) => warnings.push(m) });
    expect(result).toEqual({ survived: [], unparsable: [], tooShort: [], uncovered: [] });
    expect(warnings).toEqual([]);
  });

  it('a redactor that does not know a secret: production refuses, naming the variable, never the value', () => {
    setSecretSourceForTests(() => []); // the redactor lost its list (the X1 failure)
    let message = '';
    try {
      enforceRedactionSelfTest('test', { nodeEnv: 'production', source: env });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/refusing to start in production/);
    expect(message).toContain('JWT_SECRET');
    expect(message).not.toContain(SECRET);
  });

  it('development warns loudly and starts', () => {
    setSecretSourceForTests(() => []);
    const warnings: string[] = [];
    const result = enforceRedactionSelfTest('test', { nodeEnv: 'development', source: env, warn: (m) => warnings.push(m) });
    expect(result.survived).toContain('JWT_SECRET');
    expect(warnings.join('')).toMatch(/LOG REDACTION SELF-TEST/);
    expect(warnings.join('')).not.toContain(SECRET);
  });

  it('a secret redacted only in pieces (the old comma split) is caught', () => {
    const withComma = { JWT_SECRET: 'abc,defghijk12' };
    setSecretSourceForTests(() => ['defghijk12']); // what the old loader listed
    expect(runRedactionSelfTest(withComma).survived).toEqual(['JWT_SECRET']);
  });

  it('a secret source that throws: production refuses', () => {
    setSecretSourceForTests(() => {
      throw new URIError('URI malformed');
    });
    expect(runRedactionSelfTest(env).loadFailed).toBe('URIError');
    expect(() => enforceRedactionSelfTest('test', { nodeEnv: 'production', source: env })).toThrow(
      /secret list could not be loaded \(URIError\)/,
    );
  });

  it('a secret too short to redact: production refuses', () => {
    const short = { POSTGRES_PASSWORD: 'pw1' };
    setSecretSourceForTests(() => secretValuesOf(short));
    expect(runRedactionSelfTest(short).tooShort).toEqual(['POSTGRES_PASSWORD']);
    expect(() => enforceRedactionSelfTest('test', { nodeEnv: 'production', source: short })).toThrow(/POSTGRES_PASSWORD/);
  });

  // review 7 (open item of review 6): the prod profile exercises the
  // refusal through this test-only switch (scripts/prod-profile-check.sh)
  it('LOG_REDACTION_PROVE_BREAK plants a secret the redactor can not know: it survives, production refuses', () => {
    const broken = { ...env, LOG_REDACTION_PROVE_BREAK: 'survive' };
    setSecretSourceForTests(() => secretValuesOf(broken));
    expect(runRedactionSelfTest(broken)).toEqual({
      survived: ['LOG_REDACTION_PROVE_BREAK'],
      unparsable: [],
      tooShort: [],
      uncovered: [],
    });
    expect(() => enforceRedactionSelfTest('test', { nodeEnv: 'production', source: broken })).toThrow(
      /refusing to start in production: log redaction self-test failed: a canary built from the value of LOG_REDACTION_PROVE_BREAK survived/,
    );
    // without it: the same environment passes (the switch is the only cause)
    setSecretSourceForTests(() => secretValuesOf(env));
    expect(runRedactionSelfTest(env).survived).toEqual([]);
  });

  it('LOG_REDACTION_PROVE_BREAK is not itself a secret-named variable (it can not change what is redacted)', () => {
    expect(secretValuesOf({ LOG_REDACTION_PROVE_BREAK: 'survive-0123456789' })).toEqual([]);
  });

  it('settings that are not secrets are not reported as too short', () => {
    const settings = { AUTH_COOKIE_SAMESITE: 'lax', READ_ONLY_GUARD: 'throw', AUTH_LOCAL_COOKIE: 'true', JWT_ALGORITHM: 'HS256' };
    setSecretSourceForTests(() => secretValuesOf(settings));
    expect(runRedactionSelfTest(settings)).toEqual({ survived: [], unparsable: [], tooShort: [], uncovered: [] });
  });
});

describe('guard: every server process entry point runs the self-test before building its app', () => {
  const srcDir = join(__dirname, '../..');
  const entryPoints = readdirSync(srcDir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .filter((f) => /NestFactory\.create\b/.test(readFileSync(join(srcDir, f), 'utf8')));

  it('the entry points are the known three (a new one must be added here and wired)', () => {
    expect(entryPoints.sort()).toEqual(['event-poller-nft-transfer.ts', 'event-poller.ts', 'main.ts']);
  });

  it.each(['event-poller-nft-transfer.ts', 'event-poller.ts', 'main.ts'])('%s', (file: string) => {
    const text = readFileSync(join(srcDir, file), 'utf8');
    const test = text.indexOf('enforceRedactionSelfTest(');
    expect(test).toBeGreaterThan(0);
    expect(test).toBeLessThan(text.indexOf('NestFactory.create'));
  });
});
