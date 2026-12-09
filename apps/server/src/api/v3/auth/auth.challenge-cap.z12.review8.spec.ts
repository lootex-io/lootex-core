/**
 * Review 8 Z12: sign-in challenges are written to the state store (Redis,
 * noeviction) by anonymous callers. The throttler bounds them per client
 * address only; many addresses (the authors' own estimate: ~1,000 sustained)
 * could fill the store, and then every job lock and every sign-in fails.
 * Now a GLOBAL cap: at most MAX_LIVE_CHALLENGES live challenges; past it
 * POST auth/challenge/get answers 503 with Retry-After and stores nothing.
 * A2: an RPC failure during the ERC-1271 check is a 503, not "invalid
 * signature".
 */
import { JwtService } from '@nestjs/jwt';
import { ethers } from 'ethers';
import {
  AuthService,
  CHALLENGE_COUNT_KEY,
  ChallengeCapacityError,
  MAX_LIVE_CHALLENGES,
} from './auth.service';
import { StateStoreUnavailableError } from '@/common/cache/redis-errors';
import { TransientRpcError } from '@/common/utils/poller-retry';

declare const describe: any, it: any, expect: any, jest: any;

/** a state store over a fake Redis client (MGET, MULTI INCR / EXPIRE, SET) */
const fakeRedis = (counts: Map<string, number>, fail = false) => ({
  mget: async (...keys: string[]) => {
    if (fail) throw new Error('Connection is closed.');
    return keys.map((k) => (counts.has(k) ? String(counts.get(k)) : null));
  },
  multi: () => {
    const ops: (() => [null, unknown])[] = [];
    const chain = {
      incr: (k: string) => {
        ops.push(() => {
          counts.set(k, (counts.get(k) ?? 0) + 1);
          return [null, counts.get(k)];
        });
        return chain;
      },
      expire: () => {
        ops.push(() => [null, 1]);
        return chain;
      },
      exec: async () => ops.map((op) => op()),
    };
    return chain;
  },
});

const authWith = (redis: unknown, stored: Map<string, unknown>, gateway: unknown = {}) =>
  new AuthService(
    { findOne: jest.fn() } as any,
    { findOne: jest.fn() } as any,
    {} as any,
    {
      redisClient: () => redis,
      putState: async (k: string, v: unknown) => void stored.set(k, v),
      getState: async (k: string) => stored.get(k),
      takeCache: async (k: string) => {
        const v = stored.get(k);
        stored.delete(k);
        return v;
      },
    } as any,
    { get: (k: string) => ({ JWT_SECRET: 's', JWT_ALGORITHM: 'HS256', JWT_EXPIRES_IN: '4h' })[k] } as any,
    new JwtService({}),
    gateway as any,
  );

const windowOf = (now: number) => Math.floor(now / 1000 / 180);

describe('Z12: a global cap on live sign-in challenges', () => {
  it('below the cap a challenge is stored and counted', async () => {
    const counts = new Map<string, number>();
    const stored = new Map<string, unknown>();
    const auth = authWith(fakeRedis(counts), stored);
    await auth.getOneTimeChallenge(ethers.Wallet.createRandom().address);
    expect(stored.size).toBe(1);
    expect([...counts.values()]).toEqual([1]);
  });

  it('at the cap (current + previous window): 503 with Retry-After, nothing stored', async () => {
    const now = Date.now();
    const w = windowOf(now);
    const counts = new Map<string, number>([
      [`${CHALLENGE_COUNT_KEY}:${w}`, MAX_LIVE_CHALLENGES - 10],
      [`${CHALLENGE_COUNT_KEY}:${w - 1}`, 10],
    ]);
    const stored = new Map<string, unknown>();
    const auth = authWith(fakeRedis(counts), stored);
    const error = await auth.getOneTimeChallenge(ethers.Wallet.createRandom().address).catch((e) => e);
    expect(error).toBeInstanceOf(ChallengeCapacityError);
    expect(error.getStatus()).toBe(503);
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(error.retryAfterSeconds).toBeLessThanOrEqual(180);
    expect(stored.size).toBe(0);
  });

  it('challenges of two windows ago no longer count', async () => {
    const now = Date.now();
    const w = windowOf(now);
    const counts = new Map<string, number>([[`${CHALLENGE_COUNT_KEY}:${w - 2}`, MAX_LIVE_CHALLENGES]]);
    const stored = new Map<string, unknown>();
    await authWith(fakeRedis(counts), stored).getOneTimeChallenge(ethers.Wallet.createRandom().address);
    expect(stored.size).toBe(1);
  });

  it('the count can not be read (state store down): 503 StateStoreUnavailableError, nothing stored', async () => {
    const stored = new Map<string, unknown>();
    await expect(
      authWith(fakeRedis(new Map(), true), stored).getOneTimeChallenge(ethers.Wallet.createRandom().address),
    ).rejects.toBeInstanceOf(StateStoreUnavailableError);
    expect(stored.size).toBe(0);
  });

  it('without a Redis client (in-memory store) the cap is counted in the process', async () => {
    const auth = authWith(undefined, new Map());
    const now = Date.now();
    (auth as any).localChallengeCounts.set(windowOf(now), MAX_LIVE_CHALLENGES);
    await expect(auth.admitChallenge(now)).rejects.toBeInstanceOf(ChallengeCapacityError);
  });
});

describe('A2: the ERC-1271 check of a sign-in', () => {
  it('an RPC failure is a 503, not "invalid signature"', async () => {
    const auth = authWith(undefined, new Map(), {
      nativeGetERC1271IsValidSignature: async () => {
        throw new TransientRpcError('eth_call isValidSignature: timeout');
      },
    });
    await expect(
      auth.verifyChallengeSignatureErc1271('0x' + '1'.repeat(40), 'challenge', '0x00'),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('a contract that rejects the signature is still "not valid"', async () => {
    const auth = authWith(undefined, new Map(), {
      nativeGetERC1271IsValidSignature: async () => {
        throw Object.assign(new Error('call revert exception'), { code: 'CALL_EXCEPTION', data: '0x' });
      },
    });
    expect(await auth.verifyChallengeSignatureErc1271('0x' + '1'.repeat(40), 'challenge', '0x00')).toBe(false);
  });
});
