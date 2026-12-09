/**
 * Rate limiting of server-side rendered requests (decision of 2026-12-08):
 * the frontend server forwards the visitor's address with the shared secret;
 * nobody else can choose the bucket they are counted in.
 */
import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { ThrottlerException } from '@nestjs/throttler';
import { OrderController } from '@/api/v3/order/order.controller';
import { AppThrottlerGuard } from './throttle';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, jest: any, beforeEach: any, afterAll: any;

const SECRET = 'a3f1c9e07b2d4c5e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c'; // 48 chars, test only
const FRONTEND_SERVER = '172.18.0.9'; // the frontend container, as req.ip sees it
const LIMIT = 3;

const makeGuard = () => {
  const hits = new Map<string, number>();
  const storage = {
    storage: {},
    increment: async (key: string) => {
      hits.set(key, (hits.get(key) ?? 0) + 1);
      return { totalHits: hits.get(key), timeToExpire: 10 };
    },
  };
  return new AppThrottlerGuard({ ttl: 10, limit: LIMIT }, storage as any, new Reflector());
};

const contextFor = (ip: string, headers: Record<string, string>) =>
  ({
    // a read: the global limit applies (no @StrictThrottle)
    getHandler: () => OrderController.prototype.getSeaportOrder,
    getClass: () => OrderController,
    switchToHttp: () => ({
      getRequest: () => ({ ip, headers }),
      getResponse: () => ({ header: jest.fn() }),
    }),
  }) as any;

/** How many of `n` requests pass. */
const passed = async (guard: AppThrottlerGuard, ip: string, headers: Record<string, string>, n: number) => {
  let ok = 0;
  for (let i = 0; i < n; i++) {
    try {
      if (await guard.canActivate(contextFor(ip, headers))) ok++;
    } catch (error) {
      if (!(error instanceof ThrottlerException)) throw error;
    }
  }
  return ok;
};

const ssr = (visitor: string, auth = SECRET) => ({
  'x-visitor-ip': visitor,
  'x-ssr-auth': auth,
});

describe('throttler: visitors behind server-side rendering', () => {
  const saved = process.env.SSR_FORWARD_SECRET;
  beforeEach(() => {
    process.env.SSR_FORWARD_SECRET = SECRET;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.SSR_FORWARD_SECRET;
    else process.env.SSR_FORWARD_SECRET = saved;
  });

  it('two visitors rendered by the same frontend server get separate buckets', async () => {
    const guard = makeGuard();
    expect(await passed(guard, FRONTEND_SERVER, ssr('198.51.100.1'), LIMIT)).toBe(LIMIT);
    // visitor 1 is used up; visitor 2 still has the full limit
    expect(await passed(guard, FRONTEND_SERVER, ssr('198.51.100.1'), 1)).toBe(0);
    expect(await passed(guard, FRONTEND_SERVER, ssr('2001:db8::2'), LIMIT)).toBe(LIMIT);
  });

  it('a direct caller sending X-Visitor-IP without the secret stays in its own bucket', async () => {
    const guard = makeGuard();
    const attacker = '203.0.113.66';
    // rotating X-Visitor-IP without / with a wrong secret buys nothing
    expect(await passed(guard, attacker, { 'x-visitor-ip': '198.51.100.10' }, 2)).toBe(2);
    expect(await passed(guard, attacker, ssr('198.51.100.11', 'wrong-secret'), 1)).toBe(1);
    expect(await passed(guard, attacker, ssr('198.51.100.12', `${SECRET}x`), 5)).toBe(0);
    // and its own address is what was counted
    expect(await passed(makeGuard(), attacker, {}, LIMIT + 1)).toBe(LIMIT);
  });

  it('without a usable SSR_FORWARD_SECRET the headers are ignored, even when they "match"', async () => {
    for (const configured of [undefined, '', 'short-secret', 'change-me-ssr-forward-secret-0123456789']) {
      if (configured === undefined) delete process.env.SSR_FORWARD_SECRET;
      else process.env.SSR_FORWARD_SECRET = configured;
      const guard = makeGuard();
      const auth = configured ?? '';
      expect(await passed(guard, FRONTEND_SERVER, ssr('198.51.100.1', auth), LIMIT)).toBe(LIMIT);
      // a "different visitor" lands in the same (frontend server's) bucket
      expect(await passed(guard, FRONTEND_SERVER, ssr('198.51.100.2', auth), 1)).toBe(0);
    }
  });

  it('a malformed visitor address falls back to the caller address', async () => {
    const guard = makeGuard();
    for (const bad of ['not-an-ip', '198.51.100.1, 10.0.0.1', '198.51.100.1:443', '999.1.1.1', '']) {
      await passed(guard, FRONTEND_SERVER, ssr(bad), 1);
    }
    // five requests above all counted under the frontend server's own address
    expect(await passed(guard, FRONTEND_SERVER, {}, 1)).toBe(0);
  });
});
