import {
  parseVisitorIp,
  secretMatches,
  throttleTracker,
} from './ssr-visitor';
import {
  authSecretProblems,
  isUsableSsrForwardSecret,
} from '@/configuration/auth-secrets';
import { resolveOptionalSecretFiles } from '@/configuration/secret-files';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

const SECRET = 'f'.repeat(16) + '0123456789abcdef0123456789abcdef'; // 48 chars, test only

describe('SSR visitor address (decision 2026-12-08)', () => {
  it('parses exactly one IPv4 / IPv6 address', () => {
    expect(parseVisitorIp('198.51.100.7')).toBe('198.51.100.7');
    expect(parseVisitorIp(' 198.51.100.7 ')).toBe('198.51.100.7');
    expect(parseVisitorIp('2001:DB8::1')).toBe('2001:db8::1');
    expect(parseVisitorIp('::ffff:198.51.100.7')).toBe('198.51.100.7');
    for (const bad of [
      undefined,
      '',
      'localhost',
      '198.51.100.7:8080',
      '198.51.100.7, 10.0.0.1',
      '256.1.1.1',
      '01.2.3.4x',
      'fe80::1%eth0',
      '1'.repeat(60),
      '198.51.100.7\n10.0.0.1',
    ]) {
      expect(parseVisitorIp(bad)).toBeUndefined();
    }
  });

  it('compares the secret in constant time over any length', () => {
    expect(secretMatches(SECRET, SECRET)).toBe(true);
    expect(secretMatches(`${SECRET}x`, SECRET)).toBe(false);
    expect(secretMatches('', SECRET)).toBe(false);
  });

  it('uses the forwarded address only with a usable, matching secret', () => {
    const req = (headers: Record<string, string | string[]>) => ({
      ip: '172.18.0.9',
      headers,
    });
    const ok = { 'x-visitor-ip': '198.51.100.7', 'x-ssr-auth': SECRET };
    expect(throttleTracker(req(ok), SECRET)).toBe('198.51.100.7');
    expect(throttleTracker(req(ok), undefined)).toBe('172.18.0.9');
    expect(throttleTracker(req({ 'x-visitor-ip': '198.51.100.7' }), SECRET)).toBe('172.18.0.9');
    expect(throttleTracker(req({ ...ok, 'x-ssr-auth': 'nope' }), SECRET)).toBe('172.18.0.9');
    // a repeated header is not one value
    expect(throttleTracker(req({ ...ok, 'x-ssr-auth': [SECRET, SECRET] }), SECRET)).toBe('172.18.0.9');
    expect(throttleTracker(req({ ...ok, 'x-visitor-ip': ['198.51.100.7'] }), SECRET)).toBe('172.18.0.9');
    // short / placeholder secrets are never usable, even when the header matches
    for (const weak of ['short', 'change-me-ssr-forward-secret-0123456789abcdef']) {
      expect(isUsableSsrForwardSecret(weak)).toBe(false);
      expect(throttleTracker(req({ ...ok, 'x-ssr-auth': weak }), weak)).toBe('172.18.0.9');
    }
    expect(isUsableSsrForwardSecret(SECRET)).toBe(true);
  });

  it('the boot check: optional, but strong and distinct when set', () => {
    const base = {
      jwtSecret: 'j'.repeat(64),
      cookieSecret: 'c'.repeat(64),
      jwtAlgorithm: 'HS256',
    };
    expect(authSecretProblems(base)).toEqual([]);
    expect(authSecretProblems({ ...base, ssrForwardSecret: undefined })).toEqual([]);
    expect(authSecretProblems({ ...base, ssrForwardSecret: SECRET })).toEqual([]);
    expect(authSecretProblems({ ...base, ssrForwardSecret: 'short' }).join()).toContain(
      'SSR_FORWARD_SECRET is shorter than 32',
    );
    expect(
      authSecretProblems({ ...base, ssrForwardSecret: 'CHANGE-ME-0123456789abcdef0123456789' }).join(),
    ).toContain('SSR_FORWARD_SECRET is a placeholder');
    expect(authSecretProblems({ ...base, ssrForwardSecret: base.jwtSecret }).join()).toContain(
      'SSR_FORWARD_SECRET must differ',
    );
  });

  it('SSR_FORWARD_SECRET_FILE: read when the variable is unset, never generated', () => {
    const files: Record<string, string> = { '/ssr-secret/ssr-forward': `${SECRET}\n`, '/empty': '' };
    const read = (path: string) => {
      if (!(path in files)) throw new Error('ENOENT');
      return files[path];
    };
    const fromFile: Record<string, unknown> = { SSR_FORWARD_SECRET_FILE: '/ssr-secret/ssr-forward' };
    expect(resolveOptionalSecretFiles(fromFile, read)).toEqual({ SSR_FORWARD_SECRET: 'file' });
    expect(fromFile.SSR_FORWARD_SECRET).toBe(SECRET);
    const fromEnv: Record<string, unknown> = { SSR_FORWARD_SECRET: 'x'.repeat(40), SSR_FORWARD_SECRET_FILE: '/missing' };
    expect(resolveOptionalSecretFiles(fromEnv, read)).toEqual({ SSR_FORWARD_SECRET: 'env' });
    const none: Record<string, unknown> = { NODE_ENV: 'development' };
    expect(resolveOptionalSecretFiles(none, read)).toEqual({ SSR_FORWARD_SECRET: 'unset' });
    expect(none.SSR_FORWARD_SECRET).toBeUndefined();
    expect(() => resolveOptionalSecretFiles({ SSR_FORWARD_SECRET_FILE: '/missing' }, read)).toThrow('cannot be read');
    expect(() => resolveOptionalSecretFiles({ SSR_FORWARD_SECRET_FILE: '/empty' }, read)).toThrow('is empty');
  });
});
