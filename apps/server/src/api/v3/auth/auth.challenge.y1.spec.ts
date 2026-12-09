/**
 * Review 7, Y1: sign-in when the state store (Redis) fails.
 *
 * As found the challenge was written with CacheService.setCache, which logs
 * and swallows a failed write: with Redis at its memory limit (noeviction)
 * the API handed out a challenge it had not stored, and the sign-in then
 * failed as "unknown, used or expired challenge"; a failed read was the same
 * "unknown challenge". Now both are a StateStoreUnavailableError (503 with
 * Retry-After at the HTTP boundary): the client is told to try again, never
 * that its signature or challenge is wrong.
 */
import { JwtService } from '@nestjs/jwt';
import { ethers } from 'ethers';
import { AuthService } from './auth.service';
import { CacheService } from '@/common/cache/cache.service';
import { StateStoreUnavailableError } from '@/common/cache/redis-errors';

declare const describe: any, it: any, expect: any, jest: any;

const OOM = Object.assign(new Error("OOM command not allowed when used memory > 'maxmemory'."), {
  name: 'ReplyError',
});

/** the real CacheService over a cache manager whose writes (or reads) fail */
const stateStore = (fail: { set: boolean; get: boolean }) => {
  const map = new Map<string, unknown>();
  const manager = {
    get: async (k: string) => {
      if (fail.get) throw OOM;
      return map.get(k);
    },
    set: async (k: string, v: unknown) => {
      if (fail.set) throw OOM;
      map.set(k, v);
    },
    del: async (k: string) => map.delete(k),
    store: {},
  };
  const service = new CacheService(manager as any);
  (service as any).logger = { error: jest.fn(), debug: jest.fn() };
  return service;
};

const authWith = (cache: CacheService) =>
  new AuthService(
    { findOne: jest.fn() } as any,
    { findOne: jest.fn() } as any,
    {} as any,
    cache as any,
    { get: (k: string) => ({ JWT_SECRET: 's', JWT_ALGORITHM: 'HS256', JWT_EXPIRES_IN: '4h' })[k] } as any,
    new JwtService({}),
    { nativeGetERC1271IsValidSignature: jest.fn() } as any,
  );

describe('Y1: sign-in challenge and the state store', () => {
  it('the challenge can not be stored (Redis full / down): StateStoreUnavailableError (503), no challenge handed out', async () => {
    const auth = authWith(stateStore({ set: true, get: false }));
    const wallet = ethers.Wallet.createRandom();
    await expect(auth.getOneTimeChallenge(wallet.address)).rejects.toBeInstanceOf(StateStoreUnavailableError);
  });

  it('the challenge can not be read: StateStoreUnavailableError (503), not "unknown challenge"', async () => {
    const fail = { set: false, get: false };
    const auth = authWith(stateStore(fail));
    const wallet = ethers.Wallet.createRandom();
    const { challenge } = await auth.getOneTimeChallenge(wallet.address);
    const signature = await wallet.signMessage(challenge);
    fail.get = true;
    await expect(
      auth.verifyOneTimeChallengeEth(wallet.address, challenge, signature),
    ).rejects.toBeInstanceOf(StateStoreUnavailableError);
  });

  it('Redis working: sign-in verifies once', async () => {
    const auth = authWith(stateStore({ set: false, get: false }));
    const wallet = ethers.Wallet.createRandom();
    const { challenge } = await auth.getOneTimeChallenge(wallet.address);
    const signature = await wallet.signMessage(challenge);
    expect((await auth.verifyOneTimeChallengeEth(wallet.address, challenge, signature)).ok).toBe(true);
    expect((await auth.verifyOneTimeChallengeEth(wallet.address, challenge, signature)).ok).toBe(false);
  });
});
