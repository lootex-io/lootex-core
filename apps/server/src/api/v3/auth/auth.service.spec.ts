import { randomBytes } from 'crypto';
import { ethers } from 'ethers';
import { JwtService } from '@nestjs/jwt';
import { parseSiweMessage } from 'viem/siwe';
import { appOrigin } from '@/configuration/app-origin';
import { ActiveChainConfig } from '@/common/utils/chain.config';
import { AuthService, siweMessageProblem } from './auth.service';
import { AccountAuthBaseDto } from './auth.dto';
import { ERC1271_MATCH_VALUE } from './auth.interface';

// @types/jest is not installed in this workspace; declare the globals used here.
declare const describe: any, it: any, expect: any, beforeEach: any, jest: any;

describe('AuthService', () => {
  const accountId = '0b0c7a52-6f0c-4c53-9d9e-0f4f8f0f8a11';
  const walletId = '5a3f0c1e-2b7d-4e8a-9c1f-3d2e1f0a9b8c';

  let cache: Map<string, string>;
  let gatewayService: { nativeGetERC1271IsValidSignature: any };
  let walletsRepository: { findOne: any; create: any };
  let accountRepository: { findOne: any; create: any };
  let service: AuthService;
  let testingWallet: ethers.Wallet;
  let address: string;

  beforeEach(() => {
    cache = new Map();
    const cacheService = {
      getCache: async (key: string) => cache.get(key),
      setCache: async (key: string, value: string) => {
        cache.set(key, value);
        return value;
      },
      delCache: async (key: string) => cache.delete(key),
      // review 7, Y1: the challenge is stored / read with the strict state
      // operations (a Redis failure is a 503, not "unknown challenge")
      putState: async (key: string, value: string) => void cache.set(key, value),
      getState: async (key: string) => cache.get(key),
      // atomic in Redis (MULTI GET DEL); atomic here because it does not await
      takeCache: (key: string) => {
        const value = cache.get(key);
        cache.delete(key);
        return Promise.resolve(value);
      },
    };
    const config = {
      JWT_SECRET: 'test-secret',
      JWT_ALGORITHM: 'HS256',
      JWT_EXPIRES_IN: '4h',
    };
    const configurationService = { get: (key: string) => config[key] };
    gatewayService = {
      nativeGetERC1271IsValidSignature: jest
        .fn()
        .mockRejectedValue(new Error('not a contract')),
    };

    testingWallet = new ethers.Wallet(`0x${randomBytes(32).toString('hex')}`);
    address = testingWallet.address.toLowerCase();

    walletsRepository = {
      findOne: jest.fn().mockResolvedValue({ id: walletId, accountId }),
      create: jest.fn(),
    };
    accountRepository = {
      findOne: jest.fn().mockResolvedValue({
        id: accountId,
        username: 'user_test',
        avatarUrl: null,
        block: 'Normal',
        wallets: [{ id: walletId, address }],
      }),
      create: jest.fn(),
    };

    service = new AuthService(
      accountRepository as any,
      walletsRepository as any,
      {} as any,
      cacheService as any,
      configurationService as any,
      new JwtService({}),
      gatewayService as any,
    );
  });

  const signInDto = (message: string, signature: string) =>
    ({ address, message, signature }) as AccountAuthBaseDto;

  // APP_URL of the test environment (default http://localhost:3000)
  const app = appOrigin();

  it('issues an EIP-4361 message bound to APP_URL, the chain and a fresh nonce', async () => {
    const first = await service.getOneTimeChallenge(testingWallet.address);
    const second = await service.getOneTimeChallenge(testingWallet.address);

    expect(first.challenge).not.toEqual(second.challenge);
    const parsed = parseSiweMessage(first.challenge);
    expect(parsed.domain).toBe(app.host);
    expect(parsed.uri).toBe(app.origin);
    expect(parsed.chainId).toBe(ActiveChainConfig.id);
    expect(parsed.nonce).toBe(first.nonce);
    expect(parsed.address).toBe(testingWallet.address);
    expect(parsed.expirationTime.getTime()).toBeGreaterThan(
      parsed.issuedAt.getTime(),
    );
    expect(first.challenge).not.toMatch(/lootex/i);
    // keyed by nonce: the second request did not replace the first
    expect(cache.size).toBe(2);
  });

  it('verifies an EOA signature regardless of address casing', async () => {
    const { challenge } = await service.getOneTimeChallenge(address);
    const signature = await testingWallet.signMessage(challenge);

    expect(
      await service.verifyOneTimeChallengeEth(
        testingWallet.address,
        challenge,
        signature,
      ),
    ).toEqual({ ok: true, transport: 'Injected' });
  });

  it('rejects a signature from another key and keeps the challenge', async () => {
    const { challenge } = await service.getOneTimeChallenge(address);
    const signature = await ethers.Wallet.createRandom().signMessage(challenge);

    expect(
      await service.verifyOneTimeChallengeEth(address, challenge, signature),
    ).toMatchObject({ ok: false, reason: 'invalid signature' });
    expect(
      await service.verifyOneTimeChallengeEth(address, challenge, '0x1234'),
    ).toMatchObject({ ok: false });
    expect(cache.size).toBe(1);
  });

  it('rejects a message issued for another address', async () => {
    const other = ethers.Wallet.createRandom();
    const { challenge } = await service.getOneTimeChallenge(other.address);
    const signature = await testingWallet.signMessage(challenge);

    expect(
      await service.verifyOneTimeChallengeEth(address, challenge, signature),
    ).toMatchObject({ ok: false });
  });

  it.each([
    [
      'domain',
      (m: string) => m.replace(`${app.host} wants`, 'evil.example wants'),
      /domain/,
    ],
    [
      'URI',
      (m: string) =>
        m.replace(`URI: ${app.origin}`, 'URI: https://evil.example'),
      /URI/,
    ],
    [
      'chain id',
      (m: string) => m.replace(/Chain ID: \d+/, 'Chain ID: 999999'),
      /chain id/,
    ],
    [
      'nonce',
      (m: string) => m.replace(/Nonce: [a-f0-9]+/, `Nonce: ${'0'.repeat(32)}`),
      /unknown/,
    ],
  ])('rejects a signed message with another %s', async (_, forge, reason) => {
    const { challenge } = await service.getOneTimeChallenge(address);
    const forged = forge(challenge);
    expect(forged).not.toBe(challenge);
    const signature = await testingWallet.signMessage(forged);

    const result = await service.verifyOneTimeChallengeEth(
      address,
      forged,
      signature,
    );
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(reason);
    expect(cache.size).toBe(1);
  });

  it('rejects an expired message', () => {
    const { challenge } = service.generateOneTimeChallengeByAddress(
      address,
      new Date(Date.now() - 10 * 60 * 1000),
    );
    expect(
      siweMessageProblem(challenge, {
        address,
        domain: app.host,
        origin: app.origin,
        chainId: ActiveChainConfig.id,
        now: new Date(),
      }),
    ).toMatch(/expired/);
  });

  it('a second challenge for the same address leaves the first one usable', async () => {
    const victim = await service.getOneTimeChallenge(address);
    await service.getOneTimeChallenge(address); // a stranger asks for one
    const signature = await testingWallet.signMessage(victim.challenge);

    expect(
      await service.verifyOneTimeChallengeEth(
        address,
        victim.challenge,
        signature,
      ),
    ).toEqual({ ok: true, transport: 'Injected' });
  });

  it('accepts an ERC-1271 wallet using the personal_sign digest', async () => {
    const { challenge } = await service.getOneTimeChallenge(address);
    gatewayService.nativeGetERC1271IsValidSignature.mockResolvedValueOnce(
      ERC1271_MATCH_VALUE,
    );

    expect(
      await service.verifyOneTimeChallengeEth(address, challenge, '0xabcd'),
    ).toEqual({ ok: true, transport: 'Contract' });
    const [, calledAddress, message] =
      gatewayService.nativeGetERC1271IsValidSignature.mock.calls[0];
    expect(calledAddress).toBe(address);
    expect(ethers.utils.id(message)).toBe(ethers.utils.hashMessage(challenge));
  });

  // F10 of verification/tlc-findings.md
  it('lets one of several concurrent requests with the same signature sign in', async () => {
    const { challenge } = await service.getOneTimeChallenge(address);
    // a contract wallet: verification is an RPC call, during which the other
    // requests read the same challenge
    gatewayService.nativeGetERC1271IsValidSignature.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(ERC1271_MATCH_VALUE), 20),
        ),
    );

    const results = await Promise.all(
      [1, 2, 3, 4].map(() =>
        service.verifyOneTimeChallengeEth(address, challenge, '0xabcd'),
      ),
    );

    expect(results.filter((result) => result.ok)).toEqual([
      { ok: true, transport: 'Contract' },
    ]);
    expect(cache.size).toBe(0);
  });

  it('signs in with a valid signature and refuses to replay it', async () => {
    const { challenge } = await service.getOneTimeChallenge(address);
    const signature = await testingWallet.signMessage(challenge);

    const jwt = await service.handleSignInEth(signInDto(challenge, signature));
    const payload = new JwtService({}).verify(jwt, { secret: 'test-secret' });
    expect(payload.sub).toBe(accountId);
    expect(payload.wallet_id).toBe(walletId);

    await expect(
      service.handleSignInEth(signInDto(challenge, signature)),
    ).rejects.toMatchObject({ status: 401 });
  });
});
