import {
  ApiExposure,
  authSecretProblems,
  isPlaceholderSecret,
  judgeAuthSecrets,
} from './auth-secrets';
import { resolveSecretFiles } from './secret-files';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

const strong = 'a'.repeat(31) + 'b'; // 32 chars
const strong2 = 'c'.repeat(31) + 'd';
const loopback = { listenHost: '127.0.0.1', appUrl: 'http://localhost:3000' };
const good = {
  jwtSecret: strong,
  cookieSecret: strong2,
  jwtAlgorithm: 'HS256',
};

describe('auth secrets boot check (R4 / G10)', () => {
  it('accepts long, distinct, non-placeholder secrets in production', () => {
    expect(authSecretProblems(good)).toEqual([]);
    expect(judgeAuthSecrets('production', good, loopback)).toEqual({ action: 'ok' });
  });

  it.each([
    [
      'the .env.example values',
      {
        ...good,
        jwtSecret: 'change-me-jwt-secret',
        cookieSecret: 'change-me-cookie-secret',
      },
    ],
    ['a missing JWT secret', { ...good, jwtSecret: undefined }],
    ['an empty cookie secret', { ...good, cookieSecret: '' }],
    ['a short secret', { ...good, jwtSecret: 'x'.repeat(31) }],
    ['"secret"', { ...good, cookieSecret: 'secret' }],
    [
      'a long change-me value',
      { ...good, jwtSecret: 'change-me-' + 'z'.repeat(40) },
    ],
    ['the same value twice', { ...good, cookieSecret: strong }],
    ['a non-HMAC algorithm', { ...good, jwtAlgorithm: 'none' }],
  ])('refuses to boot in production with %s', (_, input) => {
    const verdict = judgeAuthSecrets('production', input, loopback);
    expect(verdict.action).toBe('refuse');
  });

  it('only warns in development and stays quiet in test', () => {
    const weak = { ...good, jwtSecret: 'change-me-jwt-secret' };
    const dev = judgeAuthSecrets('development', weak, loopback);
    expect(dev.action).toBe('warn');
    expect(dev.action !== 'ok' && dev.message).toMatch(
      /JWT_SECRET is a placeholder/,
    );
    expect(judgeAuthSecrets('test', weak, loopback)).toEqual({ action: 'ok' });
  });

  it('recognises placeholders case-insensitively', () => {
    expect(isPlaceholderSecret('CHANGE-ME-JWT-SECRET')).toBe(true);
    expect(isPlaceholderSecret('ChangeMe')).toBe(true);
    expect(isPlaceholderSecret(strong)).toBe(false);
  });
});

// S10: a placeholder secret is refused whenever the API is reachable beyond
// loopback, not only with NODE_ENV=production
const judge = (nodeEnv: string, input: typeof good, exposure: ApiExposure) => {
  const verdict = judgeAuthSecrets(nodeEnv, input, exposure);
  return { action: verdict.action, message: verdict.action === 'ok' ? undefined : verdict.message };
};

describe('auth secrets vs. reachability (S10)', () => {
  const weak = {
    ...good,
    jwtSecret: 'change-me-jwt-secret',
    cookieSecret: 'change-me-cookie-secret',
  };
  const local = { listenHost: '127.0.0.1', appUrl: 'http://localhost:3000' };

  it.each([
    ['listen on 127.0.0.1', local],
    ['listen on ::1', { listenHost: '::1', appUrl: 'http://127.0.0.1:3000' }],
    ['listen on localhost', { listenHost: 'localhost', appUrl: 'http://[::1]:3000' }],
    [
      'container on 0.0.0.0, published on 127.0.0.1',
      { listenHost: '0.0.0.0', publishedAddress: '127.0.0.1', appUrl: 'http://localhost:13000' },
    ],
  ])('development + placeholder + %s: boots with a warning', (_: string, exposure: any) => {
    expect(judge('development', weak, exposure).action).toBe('warn');
  });

  it.each([
    ['listen on 0.0.0.0', { listenHost: '0.0.0.0', appUrl: 'http://localhost:3000' }],
    ['listen on all interfaces (no host given)', { appUrl: 'http://localhost:3000' }],
    ['listen on a LAN address', { listenHost: '192.168.1.20', appUrl: 'http://localhost:3000' }],
    [
      'published on 0.0.0.0 (BIND_ADDRESS)',
      { listenHost: '0.0.0.0', publishedAddress: '0.0.0.0', appUrl: 'http://localhost:3000' },
    ],
    ['a public APP_URL', { listenHost: '127.0.0.1', appUrl: 'https://market.example.com' }],
    ['a LAN APP_URL', { listenHost: '127.0.0.1', appUrl: 'http://192.168.1.20:3000' }],
    [
      'APP_URL with a localhost-looking subdomain',
      { listenHost: '127.0.0.1', appUrl: 'http://localhost.evil.example:3000' },
    ],
  ])('development + placeholder + %s: refused', (_: string, exposure: any) => {
    const verdict = judge('development', weak, exposure);
    expect(verdict.action).toBe('refuse');
    expect(verdict.message).toMatch(/reachable beyond this machine/);
  });

  it('a short secret is refused when reachable, too', () => {
    const short = { ...good, jwtSecret: 'x'.repeat(10) };
    expect(judge('development', short, { listenHost: '0.0.0.0', appUrl: 'http://localhost:3000' }).action).toBe('refuse');
  });

  it('production + placeholder is refused even on loopback', () => {
    expect(judge('production', weak, local).action).toBe('refuse');
  });

  it('test + placeholder on a public bind is refused', () => {
    expect(judge('test', weak, { listenHost: '0.0.0.0', appUrl: 'http://localhost:3000' }).action).toBe('refuse');
  });

  it('strong secrets boot anywhere', () => {
    expect(judge('development', good, { listenHost: '0.0.0.0', appUrl: 'https://market.example.com' })).toEqual({ action: 'ok' });
  });
});

describe('auth secrets from <NAME>_FILE (S10, dev compose)', () => {
  const files: Record<string, string> = { '/secrets/jwt': 'J'.repeat(64) + '\n', '/secrets/cookie': 'C'.repeat(64) };
  const read = (p: string) => {
    if (!(p in files)) throw new Error('ENOENT');
    return files[p];
  };
  const withFiles = { JWT_SECRET_FILE: '/secrets/jwt', AUTH_COOKIE_SECRET_FILE: '/secrets/cookie' };

  it('uses the generated files when the env file has no secret', () => {
    const config: Record<string, unknown> = { NODE_ENV: 'development', ...withFiles };
    expect(resolveSecretFiles(config, read)).toEqual({ JWT_SECRET: 'file', AUTH_COOKIE_SECRET: 'file' });
    expect(config.JWT_SECRET).toBe('J'.repeat(64));
    expect(authSecretProblems({ jwtSecret: config.JWT_SECRET as string, cookieSecret: config.AUTH_COOKIE_SECRET as string, jwtAlgorithm: 'HS256' })).toEqual([]);
  });

  it('replaces an old .env placeholder with the file outside production', () => {
    const config: Record<string, unknown> = { NODE_ENV: 'development', JWT_SECRET: 'change-me-jwt-secret', AUTH_COOKIE_SECRET: 'change-me-cookie-secret', ...withFiles };
    resolveSecretFiles(config, read);
    expect(config.JWT_SECRET).toBe('J'.repeat(64));
    expect(config.AUTH_COOKIE_SECRET).toBe('C'.repeat(64));
  });

  it('never replaces a production placeholder (the boot check refuses it)', () => {
    const config: Record<string, unknown> = { NODE_ENV: 'production', JWT_SECRET: 'change-me-jwt-secret', ...withFiles };
    resolveSecretFiles(config, read);
    expect(config.JWT_SECRET).toBe('change-me-jwt-secret');
  });

  it('keeps a real value over the file', () => {
    const config: Record<string, unknown> = { NODE_ENV: 'production', JWT_SECRET: strong, ...withFiles };
    resolveSecretFiles(config, read);
    expect(config.JWT_SECRET).toBe(strong);
    expect(config.AUTH_COOKIE_SECRET).toBe('C'.repeat(64)); // unset + file: used in production too
  });

  it('a configured but missing file stops the boot', () => {
    expect(() => resolveSecretFiles({ NODE_ENV: 'development', JWT_SECRET_FILE: '/nope' }, read)).toThrow(/cannot be read/);
  });

  it('outside production with nothing configured: a random per-process value; in production: unset', () => {
    const dev: Record<string, unknown> = { NODE_ENV: 'development' };
    expect(resolveSecretFiles(dev, read, () => 'r'.repeat(64)).JWT_SECRET).toBe('ephemeral');
    expect(dev.JWT_SECRET).toBe('r'.repeat(64));
    const prod: Record<string, unknown> = { NODE_ENV: 'production' };
    expect(resolveSecretFiles(prod, read).JWT_SECRET).toBe('unset');
    expect(prod.JWT_SECRET).toBeUndefined();
  });
});
