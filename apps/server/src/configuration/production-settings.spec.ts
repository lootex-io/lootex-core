/**
 * Review 6, X13: a production process refuses the development defaults of
 * configs/.env.example (production-settings.ts) instead of inheriting them.
 */
import { validateConfig } from '@/configuration/configuration.module';
import { productionSettingProblems } from '@/configuration/production-settings';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any;

const PROD = {
  NODE_ENV: 'production',
  JWT_SECRET: 'x'.repeat(40),
  AUTH_COOKIE_SECRET: 'y'.repeat(40),
  APP_URL: 'https://example.com',
  API_PUBLIC_URL: 'https://api.example.com/api',
};

describe('production refuses development defaults (X13)', () => {
  it('a clean production config passes; other modes are never judged', () => {
    expect(productionSettingProblems({ ...PROD, AUTH_LOCAL_COOKIE: 'false' })).toEqual([]);
    expect(productionSettingProblems({ ...PROD, AUTH_LOCAL_COOKIE: '' })).toEqual([]);
    expect(() => validateConfig({ ...PROD, AUTH_LOCAL_COOKIE: 'false' })).not.toThrow();
    const devDefaults = {
      NODE_ENV: 'development', AUTH_LOCAL_COOKIE: 'true', APP_URL: 'http://192.168.1.5:3000',
      THROTTLER_TRUST_PROXY: 'true', ORDER_SHAPE_SWEEP: 'enforced', ORDER_SHAPE_SWEEP_MAX_SHARE: '5',
    };
    expect(productionSettingProblems(devDefaults)).toEqual([]);
  });

  it('AUTH_LOCAL_COOKIE=true (the .env.example value) stops the boot, and so does an ambiguous value', () => {
    for (const v of ['true', 'TRUE', '1', 'yes']) {
      expect(() => validateConfig({ ...PROD, AUTH_LOCAL_COOKIE: v })).toThrow(
        /Refusing to start in production.*AUTH_LOCAL_COOKIE must be empty or "false"/,
      );
    }
  });

  it('the cookie-site check runs for the inherited value too: sibling hosts need AUTH_COOKIE_SAMESITE', () => {
    const sibling = { ...PROD, APP_URL: 'https://app.example.com' };
    // before review 6 AUTH_LOCAL_COOKIE=true booted this deployment without a word
    expect(() => validateConfig({ ...sibling, AUTH_LOCAL_COOKIE: 'true' })).toThrow(/AUTH_LOCAL_COOKIE/);
    expect(() => validateConfig({ ...sibling, AUTH_LOCAL_COOKIE: 'false' })).toThrow(/AUTH_COOKIE_SAMESITE/);
    expect(() =>
      validateConfig({ ...sibling, AUTH_LOCAL_COOKIE: 'false', AUTH_COOKIE_SAMESITE: 'lax' }),
    ).not.toThrow();
  });

  it('APP_URL / API_PUBLIC_URL / CORS_ORIGINS: https, or http on a loopback host only', () => {
    expect(productionSettingProblems({ ...PROD, APP_URL: 'http://app.example.com' })).toEqual([
      expect.stringMatching(/APP_URL must be https in production/),
    ]);
    expect(productionSettingProblems({ ...PROD, API_PUBLIC_URL: 'http://10.0.0.5:2999/api' })).toEqual([
      expect.stringMatching(/API_PUBLIC_URL must be https/),
    ]);
    for (const loopback of ['http://localhost:23000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
      expect(productionSettingProblems({ ...PROD, APP_URL: loopback })).toEqual([]);
    }
    expect(productionSettingProblems({ ...PROD, APP_URL: 'ftp://example.com' })).toHaveLength(1);
    expect(
      productionSettingProblems({ ...PROD, CORS_ORIGINS: 'https://example.com, http://shop.example.com' }),
    ).toEqual([expect.stringMatching(/CORS_ORIGINS entry "http:\/\/shop.example.com" must be https/)]);
  });

  it('THROTTLER_TRUST_PROXY=true is refused; a hop count or a list is fine', () => {
    expect(productionSettingProblems({ ...PROD, THROTTLER_TRUST_PROXY: 'true' })).toHaveLength(1);
    for (const v of ['', 'false', '1', '2', 'loopback, uniquelocal']) {
      expect(productionSettingProblems({ ...PROD, THROTTLER_TRUST_PROXY: v })).toEqual([]);
    }
  });

  it('ORDER_SHAPE_SWEEP and its share: a typo stops the boot instead of running as dry-run / 0.05', () => {
    for (const v of ['', 'dry-run', 'enforce', 'ENFORCE']) {
      expect(productionSettingProblems({ ...PROD, ORDER_SHAPE_SWEEP: v })).toEqual([]);
    }
    expect(productionSettingProblems({ ...PROD, ORDER_SHAPE_SWEEP: 'enforced' })).toHaveLength(1);
    for (const v of ['', '0', '0.05', '1']) {
      expect(productionSettingProblems({ ...PROD, ORDER_SHAPE_SWEEP_MAX_SHARE: v })).toEqual([]);
    }
    for (const v of ['5', '-0.1', 'abc', '5%']) {
      expect(productionSettingProblems({ ...PROD, ORDER_SHAPE_SWEEP_MAX_SHARE: v })).toHaveLength(1);
    }
  });
});
