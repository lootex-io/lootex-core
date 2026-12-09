/**
 * Session cookie flags (review 3, AuthJwtGuard + cookie review).
 */
import { authCookieOptions } from './auth.decorator';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, afterEach: any;

const KEYS = [
  'AUTH_LOCAL_COOKIE',
  'APP_URL',
  'AUTH_COOKIE_DOMAIN',
  'API_PUBLIC_URL',
  'AUTH_COOKIE_SAMESITE',
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const setEnv = (values: Partial<Record<(typeof KEYS)[number], string>>) => {
  for (const key of KEYS) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
};

describe('session cookie options', () => {
  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('is HttpOnly on path / in every mode', () => {
    for (const local of ['true', 'false']) {
      setEnv({ AUTH_LOCAL_COOKIE: local, APP_URL: 'http://localhost:3000' });
      expect(authCookieOptions()).toMatchObject({ httpOnly: true, path: '/' });
    }
  });

  it('production (AUTH_LOCAL_COOKIE=false) without API_PUBLIC_URL: SameSite=None and Secure', () => {
    setEnv({ AUTH_LOCAL_COOKIE: 'false', APP_URL: 'https://app.example.com' });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'none', secure: true });
  });

  // review 4, product default (e): Lax when API and app are certainly same-site
  it('production, API under APP_URL\'s host: SameSite=Lax and Secure', () => {
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://example.com',
      API_PUBLIC_URL: 'https://api.example.com/api',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'lax', secure: true });
  });

  // review 5, V12: sibling hosts cannot be decided without the public suffix
  // list; the operator says which (production refuses to boot otherwise)
  it('production, sibling subdomains: None unless AUTH_COOKIE_SAMESITE=lax', () => {
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://app.example.com',
      API_PUBLIC_URL: 'https://api.example.com/api',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'none', secure: true });
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://app.example.com',
      API_PUBLIC_URL: 'https://api.example.com/api',
      AUTH_COOKIE_SAMESITE: 'lax',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'lax', secure: true });
  });

  it('production, API on another site: SameSite=None and Secure', () => {
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://app.example.com',
      API_PUBLIC_URL: 'https://api.example-backend.net/api',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'none', secure: true });
  });

  it('production, AUTH_COOKIE_SAMESITE=none overrides the derived value', () => {
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://shop-a.co.uk',
      API_PUBLIC_URL: 'https://shop-b.co.uk/api',
      AUTH_COOKIE_SAMESITE: 'none',
    });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'none', secure: true });
  });

  it('local mode over plain HTTP: SameSite=Lax, not Secure (the browser would drop it)', () => {
    setEnv({ AUTH_LOCAL_COOKIE: 'true', APP_URL: 'http://localhost:3000' });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'lax', secure: false });
  });

  it('the .env.example default AUTH_LOCAL_COOKIE=true with an https APP_URL still sets Secure', () => {
    setEnv({ AUTH_LOCAL_COOKIE: 'true', APP_URL: 'https://app.example.com' });
    expect(authCookieOptions()).toMatchObject({ sameSite: 'lax', secure: true });
    setEnv({ AUTH_LOCAL_COOKIE: 'true', APP_URL: 'HTTPS://app.example.com/' });
    expect(authCookieOptions().secure).toBe(true);
  });

  it('a parent domain only when AUTH_COOKIE_DOMAIN is set', () => {
    setEnv({ AUTH_LOCAL_COOKIE: 'false', APP_URL: 'https://app.example.com' });
    expect(authCookieOptions().domain).toBeUndefined();
    setEnv({
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://app.example.com',
      AUTH_COOKIE_DOMAIN: '.example.com',
    });
    expect(authCookieOptions().domain).toBe('.example.com');
  });
});
