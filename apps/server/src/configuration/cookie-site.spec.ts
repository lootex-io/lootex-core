/**
 * Product default (e) of review 4 (W8): SameSite of the production session
 * cookie derived from APP_URL and API_PUBLIC_URL.
 */
import { siteRelation, productionCookieSameSite } from './cookie-site';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

describe('siteRelation (configured APP_URL vs API_PUBLIC_URL)', () => {
  const cases: [string, string, 'same' | 'cross' | 'undecided' | null][] = [
    // same host, ports and paths do not matter
    ['https://example.com', 'https://example.com/api', 'same'],
    ['https://app.example.com:8443', 'https://app.example.com/api', 'same'],
    // sibling subdomains: same only if example.com is not a public suffix,
    // which cannot be told without the suffix list (review 5, V12)
    ['https://app.example.com', 'https://api.example.com/api', 'undecided'],
    ['https://www.shop.example.com', 'https://api.example.com', 'undecided'],
    ['https://x.a.example.com', 'https://y.b.example.com', 'undecided'],
    // siblings under a known public suffix: certainly cross
    ['https://foo.co.uk', 'https://bar.co.uk', 'cross'],
    ['https://a.github.io', 'https://b.github.io', 'cross'],
    // one host under the other, below a known suffix: same
    ['https://shop.co.uk', 'https://api.shop.co.uk', 'same'],
    // apex and subdomain, both directions
    ['https://example.com', 'https://api.example.com/api', 'same'],
    ['https://api.example.com', 'https://example.com', 'same'],
    // different registrable domains
    ['https://app.example.com', 'https://api.other.com/api', 'cross'],
    ['https://example.com', 'https://example.org', 'cross'],
    ['https://app.example.com', 'https://api.example.org', 'cross'],
    // a parent with one label ("com") never joins two sites
    ['https://foo.com', 'https://bar.com', 'cross'],
    // schemeful: http vs https is cross-site
    ['http://app.example.com', 'https://api.example.com', 'cross'],
    // IPs and single-label hosts: only the identical host
    ['http://localhost:3000', 'http://localhost:2999/api', 'same'],
    ['http://127.0.0.1:3000', 'http://127.0.0.1:2999', 'same'],
    ['http://127.0.0.1:3000', 'http://127.0.0.2:2999', 'cross'],
    ['http://10.0.0.1', 'http://10.0.0.1.example.com', 'cross'],
    ['http://localhost:3000', 'http://api.localhost:2999', 'cross'],
    ['http://[::1]:3000', 'http://[::1]:2999', 'same'],
    // case and a trailing dot do not matter
    ['https://APP.Example.COM', 'https://app.example.com.', 'same'],
    // not configured / not a URL
    ['https://app.example.com', '', null],
    ['https://app.example.com', 'api.example.com', null],
    ['ftp://example.com', 'https://example.com', null],
  ];
  it.each(cases)('%s + %s -> %s', (app: string, api: string, expected: string | null) => {
    expect(siteRelation(app, api)).toBe(expected);
    if (expected !== null) expect(siteRelation(api, app)).toBe(expected);
  });
});

describe('productionCookieSameSite', () => {
  it('Lax when certainly same-site, None when cross-site or undecided', () => {
    expect(productionCookieSameSite('https://example.com', 'https://api.example.com/api')).toBe('lax');
    expect(productionCookieSameSite('https://app.example.com', 'https://api.example.com/api')).toBe('none');
    expect(productionCookieSameSite('https://app.example.com', 'https://api.other.com/api')).toBe('none');
  });
  it('None when API_PUBLIC_URL is unset or garbage (cannot tell; the old default)', () => {
    expect(productionCookieSameSite('https://app.example.com', undefined)).toBe('none');
    expect(productionCookieSameSite('https://app.example.com', 'not a url')).toBe('none');
  });
  it('AUTH_COOKIE_SAMESITE=lax|none overrides; anything else is ignored', () => {
    expect(productionCookieSameSite('https://a.co.uk', 'https://b.co.uk', 'none')).toBe('none');
    expect(productionCookieSameSite('https://app.example.com', 'https://api.other.com', ' LAX ')).toBe('lax');
    expect(productionCookieSameSite('https://app.example.com', 'https://api.example.com', ' lax')).toBe('lax');
    expect(productionCookieSameSite('https://example.com', 'https://api.example.com', 'strict')).toBe('lax');
  });
});

// review 5, V12: siblings under a multi-label public suffix were judged
// same-site (Lax) and login silently broke. Lax is derived only when the
// site is certain; an undecidable pair stops a production boot.
describe('V12: sibling hosts under a public suffix', () => {
  it('foo.co.uk + bar.co.uk, a.github.io + b.github.io: None, never Lax', () => {
    expect(productionCookieSameSite('https://foo.co.uk', 'https://bar.co.uk')).toBe('none');
    expect(productionCookieSameSite('https://a.github.io', 'https://b.github.io/api')).toBe('none');
    expect(productionCookieSameSite('https://shop-a.co.uk', 'https://api.shop-b.co.uk')).toBe('none');
  });

  it('production boot refuses sibling hosts it cannot decide without AUTH_COOKIE_SAMESITE', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { validateConfig } = require('@/configuration/configuration.module');
    const base = {
      JWT_SECRET: 'x'.repeat(40),
      AUTH_COOKIE_SECRET: 'y'.repeat(40),
      NODE_ENV: 'production',
      AUTH_LOCAL_COOKIE: 'false',
      APP_URL: 'https://app.example.com',
      API_PUBLIC_URL: 'https://api.example.com/api',
    };
    expect(() => validateConfig({ ...base })).toThrow(/Refusing to start in production.*AUTH_COOKIE_SAMESITE/);
    expect(() => validateConfig({ ...base, AUTH_COOKIE_SAMESITE: 'lax' })).not.toThrow();
    expect(() => validateConfig({ ...base, AUTH_COOKIE_SAMESITE: 'none' })).not.toThrow();
    expect(() => validateConfig({ ...base, AUTH_COOKIE_SAMESITE: 'strict' })).toThrow(/AUTH_COOKIE_SAMESITE/);
    // identical host / one host under the other: certain, no override needed
    expect(() => validateConfig({ ...base, API_PUBLIC_URL: 'https://app.example.com/api' })).not.toThrow();
    expect(() => validateConfig({ ...base, APP_URL: 'https://example.com' })).not.toThrow();
    // a non-production process derives nothing; a production process with
    // the local (plain-HTTP) cookie no longer boots at all (review 6, X13:
    // it used to skip this check, production-settings.ts)
    expect(() => validateConfig({ ...base, AUTH_LOCAL_COOKIE: 'true' })).toThrow(/AUTH_LOCAL_COOKIE must be empty or "false"/);
    expect(() => validateConfig({ ...base, NODE_ENV: 'development' })).not.toThrow();
  });
});
