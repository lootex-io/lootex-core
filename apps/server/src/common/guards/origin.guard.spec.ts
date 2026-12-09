import {
  parseAllowedOrigins,
  parseAppOrigin,
  toOrigin,
} from '@/configuration/app-origin';
import { env } from '@/configuration/env';
import {
  corsOriginCallback,
  originCheckFailure,
  originGuardMiddleware,
} from './origin.guard';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

const allowed = parseAllowedOrigins('', 'https://app.example.com/some/path');
const cookieName = 'marketplace_auth';
const withSession = { [cookieName]: 'jwt' };

const req = (
  method: string,
  headers: Record<string, string> = {},
  cookies: Record<string, string> = {},
) => ({ method, headers, cookies });

describe('allow-list configuration', () => {
  it('defaults to the origin of APP_URL', () => {
    expect([...allowed]).toEqual(['https://app.example.com']);
    expect(parseAppOrigin('http://localhost:13000/')).toEqual({
      origin: 'http://localhost:13000',
      host: 'localhost:13000',
    });
  });

  it('reads CORS_ORIGINS and refuses entries that are not origins', () => {
    expect([
      ...parseAllowedOrigins(
        'https://a.example, http://localhost:3000/',
        'http://x',
      ),
    ]).toEqual(['https://a.example', 'http://localhost:3000']);
    expect(() => parseAllowedOrigins('*', 'http://x')).toThrow(/not an origin/);
    expect(() =>
      parseAllowedOrigins('https://a.example/path', 'http://x'),
    ).toThrow(/not an origin/);
    expect(() => parseAppOrigin('localhost:3000')).toThrow(/APP_URL/);
  });

  it('normalises origins', () => {
    expect(toOrigin('HTTPS://App.Example.com/x?y')).toBe(
      'https://app.example.com',
    );
    expect(toOrigin('null')).toBeNull();
    expect(toOrigin('javascript:alert(1)')).toBeNull();
  });
});

describe('cross-site request check (R3 / G2)', () => {
  it('refuses a cookie-carrying PUT from a foreign or opaque origin', () => {
    for (const headers of [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: 'https://app.example.com.evil.example' },
      { referer: 'https://evil.example/page' },
      { referer: 'not a url' },
    ]) {
      expect(
        originCheckFailure(
          req('PUT', headers, withSession),
          allowed,
          cookieName,
        ),
      ).not.toBeNull();
    }
  });

  it('refuses any state-changing request from a foreign origin, cookie or not', () => {
    expect(
      originCheckFailure(
        req('POST', { origin: 'https://evil.example' }),
        allowed,
        cookieName,
      ),
    ).not.toBeNull();
  });

  it('refuses a cookie-carrying GET from a foreign origin', () => {
    expect(
      originCheckFailure(
        req('GET', { origin: 'https://evil.example' }, withSession),
        allowed,
        cookieName,
      ),
    ).not.toBeNull();
  });

  it('lets through the app, clients without Origin/Referer, and anonymous GETs', () => {
    const pass = [
      req('PUT', { origin: 'https://app.example.com' }, withSession),
      req(
        'PUT',
        { referer: 'https://app.example.com/collection/x' },
        withSession,
      ),
      // S5: a cookie-carrying write without Origin passes only on the
      // browser's own word that it comes from the same site
      req('PUT', { 'sec-fetch-site': 'same-origin' }, withSession),
      req('POST', {}),
      req('GET', {}, withSession), // server-side rendering forwards the cookie
      req('GET', { origin: 'https://evil.example' }),
      req('OPTIONS', { origin: 'https://evil.example' }, withSession),
    ];
    for (const request of pass) {
      expect(originCheckFailure(request, allowed, cookieName)).toBeNull();
    }
  });

  it('S5: refuses a cookie-carrying write with neither Origin nor a same-site Sec-Fetch-Site', () => {
    for (const request of [
      req('PUT', {}, withSession),
      req('POST', {}, withSession),
      req('DELETE', {}, withSession),
      req('POST', { 'sec-fetch-site': 'cross-site' }, withSession),
      req('POST', { 'sec-fetch-site': 'none' }, withSession),
      req('POST', { 'sec-fetch-site': 'same-origin', referer: 'https://evil.example/x' }, withSession),
    ]) {
      expect(originCheckFailure(request, allowed, cookieName)).not.toBeNull();
    }
  });

  it('T18: a cookie-carrying write with Sec-Fetch-Site: same-site (a sibling subdomain) is refused by default', () => {
    const sibling = req('POST', { 'sec-fetch-site': 'same-site' }, withSession);
    expect(originCheckFailure(sibling, allowed, cookieName)).not.toBeNull();
    expect(
      originCheckFailure(sibling, allowed, cookieName, { allowSameSite: false }),
    ).not.toBeNull();
    // only an explicit ORIGIN_GUARD_ALLOW_SAME_SITE=true lets it through
    expect(
      originCheckFailure(sibling, allowed, cookieName, { allowSameSite: true }),
    ).toBeNull();
    // and that switch never admits cross-site or a missing header
    for (const site of ['cross-site', 'none', undefined]) {
      const request = req(
        'POST',
        site ? { 'sec-fetch-site': site } : {},
        withSession,
      );
      expect(
        originCheckFailure(request, allowed, cookieName, { allowSameSite: true }),
      ).not.toBeNull();
    }
  });

  it('T18: ORIGIN_GUARD_ALLOW_SAME_SITE is off unless exactly "true"', () => {
    const saved = process.env.ORIGIN_GUARD_ALLOW_SAME_SITE;
    try {
      for (const [raw, expected] of [
        [undefined, false],
        ['', false],
        ['1', false],
        ['yes', false],
        ['false', false],
        ['true', true],
        [' TRUE ', true],
      ] as const) {
        if (raw === undefined) delete process.env.ORIGIN_GUARD_ALLOW_SAME_SITE;
        else process.env.ORIGIN_GUARD_ALLOW_SAME_SITE = raw;
        expect(env.originGuardAllowSameSite()).toBe(expected);
      }
    } finally {
      if (saved === undefined) delete process.env.ORIGIN_GUARD_ALLOW_SAME_SITE;
      else process.env.ORIGIN_GUARD_ALLOW_SAME_SITE = saved;
    }
  });

  it('CORS reflects only allowed origins', () => {
    const verdict = (origin: string | undefined) => {
      let result: boolean | undefined;
      corsOriginCallback(allowed)(origin, (_, allow) => (result = allow));
      return result;
    };
    expect(verdict('https://app.example.com')).toBe(true);
    expect(verdict('https://evil.example')).toBe(false);
    expect(verdict('null')).toBe(false);
    expect(verdict(undefined)).toBe(false);
  });
});

describe('review 4 (B1): the refusal does not echo request data', () => {
  it('answers 403 with a fixed reason, without the Origin / Referer the request sent', () => {
    const allowed = new Set(['https://app.example']);
    for (const headers of [
      { origin: 'https://evil.example', cookie: 'sid=1' },
      { referer: 'https://evil.example/page', cookie: 'sid=1' },
    ]) {
      let status = 0;
      let body: any = null;
      const response = {
        status: (code: number) => {
          status = code;
          return response;
        },
        json: (value: unknown) => {
          body = value;
          return response;
        },
      };
      originGuardMiddleware(allowed, 'sid')(
        { method: 'PUT', headers } as any,
        response as any,
        () => {
          throw new Error('next() must not be called');
        },
      );
      expect(status).toBe(403);
      expect(JSON.stringify(body)).not.toMatch(/evil\.example/);
      expect(body.message).toMatch(/^Cross-site request rejected: /);
    }
  });
});
